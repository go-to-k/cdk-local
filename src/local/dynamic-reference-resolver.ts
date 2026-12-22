import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm';
import { workloadClientConfig } from '../utils/workload-identity.js';
import { isAwsServiceRoutedToEmulator, type AwsEmulatorWorkload } from '../utils/aws-proxy.js';
import { getLogger } from '../utils/logger.js';
import { describeAwsFailureForWarn } from './credential-error.js';
import { displayUntrustedValue } from '../utils/assembly-path.js';
import { defineOwnKey } from '../utils/own-keys.js';
import { nestedParameterSource } from '../synthesis/nested-stacks.js';
import { isSecretCapableGetAtt } from './secret-attributes.js';

/**
 * Resolved plaintext must never reach a log line or error message; failures throw and never fall
 * back to the token.
 */

export class DynamicReferenceResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DynamicReferenceResolutionError';
    Object.setPrototypeOf(this, DynamicReferenceResolutionError.prototype);
  }
}

/** The cache is shared by all consumers, so failures are stored unbound and rendered per caller. */
class DeferredFailure extends Error {
  readonly build: (consumer: string, overridable: boolean) => string;
  constructor(build: (consumer: string, overridable: boolean) => string) {
    super('deferred dynamic-reference failure');
    this.build = build;
  }
  render(opts: ResolveStringOptions): DynamicReferenceResolutionError {
    return new DynamicReferenceResolutionError(
      this.build(opts.consumer, opts.overridable !== false)
    );
  }
}

function deferred(build: (consumer: string, overridable: boolean) => string): DeferredFailure {
  return new DeferredFailure(build);
}

/**
 * Deliberately broader than the grammar, so malformed tokens are rejected instead of reaching the
 * container as text.
 */
const DYNAMIC_REFERENCE_SOURCE = String.raw`\{\{resolve:[^}]*\}\}`;
const DYNAMIC_REFERENCE_DETECT = new RegExp(DYNAMIC_REFERENCE_SOURCE);

function dynamicReferenceMatcher(): RegExp {
  return new RegExp(DYNAMIC_REFERENCE_SOURCE, 'g');
}

/** An environment-agnostic CDK stack synthesizes its region as the literal `unknown-region`. */
export function firstUsableRegion(...candidates: Array<string | undefined>): string | undefined {
  return candidates.find((r) => r !== undefined && r !== '' && r !== 'unknown-region');
}

export function keysOverriddenBy(
  templateEnv: Record<string, unknown> | undefined,
  applyOverrides: (env: Record<string, string>) => Record<string, string>
): Set<string> {
  const out = new Set<string>();
  if (!templateEnv) return out;
  const sentinel: Record<string, string> = {};
  for (const k of Object.keys(templateEnv)) defineOwnKey(sentinel, k, `\u0000cdkl-sentinel:${k}`);
  const applied = applyOverrides(sentinel);
  for (const k of Object.keys(templateEnv)) {
    if (!Object.hasOwn(applied, k) || applied[k] !== sentinel[k]) out.add(k);
  }
  return out;
}

export function withoutKeys<T>(
  env: Record<string, T>,
  keys: ReadonlySet<string>
): Record<string, T> {
  const out: Record<string, T> = {};
  for (const k of Object.keys(env)) if (!keys.has(k)) defineOwnKey(out, k, env[k]!);
  return out;
}

export function deployedFillMayBeSecret(
  templateValue: unknown,
  template?: { Parameters?: Record<string, unknown>; Resources?: Record<string, unknown> },
  depth = 0
): boolean {
  const resources = template?.Resources ?? {};
  const nested = depth < 32 ? nestedParameterSource(template) : undefined;
  const parentValueMayBeSecret = (name: string): boolean =>
    nested !== undefined &&
    Object.hasOwn(nested.parameters, name) &&
    deployedFillMayBeSecret(nested.parameters[name], nested.parentTemplate, depth + 1);
  const secretAttribute = (logicalId: string, attribute: string): boolean => {
    const res = Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined;
    const type =
      res && typeof res === 'object' ? (res as Record<string, unknown>)['Type'] : undefined;
    if (typeof type !== 'string') return false;
    return isSecretCapableGetAtt(type, attribute);
  };
  const getAttTarget = (arg: unknown): [string, string] | undefined => {
    if (Array.isArray(arg) && typeof arg[0] === 'string' && typeof arg[1] === 'string') {
      return [arg[0], arg[1]];
    }
    if (typeof arg === 'string' && arg.includes('.')) {
      const i = arg.indexOf('.');
      return [arg.slice(0, i), arg.slice(i + 1)];
    }
    return undefined;
  };
  const noEcho = new Set<string>();
  for (const [name, decl] of Object.entries(template?.Parameters ?? {})) {
    if (decl && typeof decl === 'object') {
      const flag = (decl as Record<string, unknown>)['NoEcho'];
      if (String(flag).toLowerCase() === 'true') noEcho.add(name);
    }
  }
  const subNamesNoEcho = (body: string, bound: ReadonlySet<string>): boolean => {
    for (const m of body.matchAll(/\$\{([^}!][^}]*)\}/g)) {
      const name = m[1]!.trim();
      if (bound.has(name)) continue;
      if (noEcho.has(name) || parentValueMayBeSecret(name)) return true;
      const dot = name.indexOf('.');
      if (dot > 0 && secretAttribute(name.slice(0, dot), name.slice(dot + 1))) return true;
    }
    return false;
  };
  const walk = (v: unknown): boolean => {
    if (typeof v === 'string') return v.includes('{{resolve:');
    if (Array.isArray(v)) return v.some(walk);
    if (v === null || typeof v !== 'object') return false;
    const obj = v as Record<string, unknown>;
    if (Object.hasOwn(obj, 'Fn::ImportValue') || Object.hasOwn(obj, 'Fn::GetStackOutput')) {
      return true;
    }
    if (Object.hasOwn(obj, 'Fn::GetAtt')) {
      const target = getAttTarget(obj['Fn::GetAtt']);
      if (target === undefined || secretAttribute(target[0], target[1])) return true;
    }
    if (Object.hasOwn(obj, 'Ref')) {
      const target = obj['Ref'];
      if (typeof target === 'string' && (noEcho.has(target) || parentValueMayBeSecret(target))) {
        return true;
      }
    }
    if (Object.hasOwn(obj, 'Fn::Sub')) {
      const sub = obj['Fn::Sub'];
      if (typeof sub === 'string' && subNamesNoEcho(sub, new Set())) return true;
      if (Array.isArray(sub) && typeof sub[0] === 'string') {
        const bindings =
          sub[1] && typeof sub[1] === 'object' ? (sub[1] as Record<string, unknown>) : {};
        if (subNamesNoEcho(sub[0], new Set(Object.keys(bindings)))) return true;
      }
    }
    return Object.values(obj).some(walk);
  };
  return walk(templateValue);
}

export function containsDynamicReference(value: unknown): value is string {
  return typeof value === 'string' && DYNAMIC_REFERENCE_DETECT.test(value);
}

export interface SecretsManagerReference {
  service: 'secretsmanager';
  raw: string;
  secretId: string;
  arnRegion?: string;
  jsonKey?: string;
  versionStage?: string;
  versionId?: string;
}

export interface SsmReference {
  service: 'ssm' | 'ssm-secure';
  raw: string;
  name: string;
  arnRegion?: string;
  version?: string;
}

export type DynamicReference = SecretsManagerReference | SsmReference;

function malformed(raw: string, why: string): DynamicReferenceResolutionError {
  return new DynamicReferenceResolutionError(
    `Malformed CloudFormation dynamic reference ${displayUntrustedValue(raw)}: ${why}.`
  );
}

export function parseDynamicReference(raw: string): DynamicReference {
  const m = /^\{\{resolve:([^:{}]*):([^{}]*)\}\}$/.exec(raw);
  if (!m) throw malformed(raw, 'expected {{resolve:<service>:<reference>}}');
  const service = m[1]!;
  const body = m[2]!;
  if (service === 'secretsmanager') return parseSecretsManager(raw, body);
  if (service === 'ssm' || service === 'ssm-secure') return parseSsm(raw, service, body);
  throw malformed(
    raw,
    `unsupported service ${displayUntrustedValue(service)} (expected secretsmanager, ssm or ssm-secure)`
  );
}

function parseSecretsManager(raw: string, body: string): SecretsManagerReference {
  const parts = body.split(':');
  let secretId: string;
  let rest: string[];
  let arnRegion: string | undefined;
  if (body.startsWith('arn:')) {
    if (parts.length < 7 || parts[2] !== 'secretsmanager' || parts[5] !== 'secret' || !parts[6]) {
      throw malformed(
        raw,
        'the secret ARN is not arn:<partition>:secretsmanager:<region>:<account>:secret:<name>'
      );
    }
    secretId = parts.slice(0, 7).join(':');
    arnRegion = parts[3] || undefined;
    rest = parts.slice(7);
  } else {
    secretId = parts[0]!;
    rest = parts.slice(1);
  }
  if (secretId.length === 0) throw malformed(raw, 'the secret id is empty');
  if (rest.length > 4) {
    throw malformed(
      raw,
      'too many segments after the secret id (expected SecretString:<json-key>:<version-stage>:<version-id>)'
    );
  }
  const [secretString, jsonKey, versionStage, versionId] = rest;
  if (secretString !== undefined && secretString !== '' && secretString !== 'SecretString') {
    throw malformed(raw, 'the only supported value segment is SecretString');
  }
  if (versionStage && versionId) {
    throw malformed(raw, 'specify a version stage or a version id, not both');
  }
  return {
    service: 'secretsmanager',
    raw,
    secretId,
    ...(arnRegion !== undefined && { arnRegion }),
    ...(jsonKey && { jsonKey }),
    ...(versionStage && { versionStage }),
    ...(versionId && { versionId }),
  };
}

function parseSsm(raw: string, service: 'ssm' | 'ssm-secure', body: string): SsmReference {
  const parts = body.split(':');
  let nameParts: string[];
  let versionParts: string[];
  let arnRegion: string | undefined;
  if (body.startsWith('arn:')) {
    if (parts.length < 6 || parts[2] !== 'ssm' || !parts[5]?.startsWith('parameter/')) {
      throw malformed(
        raw,
        'the parameter ARN is not arn:<partition>:ssm:<region>:<account>:parameter/<name>'
      );
    }
    nameParts = parts.slice(0, 6);
    versionParts = parts.slice(6);
    arnRegion = parts[3] || undefined;
  } else {
    nameParts = parts.slice(0, 1);
    versionParts = parts.slice(1);
  }
  const name = nameParts.join(':');
  if (name.length === 0) throw malformed(raw, 'the parameter name is empty');
  if (versionParts.length > 1) throw malformed(raw, 'too many segments after the parameter name');
  const version = versionParts[0];
  if (version !== undefined && !/^[1-9]\d*$/.test(version)) {
    throw malformed(raw, 'the parameter version must be a positive integer');
  }
  return {
    service,
    raw,
    name,
    ...(arnRegion !== undefined && { arnRegion }),
    ...(version !== undefined && { version }),
  };
}

export function requiredPermissionsFor(ref: DynamicReference): string {
  switch (ref.service) {
    case 'secretsmanager':
      return 'secretsmanager:GetSecretValue (plus kms:Decrypt when the secret uses a customer managed KMS key)';
    case 'ssm':
      return 'ssm:GetParameter';
    case 'ssm-secure':
      return 'ssm:GetParameter and kms:Decrypt on the parameter key';
  }
}

export interface DynamicReferenceResolverOptions {
  profile?: string;
  secretsManagerClientFactory?: (
    region: string | undefined,
    route: DynamicReferenceRoute
  ) => Pick<SecretsManagerClient, 'send' | 'destroy'>;
  ssmClientFactory?: (
    region: string | undefined,
    route: DynamicReferenceRoute
  ) => Pick<SSMClient, 'send' | 'destroy'>;
  workload?: AwsEmulatorWorkload | undefined;
}

export interface DynamicReferenceRoute {
  workload: AwsEmulatorWorkload | undefined;
  emulator: boolean;
}

interface FetchTarget extends DynamicReferenceRoute {
  region: string | undefined;
}

export interface ResolveStringOptions {
  region?: string | undefined;
  consumer: string;
  overridable?: boolean;
  workload?: AwsEmulatorWorkload | undefined;
}

export class DynamicReferenceResolver {
  private readonly smClients = new Map<string, Pick<SecretsManagerClient, 'send' | 'destroy'>>();
  private readonly ssmClients = new Map<string, Pick<SSMClient, 'send' | 'destroy'>>();
  private readonly cache = new Map<string, Promise<string>>();

  private readonly options: DynamicReferenceResolverOptions;

  constructor(options: DynamicReferenceResolverOptions = {}) {
    this.options = options;
  }

  /**
   * Single pass over the original text: a resolved value containing `{{resolve:` must never be
   * re-scanned.
   */
  async resolveString(value: string, opts: ResolveStringOptions): Promise<string> {
    if (!containsDynamicReference(value)) return value;
    const tokens = [...value.matchAll(dynamicReferenceMatcher())].map((m) => m[0]);
    const resolved = await Promise.all(tokens.map((t) => this.resolveToken(t, opts)));
    let i = 0;
    return value.replace(dynamicReferenceMatcher(), () => resolved[i++]!);
  }

  dispose(): void {
    for (const c of this.smClients.values()) c.destroy();
    for (const c of this.ssmClients.values()) c.destroy();
    this.smClients.clear();
    this.ssmClients.clear();
    this.cache.clear();
  }

  private resolveToken(raw: string, opts: ResolveStringOptions): Promise<string> {
    let ref: DynamicReference;
    try {
      ref = parseDynamicReference(raw);
    } catch (err) {
      if (!(err instanceof DynamicReferenceResolutionError)) throw err;
      return Promise.reject(
        new DynamicReferenceResolutionError(`${err.message.replace(/\.$/, '')} (${opts.consumer}).`)
      );
    }
    const region = firstUsableRegion(ref.arnRegion, opts.region);
    // Mixed mode routes per workload (AWS Emulator or real AWS), so the route must be part of the
    // cache key.
    const workload = opts.workload ?? this.options.workload;
    const emulator = isAwsServiceRoutedToEmulator(
      ref.service === 'secretsmanager' ? 'SECRETS_MANAGER' : 'SSM',
      workload
    );
    const cacheKey = `${emulator ? 'emulator' : 'aws'}\u0000${region ?? ''}\u0000${raw}`;
    let pending = this.cache.get(cacheKey);
    if (!pending) {
      const target: FetchTarget = { region, workload, emulator };
      pending =
        ref.service === 'secretsmanager'
          ? this.fetchSecret(ref, target)
          : this.fetchParameter(ref, target);
      this.cache.set(cacheKey, pending);
      pending.catch(() => this.cache.delete(cacheKey));
    }
    const service = ref.service;
    return pending.then(
      (value) => {
        getLogger()
          .child('dynamic-reference')
          .debug(`Resolved ${service} dynamic reference for ${opts.consumer}`);
        return value;
      },
      (err: unknown) => {
        throw err instanceof DeferredFailure ? err.render(opts) : err;
      }
    );
  }

  private smClient(target: FetchTarget): Pick<SecretsManagerClient, 'send' | 'destroy'> {
    const { region, workload } = target;
    const key = `${target.emulator ? 'emulator' : 'aws'}\u0000${region ?? ''}`;
    let c = this.smClients.get(key);
    if (!c) {
      c =
        this.options.secretsManagerClientFactory?.(region, {
          workload,
          emulator: target.emulator,
        }) ??
        new SecretsManagerClient({
          ...workloadClientConfig({
            profile: this.options.profile,
            service: 'SECRETS_MANAGER',
            workload,
          }),
          ...(region && { region }),
          ...(this.options.profile && { profile: this.options.profile }),
        });
      this.smClients.set(key, c);
    }
    return c;
  }

  private ssmClient(target: FetchTarget): Pick<SSMClient, 'send' | 'destroy'> {
    const { region, workload } = target;
    const key = `${target.emulator ? 'emulator' : 'aws'}\u0000${region ?? ''}`;
    let c = this.ssmClients.get(key);
    if (!c) {
      c =
        this.options.ssmClientFactory?.(region, { workload, emulator: target.emulator }) ??
        new SSMClient({
          ...workloadClientConfig({ profile: this.options.profile, service: 'SSM', workload }),
          ...(region && { region }),
          ...(this.options.profile && { profile: this.options.profile }),
        });
      this.ssmClients.set(key, c);
    }
    return c;
  }

  private fetchFailure(
    ref: DynamicReference,
    region: string | undefined,
    operation: string,
    err: unknown
  ): DeferredFailure {
    const name = err instanceof Error ? err.name : '';
    let hint = '';
    if (/NotFound/.test(name)) {
      hint = ` The ${ref.service === 'secretsmanager' ? 'secret' : 'parameter'} (or the requested version) does not exist in ${region ?? 'the default region'}.`;
    } else if (/AccessDenied|NotAuthorized|UnrecognizedClient|ExpiredToken/.test(name)) {
      hint = ' The credentials cdk-local resolves with were refused.';
    }
    const detail = describeAwsFailureForWarn(err, operation);
    return deferred(
      (consumer, overridable) =>
        `Could not resolve CloudFormation dynamic reference ${displayUntrustedValue(ref.raw)} for ${consumer} ` +
        `(${operation} in ${region ?? 'the default region'}): ${detail}.${hint} ` +
        `Resolving it needs ${requiredPermissionsFor(ref)}. ` +
        'cdk-local does not fall back to the unresolved token' +
        (overridable ? '; override the variable with --env-vars to skip the lookup.' : '.')
    );
  }

  private async fetchSecret(ref: SecretsManagerReference, target: FetchTarget): Promise<string> {
    const { region } = target;
    const operation = `SecretsManager GetSecretValue${target.emulator ? ' on AWS Emulator' : ''}`;
    let secretString: string | undefined;
    try {
      const resp = await this.smClient(target).send(
        new GetSecretValueCommand({
          SecretId: ref.secretId,
          ...(ref.versionStage && { VersionStage: ref.versionStage }),
          ...(ref.versionId && { VersionId: ref.versionId }),
        })
      );
      secretString = resp.SecretString;
    } catch (err) {
      throw this.fetchFailure(ref, region, operation, err);
    }
    if (secretString === undefined) {
      throw deferred(
        (consumer) =>
          `CloudFormation dynamic reference ${displayUntrustedValue(ref.raw)} for ${consumer}: ` +
          'the secret has no SecretString (binary secrets cannot be referenced).'
      );
    }
    if (ref.jsonKey === undefined) return secretString;
    const jsonKey = ref.jsonKey;

    let parsed: unknown;
    try {
      parsed = JSON.parse(secretString);
    } catch (err) {
      // Never include the parser's message: V8 quotes the parsed input, which is the secret
      // plaintext.
      const kind = err instanceof Error ? err.name : 'unknown';
      throw deferred(
        (consumer) =>
          `CloudFormation dynamic reference ${displayUntrustedValue(ref.raw)} for ${consumer} names json-key ` +
          `${displayUntrustedValue(jsonKey)} but the secret value is not valid JSON (${kind}). ` +
          'The parser detail is withheld because it would echo the secret plaintext.'
      );
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw deferred(
        (consumer) =>
          `CloudFormation dynamic reference ${displayUntrustedValue(ref.raw)} for ${consumer} names json-key ` +
          `${displayUntrustedValue(jsonKey)} but the secret root is not a JSON object.`
      );
    }
    if (!Object.hasOwn(parsed, jsonKey)) {
      throw deferred(
        (consumer) =>
          `CloudFormation dynamic reference ${displayUntrustedValue(ref.raw)} for ${consumer} names json-key ` +
          `${displayUntrustedValue(jsonKey)} but no such key exists in the secret JSON.`
      );
    }
    const value = (parsed as Record<string, unknown>)[jsonKey];
    return typeof value === 'string' ? value : JSON.stringify(value);
  }

  private async fetchParameter(ref: SsmReference, target: FetchTarget): Promise<string> {
    const { region } = target;
    const operation = `SSM GetParameter${target.emulator ? ' on AWS Emulator' : ''}`;
    let value: string | undefined;
    let type: string | undefined;
    try {
      const resp = await this.ssmClient(target).send(
        new GetParameterCommand({
          Name: ref.version !== undefined ? `${ref.name}:${ref.version}` : ref.name,
          WithDecryption: ref.service === 'ssm-secure',
        })
      );
      value = resp.Parameter?.Value;
      type = resp.Parameter?.Type;
    } catch (err) {
      throw this.fetchFailure(ref, region, operation, err);
    }
    if (value === undefined) {
      throw deferred(
        (consumer) =>
          `CloudFormation dynamic reference ${displayUntrustedValue(ref.raw)} for ${consumer}: SSM returned no parameter value.`
      );
    }
    if (ref.service === 'ssm' && type === 'SecureString') {
      // CloudFormation rejects `ssm` references to SecureString; without decryption the value is
      // ciphertext.
      throw deferred(
        (consumer) =>
          `CloudFormation dynamic reference ${displayUntrustedValue(ref.raw)} for ${consumer} names a SecureString parameter; ` +
          'use {{resolve:ssm-secure:...}} for SecureString parameters.'
      );
    }
    return value;
  }
}

export interface ResolveEnvDynamicReferencesOptions extends DynamicReferenceResolverOptions {
  region?: string | undefined;
  label: string;
  /**
   * Skip values already plaintext or overridden: scanning plaintext for a token could leak a
   * fragment into an error.
   */
  skipKeys?: ReadonlySet<string>;
  resolver?: DynamicReferenceResolver;
}

export function crossStackDynamicReferenceHook(
  resolver: Pick<DynamicReferenceResolver, 'resolveString'>,
  consumer: string
): (value: string, producerRegion: string, workload?: AwsEmulatorWorkload) => Promise<string> {
  return (value, producerRegion, workload) =>
    resolver.resolveString(value, {
      region: producerRegion,
      workload,
      consumer,
      overridable: false,
    });
}

export function keysNotFromTemplate(
  templateEnv: Record<string, unknown> | undefined,
  finalEnv: Record<string, string>
): Set<string> {
  const out = new Set<string>();
  for (const [k, v] of Object.entries(finalEnv)) {
    const declared =
      templateEnv !== undefined && Object.hasOwn(templateEnv, k) ? templateEnv[k] : undefined;
    if (
      declared === undefined ||
      (typeof declared !== 'string' &&
        typeof declared !== 'number' &&
        typeof declared !== 'boolean') ||
      String(declared) !== v
    ) {
      out.add(k);
    }
  }
  return out;
}

export async function resolveDynamicReferencesInEnv(
  env: Record<string, string>,
  options: ResolveEnvDynamicReferencesOptions
): Promise<{ env: Record<string, string>; resolvedKeys: string[] }> {
  const candidates = Object.keys(env).filter(
    (k) => !options.skipKeys?.has(k) && containsDynamicReference(env[k])
  );
  if (candidates.length === 0) return { env, resolvedKeys: [] };
  const resolver = options.resolver ?? new DynamicReferenceResolver(options);
  try {
    const values = await Promise.all(
      candidates.map((k) =>
        resolver.resolveString(env[k]!, {
          region: options.region,
          consumer: `${options.label} env var ${displayUntrustedValue(k)}`,
          ...(options.workload !== undefined && { workload: options.workload }),
        })
      )
    );
    const out: Record<string, string> = {};
    for (const k of Object.keys(env)) defineOwnKey(out, k, env[k]!);
    candidates.forEach((k, i) => defineOwnKey(out, k, values[i]!));
    return { env: out, resolvedKeys: candidates };
  } finally {
    if (!options.resolver) resolver.dispose();
  }
}

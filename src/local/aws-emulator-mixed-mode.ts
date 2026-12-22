import { readEnvVarsFileText, type EnvOverrideFile } from './env-resolver.js';
import { AWS_ENDPOINT_SERVICE_IDS } from './aws-endpoint-service-ids.js';
import { AWS_ENDPOINT_PREFIX_OVERRIDES, AWS_GLOBAL_ENDPOINTS } from './aws-real-endpoints.js';
import type { AwsEmulatorWorkload } from '../utils/aws-proxy.js';
import type { LocalStateProvider, LocalStateRecord } from './local-state-provider.js';
import type { ResourceState } from '../types/state.js';
import { getLogger } from '../utils/logger.js';
import { warnDeferredEmulatorMiss } from './emulator-state-source.js';
import { describeAwsFailureForWarn } from './credential-error.js';
import { displayUntrustedValue } from '../utils/assembly-path.js';

export const REAL_AWS_SENTINEL = 'real-aws';

export const LEGACY_AWS_EMULATOR_SENTINEL = 'aws-emulator';

export const MIXED_MODE_RESIGN_PORT = 47297;

export interface RealAwsException {
  section: string;
  key: string;
  /** Empty for a bare `AWS_ENDPOINT_URL`. */
  service: string;
}

const ENDPOINT_KEY = /^AWS_ENDPOINT_URL(?:_([A-Z0-9_]+))?$/;

function isSentinel(key: string, value: unknown, sentinel: string): boolean {
  return typeof value === 'string' && value.trim() === sentinel && ENDPOINT_KEY.test(key);
}

export function isRealAwsSentinel(key: string, value: unknown): boolean {
  return isSentinel(key, value, REAL_AWS_SENTINEL);
}

export function isLegacyAwsEmulatorSentinel(key: string, value: unknown): boolean {
  return isSentinel(key, value, LEGACY_AWS_EMULATOR_SENTINEL);
}

function findSentinels(
  overrides: EnvOverrideFile | Record<string, unknown> | undefined,
  match: (key: string, value: unknown) => boolean
): RealAwsException[] {
  const found: RealAwsException[] = [];
  if (!overrides || typeof overrides !== 'object') return found;
  for (const [section, map] of Object.entries(overrides)) {
    if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
    for (const [key, value] of Object.entries(map as Record<string, unknown>)) {
      if (!match(key, value)) continue;
      found.push({ section, key, service: ENDPOINT_KEY.exec(key)![1] ?? '' });
    }
  }
  return found;
}

export function findRealAwsExceptions(
  overrides: EnvOverrideFile | Record<string, unknown> | undefined
): RealAwsException[] {
  return findSentinels(overrides, isRealAwsSentinel);
}

export function findLegacyAwsEmulatorSentinels(
  overrides: EnvOverrideFile | Record<string, unknown> | undefined
): RealAwsException[] {
  return findSentinels(overrides, isLegacyAwsEmulatorSentinel);
}

export interface AwsEmulatorEnvVarsScan {
  overrides: Readonly<Record<string, unknown>> | undefined;
  exceptions: RealAwsException[];
  legacySentinels: RealAwsException[];
}

/**
 * `readEnvVarsFileText` lets a pipe-backed path be read once and shared with the command's own
 * read.
 */
export function readAwsEmulatorEnvVarsFile(filePath: string | undefined): AwsEmulatorEnvVarsScan {
  const none: AwsEmulatorEnvVarsScan = {
    overrides: undefined,
    exceptions: [],
    legacySentinels: [],
  };
  if (!filePath) return none;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readEnvVarsFileText(filePath));
  } catch {
    return none;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return none;
  const overrides = parsed as Record<string, unknown>;
  return {
    overrides,
    exceptions: findRealAwsExceptions(overrides),
    legacySentinels: findLegacyAwsEmulatorSentinels(overrides),
  };
}

function sectionAppliesTo(section: string, workload: AwsEmulatorWorkload): boolean {
  if (section === 'Parameters') return false;
  if (workload.logicalId !== undefined && section === workload.logicalId) return true;
  if (workload.containerName !== undefined && section === workload.containerName) return true;
  const path = workload.cdkPath;
  return path !== undefined && (path === section || path.startsWith(`${section}/`));
}

export function realAwsServicesForWorkload(
  overrides: Readonly<Record<string, unknown>> | undefined,
  workload: AwsEmulatorWorkload
): string[] {
  const out = new Set<string>();
  const apply = (map: unknown): void => {
    if (!map || typeof map !== 'object' || Array.isArray(map)) return;
    for (const [key, value] of Object.entries(map as Record<string, unknown>)) {
      const service = ENDPOINT_KEY.exec(key)?.[1];
      if (service === undefined) continue;
      if (isRealAwsSentinel(key, value)) out.add(service);
      // Must mirror the env merge: only `null` or a primitive replaces a value.
      else if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) {
        out.delete(service);
      }
    }
  };
  if (!overrides) return [];
  apply(overrides['Parameters']);
  for (const [section, map] of Object.entries(overrides)) {
    if (sectionAppliesTo(section, workload)) apply(map);
  }
  return [...out].sort();
}

function correctServiceIdSpelling(service: string): string | undefined {
  const bare = service.replace(/_/g, '');
  for (const id of AWS_ENDPOINT_SERVICE_IDS) if (id.replace(/_/g, '') === bare) return id;
  return undefined;
}

export function legacyAwsEmulatorSentinelMessage(s: RealAwsException): string {
  return (
    `--env-vars sets ${s.key} under ${displayUntrustedValue(s.section)} to "${LEGACY_AWS_EMULATOR_SENTINEL}", ` +
    'which is no longer supported: --aws-emulator now sends EVERY service to AWS Emulator, and the ' +
    `--env-vars file marks only the exceptions that must reach real AWS, with "${REAL_AWS_SENTINEL}". ` +
    `Remove the "${LEGACY_AWS_EMULATOR_SENTINEL}" entries, and mark each service that must stay on real AWS ` +
    `instead, e.g. "AWS_ENDPOINT_URL_SECRETS_MANAGER": "${REAL_AWS_SENTINEL}".`
  );
}

function validateEndpointValues(overrides: unknown, awsEmulatorOn: boolean): void {
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) return;
  for (const [section, map] of Object.entries(overrides as Record<string, unknown>)) {
    if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
    for (const [key, value] of Object.entries(map as Record<string, unknown>)) {
      if (typeof value !== 'string' || !ENDPOINT_KEY.test(key)) continue;
      const v = value.trim();
      if (value === '' || v === REAL_AWS_SENTINEL || v === LEGACY_AWS_EMULATOR_SENTINEL) continue;
      const where = `--env-vars sets ${key} under ${displayUntrustedValue(section)}`;
      if (v.toLowerCase() === LEGACY_AWS_EMULATOR_SENTINEL) {
        throw new Error(
          legacyAwsEmulatorSentinelMessage({
            section,
            key,
            service: ENDPOINT_KEY.exec(key)![1] ?? '',
          })
        );
      }
      if (v.toLowerCase() === REAL_AWS_SENTINEL) {
        throw new Error(
          `${where} to "${v}", which is not the exception value "${REAL_AWS_SENTINEL}": it is matched exactly, ` +
            `in lowercase, so the SDKs would read "${v}" as the endpoint URL. Write "${REAL_AWS_SENTINEL}".`
        );
      }
      if (awsEmulatorOn && (value !== v || !/^https?:\/\/[^/\s]+(?:[/?#]\S*)?$/i.test(v))) {
        throw new Error(
          `${where} to a value that is neither "${REAL_AWS_SENTINEL}" nor an http(s) URL (with no surrounding spaces), so the SDKs would fail ` +
            `on every call it routes. Under --aws-emulator, write "${REAL_AWS_SENTINEL}" to keep the service on ` +
            'real AWS, a full endpoint URL (https://...), or remove the entry to keep it on AWS Emulator.'
        );
      }
    }
  }
}

export function validateAwsEmulatorEnvVars(
  scan: Pick<AwsEmulatorEnvVarsScan, 'exceptions' | 'legacySentinels'> &
    Partial<Pick<AwsEmulatorEnvVarsScan, 'overrides'>>,
  awsEmulatorOn: boolean
): void {
  const legacy = scan.legacySentinels[0];
  if (legacy) throw new Error(legacyAwsEmulatorSentinelMessage(legacy));
  validateEndpointValues(scan.overrides, awsEmulatorOn);
  if (!awsEmulatorOn) return;
  if (scan.exceptions.some((s) => s.service === '')) {
    throw new Error(
      `--env-vars: "AWS_ENDPOINT_URL": "${REAL_AWS_SENTINEL}" would send every AWS call to real AWS, which is ` +
        'what running without --aws-emulator does. Remove --aws-emulator to run against real AWS, or keep it ' +
        'and mark only the services that must reach real AWS, e.g. ' +
        `"AWS_ENDPOINT_URL_SECRETS_MANAGER": "${REAL_AWS_SENTINEL}".`
    );
  }
  const unknown = scan.exceptions.find((s) => !AWS_ENDPOINT_SERVICE_IDS.has(s.service));
  if (unknown) {
    const fix = correctServiceIdSpelling(unknown.service);
    throw new Error(
      `--env-vars sets ${unknown.key} under ${displayUntrustedValue(unknown.section)} to "${REAL_AWS_SENTINEL}", ` +
        `but the AWS SDKs do not read ${unknown.key}, so the workload's calls would still go to AWS Emulator. ` +
        (fix
          ? `Use AWS_ENDPOINT_URL_${fix}.`
          : "The suffix must be the service's SDK endpoint id (its serviceId, uppercased, spaces as underscores).")
    );
  }
}

export function describeRealAwsExceptions(exceptions: readonly RealAwsException[]): string {
  const sections = new Map<string, string[]>();
  for (const e of exceptions) {
    if (e.service === '') continue;
    const list = sections.get(e.service) ?? [];
    if (!list.includes(e.section)) list.push(e.section);
    sections.set(e.service, list);
  }
  return [...sections.keys()]
    .sort()
    .map((service) => {
      const where = sections
        .get(service)!
        .map((s) => (s === 'Parameters' ? 'Parameters (every workload)' : displayUntrustedValue(s)))
        .join(', ');
      return `${service} under ${where}`;
    })
    .join('; ');
}

export function realAwsServicesOf(exceptions: readonly RealAwsException[]): string[] {
  return [...new Set(exceptions.map((s) => s.service).filter((s) => s !== ''))].sort();
}

const NO_REGIONAL_ENDPOINT: ReadonlySet<string> = new Set([
  'APIGATEWAYMANAGEMENTAPI',
  'CLOUDFRONT_KEYVALUESTORE',
]);

const REGION_SHAPE = /^[a-z]{2}(-[a-z]+)+-\d+$/;

/**
 * A global endpoint works only from its signing region: SDKs sign explicit-endpoint requests for
 * their own region.
 */
export function realAwsEndpointFor(service: string, region: string): string {
  if (!REGION_SHAPE.test(region)) {
    throw new Error(
      `--env-vars marks AWS_ENDPOINT_URL_${service} "${REAL_AWS_SENTINEL}", but the workload's region ` +
        `${displayUntrustedValue(region)} is not an AWS region name.`
    );
  }
  if (NO_REGIONAL_ENDPOINT.has(service)) {
    throw new Error(
      `--env-vars marks AWS_ENDPOINT_URL_${service} "${REAL_AWS_SENTINEL}", but ${service} has no regional ` +
        `endpoint to name. Set AWS_ENDPOINT_URL_${service} to the real endpoint URL instead (a literal URL is ` +
        'passed through as-is).'
    );
  }
  const prefix = AWS_ENDPOINT_PREFIX_OVERRIDES[service] ?? service.toLowerCase().replace(/_/g, '');
  const isolated = /^(us|eu)-iso[a-z]*-/.test(region);
  const china = region.startsWith('cn-');
  const gov = region.startsWith('us-gov-');
  const global = AWS_GLOBAL_ENDPOINTS[prefix];
  if (isolated || (global && (china || gov))) {
    throw new Error(
      `--env-vars marks AWS_ENDPOINT_URL_${service} "${REAL_AWS_SENTINEL}", but ${displayUntrustedValue(region)} ` +
        `has no known real ${service} endpoint. Set AWS_ENDPOINT_URL_${service} to the real ` +
        'endpoint URL instead (a literal URL is passed through as-is).'
    );
  }
  if (global) {
    if (global.signingRegion !== region) {
      throw new Error(
        `--env-vars marks AWS_ENDPOINT_URL_${service} "${REAL_AWS_SENTINEL}", but ${service} is served by one ` +
          `global endpoint (https://${global.hostname}) that accepts only requests signed for ` +
          `${global.signingRegion}, and an SDK signs a request to an explicit endpoint for the workload's region ` +
          `(${displayUntrustedValue(region)}), which that endpoint refuses. Leave ${service} on AWS Emulator, or ` +
          `run the workload in ${global.signingRegion}.`
      );
    }
    return `https://${global.hostname}`;
  }
  return `https://${prefix}.${region}.${china ? 'amazonaws.com.cn' : 'amazonaws.com'}`;
}

const SERVICE_NAMESPACE_ALIASES: Readonly<Record<string, readonly string[]>> = {
  EVENTBRIDGE: ['EVENTS'],
  SFN: ['STEPFUNCTIONS'],
  CLOUDWATCHLOGS: ['LOGS'],
  COGNITOIDENTITYPROVIDER: ['COGNITO'],
  COGNITOIDENTITY: ['COGNITO'],
  FIREHOSE: ['KINESISFIREHOSE'],
  OPENSEARCH: ['OPENSEARCHSERVICE'],
  ELASTICSEARCHSERVICE: ['ELASTICSEARCH'],
};

export function resourceTypeMatchesService(
  resourceType: string,
  services: readonly string[]
): boolean {
  const ns = /^AWS::([A-Za-z0-9]+)::/.exec(resourceType)?.[1]?.toUpperCase();
  if (!ns) return false;
  return services.some((s) => {
    const id = s.replace(/_/g, '').toUpperCase();
    return id === ns || (SERVICE_NAMESPACE_ALIASES[id] ?? []).includes(ns);
  });
}

const MISSING_LIST_LIMIT = 10;

export interface MixedModeStateProviderOptions {
  emulator: LocalStateProvider;
  real: LocalStateProvider;
  realServices: readonly string[];
}

export function createMixedModeStateProvider(
  opts: MixedModeStateProviderOptions
): LocalStateProvider {
  const { real, emulator, realServices } = opts;
  const swaps = new Map<string, string>();
  let lastServed: LocalStateRecord | undefined;
  let lastReal: LocalStateRecord | undefined;
  const warned = new Set<string>();
  const warnedEmulator = new Set<string>();
  const deferEmulatorMiss = (stackName: string): void => {
    if (warnedEmulator.has(stackName)) return;
    if (warnDeferredEmulatorMiss(emulator, stackName)) warnedEmulator.add(stackName);
  };
  const ambiguous = new Set<string>();
  const swap = (v: string): string => (ambiguous.has(v) ? v : (swaps.get(v) ?? v));
  const excepted = (res: ResourceState): boolean =>
    resourceTypeMatchesService(res.resourceType, realServices);
  const provider: LocalStateProvider = {
    label: emulator.label,
    async load(stackName, synthRegion): Promise<LocalStateRecord | undefined> {
      // Let both reads settle before throwing: the caller disposes this provider on a throw.
      const [es, rs] = await Promise.allSettled([
        emulator.load(stackName, synthRegion),
        real.load(stackName, synthRegion),
      ]);
      if (es.status === 'rejected') throw es.reason;
      if (rs.status === 'rejected') throw rs.reason;
      const e = es.value;
      const r = rs.value;
      swaps.clear();
      ambiguous.clear();
      lastServed = undefined;
      lastReal = r;
      if (!r) {
        if (e && !warned.has(stackName) && Object.values(e.resources).some(excepted)) {
          warned.add(stackName);
          const why = real.getLastLoadError?.();
          getLogger().warn(
            `${emulator.label}: stack ${displayUntrustedValue(stackName)} could not be read from real AWS` +
              `${why ? ` (${why})` : ''}; resources of the services marked "${REAL_AWS_SENTINEL}" ` +
              `(${realServices.join(', ')}) keep their AWS Emulator names. Override them with --env-vars, ` +
              'or deploy the stack to real AWS too.'
          );
        }
        if (!e) deferEmulatorMiss(stackName);
        return e ? { ...e, realSideUnread: true, realSideLogicalIds: [] } : e;
      }
      if (!e) {
        const resources: Record<string, ResourceState> = {};
        const dropped: string[] = [];
        for (const [id, res] of Object.entries(r.resources)) {
          if (excepted(res)) resources[id] = res;
          else
            dropped.push(
              `${displayUntrustedValue(id)} (${displayUntrustedValue(res.resourceType)})`
            );
        }
        if (dropped.length === 0) deferEmulatorMiss(stackName);
        if (dropped.length > 0 && !warnedEmulator.has(stackName)) {
          warnedEmulator.add(stackName);
          const why = emulator.getLastLoadError?.();
          const shown = dropped.slice(0, MISSING_LIST_LIMIT).join(', ');
          const more =
            dropped.length > MISSING_LIST_LIMIT
              ? ` and ${dropped.length - MISSING_LIST_LIMIT} more`
              : '';
          getLogger().warn(
            `${emulator.label}: stack ${displayUntrustedValue(stackName)} could not be read from AWS Emulator` +
              `${why ? ` (${why})` : ''}, only from real AWS; resources outside the services marked ` +
              `"${REAL_AWS_SENTINEL}" (${realServices.join(', ')}) stay unresolved: ${shown}${more}. Deploy the ` +
              'stack into AWS Emulator under the same stack name (the same CDK context, e.g. -c stage=dev), or ' +
              'override them with --env-vars.'
          );
        }
        return {
          resources,
          outputs: {},
          region: r.region,
          realSideLogicalIds: Object.keys(resources),
        };
      }
      const seen = new Set<string>();
      for (const res of Object.values(e.resources)) {
        if (!res.physicalId) continue;
        if (seen.has(res.physicalId)) ambiguous.add(res.physicalId);
        seen.add(res.physicalId);
      }
      const resources: Record<string, ResourceState> = { ...e.resources };
      const fromReal: string[] = [];
      for (const [id, res] of Object.entries(r.resources)) {
        if (!excepted(res)) continue;
        fromReal.push(id);
        const emuRes = e.resources[id];
        if (emuRes?.physicalId && res.physicalId && emuRes.physicalId !== res.physicalId) {
          swaps.set(emuRes.physicalId, res.physicalId);
        }
        resources[id] = res;
      }
      const outputs: Record<string, string> = {};
      for (const [k, v] of Object.entries(e.outputs)) outputs[k] = swap(v);
      return { resources, outputs, region: e.region, realSideLogicalIds: fromReal };
    },
    buildCrossStackResolver: (region) => emulator.buildCrossStackResolver(region),
    dispose(): void {
      try {
        emulator.dispose();
      } finally {
        real.dispose();
      }
    },
  };
  const merge = provider.load.bind(provider);
  provider.load = async (stackName, synthRegion) => {
    const served = await merge(stackName, synthRegion);
    lastServed = served;
    return served;
  };
  if (emulator.resolveDeployedFunctionEnv) {
    const fn = emulator.resolveDeployedFunctionEnv.bind(emulator);
    provider.resolveDeployedFunctionEnv = async (id) => {
      const env = await fn(id);
      if (!env) return env;
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(env)) out[k] = swap(v);
      return out;
    };
  }
  // Never send an emulator name to real AWS: no real counterpart means no role.
  if (real.resolveLambdaExecutionRoleArn) {
    const fn = real.resolveLambdaExecutionRoleArn.bind(real);
    provider.resolveLambdaExecutionRoleArn = async (id) => {
      const realId = realCounterpart(id, LAMBDA_FUNCTION, lastServed, lastReal);
      return realId === undefined ? undefined : fn(realId);
    };
  }
  if (real.resolveAgentCoreRuntimeRoleArn) {
    const fn = real.resolveAgentCoreRuntimeRoleArn.bind(real);
    provider.resolveAgentCoreRuntimeRoleArn = async (id) => {
      const realId = realCounterpart(id, AGENTCORE_RUNTIME, lastServed, lastReal);
      return realId === undefined ? undefined : fn(realId);
    };
  }
  // Never send an emulator physical ID to real AWS.
  if (emulator.resolveAttribute || real.resolveAttribute) {
    provider.resolveAttribute = async (logicalId, resourceType, physicalId, attribute) => {
      const fromReal = lastServed?.realSideLogicalIds?.includes(logicalId) === true;
      if (!fromReal) {
        return emulator.resolveAttribute
          ? emulator.resolveAttribute(logicalId, resourceType, physicalId, attribute)
          : { reason: 'the AWS Emulator side cannot read attributes back', notAttempted: true };
      }
      const realRecord = Object.hasOwn(lastReal?.resources ?? {}, logicalId)
        ? lastReal?.resources[logicalId]
        : undefined;
      if (
        !real.resolveAttribute ||
        realRecord?.resourceType !== resourceType ||
        realRecord.physicalId !== physicalId
      ) {
        return { reason: 'the real AWS record of the resource is not the one substituted' };
      }
      return real.resolveAttribute(logicalId, resourceType, realRecord.physicalId, attribute);
    };
  }
  if (real.resolveTemplateSsmParameters) {
    provider.resolveTemplateSsmParameters = real.resolveTemplateSsmParameters.bind(real);
  }
  if (emulator.getLastLoadError) {
    provider.getLastLoadError = emulator.getLastLoadError.bind(emulator);
  }
  return provider;
}

const LAMBDA_FUNCTION = 'AWS::Lambda::Function';
const AGENTCORE_RUNTIME = 'AWS::BedrockAgentCore::Runtime';

function realCounterpart(
  id: string,
  resourceType: string,
  served: LocalStateRecord | undefined,
  realRecord: LocalStateRecord | undefined
): string | undefined {
  if (!served || !realRecord) return undefined;
  const logicalIds = Object.entries(served.resources)
    .filter(([, res]) => res.resourceType === resourceType && res.physicalId === id)
    .map(([logicalId]) => logicalId);
  if (logicalIds.length !== 1) return undefined;
  const real = realRecord.resources[logicalIds[0]!];
  return real?.resourceType === resourceType && real.physicalId ? real.physicalId : undefined;
}

export function withRealSideRoleLookups(
  emulator: LocalStateProvider,
  createReal: () => LocalStateProvider
): LocalStateProvider {
  let real: LocalStateProvider | undefined;
  let disposed = false;
  let last:
    | { stackName: string; synthRegion: string | undefined; record: LocalStateRecord }
    | undefined;
  let realRecord: Promise<LocalStateRecord | undefined> | undefined;
  const warned = new Set<string>();
  const live = (): void => {
    if (disposed) throw new Error('mixed-mode state provider used after dispose()');
  };
  const realProvider = (): LocalStateProvider => (real ??= createReal());
  const lookup = async (
    id: string,
    resourceType: string,
    resolverOf: (
      p: LocalStateProvider
    ) => ((realId: string) => Promise<string | undefined>) | undefined
  ): Promise<string | undefined> => {
    live();
    if (!last) return undefined;
    const current = last;
    try {
      const resolve = resolverOf(realProvider());
      if (!resolve) return undefined;
      realRecord ??= realProvider().load(current.stackName, current.synthRegion);
      const realId = realCounterpart(id, resourceType, current.record, await realRecord);
      return realId === undefined ? undefined : await resolve(realId);
    } catch (err) {
      if (!warned.has(current.stackName)) {
        warned.add(current.stackName);
        getLogger().warn(
          `${emulator.label}: the real AWS copy of stack ${displayUntrustedValue(current.stackName)} could not be ` +
            `read for the role to assume: ${describeAwsFailureForWarn(err, 'real-AWS role lookup')}.`
        );
      }
      return undefined;
    }
  };
  const provider: LocalStateProvider = {
    label: emulator.label,
    async load(stackName, synthRegion): Promise<LocalStateRecord | undefined> {
      live();
      const loaded = await emulator.load(stackName, synthRegion);
      const record = loaded ? { ...loaded, realSideLogicalIds: [] } : undefined;
      last = record ? { stackName, synthRegion, record } : undefined;
      realRecord = undefined;
      return record;
    },
    buildCrossStackResolver: (region) => emulator.buildCrossStackResolver(region),
    resolveLambdaExecutionRoleArn: (id) =>
      lookup(id, LAMBDA_FUNCTION, (p) => p.resolveLambdaExecutionRoleArn?.bind(p)),
    resolveAgentCoreRuntimeRoleArn: (id) =>
      lookup(id, AGENTCORE_RUNTIME, (p) => p.resolveAgentCoreRuntimeRoleArn?.bind(p)),
    dispose(): void {
      if (disposed) return;
      disposed = true;
      try {
        emulator.dispose();
      } finally {
        real?.dispose();
      }
    },
  };
  if (emulator.resolveDeployedFunctionEnv) {
    provider.resolveDeployedFunctionEnv = emulator.resolveDeployedFunctionEnv.bind(emulator);
  }
  if (emulator.resolveTemplateSsmParameters) {
    provider.resolveTemplateSsmParameters = emulator.resolveTemplateSsmParameters.bind(emulator);
  }
  if (emulator.resolveAttribute) {
    provider.resolveAttribute = emulator.resolveAttribute.bind(emulator);
  }
  if (emulator.getLastLoadError) {
    provider.getLastLoadError = emulator.getLastLoadError.bind(emulator);
  }
  return provider;
}

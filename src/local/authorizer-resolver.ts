import type { StackInfo } from '../synthesis/assembly-reader.js';
import { firstUsableRegion } from './dynamic-reference-resolver.js';
import type { CloudFormationTemplate, TemplateResource } from '../types/resource.js';
import { RouteDiscoveryError } from '../utils/error-handler.js';
import { getLogger } from '../utils/logger.js';
import { displayUntrustedValue } from '../utils/assembly-path.js';
import { displayIdent, displayStackName } from '../utils/ident-display.js';
import { stringifyValue } from '../utils/stringify.js';
import { isFunctionUrlOacFronted } from './cors-handler.js';
import { resolveLambdaArnIntrinsic as resolveLambdaArnShared } from './intrinsic-lambda-arn.js';
import { pickRefLogicalId } from './intrinsic-utils.js';
import { getEmbedConfig } from './embed-config.js';
import { substituteAgainstState, type SubstitutionContext } from './state-resolver.js';

export type RouteAuthSetting<T> =
  | { state: 'enforced'; value: T }
  | { state: 'unresolved'; stackName: string; raw: unknown; reason: string };

export interface LambdaTokenAuthorizer {
  kind: 'lambda-token';
  logicalId: string;
  lambdaLogicalId: string;
  tokenHeader: string;
  resultTtlSeconds: number;
  identityValidation?: RouteAuthSetting<string>;
  declaredAt: string;
}

export interface LambdaRequestAuthorizer {
  kind: 'lambda-request';
  logicalId: string;
  lambdaLogicalId: string;
  identitySources: ReadonlyArray<IdentitySourceSelector>;
  resultTtlSeconds: number;
  apiVersion: 'v1' | 'v2';
  declaredAt: string;
}

export interface CognitoPoolRef {
  userPoolArn: string;
  region: string;
  userPoolId: string;
  /**
   * Stand-in for an unresolved `ProviderARNs[]` entry; if every pool is one, `iss` is not matched
   * and any token passes.
   */
  placeholder?: true;
}

export interface CognitoUserPoolAuthorizer {
  kind: 'cognito';
  logicalId: string;
  pools: ReadonlyArray<CognitoPoolRef>;
  userPoolArn: string;
  region: string;
  userPoolId: string;
  /** Raw `ProviderARNs[]` entries, index-aligned with `pools`. */
  pending?: { stackName: string; providerArns: readonly unknown[] };
  scopes?: RouteAuthSetting<readonly string[]>;
  /**
   * API Gateway matches a Cognito authorizer's `IdentityValidationExpression` against `aud`, which
   * access tokens lack.
   */
  identityValidation?: RouteAuthSetting<string>;
  /** Lower-cased header from `IdentitySource`; absent means `authorization`. */
  tokenHeader?: string;
  // No audience check: the template lacks the app client id, and deployed REST v1 Cognito
  // authorizers match this.
  declaredAt: string;
}

export interface JwtAuthorizer {
  kind: 'jwt';
  logicalId: string;
  issuer: string;
  audience: ReadonlyArray<string>;
  region?: string;
  userPoolId?: string;
  pending?: { stackName: string; issuer: unknown; audience: readonly unknown[] };
  scopes?: RouteAuthSetting<readonly string[]>;
  /** Lower-cased header from `IdentitySource`; absent means `authorization`. */
  tokenHeader?: string;
  /** A `$request.querystring.<name>` `IdentitySource`: the token is read from that parameter. */
  tokenQuery?: string;
  declaredAt: string;
}

export interface IamAuthorizer {
  kind: 'iam';
  logicalId: 'AWS_IAM';
  declaredAt: string;
  /**
   * Function URLs only. Relaxes `--strict-sigv4` for unavailable local credentials or a foreign
   * access key id; a bad signature under the local key is still denied.
   */
  oacFronted?: boolean;
  /** SigV4 credential-scope service: `execute-api` (REST) or `lambda` (Function URL). */
  signingService: 'execute-api' | 'lambda';
  /** The stack's literal region, when it has one; the scope region must then match it. */
  region?: string;
}

export type AuthorizerInfo =
  | LambdaTokenAuthorizer
  | LambdaRequestAuthorizer
  | CognitoUserPoolAuthorizer
  | JwtAuthorizer
  | IamAuthorizer;

export type IdentitySourceSelector =
  | { kind: 'header'; name: string }
  | { kind: 'query'; name: string }
  | { kind: 'context'; name: string }
  | { kind: 'stage-variable'; name: string };

export function resolveRestV1Authorizer(
  authorizerLogicalId: string,
  template: CloudFormationTemplate,
  stackName: string,
  declaredAt: string
): AuthorizerInfo {
  const authResource = template.Resources?.[authorizerLogicalId];
  if (!authResource || authResource.Type !== 'AWS::ApiGateway::Authorizer') {
    throw new RouteDiscoveryError(
      `${displayStackName(declaredAt)}: AuthorizerId ${displayIdent(authorizerLogicalId)} does not point at an AWS::ApiGateway::Authorizer in stack ${displayStackName(stackName)}.`
    );
  }
  const props = authResource.Properties ?? {};
  const type = props['Type'];

  if (type === 'TOKEN') {
    const lambdaLogicalId = resolveLambdaArn(
      props['AuthorizerUri'],
      `${displayStackName(stackName)}/${displayIdent(authorizerLogicalId)}.AuthorizerUri`
    );
    const identitySource =
      typeof props['IdentitySource'] === 'string'
        ? props['IdentitySource']
        : 'method.request.header.Authorization';
    const tokenHeader = parseRestV1HeaderSelector(identitySource, stackName, authorizerLogicalId);
    const ttl = parseTtl(props['AuthorizerResultTtlInSeconds'], 300, 3600);
    const identityValidation = parseIdentityValidationSetting(
      props['IdentityValidationExpression'],
      stackName
    );
    return {
      kind: 'lambda-token',
      logicalId: authorizerLogicalId,
      lambdaLogicalId,
      tokenHeader,
      resultTtlSeconds: ttl,
      ...(identityValidation && { identityValidation }),
      declaredAt,
    };
  }

  if (type === 'REQUEST') {
    const lambdaLogicalId = resolveLambdaArn(
      props['AuthorizerUri'],
      `${displayStackName(stackName)}/${displayIdent(authorizerLogicalId)}.AuthorizerUri`
    );
    const identitySources = parseRestV1IdentitySources(
      typeof props['IdentitySource'] === 'string' ? props['IdentitySource'] : ''
    );
    const ttl = parseTtl(props['AuthorizerResultTtlInSeconds'], 300, 3600);
    return {
      kind: 'lambda-request',
      logicalId: authorizerLogicalId,
      lambdaLogicalId,
      identitySources,
      resultTtlSeconds: ttl,
      apiVersion: 'v1',
      declaredAt,
    };
  }

  if (type === 'COGNITO_USER_POOLS') {
    const arns = props['ProviderARNs'];
    if (!Array.isArray(arns) || arns.length === 0) {
      throw new RouteDiscoveryError(
        `${displayStackName(stackName)}/${displayIdent(authorizerLogicalId)}: COGNITO_USER_POOLS authorizer is missing ProviderARNs.`
      );
    }
    let anyIntrinsic = false;
    const pools: CognitoPoolRef[] = arns.map((entry, idx) => {
      const location = `${displayStackName(stackName)}/${displayIdent(authorizerLogicalId)}.ProviderARNs[${idx}]`;
      if (isIntrinsicObject(entry)) {
        anyIntrinsic = true;
        return cognitoPlaceholderPool(authorizerLogicalId);
      }
      if (typeof entry !== 'string') {
        throw new RouteDiscoveryError(
          `${location}: must be a literal string or an intrinsic (got ${shortJson(entry)}).`
        );
      }
      const parsed = parseCognitoUserPoolArn(entry, location);
      return { userPoolArn: entry, region: parsed.region, userPoolId: parsed.userPoolId };
    });
    const identityValidation = parseIdentityValidationSetting(
      props['IdentityValidationExpression'],
      stackName
    );
    const tokenHeader = nonDefaultTokenHeader(
      parseRestV1IdentitySources(
        typeof props['IdentitySource'] === 'string' ? props['IdentitySource'] : ''
      )
    );
    return {
      ...buildCognitoAuthorizer(
        authorizerLogicalId,
        pools,
        declaredAt,
        anyIntrinsic ? { stackName, providerArns: arns } : undefined
      ),
      ...(identityValidation && { identityValidation }),
      ...(tokenHeader && { tokenHeader }),
    };
  }

  throw new RouteDiscoveryError(
    `${displayStackName(stackName)}/${displayIdent(authorizerLogicalId)}: AWS::ApiGateway::Authorizer.Type ${displayIdent(stringifyValue(type))} is not supported by ${getEmbedConfig().cliName} start-api (only TOKEN / REQUEST / COGNITO_USER_POOLS are accepted at the Authorizer resource).`
  );
}

export function resolveHttpApiAuthorizer(
  authorizerLogicalId: string,
  routeAuthorizationScopes: unknown,
  template: CloudFormationTemplate,
  stackName: string,
  declaredAt: string
): AuthorizerInfo {
  const authResource = template.Resources?.[authorizerLogicalId];
  if (!authResource || authResource.Type !== 'AWS::ApiGatewayV2::Authorizer') {
    throw new RouteDiscoveryError(
      `${displayStackName(declaredAt)}: AuthorizerId ${displayIdent(authorizerLogicalId)} does not point at an AWS::ApiGatewayV2::Authorizer in stack ${displayStackName(stackName)}.`
    );
  }
  const props = authResource.Properties ?? {};
  const authType = props['AuthorizerType'];

  if (authType === 'REQUEST') {
    const lambdaLogicalId = resolveLambdaArn(
      props['AuthorizerUri'],
      `${displayStackName(stackName)}/${displayIdent(authorizerLogicalId)}.AuthorizerUri`
    );
    const identitySources = parseHttpV2IdentitySources(props['IdentitySource']);
    const ttl = parseTtl(props['AuthorizerResultTtlInSeconds'], 0, 3600);
    return {
      kind: 'lambda-request',
      logicalId: authorizerLogicalId,
      lambdaLogicalId,
      identitySources,
      resultTtlSeconds: ttl,
      apiVersion: 'v2',
      declaredAt,
    };
  }

  if (authType === 'JWT') {
    const jwt = props['JwtConfiguration'];
    if (!jwt || typeof jwt !== 'object') {
      throw new RouteDiscoveryError(
        `${displayStackName(stackName)}/${displayIdent(authorizerLogicalId)}: AWS::ApiGatewayV2::Authorizer.JwtConfiguration is required for AuthorizerType=JWT.`
      );
    }
    const obj = jwt as Record<string, unknown>;
    const rawIssuer = obj['Issuer'];
    const issuerIsIntrinsic = isIntrinsicObject(rawIssuer);
    if (!issuerIsIntrinsic && (typeof rawIssuer !== 'string' || rawIssuer.length === 0)) {
      throw new RouteDiscoveryError(
        `${displayStackName(stackName)}/${displayIdent(authorizerLogicalId)}: JwtConfiguration.Issuer must be a string or an intrinsic.`
      );
    }
    const audienceRaw = obj['Audience'];
    const rawAudience: readonly unknown[] = Array.isArray(audienceRaw) ? audienceRaw : [];
    const audienceIsIntrinsic = rawAudience.some(isIntrinsicObject);
    const scopes = parseScopesSetting(routeAuthorizationScopes, stackName);
    const jwtSources = parseHttpV2IdentitySources(props['IdentitySource']);
    const tokenQuery = jwtSources[0]?.kind === 'query' ? jwtSources[0].name : undefined;
    const tokenHeader = tokenQuery === undefined ? nonDefaultTokenHeader(jwtSources) : undefined;
    if (issuerIsIntrinsic || audienceIsIntrinsic) {
      return {
        ...buildJwtAuthorizer(
          authorizerLogicalId,
          jwtPlaceholderIssuer(authorizerLogicalId),
          [],
          declaredAt
        ),
        pending: { stackName, issuer: rawIssuer, audience: rawAudience },
        ...(scopes && { scopes }),
        ...(tokenHeader && { tokenHeader }),
        ...(tokenQuery && { tokenQuery }),
      };
    }
    return {
      ...buildJwtAuthorizer(
        authorizerLogicalId,
        rawIssuer as string,
        rawAudience.filter((s): s is string => typeof s === 'string'),
        declaredAt
      ),
      ...(scopes && { scopes }),
      ...(tokenHeader && { tokenHeader }),
      ...(tokenQuery && { tokenQuery }),
    };
  }

  throw new RouteDiscoveryError(
    `${displayStackName(stackName)}/${displayIdent(authorizerLogicalId)}: AWS::ApiGatewayV2::Authorizer.AuthorizerType ${displayIdent(stringifyValue(authType))} is not supported by ${getEmbedConfig().cliName} start-api (only REQUEST / JWT).`
  );
}

class AuthorizerLambdaUnresolvableError extends RouteDiscoveryError {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
    this.name = 'AuthorizerLambdaUnresolvableError';
    // The parent constructor resets the prototype; re-apply so `instanceof` works.
    Object.setPrototypeOf(this, AuthorizerLambdaUnresolvableError.prototype);
  }
}

function resolveLambdaArn(value: unknown, location: string): string {
  const outcome = resolveLambdaArnShared(value);
  if (outcome.kind === 'resolved' && outcome.streaming === true) {
    throw new AuthorizerLambdaUnresolvableError(
      `${location}: the response-streaming Lambda URI ('2021-11-15/functions/<fn>/response-streaming-invocations') is only valid on a REST API Lambda proxy integration, not on an authorizer (got ${shortJson(value)}).`
    );
  }
  if (outcome.kind === 'resolved') return outcome.logicalId;
  throw new AuthorizerLambdaUnresolvableError(
    `${location}: ${outcome.detail} (got ${shortJson(value)}). Only { Ref }, { Fn::GetAtt: [..., 'Arn'] }, the REST v1 invoke-ARN Fn::Join wrapper, and the Fn::Sub invoke-ARN wrapper are supported.`
  );
}

function parseRestV1HeaderSelector(
  identitySource: string,
  stackName: string,
  authorizerLogicalId: string
): string {
  const m = /^method\.request\.header\.([A-Za-z0-9-_]+)$/.exec(identitySource.trim());
  if (!m) {
    throw new RouteDiscoveryError(
      `${displayStackName(stackName)}/${displayIdent(authorizerLogicalId)}: TOKEN authorizer IdentitySource ${displayIdent(identitySource)} must be 'method.request.header.<HeaderName>'.`
    );
  }
  return m[1]!.toLowerCase();
}

function parseRestV1IdentitySources(raw: string): IdentitySourceSelector[] {
  const out: IdentitySourceSelector[] = [];
  for (const tokenRaw of raw.split(',')) {
    const token = tokenRaw.trim();
    if (token.length === 0) continue;
    const headerMatch = /^method\.request\.header\.([A-Za-z0-9-_]+)$/.exec(token);
    if (headerMatch) {
      out.push({ kind: 'header', name: headerMatch[1]!.toLowerCase() });
      continue;
    }
    const queryMatch = /^method\.request\.querystring\.([A-Za-z0-9-_]+)$/.exec(token);
    if (queryMatch) {
      out.push({ kind: 'query', name: queryMatch[1]! });
      continue;
    }
    const contextMatch = /^context\.([A-Za-z0-9._-]+)$/.exec(token);
    if (contextMatch) {
      out.push({ kind: 'context', name: contextMatch[1]! });
      continue;
    }
    const stageMatch = /^stageVariables\.([A-Za-z0-9._-]+)$/.exec(token);
    if (stageMatch) {
      out.push({ kind: 'stage-variable', name: stageMatch[1]! });
      continue;
    }
    out.push({ kind: 'header', name: token.toLowerCase() });
  }
  return out;
}

function nonDefaultTokenHeader(sources: IdentitySourceSelector[]): string | undefined {
  const header = sources.find((s) => s.kind === 'header');
  return header && header.name !== 'authorization' ? header.name : undefined;
}

function parseHttpV2IdentitySources(raw: unknown): IdentitySourceSelector[] {
  if (!Array.isArray(raw)) return [];
  const out: IdentitySourceSelector[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const headerMatch = /^\$request\.header\.([A-Za-z0-9-_]+)$/.exec(entry);
    if (headerMatch) {
      out.push({ kind: 'header', name: headerMatch[1]!.toLowerCase() });
      continue;
    }
    const queryMatch = /^\$request\.querystring\.([A-Za-z0-9-_]+)$/.exec(entry);
    if (queryMatch) {
      out.push({ kind: 'query', name: queryMatch[1]! });
      continue;
    }
    const contextMatch = /^\$context\.([A-Za-z0-9._-]+)$/.exec(entry);
    if (contextMatch) {
      out.push({ kind: 'context', name: contextMatch[1]! });
      continue;
    }
    const stageMatch = /^\$stageVariables\.([A-Za-z0-9._-]+)$/.exec(entry);
    if (stageMatch) {
      out.push({ kind: 'stage-variable', name: stageMatch[1]! });
      continue;
    }
    out.push({ kind: 'header', name: entry.toLowerCase() });
  }
  return out;
}

function parseCognitoUserPoolArn(
  arn: string,
  location: string
): { region: string; userPoolId: string } {
  const m = /^arn:aws[a-z0-9-]*:cognito-idp:([a-z0-9-]+):[0-9]+:userpool\/(.+)$/.exec(arn);
  if (!m) {
    throw new RouteDiscoveryError(
      `${location}: malformed Cognito User Pool ARN ${displayUntrustedValue(arn)}. Expected 'arn:aws:cognito-idp:<region>:<account>:userpool/<id>'.`
    );
  }
  return { region: m[1]!, userPoolId: m[2]! };
}

function parseCognitoIssuer(issuer: string): { region: string; userPoolId: string } | undefined {
  const m = /^https:\/\/cognito-idp\.([a-z0-9-]+)\.amazonaws\.com\/([^/]+)\/?$/.exec(issuer);
  if (!m) return undefined;
  return { region: m[1]!, userPoolId: m[2]! };
}

function isIntrinsicObject(value: unknown): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const NO_STATE_REASON = 'no state source is loaded for the stack';

function parseScopesSetting(
  raw: unknown,
  stackName: string
): RouteAuthSetting<readonly string[]> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (Array.isArray(raw)) {
    if (raw.length === 0) return undefined;
    if (raw.every((s): s is string => typeof s === 'string')) {
      return { state: 'enforced', value: raw };
    }
  }
  return { state: 'unresolved', stackName, raw, reason: NO_STATE_REASON };
}

function parseIdentityValidationSetting(
  raw: unknown,
  stackName: string
): RouteAuthSetting<string> | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw === 'string') return identityValidationFromString(raw, stackName, raw);
  return { state: 'unresolved', stackName, raw, reason: NO_STATE_REASON };
}

function identityValidationFromString(
  pattern: string,
  stackName: string,
  raw: unknown
): RouteAuthSetting<string> {
  try {
    compileIdentityValidation(pattern);
  } catch (err) {
    const detail = (err instanceof Error ? err.message : String(err)).replace(
      /^Invalid regular expression: \/.*\/[a-z]*: /s,
      ''
    );
    return {
      state: 'unresolved',
      stackName,
      raw,
      reason: `${displayUntrustedValue(pattern)} is not a pattern ${getEmbedConfig().cliName} start-api can evaluate (${detail})`,
    };
  }
  return { state: 'enforced', value: pattern };
}

const compiledIdentityValidation = new Map<string, RegExp>();

/**
 * Java regex over the WHOLE value. Compile unanchored first so `a)|(b` cannot drop an anchor; `u`
 * makes Java-only syntax throw.
 */
export function compileIdentityValidation(pattern: string): RegExp {
  let re = compiledIdentityValidation.get(pattern);
  if (!re) {
    new RegExp(pattern, 'u');
    re = new RegExp(`^(?:${pattern})$`, 'u');
    compiledIdentityValidation.set(pattern, re);
  }
  return re;
}

export function tokenHasAnyScope(
  scopeClaims: readonly unknown[],
  scopes: readonly string[]
): boolean {
  const granted = new Set<string>();
  for (const claim of scopeClaims) {
    const values = typeof claim === 'string' ? claim.split(' ') : Array.isArray(claim) ? claim : [];
    for (const v of values) if (typeof v === 'string' && v.length > 0) granted.add(v);
  }
  return scopes.some((s) => granted.has(s));
}

/** Names a nonexistent pool so the JWKS fetch fails into pass-through mode. */
export function jwtPlaceholderIssuer(logicalId: string): string {
  return `https://cognito-idp.us-east-1.amazonaws.com/us-east-1_${getEmbedConfig().binaryName}placeholder${logicalId}`;
}

function cognitoPlaceholderPool(logicalId: string): CognitoPoolRef {
  const userPoolId = `us-east-1_${getEmbedConfig().binaryName}placeholder${logicalId}`;
  return {
    userPoolArn: `arn:aws:cognito-idp:us-east-1:000000000000:userpool/${userPoolId}`,
    region: 'us-east-1',
    userPoolId,
    placeholder: true,
  };
}

function buildCognitoAuthorizer(
  logicalId: string,
  pools: CognitoPoolRef[],
  declaredAt: string,
  pending: CognitoUserPoolAuthorizer['pending']
): CognitoUserPoolAuthorizer {
  const first = pools[0]!;
  return {
    kind: 'cognito',
    logicalId,
    pools,
    userPoolArn: first.userPoolArn,
    region: first.region,
    userPoolId: first.userPoolId,
    ...(pending && { pending }),
    declaredAt,
  };
}

const COGNITO_USERPOOL_TYPE = 'AWS::Cognito::UserPool';
const COGNITO_USERPOOL_ID = /^([a-z]{2}(?:-[a-z]+)+-\d+)_[0-9A-Za-z]+$/;

/**
 * cfn state has no `Arn`; a user pool's physical id is its pool id. Only region and pool id are
 * read back, so the account is filler.
 */
export function userPoolArnFromState(
  raw: unknown,
  context: SubstitutionContext
): string | undefined {
  if (!isIntrinsicObject(raw)) return undefined;
  const getAtt = (raw as Record<string, unknown>)['Fn::GetAtt'];
  let logicalId: string | undefined;
  if (Array.isArray(getAtt) && getAtt.length === 2 && getAtt[1] === 'Arn') {
    logicalId = typeof getAtt[0] === 'string' ? getAtt[0] : undefined;
  } else if (typeof getAtt === 'string' && getAtt.endsWith('.Arn')) {
    logicalId = getAtt.slice(0, -'.Arn'.length);
  }
  if (logicalId === undefined) return undefined;
  const record = context.resources[logicalId];
  if (!record || record.resourceType !== COGNITO_USERPOOL_TYPE) return undefined;
  if (record.attributes?.['Arn'] !== undefined) return undefined;
  const match = COGNITO_USERPOOL_ID.exec(record.physicalId);
  if (!match) return undefined;
  const partition = context.pseudoParameters?.partition ?? 'aws';
  const account = context.pseudoParameters?.accountId ?? '000000000000';
  return `arn:${partition}:cognito-idp:${match[1]}:${account}:userpool/${record.physicalId}`;
}

export function describeRouteForWarning(route: { method: string; pathPattern: string }): string {
  return `route ${displayIdent(route.method)} ${displayIdent(route.pathPattern)}`;
}

function buildJwtAuthorizer(
  logicalId: string,
  issuer: string,
  audience: ReadonlyArray<string>,
  declaredAt: string
): JwtAuthorizer {
  const cognito = parseCognitoIssuer(issuer);
  return {
    kind: 'jwt',
    logicalId,
    issuer,
    audience,
    ...(cognito && { region: cognito.region, userPoolId: cognito.userPoolId }),
    declaredAt,
  };
}

export function resolveJwtAuthorizerIntrinsics(
  routes: readonly RouteWithAuth[],
  contextFor: (stackName: string) => SubstitutionContext | undefined,
  warned: Set<string> = new Set<string>()
): RouteWithAuth[] {
  const warnOnce = (key: string, message: string): void => {
    if (warned.has(key)) return;
    warned.add(key);
    getLogger().warn(message);
  };
  const cli = getEmbedConfig().cliName;
  const hint =
    'Deploy the stack and pass --from-state (or --from-cfn-stack) for real signature verification.';
  const resolveIssuerAndPools = (entry: RouteWithAuth): RouteWithAuth => {
    const auth = entry.authorizer;
    if (!auth || (auth.kind !== 'jwt' && auth.kind !== 'cognito') || !auth.pending) return entry;
    const { stackName } = auth.pending;
    const label = `${displayStackName(stackName)}/${displayIdent(auth.logicalId)}`;
    const routeLabel = describeRouteForWarning(entry.route);
    const routeKey = `${entry.route.declaredAt}\0${entry.route.method}\0${entry.route.pathPattern}`;
    const context = contextFor(stackName);
    const resolveString = (value: unknown): { value: string } | { reason: string } => {
      if (typeof value === 'string') return { value };
      if (!context) return { reason: 'no state source is loaded for the stack' };
      const result = substituteAgainstState(value, context);
      if (
        result.kind === 'literal' &&
        typeof result.value === 'string' &&
        result.value.length > 0
      ) {
        return { value: result.value };
      }
      return { reason: result.kind === 'unresolved' ? result.reason : 'resolved to a non-string' };
    };

    if (auth.kind === 'cognito') {
      const providerArns = auth.pending.providerArns;
      const outcomes = auth.pools.map((pool, idx) => {
        const raw = providerArns[idx];
        if (!isIntrinsicObject(raw)) return { pool, real: true as const };
        const derived = context ? userPoolArnFromState(raw, context) : undefined;
        const r = derived !== undefined ? { value: derived } : resolveString(raw);
        if ('value' in r) {
          const m = /^arn:aws[a-z0-9-]*:cognito-idp:([a-z0-9-]+):[0-9]+:userpool\/(.+)$/.exec(
            r.value
          );
          if (m) {
            return {
              pool: { userPoolArn: r.value, region: m[1]!, userPoolId: m[2]! },
              real: true as const,
            };
          }
          return {
            pool,
            real: false as const,
            idx,
            reason: 'it resolved to a value that is not a Cognito user pool ARN',
          };
        }
        return { pool, real: false as const, idx, reason: r.reason };
      });
      const realPools = outcomes.filter((o) => o.real).map((o) => o.pool);
      for (const o of outcomes) {
        if (o.real) continue;
        // Drop the placeholder beside a real pool: its issuer is predictable, so it would admit
        // any token naming it.
        const effect =
          realPools.length > 0
            ? `a token from that pool is rejected on ${routeLabel} (the other pools are verified for real)`
            : `JWKS pass-through admits every Bearer token on ${routeLabel}`;
        warnOnce(
          `${routeKey}\0${stackName}\0${auth.logicalId}\0provider${o.idx}`,
          `${label}.ProviderARNs[${o.idx}] is an intrinsic ${cli} start-api could not resolve (${o.reason}), so ${effect}. ${hint}`
        );
      }
      const allResolved = realPools.length === auth.pools.length;
      // Keep `pending` only while nothing resolved: it must stay index-aligned with `pools`.
      return {
        ...entry,
        authorizer: {
          ...buildCognitoAuthorizer(
            auth.logicalId,
            realPools.length > 0 ? realPools : outcomes.map((o) => o.pool),
            auth.declaredAt,
            allResolved || realPools.length > 0 ? undefined : auth.pending
          ),
          ...(auth.scopes && { scopes: auth.scopes }),
          ...(auth.identityValidation && { identityValidation: auth.identityValidation }),
        },
      };
    }

    const { issuer, audience } = auth.pending;
    const issuerResult = resolveString(issuer);
    if (!('value' in issuerResult)) {
      warnOnce(
        `${routeKey}\0${stackName}\0${auth.logicalId}\0issuer`,
        `${label}: JwtConfiguration.Issuer is an intrinsic ${cli} start-api could not resolve ` +
          `(${issuerResult.reason}), so JWKS pass-through admits every token on ${routeLabel}. ${hint}`
      );
      return entry;
    }
    const resolvedAudience: string[] = [];
    const unresolvedAudience: number[] = [];
    let firstReason: string | undefined;
    audience.forEach((value, idx) => {
      if (typeof value !== 'string' && !isIntrinsicObject(value)) return;
      const r = resolveString(value);
      if ('value' in r) {
        resolvedAudience.push(r.value);
      } else {
        unresolvedAudience.push(idx);
        firstReason ??= r.reason;
      }
    });
    if (unresolvedAudience.length > 0) {
      warnOnce(
        `${routeKey}\0${stackName}\0${auth.logicalId}\0audience`,
        `${label}: JwtConfiguration.Audience ${unresolvedAudience.map((i) => `[${i}]`).join(', ')} could not be resolved ` +
          `(${firstReason}), so the token audience is not checked on ${routeLabel} (signature, issuer and expiry still are).`
      );
    }
    return {
      ...entry,
      authorizer: {
        ...buildJwtAuthorizer(
          auth.logicalId,
          issuerResult.value,
          unresolvedAudience.length > 0 ? [] : resolvedAudience,
          auth.declaredAt
        ),
        ...(auth.scopes && { scopes: auth.scopes }),
      },
    };
  };
  return routes.map((entry) => resolveRouteAuthSettings(resolveIssuerAndPools(entry), contextFor));
}

/** Scopes resolve all-or-nothing: a partial list would reject tokens the deployed API accepts. */
function resolveRouteAuthSettings(
  entry: RouteWithAuth,
  contextFor: (stackName: string) => SubstitutionContext | undefined
): RouteWithAuth {
  let auth = entry.authorizer;
  if (!auth) return entry;
  if ((auth.kind === 'jwt' || auth.kind === 'cognito') && auth.scopes?.state === 'unresolved') {
    auth = {
      ...auth,
      scopes: resolveScopesFromState(auth.scopes, contextFor(auth.scopes.stackName)),
    };
  }
  if (
    (auth.kind === 'lambda-token' || auth.kind === 'cognito') &&
    auth.identityValidation?.state === 'unresolved'
  ) {
    auth = {
      ...auth,
      identityValidation: resolveIdentityValidationFromState(
        auth.identityValidation,
        contextFor(auth.identityValidation.stackName)
      ),
    };
  }
  return auth === entry.authorizer ? entry : { ...entry, authorizer: auth };
}

function resolveIdentityValidationFromState(
  setting: Extract<RouteAuthSetting<string>, { state: 'unresolved' }>,
  context: SubstitutionContext | undefined
): RouteAuthSetting<string> {
  if (typeof setting.raw === 'string' || !context) return setting;
  const result = substituteAgainstState(setting.raw, context);
  if (result.kind === 'literal' && typeof result.value === 'string' && result.value.length > 0) {
    return identityValidationFromString(result.value, setting.stackName, setting.raw);
  }
  return {
    ...setting,
    reason: result.kind === 'unresolved' ? result.reason : 'it resolved to a non-string',
  };
}

function resolveScopesFromState(
  setting: Extract<RouteAuthSetting<readonly string[]>, { state: 'unresolved' }>,
  context: SubstitutionContext | undefined
): RouteAuthSetting<readonly string[]> {
  if (!context) return setting;
  const unresolved = (reason: string): RouteAuthSetting<readonly string[]> => ({
    ...setting,
    reason,
  });
  if (!Array.isArray(setting.raw)) {
    return unresolved(
      isIntrinsicObject(setting.raw) ? 'the list itself is an intrinsic' : 'it is not a list'
    );
  }
  const value: string[] = [];
  for (const item of setting.raw) {
    if (typeof item === 'string') {
      value.push(item);
      continue;
    }
    const result = substituteAgainstState(item, context);
    if (result.kind !== 'literal') return unresolved(result.reason);
    if (typeof result.value !== 'string' || result.value.length === 0) {
      return unresolved('an entry resolved to a non-string');
    }
    value.push(result.value);
  }
  return { state: 'enforced', value };
}

export function warnUnenforcedRouteAuthSettings(
  stacks: readonly StackInfo[],
  routes: readonly RouteWithAuth[],
  warned: Set<string> = new Set<string>()
): void {
  const cli = getEmbedConfig().cliName;
  const byName = new Map(stacks.map((st) => [st.stackName, st] as const));
  for (const { route, authorizer } of routes) {
    if (route.unsupported || route.mockCors) continue;
    const slash = route.declaredAt.indexOf('/');
    if (slash < 0) continue;
    const stackName = route.declaredAt.slice(0, slash);
    const logicalId = route.declaredAt.slice(slash + 1);
    const stack = byName.get(stackName);
    const resource = stack?.template.Resources?.[logicalId];
    if (!stack || !resource) continue;
    const props = resource.Properties ?? {};
    const routeLabel = describeRouteForWarning(route);
    const where = `${displayStackName(stackName)}/${displayIdent(logicalId)}`;
    const warnOnce = (field: string, message: string): void => {
      const key = `${route.declaredAt}\0${route.method}\0${route.pathPattern}\0${field}`;
      if (warned.has(key)) return;
      warned.add(key);
      getLogger().warn(message);
    };
    const isRest = resource.Type === 'AWS::ApiGateway::Method';
    const isHttp = resource.Type === 'AWS::ApiGatewayV2::Route';
    if (!isRest && !isHttp) continue;

    const apiKeyRequired = props['ApiKeyRequired'];
    if (
      isRest &&
      apiKeyRequired !== undefined &&
      apiKeyRequired !== false &&
      apiKeyRequired !== 'false'
    ) {
      warnOnce(
        'ApiKeyRequired',
        `${where}: ApiKeyRequired is not enforced by ${cli} start-api (API keys live in the deployed API), ` +
          `so ${routeLabel} is served without an x-api-key check.`
      );
    }
    const scopes = props['AuthorizationScopes'];
    if (scopes !== undefined && (!Array.isArray(scopes) || scopes.length > 0)) {
      const enforcing =
        (isRest && authorizer?.kind === 'cognito') || (isHttp && authorizer?.kind === 'jwt');
      if (!enforcing) {
        warnOnce(
          'AuthorizationScopes',
          `${where}: AuthorizationScopes ${displayIdent(shortJson(scopes))} are not checked by ${cli} start-api ` +
            `(they apply to a ${isRest ? 'COGNITO_USER_POOLS' : 'JWT'} authorizer only), ` +
            `so ${routeLabel} accepts any token its authorizer accepts, whatever its scope claim.`
        );
      } else if (authorizer.scopes?.state === 'unresolved') {
        warnOnce(
          'AuthorizationScopes',
          `${where}: AuthorizationScopes ${displayIdent(shortJson(scopes))} could not be resolved by ${cli} start-api ` +
            `(${authorizer.scopes.reason}), so ${routeLabel} accepts any token its authorizer accepts, whatever its scope claim.`
        );
      }
    }
    if (
      (authorizer?.kind === 'lambda-token' || authorizer?.kind === 'cognito') &&
      authorizer.identityValidation?.state === 'unresolved'
    ) {
      warnOnce(
        'IdentityValidationExpression',
        `${displayStackName(stackName)}/${displayIdent(authorizer.logicalId)}: IdentityValidationExpression could not be applied by ` +
          `${cli} start-api (${authorizer.identityValidation.reason}), so on ${routeLabel} ` +
          (authorizer.kind === 'lambda-token'
            ? 'every token reaches the authorizer Lambda.'
            : "a token's aud claim is not matched against it.")
      );
    }
    if (isRest && route.apiLogicalId) {
      const api = stack.template.Resources?.[route.apiLogicalId];
      if (
        api?.Type === 'AWS::ApiGateway::RestApi' &&
        (api.Properties ?? {})['Policy'] !== undefined
      ) {
        warnOnce(
          'Policy',
          `${displayStackName(stackName)}/${displayIdent(route.apiLogicalId)}: the RestApi resource Policy is not evaluated by ` +
            `${cli} start-api, so ${routeLabel} is served whatever the policy allows or denies.`
        );
      }
    }
  }
}

function parseTtl(raw: unknown, fallback: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return fallback;
  return Math.min(Math.trunc(raw), max);
}

/** Not collision-free: a decoded query value can contain the NUL separator. */
export function buildIdentityHash(parts: ReadonlyArray<string | undefined>): string {
  return parts.map((p) => p ?? '').join('\u0000');
}

export interface RouteWithAuth {
  route: import('./route-discovery.js').DiscoveredRoute;
  authorizer?: AuthorizerInfo;
}

export function attachAuthorizers(
  stacks: readonly StackInfo[],
  routes: readonly import('./route-discovery.js').DiscoveredRoute[]
): RouteWithAuth[] {
  const stackByRoute = new Map<string, StackInfo>();
  for (const stack of stacks) {
    const prefix = `${stack.stackName}/`;
    for (const route of routes) {
      if (route.declaredAt.startsWith(prefix)) stackByRoute.set(route.declaredAt, stack);
    }
  }

  const out: RouteWithAuth[] = [];
  const errors: string[] = [];

  for (const route of routes) {
    if (route.unsupported || route.mockCors) {
      out.push({ route });
      continue;
    }
    const stack = stackByRoute.get(route.declaredAt);
    if (!stack) {
      out.push({ route });
      continue;
    }
    try {
      const authorizer = detectAuthorizer(route, stack);
      out.push({ route, ...(authorizer && { authorizer }) });
    } catch (err) {
      // Never leave the route without its authorizer: that exposes a protected route. Serve 501
      // instead.
      if (err instanceof AuthorizerLambdaUnresolvableError) {
        out.push({
          route: {
            ...route,
            unsupported: {
              reason: `${displayStackName(route.declaredAt)}: authorizer Lambda Arn unresolvable — ${err.reason}`,
            },
          },
        });
        continue;
      }
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  if (errors.length > 0) {
    throw new RouteDiscoveryError(
      `${getEmbedConfig().cliName} start-api: ${errors.length} authorizer error(s):\n` +
        errors.map((e) => `  - ${e}`).join('\n')
    );
  }
  return out;
}

function detectAuthorizer(
  route: import('./route-discovery.js').DiscoveredRoute,
  stack: StackInfo
): AuthorizerInfo | undefined {
  const slash = route.declaredAt.indexOf('/');
  if (slash < 0) return undefined;
  const logicalId = route.declaredAt.slice(slash + 1);
  const resource = stack.template.Resources?.[logicalId];
  if (!resource) return undefined;

  if (resource.Type === 'AWS::ApiGateway::Method') {
    return detectRestV1Authorizer(resource, logicalId, stack);
  }
  if (resource.Type === 'AWS::ApiGatewayV2::Route') {
    return detectHttpApiAuthorizer(resource, logicalId, stack);
  }
  if (resource.Type === 'AWS::Lambda::Url') {
    return detectFunctionUrlAuthorizer(resource, logicalId, stack);
  }
  return undefined;
}

function usableRegion(stack: StackInfo): string | undefined {
  return firstUsableRegion(stack.region);
}

function detectFunctionUrlAuthorizer(
  urlResource: TemplateResource,
  urlLogicalId: string,
  stack: StackInfo
): AuthorizerInfo | undefined {
  const props = urlResource.Properties ?? {};
  const authType = props['AuthType'];
  if (authType !== 'AWS_IAM') return undefined;
  return {
    kind: 'iam',
    logicalId: 'AWS_IAM',
    declaredAt: `${stack.stackName}/${urlLogicalId}`,
    ...(isFunctionUrlOacFronted(stack.template, urlLogicalId) && { oacFronted: true }),
    signingService: 'lambda',
    ...(usableRegion(stack) !== undefined && { region: usableRegion(stack)! }),
  };
}

function detectRestV1Authorizer(
  methodResource: TemplateResource,
  methodLogicalId: string,
  stack: StackInfo
): AuthorizerInfo | undefined {
  const props = methodResource.Properties ?? {};
  const authType = props['AuthorizationType'];
  if (authType === undefined || authType === 'NONE') return undefined;

  if (authType === 'AWS_IAM') {
    return {
      kind: 'iam',
      logicalId: 'AWS_IAM',
      declaredAt: `${stack.stackName}/${methodLogicalId}`,
      signingService: 'execute-api',
      ...(usableRegion(stack) !== undefined && { region: usableRegion(stack)! }),
    };
  }

  const authorizerId = props['AuthorizerId'];
  const refLogicalId = pickRefLogicalId(authorizerId);

  if (!refLogicalId) {
    throw new RouteDiscoveryError(
      `${displayStackName(stack.stackName)}/${displayIdent(methodLogicalId)}: AuthorizationType=${displayIdent(stringifyValue(authType))} but AuthorizerId is missing or not a {Ref:...}.`
    );
  }

  const authorizer = resolveRestV1Authorizer(
    refLogicalId,
    stack.template,
    stack.stackName,
    `${stack.stackName}/${methodLogicalId}`
  );
  // The deployed API ignores `AuthorizationScopes` for non-Cognito REST v1 authorizers.
  if (authorizer.kind === 'cognito') {
    const scopes = parseScopesSetting(props['AuthorizationScopes'], stack.stackName);
    if (scopes) return { ...authorizer, scopes };
  }
  return authorizer;
}

function detectHttpApiAuthorizer(
  routeResource: TemplateResource,
  routeLogicalId: string,
  stack: StackInfo
): AuthorizerInfo | undefined {
  const props = routeResource.Properties ?? {};
  const authType = props['AuthorizationType'];
  if (authType === undefined || authType === 'NONE') return undefined;

  const authorizerId = props['AuthorizerId'];
  const refLogicalId = pickRefLogicalId(authorizerId);
  if (!refLogicalId) {
    throw new RouteDiscoveryError(
      `${displayStackName(stack.stackName)}/${displayIdent(routeLogicalId)}: AuthorizationType=${displayIdent(stringifyValue(authType))} but AuthorizerId is missing or not a {Ref:...}.`
    );
  }
  return resolveHttpApiAuthorizer(
    refLogicalId,
    props['AuthorizationScopes'],
    stack.template,
    stack.stackName,
    `${stack.stackName}/${routeLogicalId}`
  );
}

function shortJson(value: unknown): string {
  try {
    const s = JSON.stringify(value);
    return s.length > 200 ? `${s.slice(0, 200)}…` : s;
  } catch {
    return stringifyValue(value);
  }
}

import { getLogger } from '../utils/logger.js';
import { displayIdent } from '../utils/ident-display.js';
import { invokeRie } from './rie-client.js';
import type { ContainerPool } from './container-pool.js';
import type { CachedAuthorizerResult } from './authorizer-cache.js';
import type {
  IdentitySourceSelector,
  LambdaRequestAuthorizer,
  LambdaTokenAuthorizer,
} from './authorizer-resolver.js';
import { buildIdentityHash } from './authorizer-resolver.js';

export interface RequestSnapshotForAuthorizer {
  method: string;
  headers: Record<string, string>;
  queryStringParameters: Record<string, string>;
  pathParameters: Record<string, string>;
  sourceIp: string;
  matchedPath: string;
  stage: string;
  stageVariables?: Readonly<Record<string, string>> | null;
}

export interface AuthorizerInvocationContext {
  pool: ContainerPool;
  rieTimeoutMs: number;
  methodArn: string;
  mockAccountId: string;
  mockApiId: string;
}

export function buildMethodArn(opts: {
  apiId: string;
  accountId: string;
  region?: string;
  stage: string;
  method: string;
  path: string;
}): string {
  const region = opts.region ?? 'local';
  const trimmedPath = opts.path.replace(/^\//, '');
  return `arn:aws:execute-api:${region}:${opts.accountId}:${opts.apiId}/${opts.stage}/${opts.method.toUpperCase()}/${trimmedPath}`;
}

export async function invokeTokenAuthorizer(
  authorizer: LambdaTokenAuthorizer,
  request: RequestSnapshotForAuthorizer,
  ctx: AuthorizerInvocationContext
): Promise<CachedAuthorizerResult & { identityHash: string | undefined }> {
  const token = request.headers[authorizer.tokenHeader];
  if (!token || token.length === 0) {
    return { allow: false, identityHash: undefined };
  }

  const event = {
    type: 'TOKEN',
    authorizationToken: token,
    methodArn: ctx.methodArn,
  };

  const identityHash = buildIdentityHash([token]);
  const result = await invokeAuthorizerLambda(authorizer.lambdaLogicalId, event, ctx);
  return parseLambdaAuthorizerResponse(result, ctx.methodArn, identityHash);
}

export async function invokeRequestAuthorizer(
  authorizer: LambdaRequestAuthorizer,
  request: RequestSnapshotForAuthorizer,
  ctx: AuthorizerInvocationContext
): Promise<CachedAuthorizerResult & { identityHash: string | undefined }> {
  const { identityHash, missing } = computeRequestIdentityHash(authorizer, request);
  if (missing) {
    return { allow: false, identityHash: undefined };
  }

  const event =
    authorizer.apiVersion === 'v1'
      ? buildRequestEventV1(authorizer, request, ctx)
      : buildRequestEventV2(authorizer, request, ctx);

  const result = await invokeAuthorizerLambda(authorizer.lambdaLogicalId, event, ctx);
  const parsed =
    authorizer.apiVersion === 'v2'
      ? parseHttpV2RequestResponse(result, ctx.methodArn, identityHash ?? '')
      : parseLambdaAuthorizerResponse(result, ctx.methodArn, identityHash ?? '');
  return { ...parsed, identityHash };
}

export function extractIdentityValue(
  sel: IdentitySourceSelector,
  request: RequestSnapshotForAuthorizer
): string | undefined {
  switch (sel.kind) {
    case 'header':
      return request.headers[sel.name];
    case 'query':
      return request.queryStringParameters[sel.name];
    case 'context':
      return contextIdentityValue(sel.name, request);
    case 'stage-variable':
      return request.stageVariables?.[sel.name];
  }
}

function contextIdentityValue(
  name: string,
  request: RequestSnapshotForAuthorizer
): string | undefined {
  switch (name) {
    case 'identity.sourceIp':
    case 'http.sourceIp':
      return request.sourceIp;
    case 'httpMethod':
    case 'http.method':
      return request.method;
    case 'stage':
      return request.stage;
    case 'identity.userAgent':
    case 'http.userAgent':
      return request.headers['user-agent'];
    case 'resourcePath':
    case 'http.path':
      return request.matchedPath;
    case 'routeKey':
      return `${request.method} ${request.matchedPath}`;
    default:
      return undefined;
  }
}

/**
 * AWS returns 401 without invoking the authorizer when ANY identity source is missing or empty: on
 * an HTTP API whenever sources are configured, on a REST API only while result caching is on. A
 * `context.*` source is never absent in AWS, so it never counts as missing here.
 */
export function computeRequestIdentityHash(
  authorizer: LambdaRequestAuthorizer,
  request: RequestSnapshotForAuthorizer
): { identityHash: string | undefined; missing: boolean } {
  const identityValues = authorizer.identitySources.map((sel) =>
    extractIdentityValue(sel, request)
  );
  // An unresolvable context value would give every caller one cache key, so such a result is
  // never cached.
  const cacheable = authorizer.identitySources.every(
    (sel, i) => sel.kind !== 'context' || identityValues[i] !== undefined
  );
  const enforced = authorizer.apiVersion === 'v2' || authorizer.resultTtlSeconds > 0;
  const missing =
    enforced &&
    authorizer.identitySources.some(
      (sel, i) =>
        sel.kind !== 'context' && (identityValues[i] === undefined || identityValues[i] === '')
    );
  return { identityHash: cacheable ? buildIdentityHash(identityValues) : undefined, missing };
}

function buildRequestEventV1(
  authorizer: LambdaRequestAuthorizer,
  request: RequestSnapshotForAuthorizer,
  ctx: AuthorizerInvocationContext
): Record<string, unknown> {
  return {
    type: 'REQUEST',
    methodArn: ctx.methodArn,
    resource: request.matchedPath,
    path: request.matchedPath,
    httpMethod: request.method,
    headers: request.headers,
    multiValueHeaders: Object.fromEntries(
      Object.entries(request.headers).map(([k, v]) => [k, v.split(',')])
    ),
    queryStringParameters: request.queryStringParameters,
    multiValueQueryStringParameters: Object.fromEntries(
      Object.entries(request.queryStringParameters).map(([k, v]) => [k, [v]])
    ),
    pathParameters: request.pathParameters,
    stageVariables: request.stageVariables ?? null,
    requestContext: {
      accountId: ctx.mockAccountId,
      apiId: ctx.mockApiId,
      httpMethod: request.method,
      identity: { sourceIp: request.sourceIp },
      path: `/${request.stage}${request.matchedPath}`,
      stage: request.stage,
    },
    authorizationToken: request.headers[authorizer.identitySources[0]?.name ?? 'authorization'],
  };
}

function buildRequestEventV2(
  authorizer: LambdaRequestAuthorizer,
  request: RequestSnapshotForAuthorizer,
  ctx: AuthorizerInvocationContext
): Record<string, unknown> {
  return {
    version: '2.0',
    type: 'REQUEST',
    routeArn: ctx.methodArn,
    identitySource: authorizer.identitySources
      .map((sel) => extractIdentityValue(sel, request))
      .filter((v): v is string => v !== undefined && v !== ''),
    routeKey: `${request.method} ${request.matchedPath}`,
    rawPath: request.matchedPath,
    rawQueryString: '',
    headers: request.headers,
    queryStringParameters: request.queryStringParameters,
    pathParameters: request.pathParameters,
    stageVariables: request.stageVariables ?? null,
    requestContext: {
      accountId: ctx.mockAccountId,
      apiId: ctx.mockApiId,
      domainName: 'localhost',
      domainPrefix: 'local',
      http: {
        method: request.method,
        path: request.matchedPath,
        protocol: 'HTTP/1.1',
        sourceIp: request.sourceIp,
        userAgent: request.headers['user-agent'] ?? '',
      },
      requestId: 'local-authorizer',
      routeKey: `${request.method} ${request.matchedPath}`,
      stage: request.stage,
      time: '',
      timeEpoch: 0,
    },
  };
}

async function invokeAuthorizerLambda(
  lambdaLogicalId: string,
  event: unknown,
  ctx: AuthorizerInvocationContext
): Promise<unknown> {
  const handle = await ctx.pool.acquire(lambdaLogicalId);
  try {
    const result = await invokeRie(handle.containerHost, handle.hostPort, event, ctx.rieTimeoutMs);
    return result.payload;
  } finally {
    ctx.pool.release(handle);
  }
}

export function parseLambdaAuthorizerResponse(
  payload: unknown,
  methodArn: string,
  identityHash: string
): CachedAuthorizerResult & { identityHash: string } {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { allow: false, identityHash };
  }
  const obj = payload as Record<string, unknown>;
  const principalId = typeof obj['principalId'] === 'string' ? obj['principalId'] : undefined;
  const context =
    obj['context'] && typeof obj['context'] === 'object' && !Array.isArray(obj['context'])
      ? (obj['context'] as Record<string, unknown>)
      : undefined;

  const policy = obj['policyDocument'];
  if (!policy || typeof policy !== 'object') {
    return {
      allow: false,
      identityHash,
      ...(principalId !== undefined && { principalId }),
      ...(context && { context }),
    };
  }
  const stmts = (policy as Record<string, unknown>)['Statement'];
  if (!Array.isArray(stmts)) {
    return {
      allow: false,
      identityHash,
      ...(principalId !== undefined && { principalId }),
      ...(context && { context }),
      policy,
    };
  }

  return {
    allow: evaluatePolicyStatements(stmts, methodArn),
    identityHash,
    ...(principalId !== undefined && { principalId }),
    ...(context && { context }),
    policy,
  };
}

function parseHttpV2RequestResponse(
  payload: unknown,
  methodArn: string,
  identityHash: string
): CachedAuthorizerResult & { identityHash: string } {
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const obj = payload as Record<string, unknown>;
    if (typeof obj['isAuthorized'] === 'boolean') {
      const context =
        obj['context'] && typeof obj['context'] === 'object' && !Array.isArray(obj['context'])
          ? (obj['context'] as Record<string, unknown>)
          : undefined;
      return {
        allow: obj['isAuthorized'],
        identityHash,
        ...(context && { context }),
      };
    }
  }
  return parseLambdaAuthorizerResponse(payload, methodArn, identityHash);
}

const INVOKE_ACTION = 'execute-api:Invoke';

/**
 * IAM evaluation over the statements: an explicit Deny wins, then an Allow, else implicit deny. A
 * statement applies when both its Action (or NotAction) and its Resource (or NotResource) match.
 * A malformed statement makes AWS reject the whole policy, so it denies here too. What cdk-local
 * cannot evaluate (a `Condition`, a malformed pattern) is read the way that denies: an Allow does
 * not apply, a Deny does.
 */
export interface PolicyEvaluationOptions {
  /** The method ARN carries the deployed api id, so policies are matched against it exactly. */
  apiIdKnown?: boolean;
  /** Called when a Deny's NotResource names a specific api id cdk-local cannot compare. */
  onUnresolvedApiId?: () => void;
  /**
   * Further method ARNs a Deny is also checked against (other spellings of the request path). An
   * Allow is matched against `methodArn` alone: the ARN the authorizer Lambda was handed.
   */
  denyArns?: readonly string[];
}

export function evaluatePolicyStatements(
  stmts: readonly unknown[],
  methodArn: string,
  opts: PolicyEvaluationOptions = {}
): boolean {
  let allowed = false;
  let denied = false;
  for (const stmt of stmts) {
    if (!stmt || typeof stmt !== 'object' || Array.isArray(stmt)) return false;
    const s = stmt as Record<string, unknown>;
    const effect = s['Effect'];
    if (effect !== 'Allow' && effect !== 'Deny') return false;
    const isDeny = effect === 'Deny';
    const action = matchElement(s, 'Action', 'NotAction', isDeny, (p) =>
      actionPatternMatch(p, INVOKE_ACTION)
    );
    const arns = isDeny ? [methodArn, ...(opts.denyArns ?? [])] : [methodArn];
    let applies = false;
    for (const arn of arns) {
      const resource = matchElement(s, 'Resource', 'NotResource', isDeny, (p, role) =>
        resourcePatternMatch(p, arn, role, opts)
      );
      if (action === undefined || resource === undefined) return false;
      if (action && resource) applies = true;
    }
    if (!applies) continue;
    if (isDeny) denied = true;
    else if (s['Condition'] === undefined) allowed = true;
  }
  return allowed && !denied;
}

/** True when a statement carries a `Condition`, which cdk-local never evaluates. */
export function policyHasCondition(policy: unknown): boolean {
  if (!policy || typeof policy !== 'object') return false;
  const stmts = (policy as Record<string, unknown>)['Statement'];
  return (
    Array.isArray(stmts) &&
    stmts.some(
      (st) =>
        !!st && typeof st === 'object' && (st as Record<string, unknown>)['Condition'] !== undefined
    )
  );
}

const conditionWarned = new Set<string>();

export function warnPolicyConditionOnce(authorizerLogicalId: string, policy: unknown): void {
  if (conditionWarned.has(authorizerLogicalId) || !policyHasCondition(policy)) return;
  conditionWarned.add(authorizerLogicalId);
  getLogger().warn(
    `Lambda authorizer ${displayIdent(authorizerLogicalId)} returned a policy with a Condition. cdk-local does not evaluate IAM conditions: an Allow carrying one never grants, and a Deny carrying one always denies.`
  );
}

/**
 * `undefined` when the pair is malformed: neither or both keys set, an empty list, or a
 * non-string entry. A pattern `test` cannot read counts as matching for a Deny, not for an Allow.
 */
function matchElement(
  s: Record<string, unknown>,
  key: string,
  notKey: string,
  isDeny: boolean,
  test: (pattern: string, role: ResourceRole) => boolean | undefined
): boolean | undefined {
  const hasKey = s[key] !== undefined;
  if (hasKey === (s[notKey] !== undefined)) return undefined;
  const raw = hasKey ? s[key] : s[notKey];
  const list = typeof raw === 'string' ? [raw] : raw;
  if (!Array.isArray(list) || list.length === 0 || !list.every((e) => typeof e === 'string')) {
    return undefined;
  }
  // True when a hit makes the request denied: a Deny's Resource, or an Allow's NotResource.
  const denyLeaning = hasKey === isDeny;
  const role: ResourceRole = hasKey && !isDeny ? 'grant' : denyLeaning ? 'deny' : 'exclude';
  const hit = (list as string[]).some((p) => test(p, role) ?? denyLeaning);
  return hasKey ? hit : !hit;
}

/** IAM action names compare case-insensitively; `*` and `?` are wildcards. */
export function actionMatches(pattern: string, action: string): boolean {
  return actionPatternMatch(pattern, action) === true;
}

function actionPatternMatch(pattern: string, action: string): boolean | undefined {
  if (pattern === '*') return true;
  if (!pattern.includes(':')) return undefined;
  return globToRegExp(pattern, 'i').test(action);
}

export function resourceMatches(pattern: string, methodArn: string): boolean {
  return resourcePatternMatch(pattern, methodArn, 'grant', {}) === true;
}

/**
 * What a hit on a Resource element does: `grant` (an Allow's Resource), `deny` (a Deny's Resource,
 * an Allow's NotResource) or `exclude` (a Deny's NotResource, which a hit lifts).
 */
type ResourceRole = 'grant' | 'deny' | 'exclude';

/**
 * IAM ARN match: `*` alone, or a full six-segment ARN whose first five `:` split it into segments a
 * wildcard never crosses; in the resource part `*` spans `/`. `undefined` for any other pattern.
 * The local method ARN's partition, region and account are synthetic, and so is its api id unless
 * the deployed one is known: only a `grant` is compared exactly; a `deny` skips the synthetic ids;
 * an `exclude` never lifts a Deny on an api id it cannot compare (fail closed).
 */
function resourcePatternMatch(
  pattern: string,
  methodArn: string,
  role: ResourceRole,
  opts: PolicyEvaluationOptions
): boolean | undefined {
  if (pattern === '*') return true;
  const p = splitArnSegments(pattern);
  if (p.length !== 6 || p[0] !== 'arn') return undefined;
  const a = splitArnSegments(methodArn);
  if (role !== 'grant') {
    p[1] = '*';
    p[3] = '*';
    p[4] = '*';
    const slash = p[5]!.indexOf('/');
    const apiPart = slash === -1 ? p[5]! : p[5]!.slice(0, slash);
    const localApiPart = (a[5] ?? '').split('/')[0];
    // A pattern naming the local method ARN's own api id (one built from `event.methodArn`) is
    // compared as written.
    if (!opts.apiIdKnown && apiPart !== localApiPart) {
      // Only an all-`*` api id is known to cover this API; anything narrower may name another one.
      if (role === 'exclude' && !/^\*+$/.test(apiPart)) {
        opts.onUnresolvedApiId?.();
        return false;
      }
      const localSlash = (a[5] ?? '').indexOf('/');
      if (slash === -1 || localSlash === -1) {
        // No path in the pattern: only a `*` (which spans `/`) can reach a route.
        if (!p[5]!.includes('*')) return false;
        p[5] = '*';
      } else {
        // Skip only the api-id component: the wildcard must not cross into stage / method / path.
        p[5] = p[5]!.slice(slash);
        a[5] = a[5]!.slice(localSlash);
      }
    }
  }
  return p.every((seg, i) => globToRegExp(seg, '').test(a[i] ?? ''));
}

function splitArnSegments(arn: string): string[] {
  const out: string[] = [];
  let rest = arn;
  while (out.length < 5) {
    const idx = rest.indexOf(':');
    if (idx === -1) break;
    out.push(rest.slice(0, idx));
    rest = rest.slice(idx + 1);
  }
  out.push(rest);
  return out;
}

function globToRegExp(pattern: string, flags: string): RegExp {
  let regex = '';
  for (const ch of pattern) {
    if (ch === '*') regex += '.*';
    else if (ch === '?') regex += '.';
    else regex += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${regex}$`, flags + 's');
}

/**
 * Cache the policy, not the verdict: re-check per methodArn, or a narrow Allow leaks across
 * routes.
 */
export function evaluateCachedLambdaPolicy(
  cached: CachedAuthorizerResult,
  methodArn: string,
  opts: PolicyEvaluationOptions = {}
): CachedAuthorizerResult {
  const policy = cached.policy;
  if (!policy || typeof policy !== 'object') {
    return { ...cached, allow: false };
  }
  const stmts = (policy as Record<string, unknown>)['Statement'];
  if (!Array.isArray(stmts)) {
    return { ...cached, allow: false };
  }
  return { ...cached, allow: evaluatePolicyStatements(stmts, methodArn, opts) };
}

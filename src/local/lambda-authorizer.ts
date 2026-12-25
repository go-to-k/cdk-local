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
 * A malformed statement makes AWS reject the whole policy, so it denies here too.
 */
export function evaluatePolicyStatements(stmts: readonly unknown[], methodArn: string): boolean {
  let allowed = false;
  let denied = false;
  for (const stmt of stmts) {
    if (!stmt || typeof stmt !== 'object' || Array.isArray(stmt)) return false;
    const s = stmt as Record<string, unknown>;
    const effect = s['Effect'];
    if (effect !== 'Allow' && effect !== 'Deny') return false;
    const action = matchElement(s, 'Action', 'NotAction', (p) => actionMatches(p, INVOKE_ACTION));
    const resource = matchElement(s, 'Resource', 'NotResource', (p) =>
      resourceMatches(p, methodArn)
    );
    if (action === undefined || resource === undefined) return false;
    if (!action || !resource) continue;
    if (effect === 'Deny') denied = true;
    else allowed = true;
  }
  return allowed && !denied;
}

/** `undefined` when the pair is malformed: neither or both keys set, or a non-string entry. */
function matchElement(
  s: Record<string, unknown>,
  key: string,
  notKey: string,
  test: (pattern: string) => boolean
): boolean | undefined {
  const hasKey = s[key] !== undefined;
  if (hasKey === (s[notKey] !== undefined)) return undefined;
  const raw = hasKey ? s[key] : s[notKey];
  const list = typeof raw === 'string' ? [raw] : raw;
  if (!Array.isArray(list) || list.length === 0 || !list.every((e) => typeof e === 'string')) {
    return undefined;
  }
  const hit = (list as string[]).some(test);
  return hasKey ? hit : !hit;
}

/** IAM action names compare case-insensitively; `*` and `?` are wildcards. */
export function actionMatches(pattern: string, action: string): boolean {
  return globToRegExp(pattern, 'i').test(action);
}

/**
 * IAM ARN match: the first five `:` split the ARN into six segments, and a wildcard never crosses
 * one of those; within a segment `*` matches any run (including `/`) and `?` one character. A
 * pattern with fewer segments lets its last segment cover the rest of the ARN.
 */
export function resourceMatches(pattern: string, methodArn: string): boolean {
  if (pattern === methodArn || pattern === '*') return true;
  const p = splitArnSegments(pattern);
  const a = splitArnSegments(methodArn);
  if (p.length > a.length) return false;
  for (let i = 0; i < p.length; i++) {
    const target = i === p.length - 1 ? a.slice(i).join(':') : a[i]!;
    if (!globToRegExp(p[i]!, '').test(target)) return false;
  }
  return true;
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
  methodArn: string
): CachedAuthorizerResult {
  const policy = cached.policy;
  if (!policy || typeof policy !== 'object') {
    return { ...cached, allow: false };
  }
  const stmts = (policy as Record<string, unknown>)['Statement'];
  if (!Array.isArray(stmts)) {
    return { ...cached, allow: false };
  }
  return { ...cached, allow: evaluatePolicyStatements(stmts, methodArn) };
}

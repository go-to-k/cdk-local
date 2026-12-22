import { randomUUID } from 'node:crypto';
import type { DiscoveredRoute } from './route-discovery.js';

export interface HttpRequestSnapshot {
  method: string;
  rawUrl: string;
  headers: Record<string, string[]>;
  body: Buffer;
  sourceIp?: string;
  clientCert?: Record<string, unknown>;
}

export interface MatchedRouteContext {
  route: DiscoveredRoute;
  pathParameters: Record<string, string>;
  matchedPath: string;
}

const MOCK_ACCOUNT_ID = '123456789012';
const MOCK_DOMAIN_PREFIX = 'local';
const MOCK_DOMAIN_NAME = 'localhost';
const MOCK_API_ID = 'local';

/**
 * stageVariables, authorizer and authentication are explicit null, never omitted: user code checks
 * them with `in`.
 */
export function buildHttpApiV2Event(
  req: HttpRequestSnapshot,
  ctx: MatchedRouteContext,
  opts: { now?: () => Date } = {}
): Record<string, unknown> {
  const { rawPath, rawQueryString } = splitRawUrl(req.rawUrl);
  const { headers, cookies } = normalizeHeadersV2(req.headers);
  const queryStringParameters = parseQueryStringV2(rawQueryString);
  const userAgent = headers['user-agent'] ?? '';
  const contentType = headers['content-type'] ?? '';
  const { body, isBase64Encoded } = encodeBody(req.body, contentType);
  const now = opts.now ? opts.now() : new Date();

  const routeKey =
    ctx.route.pathPattern === '$default'
      ? '$default'
      : `${ctx.route.method} ${ctx.route.pathPattern}`;

  const event: Record<string, unknown> = {
    version: '2.0',
    routeKey,
    rawPath,
    rawQueryString,
    cookies,
    headers,
    queryStringParameters,
    pathParameters: decodePathParameters(ctx.pathParameters),
    stageVariables: ctx.route.stageVariables ?? null,
    requestContext: {
      accountId: MOCK_ACCOUNT_ID,
      apiId: MOCK_API_ID,
      domainName: MOCK_DOMAIN_NAME,
      domainPrefix: MOCK_DOMAIN_PREFIX,
      http: {
        method: req.method.toUpperCase(),
        path: ctx.matchedPath,
        protocol: 'HTTP/1.1',
        sourceIp: req.sourceIp ?? '127.0.0.1',
        userAgent,
      },
      requestId: randomUUID(),
      routeKey,
      stage: ctx.route.stage,
      time: formatRequestTime(now),
      timeEpoch: now.getTime(),
      authentication: req.clientCert ? { clientCert: req.clientCert } : null,
      authorizer: null,
    },
    body,
    isBase64Encoded,
  };
  return event;
}

export function buildRestV1Event(
  req: HttpRequestSnapshot,
  ctx: MatchedRouteContext,
  opts: { now?: () => Date } = {}
): Record<string, unknown> {
  const { rawPath, rawQueryString } = splitRawUrl(req.rawUrl);
  const { singular: headers, multi: multiValueHeaders } = normalizeHeadersV1(req.headers);
  const { singular: queryStringParameters, multi: multiValueQueryStringParameters } =
    parseQueryStringV1(rawQueryString);
  const contentType = headers['content-type'] ?? '';
  const { body, isBase64Encoded } = encodeBody(req.body, contentType);
  const now = opts.now ? opts.now() : new Date();

  const pathParams = decodePathParameters(ctx.pathParameters);
  const event: Record<string, unknown> = {
    resource: ctx.route.pathPattern,
    path: ctx.matchedPath,
    httpMethod: req.method.toUpperCase(),
    headers,
    multiValueHeaders,
    queryStringParameters:
      Object.keys(queryStringParameters).length > 0 ? queryStringParameters : null,
    multiValueQueryStringParameters:
      Object.keys(multiValueQueryStringParameters).length > 0
        ? multiValueQueryStringParameters
        : null,
    pathParameters: Object.keys(pathParams).length > 0 ? pathParams : null,
    stageVariables: ctx.route.stageVariables ?? null,
    requestContext: {
      accountId: MOCK_ACCOUNT_ID,
      apiId: MOCK_API_ID,
      domainName: MOCK_DOMAIN_NAME,
      domainPrefix: MOCK_DOMAIN_PREFIX,
      httpMethod: req.method.toUpperCase(),
      identity: {
        sourceIp: req.sourceIp ?? '127.0.0.1',
        userAgent: headers['user-agent'] ?? '',
        ...(req.clientCert && { clientCert: req.clientCert }),
      },
      path: `/${ctx.route.stage}${ctx.matchedPath}`,
      protocol: 'HTTP/1.1',
      requestId: randomUUID(),
      requestTime: formatRequestTime(now),
      requestTimeEpoch: now.getTime(),
      resourcePath: ctx.route.pathPattern,
      stage: ctx.route.stage,
      authorizer: null,
    },
    body: req.body.length === 0 ? null : body,
    isBase64Encoded,
  };
  void rawPath;
  return event;
}

export type AuthorizerEventOverlay =
  | { kind: 'lambda-rest-v1'; principalId?: string; context?: Record<string, unknown> }
  | { kind: 'lambda-http-v2'; principalId?: string; context?: Record<string, unknown> }
  | { kind: 'cognito-rest-v1'; claims: Record<string, unknown> }
  | { kind: 'jwt-http-v2'; claims: Record<string, unknown>; scopes?: string[] };

export function applyAuthorizerOverlay(
  event: Record<string, unknown>,
  overlay: AuthorizerEventOverlay
): Record<string, unknown> {
  const requestContext =
    (event['requestContext'] as Record<string, unknown> | undefined) ??
    ({} as Record<string, unknown>);
  let authorizer: Record<string, unknown>;
  switch (overlay.kind) {
    case 'lambda-rest-v1': {
      authorizer = {
        ...(overlay.principalId !== undefined && { principalId: overlay.principalId }),
        ...(overlay.context ?? {}),
      };
      break;
    }
    case 'lambda-http-v2': {
      authorizer = {
        lambda: {
          ...(overlay.principalId !== undefined && { principalId: overlay.principalId }),
          ...(overlay.context ?? {}),
        },
      };
      break;
    }
    case 'cognito-rest-v1': {
      authorizer = { claims: { ...overlay.claims } };
      break;
    }
    case 'jwt-http-v2': {
      authorizer = {
        jwt: {
          claims: { ...overlay.claims },
          scopes: overlay.scopes ?? [],
        },
      };
      break;
    }
  }
  return {
    ...event,
    requestContext: {
      ...requestContext,
      authorizer,
    },
  };
}

function splitRawUrl(rawUrl: string): { rawPath: string; rawQueryString: string } {
  const q = rawUrl.indexOf('?');
  if (q === -1) return { rawPath: rawUrl, rawQueryString: '' };
  return { rawPath: rawUrl.slice(0, q), rawQueryString: rawUrl.slice(q + 1) };
}

function normalizeHeadersV2(rawHeaders: Record<string, string[]>): {
  headers: Record<string, string>;
  cookies: string[];
} {
  const headers: Record<string, string> = {};
  let cookies: string[] = [];
  for (const [name, values] of Object.entries(rawHeaders)) {
    const lower = name.toLowerCase();
    if (lower === 'cookie') {
      cookies = values
        .flatMap((v) => v.split(';'))
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      continue;
    }
    headers[lower] = values.join(',');
  }
  return { headers, cookies };
}

function normalizeHeadersV1(rawHeaders: Record<string, string[]>): {
  singular: Record<string, string>;
  multi: Record<string, string[]>;
} {
  const singular: Record<string, string> = {};
  const multi: Record<string, string[]> = {};
  for (const [name, values] of Object.entries(rawHeaders)) {
    const lower = name.toLowerCase();
    if (values.length === 0) continue;
    multi[lower] = [...values];
    singular[lower] = values[values.length - 1]!;
  }
  return { singular, multi };
}

function parseQueryStringV2(rawQueryString: string): Record<string, string> {
  if (rawQueryString.length === 0) return {};
  const out: Record<string, string[]> = {};
  for (const pair of rawQueryString.split('&')) {
    if (pair.length === 0) continue;
    const eq = pair.indexOf('=');
    const rawKey = eq === -1 ? pair : pair.slice(0, eq);
    const rawValue = eq === -1 ? '' : pair.slice(eq + 1);
    const key = safeDecode(rawKey);
    const value = safeDecode(rawValue);
    if (!out[key]) out[key] = [];
    out[key].push(value);
  }
  const result: Record<string, string> = {};
  for (const [k, vs] of Object.entries(out)) result[k] = vs.join(',');
  return result;
}

function parseQueryStringV1(rawQueryString: string): {
  singular: Record<string, string>;
  multi: Record<string, string[]>;
} {
  const multi: Record<string, string[]> = {};
  if (rawQueryString.length > 0) {
    for (const pair of rawQueryString.split('&')) {
      if (pair.length === 0) continue;
      const eq = pair.indexOf('=');
      const rawKey = eq === -1 ? pair : pair.slice(0, eq);
      const rawValue = eq === -1 ? '' : pair.slice(eq + 1);
      const key = safeDecode(rawKey);
      const value = safeDecode(rawValue);
      if (!multi[key]) multi[key] = [];
      multi[key].push(value);
    }
  }
  const singular: Record<string, string> = {};
  for (const [k, vs] of Object.entries(multi)) {
    if (vs.length > 0) singular[k] = vs[vs.length - 1]!;
  }
  return { singular, multi };
}

function decodePathParameters(pathParameters: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(pathParameters)) {
    out[k] = safeDecode(v);
  }
  return out;
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function encodeBody(body: Buffer, contentType: string): { body: string; isBase64Encoded: boolean } {
  if (body.length === 0) {
    return { body: '', isBase64Encoded: false };
  }
  if (isTextualContentType(contentType)) {
    return { body: body.toString('utf-8'), isBase64Encoded: false };
  }
  return { body: body.toString('base64'), isBase64Encoded: true };
}

const TEXT_PREFIXES = [
  'text/',
  'application/json',
  'application/xml',
  'application/javascript',
  'application/x-www-form-urlencoded',
  'application/graphql',
];

function isTextualContentType(contentType: string): boolean {
  if (!contentType) return false;
  const lower = contentType.toLowerCase();
  return TEXT_PREFIXES.some((p) => lower.startsWith(p));
}

function formatRequestTime(d: Date): string {
  const months = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ];
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mmm = months[d.getUTCMonth()]!;
  const yyyy = d.getUTCFullYear();
  const HH = String(d.getUTCHours()).padStart(2, '0');
  const MM = String(d.getUTCMinutes()).padStart(2, '0');
  const SS = String(d.getUTCSeconds()).padStart(2, '0');
  return `${dd}/${mmm}/${yyyy}:${HH}:${MM}:${SS} +0000`;
}

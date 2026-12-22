import type { IncomingMessage } from 'node:http';

export interface AlbHttpRequestSnapshot {
  method: string;
  rawUrl: string;
  headers: Record<string, string[]>;
  body: Buffer;
}

function isTextualContentType(contentType: string): boolean {
  const ct = contentType.toLowerCase();
  return (
    ct.startsWith('text/') ||
    ct.startsWith('application/json') ||
    ct.startsWith('application/javascript') ||
    ct.startsWith('application/xml')
  );
}

export function snapshotFromIncoming(req: IncomingMessage, body: Buffer): AlbHttpRequestSnapshot {
  const headers: Record<string, string[]> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    headers[name] = Array.isArray(value) ? value : [value];
  }
  return {
    method: (req.method ?? 'GET').toUpperCase(),
    rawUrl: req.url ?? '/',
    headers,
    body,
  };
}

function splitRawUrl(rawUrl: string): { path: string; rawQuery: string } {
  const hashIdx = rawUrl.indexOf('#');
  const noHash = hashIdx === -1 ? rawUrl : rawUrl.slice(0, hashIdx);
  const qIdx = noHash.indexOf('?');
  if (qIdx === -1) return { path: noHash, rawQuery: '' };
  return { path: noHash.slice(0, qIdx), rawQuery: noHash.slice(qIdx + 1) };
}

/** ALB does not URL-decode query parameters, so keep them verbatim. */
function parseQuery(rawQuery: string): {
  single: Record<string, string>;
  multi: Record<string, string[]>;
} {
  const single: Record<string, string> = {};
  const multi: Record<string, string[]> = {};
  if (rawQuery.length === 0) return { single, multi };
  for (const pair of rawQuery.split('&')) {
    if (pair.length === 0) continue;
    const eq = pair.indexOf('=');
    const key = eq === -1 ? pair : pair.slice(0, eq);
    const value = eq === -1 ? '' : pair.slice(eq + 1);
    single[key] = value;
    (multi[key] ??= []).push(value);
  }
  return { single, multi };
}

function buildHeaderMaps(headers: Record<string, string[]>): {
  single: Record<string, string>;
  multi: Record<string, string[]>;
} {
  const single: Record<string, string> = {};
  const multi: Record<string, string[]> = {};
  for (const [name, values] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    const list = values.slice();
    multi[lower] = list;
    if (list.length > 0) single[lower] = list[list.length - 1]!;
  }
  return { single, multi };
}

function firstHeader(headers: Record<string, string[]>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v[0];
  }
  return undefined;
}

export interface BuildAlbLambdaEventOptions {
  targetGroupArn: string;
  multiValueHeaders: boolean;
}

export function buildAlbLambdaEvent(
  req: AlbHttpRequestSnapshot,
  opts: BuildAlbLambdaEventOptions
): Record<string, unknown> {
  const { path, rawQuery } = splitRawUrl(req.rawUrl);
  const query = parseQuery(rawQuery);
  const headerMaps = buildHeaderMaps(req.headers);

  const contentEncoding = firstHeader(req.headers, 'content-encoding');
  const contentType = firstHeader(req.headers, 'content-type') ?? '';
  const isBase64Encoded =
    req.body.length > 0 &&
    (contentEncoding !== undefined ? true : !isTextualContentType(contentType));
  const body = isBase64Encoded ? req.body.toString('base64') : req.body.toString('utf-8');

  const event: Record<string, unknown> = {
    requestContext: { elb: { targetGroupArn: opts.targetGroupArn } },
    httpMethod: req.method,
    path,
    isBase64Encoded,
    body,
  };

  if (opts.multiValueHeaders) {
    event['multiValueHeaders'] = headerMaps.multi;
    event['multiValueQueryStringParameters'] = query.multi;
  } else {
    event['headers'] = headerMaps.single;
    event['queryStringParameters'] = query.single;
  }

  return event;
}

export interface TranslatedAlbResponse {
  statusCode: number;
  statusDescription?: string;
  headers: Record<string, string[]>;
  body: Buffer;
}

function isErrorEnvelope(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const obj = payload as Record<string, unknown>;
  if ('statusCode' in obj) return false;
  return typeof obj['errorMessage'] === 'string';
}

function badGatewayResponse(): TranslatedAlbResponse {
  const body = Buffer.from('<html><body><h1>502 Bad Gateway</h1></body></html>', 'utf-8');
  return {
    statusCode: 502,
    statusDescription: '502 Bad Gateway',
    headers: {
      'content-type': ['text/html'],
      'content-length': [String(body.length)],
    },
    body,
  };
}

function stringifyHeaderValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  return JSON.stringify(value) ?? '';
}

/**
 * ALB accepts both headers and multiValueHeaders in a response, whatever the request-side
 * multi-value setting.
 */
export function translateAlbLambdaResponse(payload: unknown): TranslatedAlbResponse {
  if (isErrorEnvelope(payload)) return badGatewayResponse();
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return badGatewayResponse();
  }
  const obj = payload as Record<string, unknown>;
  const statusRaw = obj['statusCode'];
  if (typeof statusRaw !== 'number' || !Number.isFinite(statusRaw)) {
    return badGatewayResponse();
  }
  const statusCode = Math.trunc(statusRaw);

  const isBase64 = obj['isBase64Encoded'] === true;
  const rawBody = obj['body'];
  let body: Buffer;
  if (rawBody === undefined || rawBody === null) {
    body = Buffer.alloc(0);
  } else if (typeof rawBody === 'string') {
    body = isBase64 ? Buffer.from(rawBody, 'base64') : Buffer.from(rawBody, 'utf-8');
  } else {
    body = Buffer.from(JSON.stringify(rawBody), 'utf-8');
  }

  const headers: Record<string, string[]> = {};
  const addHeader = (name: string, value: string): void => {
    const lower = name.toLowerCase();
    (headers[lower] ??= []).push(value);
  };

  const singleHeaders = obj['headers'];
  if (singleHeaders && typeof singleHeaders === 'object' && !Array.isArray(singleHeaders)) {
    for (const [name, value] of Object.entries(singleHeaders as Record<string, unknown>)) {
      addHeader(name, stringifyHeaderValue(value));
    }
  }

  const multiHeaders = obj['multiValueHeaders'];
  if (multiHeaders && typeof multiHeaders === 'object' && !Array.isArray(multiHeaders)) {
    for (const [name, values] of Object.entries(multiHeaders as Record<string, unknown>)) {
      if (!Array.isArray(values)) continue;
      for (const v of values) addHeader(name, stringifyHeaderValue(v));
    }
  }

  headers['content-length'] = [String(body.length)];

  const result: TranslatedAlbResponse = { statusCode, headers, body };
  const statusDescription = obj['statusDescription'];
  if (typeof statusDescription === 'string' && statusDescription.length > 0) {
    result.statusDescription = statusDescription;
  }
  return result;
}

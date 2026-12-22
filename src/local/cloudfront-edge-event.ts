export type EdgeHeaders = Record<string, Array<{ key: string; value: string }>>;

export type EdgeEventType =
  | 'viewer-request'
  | 'origin-request'
  | 'origin-response'
  | 'viewer-response';

export interface EdgeRequest {
  clientIp: string;
  method: string;
  uri: string;
  querystring: string;
  headers: EdgeHeaders;
  body?: {
    action: 'read-only' | 'replace';
    data: string;
    encoding: 'base64' | 'text';
    inputTruncated: boolean;
  };
}

export interface EdgeResponse {
  status: string;
  statusDescription?: string;
  headers: EdgeHeaders;
  body?: string;
  bodyEncoding?: 'text' | 'base64';
}

export interface EdgeConfig {
  distributionDomainName: string;
  distributionId: string;
  eventType: EdgeEventType;
  requestId: string;
}

export interface EdgeEvent {
  Records: Array<{
    cf: { config: EdgeConfig; request: EdgeRequest; response?: EdgeResponse };
  }>;
}

export interface EdgeRequestInput {
  clientIp: string;
  method: string;
  uri: string;
  querystring: string;
  headers: Record<string, string[]>;
  body?: Buffer;
}

export function httpHeadersToEdge(headers: Record<string, string[]>): EdgeHeaders {
  const out: EdgeHeaders = {};
  for (const [name, values] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    out[lower] = values.map((value) => ({ key: name, value }));
  }
  return out;
}

export function edgeHeadersToHttp(headers: EdgeHeaders): {
  headers: Record<string, string>;
  setCookies: string[];
} {
  const out: Record<string, string> = {};
  const setCookies: string[] = [];
  for (const [name, entries] of Object.entries(headers)) {
    if (!Array.isArray(entries)) continue;
    const lower = name.toLowerCase();
    if (READ_ONLY_RESPONSE_HEADERS.has(lower)) continue;
    if (lower === 'set-cookie') {
      for (const e of entries) if (e && typeof e.value === 'string') setCookies.push(e.value);
      continue;
    }
    const values = entries.filter((e) => e && typeof e.value === 'string').map((e) => e.value);
    if (values.length > 0) out[lower] = values.join(', ');
  }
  return { headers: out, setCookies };
}

const READ_ONLY_RESPONSE_HEADERS = new Set([
  'connection',
  'content-length',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

export function buildEdgeRequestEvent(args: {
  eventType: 'viewer-request' | 'origin-request';
  config: Omit<EdgeConfig, 'eventType'>;
  request: EdgeRequestInput;
  includeBody: boolean;
}): EdgeEvent {
  return {
    Records: [
      {
        cf: {
          config: { ...args.config, eventType: args.eventType },
          request: toEdgeRequest(args.request, args.includeBody),
        },
      },
    ],
  };
}

export function buildEdgeResponseEvent(args: {
  eventType: 'origin-response' | 'viewer-response';
  config: Omit<EdgeConfig, 'eventType'>;
  request: EdgeRequestInput;
  response: { statusCode: number; headers: Record<string, string> };
}): EdgeEvent {
  return {
    Records: [
      {
        cf: {
          config: { ...args.config, eventType: args.eventType },
          request: toEdgeRequest(args.request, false),
          response: {
            status: String(args.response.statusCode),
            statusDescription: statusText(args.response.statusCode),
            headers: httpHeadersToEdge(toMultiMap(args.response.headers)),
          },
        },
      },
    ],
  };
}

function toEdgeRequest(input: EdgeRequestInput, includeBody: boolean): EdgeRequest {
  const request: EdgeRequest = {
    clientIp: input.clientIp,
    method: input.method,
    uri: input.uri,
    querystring: input.querystring,
    headers: httpHeadersToEdge(input.headers),
  };
  if (includeBody) {
    const buf = input.body ?? Buffer.alloc(0);
    request.body = {
      action: 'read-only',
      data: buf.toString('base64'),
      encoding: 'base64',
      inputTruncated: false,
    };
  }
  return request;
}

export type EdgeRequestOutcome =
  | { kind: 'continue'; request: EdgeRequest }
  | { kind: 'response'; response: EdgeResponse };

export function interpretEdgeRequestResult(
  result: unknown,
  fallback: EdgeRequest
): EdgeRequestOutcome {
  if (!result || typeof result !== 'object') return { kind: 'continue', request: fallback };
  const obj = result as Record<string, unknown>;
  if ('status' in obj) {
    return { kind: 'response', response: coerceEdgeResponse(obj) };
  }
  return { kind: 'continue', request: coerceEdgeRequest(obj, fallback) };
}

export function interpretEdgeResponseResult(result: unknown, fallback: EdgeResponse): EdgeResponse {
  if (!result || typeof result !== 'object') return fallback;
  return coerceEdgeResponse(result as Record<string, unknown>, fallback);
}

export interface EdgeResponseResult {
  statusCode: number;
  headers: Record<string, string>;
  setCookies: string[];
  body: Buffer;
}

export function edgeResponseToResult(
  response: EdgeResponse,
  fallbackBody?: Buffer
): EdgeResponseResult {
  const statusCode = Number.parseInt(response.status, 10);
  const { headers, setCookies } = edgeHeadersToHttp(response.headers ?? {});
  let body: Buffer;
  if (response.body !== undefined) {
    body =
      response.bodyEncoding === 'base64'
        ? Buffer.from(response.body, 'base64')
        : Buffer.from(response.body);
  } else {
    body = fallbackBody ?? Buffer.alloc(0);
  }
  return {
    statusCode: Number.isFinite(statusCode) ? statusCode : 500,
    headers,
    setCookies,
    body,
  };
}

export function applyEdgeRequestResult(
  result: unknown,
  base: EdgeRequestInput
):
  | { kind: 'continue'; request: EdgeRequestInput }
  | { kind: 'response'; response: EdgeResponseResult } {
  const outcome = interpretEdgeRequestResult(result, toEdgeRequest(base, false));
  if (outcome.kind === 'response') {
    return { kind: 'response', response: edgeResponseToResult(outcome.response) };
  }
  return { kind: 'continue', request: applyEdgeRequest(base, outcome.request) };
}

export function applyEdgeResponseResult(
  result: unknown,
  base: { statusCode: number; headers: Record<string, string> },
  originBody: Buffer
): EdgeResponseResult {
  const fallback: EdgeResponse = {
    status: String(base.statusCode),
    headers: httpHeadersToEdge(toMultiMap(base.headers)),
  };
  return edgeResponseToResult(interpretEdgeResponseResult(result, fallback), originBody);
}

export function applyEdgeRequest(base: EdgeRequestInput, request: EdgeRequest): EdgeRequestInput {
  const out: EdgeRequestInput = {
    clientIp: base.clientIp,
    method: typeof request.method === 'string' ? request.method : base.method,
    uri: typeof request.uri === 'string' ? request.uri : base.uri,
    querystring: typeof request.querystring === 'string' ? request.querystring : base.querystring,
    headers: edgeHeadersToRawMap(request.headers) ?? base.headers,
  };
  if (request.body && request.body.action === 'replace' && typeof request.body.data === 'string') {
    out.body =
      request.body.encoding === 'base64'
        ? Buffer.from(request.body.data, 'base64')
        : Buffer.from(request.body.data);
  } else if (base.body !== undefined) {
    out.body = base.body;
  }
  return out;
}

function edgeHeadersToRawMap(headers: EdgeHeaders): Record<string, string[]> | undefined {
  if (!headers || typeof headers !== 'object') return undefined;
  const out: Record<string, string[]> = {};
  for (const [name, entries] of Object.entries(headers)) {
    if (!Array.isArray(entries)) continue;
    out[name.toLowerCase()] = entries
      .filter((e) => e && typeof e.value === 'string')
      .map((e) => e.value);
  }
  return out;
}

function coerceEdgeRequest(obj: Record<string, unknown>, fallback: EdgeRequest): EdgeRequest {
  const out: EdgeRequest = {
    clientIp: typeof obj['clientIp'] === 'string' ? (obj['clientIp'] as string) : fallback.clientIp,
    method: typeof obj['method'] === 'string' ? (obj['method'] as string) : fallback.method,
    uri: typeof obj['uri'] === 'string' ? (obj['uri'] as string) : fallback.uri,
    querystring:
      typeof obj['querystring'] === 'string'
        ? (obj['querystring'] as string)
        : fallback.querystring,
    headers: coerceEdgeHeaders(obj['headers']) ?? fallback.headers,
  };
  const body = obj['body'];
  if (body && typeof body === 'object') {
    const b = body as Record<string, unknown>;
    out.body = {
      action: b['action'] === 'replace' ? 'replace' : 'read-only',
      data: typeof b['data'] === 'string' ? (b['data'] as string) : '',
      encoding: b['encoding'] === 'text' ? 'text' : 'base64',
      inputTruncated: b['inputTruncated'] === true,
    };
  }
  return out;
}

function coerceEdgeResponse(obj: Record<string, unknown>, fallback?: EdgeResponse): EdgeResponse {
  const status =
    typeof obj['status'] === 'string'
      ? (obj['status'] as string)
      : typeof obj['status'] === 'number'
        ? String(obj['status'])
        : (fallback?.status ?? '200');
  const out: EdgeResponse = {
    status,
    headers: coerceEdgeHeaders(obj['headers']) ?? fallback?.headers ?? {},
  };
  if (typeof obj['statusDescription'] === 'string') {
    out.statusDescription = obj['statusDescription'] as string;
  } else if (fallback?.statusDescription !== undefined) {
    out.statusDescription = fallback.statusDescription;
  }
  if (typeof obj['body'] === 'string') {
    out.body = obj['body'] as string;
    if (obj['bodyEncoding'] === 'base64' || obj['bodyEncoding'] === 'text') {
      out.bodyEncoding = obj['bodyEncoding'];
    }
  }
  return out;
}

function coerceEdgeHeaders(value: unknown): EdgeHeaders | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: EdgeHeaders = {};
  for (const [name, raw] of Object.entries(value as Record<string, unknown>)) {
    const lower = name.toLowerCase();
    if (Array.isArray(raw)) {
      const entries = raw
        .filter((e): e is Record<string, unknown> => !!e && typeof e === 'object')
        .map((e) => ({
          key: typeof e['key'] === 'string' ? (e['key'] as string) : name,
          value: typeof e['value'] === 'string' ? (e['value'] as string) : String(e['value'] ?? ''),
        }));
      out[lower] = entries;
    } else if (typeof raw === 'string') {
      out[lower] = [{ key: name, value: raw }];
    }
  }
  return out;
}

function toMultiMap(headers: Record<string, string>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [name, value] of Object.entries(headers)) out[name] = [value];
  return out;
}

function statusText(code: number): string {
  return STATUS_TEXT[code] ?? '';
}

const STATUS_TEXT: Record<number, string> = {
  200: 'OK',
  201: 'Created',
  204: 'No Content',
  301: 'Moved Permanently',
  302: 'Found',
  303: 'See Other',
  304: 'Not Modified',
  307: 'Temporary Redirect',
  308: 'Permanent Redirect',
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  500: 'Internal Server Error',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
};

import { randomUUID } from 'node:crypto';

const MOCK_ACCOUNT_ID = '123456789012';
const MOCK_DOMAIN_NAME = 'localhost';
const MOCK_API_ID = 'local';

export interface WebSocketHandshakeSnapshot {
  headers: Record<string, string[]>;
  rawQueryString: string;
  queryStringParameters?: Record<string, string>;
  multiValueQueryStringParameters?: Record<string, string[]>;
  sourceIp?: string;
  userAgent?: string;
}

export interface WebSocketRequestContextBase {
  routeKey: string;
  eventType: 'CONNECT' | 'MESSAGE' | 'DISCONNECT';
  connectionId: string;
  extendedRequestId: string;
  requestTime: string;
  requestTimeEpoch: number;
  messageDirection: 'IN';
  stage: string;
  connectedAt: number;
  requestId: string;
  domainName: string;
  apiId: string;
  authorizer: null;
  identity: {
    accountId: string;
    sourceIp: string;
    userAgent: string;
  };
}

export interface WebSocketLambdaEvent {
  headers?: Record<string, string>;
  multiValueHeaders?: Record<string, string[]>;
  queryStringParameters?: Record<string, string> | null;
  multiValueQueryStringParameters?: Record<string, string[]> | null;
  requestContext: WebSocketRequestContextBase & Record<string, unknown>;
  isBase64Encoded: boolean;
  body: string;
}

function buildRequestContext(
  routeKey: string,
  eventType: 'CONNECT' | 'MESSAGE' | 'DISCONNECT',
  connectionId: string,
  connectedAt: number,
  stage: string,
  snapshot: WebSocketHandshakeSnapshot
): WebSocketRequestContextBase {
  const now = Date.now();
  return {
    routeKey,
    eventType,
    connectionId,
    extendedRequestId: randomUUID(),
    requestTime: formatRequestTime(now),
    requestTimeEpoch: now,
    messageDirection: 'IN',
    stage,
    connectedAt,
    requestId: randomUUID(),
    domainName: MOCK_DOMAIN_NAME,
    apiId: MOCK_API_ID,
    authorizer: null,
    identity: {
      accountId: MOCK_ACCOUNT_ID,
      sourceIp: snapshot.sourceIp ?? '127.0.0.1',
      userAgent: snapshot.userAgent ?? '',
    },
  };
}

export function buildConnectEvent(opts: {
  connectionId: string;
  connectedAt: number;
  stage: string;
  snapshot: WebSocketHandshakeSnapshot;
}): WebSocketLambdaEvent {
  const headers = normalizeHeaders(opts.snapshot.headers);
  const multiValueHeaders = lowercaseMultiValueHeaders(opts.snapshot.headers);
  return {
    ...(headers !== undefined && { headers }),
    ...(multiValueHeaders !== undefined && { multiValueHeaders }),
    queryStringParameters: opts.snapshot.queryStringParameters ?? null,
    multiValueQueryStringParameters: opts.snapshot.multiValueQueryStringParameters ?? null,
    requestContext: {
      ...buildRequestContext(
        '$connect',
        'CONNECT',
        opts.connectionId,
        opts.connectedAt,
        opts.stage,
        opts.snapshot
      ),
    },
    isBase64Encoded: false,
    body: '',
  };
}

export function buildMessageEvent(opts: {
  connectionId: string;
  connectedAt: number;
  stage: string;
  snapshot: WebSocketHandshakeSnapshot;
  routeKey: string;
  body: string;
  isBase64Encoded: boolean;
}): WebSocketLambdaEvent {
  return {
    requestContext: {
      ...buildRequestContext(
        opts.routeKey,
        'MESSAGE',
        opts.connectionId,
        opts.connectedAt,
        opts.stage,
        opts.snapshot
      ),
      messageId: randomUUID(),
    },
    isBase64Encoded: opts.isBase64Encoded,
    body: opts.body,
  };
}

export function buildDisconnectEvent(opts: {
  connectionId: string;
  connectedAt: number;
  stage: string;
  snapshot: WebSocketHandshakeSnapshot;
  disconnectStatusCode?: number;
  disconnectReason?: string;
}): WebSocketLambdaEvent {
  return {
    requestContext: {
      ...buildRequestContext(
        '$disconnect',
        'DISCONNECT',
        opts.connectionId,
        opts.connectedAt,
        opts.stage,
        opts.snapshot
      ),
      ...(opts.disconnectStatusCode !== undefined && {
        disconnectStatusCode: opts.disconnectStatusCode,
      }),
      ...(opts.disconnectReason !== undefined && {
        disconnectReason: opts.disconnectReason,
      }),
    },
    isBase64Encoded: false,
    body: '',
  };
}

function formatRequestTime(epochMs: number): string {
  const d = new Date(epochMs);
  const day = String(d.getUTCDate()).padStart(2, '0');
  const month = [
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
  ][d.getUTCMonth()];
  const year = d.getUTCFullYear();
  const hour = String(d.getUTCHours()).padStart(2, '0');
  const min = String(d.getUTCMinutes()).padStart(2, '0');
  const sec = String(d.getUTCSeconds()).padStart(2, '0');
  return `${day}/${month}/${year}:${hour}:${min}:${sec} +0000`;
}

function normalizeHeaders(headers: Record<string, string[]>): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  let any = false;
  for (const [name, values] of Object.entries(headers)) {
    if (values.length === 0) continue;
    out[name.toLowerCase()] = values.join(',');
    any = true;
  }
  return any ? out : undefined;
}

function lowercaseMultiValueHeaders(
  headers: Record<string, string[]>
): Record<string, string[]> | undefined {
  const out: Record<string, string[]> = {};
  let any = false;
  for (const [name, values] of Object.entries(headers)) {
    if (values.length === 0) continue;
    out[name.toLowerCase()] = [...values];
    any = true;
  }
  return any ? out : undefined;
}

export const WEBSOCKET_MOCK_CONSTANTS = {
  accountId: MOCK_ACCOUNT_ID,
  domainName: MOCK_DOMAIN_NAME,
  apiId: MOCK_API_ID,
} as const;

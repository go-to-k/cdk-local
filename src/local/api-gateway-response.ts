import { stringifyValue } from '../utils/stringify.js';

export interface TranslatedHttpResponse {
  statusCode: number;
  headers: Record<string, string>;
  cookies: string[];
  body: Buffer;
}

export function translateLambdaResponse(
  payload: unknown,
  version: 'v1' | 'v2'
): TranslatedHttpResponse {
  if (isErrorEnvelope(payload)) {
    return errorEnvelopeResponse();
  }

  if (isShapedResponse(payload)) {
    return translateShapedResponse(payload, version);
  }

  return autoFormatResponse(payload);
}

/**
 * The statusCode absence check matters: a valid proxy response may itself carry an errorMessage
 * field.
 */
function isErrorEnvelope(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const obj = payload as Record<string, unknown>;
  if ('statusCode' in obj) return false;
  return typeof obj['errorMessage'] === 'string';
}

function isShapedResponse(payload: unknown): payload is Record<string, unknown> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const status = (payload as Record<string, unknown>)['statusCode'];
  return typeof status === 'number';
}

function errorEnvelopeResponse(): TranslatedHttpResponse {
  const body = Buffer.from('{"message":"Internal server error"}', 'utf-8');
  return {
    statusCode: 502,
    headers: {
      'content-type': 'application/json',
      'content-length': String(body.length),
    },
    cookies: [],
    body,
  };
}

function translateShapedResponse(
  payload: Record<string, unknown>,
  version: 'v1' | 'v2'
): TranslatedHttpResponse {
  const statusCode = Number(payload['statusCode']);
  const isBase64 = payload['isBase64Encoded'] === true;
  const rawBody = payload['body'];

  let body: Buffer;
  if (rawBody === undefined || rawBody === null) {
    body = Buffer.alloc(0);
  } else if (typeof rawBody === 'string') {
    body = isBase64 ? Buffer.from(rawBody, 'base64') : Buffer.from(rawBody, 'utf-8');
  } else {
    body = Buffer.from(JSON.stringify(rawBody), 'utf-8');
  }

  const headers: Record<string, string> = {};
  const cookies: string[] = [];

  const headersIn = payload['headers'];
  if (headersIn && typeof headersIn === 'object' && !Array.isArray(headersIn)) {
    for (const [name, value] of Object.entries(headersIn as Record<string, unknown>)) {
      const lower = name.toLowerCase();
      const stringValue = stringifyHeaderValue(value);
      if (lower === 'set-cookie') {
        cookies.push(stringValue);
        continue;
      }
      headers[lower] = stringValue;
    }
  }

  if (version === 'v1') {
    const mvh = payload['multiValueHeaders'];
    if (mvh && typeof mvh === 'object' && !Array.isArray(mvh)) {
      for (const [name, values] of Object.entries(mvh as Record<string, unknown>)) {
        if (!Array.isArray(values)) continue;
        const lower = name.toLowerCase();
        const stringified = values.map((v) => stringifyHeaderValue(v));
        if (lower === 'set-cookie') {
          for (const c of stringified) cookies.push(c);
          continue;
        }
        headers[lower] = stringified.join(',');
      }
    }
  }

  if (version === 'v2') {
    const cookieList = payload['cookies'];
    if (Array.isArray(cookieList)) {
      for (const c of cookieList) {
        if (typeof c === 'string') cookies.push(c);
      }
    }
  }

  if (!('content-length' in headers)) {
    headers['content-length'] = String(body.length);
  }

  return { statusCode, headers, cookies, body };
}

function autoFormatResponse(payload: unknown): TranslatedHttpResponse {
  const body =
    payload === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(payload), 'utf-8');
  return {
    statusCode: 200,
    headers: {
      'content-type': 'application/json',
      'content-length': String(body.length),
    },
    cookies: [],
    body,
  };
}

function stringifyHeaderValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.map((v) => stringifyValue(v)).join(',');
  return stringifyValue(value);
}

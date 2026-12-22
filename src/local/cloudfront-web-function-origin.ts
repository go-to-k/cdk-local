import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { stripHopByHopHeaders } from './front-door-server.js';
import { formatAuthority } from '../utils/url-authority.js';

export const DEFAULT_ORIGIN_READ_TIMEOUT_SECONDS = 30;

export interface WebFunctionOriginTarget {
  host: string;
  port: number;
}

export interface WebFunctionOriginRequest {
  method: string;
  uri: string;
  querystring: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
  sourceIp?: string;
}

export interface WebFunctionOriginResult {
  statusCode: number;
  headers: Record<string, string>;
  cookies: string[];
  body: Buffer;
}

export function serveWebFunctionOrigin(args: {
  target: WebFunctionOriginTarget;
  request: WebFunctionOriginRequest;
  readTimeoutSeconds?: number;
}): Promise<WebFunctionOriginResult> {
  const { target, request } = args;
  const timeoutMs = (args.readTimeoutSeconds ?? DEFAULT_ORIGIN_READ_TIMEOUT_SECONDS) * 1000;
  const headers = buildOriginRequestHeaders(request, target);
  if (request.body.length > 0) headers['content-length'] = String(request.body.length);
  const path = request.querystring ? `${request.uri}?${request.querystring}` : request.uri;

  return new Promise<WebFunctionOriginResult>((resolveResult) => {
    let settled = false;
    const settle = (result: WebFunctionOriginResult): void => {
      if (settled) return;
      settled = true;
      resolveResult(result);
    };
    const req = httpRequest(
      // agent: false, so no pooled socket outlives a restarted server or a closed CloudFront
      // server.
      { host: target.host, port: target.port, method: request.method, path, headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          settle({
            statusCode: res.statusCode ?? 502,
            ...splitResponseHeaders(res.headers),
            body: Buffer.concat(chunks),
          })
        );
        res.on('error', (err) => settle(originError(502, err.message)));
      }
    );
    req.setTimeout(timeoutMs, () => {
      settle(
        originError(
          504,
          `the web function server did not answer within the origin read timeout (${timeoutMs / 1000}s)`
        )
      );
      req.destroy();
    });
    req.on('error', (err) => settle(originError(502, err.message)));
    req.end(request.body.length > 0 ? request.body : undefined);
  });
}

export function buildOriginRequestHeaders(
  request: Pick<WebFunctionOriginRequest, 'headers' | 'sourceIp'>,
  target: WebFunctionOriginTarget
): Record<string, string | string[]> {
  const headers: NodeJS.Dict<string | string[]> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (value !== undefined) headers[name.toLowerCase()] = value;
  }
  stripHopByHopHeaders(headers);
  delete headers['content-length'];
  headers['host'] = formatAuthority(target.host, target.port);
  if (request.sourceIp !== undefined) {
    const prior = headers['x-forwarded-for'];
    const priorValue = Array.isArray(prior) ? prior.join(', ') : prior;
    headers['x-forwarded-for'] = priorValue
      ? `${priorValue}, ${request.sourceIp}`
      : request.sourceIp;
  }
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined) out[name] = value;
  }
  return out;
}

function splitResponseHeaders(raw: IncomingHttpHeaders): {
  headers: Record<string, string>;
  cookies: string[];
} {
  const copy: NodeJS.Dict<string | string[]> = { ...raw };
  stripHopByHopHeaders(copy);
  delete copy['content-length'];
  const cookies = copy['set-cookie'];
  delete copy['set-cookie'];
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(copy)) {
    if (value === undefined) continue;
    headers[name] = Array.isArray(value) ? value.join(', ') : value;
  }
  return {
    headers,
    cookies: cookies === undefined ? [] : Array.isArray(cookies) ? cookies : [cookies],
  };
}

function originError(statusCode: 502 | 504, detail: string): WebFunctionOriginResult {
  return {
    statusCode,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
    cookies: [],
    body: Buffer.from(
      `${statusCode === 502 ? 'Bad Gateway' : 'Gateway Timeout'}: ${detail.replace(/[\r\n]+/g, ' ')}\n`
    ),
  };
}

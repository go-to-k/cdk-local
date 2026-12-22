import type { IncomingHttpHeaders } from 'node:http';
import {
  buildHttpApiV2Event,
  type HttpRequestSnapshot,
  type MatchedRouteContext,
} from './api-gateway-event.js';
import { translateLambdaResponse } from './api-gateway-response.js';
import type { DiscoveredRoute } from './route-discovery.js';

export interface LambdaUrlOriginRequest {
  method: string;
  uri: string;
  querystring: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
  sourceIp?: string;
}

export interface LambdaUrlOriginResult {
  statusCode: number;
  headers: Record<string, string>;
  cookies: string[];
  body: Buffer;
}

export async function serveLambdaUrlOrigin(args: {
  invoke: (event: Record<string, unknown>) => Promise<unknown>;
  functionUrlLogicalId: string;
  functionLogicalId: string;
  request: LambdaUrlOriginRequest;
}): Promise<LambdaUrlOriginResult> {
  const { request } = args;
  const snapshot: HttpRequestSnapshot = {
    method: request.method,
    rawUrl: request.querystring ? `${request.uri}?${request.querystring}` : request.uri,
    headers: normalizeHeaders(request.headers),
    body: request.body,
    ...(request.sourceIp !== undefined && { sourceIp: request.sourceIp }),
  };
  const route: DiscoveredRoute = {
    method: 'ANY',
    pathPattern: '$default',
    lambdaLogicalId: args.functionLogicalId,
    source: 'function-url',
    apiVersion: 'v2',
    stage: '$default',
    apiLogicalId: args.functionUrlLogicalId,
    invokeMode: 'BUFFERED',
    declaredAt: args.functionUrlLogicalId,
  };
  const ctx: MatchedRouteContext = { route, pathParameters: {}, matchedPath: request.uri };
  const event = buildHttpApiV2Event(snapshot, ctx);
  const payload = await args.invoke(event);
  const translated = translateLambdaResponse(payload, 'v2');
  return {
    statusCode: translated.statusCode,
    headers: translated.headers,
    cookies: translated.cookies,
    body: translated.body,
  };
}

function normalizeHeaders(headers: IncomingHttpHeaders): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    out[name] = Array.isArray(value) ? value : [value];
  }
  return out;
}

import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { getLogger } from '../utils/logger.js';
import { pathAuthVariants } from '../utils/path-variants.js';
import { albPathPatternMatches } from './alb-path-matcher.js';
import {
  buildViewerRequestEvent,
  buildViewerResponseEvent,
  runViewerRequest,
  runViewerResponse,
  serializeCfQueryString,
  type CfResponse,
  type CfValue,
} from './cloudfront-function-runtime.js';
import {
  applyEdgeRequestResult,
  applyEdgeResponseResult,
  buildEdgeRequestEvent,
  buildEdgeResponseEvent,
  type EdgeRequestInput,
  type EdgeResponseResult,
} from './cloudfront-edge-event.js';
import type {
  ResolvedBehavior,
  ResolvedDistribution,
  ResolvedOrigin,
} from './cloudfront-resolver.js';
import { serveLambdaUrlOrigin } from './cloudfront-lambda-origin.js';
import {
  serveWebFunctionOrigin,
  type WebFunctionOriginTarget,
} from './cloudfront-web-function-origin.js';
import { serveFromStaticOrigin } from './cloudfront-static-origin.js';
import type { S3OriginReader } from './cloudfront-s3-origin.js';
import type { FrontDoorTlsMaterials } from './front-door-tls.js';
import { applyCorsResponseHeadersFromConfig, matchPreflight } from './cors-handler.js';
import { applyResponseHeadersPolicyHeaders } from './response-headers-policy.js';
import { formatAuthority } from '../utils/url-authority.js';
import { displayIdent } from '../utils/ident-display.js';
import { displayUntrustedValue } from '../utils/assembly-path.js';
import { flattenToOneLine } from './credential-error.js';

export type LambdaUrlInvokerMap = Map<string, (event: Record<string, unknown>) => Promise<unknown>>;

export interface StartedCloudFrontServer {
  url: string;
  port: number;
  scheme: 'http' | 'https';
  update(distribution: ResolvedDistribution): void;
  close(): Promise<void>;
}

export interface StartCloudFrontServerOptions {
  distribution: ResolvedDistribution;
  host: string;
  port: number;
  tls?: FrontDoorTlsMaterials;
  lambdaInvokers?: LambdaUrlInvokerMap;
  edgeInvokers?: LambdaUrlInvokerMap;
  s3OriginReaders?: Map<string, S3OriginReader>;
  webFunctionOrigins?: Map<string, WebFunctionOriginTarget>;
}

export async function startCloudFrontServer(
  options: StartCloudFrontServerOptions
): Promise<StartedCloudFrontServer> {
  const logger = getLogger().child('cloudfront');
  const lambdaInvokers: LambdaUrlInvokerMap = options.lambdaInvokers ?? new Map();
  const edgeInvokers: LambdaUrlInvokerMap = options.edgeInvokers ?? new Map();
  const s3OriginReaders: Map<string, S3OriginReader> = options.s3OriginReaders ?? new Map();
  const webFunctionOrigins: Map<string, WebFunctionOriginTarget> =
    options.webFunctionOrigins ?? new Map();
  const state: { distribution: ResolvedDistribution } = { distribution: options.distribution };

  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    void handleRequest(
      req,
      res,
      state,
      lambdaInvokers,
      edgeInvokers,
      s3OriginReaders,
      webFunctionOrigins,
      logger
    ).catch((err) => {
      logger.warn(`Request handling failed: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader('content-type', 'text/plain; charset=utf-8');
      }
      if (!res.writableEnded) res.end('Internal error in cdkl start-cloudfront.\n');
    });
  };

  const scheme: 'http' | 'https' = options.tls ? 'https' : 'http';
  if (!options.tls) {
    for (const b of options.distribution.behaviors) {
      if (b.viewerProtocolPolicy !== 'https-only' && b.viewerProtocolPolicy !== 'redirect-to-https')
        continue;
      getLogger().warn(
        `Cache behavior ${displayIdent(b.pathPattern ?? 'default')} has ViewerProtocolPolicy ${displayIdent(b.viewerProtocolPolicy)}, which is not applied: this server speaks plain HTTP (pass --tls to serve HTTPS), and an HTTP request is served rather than redirected or refused.`
      );
    }
  }
  const server: Server = options.tls
    ? createHttpsServer({ cert: options.tls.certPem, key: options.tls.keyPem }, handler)
    : createHttpServer(handler);

  const port = await listen(server, options.host, options.port);
  const url = `${scheme}://${formatAuthority(options.host, port)}`;
  return {
    url,
    port,
    scheme,
    update(distribution: ResolvedDistribution): void {
      state.distribution = distribution;
    },
    close(): Promise<void> {
      return new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      });
    },
  };
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  state: { distribution: ResolvedDistribution },
  lambdaInvokers: LambdaUrlInvokerMap,
  edgeInvokers: LambdaUrlInvokerMap,
  s3OriginReaders: Map<string, S3OriginReader>,
  webFunctionOrigins: Map<string, WebFunctionOriginTarget>,
  logger: ReturnType<typeof getLogger>
): Promise<void> {
  const distribution = state.distribution;
  const rawUrl = req.url ?? '/';
  const queryIdx = rawUrl.indexOf('?');
  const uri = queryIdx === -1 ? rawUrl : rawUrl.slice(0, queryIdx);
  const querystring = queryIdx === -1 ? '' : rawUrl.slice(queryIdx + 1);

  const behavior = matchBehavior(distribution.behaviors, uri);
  if (!behavior) {
    writePlain(res, 404, 'No cache behavior matched.\n');
    return;
  }

  if (
    behavior.restrictedViewerAccess ||
    pathAuthVariants(uri).some(
      (variant) => matchBehavior(distribution.behaviors, variant)?.restrictedViewerAccess
    )
  ) {
    res.statusCode = 403;
    res.setHeader('content-type', 'text/xml');
    res.end(MISSING_KEY_BODY);
    return;
  }

  if (behavior.cors) {
    const preflight = matchPreflight(
      { method: req.method ?? 'GET', headers: nodeHeadersToRecord(req.headers) },
      behavior.cors
    );
    if (preflight) {
      res.statusCode = preflight.statusCode;
      setHeadersSafely(res, preflight.headers, logger);
      res.end();
      return;
    }
  }

  const config = {
    distributionDomainName: req.headers.host ?? 'localhost',
    distributionId: distribution.logicalId,
    requestId: `cdkl-${Date.now().toString(36)}-${Math.floor(performance.now()).toString(36)}`,
  };
  const clientIp = req.socket.remoteAddress ?? '127.0.0.1';

  let requestEvent = buildViewerRequestEvent({
    method: req.method ?? 'GET',
    uri,
    querystring,
    headers: req.headers,
    ip: clientIp,
    distributionId: distribution.logicalId,
    domainName: req.headers.host ?? 'localhost',
    requestId: config.requestId,
  });
  if (behavior.viewerRequest) {
    const outcome = await runViewerRequest(behavior.viewerRequest, requestEvent);
    if (outcome.kind === 'response') {
      writeCfResponse(res, outcome.response, logger);
      return;
    }
    requestEvent = { ...requestEvent, request: outcome.request };
  }

  let edgeInput: EdgeRequestInput = {
    clientIp,
    method: requestEvent.request.method,
    uri: requestEvent.request.uri,
    querystring: serializeCfQueryString(requestEvent.request.querystring),
    headers: cfHeadersToRawMap(requestEvent.request.headers),
  };

  for (const eventType of ['viewer-request', 'origin-request'] as const) {
    const assoc =
      eventType === 'viewer-request'
        ? behavior.lambdaEdge?.viewerRequest
        : behavior.lambdaEdge?.originRequest;
    if (!assoc) continue;
    const invoke = edgeInvokers.get(assoc.functionLogicalId);
    if (!invoke) {
      logger.warn(
        `Lambda@Edge ${eventType} function ${displayIdent(assoc.functionLogicalId)} was not booted (it failed to boot at start-up, see the boot warning, or was added after start-up); skipping. Restart start-cloudfront.`
      );
      continue;
    }
    if (assoc.includeBody && edgeInput.body === undefined) {
      edgeInput = { ...edgeInput, body: await readRequestBody(req) };
    }
    const event = buildEdgeRequestEvent({
      eventType,
      config,
      request: edgeInput,
      includeBody: assoc.includeBody,
    });
    const result = await invoke(event as unknown as Record<string, unknown>);
    const outcome = applyEdgeRequestResult(result, edgeInput);
    if (outcome.kind === 'response') {
      writeEdgeResponse(res, outcome.response, behavior, req, logger);
      return;
    }
    edgeInput = outcome.request;
  }

  const origin = distribution.origins.get(behavior.targetOriginId);
  const originResult = await serveFromOrigin(origin, {
    uri: edgeInput.uri,
    querystring: edgeInput.querystring,
    method: edgeInput.method,
    headers: rawMapToIncomingHeaders(edgeInput.headers),
    readBody: () =>
      edgeInput.body !== undefined ? Promise.resolve(edgeInput.body) : readRequestBody(req),
    sourceIp: clientIp,
    distribution,
    lambdaInvokers,
    s3OriginReaders,
    webFunctionOrigins,
    logger,
  });
  if (!originResult) return writePlain(res, 502, originUnavailableMessage(origin, behavior));

  let finalStatus = originResult.statusCode;
  let finalHeaders = originResult.headers;
  let finalBody = originResult.body;
  const setCookies = [...(originResult.setCookies ?? [])];

  if (behavior.lambdaEdge?.originResponse) {
    const r = await runEdgeResponseStage(
      behavior.lambdaEdge.originResponse,
      'origin-response',
      {
        config,
        request: edgeInput,
        statusCode: finalStatus,
        headers: finalHeaders,
        body: finalBody,
      },
      edgeInvokers,
      logger
    );
    if (r) {
      finalStatus = r.statusCode;
      finalHeaders = r.headers;
      finalBody = r.body;
      setCookies.push(...r.setCookies);
    }
  }

  if (behavior.viewerResponse) {
    const responseEvent = buildViewerResponseEvent(requestEvent, {
      statusCode: finalStatus,
      headers: finalHeaders,
    });
    const mutated = await runViewerResponse(behavior.viewerResponse, responseEvent);
    finalStatus = mutated.statusCode;
    finalHeaders = cfHeadersToPlain(mutated.headers, finalHeaders);
  }
  if (behavior.lambdaEdge?.viewerResponse) {
    const r = await runEdgeResponseStage(
      behavior.lambdaEdge.viewerResponse,
      'viewer-response',
      {
        config,
        request: edgeInput,
        statusCode: finalStatus,
        headers: finalHeaders,
        body: finalBody,
      },
      edgeInvokers,
      logger
    );
    if (r) {
      finalStatus = r.statusCode;
      finalHeaders = r.headers;
      finalBody = r.body;
      setCookies.push(...r.setCookies);
    }
  }

  for (const name of Object.keys(finalHeaders)) {
    if (name.toLowerCase() === 'set-cookie') {
      setCookies.push(finalHeaders[name]!);
      delete finalHeaders[name];
    }
  }

  res.statusCode = finalStatus;
  setHeadersSafely(res, finalHeaders, logger);
  if (setCookies.length > 0) {
    try {
      res.setHeader('set-cookie', setCookies);
    } catch (err) {
      logger.warn(
        `Skipping invalid Set-Cookie header(s): ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
  applyResponseHeadersPolicy(res, behavior, req, logger);
  res.end(finalBody);
}

function applyResponseHeadersPolicy(
  res: ServerResponse,
  behavior: ResolvedBehavior,
  req: IncomingMessage,
  logger: ReturnType<typeof getLogger>
): void {
  if (behavior.responseHeaders) {
    applyResponseHeadersPolicyHeaders(res, behavior.responseHeaders, (name, err) =>
      logger.warn(
        `Skipping invalid response headers policy header ${displayUntrustedValue(name)}: ${flattenToOneLine(err instanceof Error ? err.message : String(err))}`
      )
    );
  }
  if (behavior.cors) {
    const origin = req.headers.origin;
    applyCorsResponseHeadersFromConfig(
      res,
      behavior.cors,
      typeof origin === 'string' ? origin : undefined
    );
  }
}

async function runEdgeResponseStage(
  assoc: { functionLogicalId: string },
  eventType: 'origin-response' | 'viewer-response',
  ctx: {
    config: { distributionDomainName: string; distributionId: string; requestId: string };
    request: EdgeRequestInput;
    statusCode: number;
    headers: Record<string, string>;
    body: Buffer;
  },
  edgeInvokers: LambdaUrlInvokerMap,
  logger: ReturnType<typeof getLogger>
): Promise<EdgeResponseResult | undefined> {
  const invoke = edgeInvokers.get(assoc.functionLogicalId);
  if (!invoke) {
    logger.warn(
      `Lambda@Edge ${eventType} function ${displayIdent(assoc.functionLogicalId)} was not booted (it failed to boot at start-up, see the boot warning, or was added after start-up); skipping. Restart start-cloudfront.`
    );
    return undefined;
  }
  const event = buildEdgeResponseEvent({
    eventType,
    config: ctx.config,
    request: ctx.request,
    response: { statusCode: ctx.statusCode, headers: ctx.headers },
  });
  const result = await invoke(event as unknown as Record<string, unknown>);
  return applyEdgeResponseResult(
    result,
    { statusCode: ctx.statusCode, headers: ctx.headers },
    ctx.body
  );
}

function writeEdgeResponse(
  res: ServerResponse,
  result: EdgeResponseResult,
  behavior: ResolvedBehavior,
  req: IncomingMessage,
  logger: ReturnType<typeof getLogger>
): void {
  if (!req.readableEnded) req.resume();
  res.statusCode = result.statusCode;
  setHeadersSafely(res, result.headers, logger);
  if (result.setCookies.length > 0) {
    try {
      res.setHeader('set-cookie', result.setCookies);
    } catch {
      /** best-effort */
    }
  }
  applyResponseHeadersPolicy(res, behavior, req, logger);
  res.end(result.body);
}

function cfHeadersToRawMap(cf: Record<string, CfValue>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [name, val] of Object.entries(cf)) {
    if (val.multiValue && val.multiValue.length > 0) out[name] = val.multiValue.map((m) => m.value);
    else out[name] = [val.value];
  }
  return out;
}

function rawMapToIncomingHeaders(headers: Record<string, string[]>): IncomingMessage['headers'] {
  const out: Record<string, string | string[]> = {};
  for (const [name, values] of Object.entries(headers)) {
    out[name] = values.length === 1 ? values[0]! : values;
  }
  return out;
}

function nodeHeadersToRecord(headers: IncomingMessage['headers']): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    out[name.toLowerCase()] = Array.isArray(value) ? value : [value];
  }
  return out;
}

function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise<Buffer>((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolveBody(Buffer.concat(chunks)));
    req.on('error', rejectBody);
  });
}

function setHeadersSafely(
  res: ServerResponse,
  headers: Record<string, string>,
  logger: ReturnType<typeof getLogger>
): void {
  for (const [name, value] of Object.entries(headers)) {
    try {
      res.setHeader(name, value.replace(/[\r\n]/g, ''));
    } catch (err) {
      logger.warn(
        `Skipping invalid response header ${displayIdent(name)}: ${flattenToOneLine(err instanceof Error ? err.message : String(err))}`
      );
    }
  }
}

interface OriginResult {
  statusCode: number;
  headers: Record<string, string>;
  body: Buffer;
  setCookies?: string[];
}

interface ServeFromOriginArgs {
  uri: string;
  querystring: string;
  method: string;
  headers: IncomingMessage['headers'];
  readBody: () => Promise<Buffer>;
  sourceIp: string;
  distribution: ResolvedDistribution;
  lambdaInvokers: LambdaUrlInvokerMap;
  s3OriginReaders: Map<string, S3OriginReader>;
  webFunctionOrigins: Map<string, WebFunctionOriginTarget>;
  logger: ReturnType<typeof getLogger>;
}

async function serveFromOrigin(
  origin: ResolvedOrigin | undefined,
  args: ServeFromOriginArgs
): Promise<OriginResult | undefined> {
  const { distribution } = args;
  if (!origin) return undefined;

  if (origin.kind === 'lambda-url') {
    if (
      origin.iamAuth === 'deny' ||
      (origin.iamAuth === 'oac-no-override' &&
        Object.keys(args.headers).some((k) => k.toLowerCase() === 'authorization'))
    ) {
      return {
        statusCode: 403,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from('{"Message":"Forbidden"}'),
      };
    }
    const invoke = args.lambdaInvokers.get(origin.functionLogicalId);
    if (!invoke) return undefined;
    const result = await serveLambdaUrlOrigin({
      invoke,
      functionUrlLogicalId: origin.functionUrlLogicalId,
      functionLogicalId: origin.functionLogicalId,
      request: {
        method: args.method,
        uri: args.uri,
        querystring: args.querystring,
        headers: args.headers,
        body: await args.readBody(),
        sourceIp: args.sourceIp,
      },
    });
    return {
      statusCode: result.statusCode,
      headers: result.headers,
      body: result.body,
      ...(result.cookies.length > 0 && { setCookies: result.cookies }),
    };
  }

  if (origin.kind === 'web-function') {
    if (origin.iamAuth === 'deny') {
      return {
        statusCode: 403,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from('{"Message":"Forbidden"}'),
      };
    }
    const target = args.webFunctionOrigins.get(origin.endpointLogicalId);
    if (!target) return undefined;
    const result = await serveWebFunctionOrigin({
      target,
      request: {
        method: args.method,
        uri: args.uri,
        querystring: args.querystring,
        headers: args.headers,
        body: await args.readBody(),
        sourceIp: args.sourceIp,
      },
      ...(origin.readTimeoutSeconds !== undefined && {
        readTimeoutSeconds: origin.readTimeoutSeconds,
      }),
    });
    return {
      statusCode: result.statusCode,
      headers: result.headers,
      body: result.body,
      ...(result.cookies.length > 0 && { setCookies: result.cookies }),
    };
  }

  if (origin.kind === 's3-deployed') {
    const reader = args.s3OriginReaders.get(origin.originId);
    if (!reader) return undefined;
    const result = await reader({
      uri: args.uri,
      ...(distribution.defaultRootObject !== undefined && {
        defaultRootObject: distribution.defaultRootObject,
      }),
      customErrorResponses: distribution.customErrorResponses,
    });
    return { statusCode: result.statusCode, headers: result.headers, body: result.body };
  }

  if (origin.kind !== 's3') return undefined;
  const result = serveFromStaticOrigin({
    localDirs: origin.localDirs,
    ...(origin.fromAssembly === true && { containLinks: true }),
    ...(origin.hideDotfilesIn !== undefined && { hideDotfilesIn: origin.hideDotfilesIn }),
    uri: args.uri,
    ...(distribution.defaultRootObject !== undefined && {
      defaultRootObject: distribution.defaultRootObject,
    }),
    customErrorResponses: distribution.customErrorResponses,
  });
  return { statusCode: result.statusCode, headers: result.headers, body: result.body };
}

function originUnavailableMessage(
  origin: ResolvedOrigin | undefined,
  behavior: ResolvedBehavior
): string {
  if (!origin)
    return `Behavior ${behavior.pathPattern === undefined ? '(default)' : displayUntrustedValue(behavior.pathPattern)} targets unknown origin ${displayIdent(behavior.targetOriginId)}.\n`;
  if (origin.kind === 'lambda-url') {
    return (
      `Origin ${displayIdent(origin.originId)} is a Lambda Function URL origin whose backing function ` +
      `${displayIdent(origin.functionLogicalId)} was not booted (it was added after start-up). Restart start-cloudfront.\n`
    );
  }
  if (origin.kind === 'web-function') {
    return (
      `Origin ${displayIdent(origin.originId)} is a Lambda Web Function endpoint origin whose endpoint ` +
      `${displayIdent(origin.endpointLogicalId)} was not booted (it was added after start-up). Restart start-cloudfront.\n`
    );
  }
  if (origin.kind === 'custom') {
    return (
      `Origin ${displayIdent(origin.originId)} is a custom (non-S3) origin (${displayUntrustedValue(String(origin.domainName))}). ` +
      'cdkl start-cloudfront serves S3, Lambda Function URL and Lambda Web Function endpoint origins only.\n'
    );
  }
  if (origin.kind === 's3-deployed') {
    return (
      `Origin ${displayIdent(origin.originId)} is a deployed-S3 origin (bucket ${displayIdent(origin.bucketName)}) whose ` +
      'reader was not booted (it was promoted after start-up). Restart start-cloudfront.\n'
    );
  }
  return (
    `Origin ${displayIdent(origin.originId)} is an S3 origin with no resolvable local source. ` +
    `Point it at a directory with --origin ${origin.originId}=<dir>.\n`
  );
}

export function matchBehavior(
  behaviors: readonly ResolvedBehavior[],
  uri: string
): ResolvedBehavior | undefined {
  let fallback: ResolvedBehavior | undefined;
  for (const behavior of behaviors) {
    if (behavior.pathPattern === undefined) {
      fallback = behavior;
      continue;
    }
    if (albPathPatternMatches(behavior.pathPattern, uri)) return behavior;
  }
  return fallback;
}

function writeCfResponse(
  res: ServerResponse,
  response: CfResponse,
  logger: ReturnType<typeof getLogger>
): void {
  res.statusCode = response.statusCode;
  setHeadersSafely(res, cfHeadersToPlain(response.headers, {}), logger);
  const body = cfResponseBody(response);
  res.end(body);
}

function cfResponseBody(response: CfResponse): Buffer {
  if (response.body === undefined) return Buffer.alloc(0);
  if (typeof response.body === 'string') return Buffer.from(response.body);
  const data = response.body.data ?? '';
  return response.body.encoding === 'base64' ? Buffer.from(data, 'base64') : Buffer.from(data);
}

function cfHeadersToPlain(
  cf: Record<string, CfValue>,
  base: Record<string, string>
): Record<string, string> {
  const out: Record<string, string> = { ...base };
  for (const [name, val] of Object.entries(cf)) {
    if (val.multiValue && val.multiValue.length > 0) {
      out[name] = val.multiValue.map((m) => m.value).join(', ');
    } else {
      out[name] = val.value;
    }
  }
  return out;
}

const MISSING_KEY_BODY =
  '<?xml version="1.0" encoding="UTF-8"?><Error><Code>MissingKey</Code>' +
  '<Message>Missing Key-Pair-Id query parameter or cookie value</Message></Error>';

function writePlain(res: ServerResponse, status: number, body: string): void {
  res.statusCode = status;
  res.setHeader('content-type', 'text/plain; charset=utf-8');
  res.end(body);
}

function listen(server: Server, host: string, port: number): Promise<number> {
  return new Promise<number>((resolvePort, rejectPort) => {
    server.once('error', rejectPort);
    server.listen(port, host, () => {
      const addr = server.address();
      const bound = typeof addr === 'object' && addr ? addr.port : port;
      server.removeListener('error', rejectPort);
      resolvePort(bound);
    });
  });
}

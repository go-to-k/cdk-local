import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { firstUsableRegion } from './dynamic-reference-resolver.js';
import {
  collapseSlashes,
  hasEmptyInteriorSegment,
  pathAuthVariants,
} from '../utils/path-variants.js';
import { createServer as createHttpsServer } from 'node:https';
import type { TLSSocket, PeerCertificate, DetailedPeerCertificate } from 'node:tls';
import { readFileSync } from 'node:fs';
import { getLogger } from '../utils/logger.js';
import { invokeRie, invokeRieStreaming } from './rie-client.js';
import {
  applyAuthorizerOverlay,
  buildHttpApiV2Event,
  buildRestV1Event,
  type AuthorizerEventOverlay,
  type HttpRequestSnapshot,
  type MatchedRouteContext,
} from './api-gateway-event.js';
import { translateLambdaResponse } from './api-gateway-response.js';
import { matchRoute } from './route-matcher.js';
import type { DiscoveredRoute } from './route-discovery.js';
import type { ContainerPool } from './container-pool.js';
import {
  dispatchAwsLambdaIntegration,
  dispatchHttpIntegration,
  dispatchHttpProxyIntegration,
  dispatchMockIntegration,
  type RestV1IntegrationRequest,
  type RestV1IntegrationOutcome,
} from './rest-v1-integrations.js';
import { randomUUID } from 'node:crypto';
import { applyCorsResponseHeaders, matchPreflight, type CorsConfig } from './cors-handler.js';
import {
  buildIdentityHash,
  compileIdentityValidation,
  tokenHasAnyScope,
  type AuthorizerInfo,
  type CognitoUserPoolAuthorizer,
  type JwtAuthorizer,
  type RouteWithAuth,
} from './authorizer-resolver.js';
import type { AuthorizerCache, CachedAuthorizerResult } from './authorizer-cache.js';
import { buildAuthorizerContextShape } from './authorizer-context.js';
import {
  buildMethodArn,
  computeRequestIdentityHash,
  evaluateCachedLambdaPolicy,
  invokeRequestAuthorizer,
  invokeTokenAuthorizer,
  warnPolicyConditionOnce,
} from './lambda-authorizer.js';
import {
  type JwksCache,
  type WarnedAt,
  verifyCognitoJwt,
  verifyJwtAuthorizer,
  extractToken,
} from './cognito-jwt.js';
import { type CredentialsLoader, verifySigV4 } from './sigv4-verify.js';
import {
  applyResponseParameters,
  dispatchServiceIntegration,
  type ResponseParameterContext,
} from './httpv2-service-integration.js';
import {
  resolveServiceIntegrationParameters,
  type RequestParameterContext,
} from './parameter-mapping.js';
import { getEmbedConfig } from './embed-config.js';
import { displayIdent, displayStackName } from '../utils/ident-display.js';

/** No `setInterval`-driven work here: the event loop must drain on graceful shutdown. */

export interface ServerState {
  routes: readonly RouteWithAuth[];
  pool: ContainerPool;
  corsConfigByApiId: Map<string, CorsConfig>;
}

export interface StartApiServerOptions {
  state: ServerState;
  rieTimeoutMs: number;
  host: string;
  port: number;
  authorizerCache?: AuthorizerCache;
  jwksCache?: JwksCache;
  jwksWarnedAt?: WarnedAt;
  mtls?: MtlsServerConfig;
  sigV4CredentialsLoader?: CredentialsLoader;
  sigV4WarnedForeignIds?: Set<string>;
  /** Default off (warn-and-pass): local execution is not a full auth boundary. */
  sigV4Strict?: boolean;
  defaultRegion?: string;
  /** `--region` as given (never an env default): the SigV4 scope region for an env-agnostic stack. */
  sigV4Region?: string;
  preDispatch?: (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;
}

export interface MtlsServerConfig {
  caPem: Buffer;
  certPem: Buffer;
  keyPem: Buffer;
}

export interface StartedApiServer {
  port: number;
  host: string;
  scheme: 'http' | 'https';
  server: Server;
  close: () => Promise<void>;
  /** Returns the previous state; dispose its pool only after in-flight requests drain. */
  setServerState: (next: ServerState) => ServerState;
  getServerState: () => ServerState;
}

export async function startApiServer(opts: StartApiServerOptions): Promise<StartedApiServer> {
  const logger = getLogger().child('start-api');
  let currentState: ServerState = opts.state;

  const requestHandler = (req: IncomingMessage, res: ServerResponse) => {
    handleRequest(req, res, currentState, opts).catch((err) => {
      logger.error(
        `Unhandled request error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`
      );
      if (!res.headersSent) {
        writeError(res, 502);
      }
    });
  };
  const server: Server = opts.mtls
    ? (createHttpsServer(
        {
          requestCert: true,
          rejectUnauthorized: true,
          ca: opts.mtls.caPem,
          cert: opts.mtls.certPem,
          key: opts.mtls.keyPem,
        },
        requestHandler
      ) as unknown as Server)
    : createServer(requestHandler);
  const scheme: 'http' | 'https' = opts.mtls ? 'https' : 'http';

  server.on('connection', (socket) => {
    socket.setNoDelay(true);
  });

  const { actualPort, actualHost } = await new Promise<{ actualPort: number; actualHost: string }>(
    (resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(opts.port, opts.host, () => {
        const addr = server.address();
        if (addr === null || typeof addr === 'string') {
          rejectListen(new Error('Could not determine listening address'));
          return;
        }
        resolveListen({ actualPort: addr.port, actualHost: opts.host });
      });
    }
  );

  let closed = false;
  return {
    port: actualPort,
    host: actualHost,
    scheme,
    server,
    close: async (): Promise<void> => {
      if (closed) return;
      closed = true;
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections?.();
      });
    },
    setServerState: (next: ServerState): ServerState => {
      const prev = currentState;
      currentState = next;
      return prev;
    },
    getServerState: (): ServerState => currentState,
  };
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  state: ServerState,
  opts: StartApiServerOptions
): Promise<void> {
  const logger = getLogger().child('start-api');

  // Must run before the body is read: the hook consumes the body of requests it claims.
  if (opts.preDispatch) {
    try {
      const handled = await opts.preDispatch(req, res);
      if (handled) return;
    } catch (err) {
      logger.error(
        `preDispatch hook threw: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`
      );
      if (!res.headersSent) writeError(res, 502);
      return;
    }
  }

  const bodyBuf = await readBody(req);

  const rawUrl = req.url ?? '/';
  const method = (req.method ?? 'GET').toUpperCase();

  const requestPath = rawUrl.split('?')[0] ?? '/';

  // Preflight must run before the authorizer pass: preflight requests carry no credentials.
  const preflightHandled =
    method === 'OPTIONS' ? maybeHandleCorsPreflight(req, res, requestPath, state) : false;
  if (preflightHandled) return;

  const flatRoutes = state.routes.map((r) => r.route);
  const match = matchRoute(method, requestPath, flatRoutes);
  if (!match) {
    writeError(res, 404, '{"message":"Not Found"}');
    return;
  }

  const requestOrigin = pickFirstHeaderValue(collectHeaders(req), 'origin') ?? undefined;
  const applyCors = (): void => {
    applyCorsResponseHeaders(res, match.route.apiLogicalId, state.corsConfigByApiId, requestOrigin);
  };

  if (match.route.mockCors) {
    writeMockCorsPreflight(res, match.route.mockCors);
    return;
  }

  if (match.route.unsupported) {
    applyCors();
    writeNotImplemented(res, match.route.unsupported.reason);
    return;
  }

  // An empty path segment matches no REST API resource, so API Gateway answers it 403.
  if (match.route.apiVersion === 'v1' && hasEmptyInteriorSegment(requestPath)) {
    applyCors();
    writeError(res, 403, '{"message":"Missing Authentication Token"}');
    return;
  }

  const matchedEntry = state.routes.find(
    (r) => r.route.declaredAt === match.route.declaredAt && r.route.method === match.route.method
  );
  const authorizer = matchedEntry?.authorizer;

  const clientCert = opts.mtls ? extractClientCert(req) : undefined;
  const snapshot: HttpRequestSnapshot = {
    method,
    rawUrl,
    headers: collectHeaders(req),
    body: bodyBuf,
    ...(req.socket.remoteAddress !== undefined && { sourceIp: req.socket.remoteAddress }),
    ...(clientCert && { clientCert }),
  };
  const matchCtx: MatchedRouteContext = {
    route: match.route,
    pathParameters: match.pathParameters,
    matchedPath: requestPath,
  };

  let baseEvent =
    match.route.apiVersion === 'v1'
      ? buildRestV1Event(snapshot, matchCtx)
      : buildHttpApiV2Event(snapshot, matchCtx);

  // Authorize before service-integration dispatch and container acquire, so a deny has no side
  // effects.
  let authResult: CachedAuthorizerResult | undefined;
  if (authorizer) {
    let outcome: AuthorizerOutcome;
    try {
      outcome = await runAuthorizerPass(
        authorizer,
        snapshot,
        matchCtx,
        state,
        opts,
        baseEvent['requestContext'] as Record<string, unknown>
      );
    } catch (err) {
      logger.error(
        `Authorizer ${displayIdent(authorizer.logicalId)} threw for ${displayStackName(match.route.declaredAt)}: ${err instanceof Error ? err.message : String(err)}`
      );
      applyCors();
      writeAuthRejection(res, match.route.apiVersion, 'policy-deny', authorizer.kind);
      return;
    }
    if (!outcome.result.allow) {
      applyCors();
      writeAuthRejection(
        res,
        match.route.apiVersion,
        outcome.denyKind ?? 'policy-deny',
        authorizer.kind
      );
      return;
    }
    authResult = outcome.result;
    const overlay = buildOverlay(authorizer, authResult, match.route.apiVersion);
    if (overlay) {
      baseEvent = applyAuthorizerOverlay(baseEvent, overlay);
    }
  }

  if (match.route.serviceIntegration) {
    applyCors();
    await handleServiceIntegrationRequest(req, res, match, bodyBuf, opts, authorizer, authResult);
    return;
  }

  if (match.route.restV1Integration) {
    try {
      const outcome = await dispatchRestV1Integration(
        match.route.restV1Integration,
        snapshot,
        matchCtx,
        state,
        opts
      );
      applyCors();
      writeIntegrationOutcome(res, outcome);
    } catch (err) {
      logger.error(
        `REST v1 ${match.route.restV1Integration.kind} dispatch failed for ${displayStackName(match.route.declaredAt)}: ${err instanceof Error ? err.message : String(err)}`
      );
      if (!res.headersSent) {
        applyCors();
        writeError(res, 502);
      } else {
        res.end();
      }
    }
    return;
  }

  let handle;
  try {
    handle = await state.pool.acquire(match.route.lambdaLogicalId);
  } catch (err) {
    logger.error(
      `Failed to acquire container for ${displayIdent(match.route.lambdaLogicalId)}: ${err instanceof Error ? err.message : String(err)}`
    );
    applyCors();
    writeError(res, 502);
    return;
  }

  if (match.route.invokeMode === 'RESPONSE_STREAM') {
    const restStream = match.route.apiVersion === 'v1';
    let streamResult: import('./rie-client.js').StreamingInvokeResult | undefined;
    try {
      streamResult = await invokeRieStreaming(
        handle.containerHost,
        handle.hostPort,
        baseEvent,
        opts.rieTimeoutMs,
        restStream ? { preludeMaxBytes: REST_STREAM_PRELUDE_MAX_BYTES } : {}
      );
      if (restStream && streamResult.preludeSynthesized) {
        streamResult.body.on('error', () => {
          /** swallow — the stream is discarded on purpose */
        });
        streamResult.body.destroy();
        logger.error(
          `REST API streaming response from ${displayIdent(match.route.lambdaLogicalId)} has no metadata prelude + 8-NUL delimiter; API Gateway answers 500 for a ResponseTransferMode STREAM integration whose handler does not emit them. Wrap the handler with awslambda.streamifyResponse and call awslambda.HttpResponseStream.from(responseStream, { statusCode, headers }) before writing.`
        );
        applyCors();
        writeError(res, 500);
        state.pool.release(handle);
        return;
      }
      try {
        applyCors();
        writeStreamingResponse(res, streamResult, () => state.pool.release(handle));
      } catch (writeErr) {
        // Destroy the unconsumed body to release its reader; without an `error` listener the
        // destroy is an uncaught exception.
        streamResult.body.on('error', () => {
          /** swallow — the original `writeErr` is what the caller sees */
        });
        streamResult.body.destroy(
          writeErr instanceof Error ? writeErr : new Error(String(writeErr))
        );
        throw writeErr;
      }
      // writeStreamingResponse releases the pool entry itself: the body is still piping when it
      // returns.
      return;
    } catch (err) {
      // Check by name: test mocks of rie-client do not export the error class.
      const preludeLimit = err instanceof Error && err.name === 'StreamingPreludeLimitError';
      logger.error(
        `RIE streaming invoke failed for ${displayIdent(match.route.lambdaLogicalId)}: ${
          err instanceof Error ? err.message : String(err)
        }${preludeLimit && restStream ? ' API Gateway requires the delimiter within the first 16 KB of a REST API response stream and answers 500 otherwise.' : ''}`
      );
      if (!res.headersSent) {
        applyCors();
        writeError(res, preludeLimit && restStream ? 500 : 502);
      } else {
        res.end();
      }
      state.pool.release(handle);
      return;
    }
  }

  try {
    const invokeResult = await invokeRie(
      handle.containerHost,
      handle.hostPort,
      baseEvent,
      opts.rieTimeoutMs
    );

    const translated = translateLambdaResponse(invokeResult.payload, match.route.apiVersion);
    res.statusCode = translated.statusCode;
    for (const [name, value] of Object.entries(translated.headers)) {
      res.setHeader(name, value);
    }
    if (translated.cookies.length > 0) {
      res.setHeader('set-cookie', translated.cookies);
    }
    applyCors();
    res.end(translated.body);
  } catch (err) {
    logger.error(
      `RIE invoke failed for ${displayIdent(match.route.lambdaLogicalId)}: ${err instanceof Error ? err.message : String(err)}`
    );
    if (!res.headersSent) {
      applyCors();
      writeError(res, 502);
    } else {
      res.end();
    }
  } finally {
    state.pool.release(handle);
  }
}

export const REST_STREAM_PRELUDE_MAX_BYTES = 16 * 1024;

function writeStreamingResponse(
  res: ServerResponse,
  result: import('./rie-client.js').StreamingInvokeResult,
  releasePool: () => void
): void {
  const logger = getLogger().child('start-api');
  const { prelude, body } = result;

  // Strip `Content-Length` / `Transfer-Encoding`: handler-set values break Node's chunked
  // encoding.
  const headersOut: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(prelude.headers)) {
    const lower = key.toLowerCase();
    if (lower === 'content-length' || lower === 'transfer-encoding') continue;
    headersOut[key] = value;
  }
  // For a key in both header maps, API Gateway keeps only the `multiValueHeaders` entries.
  for (const [key, values] of Object.entries(prelude.multiValueHeaders ?? {})) {
    const lower = key.toLowerCase();
    if (lower === 'content-length' || lower === 'transfer-encoding') continue;
    for (const existing of Object.keys(headersOut)) {
      if (existing.toLowerCase() === lower) delete headersOut[existing];
    }
    headersOut[key] = values;
  }
  if (prelude.cookies && prelude.cookies.length > 0) {
    headersOut['set-cookie'] = prelude.cookies;
  }
  res.writeHead(prelude.statusCode, headersOut);

  let released = false;
  const releaseOnce = () => {
    if (released) return;
    released = true;
    releasePool();
  };

  body.on('error', (err) => {
    logger.error(
      `Streaming Lambda response body errored mid-stream: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
    res.destroy(err);
    releaseOnce();
  });
  res.on('close', releaseOnce);
  body.pipe(res);
}

async function dispatchRestV1Integration(
  integration: NonNullable<DiscoveredRoute['restV1Integration']>,
  snapshot: HttpRequestSnapshot,
  matchCtx: MatchedRouteContext,
  state: ServerState,
  opts: StartApiServerOptions
): Promise<RestV1IntegrationOutcome> {
  const headers = lowercaseSingularHeaders(snapshot.headers);
  const querystring = parseQueryStringSingular(snapshot.rawUrl);
  const sourceIp = snapshot.sourceIp ?? '127.0.0.1';
  const userAgent = headers['user-agent'] ?? '';

  const req: RestV1IntegrationRequest = {
    method: snapshot.method.toUpperCase(),
    matchedPath: matchCtx.matchedPath,
    pathParameters: matchCtx.pathParameters,
    querystring,
    headers,
    body: snapshot.body,
    sourceIp,
    userAgent,
    stage: matchCtx.route.stage,
    resourcePath: matchCtx.route.pathPattern,
    requestId: randomUUID(),
  };

  const deps = { pool: state.pool, rieTimeoutMs: opts.rieTimeoutMs };

  switch (integration.kind) {
    case 'mock':
      return dispatchMockIntegration(integration, req);
    case 'http-proxy':
      return await dispatchHttpProxyIntegration(integration, req, deps);
    case 'http':
      return await dispatchHttpIntegration(integration, req, deps);
    case 'aws-lambda':
      return await dispatchAwsLambdaIntegration(integration, req, deps);
  }
}

function writeIntegrationOutcome(res: ServerResponse, outcome: RestV1IntegrationOutcome): void {
  res.statusCode = outcome.statusCode;
  for (const [name, value] of Object.entries(outcome.headers)) {
    res.setHeader(name, value);
  }
  res.end(outcome.body);
}

function maybeHandleCorsPreflight(
  req: IncomingMessage,
  res: ServerResponse,
  requestPath: string,
  state: ServerState
): boolean {
  if (state.corsConfigByApiId.size === 0) return false;

  const headers = collectHeaders(req);
  const requestedMethodHeader = pickFirstHeaderValue(headers, 'access-control-request-method');
  if (!requestedMethodHeader) return false;

  const flatRoutes = state.routes.map((r) => r.route);
  const surrogateMatch = matchRoute(requestedMethodHeader, requestPath, flatRoutes);
  if (!surrogateMatch) return false;
  const route = surrogateMatch.route;
  if (route.apiVersion !== 'v2' || !route.apiLogicalId) return false;

  // Only an explicit OPTIONS route on the SAME API suppresses preflight; `ANY` does not count.
  const surrogateApiId = route.apiLogicalId;
  const explicitOptionsRoute = flatRoutes.find(
    (r) =>
      r.apiLogicalId === surrogateApiId &&
      r.method.toUpperCase() === 'OPTIONS' &&
      pathPatternMatchesPath(r.pathPattern, requestPath)
  );
  if (explicitOptionsRoute) return false;

  const cors = state.corsConfigByApiId.get(surrogateApiId);
  if (!cors) return false;

  const preflight = matchPreflight({ method: 'OPTIONS', headers }, cors);
  if (!preflight) return false;

  res.statusCode = preflight.statusCode;
  for (const [name, value] of Object.entries(preflight.headers)) {
    res.setHeader(name, value);
  }
  res.end();
  return true;
}

function pathPatternMatchesPath(pattern: string, requestPath: string): boolean {
  if (pattern === '$default') return true;
  const requestSegments = requestPath.split('/').filter((s) => s.length > 0);
  const patternSegments = pattern.split('/').filter((s) => s.length > 0);
  if (patternSegments.length > 0) {
    const tail = patternSegments[patternSegments.length - 1]!;
    if (/^\{[^/{}]+\+\}$/.test(tail)) {
      const fixed = patternSegments.length - 1;
      if (requestSegments.length < fixed) return false;
      for (let i = 0; i < fixed; i++) {
        const ps = patternSegments[i]!;
        const rs = requestSegments[i]!;
        if (/^\{[^/{}+]+\}$/.test(ps)) continue;
        if (ps !== rs) return false;
      }
      return true;
    }
  }
  if (patternSegments.length !== requestSegments.length) return false;
  for (let i = 0; i < patternSegments.length; i++) {
    const ps = patternSegments[i]!;
    const rs = requestSegments[i]!;
    if (/^\{[^/{}+]+\}$/.test(ps)) continue;
    if (ps !== rs) return false;
  }
  return true;
}

function pickFirstHeaderValue(headers: Record<string, string[]>, name: string): string | null {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower && v.length > 0) return v[0]!;
  }
  return null;
}

export type AuthDenyKind =
  | 'missing-identity'
  | 'policy-deny'
  | 'invalid-token'
  | 'access-denied'
  | 'token-expired'
  | 'insufficient-scope';

interface AuthorizerOutcome {
  result: CachedAuthorizerResult;
  denyKind?: AuthDenyKind;
}

async function runAuthorizerPass(
  authorizer: AuthorizerInfo,
  snapshot: HttpRequestSnapshot,
  matchCtx: MatchedRouteContext,
  state: ServerState,
  opts: StartApiServerOptions,
  requestContextV2: Record<string, unknown>
): Promise<AuthorizerOutcome> {
  const headers = lowercaseSingularHeaders(snapshot.headers);
  const queryStringParameters = parseQueryStringSingular(snapshot.rawUrl);
  const sourceIp = pickSourceIp(matchCtx.route.apiVersion, requestContextV2, snapshot);

  const reqSnap = {
    method: snapshot.method.toUpperCase(),
    headers,
    queryStringParameters,
    pathParameters: matchCtx.pathParameters,
    sourceIp,
    matchedPath: matchCtx.matchedPath,
    stage: matchCtx.route.stage,
    stageVariables: matchCtx.route.stageVariables ?? null,
  };

  const deployedApiId = matchCtx.route.deployedApiId;
  const arnFor = (path: string): string =>
    buildMethodArn({
      apiId: deployedApiId ?? 'local',
      accountId: '123456789012',
      stage: matchCtx.route.stage,
      method: snapshot.method,
      path,
    });
  const methodArn = arnFor(collapseSlashes(matchCtx.matchedPath));
  // An Allow must cover the ARN the authorizer was handed; a Deny applies if it matches any
  // spelling of the path a router may read, or a slash or percent-encoded variant slips past it.
  const methodArns = [...new Set(pathAuthVariants(matchCtx.matchedPath).map(arnFor))];
  const evaluateAll = (r: CachedAuthorizerResult): CachedAuthorizerResult =>
    r.policy === undefined
      ? r
      : {
          ...r,
          allow: evaluateCachedLambdaPolicy(r, methodArn, {
            apiIdKnown: deployedApiId !== undefined,
            onUnresolvedApiId: () => warnUnresolvedApiIdOnce(authorizer.logicalId),
            denyArns: methodArns,
          }).allow,
        };

  const cache = opts.authorizerCache;

  if (authorizer.kind === 'lambda-token') {
    const token = headers[authorizer.tokenHeader];
    if (!token) {
      return { result: { allow: false }, denyKind: 'missing-identity' };
    }
    if (
      authorizer.identityValidation?.state === 'enforced' &&
      !compileIdentityValidation(authorizer.identityValidation.value).test(token)
    ) {
      return { result: { allow: false }, denyKind: 'missing-identity' };
    }
    if (cache) {
      const cached = cache.get(authorizer.logicalId, hashOne(token));
      if (cached) {
        // Re-evaluate Resource on cache hits, else a narrow-Resource Allow leaks across routes.
        if (cached.policy !== undefined) {
          return shapeOutcome(evaluateAll(cached));
        }
        return shapeOutcome(cached);
      }
    }
    const result = await invokeTokenAuthorizer(authorizer, reqSnap, {
      pool: state.pool,
      rieTimeoutMs: opts.rieTimeoutMs,
      methodArn,
      mockAccountId: '123456789012',
      mockApiId: deployedApiId ?? 'local',
    });
    if (cache && result.identityHash !== undefined) {
      cache.set(
        authorizer.logicalId,
        result.identityHash,
        authorizer.resultTtlSeconds,
        stripHash(result)
      );
    }
    warnPolicyConditionOnce(authorizer.logicalId, result.policy);
    return shapeOutcome(evaluateAll(stripHash(result)));
  }

  if (authorizer.kind === 'lambda-request') {
    const { identityHash, missing } = computeRequestIdentityHash(authorizer, reqSnap);
    if (missing) {
      return { result: { allow: false }, denyKind: 'missing-identity' };
    }
    if (cache && authorizer.resultTtlSeconds > 0 && identityHash !== undefined) {
      const cached = cache.get(authorizer.logicalId, identityHash);
      if (cached) {
        if (cached.policy !== undefined) {
          return shapeOutcome(evaluateAll(cached));
        }
        return shapeOutcome(cached);
      }
    }
    const result = await invokeRequestAuthorizer(authorizer, reqSnap, {
      pool: state.pool,
      rieTimeoutMs: opts.rieTimeoutMs,
      methodArn,
      mockAccountId: '123456789012',
      mockApiId: deployedApiId ?? 'local',
    });
    if (cache && result.identityHash !== undefined && authorizer.resultTtlSeconds > 0) {
      cache.set(
        authorizer.logicalId,
        result.identityHash,
        authorizer.resultTtlSeconds,
        stripHash(result)
      );
    }
    warnPolicyConditionOnce(authorizer.logicalId, result.policy);
    return shapeOutcome(evaluateAll(stripHash(result)));
  }

  if (authorizer.kind === 'iam') {
    if (!opts.sigV4CredentialsLoader) {
      getLogger().debug(
        `AWS_IAM authorizer for ${displayStackName(matchCtx.route.declaredAt)}: no SigV4 credentials loader configured — denying.`
      );
      return { result: { allow: false }, denyKind: 'policy-deny' };
    }
    const oacFronted = authorizer.oacFronted === true;
    const signingRegion = firstUsableRegion(authorizer.region, opts.sigV4Region);
    const sigResult = await verifySigV4(
      {
        method: snapshot.method,
        rawUrl: snapshot.rawUrl,
        headers,
        body: snapshot.body,
      },
      opts.sigV4CredentialsLoader,
      {
        ...(opts.sigV4WarnedForeignIds && { warnedForeignIds: opts.sigV4WarnedForeignIds }),
        strict: opts.sigV4Strict === true,
        ...(oacFronted && { oacFronted: true }),
        expectedService: authorizer.signingService,
        ...(signingRegion !== undefined && { expectedRegion: signingRegion }),
      }
    );
    if (!sigResult.allow) {
      const hasAuth = headers['authorization'] !== undefined;
      return {
        result: { allow: false },
        denyKind: hasAuth ? 'policy-deny' : 'missing-identity',
      };
    }
    return shapeOutcome({
      allow: true,
      ...(sigResult.principalId !== undefined && { principalId: sigResult.principalId }),
    });
  }

  if (!opts.jwksCache) {
    return { result: { allow: false }, denyKind: 'policy-deny' };
  }

  const authHeader =
    authorizer.kind === 'jwt' && authorizer.tokenQuery !== undefined
      ? queryStringParameters[authorizer.tokenQuery] || undefined
      : headers[authorizer.tokenHeader ?? 'authorization'];
  // The verifiers cache under the extracted token, not the raw header; the lookup key must match.
  const cacheToken = extractToken(authHeader);
  const jwksOpts = { ...(opts.jwksWarnedAt && { warnedAt: opts.jwksWarnedAt }) };
  if (authorizer.kind === 'cognito') {
    // The cache is per authorizer + token but claim checks are per route, so run them on cache
    // hits too.
    if (cache && cacheToken !== undefined) {
      const cached = cache.get(authorizer.logicalId, buildIdentityHash([cacheToken]));
      if (cached) return checkCognitoRouteClaims(authorizer, cached);
    }
    const result = await verifyCognitoJwt(authorizer, authHeader, opts.jwksCache, jwksOpts);
    if (cache && result.identityHash !== undefined && result.ttlSeconds > 0) {
      cache.set(
        authorizer.logicalId,
        result.identityHash,
        result.ttlSeconds,
        stripHashAndTtl(result)
      );
    }
    if (!result.allow) {
      const denyKind: AuthDenyKind =
        authHeader === undefined
          ? 'missing-identity'
          : result.signatureInvalid
            ? 'access-denied'
            : result.expired
              ? 'token-expired'
              : 'invalid-token';
      return { result: stripHashAndTtl(result), denyKind };
    }
    return checkCognitoRouteClaims(authorizer, stripHashAndTtl(result));
  }

  if (cache && cacheToken !== undefined) {
    const cached = cache.get(authorizer.logicalId, buildIdentityHash([cacheToken]));
    if (cached) return checkJwtRouteScopes(authorizer, cached);
  }
  const result = await verifyJwtAuthorizer(authorizer, authHeader, opts.jwksCache, jwksOpts);
  if (cache && result.identityHash !== undefined && result.ttlSeconds > 0) {
    cache.set(
      authorizer.logicalId,
      result.identityHash,
      result.ttlSeconds,
      stripHashAndTtl(result)
    );
  }
  if (!result.allow && authHeader === undefined) {
    return { result: stripHashAndTtl(result), denyKind: 'missing-identity' };
  }
  return checkJwtRouteScopes(authorizer, stripHashAndTtl(result));
}

function checkCognitoRouteClaims(
  authorizer: CognitoUserPoolAuthorizer,
  result: CachedAuthorizerResult
): AuthorizerOutcome {
  if (!result.allow) return shapeOutcome(result);
  if (result.passThrough) return { result };
  const claims = result.context ?? {};
  const deny: AuthorizerOutcome = { result: { allow: false }, denyKind: 'invalid-token' };
  const validation = authorizer.identityValidation;
  if (validation?.state === 'enforced') {
    const aud = claims['aud'];
    if (typeof aud !== 'string' || !compileIdentityValidation(validation.value).test(aud)) {
      return deny;
    }
  }
  const scopes = authorizer.scopes;
  if (scopes === undefined) {
    return claims['token_use'] === 'id' ? { result } : deny;
  }
  if (claims['token_use'] !== 'access') return deny;
  if (scopes.state === 'enforced' && !tokenHasAnyScope([claims['scope']], scopes.value))
    return deny;
  return { result };
}

function checkJwtRouteScopes(
  authorizer: JwtAuthorizer,
  result: CachedAuthorizerResult
): AuthorizerOutcome {
  if (!result.allow) return shapeOutcome(result);
  if (result.passThrough || authorizer.scopes?.state !== 'enforced') return { result };
  const claims = result.context ?? {};
  if (tokenHasAnyScope([claims['scope'], claims['scp']], authorizer.scopes.value)) {
    return { result };
  }
  return { result: { allow: false }, denyKind: 'insufficient-scope' };
}

const unresolvedApiIdWarned = new Set<string>();

function warnUnresolvedApiIdOnce(authorizerLogicalId: string): void {
  if (unresolvedApiIdWarned.has(authorizerLogicalId)) return;
  unresolvedApiIdWarned.add(authorizerLogicalId);
  getLogger().warn(
    `Lambda authorizer ${displayIdent(authorizerLogicalId)} returned a Deny whose NotResource names a specific API id. The deployed API id is not known locally, so the Deny is applied to every route it could cover (over-deny); pass a state source (--from-cfn-stack, or a host CLI's --from-state) so the deployed API id can be compared.`
  );
}

function shapeOutcome(result: CachedAuthorizerResult): AuthorizerOutcome {
  if (result.allow) return { result };
  return { result, denyKind: 'policy-deny' };
}

function pickSourceIp(
  apiVersion: 'v1' | 'v2',
  requestContext: Record<string, unknown>,
  snapshot: HttpRequestSnapshot
): string {
  if (apiVersion === 'v1') {
    const identity = requestContext['identity'];
    if (
      identity &&
      typeof identity === 'object' &&
      !Array.isArray(identity) &&
      typeof (identity as Record<string, unknown>)['sourceIp'] === 'string'
    ) {
      return (identity as Record<string, unknown>)['sourceIp'] as string;
    }
  } else {
    const http = requestContext['http'];
    if (
      http &&
      typeof http === 'object' &&
      !Array.isArray(http) &&
      typeof (http as Record<string, unknown>)['sourceIp'] === 'string'
    ) {
      return (http as Record<string, unknown>)['sourceIp'] as string;
    }
  }
  return snapshot.sourceIp ?? '127.0.0.1';
}

function buildOverlay(
  authorizer: AuthorizerInfo,
  result: CachedAuthorizerResult,
  routeApiVersion: 'v1' | 'v2'
): AuthorizerEventOverlay | undefined {
  if (authorizer.kind === 'lambda-token' || authorizer.kind === 'lambda-request') {
    const isV2 = authorizer.kind === 'lambda-request' && authorizer.apiVersion === 'v2';
    return isV2
      ? {
          kind: 'lambda-http-v2',
          ...(result.principalId !== undefined && { principalId: result.principalId }),
          ...(result.context && { context: result.context }),
        }
      : {
          kind: 'lambda-rest-v1',
          ...(result.principalId !== undefined && { principalId: result.principalId }),
          ...(result.context && { context: result.context }),
        };
  }
  if (authorizer.kind === 'cognito') {
    return { kind: 'cognito-rest-v1', claims: result.context ?? {} };
  }
  if (authorizer.kind === 'iam') {
    // No overlay for Function URL IAM: AWS puts it under `authorizer.iam` (not `.lambda`), which
    // is not synthesized.
    if (routeApiVersion === 'v2') return undefined;
    return {
      kind: 'lambda-rest-v1',
      ...(result.principalId !== undefined && { principalId: result.principalId }),
    };
  }
  return { kind: 'jwt-http-v2', claims: result.context ?? {} };
}

export function writeAuthRejection(
  res: ServerResponse,
  apiVersion: 'v1' | 'v2',
  denyKind: AuthDenyKind,
  authorizerKind?: AuthorizerInfo['kind']
): void {
  if (apiVersion === 'v1' && authorizerKind === 'iam') {
    if (denyKind === 'missing-identity') {
      writeError(res, 403, '{"message":"Missing Authentication Token"}');
      return;
    }
    writeError(res, 403, '{"message":"Forbidden"}');
    return;
  }
  if (apiVersion === 'v2' && authorizerKind === 'iam') {
    writeError(res, 403, '{"Message":"Forbidden"}');
    return;
  }
  if (apiVersion === 'v2') {
    if (denyKind === 'insufficient-scope') {
      writeError(res, 403, '{"message":"Forbidden"}');
      return;
    }
    writeError(res, 401, '{"message":"Unauthorized"}');
    return;
  }
  if (denyKind === 'access-denied') {
    writeError(res, 403, '{"Message":"Access Denied"}');
    return;
  }
  if (denyKind === 'token-expired') {
    writeError(res, 401, '{"message":"The incoming token has expired"}');
    return;
  }
  if (denyKind === 'policy-deny') {
    writeError(res, 403, '{"message":"Forbidden"}');
    return;
  }
  writeError(res, 401, '{"message":"Unauthorized"}');
}

function hashOne(value: string): string {
  return value;
}

function stripHash(r: CachedAuthorizerResult & { identityHash?: unknown }): CachedAuthorizerResult {
  const { identityHash, ...rest } = r;
  void identityHash;
  return rest;
}

function stripHashAndTtl(
  r: CachedAuthorizerResult & { identityHash?: unknown; ttlSeconds?: unknown }
): CachedAuthorizerResult {
  const { identityHash, ttlSeconds, ...rest } = r;
  void identityHash;
  void ttlSeconds;
  return rest;
}

function lowercaseSingularHeaders(raw: Record<string, string[]>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, values] of Object.entries(raw)) {
    out[name.toLowerCase()] = values.join(',');
  }
  return out;
}

export function parseQueryStringSingular(rawUrl: string): Record<string, string> {
  const q = rawUrl.indexOf('?');
  if (q < 0) return {};
  const raw = rawUrl.slice(q + 1);
  if (raw.length === 0) return {};
  const out: Record<string, string> = {};
  for (const pair of raw.split('&')) {
    if (pair.length === 0) continue;
    const eq = pair.indexOf('=');
    const rawKey = eq === -1 ? pair : pair.slice(0, eq);
    const rawValue = eq === -1 ? '' : pair.slice(eq + 1);
    let key = rawKey;
    let value = rawValue;
    try {
      key = decodeURIComponent(rawKey);
    } catch {
      /** keep raw */
    }
    try {
      value = decodeURIComponent(rawValue);
    } catch {
      /** keep raw */
    }
    const prev = out[key];
    out[key] = prev === undefined ? value : `${prev},${value}`;
  }
  return out;
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise<Buffer>((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });
    req.on('end', () => resolveBody(Buffer.concat(chunks)));
    req.on('error', rejectBody);
  });
}

function collectHeaders(req: IncomingMessage): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) {
      out[name] = value;
    } else if (typeof value === 'string') {
      out[name] = [value];
    }
  }
  return out;
}

function writeError(
  res: ServerResponse,
  statusCode: number,
  body = '{"message":"Internal server error"}'
): void {
  res.statusCode = statusCode;
  res.setHeader('content-type', 'application/json');
  res.setHeader('content-length', String(Buffer.byteLength(body, 'utf-8')));
  res.end(body);
}

async function handleServiceIntegrationRequest(
  req: IncomingMessage,
  res: ServerResponse,
  match: { route: DiscoveredRoute; pathParameters: Record<string, string> },
  bodyBuf: Buffer,
  opts: StartApiServerOptions,
  authorizer: AuthorizerInfo | undefined,
  authResult: CachedAuthorizerResult | undefined
): Promise<void> {
  const route = match.route;
  const svc = route.serviceIntegration;
  if (!svc) {
    writeError(res, 500);
    return;
  }
  const rawUrl = req.url ?? '/';
  const headersFlat = flattenHeadersForMapping(req);
  const queryString = parseQueryStringSingular(rawUrl);
  const requestPath = rawUrl.split('?')[0] ?? '/';
  const context = buildServiceIntegrationContextVars(req, route);
  const authorizerCtx = buildAuthorizerContextForServiceIntegration(authorizer, authResult);
  const ctx: RequestParameterContext = {
    headers: headersFlat,
    queryString,
    pathParameters: match.pathParameters,
    requestPath,
    body: bodyBuf.toString('utf8'),
    context,
    stageVariables: route.stageVariables ?? {},
    ...(authorizerCtx && { authorizer: authorizerCtx }),
  };
  const outcome = resolveServiceIntegrationParameters(svc.requestParameters, ctx);
  if (outcome.kind === 'error') {
    getLogger().warn(`[${displayStackName(route.declaredAt)}] ${outcome.reason}`);
    const body = JSON.stringify({ message: 'Invalid integration mapping', reason: outcome.reason });
    res.statusCode = 500;
    res.setHeader('content-type', 'application/json');
    res.setHeader('content-length', String(Buffer.byteLength(body, 'utf-8')));
    res.end(body);
    return;
  }
  const result = await dispatchServiceIntegration(
    svc.subtype,
    outcome.resolved,
    opts.defaultRegion ?? ''
  );
  const responseCtx: ResponseParameterContext = {
    context,
    stageVariables: route.stageVariables ?? {},
  };
  const finalResult = applyResponseParameters(result, svc.responseParameters, responseCtx);
  res.statusCode = finalResult.statusCode;
  for (const [name, value] of Object.entries(finalResult.headers)) {
    res.setHeader(name, value);
  }
  res.setHeader('content-length', String(Buffer.byteLength(finalResult.body, 'utf-8')));
  res.end(finalResult.body);
}

function flattenHeadersForMapping(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    const lower = name.toLowerCase();
    if (Array.isArray(value)) {
      out[lower] = value.join(', ');
    } else if (typeof value === 'string') {
      out[lower] = value;
    }
  }
  return out;
}

function buildServiceIntegrationContextVars(
  req: IncomingMessage,
  route: DiscoveredRoute
): Record<string, string> {
  const requestId = `${getEmbedConfig().binaryName}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const sourceIp = req.socket.remoteAddress ?? '127.0.0.1';
  return {
    requestId,
    accountId: '123456789012',
    apiId: route.apiLogicalId ?? 'local',
    stage: route.stage,
    'identity.sourceIp': sourceIp,
    'identity.userAgent':
      Array.isArray(req.headers['user-agent']) || typeof req.headers['user-agent'] === 'string'
        ? String(req.headers['user-agent'])
        : '',
    domainName: 'localhost',
    httpMethod: req.method ?? 'GET',
    path: (req.url ?? '/').split('?')[0] ?? '/',
    protocol: 'HTTP/1.1',
    requestTime: new Date().toISOString(),
    requestTimeEpoch: String(Date.now()),
  };
}

export function buildAuthorizerContextForServiceIntegration(
  authorizer: AuthorizerInfo | undefined,
  result: CachedAuthorizerResult | undefined
): Record<string, unknown> | undefined {
  if (!authorizer || !result) return undefined;
  return buildAuthorizerContextShape(authorizer, result);
}

function writeNotImplemented(res: ServerResponse, reason: string): void {
  const body = JSON.stringify({ message: 'Not Implemented', reason });
  res.statusCode = 501;
  res.setHeader('content-type', 'application/json');
  res.setHeader('content-length', String(Buffer.byteLength(body, 'utf-8')));
  res.end(body);
}

function writeMockCorsPreflight(
  res: ServerResponse,
  preflight: { statusCode: number; headers: Record<string, string> }
): void {
  res.statusCode = preflight.statusCode;
  for (const [name, value] of Object.entries(preflight.headers)) {
    res.setHeader(name, value);
  }
  res.end();
}

export function extractClientCert(req: IncomingMessage): Record<string, unknown> | undefined {
  const socket = req.socket as TLSSocket;
  if (typeof socket.getPeerCertificate !== 'function') return undefined;
  const cert = socket.getPeerCertificate(false);
  return peerCertificateToAws(cert);
}

export function peerCertificateToAws(
  cert: PeerCertificate | DetailedPeerCertificate | Record<string, unknown> | undefined | null
): Record<string, unknown> | undefined {
  if (!cert || typeof cert !== 'object') return undefined;
  if (Object.keys(cert).length === 0) return undefined;

  const c = cert as Record<string, unknown>;
  const subject = c['subject'];
  const issuer = c['issuer'];
  const raw = c['raw'];
  const subjectDN = formatDN(subject);
  const issuerDN = formatDN(issuer);
  const serialNumber = typeof c['serialNumber'] === 'string' ? (c['serialNumber'] as string) : '';
  const validity = {
    notBefore: typeof c['valid_from'] === 'string' ? (c['valid_from'] as string) : '',
    notAfter: typeof c['valid_to'] === 'string' ? (c['valid_to'] as string) : '',
  };
  const clientCertPem = Buffer.isBuffer(raw) ? derBufferToPem(raw) : '';
  return {
    clientCertPem,
    subjectDN,
    issuerDN,
    serialNumber,
    validity,
  };
}

function formatDN(dn: unknown): string {
  if (!dn || typeof dn !== 'object') return '';
  const obj = dn as Record<string, unknown>;
  const order = ['CN', 'OU', 'O', 'L', 'ST', 'C'];
  const parts: string[] = [];
  for (const key of order) {
    const v = obj[key];
    if (typeof v === 'string' && v.length > 0) {
      parts.push(`${key}=${v}`);
    }
  }
  return parts.join(',');
}

function derBufferToPem(der: Buffer): string {
  const b64 = der.toString('base64');
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 64) {
    lines.push(b64.slice(i, i + 64));
  }
  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`;
}

export function readMtlsMaterialsFromDisk(opts: {
  truststorePath: string;
  certPath: string;
  keyPath: string;
}): MtlsServerConfig {
  return {
    caPem: readPemOrThrow(opts.truststorePath, '--mtls-truststore'),
    certPem: readPemOrThrow(opts.certPath, '--mtls-cert'),
    keyPem: readPemOrThrow(opts.keyPath, '--mtls-key'),
  };
}

function readPemOrThrow(path: string, flagName: string): Buffer {
  try {
    return readFileSync(path);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`${flagName}: cannot read PEM file at '${path}': ${msg}`);
  }
}

export type { DiscoveredRoute };

import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect as netConnect, type Socket as NetSocket } from 'node:net';
import type { Duplex } from 'node:stream';
import { getLogger } from '../utils/logger.js';
import {
  formatAuthority,
  formatHostForAuthority,
  hostFromAuthority,
} from '../utils/url-authority.js';
import type { FrontDoorEndpointPool } from './front-door-pool.js';
import { displayIdent } from '../utils/ident-display.js';
import {
  buildAlbLambdaEvent,
  snapshotFromIncoming,
  translateAlbLambdaResponse,
  type TranslatedAlbResponse,
} from './alb-lambda-event.js';

export interface FrontDoorLambdaTarget {
  targetGroupArn: string;
  multiValueHeaders: boolean;
  invoke: (event: Record<string, unknown>) => Promise<unknown>;
  label: string;
}

export type FrontDoorDispatchTarget =
  | { kind: 'pool'; pool: FrontDoorEndpointPool }
  | { kind: 'lambda'; lambda: FrontDoorLambdaTarget };

export interface WeightedPool {
  pool: FrontDoorEndpointPool;
  weight: number;
}

export interface WeightedLambda {
  lambda: FrontDoorLambdaTarget;
  weight: number;
}

export type WeightedForwardTarget = WeightedPool | WeightedLambda;

export interface AuthCheck {
  realm: string;
  check: (headers: NodeJS.Dict<string | string[]>) => Promise<{ allow: boolean; reason?: string }>;
}

export interface ForwardRouteAction {
  kind: 'forward';
  pools: WeightedForwardTarget[];
  auth?: AuthCheck;
}

export interface RedirectRouteAction {
  kind: 'redirect';
  statusCode: 301 | 302;
  protocol?: string;
  host?: string;
  port?: string;
  path?: string;
  query?: string;
  auth?: AuthCheck;
}

export interface FixedResponseRouteAction {
  kind: 'fixed-response';
  statusCode: number;
  contentType?: string;
  messageBody?: string;
  auth?: AuthCheck;
}

export type RouteAction = ForwardRouteAction | RedirectRouteAction | FixedResponseRouteAction;

export interface FrontDoorRouteRequest {
  path: string;
  host?: string;
  headers?: NodeJS.Dict<string | string[]>;
  method?: string;
  sourceIp?: string;
}

export interface FrontDoorRuleConditionSummary {
  field:
    | 'path-pattern'
    | 'host-header'
    | 'http-header'
    | 'http-request-method'
    | 'query-string'
    | 'source-ip';
  values: string[];
}

export interface FrontDoorRuleSummary {
  priority: number;
  conditions: FrontDoorRuleConditionSummary[];
  action: string;
}

export interface StartFrontDoorServerOptions {
  route?: (req: FrontDoorRouteRequest) => RouteAction | undefined;
  selectPool?: (requestPath: string) => FrontDoorEndpointPool | undefined;
  selectTarget?: (requestPath: string) => FrontDoorDispatchTarget | undefined;
  port: number;
  host?: string;
  listenerPort: number;
  label: string;
  tls?: { certPem: Buffer; keyPem: Buffer };
  forwardedProto?: 'http' | 'https';
  upstreamTimeoutMs?: number;
  rulesSummary?: FrontDoorRuleSummary[];
  /**
   * `#{host}` in redirects keeps the request's own Host, not `assumeHost`, so the browser stays on
   * the local front-door.
   */
  assumeHost?: string;
}

export const DEFAULT_UPSTREAM_TIMEOUT_MS = 30_000;

export interface StartedFrontDoorServer {
  port: number;
  host: string;
  scheme: 'http' | 'https';
  server: Server;
  close: () => Promise<void>;
}

export async function startFrontDoorServer(
  opts: StartFrontDoorServerOptions
): Promise<StartedFrontDoorServer> {
  const logger = getLogger().child('front-door');
  const host = opts.host ?? '127.0.0.1';
  // The WebSocket bridge writes raw header lines, so `assumeHost` must not carry CR/LF, control or
  // blank characters.
  if (opts.assumeHost !== undefined && !/^[\x21-\x7e]+$/.test(opts.assumeHost)) {
    throw new Error(
      `assumeHost must be a non-empty host name without blanks or control characters (got ${JSON.stringify(opts.assumeHost)}).`
    );
  }

  const forwardedProto: 'http' | 'https' = opts.forwardedProto ?? (opts.tls ? 'https' : 'http');
  const effectiveOpts: StartFrontDoorServerOptions = { ...opts, forwardedProto };
  const requestHandler = (req: IncomingMessage, res: ServerResponse): void => {
    handleProxyRequest(req, res, effectiveOpts).catch((err) => {
      logger.debug(`front-door request error: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) writeError(res, 502, 'Bad Gateway');
    });
  };
  const server: Server = opts.tls
    ? (createHttpsServer(
        { cert: opts.tls.certPem, key: opts.tls.keyPem },
        requestHandler
      ) as unknown as Server)
    : createServer(requestHandler);
  const scheme: 'http' | 'https' = opts.tls ? 'https' : 'http';
  server.on('connection', (socket) => socket.setNoDelay(true));
  server.on('upgrade', (req, clientSocket, head) => {
    handleUpgrade(req, clientSocket, head, effectiveOpts).catch((err) => {
      logger.debug(`front-door upgrade error: ${err instanceof Error ? err.message : String(err)}`);
      if (!clientSocket.destroyed) clientSocket.destroy();
    });
  });

  const boundPort = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, host, () => {
      const addr = server.address();
      if (addr === null || typeof addr === 'string') {
        reject(new Error('Could not determine front-door listening address'));
        return;
      }
      resolve(addr.port);
    });
  });

  let closed = false;
  return {
    port: boundPort,
    host,
    scheme,
    server,
    close: async (): Promise<void> => {
      if (closed) return;
      closed = true;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

function resolveDispatchTarget(
  opts: StartFrontDoorServerOptions,
  requestPath: string
): FrontDoorDispatchTarget | undefined {
  if (opts.selectTarget) return opts.selectTarget(requestPath);
  if (opts.selectPool) {
    const pool = opts.selectPool(requestPath);
    return pool ? { kind: 'pool', pool } : undefined;
  }
  return undefined;
}

function handleProxyRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: StartFrontDoorServerOptions
): Promise<void> {
  const url = req.url ?? '/';

  if (opts.route) {
    const action = opts.route({
      path: url,
      ...routeHost(req, opts),
      headers: req.headers,
      ...(req.method !== undefined && { method: req.method }),
      ...(req.socket.remoteAddress !== undefined && { sourceIp: req.socket.remoteAddress }),
    });
    if (!action) return reply404(req, res, opts);

    // The auth gate must run before redirect / fixed-response too, so a deny also blocks
    // synthesized responses.
    if (action.auth) {
      const auth = action.auth;
      return auth
        .check(req.headers)
        .then((result) => {
          if (!result.allow) {
            req.resume();
            writeUnauthorized(res, auth.realm, result.reason);
            return;
          }
          return serveAction(req, res, action, opts);
        })
        .catch((err) => {
          getLogger()
            .child('front-door')
            .debug(`auth gate error: ${err instanceof Error ? err.message : String(err)}`);
          req.resume();
          writeUnauthorized(res, auth.realm, 'auth check failed');
        });
    }
    return serveAction(req, res, action, opts);
  }

  const target = resolveDispatchTarget(opts, url);
  if (!target) return reply404(req, res, opts);
  if (target.kind === 'lambda') {
    return handleLambdaRequest(req, res, target.lambda, opts);
  }
  return handlePoolRequest(req, res, target.pool, opts);
}

function serveAction(
  req: IncomingMessage,
  res: ServerResponse,
  action: RouteAction,
  opts: StartFrontDoorServerOptions
): Promise<void> {
  if (action.kind === 'redirect' || action.kind === 'fixed-response') {
    // Drain the body (ALB answers these for POST too), else it stalls keep-alive socket reuse.
    req.resume();
    if (action.kind === 'redirect') {
      writeRedirect(res, action, req, opts.listenerPort, resolveForwardedProto(opts));
    } else {
      writeFixedResponse(res, action);
    }
    return Promise.resolve();
  }

  const picked = pickWeightedTarget(action.pools);
  if (!picked) {
    writeError(
      res,
      502,
      `No forward target selected behind ${opts.label} (every weighted target has weight 0).`
    );
    return Promise.resolve();
  }
  if ('lambda' in picked) return handleLambdaRequest(req, res, picked.lambda, opts);
  return handlePoolRequest(req, res, picked.pool, opts);
}

function writeUnauthorized(res: ServerResponse, realm: string, reason?: string): void {
  const body = reason && reason !== '' ? reason : 'Unauthorized';
  res.writeHead(401, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': String(Buffer.byteLength(`${body}\n`)),
    'www-authenticate': `Bearer realm="${escapeRealmQuotes(realm)}"`,
  });
  res.end(`${body}\n`);
}

function escapeRealmQuotes(realm: string): string {
  return realm.replace(/"/g, '\\"');
}

function reply404(
  req: IncomingMessage,
  res: ServerResponse,
  opts: StartFrontDoorServerOptions
): Promise<void> {
  writeError(res, 404, buildNoRuleMatched404Body(req, opts));
  return Promise.resolve();
}

function buildNoRuleMatched404Body(
  req: IncomingMessage,
  opts: StartFrontDoorServerOptions
): string {
  const requestPath = req.url ?? '/';
  const summary = opts.rulesSummary;
  if (!summary) {
    return (
      `No listener rule matched '${requestPath}' on ${opts.label}, and the listener has no ` +
      'default action forwarding to a local target.'
    );
  }

  const rawHost = req.headers.host;
  const requestHost = Array.isArray(rawHost) ? rawHost[0] : rawHost;
  const hostValue =
    opts.assumeHost !== undefined
      ? `${opts.assumeHost} (--assume-host; the request sent ${requestHost ?? 'no Host header'})`
      : requestHost;
  const lines: string[] = [];
  lines.push(
    `No listener rule matched the request on ${opts.label}, and the listener has no ` +
      'default action forwarding to a local target.'
  );
  lines.push('');
  lines.push('  Evaluated:');
  lines.push(`    Method:  ${req.method ?? '(unknown)'}`);
  lines.push(`    Host:    ${hostValue ?? '(no Host header)'}`);
  lines.push(`    Path:    ${requestPath}`);
  lines.push('');

  if (summary.length === 0) {
    lines.push('  Listener has 0 rule(s).');
  } else {
    lines.push(`  Listener has ${summary.length} rule(s):`);
    const ordered = [...summary].sort((a, b) => a.priority - b.priority);
    for (const rule of ordered) {
      const conditions =
        rule.conditions.length === 0
          ? '(no condition)'
          : rule.conditions.map(formatRuleConditionSummary).join(' AND ');
      lines.push(`    [priority=${rule.priority}] ${conditions}  -> ${rule.action}`);
    }
  }
  return lines.join('\n');
}

function formatRuleConditionSummary(c: FrontDoorRuleConditionSummary): string {
  return `${c.field} in [${c.values.join(', ')}]`;
}

function handlePoolRequest(
  req: IncomingMessage,
  res: ServerResponse,
  pool: FrontDoorEndpointPool,
  opts: StartFrontDoorServerOptions
): Promise<void> {
  return new Promise<void>((resolve) => {
    const endpoint = pool.next();
    if (!endpoint) {
      writeError(
        res,
        503,
        `No running replicas behind ${opts.label} for the matched target. The front-door has no ` +
          'healthy target to forward to.'
      );
      resolve();
      return;
    }

    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      resolve();
    };

    const headers = { ...req.headers };
    stripHopByHopHeaders(headers);
    appendForwardedHeaders(headers, req, opts);

    const proxyReq = httpRequest(
      {
        host: endpoint.host,
        port: endpoint.port,
        method: req.method,
        path: req.url,
        headers,
      },
      (proxyRes) => {
        const resHeaders = { ...proxyRes.headers };
        stripHopByHopHeaders(resHeaders);
        res.writeHead(proxyRes.statusCode ?? 502, resHeaders);
        proxyRes.pipe(res);
        proxyRes.on('end', done);
        proxyRes.on('error', () => {
          // Destroy rather than end, so a mid-body upstream reset does not look like a complete
          // 200.
          if (!res.writableEnded) res.destroy();
          done();
        });
      }
    );

    proxyReq.setTimeout(opts.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS, () => {
      if (!res.headersSent) {
        writeError(
          res,
          504,
          `Replica ${endpoint.host}:${endpoint.port} behind ${opts.label} did not respond in time.`
        );
      } else if (!res.writableEnded) {
        res.destroy();
      }
      proxyReq.destroy();
      done();
    });

    proxyReq.on('error', () => {
      if (!res.headersSent) {
        writeError(
          res,
          502,
          `Failed to reach replica ${endpoint.host}:${endpoint.port} behind ${opts.label}.`
        );
      } else if (!res.writableEnded) {
        res.destroy();
      }
      done();
    });

    res.on('close', () => {
      if (!res.writableEnded) proxyReq.destroy();
    });

    req.pipe(proxyReq);
  });
}

function routeHost(req: IncomingMessage, opts: StartFrontDoorServerOptions): { host?: string } {
  if (opts.assumeHost !== undefined) return { host: opts.assumeHost };
  const raw = req.headers.host;
  const host = Array.isArray(raw) ? raw[0] : raw;
  return host ? { host } : {};
}

export function pickWeightedTarget(
  targets: readonly WeightedForwardTarget[]
): WeightedForwardTarget | undefined {
  if (targets.length === 0) return undefined;
  if (targets.length === 1) return targets[0]!.weight > 0 ? targets[0]! : undefined;
  const total = targets.reduce((sum, t) => sum + Math.max(0, t.weight), 0);
  if (total <= 0) return undefined;
  let roll = Math.random() * total;
  for (const t of targets) {
    const w = Math.max(0, t.weight);
    if (w === 0) continue;
    roll -= w;
    if (roll < 0) return t;
  }
  for (let i = targets.length - 1; i >= 0; i--) {
    if (Math.max(0, targets[i]!.weight) > 0) return targets[i]!;
  }
  return undefined;
}

export function pickWeightedPool(
  pools: readonly WeightedPool[]
): FrontDoorEndpointPool | undefined {
  const picked = pickWeightedTarget(pools);
  return picked && 'pool' in picked ? picked.pool : undefined;
}

function writeRedirect(
  res: ServerResponse,
  action: RedirectRouteAction,
  req: IncomingMessage,
  listenerPort: number,
  scheme: 'http' | 'https'
): void {
  const location = buildRedirectLocation(action, req, listenerPort, scheme);
  res.writeHead(action.statusCode, {
    location,
    'content-type': 'text/plain; charset=utf-8',
    'content-length': '0',
  });
  res.end();
}

export function buildRedirectLocation(
  action: RedirectRouteAction,
  req: { url?: string | undefined; headers: NodeJS.Dict<string | string[]> },
  listenerPort: number,
  scheme: 'http' | 'https' = 'http'
): string {
  const url = req.url ?? '/';
  const qIndex = url.indexOf('?');
  const reqPath = qIndex === -1 ? url : url.slice(0, qIndex);
  const reqQuery = qIndex === -1 ? '' : url.slice(qIndex + 1);
  const rawHost = req.headers['host'];
  const hostHeaderValue = Array.isArray(rawHost) ? rawHost[0] : rawHost;
  const reqHostName = hostFromAuthority(hostHeaderValue ?? '');

  const placeholders: Record<string, string> = {
    protocol: scheme,
    host: reqHostName,
    port: String(listenerPort),
    path: reqPath.replace(/^\//, ''),
    query: reqQuery,
  };
  const fill = (template: string): string =>
    template.replace(
      /#\{(protocol|host|port|path|query)\}/g,
      (_m, key: string) => placeholders[key] ?? ''
    );

  const protocol = (
    action.protocol ? fill(action.protocol) : placeholders['protocol']!
  ).toLowerCase();
  const host = action.host ? fill(action.host) : placeholders['host']!;
  const port = action.port ? fill(action.port) : placeholders['port']!;
  const pathTemplate = action.path ?? '/#{path}';
  const path = fill(pathTemplate);
  const queryTemplate = action.query ?? '#{query}';
  const query = fill(queryTemplate);

  const isDefaultPort =
    (protocol === 'http' && port === '80') || (protocol === 'https' && port === '443');
  const authority =
    isDefaultPort || port === '' ? formatHostForAuthority(host) : formatAuthority(host, port);
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const queryPart = query ? `?${query}` : '';
  return `${protocol}://${authority}${normalizedPath}${queryPart}`;
}

function writeFixedResponse(res: ServerResponse, action: FixedResponseRouteAction): void {
  const body = action.messageBody ?? '';
  res.writeHead(action.statusCode, {
    'content-type': action.contentType ?? 'text/plain; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
  });
  res.end(body);
}

const ALB_LAMBDA_MAX_BODY_BYTES = 1024 * 1024;

function handleLambdaRequest(
  req: IncomingMessage,
  res: ServerResponse,
  lambda: FrontDoorLambdaTarget,
  opts: StartFrontDoorServerOptions
): Promise<void> {
  const logger = getLogger().child('front-door');
  return new Promise<void>((resolve) => {
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      resolve();
    };

    const chunks: Buffer[] = [];
    let total = 0;
    let aborted = false;
    req.on('data', (chunk: Buffer) => {
      if (aborted) return;
      total += chunk.length;
      if (total > ALB_LAMBDA_MAX_BODY_BYTES) {
        aborted = true;
        writeError(
          res,
          413,
          `Request body exceeds the ${ALB_LAMBDA_MAX_BODY_BYTES}-byte Lambda-target limit on ${opts.label}.`
        );
        req.destroy();
        done();
        return;
      }
      chunks.push(chunk);
    });

    req.on('error', () => {
      if (!res.headersSent) writeError(res, 400, `Failed to read request body on ${opts.label}.`);
      done();
    });

    req.on('end', () => {
      if (aborted) return;
      const serveLambda = async (): Promise<void> => {
        try {
          const body = Buffer.concat(chunks);
          const forwardHeaders: NodeJS.Dict<string | string[]> = { ...req.headers };
          stripHopByHopHeaders(forwardHeaders);
          appendForwardedHeaders(forwardHeaders, req, opts);
          const snapshot = snapshotFromIncoming(req, body);
          for (const [name, value] of Object.entries(forwardHeaders)) {
            if (value === undefined) continue;
            snapshot.headers[name] = Array.isArray(value) ? value : [value];
          }
          const event = buildAlbLambdaEvent(snapshot, {
            targetGroupArn: lambda.targetGroupArn,
            multiValueHeaders: lambda.multiValueHeaders,
          });

          const payload = await lambda.invoke(event);
          const translated: TranslatedAlbResponse = translateAlbLambdaResponse(payload);

          if (res.headersSent || res.writableEnded) {
            done();
            return;
          }
          const outHeaders: Record<string, string | string[]> = {};
          for (const [name, values] of Object.entries(translated.headers)) {
            outHeaders[name] = values.length === 1 ? values[0]! : values;
          }
          if (translated.statusDescription) {
            res.writeHead(translated.statusCode, translated.statusDescription, outHeaders);
          } else {
            res.writeHead(translated.statusCode, outHeaders);
          }
          res.end(translated.body);
          done();
        } catch (err) {
          logger.debug(
            `Lambda target ${displayIdent(lambda.label)} request failed: ${err instanceof Error ? err.message : String(err)}`
          );
          if (!res.headersSent) {
            writeError(
              res,
              502,
              `Lambda target ${displayIdent(lambda.label)} behind ${opts.label} failed.`
            );
          } else if (!res.writableEnded) {
            res.destroy();
          }
          done();
        }
      };
      void serveLambda();
    });
  });
}

const HOP_BY_HOP_HEADERS = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
];

export function stripHopByHopHeaders(headers: NodeJS.Dict<string | string[]>): void {
  const connection = headers['connection'];
  const connectionValue = Array.isArray(connection) ? connection.join(',') : connection;
  if (connectionValue) {
    for (const token of connectionValue.split(',')) {
      const name = token.trim().toLowerCase();
      if (name) delete headers[name];
    }
  }
  for (const name of HOP_BY_HOP_HEADERS) delete headers[name];
}

function resolveForwardedProto(opts: StartFrontDoorServerOptions): 'http' | 'https' {
  return opts.forwardedProto ?? (opts.tls ? 'https' : 'http');
}

function appendForwardedHeaders(
  headers: NodeJS.Dict<string | string[]>,
  req: IncomingMessage,
  opts: StartFrontDoorServerOptions
): void {
  const clientIp = req.socket.remoteAddress ?? '';
  const existing = headers['x-forwarded-for'];
  const chain = Array.isArray(existing) ? existing.join(', ') : existing;
  headers['x-forwarded-for'] = chain ? `${chain}, ${clientIp}` : clientIp;
  headers['x-forwarded-proto'] = resolveForwardedProto(opts);
  headers['x-forwarded-port'] = String(opts.listenerPort);
  if (opts.assumeHost !== undefined) headers['host'] = opts.assumeHost;
}

function writeError(res: ServerResponse, statusCode: number, message: string): void {
  res.writeHead(statusCode, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(`${message}\n`);
}

function handleUpgrade(
  req: IncomingMessage,
  clientSocket: Duplex,
  head: Buffer,
  opts: StartFrontDoorServerOptions
): Promise<void> {
  const maybeNetSocket = clientSocket as Duplex & { setNoDelay?: (b: boolean) => unknown };
  maybeNetSocket.setNoDelay?.(true);
  if (!opts.route) {
    writeRawHttpError(clientSocket, 404, 'Not Found');
    return Promise.resolve();
  }
  const action = opts.route({
    path: req.url ?? '/',
    ...routeHost(req, opts),
    headers: req.headers,
    ...(req.method !== undefined && { method: req.method }),
    ...(req.socket.remoteAddress !== undefined && { sourceIp: req.socket.remoteAddress }),
  });
  if (!action) {
    writeRawHttpError(clientSocket, 404, 'No listener rule matched the upgrade request.');
    return Promise.resolve();
  }

  const proceed = (): Promise<void> => {
    if (action.kind === 'redirect') {
      writeRawHttpRedirect(
        clientSocket,
        action,
        req,
        opts.listenerPort,
        resolveForwardedProto(opts)
      );
      return Promise.resolve();
    }
    if (action.kind === 'fixed-response') {
      writeRawHttpFixedResponse(clientSocket, action);
      return Promise.resolve();
    }

    const picked = pickWeightedTarget(action.pools);
    if (!picked) {
      writeRawHttpError(
        clientSocket,
        502,
        `No forward target selected behind ${opts.label} (every weighted target has weight 0).`
      );
      return Promise.resolve();
    }
    if ('lambda' in picked) {
      writeRawHttpError(
        clientSocket,
        502,
        `WebSocket upgrade is not supported for Lambda target groups (${displayIdent(picked.lambda.label)}).`
      );
      return Promise.resolve();
    }
    return bridgeWebSocket(req, clientSocket, head, picked.pool, opts);
  };

  if (action.auth) {
    const auth = action.auth;
    return auth
      .check(req.headers)
      .then((result) => {
        if (!result.allow) {
          writeRawHttpUnauthorized(clientSocket, auth.realm, result.reason);
          return;
        }
        return proceed();
      })
      .catch((err) => {
        getLogger()
          .child('front-door')
          .debug(`upgrade auth gate error: ${err instanceof Error ? err.message : String(err)}`);
        writeRawHttpUnauthorized(clientSocket, auth.realm, 'auth check failed');
      });
  }
  return proceed();
}

function bridgeWebSocket(
  req: IncomingMessage,
  clientSocket: Duplex,
  head: Buffer,
  pool: FrontDoorEndpointPool,
  opts: StartFrontDoorServerOptions
): Promise<void> {
  const logger = getLogger().child('front-door');
  return new Promise<void>((resolve) => {
    const endpoint = pool.next();
    if (!endpoint) {
      writeRawHttpError(
        clientSocket,
        503,
        `No running replicas behind ${opts.label} for the matched target.`
      );
      resolve();
      return;
    }

    const upstream: NetSocket = netConnect({ host: endpoint.host, port: endpoint.port });
    upstream.setNoDelay(true);

    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      resolve();
    };
    let upstreamConnected = false;

    upstream.on('connect', () => {
      upstreamConnected = true;
      const headers: NodeJS.Dict<string | string[]> = { ...req.headers };
      // Do not strip hop-by-hop headers here: the upgrade handshake needs `Upgrade` /
      // `Connection`.
      appendForwardedHeaders(headers, req, opts);

      const requestLine = `${req.method ?? 'GET'} ${req.url ?? '/'} HTTP/${req.httpVersion}`;
      const lines: string[] = [requestLine];
      for (const [name, value] of Object.entries(headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
          for (const v of value) lines.push(`${name}: ${v}`);
        } else {
          lines.push(`${name}: ${value}`);
        }
      }
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head.length > 0) upstream.write(head);

      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
    });

    upstream.on('error', (err) => {
      logger.debug(
        `WS upstream error (${endpoint.host}:${endpoint.port}): ${err instanceof Error ? err.message : String(err)}`
      );
      if (!clientSocket.destroyed) {
        // No synthetic 502 after connect: HTTP text would corrupt the live WebSocket frames.
        if (!upstreamConnected) {
          try {
            writeRawHttpError(
              clientSocket,
              502,
              `Failed to reach replica ${endpoint.host}:${endpoint.port} behind ${opts.label}.`
            );
          } catch {
            /** socket already partially written / closed */
          }
        }
        clientSocket.destroy();
      }
      done();
    });

    upstream.on('close', () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
      done();
    });
    clientSocket.on('error', () => {
      if (!upstream.destroyed) upstream.destroy();
      done();
    });
    clientSocket.on('close', () => {
      if (!upstream.destroyed) upstream.destroy();
      done();
    });
  });
}

export function writeRawHttpError(socket: Duplex, statusCode: number, message: string): void {
  if (socket.destroyed) return;
  const body = `${message}\n`;
  const statusText = STATUS_TEXT[statusCode] ?? 'Error';
  const lines = [
    `HTTP/1.1 ${statusCode} ${statusText}`,
    'content-type: text/plain; charset=utf-8',
    `content-length: ${Buffer.byteLength(body)}`,
    'connection: close',
    '',
    '',
  ];
  try {
    socket.write(lines.join('\r\n') + body);
  } catch {
    /** socket may have errored mid-write; the end() below still tries */
  }
  socket.end();
}

function writeRawHttpUnauthorized(socket: Duplex, realm: string, reason?: string): void {
  if (socket.destroyed) return;
  const body = `${reason && reason !== '' ? reason : 'Unauthorized'}\n`;
  const lines = [
    'HTTP/1.1 401 Unauthorized',
    'content-type: text/plain; charset=utf-8',
    `content-length: ${Buffer.byteLength(body)}`,
    `www-authenticate: Bearer realm="${sanitizeRawHeaderValue(escapeRealmQuotes(realm))}"`,
    'connection: close',
    '',
    '',
  ];
  try {
    socket.write(lines.join('\r\n') + body);
  } catch {
    /** see writeRawHttpError */
  }
  socket.end();
}

function writeRawHttpRedirect(
  socket: Duplex,
  action: RedirectRouteAction,
  req: IncomingMessage,
  listenerPort: number,
  scheme: 'http' | 'https'
): void {
  if (socket.destroyed) return;
  const location = sanitizeRawHeaderValue(buildRedirectLocation(action, req, listenerPort, scheme));
  const statusText = action.statusCode === 301 ? 'Moved Permanently' : 'Found';
  const lines = [
    `HTTP/1.1 ${action.statusCode} ${statusText}`,
    `location: ${location}`,
    'content-type: text/plain; charset=utf-8',
    'content-length: 0',
    'connection: close',
    '',
    '',
  ];
  try {
    socket.write(lines.join('\r\n'));
  } catch {
    /** see writeRawHttpError */
  }
  socket.end();
}

function writeRawHttpFixedResponse(socket: Duplex, action: FixedResponseRouteAction): void {
  if (socket.destroyed) return;
  const body = action.messageBody ?? '';
  const statusText = STATUS_TEXT[action.statusCode] ?? '';
  const contentType = sanitizeRawHeaderValue(action.contentType ?? 'text/plain; charset=utf-8');
  const lines = [
    // The space after the status code is required even with an empty reason phrase.
    `HTTP/1.1 ${action.statusCode} ${statusText}`,
    `content-type: ${contentType}`,
    `content-length: ${Buffer.byteLength(body)}`,
    'connection: close',
    '',
    '',
  ];
  try {
    socket.write(lines.join('\r\n') + body);
  } catch {
    /** see writeRawHttpError */
  }
  socket.end();
}

/**
 * Raw socket writes skip Node's header validation; unsanitized CR/LF/NUL in a value injects
 * headers.
 */
function sanitizeRawHeaderValue(value: string): string {
  // Keep NUL spelled `\u0000`: a literal control byte in the source makes grep silently skip the
  // file.
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\r\n\u0000]/g, ' ');
}

const STATUS_TEXT: Record<number, string> = {
  301: 'Moved Permanently',
  302: 'Found',
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
};

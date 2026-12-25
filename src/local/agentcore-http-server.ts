import { randomUUID } from 'node:crypto';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { attachAgentCoreWsBridge } from './agentcore-ws-bridge.js';
import { AGENTCORE_SESSION_ID_HEADER } from './agentcore-client.js';
import type { AgentCoreServeAuthCheck } from './agentcore-serve-auth.js';
import { getLogger } from '../utils/logger.js';
import { formatAuthority } from '../utils/url-authority.js';
import { startSigV4Gate } from './sigv4-gate.js';
import type { CredentialsLoader } from './sigv4-verify.js';

/** The SigV4 service AgentCore Runtime is signed for (`bedrock-agentcore.<region>.amazonaws.com`). */
export const AGENTCORE_SIGNING_SERVICE = 'bedrock-agentcore';

const PING_PATH = '/ping';
const INVOCATIONS_PATH = '/invocations';

export interface AgentCoreServeRoute {
  method: string;
  path: string;
}

export type AgentCoreServeSignRequest = (opts: {
  method: string;
  path: string;
  body: Buffer;
  sessionId: string;
}) => Promise<Record<string, string>>;

const DEFAULT_ROUTES: AgentCoreServeRoute[] = [
  { method: 'POST', path: INVOCATIONS_PATH },
  { method: 'GET', path: PING_PATH },
];

export interface AgentCoreHttpServerConfig {
  containerHost: string;
  containerPort: number;
  host?: string;
  port?: number;
  sessionId?: string;
  authorization?: string;
  routes?: AgentCoreServeRoute[];
  attachWs?: boolean;
  authCheck?: AgentCoreServeAuthCheck;
  /** Mutually exclusive with a customJwtAuthorizer (the JWT path wins) and with `authorization`. */
  signRequest?: AgentCoreServeSignRequest;
  /**
   * The runtime authenticates inbound requests with IAM: a SigV4 gate (service
   * `bedrock-agentcore`) listens on `host:port` and this server moves to a loopback port behind it.
   */
  inboundSigV4?: { region?: string; loadCredentials?: CredentialsLoader };
}

export interface RunningAgentCoreHttpServer {
  httpUrl: string;
  wsUrl?: string;
  port: number;
  setContainerPort(port: number): void;
  close(): Promise<void>;
}

function wireUpstreamResponse(
  upstream: ReturnType<typeof httpRequest>,
  clientRes: ServerResponse
): void {
  upstream.on('response', (upRes) => {
    clientRes.writeHead(upRes.statusCode ?? 502, upRes.headers);
    // `pipe` does not forward a mid-stream upstream error; unhandled, it crashes the serve.
    upRes.on('error', () => clientRes.destroy());
    upRes.pipe(clientRes);
  });
  upstream.on('error', (err) => {
    getLogger().debug(`agentcore http serve upstream error: ${err.message}`);
    if (!clientRes.headersSent) {
      clientRes.writeHead(502, { 'content-type': 'application/json' });
    }
    clientRes.end(JSON.stringify({ error: `upstream error: ${err.message}` }));
  });
}

function proxyToContainer(
  clientReq: IncomingMessage,
  clientRes: ServerResponse,
  config: AgentCoreHttpServerConfig,
  upstreamPath: string,
  perRequest?: { authorization?: string }
): void {
  const sessionId = config.sessionId ?? randomUUID();
  const headers: OutgoingHttpHeaders = { ...clientReq.headers };
  delete headers['host'];
  headers[AGENTCORE_SESSION_ID_HEADER] = sessionId;
  const authorization = perRequest?.authorization ?? config.authorization;
  if (authorization) headers['authorization'] = authorization;

  if (config.signRequest && clientReq.method === 'POST') {
    const signRequest = config.signRequest;
    const chunks: Buffer[] = [];
    clientReq.on('data', (c: Buffer) => chunks.push(c));
    clientReq.on('error', (err) => {
      getLogger().debug(`agentcore http serve client error: ${err.message}`);
      if (!clientRes.headersSent) {
        clientRes.writeHead(400, { 'content-type': 'application/json' });
        clientRes.end(JSON.stringify({ error: `client error: ${err.message}` }));
      }
    });
    clientReq.on('end', () => {
      const body = Buffer.concat(chunks);
      void signRequest({ method: 'POST', path: upstreamPath, body, sessionId })
        .then((signed) => {
          const signedHeaders: OutgoingHttpHeaders = { ...headers, ...signed };
          // `transfer-encoding: chunked` is illegal alongside `content-length`; the upstream would
          // 400.
          delete signedHeaders['transfer-encoding'];
          signedHeaders['content-length'] = String(body.length);
          const upstream = httpRequest({
            host: config.containerHost,
            port: config.containerPort,
            path: upstreamPath,
            method: 'POST',
            headers: signedHeaders,
          });
          wireUpstreamResponse(upstream, clientRes);
          upstream.end(body);
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          getLogger().debug(`agentcore http serve sigv4 sign error: ${msg}`);
          if (!clientRes.headersSent) {
            clientRes.writeHead(500, { 'content-type': 'application/json' });
            clientRes.end(JSON.stringify({ error: `sigv4 signing failed: ${msg}` }));
          }
        });
    });
    return;
  }

  const upstream = httpRequest({
    host: config.containerHost,
    port: config.containerPort,
    path: upstreamPath,
    method: clientReq.method,
    headers,
  });
  wireUpstreamResponse(upstream, clientRes);
  // A client aborting mid-upload errors `clientReq`; with no listener that crashes the serve.
  clientReq.on('error', (err) => {
    getLogger().debug(`agentcore http serve client error: ${err.message}`);
    upstream.destroy();
  });
  clientReq.pipe(upstream);
}

export function startAgentCoreHttpServer(
  config: AgentCoreHttpServerConfig
): Promise<RunningAgentCoreHttpServer> {
  const host = config.host ?? '127.0.0.1';
  const routes = config.routes ?? DEFAULT_ROUTES;
  const attachWs = config.attachWs ?? true;
  const notFoundHint = buildNotFoundHint(routes, attachWs);

  const httpServer: Server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    const match = routes.find((r) => r.method === req.method && r.path === path);
    if (!match) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found', hint: notFoundHint }));
      return;
    }
    if (config.authCheck && req.method === 'POST') {
      // A client abort during the async gate errors `req`; with no listener that crashes the
      // serve.
      req.on('error', (err) =>
        getLogger().debug(`agentcore http serve client error (auth gate): ${err.message}`)
      );
      void config
        .authCheck(req.headers)
        .then((result) => {
          if (!result.allow) {
            // Drain the unread body so the socket does not stay half-open.
            req.resume();
            res.writeHead(result.status ?? 403, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: result.message ?? 'forbidden' }));
            return;
          }
          proxyToContainer(req, res, config, match.path, {
            ...(result.authorization && { authorization: result.authorization }),
          });
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          getLogger().debug(`agentcore http serve auth-check error: ${msg}`);
          req.resume();
          if (!res.headersSent) {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: `auth check failed: ${msg}` }));
          }
        });
      return;
    }
    proxyToContainer(req, res, config, match.path);
  });

  const bridge = attachWs
    ? attachAgentCoreWsBridge(httpServer, {
        containerHost: config.containerHost,
        containerPort: () => config.containerPort,
        ...(config.sessionId && { sessionId: config.sessionId }),
        ...(config.authorization && { authorization: config.authorization }),
      })
    : undefined;

  const gated = config.inboundSigV4;
  const listenHost = gated ? '127.0.0.1' : host;
  const listenPort = gated ? 0 : (config.port ?? 0);
  const started = new Promise<RunningAgentCoreHttpServer>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(listenPort, listenHost, () => {
      httpServer.removeListener('error', reject);
      httpServer.on('error', (err) =>
        getLogger().debug(`agentcore http serve server error: ${err.message}`)
      );
      const port = (httpServer.address() as AddressInfo).port;
      resolve({
        httpUrl: `http://${formatAuthority(host, port)}`,
        ...(bridge && { wsUrl: `ws://${formatAuthority(host, port)}${bridge.path}` }),
        port,
        // The proxy and /ws bridge read `config.containerPort` live, so mutate it in place.
        setContainerPort: (newPort: number) => {
          config.containerPort = newPort;
        },
        close: () =>
          new Promise<void>((res) => {
            if (bridge) {
              void bridge.close().then(() => httpServer.close(() => res()));
            } else {
              httpServer.close(() => res());
            }
          }),
      });
    });
  });
  if (!gated) return started;
  return started.then(async (inner) => {
    const gate = await startSigV4Gate({
      host,
      port: config.port ?? 0,
      upstreamHost: '127.0.0.1',
      upstreamPort: inner.port,
      service: AGENTCORE_SIGNING_SERVICE,
      ...(gated.region !== undefined && { signingRegion: gated.region }),
      requireBodyDigest: false,
      tunnelUpgrades: true,
      ...(gated.loadCredentials && { loadCredentials: gated.loadCredentials }),
    }).catch(async (err: unknown) => {
      await inner.close();
      throw err;
    });
    const authority = formatAuthority(host, gate.port);
    return {
      ...inner,
      httpUrl: `http://${authority}`,
      ...(inner.wsUrl !== undefined && {
        wsUrl: `ws://${authority}${new URL(inner.wsUrl).pathname}`,
      }),
      port: gate.port,
      close: async () => {
        await gate.close();
        await inner.close();
      },
    };
  });
}

function buildNotFoundHint(routes: AgentCoreServeRoute[], attachWs: boolean): string {
  const base = routes.map((r) => `${r.method} ${r.path}`).join(' or ');
  return attachWs ? `${base} (WebSocket: connect to /ws)` : base;
}

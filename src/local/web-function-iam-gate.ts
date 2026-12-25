import { createServer, request, type IncomingMessage, type Server } from 'http';
import type { Socket } from 'net';
import { getLogger } from '../utils/logger.js';
import { APPLICATION_MANAGED_AUTH } from './web-function-service-config.js';
import { defaultCredentialsLoader, verifySigV4, type CredentialsLoader } from './sigv4-verify.js';

const FORBIDDEN_BODY = '{"Message":"Forbidden"}';

/** Only a literal `ApplicationManaged` endpoint is public; any other value is IAM-authenticated. */
export function webFunctionEndpointRequiresIam(authType: unknown): boolean {
  return authType !== APPLICATION_MANAGED_AUTH;
}

export interface WebFunctionIamGateOptions {
  host: string;
  port: number;
  upstreamHost: string;
  upstreamPort: number;
  /** The endpoint's region when known; Lambda requires the scope region to match it. */
  signingRegion?: string;
  loadCredentials?: CredentialsLoader;
}

export interface StartedWebFunctionIamGate {
  host: string;
  port: number;
  close(): Promise<void>;
}

/**
 * Fronts an `IamAuth` endpoint: a request reaches the server only with a SigV4 signature verified
 * under the local credentials and an `X-Amz-Content-SHA256` body digest, as Lambda requires (the
 * `UNSIGNED-PAYLOAD` form is refused, as AWS is not documented to accept it); anything else 403s.
 */
export async function startWebFunctionIamGate(
  opts: WebFunctionIamGateOptions
): Promise<StartedWebFunctionIamGate> {
  const loadCredentials = opts.loadCredentials ?? defaultCredentialsLoader();
  const warnedForeignIds = new Set<string>();
  const server: Server = createServer((req, res) => {
    void (async (): Promise<void> => {
      const body = await readBody(req);
      const headers = singularHeaders(req);
      const allowed =
        /^[0-9a-f]{64}$/i.test(headers['x-amz-content-sha256'] ?? '') &&
        (
          await verifySigV4(
            { method: req.method ?? 'GET', rawUrl: req.url ?? '/', headers, body },
            loadCredentials,
            {
              alwaysStrict: true,
              warnedForeignIds,
              expectedService: 'lambda',
              ...(opts.signingRegion !== undefined && { expectedRegion: opts.signingRegion }),
            }
          )
        ).allow;
      if (!allowed) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(FORBIDDEN_BODY);
        return;
      }
      const upstream = request(
        {
          host: opts.upstreamHost,
          port: opts.upstreamPort,
          method: req.method,
          path: req.url,
          headers: req.headers,
        },
        (up) => {
          res.writeHead(up.statusCode ?? 502, up.rawHeaders);
          up.on('aborted', () => res.destroy());
          up.on('error', () => res.destroy());
          up.pipe(res);
        }
      );
      res.on('close', () => upstream.destroy());
      upstream.on('error', (err) => {
        getLogger().debug(`web function IAM gate: upstream request failed: ${err.message}`);
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
        res.end('Bad gateway\n');
      });
      upstream.end(body);
    })().catch((err: unknown) => {
      getLogger().debug(
        `web function IAM gate: request failed: ${err instanceof Error ? err.message : String(err)}`
      );
      if (!res.headersSent) res.writeHead(403, { 'content-type': 'application/json' });
      res.end(FORBIDDEN_BODY);
    });
  });
  // An upgrade is not verified locally, so it is refused rather than tunnelled.
  server.on('upgrade', (_req: IncomingMessage, socket: Socket) => {
    socket.end(
      `HTTP/1.1 403 Forbidden\r\ncontent-type: application/json\r\ncontent-length: ${FORBIDDEN_BODY.length}\r\nconnection: close\r\n\r\n${FORBIDDEN_BODY}`
    );
  });
  const port = await new Promise<number>((resolvePort, reject) => {
    server.once('error', reject);
    server.listen(opts.port, opts.host, () => {
      const addr = server.address();
      resolvePort(typeof addr === 'object' && addr ? addr.port : opts.port);
    });
  });
  return {
    host: opts.host,
    port,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections?.();
      }),
  };
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolveBody(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function singularHeaders(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(',') : v;
  }
  return out;
}

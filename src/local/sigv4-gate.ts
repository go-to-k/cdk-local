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

export interface SigV4GateOptions {
  host: string;
  port: number;
  upstreamHost: string;
  upstreamPort: number;
  /** The credential-scope service the target signs for. */
  service: string;
  /** The target's region when known; the scope region must then match it. */
  signingRegion?: string;
  /** Require `X-Amz-Content-SHA256` to carry the body's hex digest (Lambda's rule). */
  requireBodyDigest: boolean;
  /** Verify an upgrade request (no body) and tunnel it, rather than refusing it. */
  tunnelUpgrades: boolean;
  loadCredentials?: CredentialsLoader;
}

export interface StartedSigV4Gate {
  host: string;
  port: number;
  close(): Promise<void>;
}

export type StartedWebFunctionIamGate = StartedSigV4Gate;

/**
 * Fronts an `IamAuth` Web Function endpoint: Lambda requires SigV4 for service `lambda` and an
 * `X-Amz-Content-SHA256` body digest (`UNSIGNED-PAYLOAD` is refused, as AWS is not documented to
 * accept it); upgrades are refused.
 */
export function startWebFunctionIamGate(
  opts: Omit<SigV4GateOptions, 'service' | 'requireBodyDigest' | 'tunnelUpgrades'>
): Promise<StartedSigV4Gate> {
  return startSigV4Gate({
    ...opts,
    service: 'lambda',
    requireBodyDigest: true,
    tunnelUpgrades: false,
  });
}

/**
 * A request reaches the upstream only with a SigV4 signature verified under the local credentials
 * for `service` (no warn-and-pass); anything else answers 403.
 */
export async function startSigV4Gate(opts: SigV4GateOptions): Promise<StartedSigV4Gate> {
  const loadCredentials = opts.loadCredentials ?? defaultCredentialsLoader();
  const warnedForeignIds = new Set<string>();
  const verify = async (req: IncomingMessage, body: Buffer): Promise<boolean> => {
    const headers = singularHeaders(req);
    if (opts.requireBodyDigest && !/^[0-9a-f]{64}$/i.test(headers['x-amz-content-sha256'] ?? '')) {
      return false;
    }
    const result = await verifySigV4(
      { method: req.method ?? 'GET', rawUrl: req.url ?? '/', headers, body },
      loadCredentials,
      {
        alwaysStrict: true,
        warnedForeignIds,
        expectedService: opts.service,
        ...(opts.signingRegion !== undefined && { expectedRegion: opts.signingRegion }),
      }
    );
    return result.allow;
  };
  const server: Server = createServer((req, res) => {
    void (async (): Promise<void> => {
      const body = await readBody(req);
      if (!(await verify(req, body))) {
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
        getLogger().debug(`SigV4 gate: upstream request failed: ${err.message}`);
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
        res.end('Bad gateway\n');
      });
      upstream.end(body);
    })().catch((err: unknown) => {
      getLogger().debug(
        `SigV4 gate: request failed: ${err instanceof Error ? err.message : String(err)}`
      );
      if (!res.headersSent) res.writeHead(403, { 'content-type': 'application/json' });
      res.end(FORBIDDEN_BODY);
    });
  });
  const tunnels = new Set<Socket>();
  server.on('upgrade', (req: IncomingMessage, socket: Socket, head: Buffer) => {
    tunnels.add(socket);
    socket.on('close', () => tunnels.delete(socket));
    const refuse = (): void => {
      socket.end(
        `HTTP/1.1 403 Forbidden\r\ncontent-type: application/json\r\ncontent-length: ${FORBIDDEN_BODY.length}\r\nconnection: close\r\n\r\n${FORBIDDEN_BODY}`
      );
    };
    socket.on('error', () => socket.destroy());
    if (!opts.tunnelUpgrades) {
      refuse();
      return;
    }
    void verify(req, Buffer.alloc(0))
      .then((ok) => {
        if (!ok) {
          refuse();
          return;
        }
        const up = request({
          host: opts.upstreamHost,
          port: opts.upstreamPort,
          method: req.method,
          path: req.url,
          headers: req.headers,
        });
        up.on('upgrade', (upRes, upSocket, upHead) => {
          const lines = [`HTTP/1.1 ${upRes.statusCode ?? 101} ${upRes.statusMessage ?? ''}`];
          for (let i = 0; i < upRes.rawHeaders.length; i += 2) {
            lines.push(`${upRes.rawHeaders[i]}: ${upRes.rawHeaders[i + 1]}`);
          }
          socket.write(`${lines.join('\r\n')}\r\n\r\n`);
          if (upHead.length > 0) socket.write(upHead);
          if (head.length > 0) upSocket.write(head);
          upSocket.pipe(socket);
          socket.pipe(upSocket);
          upSocket.on('error', () => socket.destroy());
          socket.on('close', () => upSocket.destroy());
          upSocket.on('close', () => socket.destroy());
        });
        up.on('response', (upRes) => {
          socket.end(
            `HTTP/1.1 ${upRes.statusCode ?? 502} ${upRes.statusMessage ?? ''}\r\nconnection: close\r\n\r\n`
          );
          upRes.resume();
        });
        up.on('error', () => socket.destroy());
        up.end();
      })
      .catch(() => refuse());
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
        for (const t of tunnels) t.destroy();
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

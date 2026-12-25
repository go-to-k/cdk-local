import { createServer, request as httpRequest, type IncomingMessage } from 'node:http';
import { connect as netConnect, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { StudioEventBus, type StudioTargetKind } from './studio-events.js';
import { formatAuthority } from '../utils/url-authority.js';
import { isLoopbackHostname, isWildcardHostname } from '../utils/loopback-host.js';
import { getLogger } from '../utils/logger.js';
import type { UpstreamSigner } from './studio-upstream-signer.js';

export { isLoopbackHostname, isWildcardHostname };

export interface StudioProxyConfig {
  /**
   * Sign each forwarded request (and upgrade) for an upstream that verifies SigV4. Applied only
   * while this proxy binds loopback, so it cannot become a signing oracle for another host.
   */
  signer?: UpstreamSigner;
  bus: StudioEventBus;
  target: string;
  kind: StudioTargetKind;
  upstream: string;
  host?: string;
  clock?: () => number;
  idFactory?: () => string;
  maxCaptureBytes?: number;
}

export interface RunningStudioProxy {
  url: string;
  port: number;
  close: () => Promise<void>;
}

let proxyIdCounter = 0;

/**
 * URL.hostname keeps IPv6 brackets, but node:http / node:net need the bare address (`[::1]` gives
 * ENOTFOUND).
 */
function stripHostBrackets(hostname: string): string {
  return hostname.replace(/^\[/, '').replace(/\]$/, '');
}

/**
 * Not the decision-maker: this split can disagree with WHATWG (e.g. `\`), so callers must re-parse
 * and loopback-check the result.
 */
function rewriteWildcardHostToken(upstream: string): string | undefined {
  const schemeEnd = upstream.indexOf('://');
  if (schemeEnd === -1) return undefined;
  const head = upstream.slice(0, schemeEnd + 3);
  const rest = upstream.slice(schemeEnd + 3);
  const cut = rest.search(/[/?#]/);
  const authority = cut === -1 ? rest : rest.slice(0, cut);
  const tail = cut === -1 ? '' : rest.slice(cut);
  const at = authority.lastIndexOf('@');
  const userinfo = at === -1 ? '' : authority.slice(0, at + 1);
  const hostPort = at === -1 ? authority : authority.slice(at + 1);
  const portAt = hostPort.startsWith('[') ? hostPort.indexOf(']') + 1 : hostPort.indexOf(':');
  const port = portAt > 0 ? hostPort.slice(portAt) : '';
  return `${head}${userinfo}127.0.0.1${port}${tail}`;
}

export function normalizeLocalUpstream(upstream: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(upstream);
  } catch {
    return undefined;
  }
  const candidate = isWildcardHostname(parsed.hostname)
    ? rewriteWildcardHostToken(upstream)
    : upstream;
  if (candidate === undefined) return undefined;
  // Only loopback check: must run on the returned string, since the host rewrite can disagree with
  // the URL parser.
  let confirmed: URL;
  try {
    confirmed = new URL(candidate);
  } catch {
    return undefined;
  }
  return isLoopbackHostname(confirmed.hostname) ? candidate : undefined;
}

/** Input is untrusted child output: strip control chars and cap length before showing it. */
export function describeEndpointForMessage(value: string): string {
  const flat = value.replace(/[^\x20-\x7e]/g, '?');
  return flat.length > 120 ? `${flat.slice(0, 120)}...` : flat;
}

export function startStudioProxy(config: StudioProxyConfig): Promise<RunningStudioProxy> {
  const host = config.host ?? '127.0.0.1';
  const clock = config.clock ?? Date.now;
  const maxCapture = config.maxCaptureBytes ?? 64 * 1024;
  const idFactory =
    config.idFactory ??
    (() => {
      proxyIdCounter += 1;
      return `req-${clock()}-${proxyIdCounter}`;
    });

  // Security: this proxy forwards the developer's requests, so it enforces loopback itself.
  const resolvedUpstream = normalizeLocalUpstream(config.upstream);
  if (resolvedUpstream === undefined) {
    throw new Error(
      `studio proxy refuses the non-loopback upstream '${describeEndpointForMessage(config.upstream)}': ` +
        'a serve child always listens on this machine, so a request forwarded there would leave it.'
    );
  }
  const upstreamUrl = new URL(resolvedUpstream);
  const upstreamHost = stripHostBrackets(upstreamUrl.hostname);
  const upstreamPort = Number(upstreamUrl.port) || 80;
  let signer = config.signer;
  if (signer && !isLoopbackHostname(host)) {
    getLogger().warn(
      `studio proxy binds the non-loopback host '${describeEndpointForMessage(host)}', so it does not sign requests for ${config.target}: a signing proxy reachable from another host would sign for anyone.`
    );
    signer = undefined;
  }

  const server = createServer((clientReq, clientRes) => {
    const id = idFactory();
    const startedAt = clock();
    const path = clientReq.url ?? '/';
    const method = clientReq.method ?? 'GET';
    const label = `${method} ${path.split('?')[0]}`;

    const reqBody = boundedCollector(maxCapture);

    config.bus.emit('invocation', {
      id,
      ts: startedAt,
      target: config.target,
      kind: config.kind,
      label,
      request: { method, path, headers: { ...clientReq.headers } },
    });

    // Exactly one end event per request; a later error must not overwrite the real status.
    let ended = false;
    const emitEnd = (status: number, response: unknown): void => {
      if (ended) return;
      ended = true;
      config.bus.emit('invocation', {
        id,
        ts: startedAt,
        target: config.target,
        kind: config.kind,
        label,
        request: { method, path, headers: { ...clientReq.headers }, body: reqBody.text() },
        response,
        status,
        durationMs: clock() - startedAt,
      });
    };

    const upstreamReq = httpRequest(
      {
        host: upstreamHost,
        port: upstreamPort,
        method,
        path,
        headers: clientReq.headers,
      },
      (upstreamRes) => {
        const respBody = boundedCollector(maxCapture);
        // Forwarding hop-by-hop headers like `transfer-encoding` can hang the client;
        // `content-length` is end-to-end and kept.
        clientRes.writeHead(upstreamRes.statusCode ?? 502, stripHopByHop(upstreamRes.headers));
        upstreamRes.on('data', (chunk: Buffer) => respBody.push(chunk));
        upstreamRes.pipe(clientRes);
        upstreamRes.on('end', () =>
          emitEnd(upstreamRes.statusCode ?? 502, {
            status: upstreamRes.statusCode,
            headers: { ...upstreamRes.headers },
            body: respBody.text(),
          })
        );
        upstreamRes.on('error', () => {
          // pipe() does not close the destination on a source error; destroy it explicitly.
          if (!clientRes.writableEnded) clientRes.destroy();
          emitEnd(502, 'upstream response stream error');
        });
      }
    );

    upstreamReq.on('error', (err) => {
      // A refused or failed signing already answered the client.
      if (clientRes.writableEnded) return;
      if (!clientRes.headersSent) clientRes.writeHead(502, { 'content-type': 'text/plain' });
      clientRes.end(`studio proxy: upstream error: ${err.message}`);
      emitEnd(502, `upstream error: ${err.message}`);
    });

    clientReq.on('data', (chunk: Buffer) => reqBody.push(chunk));
    clientReq.on('error', () => {
      upstreamReq.destroy();
      emitEnd(499, 'client aborted the request');
    });
    if (!signer) {
      clientReq.pipe(upstreamReq);
      return;
    }
    if (!hostHeaderIsLoopback(clientReq.headers.host)) {
      upstreamReq.destroy();
      clientRes.writeHead(403, { 'content-type': 'text/plain' });
      clientRes.end('studio proxy: refusing to sign a request whose Host is not loopback.\n');
      emitEnd(403, 'non-loopback Host refused');
      return;
    }
    const chunks: Buffer[] = [];
    clientReq.on('data', (c: Buffer) => chunks.push(c));
    clientReq.on('end', () => {
      const body = Buffer.concat(chunks);
      void signer({ method, host: upstreamHost, port: upstreamPort, path, body })
        .then((signed) => {
          for (const [k, v] of Object.entries(signed)) upstreamReq.setHeader(k, v);
          upstreamReq.setHeader('content-length', String(body.length));
          upstreamReq.removeHeader('transfer-encoding');
          upstreamReq.end(body);
        })
        .catch((err: unknown) => {
          upstreamReq.destroy();
          if (!clientRes.headersSent) clientRes.writeHead(502, { 'content-type': 'text/plain' });
          clientRes.end(
            `studio proxy: could not sign the request: ${err instanceof Error ? err.message : String(err)}`
          );
          emitEnd(502, 'signing failed');
        });
    });
  });

  // Upgraded sockets leave the server's request flow: track and destroy them on close() or the
  // server never closes.
  const upgradeSockets = new Set<Socket>();
  server.on('upgrade', (req, clientSocket, head) => {
    const sock = clientSocket as Socket;
    upgradeSockets.add(sock);
    sock.on('close', () => upgradeSockets.delete(sock));
    if (!signer) {
      bridgeUpgrade(req, sock, head, upstreamHost, upstreamPort);
      return;
    }
    if (!hostHeaderIsLoopback(req.headers.host)) {
      sock.end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n');
      return;
    }
    void signer({
      method: req.method ?? 'GET',
      host: upstreamHost,
      port: upstreamPort,
      path: req.url ?? '/',
      body: Buffer.alloc(0),
    })
      .then((signed) => bridgeUpgrade(req, sock, head, upstreamHost, upstreamPort, signed))
      .catch(() => sock.destroy());
  });

  return new Promise<RunningStudioProxy>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => {
      server.removeListener('error', reject);
      const port = (server.address() as AddressInfo).port;
      resolve({
        url: `http://${formatAuthority(host, port)}`,
        port,
        close: () =>
          new Promise<void>((resolveClose, rejectClose) => {
            for (const sock of upgradeSockets) sock.destroy();
            upgradeSockets.clear();
            server.close((err) => (err ? rejectClose(err) : resolveClose()));
            server.closeAllConnections?.();
          }),
      });
    });
  });
}

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function stripHopByHop(
  headers: Record<string, string | string[] | undefined>
): Record<string, string | string[] | undefined> {
  const out: Record<string, string | string[] | undefined> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!HOP_BY_HOP.has(k.toLowerCase())) out[k] = v;
  }
  return out;
}

function boundedCollector(maxBytes: number): { push: (c: Buffer) => void; text: () => string } {
  const chunks: Buffer[] = [];
  let size = 0;
  let truncated = false;
  return {
    push: (c: Buffer): void => {
      if (size >= maxBytes) {
        truncated = true;
        return;
      }
      const room = maxBytes - size;
      if (c.length > room) {
        chunks.push(c.subarray(0, room));
        size = maxBytes;
        truncated = true;
      } else {
        chunks.push(c);
        size += c.length;
      }
    },
    text: (): string => {
      const s = Buffer.concat(chunks).toString('utf8');
      return truncated ? `${s}… (truncated)` : s;
    },
  };
}

function bridgeUpgrade(
  req: IncomingMessage,
  clientSocket: Socket,
  head: Buffer,
  upstreamHost: string,
  upstreamPort: number,
  signed?: Record<string, string>
): void {
  const upstream = netConnect(upstreamPort, upstreamHost, () => {
    let raw = `${req.method} ${req.url} HTTP/1.1\r\n`;
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      // A signed upgrade replaces the client's own host / auth headers with the signed set.
      if (signed && req.rawHeaders[i]!.toLowerCase() in signed) continue;
      raw += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
    }
    for (const [k, v] of Object.entries(signed ?? {})) raw += `${k}: ${v}\r\n`;
    raw += '\r\n';
    upstream.write(raw);
    if (head && head.length > 0) upstream.write(head);
    clientSocket.pipe(upstream);
    upstream.pipe(clientSocket);
  });
  const teardown = (): void => {
    clientSocket.destroy();
    upstream.destroy();
  };
  // Tear down both sockets on error or close; a clean FIN on one side must not leave the peer
  // dangling.
  upstream.on('error', teardown);
  upstream.on('close', teardown);
  clientSocket.on('error', teardown);
  clientSocket.on('close', teardown);
}

/** A signing proxy answers only a loopback Host, so a DNS-rebound page cannot use it. */
function hostHeaderIsLoopback(host: string | undefined): boolean {
  if (host === undefined) return false;
  try {
    return isLoopbackHostname(new URL(`http://${host}`).hostname);
  } catch {
    return false;
  }
}

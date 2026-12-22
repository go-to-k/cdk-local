import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { connect as netConnect } from 'node:net';
import type { Duplex } from 'node:stream';
import { getLogger } from '../utils/logger.js';
import { stripHopByHopHeaders, writeRawHttpError } from './front-door-server.js';
import { MICROVM_DEFAULT_INGRESS_PORT } from './microvm-image.js';
import type { HookEndpoint } from './microvm-hooks.js';

export const MICROVM_CONTROL_PATH = '/_cdkl/microvm';

export const PROXY_PORT_HEADER = 'x-aws-proxy-port';

export const MICROVM_WS_BASE_PROTOCOL = 'lambda-microvms';

export type MicrovmState =
  | 'running'
  | 'suspending'
  | 'suspended'
  | 'resuming'
  | 'terminating'
  | 'terminated';

export interface MicrovmProxyTarget {
  readonly microvmId: string;
  state(): MicrovmState;
  upstreamFor(containerPort: number): HookEndpoint | undefined;
  routablePorts(): number[];
  suspend(): Promise<void>;
  resume(): Promise<void>;
  terminate(): Promise<void>;
}

export interface MicrovmFrontDoorOptions {
  host: string;
  port: number;
  target: MicrovmProxyTarget;
  autoResume: boolean;
}

export interface RunningMicrovmFrontDoor {
  port: number;
  close(): Promise<void>;
}

export const CLOSE_GRACE_MS = 1000;

export type PortSelection =
  | { ok: true; port: number }
  | { ok: false; status: 400; message: string };

export function selectTargetPort(headers: IncomingMessage['headers']): PortSelection {
  const fromHeader = firstHeader(headers[PROXY_PORT_HEADER]);
  const fromProtocol =
    fromHeader === undefined
      ? subprotocols(headers).find((p) => p.startsWith(`${MICROVM_WS_BASE_PROTOCOL}.port.`))
      : undefined;
  const raw =
    fromHeader ??
    (fromProtocol !== undefined
      ? fromProtocol.slice(`${MICROVM_WS_BASE_PROTOCOL}.port.`.length)
      : undefined);
  if (raw === undefined) return { ok: true, port: MICROVM_DEFAULT_INGRESS_PORT };
  const trimmed = raw.trim();
  const n = /^\d{1,5}$/.test(trimmed) ? Number(trimmed) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    const source =
      fromHeader === undefined ? 'WebSocket subprotocol lambda-microvms.port.' : 'X-aws-proxy-port';
    return {
      ok: false,
      status: 400,
      message: `Invalid ${source} value '${trimmed.slice(0, 32)}': it must be a port number 1-65535.`,
    };
  }
  return { ok: true, port: n };
}

export function stripMicrovmProxyHeaders(headers: NodeJS.Dict<string | string[]>): boolean {
  for (const name of Object.keys(headers)) {
    if (name.toLowerCase().startsWith('x-aws-proxy-')) delete headers[name];
  }
  const offered = subprotocols(headers as IncomingMessage['headers']);
  if (offered.length === 0) return false;
  const kept = offered.filter((p) => !isMicrovmProtocol(p));
  if (kept.length > 0) headers['sec-websocket-protocol'] = kept.join(', ');
  else delete headers['sec-websocket-protocol'];
  return offered.includes(MICROVM_WS_BASE_PROTOCOL);
}

function isMicrovmProtocol(p: string): boolean {
  return p === MICROVM_WS_BASE_PROTOCOL || p.startsWith(`${MICROVM_WS_BASE_PROTOCOL}.`);
}

function subprotocols(headers: IncomingMessage['headers']): string[] {
  const raw = headers['sec-websocket-protocol'];
  const joined = Array.isArray(raw) ? raw.join(',') : raw;
  if (!joined) return [];
  return joined
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  if (typeof value === 'string') return value.split(',')[0];
  return undefined;
}

export function startMicrovmFrontDoor(
  opts: MicrovmFrontDoorOptions
): Promise<RunningMicrovmFrontDoor> {
  const logger = getLogger().child('microvm');
  const bound = { port: opts.port };
  const server: Server = createServer((req, res) => {
    void handleRequest(req, res, opts, bound.port).catch((err) => {
      logger.debug(`microvm front door error: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent)
        writeText(res, 502, 'The MicroVM front door failed to forward the request.');
      else res.destroy();
    });
  });
  // closeAllConnections does not reach upgraded sockets, so close() ends them itself.
  const upgraded = new Set<Duplex>();
  const track = (sock: Duplex): void => {
    upgraded.add(sock);
    sock.once('close', () => upgraded.delete(sock));
  };
  server.on('upgrade', (req, socket: Duplex, head: Buffer) => {
    track(socket);
    void handleUpgrade(req, socket, head, opts, track).catch((err) => {
      logger.debug(`microvm upgrade error: ${err instanceof Error ? err.message : String(err)}`);
      writeRawHttpError(socket, 502, 'The MicroVM front door failed to forward the upgrade.');
    });
  });
  return new Promise((resolveStart, rejectStart) => {
    server.once('error', rejectStart);
    server.listen(opts.port, opts.host, () => {
      server.off('error', rejectStart);
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : opts.port;
      bound.port = port;
      resolveStart({
        port,
        close: () =>
          new Promise<void>((resolveClose) => {
            // Close gracefully first so the last `/terminate` response still reaches its caller.
            server.close(() => resolveClose());
            server.closeIdleConnections();
            for (const sock of upgraded) sock.end();
            setTimeout(() => {
              server.closeAllConnections();
              for (const sock of upgraded) sock.destroy();
            }, CLOSE_GRACE_MS).unref();
          }),
      });
    });
  });
}

async function admit(
  opts: MicrovmFrontDoorOptions
): Promise<{ status: number; message: string } | undefined> {
  const id = opts.target.microvmId;
  let state = opts.target.state();
  if (
    (state === 'suspended' || state === 'suspending' || state === 'resuming') &&
    opts.autoResume
  ) {
    try {
      await opts.target.resume();
    } catch (err) {
      const now = opts.target.state();
      if (err instanceof MicrovmStateError && (now === 'terminating' || now === 'terminated')) {
        return { status: 503, message: `MicroVM ${id} is ${now}.` };
      }
      return {
        status: 502,
        message: `MicroVM ${id} could not be resumed for this request: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    state = opts.target.state();
  }
  if (state === 'running') return undefined;
  if (state === 'terminating' || state === 'terminated') {
    return { status: 503, message: `MicroVM ${id} is ${state}.` };
  }
  return {
    status: 503,
    message:
      `MicroVM ${id} is ${state}. Resume it with POST ${MICROVM_CONTROL_PATH}/resume ` +
      `(or start with --auto-resume to resume on the first request).`,
  };
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: MicrovmFrontDoorOptions,
  boundPort: number
): Promise<void> {
  const path = (req.url ?? '/').split('?')[0]!;
  if (path === MICROVM_CONTROL_PATH || path.startsWith(`${MICROVM_CONTROL_PATH}/`)) {
    const refusal = controlRequestRefusal(req.headers, opts.host, boundPort);
    if (refusal !== undefined) {
      req.resume();
      writeText(res, 403, refusal);
      return;
    }
    await handleControl(req, res, path, opts);
    return;
  }
  const selection = selectTargetPort(req.headers);
  if (!selection.ok) {
    req.resume();
    writeText(res, selection.status, selection.message);
    return;
  }
  const upstream = opts.target.upstreamFor(selection.port);
  if (!upstream) {
    req.resume();
    writeText(res, 403, notRoutableMessage(selection.port, opts.target));
    return;
  }
  const refusal = await admit(opts);
  if (refusal) {
    req.resume();
    writeText(res, refusal.status, refusal.message);
    return;
  }

  const headers: NodeJS.Dict<string | string[]> = { ...req.headers };
  stripHopByHopHeaders(headers);
  stripMicrovmProxyHeaders(headers);
  await new Promise<void>((resolveForward) => {
    const proxyReq = httpRequest(
      { host: upstream.host, port: upstream.port, method: req.method, path: req.url, headers },
      (proxyRes) => {
        const resHeaders = { ...proxyRes.headers };
        stripHopByHopHeaders(resHeaders);
        res.writeHead(proxyRes.statusCode ?? 502, resHeaders);
        proxyRes.pipe(res);
        proxyRes.on('end', resolveForward);
        proxyRes.on('error', () => {
          if (!res.writableEnded) res.destroy();
          resolveForward();
        });
      }
    );
    proxyReq.on('error', () => {
      if (!res.headersSent) {
        writeText(
          res,
          502,
          `The application in MicroVM ${opts.target.microvmId} is not responding on port ${selection.port}.`
        );
      } else if (!res.writableEnded) {
        res.destroy();
      }
      resolveForward();
    });
    res.on('close', () => {
      if (!res.writableEnded) proxyReq.destroy();
      resolveForward();
    });
    req.pipe(proxyReq);
  });
}

async function handleControl(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  opts: MicrovmFrontDoorOptions
): Promise<void> {
  req.resume();
  const target = opts.target;
  const action = path.slice(MICROVM_CONTROL_PATH.length).replace(/^\//, '');
  if (action === '') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      writeText(res, 405, `Use GET ${MICROVM_CONTROL_PATH}.`);
      return;
    }
    writeJson(res, 200, {
      microvmId: target.microvmId,
      state: target.state(),
      ports: target.routablePorts(),
    });
    return;
  }
  if (action !== 'suspend' && action !== 'resume' && action !== 'terminate') {
    writeText(
      res,
      404,
      `Unknown control action '${action.slice(0, 32)}'. Use POST ${MICROVM_CONTROL_PATH}/suspend, /resume or /terminate.`
    );
    return;
  }
  if (req.method !== 'POST') {
    writeText(res, 405, `Use POST ${MICROVM_CONTROL_PATH}/${action}.`);
    return;
  }
  try {
    await (action === 'suspend'
      ? target.suspend()
      : action === 'resume'
        ? target.resume()
        : target.terminate());
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    writeText(res, err instanceof MicrovmStateError ? 409 : 502, message);
    return;
  }
  writeJson(res, 200, { microvmId: target.microvmId, state: target.state() });
}

const LOOPBACK_NAMES = ['localhost', '127.0.0.1', '[::1]'];

function isWildcard(host: string): boolean {
  return host === '0.0.0.0' || host === '::' || host === '[::]';
}

function isIpLiteral(name: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(name) || /^\[[0-9a-f:.]+\]$/i.test(name);
}

/**
 * On a wildcard bind, accept only the bound host, loopback names and IP literals as `Host`: any
 * other DNS name may be DNS rebinding.
 */
export function controlRequestRefusal(
  headers: IncomingMessage['headers'],
  boundHost: string,
  boundPort: number
): string | undefined {
  const fetchSite = firstHeader(headers['sec-fetch-site'])?.trim().toLowerCase();
  if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return `Refusing a ${fetchSite} request to the MicroVM control endpoint: it accepts requests from this origin only (curl, or a page this front door served).`;
  }
  const host = (Array.isArray(headers.host) ? headers.host[0] : headers.host)?.trim().toLowerCase();
  const m = host === undefined ? null : /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(host);
  const name = m?.[1];
  const port = m ? (m[2] !== undefined ? Number(m[2]) : 80) : NaN;
  const bindName =
    boundHost.includes(':') && !boundHost.startsWith('[') ? `[${boundHost}]` : boundHost;
  const loopbackBind = isWildcard(boundHost) || LOOPBACK_NAMES.includes(bindName.toLowerCase());
  const nameOk =
    name !== undefined &&
    (name === bindName.toLowerCase() ||
      (loopbackBind && LOOPBACK_NAMES.includes(name)) ||
      (isWildcard(boundHost) && isIpLiteral(name)));
  if (!nameOk || port !== boundPort) {
    return `Refusing a MicroVM control request whose Host header (${(host ?? '<none>').slice(0, 64)}) is not this front door's address.`;
  }
  const origin = firstHeader(headers.origin)?.trim().toLowerCase();
  if (origin !== undefined && origin !== `http://${host}`) {
    return `Refusing a MicroVM control request from origin ${origin.slice(0, 64)}: it accepts requests from this origin only.`;
  }
  return undefined;
}

export class MicrovmStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MicrovmStateError';
    Object.setPrototypeOf(this, MicrovmStateError.prototype);
  }
}

async function handleUpgrade(
  req: IncomingMessage,
  clientSocket: Duplex,
  head: Buffer,
  opts: MicrovmFrontDoorOptions,
  track: (sock: Duplex) => void
): Promise<void> {
  const selection = selectTargetPort(req.headers);
  if (!selection.ok) {
    writeRawHttpError(clientSocket, selection.status, selection.message);
    return;
  }
  const upstream = opts.target.upstreamFor(selection.port);
  if (!upstream) {
    writeRawHttpError(clientSocket, 403, notRoutableMessage(selection.port, opts.target));
    return;
  }
  const refusal = await admit(opts);
  if (refusal) {
    writeRawHttpError(clientSocket, refusal.status, refusal.message);
    return;
  }
  const headers: NodeJS.Dict<string | string[]> = { ...req.headers };
  // Keep the hop-by-hop headers here: the upgrade needs Upgrade and Connection.
  const offeredBase = stripMicrovmProxyHeaders(headers);
  const appProtocolsLeft = headers['sec-websocket-protocol'] !== undefined;

  const upstreamSocket = netConnect({ host: upstream.host, port: upstream.port });
  track(upstreamSocket);
  upstreamSocket.setNoDelay(true);
  let connected = false;
  let responseHead: Buffer | undefined = Buffer.alloc(0);
  upstreamSocket.on('connect', () => {
    connected = true;
    const lines = [`${req.method ?? 'GET'} ${req.url ?? '/'} HTTP/${req.httpVersion}`];
    for (const [name, value] of Object.entries(headers)) {
      if (value === undefined) continue;
      for (const v of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${v}`);
    }
    upstreamSocket.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (head.length > 0) upstreamSocket.write(head);
    // `end: false`: the client's 'close' handler ends the upstream, even on a close before this
    // point.
    clientSocket.pipe(upstreamSocket, { end: false });
  });
  // If the client offered only MicroVM protocols, add `lambda-microvms` to the 101: the app never
  // saw them, and clients like `ws` need an answer.
  const onHead = (chunk: Buffer): void => {
    responseHead = Buffer.concat([responseHead!, chunk]);
    const end = responseHead.indexOf('\r\n\r\n');
    if (end === -1 && responseHead.length < 64 * 1024) return;
    upstreamSocket.pause();
    upstreamSocket.off('data', onHead);
    const out =
      end === -1
        ? responseHead
        : Buffer.concat([
            Buffer.from(
              rewriteUpgradeResponseHead(
                responseHead.subarray(0, end).toString('latin1'),
                offeredBase && !appProtocolsLeft
              ) + '\r\n\r\n',
              'latin1'
            ),
            responseHead.subarray(end + 4),
          ]);
    responseHead = undefined;
    clientSocket.write(out);
    upstreamSocket.pipe(clientSocket);
  };
  upstreamSocket.on('data', onHead);
  const closeBoth = (): void => {
    if (!clientSocket.destroyed) clientSocket.destroy();
    if (!upstreamSocket.destroyed) upstreamSocket.destroy();
  };
  let answered = false;
  const answer502 = (why: string): void => {
    if (answered || clientSocket.destroyed) return;
    answered = true;
    writeRawHttpError(
      clientSocket,
      502,
      `The application in MicroVM ${opts.target.microvmId} ${why} on port ${selection.port}.`
    );
  };
  // The upstream's FIN also ends its write side, so stop piping to avoid a write after end.
  upstreamSocket.on('end', () => clientSocket.unpipe(upstreamSocket));
  upstreamSocket.on('error', () => {
    if (!connected) return answer502('is not responding');
    if (responseHead === undefined) closeBoth();
  });
  upstreamSocket.on('close', (hadError) => {
    if (responseHead !== undefined)
      return answer502('closed the connection before answering the upgrade');
    // A destroyed upstream may not emit 'end', so end the client here; destroy it only on an
    // abrupt close.
    if (hadError) closeBoth();
    else if (!clientSocket.writableEnded) clientSocket.end();
  });
  clientSocket.on('error', closeBoth);
  clientSocket.on('end', () => {
    if (!upstreamSocket.destroyed && !upstreamSocket.writableEnded) upstreamSocket.end();
  });
  clientSocket.on('close', () => {
    if (!upstreamSocket.destroyed) upstreamSocket.destroy();
  });
}

export function rewriteUpgradeResponseHead(head: string, addBase: boolean): string {
  if (!addBase) return head;
  const lines = head.split('\r\n');
  if (!/^HTTP\/1\.[01] 101\b/.test(lines[0] ?? '')) return head;
  if (lines.some((l) => /^sec-websocket-protocol\s*:/i.test(l))) return head;
  return [...lines, `Sec-WebSocket-Protocol: ${MICROVM_WS_BASE_PROTOCOL}`].join('\r\n');
}

function notRoutableMessage(port: number, target: MicrovmProxyTarget): string {
  return (
    `Port ${port} of MicroVM ${target.microvmId} is not reachable locally. cdk-local publishes ` +
    `8080, Hooks.Port, the image's EXPOSE ports and every --proxy-port; published: ` +
    `${target.routablePorts().join(', ')}.`
  );
}

function writeText(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(`${message}\n`);
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

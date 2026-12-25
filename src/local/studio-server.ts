import { isLoopbackHostHeader } from '../utils/loopback-host.js';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import {
  StudioEventBus,
  type StudioInvocationEvent,
  type StudioLogEvent,
  type StudioServeEvent,
} from './studio-events.js';
import { renderStudioHtml } from './studio-ui.js';
import type { StudioStore } from './studio-store.js';
import type { TargetListing } from './target-lister.js';
import { formatAuthority } from '../utils/url-authority.js';

export interface StudioTarget {
  id: string;
  qualifiedId: string;
  surface?: string;
  servable?: boolean;
  pinned?: boolean;
  pinUnresolved?: boolean;
  backingPinnedServices?: { id: string; label: string }[];
  agentCoreHasWs?: boolean;
  agentCoreContractPath?: string;
}

export interface StudioTargetGroup {
  kind: 'lambda' | 'api' | 'alb' | 'ecs' | 'ecs-task' | 'cloudfront' | 'agentcore' | 'agentcore-ws';
  title: string;
  entries: StudioTarget[];
}

export function toStudioTargetGroups(listing: TargetListing): StudioTargetGroup[] {
  const map = (
    entries: TargetListing['lambdas'],
    opts: { servable?: boolean } = {}
  ): StudioTarget[] =>
    entries.map((e) => {
      const t: StudioTarget = { id: e.displayPath ?? e.qualifiedId, qualifiedId: e.qualifiedId };
      if (e.kind) t.surface = e.kind;
      if (opts.servable !== undefined) t.servable = opts.servable;
      return t;
    });
  return [
    { kind: 'lambda', title: 'Lambda Functions', entries: map(listing.lambdas) },
    { kind: 'api', title: 'APIs', entries: map(listing.apis) },
    { kind: 'ecs', title: 'ECS Services', entries: map(listing.ecsServices, { servable: true }) },
    { kind: 'ecs-task', title: 'ECS Task Definitions', entries: map(listing.ecsTaskDefinitions) },
    {
      kind: 'agentcore',
      title: 'AgentCore Runtimes (invoke)',
      entries: map(listing.agentCoreRuntimes),
    },
    {
      kind: 'agentcore-ws',
      title: 'AgentCore Runtimes (serve)',
      entries: map(listing.agentCoreRuntimes).map((t, i) => {
        const src = listing.agentCoreRuntimes[i];
        if (src?.agentCoreHasWs !== undefined) t.agentCoreHasWs = src.agentCoreHasWs;
        if (src?.agentCoreContractPath !== undefined)
          t.agentCoreContractPath = src.agentCoreContractPath;
        return t;
      }),
    },
    { kind: 'alb', title: 'Application Load Balancers', entries: map(listing.loadBalancers) },
    {
      kind: 'cloudfront',
      title: 'CloudFront Distributions',
      entries: map(listing.cloudFrontDistributions),
    },
  ];
}

export function annotatePinnedEcsTargets(
  groups: StudioTargetGroup[],
  classify: (targetId: string) => boolean
): boolean {
  let anyPinned = false;
  for (const group of groups) {
    if (group.kind !== 'ecs') continue;
    for (const entry of group.entries) {
      if (!entry.servable) continue;
      if (classify(entry.id)) {
        entry.pinned = true;
        anyPinned = true;
      }
    }
  }
  return anyPinned;
}

export function annotateEcsTaskPinnedTargets(
  groups: StudioTargetGroup[],
  classify: (targetId: string) => boolean
): boolean {
  let anyPinned = false;
  for (const group of groups) {
    if (group.kind !== 'ecs-task') continue;
    for (const entry of group.entries) {
      if (classify(entry.id)) {
        entry.pinned = true;
        anyPinned = true;
      }
    }
  }
  return anyPinned;
}

export function annotateAlbPinnedBackingServices(
  groups: StudioTargetGroup[],
  resolveBackingPinned: (albEntry: StudioTarget) => { id: string; label: string }[]
): boolean {
  let any = false;
  for (const group of groups) {
    if (group.kind !== 'alb') continue;
    for (const entry of group.entries) {
      const pinned = resolveBackingPinned(entry);
      if (pinned.length > 0) {
        entry.backingPinnedServices = pinned;
        any = true;
      }
    }
  }
  return any;
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}

/** Display-only filter: the whole app is still synthesized. */
export function filterStudioTargetGroups(
  groups: StudioTargetGroup[],
  globs: string[] | undefined
): StudioTargetGroup[] {
  if (!globs || globs.length === 0) return groups;
  const matchers = globs.map(globToRegExp);
  return groups.map((g) => ({
    ...g,
    entries: g.entries.filter((e) => matchers.some((r) => r.test(e.id))),
  }));
}

export interface StudioServerOptions {
  port: number;
  host?: string;
  bus: StudioEventBus;
  targetGroups: StudioTargetGroup[];
  dockerfiles?: string[];
  appLabel: string;
  cliName: string;
  maxPortBump?: number;
  onRun?: (body: unknown) => Promise<unknown>;
  onStop?: (body: unknown) => Promise<unknown>;
  onServeRequest?: (body: unknown) => Promise<unknown>;
  onReinvoke?: (body: unknown) => Promise<unknown>;
  getRunning?: () => unknown;
  store?: StudioStore;
  getConfig?: () => unknown;
  patchConfig?: (body: unknown) => Promise<unknown>;
}

export interface RunningStudioServer {
  url: string;
  port: number;
  close: () => Promise<void>;
  setTargets: (groups: StudioTargetGroup[], dockerfiles?: string[]) => void;
}

const SSE_HEARTBEAT_MS = 15_000;

export async function startStudioServer(
  options: StudioServerOptions
): Promise<RunningStudioServer> {
  const host = options.host ?? '127.0.0.1';
  const maxBump = options.maxPortBump ?? 20;
  const html = renderStudioHtml(options.appLabel, options.cliName);
  const instanceId = randomUUID();
  // Pre-stringified so setTargets swaps the list atomically.
  let targetsJson = JSON.stringify({
    groups: options.targetGroups,
    dockerfiles: options.dockerfiles ?? [],
  });

  const server = createServer((req, res) =>
    handleRequest(req, res, options.bus, html, () => targetsJson, options, instanceId)
  );

  const boundPort = await listenWithBump(server, host, options.port, maxBump);

  return {
    url: `http://${formatAuthority(host, boundPort)}`,
    port: boundPort,
    close: () =>
      new Promise<void>((resolveClose, reject) => {
        server.close((err) => (err ? reject(err) : resolveClose()));
        // SSE keeps sockets open, so close() hangs without closeAllConnections (Node 18.2+).
        server.closeAllConnections?.();
      }),
    setTargets: (groups, dockerfiles) => {
      targetsJson = JSON.stringify({ groups, dockerfiles: dockerfiles ?? [] });
    },
  };
}

function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  bus: StudioEventBus,
  html: string,
  getTargetsJson: () => string,
  options: StudioServerOptions,
  instanceId: string
): void {
  const url = req.url ?? '/';
  const path = url.split('?')[0];

  // A DNS-rebound page reaches this loopback port under its own name, and a cross-site page can
  // POST to it: studio relays (and signs) as the local identity, so refuse both.
  if (!isLoopbackHostHeader(req.headers.host)) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('studio answers only a loopback Host.\n');
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD' && !sameLoopbackOrigin(req)) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('studio accepts a request that changes state only from its own page.\n');
    return;
  }

  if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
    return;
  }
  if (req.method === 'GET' && path === '/api/targets') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(getTargetsJson());
    return;
  }
  if (req.method === 'GET' && path === '/api/running') {
    const running = options.getRunning ? options.getRunning() : { running: [] };
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(running));
    return;
  }
  if (req.method === 'GET' && path === '/api/history') {
    const history = options.store ? options.store.history() : { invocations: [], logs: [] };
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(history));
    return;
  }
  if (req.method === 'GET' && path === '/api/logs') {
    const params = new URLSearchParams(url.split('?')[1] ?? '');
    const query = params.get('q') ?? '';
    const target = params.get('target') || undefined;
    const logs = options.store
      ? options.store.searchLogs(query, target !== undefined ? { target } : {})
      : [];
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ logs }));
    return;
  }
  const invLogsMatch = /^\/api\/invocations\/([^/]+)\/logs$/.exec(path ?? '');
  if (req.method === 'GET' && invLogsMatch) {
    const id = decodeURIComponent(invLogsMatch[1] ?? '');
    const logs = options.store ? options.store.logsForInvocation(id) : [];
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ logs }));
    return;
  }
  if (req.method === 'GET' && path === '/api/config') {
    const config = options.getConfig ? options.getConfig() : {};
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(config));
    return;
  }
  if (req.method === 'PATCH' && path === '/api/config') {
    void handleDispatch(req, res, options.patchConfig);
    return;
  }
  if (req.method === 'GET' && path === '/api/events') {
    serveSse(req, res, bus, instanceId);
    return;
  }
  if (req.method === 'POST' && path === '/api/run') {
    void handleDispatch(req, res, options.onRun);
    return;
  }
  if (req.method === 'POST' && path === '/api/reinvoke') {
    void handleDispatch(req, res, options.onReinvoke);
    return;
  }
  if (req.method === 'POST' && path === '/api/request') {
    void handleDispatch(req, res, options.onServeRequest);
    return;
  }
  if (req.method === 'POST' && path === '/api/stop') {
    void handleDispatch(req, res, options.onStop);
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('Not found');
}

const MAX_RUN_BODY_BYTES = 5 * 1024 * 1024;

async function handleDispatch(
  req: IncomingMessage,
  res: ServerResponse,
  handler?: (body: unknown) => Promise<unknown>
): Promise<void> {
  const sendJson = (statusCode: number, payload: unknown): void => {
    res.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
  };

  if (!handler) {
    sendJson(501, { error: 'Running targets is not supported by this studio server.' });
    return;
  }

  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(400, { error: err instanceof Error ? err.message : String(err) });
    return;
  }

  try {
    const result = await handler(body);
    sendJson(200, result);
  } catch (err) {
    sendJson(500, { error: err instanceof Error ? err.message : String(err) });
  }
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise<unknown>((resolveBody, reject) => {
    let raw = '';
    let bytes = 0;
    let done = false;
    const settle = (fn: () => void): void => {
      if (done) return;
      done = true;
      fn();
    };
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      if (done) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > MAX_RUN_BODY_BYTES) {
        settle(() => reject(new Error('Request body too large.')));
        req.destroy();
        return;
      }
      raw += chunk;
    });
    req.on('end', () => {
      settle(() => {
        if (raw.trim() === '') {
          resolveBody(undefined);
          return;
        }
        try {
          resolveBody(JSON.parse(raw));
        } catch {
          reject(new Error('Invalid JSON body.'));
        }
      });
    });
    req.on('error', (err) => settle(() => reject(err)));
  });
}

function serveSse(
  req: IncomingMessage,
  res: ServerResponse,
  bus: StudioEventBus,
  instanceId: string
): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
  });

  let closed = false;
  // A named `ping` event, not an SSE comment: EventSource cannot observe comments, and the UI
  // watchdog needs these.
  const heartbeat = setInterval(() => safeWrite(`event: ping\ndata: {}\n\n`), SSE_HEARTBEAT_MS);
  heartbeat.unref?.();

  const onInvocation = (ev: StudioInvocationEvent): void => {
    safeWrite(`event: invocation\ndata: ${JSON.stringify(ev)}\n\n`);
  };
  const onLog = (ev: StudioLogEvent): void => {
    safeWrite(`event: log\ndata: ${JSON.stringify(ev)}\n\n`);
  };
  const onServe = (ev: StudioServeEvent): void => {
    safeWrite(`event: serve\ndata: ${JSON.stringify(ev)}\n\n`);
  };

  function cleanup(): void {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    bus.off('invocation', onInvocation);
    bus.off('log', onLog);
    bus.off('serve', onServe);
  }

  // A write to a destroyed socket emits an unhandled `error` that would crash the process; drop
  // it.
  function safeWrite(chunk: string): void {
    if (closed || res.writableEnded || res.destroyed) {
      cleanup();
      return;
    }
    res.write(chunk);
  }

  bus.on('invocation', onInvocation);
  bus.on('log', onLog);
  bus.on('serve', onServe);

  req.on('close', cleanup);
  res.on('close', cleanup);
  res.on('error', cleanup);

  // The UI treats a different instanceId on reconnect as disconnection from the original server.
  safeWrite(`event: hello\ndata: ${JSON.stringify({ instanceId })}\n\n`);
}

function listenWithBump(
  server: Server,
  host: string,
  port: number,
  maxBump: number
): Promise<number> {
  return new Promise<number>((resolveListen, reject) => {
    let attempt = 0;
    const tryListen = (p: number): void => {
      const onError = (err: NodeJS.ErrnoException): void => {
        if (err.code === 'EADDRINUSE' && attempt < maxBump) {
          attempt += 1;
          server.removeListener('error', onError);
          tryListen(p + 1);
          return;
        }
        reject(err);
      };
      server.once('error', onError);
      server.listen(p, host, () => {
        server.removeListener('error', onError);
        resolveListen((server.address() as AddressInfo).port);
      });
    };
    tryListen(port);
  });
}

/** No `Origin` (a non-browser client), or the studio page's own loopback origin. */
function sameLoopbackOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  try {
    const o = new URL(origin);
    return o.host === req.headers.host && isLoopbackHostHeader(o.host);
  } catch {
    return false;
  }
}

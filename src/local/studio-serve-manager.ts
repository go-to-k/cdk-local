import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StudioEventBus, type StudioServeEvent, type StudioTargetKind } from './studio-events.js';
import {
  describeEndpointForMessage,
  normalizeLocalUpstream,
  startStudioProxy,
  type RunningStudioProxy,
  type StudioProxyConfig,
} from './studio-proxy.js';
import { buildSharedChildArgs, type SharedChildConfig } from './studio-child-args.js';
import { buildPerRunArgs, resolveEnvVars, type OptionValues } from './studio-option-specs.js';
import { buildCatalogArgs, tokenizeRawArgs, type CatalogValues } from './studio-option-catalog.js';
import { getLogger } from '../utils/logger.js';
import { isLoopbackHostname } from '../utils/loopback-host.js';
import {
  INBOUND_SIGV4_LINE_RE,
  createUpstreamSigner,
  type UpstreamSigner,
} from './studio-upstream-signer.js';
import { displayUntrustedValue } from '../utils/assembly-path.js';
import { displayStackName } from '../utils/ident-display.js';

export interface StudioServeRequest {
  targetId: string;
  kind: StudioTargetKind;
  options?: OptionValues;
  catalogArgs?: CatalogValues;
  rawArgs?: string;
  imageOverride?: string;
  imageOverrides?: Record<string, string>;
}

export interface StudioStopRequest {
  targetId: string;
}

export interface StudioServeState {
  targetId: string;
  kind: StudioTargetKind;
  status: 'starting' | 'running' | 'stopped' | 'error';
  endpoints: string[];
  hostUrl?: string;
  pid?: number;
  startedAt: number;
}

export interface StudioServeManagerConfig extends SharedChildConfig {
  cliEntry: string;
  bus: StudioEventBus;
  watch?: boolean;
  cwd?: string;
  nodeBin?: string;
  spawnFn?: typeof nodeSpawn;
  clock?: () => number;
  readyTimeoutMs?: number;
  stopGraceMs?: number;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
  proxyFactory?: (config: StudioProxyConfig) => Promise<RunningStudioProxy>;
  captureRequests?: boolean;
  /** The host the studio server binds; studio signs for a gated child only while it is loopback. */
  studioHost?: string;
  /** Builds the signer for a child that announces an inbound SigV4 gate. */
  signerFactory?: (opts: { service: string; region: string }) => UpstreamSigner;
}

export interface StudioServeManager {
  start: (req: StudioServeRequest) => Promise<StudioServeState>;
  stop: (req: StudioStopRequest) => Promise<void>;
  list: () => StudioServeState[];
  stopAll: () => Promise<void>;
}

interface ServeKindSpec {
  command: string;
  portArgs: readonly string[];
  /** Keep anchored to `^`: relayed errors and app output can contain the same phrase mid-line. */
  readyRe: RegExp;
  capturesHttp: boolean;
  extraEndpointRe?: RegExp;
  /**
   * api and alb print one ready banner per API/listener, across separate chunks; other kinds print
   * once.
   */
  readyRepeats?: boolean;
}

const SERVE_SPECS: Partial<Record<StudioTargetKind, ServeKindSpec>> = {
  api: {
    command: 'start-api',
    portArgs: ['--port', '0', '--host', '127.0.0.1'],
    readyRe: /^Server listening on (\S+)/,
    capturesHttp: true,
    readyRepeats: true,
  },
  alb: {
    // Capture must require a URL scheme: under --tls, `ALB front-door: generated self-signed cert
    // at ...` also matches the prefix.
    command: 'start-alb',
    portArgs: [],
    readyRe: /^ALB front-door: (https?:\/\/\S+)/,
    capturesHttp: true,
    readyRepeats: true,
  },
  ecs: {
    command: 'start-service',
    portArgs: [],
    readyRe: /^Service\(s\) running:/,
    capturesHttp: false,
  },
  'ecs-task': {
    command: 'run-task',
    portArgs: [],
    readyRe: /^Task running \(family=/,
    capturesHttp: false,
  },
  cloudfront: {
    command: 'start-cloudfront',
    portArgs: ['--port', '0', '--host', '127.0.0.1'],
    readyRe: /^CloudFront distribution serving on (https?:\/\/\S+)/,
    capturesHttp: true,
  },
  'agentcore-ws': {
    command: 'start-agentcore',
    portArgs: ['--port', '0', '--host', '127.0.0.1'],
    readyRe: /^Server listening on (\S+)/,
    capturesHttp: true,
    extraEndpointRe: /^HTTP contract served on (https?:\/\/\S+)/,
  },
};

/**
 * Must match displayIdent's rendering of the container name (bare, or a JSON string plus optional
 * cut marker).
 */
const PUBLISHED_ENDPOINT_RE =
  /^Container (?:[A-Za-z0-9:_@./+=,~-]+|"(?:[^"\\]|\\.)*")(?: \[cut: [^\]]*\])? container port \d+ published on ((?:\d{1,3}(?:\.\d{1,3}){3}|\[[0-9A-Fa-f:.]{2,45}\]):\d+)/;

/**
 * Keep anchored to the whole banner: this URL is posted to directly. IPv6 must be bracketed.
 * Caller does the loopback check.
 */
export function parsePublishedHostEndpoint(line: string): string | undefined {
  const m = PUBLISHED_ENDPOINT_RE.exec(line);
  return m ? `http://${m[1]}` : undefined;
}

function describeForeignEndpointRefusal(targetId: string, endpoint: string, what: string): string {
  const quoted = displayUntrustedValue(describeEndpointForMessage(endpoint));
  const outcome = 'No endpoint was adopted and no capture proxy was started.';
  if (!parsesAsUrl(endpoint)) {
    return (
      `refused an unparseable ${what} ${quoted} from ${displayStackName(targetId)}: it is not a URL, ` +
      `so studio cannot tell where a request to it would go. ${outcome}`
    );
  }
  return (
    `refused a non-loopback ${what} ${quoted} from ` +
    `${displayStackName(targetId)}: a serve child always listens on this machine, so studio will ` +
    `not send requests there. ${outcome}`
  );
}

function parsesAsUrl(value: string): boolean {
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

// eslint-disable-next-line no-control-regex -- ESC is exactly what is being stripped.
const ANSI_SGR_RE = /\u001b\[[0-9;]*m/g;
const VERBOSE_PREAMBLE_RE = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s+(DEBUG|INFO|WARN|ERROR)\s+/;
/**
 * Strip `[tag]` only after a verbose preamble: a bare `[tag] ` at column 0 is relayed container
 * output and could fake a ready banner.
 */
const MODULE_TAG_RE = /^\[[^\]]*\]\s+/;
const COMPACT_LEVEL_RE = /^(WARN|ERROR):\s/;

export interface ClassifiedChildLine {
  /** cdk-local's own WARN/ERROR lines relay wire-derived text: never read an endpoint from them. */
  diagnostic: boolean;
  /**
   * Do not trim leading whitespace or strip `[module]` tags: banners start at column 0, and
   * relayed output must not reach it.
   */
  text: string;
  untagged: string;
}

export function classifyChildLine(line: string): ClassifiedChildLine {
  let text = line.replace(ANSI_SGR_RE, '');
  let diagnostic = false;
  const verbose = VERBOSE_PREAMBLE_RE.exec(text);
  if (verbose) {
    if (verbose[1] === 'WARN' || verbose[1] === 'ERROR') diagnostic = true;
    text = text.slice(verbose[0].length);
  }
  const level = COMPACT_LEVEL_RE.exec(text);
  if (level) {
    diagnostic = true;
    text = text.slice(level[0].length);
  }
  let untagged = text;
  if (verbose) {
    const tag = MODULE_TAG_RE.exec(text);
    if (tag) untagged = text.slice(tag[0].length);
  }
  return { diagnostic, text, untagged };
}

interface ServeEntry extends StudioServeState {
  child: ChildProcessWithoutNullStreams;
  /**
   * Keyed by upstream so repeated banners reuse one proxy; stores the pending promise so
   * same-chunk duplicates do not race.
   */
  proxies: Map<string, Promise<RunningStudioProxy>>;
  /** Removed only at serve stop: a `--watch` reload re-reads the env file. */
  envDir?: string;
  /** Set by stop() during `starting` so the child's close is not reported as a boot failure. */
  stopping?: boolean;
  /** The child fronts its runtime with an inbound SigV4 gate. */
  inboundSigV4?: { service: string; region: string };
}

export function createStudioServeManager(config: StudioServeManagerConfig): StudioServeManager {
  const spawnFn = config.spawnFn ?? nodeSpawn;
  const nodeBin = config.nodeBin ?? process.execPath;
  const clock = config.clock ?? Date.now;
  const readyTimeoutMs = config.readyTimeoutMs ?? 120_000;
  const stopGraceMs = config.stopGraceMs ?? 45_000;
  const setTimeoutFn = config.setTimeoutFn ?? setTimeout;
  const clearTimeoutFn = config.clearTimeoutFn ?? clearTimeout;
  const cwd = config.cwd ?? process.cwd();
  const proxyFactory = config.proxyFactory ?? startStudioProxy;
  const signerFactory = config.signerFactory ?? createUpstreamSigner;
  const studioHostLoopback = isLoopbackHostname(config.studioHost ?? '127.0.0.1');
  const signerFor = (entry: ServeEntry): UpstreamSigner | undefined => {
    if (!entry.inboundSigV4) return undefined;
    if (!studioHostLoopback) {
      getLogger().warn(
        `studio binds a non-loopback host, so it does not sign requests to ${entry.targetId}: a signing studio reachable from another host would sign for anyone. The runtime answers unsigned requests 403.`
      );
      return undefined;
    }
    return signerFactory(entry.inboundSigV4);
  };
  const captureRequests = config.captureRequests ?? true;

  const entries = new Map<string, ServeEntry>();

  async function closeProxies(e: ServeEntry): Promise<void> {
    const proxies = [...e.proxies.values()];
    e.proxies.clear();
    // Await pending proxies before closing so one still binding is not orphaned.
    await Promise.all(proxies.map((p) => p.then((x) => x.close()).catch(() => undefined)));
    if (e.envDir) {
      try {
        rmSync(e.envDir, { recursive: true, force: true });
      } catch {
        /** best-effort */
      }
      delete e.envDir;
    }
  }

  function publicState(e: ServeEntry): StudioServeState {
    const s: StudioServeState = {
      targetId: e.targetId,
      kind: e.kind,
      status: e.status,
      endpoints: [...e.endpoints],
      startedAt: e.startedAt,
    };
    if (e.pid !== undefined) s.pid = e.pid;
    if (e.hostUrl !== undefined) s.hostUrl = e.hostUrl;
    return s;
  }

  function emitServe(e: ServeEntry, message?: string): void {
    const ev: StudioServeEvent = {
      ts: clock(),
      target: e.targetId,
      kind: e.kind,
      status: e.status,
      endpoints: [...e.endpoints],
    };
    if (e.pid !== undefined) ev.pid = e.pid;
    if (e.hostUrl !== undefined) ev.hostUrl = e.hostUrl;
    if (message !== undefined) ev.message = message;
    config.bus.emit('serve', ev);
  }

  function buildArgs(req: StudioServeRequest, spec: ServeKindSpec, envFile?: string): string[] {
    const preferAssembly = config.watch !== true;
    return [
      spec.command,
      req.targetId,
      ...spec.portArgs,
      ...buildSharedChildArgs(config, { preferAssembly }),
      ...buildPerRunArgs(req.kind, req.options),
      ...buildCatalogArgs(req.kind, req.catalogArgs),
      ...(envFile ? ['--env-vars', envFile] : []),
      // Use the explicit `<target>=<dockerfile>` form: the child has no TTY, and the bare picker
      // form is skipped.
      ...(req.imageOverride && req.imageOverride.trim() !== ''
        ? ['--image-override', req.targetId + '=' + req.imageOverride.trim()]
        : []),
      ...Object.entries(req.imageOverrides ?? {}).flatMap(([svc, df]) =>
        df && df.trim() !== '' ? ['--image-override', svc + '=' + df.trim()] : []
      ),
      ...(config.watch === true ? ['--watch'] : []),
      // Raw args go last so they can override earlier flags.
      ...tokenizeRawArgs(req.rawArgs),
    ];
  }

  async function start(req: StudioServeRequest): Promise<StudioServeState> {
    const spec = SERVE_SPECS[req.kind];
    if (!spec) {
      throw new Error(
        `Serving '${req.kind}' targets from studio is not supported (serve kinds: ${Object.keys(SERVE_SPECS).join(', ')}).`
      );
    }
    const existing = entries.get(req.targetId);
    if (existing && existing.status !== 'stopped' && existing.status !== 'error') {
      throw new Error(`${displayStackName(req.targetId)} is already running.`);
    }

    const startedAt = clock();

    let envDir: string | undefined;
    const envVars = resolveEnvVars(req.kind, req.options);
    if (envVars) {
      envDir = mkdtempSync(join(tmpdir(), 'cdkl-studio-env-'));
      writeFileSync(join(envDir, 'env-vars.json'), JSON.stringify(envVars));
    }
    const envFile = envDir ? join(envDir, 'env-vars.json') : undefined;

    let child: ChildProcessWithoutNullStreams;
    try {
      // LOG_STREAM=stdout keeps log order; PREFIX_CONTAINER_OUTPUT stops app logs faking ready
      // banners (pinned over the user's env).
      child = spawnFn(nodeBin, [config.cliEntry, ...buildArgs(req, spec, envFile)], {
        cwd,
        env: { ...process.env, CDKL_LOG_STREAM: 'stdout', CDKL_PREFIX_CONTAINER_OUTPUT: '1' },
      });
    } catch (err) {
      if (envDir) {
        try {
          rmSync(envDir, { recursive: true, force: true });
        } catch {
          /** best-effort */
        }
      }
      throw err instanceof Error ? err : new Error(String(err));
    }

    const entry: ServeEntry = {
      targetId: req.targetId,
      kind: req.kind,
      status: 'starting',
      endpoints: [],
      startedAt,
      child,
      proxies: new Map(),
    };
    if (child.pid !== undefined) entry.pid = child.pid;
    if (envDir) entry.envDir = envDir;
    if (req.kind === 'ecs') {
      const hp = req.options?.['--host-port'];
      if (Array.isArray(hp)) {
        const first = hp.find(
          (r) => r && typeof r === 'object' && typeof r.right === 'string' && r.right.trim() !== ''
        );
        if (first) {
          // The port text is user-supplied and can change the host (`1@evil.example`), so
          // loopback-check it.
          const candidate = 'http://127.0.0.1:' + first.right.trim();
          const local = normalizeLocalUpstream(candidate);
          if (local === undefined) {
            const msg = describeForeignEndpointRefusal(
              req.targetId,
              candidate,
              '--host-port mapping'
            );
            emitLog(config.bus, clock, req.targetId, `WARN: ${msg}`, 'stderr');
            getLogger().warn(msg);
          } else {
            entry.hostUrl = local;
          }
        }
      }
    }
    entries.set(req.targetId, entry);
    emitServe(entry);

    return new Promise<StudioServeState>((resolve, reject) => {
      let settled = false;
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');

      const timer = setTimeoutFn(() => {
        // Check `stopping` too: otherwise a stop() during boot is followed by a timeout error for
        // a serve the user deliberately stopped.
        if (settled || entry.stopping) return;
        settled = true;
        entry.status = 'error';
        emitServe(entry, `Timed out after ${readyTimeoutMs}ms waiting for the serve to be ready.`);
        // SIGTERM first, not SIGKILL: the child must tear down its containers.
        void stopChild(child, stopGraceMs, setTimeoutFn, clearTimeoutFn);
        void closeProxies(entry);
        if (entries.get(req.targetId) === entry) entries.delete(req.targetId);
        reject(
          new Error(`${displayStackName(req.targetId)} did not start within ${readyTimeoutMs}ms.`)
        );
      }, readyTimeoutMs);
      timer.unref?.();

      const becomeRunning = (): void => {
        if (settled) return;
        settled = true;
        clearTimeoutFn(timer);
        entry.status = 'running';
        emitServe(entry);
        resolve(publicState(entry));
      };

      const refuseForeignEndpoint = (endpoint: string, what: string): string => {
        const msg = describeForeignEndpointRefusal(req.targetId, endpoint, what);
        emitLog(config.bus, clock, req.targetId, `WARN: ${msg}`, 'stderr');
        getLogger().warn(msg);
        return msg;
      };

      const failServe = (reason: string): void => {
        // `stopping` check: a refused line during a slow stop() must not emit an error for a
        // deliberately stopped serve.
        if (settled || entry.stopping) return;
        settled = true;
        clearTimeoutFn(timer);
        entry.status = 'error';
        emitServe(entry, reason);
        void stopChild(child, stopGraceMs, setTimeoutFn, clearTimeoutFn);
        void closeProxies(entry);
        entries.delete(req.targetId);
        reject(new Error(reason));
      };

      const onReady = async (readyUrl?: string): Promise<void> => {
        // A serve child listens locally: refuse non-loopback endpoints; wildcard binds are
        // rewritten to 127.0.0.1.
        let childUrl = readyUrl;
        if (readyUrl !== undefined) {
          const local = normalizeLocalUpstream(readyUrl);
          if (local === undefined) {
            const msg = refuseForeignEndpoint(readyUrl, 'ready line');
            failServe(msg);
            return;
          }
          childUrl = local;
        }
        let endpoint = childUrl;
        const isHttp = childUrl !== undefined && /^https?:/i.test(childUrl);
        const isWs = childUrl !== undefined && /^wss?:/i.test(childUrl);
        // A gated child answers unsigned requests 403, so its http and ws endpoints both go
        // through a signing proxy, whatever the capture setting.
        const gated = entry.inboundSigV4 !== undefined && (isHttp || isWs);
        if (childUrl && ((spec.capturesHttp && captureRequests && isHttp) || gated)) {
          const upstream = isWs ? wsToHttpOrigin(childUrl) : childUrl;
          try {
            // Store the pending proxy before awaiting so a duplicate ready line reuses it.
            let pending = entry.proxies.get(upstream);
            if (pending === undefined) {
              const signer = signerFor(entry);
              pending = proxyFactory({
                bus: config.bus,
                target: req.targetId,
                kind: req.kind,
                upstream,
                ...(signer && { signer }),
              });
              entry.proxies.set(upstream, pending);
            }
            const proxy = await pending;
            endpoint = isWs ? httpToWsEndpoint(proxy.url, childUrl) : proxy.url;
          } catch {
            entry.proxies.delete(upstream);
            // The direct URL is posted to with no proxy, so loopback-check it again
            // (startStudioProxy may have thrown for that reason).
            const direct = normalizeLocalUpstream(childUrl);
            if (direct === undefined) {
              const msg = refuseForeignEndpoint(childUrl, 'ready line');
              failServe(msg);
              return;
            }
            endpoint = direct;
          }
        }
        if (entry.stopping || (settled && !entries.has(req.targetId))) {
          await closeProxies(entry);
          return;
        }
        if (endpoint && !entry.endpoints.includes(endpoint)) entry.endpoints.push(endpoint);
        if (settled) emitServe(entry);
        else becomeRunning();
      };

      streamLines(child.stdout, (line) => {
        const parsed = classifyChildLine(line);
        if (!parsed.diagnostic) {
          // Stop matching readyRe once settled (except repeating kinds); extraEndpointRe and the
          // ecs publish banner must stay live.
          const gate = INBOUND_SIGV4_LINE_RE.exec(parsed.text);
          if (gate && req.kind === 'agentcore-ws') {
            entry.inboundSigV4 = { service: gate[1]!, region: gate[2]! };
          }
          const m = spec.readyRepeats || !settled ? spec.readyRe.exec(parsed.text) : null;
          if (m) void onReady(m[1]);
          if (spec.extraEndpointRe) {
            const me = spec.extraEndpointRe.exec(parsed.text);
            if (me) void onReady(me[1]);
          }
          if (req.kind === 'ecs' && entry.hostUrl === undefined) {
            const endpoint = parsePublishedHostEndpoint(parsed.untagged);
            if (endpoint) {
              const local = normalizeLocalUpstream(endpoint);
              if (local === undefined) {
                refuseForeignEndpoint(endpoint, 'published replica endpoint');
              } else {
                entry.hostUrl = local;
                if (entry.status === 'running') emitServe(entry);
              }
            }
          }
        }
        emitLog(config.bus, clock, req.targetId, line, 'stdout');
      });
      streamLines(child.stderr, (line) => {
        emitLog(config.bus, clock, req.targetId, line, 'stderr');
      });

      child.on('error', (err) => {
        if (settled) {
          entry.status = 'error';
          emitServe(entry, err.message);
          void closeProxies(entry);
          entries.delete(req.targetId);
          return;
        }
        settled = true;
        clearTimeoutFn(timer);
        entry.status = 'error';
        emitServe(entry, err.message);
        void closeProxies(entry);
        entries.delete(req.targetId);
        reject(err);
      });

      child.on('close', (code) => {
        if (!settled) {
          settled = true;
          clearTimeoutFn(timer);
          if (entry.stopping) {
            reject(
              new Error(
                `${displayStackName(req.targetId)} was stopped before it finished starting.`
              )
            );
            return;
          }
          entry.status = 'error';
          const msg = `Server exited before listening (code ${code ?? 'null'}).`;
          emitServe(entry, msg);
          void closeProxies(entry);
          entries.delete(req.targetId);
          reject(new Error(msg));
          return;
        }
        const tracked = entries.get(req.targetId);
        if (tracked === entry && entry.status === 'running') {
          entry.status = 'stopped';
          emitServe(entry, `Server process exited (code ${code ?? 'null'}).`);
          void closeProxies(entry);
          entries.delete(req.targetId);
        }
      });
    });
  }

  async function stop(req: StudioStopRequest): Promise<void> {
    const entry = entries.get(req.targetId);
    if (!entry) {
      throw new Error(`${displayStackName(req.targetId)} is not running.`);
    }
    entry.stopping = true;
    entries.delete(req.targetId);
    await Promise.all([
      closeProxies(entry),
      stopChild(entry.child, stopGraceMs, setTimeoutFn, clearTimeoutFn),
    ]);
    entry.status = 'stopped';
    emitServe(entry);
  }

  function list(): StudioServeState[] {
    return [...entries.values()].map(publicState);
  }

  async function stopAll(): Promise<void> {
    const targets = [...entries.keys()];
    await Promise.all(targets.map((targetId) => stop({ targetId }).catch(() => undefined)));
  }

  return { start, stop, list, stopAll };
}

function emitLog(
  bus: StudioEventBus,
  clock: () => number,
  target: string,
  line: string,
  stream: 'stdout' | 'stderr'
): void {
  bus.emit('log', { ts: clock(), containerId: target, target, line, stream });
}

function streamLines(stream: NodeJS.ReadableStream, onLine: (line: string) => void): void {
  let buf = '';
  stream.on('data', (chunk: string) => {
    buf += chunk;
    let nl = buf.indexOf('\n');
    while (nl !== -1) {
      const line = buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
      if (line.length > 0) onLine(line);
      nl = buf.indexOf('\n');
    }
  });
  stream.on('end', () => {
    const line = buf.replace(/\r$/, '');
    if (line.length > 0) onLine(line);
    buf = '';
  });
}

function stopChild(
  child: ChildProcessWithoutNullStreams,
  graceMs: number,
  setTimeoutFn: typeof setTimeout,
  clearTimeoutFn: typeof clearTimeout
): Promise<void> {
  return new Promise<void>((resolve) => {
    let done = false;
    let kill: ReturnType<typeof setTimeout> | undefined;
    const finish = (): void => {
      if (done) return;
      done = true;
      if (kill) clearTimeoutFn(kill);
      resolve();
    };
    // Attach `close` before the exited check, or an exit in between leaves the promise pending.
    child.once('close', finish);
    if (child.exitCode !== null || child.signalCode !== null) {
      finish();
      return;
    }
    kill = setTimeoutFn(() => {
      if (!done) child.kill('SIGKILL');
    }, graceMs);
    kill.unref?.();
    child.kill('SIGTERM');
  });
}

/** `ws://h:p/ws` → `http://h:p`. */
function wsToHttpOrigin(wsUrl: string): string {
  const u = new URL(wsUrl);
  return `${u.protocol === 'wss:' ? 'https:' : 'http:'}//${u.host}`;
}

/** The proxy's `http://h:p` with the child's ws path: `ws://h:p/ws`. */
function httpToWsEndpoint(proxyUrl: string, wsUrl: string): string {
  const p = new URL(proxyUrl);
  const w = new URL(wsUrl);
  return `ws://${p.host}${w.pathname}${w.search}`;
}

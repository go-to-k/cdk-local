import { request } from 'http';
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { getDockerCmd } from '../utils/docker-cmd.js';
import { CdkLocalError } from '../utils/error-handler.js';
import { displayToolOutput } from '../utils/ident-display.js';
import { formatAuthority } from '../utils/url-authority.js';
import { runDetached } from './docker-runner.js';
import type { WebFunctionArtifact } from './web-function-artifact.js';
import type { WebFunctionRuntimeSpec } from './web-function-runtime.js';

const execFileAsync = promisify(execFile);

export const WEB_FUNCTION_CONTAINER_PORT = 8080;

export const READY_FAILURE_LOG_LINES = 20;

export const MAX_PROBE_TIMEOUT_MS = 10_000;

export interface WebFunctionContainerPlan {
  image: string;
  mounts: { hostPath: string; containerPath: string; readOnly: boolean }[];
  entryPoint: string[];
  cmd: string[];
  workingDir: string | undefined;
  label: string;
}

export function planWebFunctionContainer(
  artifact: WebFunctionArtifact,
  spec: WebFunctionRuntimeSpec,
  env: Readonly<Record<string, string>>,
  deps?: { fileExists?: (path: string) => boolean }
): WebFunctionContainerPlan {
  if (artifact.kind !== 'zip') {
    throw new CdkLocalError(
      `A container-image web function source is not supported yet; only a zip bundle from ` +
        `CodeConfig.S3Object runs locally.`,
      'LOCAL_START_WEB_FUNCTION_UNSUPPORTED_ARTIFACT'
    );
  }
  const start = spec.buildStart(env, artifact.codeDir, deps);
  return {
    image: spec.baseImage,
    mounts: [{ hostPath: artifact.codeDir, containerPath: spec.codeMountPath, readOnly: true }],
    entryPoint: start.entryPoint,
    cmd: start.cmd,
    workingDir: spec.codeMountPath,
    label: start.label,
  };
}

export interface StartWebFunctionContainerOptions {
  plan: WebFunctionContainerPlan;
  env: Record<string, string>;
  sensitiveEnvKeys: ReadonlySet<string>;
  host: string;
  hostPort: number;
  platform: string;
  /** Keep the `cdkl-` prefix: the orphan sweep finds containers by it. */
  name: string;
}

/** No `--rm`, so boot-crash logs survive; the caller must remove the container in teardown. */
export async function startWebFunctionContainer(
  opts: StartWebFunctionContainerOptions
): Promise<string> {
  const { plan } = opts;
  return runDetached({
    image: plan.image,
    mounts: plan.mounts,
    env: opts.env,
    ...(opts.sensitiveEnvKeys.size > 0 && { sensitiveEnvKeys: opts.sensitiveEnvKeys }),
    entryPoint: plan.entryPoint,
    cmd: plan.cmd,
    ...(plan.workingDir !== undefined && { workingDir: plan.workingDir }),
    hostPort: opts.hostPort,
    containerPort: WEB_FUNCTION_CONTAINER_PORT,
    host: opts.host,
    platform: opts.platform,
    name: opts.name,
    autoRemove: false,
  });
}

export class RecentOutput {
  private lines: string[] = [];
  private partial = '';
  private readonly max: number;
  constructor(max: number = READY_FAILURE_LOG_LINES) {
    this.max = max;
  }

  push(chunk: Buffer | string): void {
    const text = this.partial + chunk.toString();
    const parts = text.split('\n');
    this.partial = parts.pop() ?? '';
    for (const line of parts) this.add(line);
    if (this.partial.length > 4096) {
      this.add(this.partial);
      this.partial = '';
    }
  }

  tail(): string[] {
    return this.partial.length > 0 ? [...this.lines, this.partial].slice(-this.max) : this.lines;
  }

  private add(line: string): void {
    this.lines.push(line.replace(/\r$/, ''));
    if (this.lines.length > this.max) this.lines.shift();
  }
}

export type ProbeOutcome = 'answered' | 'refused' | 'timeout';

export interface WebFunctionReadyDeps {
  probe: (host: string, port: number, timeoutMs: number) => Promise<ProbeOutcome>;
  isRunning: (containerId: string) => Promise<boolean>;
  fetchLogs: (containerId: string, lines: number) => Promise<string[]>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

/**
 * Probe with HTTP, not TCP: Docker's port forwarder accepts connections before the container
 * listens.
 */
export async function waitForWebFunctionReady(
  args: {
    containerId: string;
    host: string;
    port: number;
    timeoutMs: number;
    recent: RecentOutput;
    label: string;
  },
  deps: WebFunctionReadyDeps = defaultReadyDeps
): Promise<void> {
  const deadline = deps.now() + args.timeoutMs;
  let attempt = 0;
  let last: ProbeOutcome = 'refused';
  while (deps.now() < deadline) {
    const remaining = Math.max(1, deadline - deps.now());
    last = await deps.probe(args.host, args.port, Math.min(remaining, MAX_PROBE_TIMEOUT_MS));
    if (last === 'answered') return;
    attempt++;
    if (attempt % 4 === 0 && !(await deps.isRunning(args.containerId))) {
      throw await containerFailure(
        `The web function container exited before its server listened on ` +
          `AWS_LAMBDA_HTTP_ENDPOINT (started ${args.label}).`,
        args.containerId,
        args.recent,
        deps.fetchLogs
      );
    }
    if (last === 'refused') await deps.sleep(250);
  }
  const authority = formatAuthority(args.host, args.port);
  throw await containerFailure(
    last === 'timeout'
      ? `The web function server on ${authority} accepted the connection but did not answer ` +
          `GET / within ${args.timeoutMs}ms — it is listening but slow to respond. Raise ` +
          `--timeout, or make / answer sooner (started ${args.label}).`
      : `The web function server never accepted an HTTP connection on ${authority} within ` +
          `${args.timeoutMs}ms. It must listen on the host:port given in ` +
          `AWS_LAMBDA_HTTP_ENDPOINT (started ${args.label}).`,
    args.containerId,
    args.recent,
    deps.fetchLogs
  );
}

export async function containerFailure(
  message: string,
  containerId: string,
  recent: RecentOutput,
  fetchLogs: WebFunctionReadyDeps['fetchLogs'] = readContainerLogTail,
  code:
    | 'LOCAL_START_WEB_FUNCTION_NOT_READY'
    | 'LOCAL_START_WEB_FUNCTION_EXITED' = 'LOCAL_START_WEB_FUNCTION_NOT_READY'
): Promise<CdkLocalError> {
  let lines: string[] = [];
  try {
    lines = await fetchLogs(containerId, READY_FAILURE_LOG_LINES);
  } catch {
    lines = [];
  }
  if (lines.length === 0) lines = recent.tail();
  const detail =
    lines.length > 0
      ? ` Last ${lines.length} line(s) of container output:\n${lines
          .map((l) => `  ${displayToolOutput(l)}`)
          .join('\n')}`
      : ' The container printed nothing.';
  return new CdkLocalError(`${message}${detail}`, code);
}

/** stop() ends the watch without resolving `exited`. */
export function watchContainerExit(containerId: string): {
  exited: Promise<number | undefined>;
  stop: () => void;
} {
  let stopped = false;
  const proc = spawn(getDockerCmd(), ['wait', containerId], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  let out = '';
  proc.stdout?.on('data', (c: Buffer) => (out += c.toString()));
  const exited = new Promise<number | undefined>((resolveExit) => {
    const done = (): void => {
      if (stopped) return;
      const code = Number.parseInt(out.trim(), 10);
      resolveExit(Number.isNaN(code) ? undefined : code);
    };
    proc.on('close', done);
    proc.on('error', done);
  });
  return {
    exited,
    stop: () => {
      stopped = true;
      if (!proc.killed) proc.kill('SIGTERM');
    },
  };
}

/**
 * The socket timeout also covers connect: without a `connect` event, report `refused`, not
 * `timeout`.
 */
export function probeHttp(host: string, port: number, timeoutMs: number): Promise<ProbeOutcome> {
  return new Promise((resolveProbe) => {
    let timedOut = false;
    let connected = false;
    const req = request(
      {
        host,
        port,
        path: '/',
        method: 'GET',
        timeout: timeoutMs,
        headers: { connection: 'close' },
      },
      (res) => {
        res.resume();
        resolveProbe('answered');
      }
    );
    req.on('socket', (socket) => {
      socket.once('connect', () => {
        connected = true;
      });
    });
    req.on('timeout', () => {
      timedOut = true;
      req.destroy();
    });
    req.on('error', () => resolveProbe(timedOut && connected ? 'timeout' : 'refused'));
    req.end();
  });
}

async function containerIsRunning(containerId: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync(getDockerCmd(), [
      'inspect',
      '-f',
      '{{.State.Running}}',
      containerId,
    ]);
    return stdout.trim() === 'true';
  } catch {
    return false;
  }
}

export function readContainerLogTail(
  containerId: string,
  lines: number,
  spawnFn: typeof spawn = spawn
): Promise<string[]> {
  return new Promise((resolveLogs, rejectLogs) => {
    const proc = spawnFn(getDockerCmd(), ['logs', '--tail', String(lines), containerId], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    const take = (c: Buffer): void => {
      if (size > 4 * 1024 * 1024) return;
      chunks.push(c);
      size += c.length;
    };
    proc.stdout?.on('data', take);
    proc.stderr?.on('data', take);
    proc.on('error', rejectLogs);
    proc.on('close', (code) => {
      if (code !== 0) {
        rejectLogs(new Error(`docker logs exited ${code}`));
        return;
      }
      resolveLogs(
        Buffer.concat(chunks)
          .toString()
          .split('\n')
          .map((l) => l.replace(/\r$/, ''))
          .filter((l) => l.length > 0)
          .slice(-lines)
      );
    });
  });
}

const defaultReadyDeps: WebFunctionReadyDeps = {
  probe: probeHttp,
  isRunning: containerIsRunning,
  fetchLogs: readContainerLogTail,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => Date.now(),
};

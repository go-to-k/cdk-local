import { flattenToOneLine } from './credential-error.js';
import { noImplicitEcrPullArgs } from '../utils/docker-registry-config.js';
import { redactDockerArgvValues, describeExitWithoutArgv } from '../utils/docker-argv-redaction.js';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import {
  finchSecretArgvRefusal,
  getDockerCmd,
  isDockerClientEnvKey,
  isMalformedEnvKey,
  runDockerForeground,
  runDockerStreaming,
  warnFinchArgvExposure,
} from '../utils/docker-cmd.js';
import { dockerImageOperand } from '../utils/docker-image-operand.js';
import { displayUntrustedValue } from '../utils/assembly-path.js';
import { signalExitCode } from '../utils/shutdown-signal.js';
import { displayIdent, displayToolOutput } from '../utils/ident-display.js';
import { getLogger } from '../utils/logger.js';
import { defineOwnKey } from '../utils/own-keys.js';
import { warnIfEmulatedPlatform } from './docker-image-builder.js';
import { getEmbedConfig } from './embed-config.js';
import { envVarsExpandedKeys } from './env-resolver.js';
import {
  awaitLoopbackForwarderStatus,
  buildNamespaceOwnerForwarderDockerArgs,
  describeForwarderFailure,
  ensureForwarderImage,
  newLoopbackForwarderName,
  startLoopbackForwarder,
  type LoopbackForwarderNamespace,
  type LoopbackForwarderResult,
} from './loopback-forwarder.js';
import {
  workloadGetsEmulatorKeysOnly,
  applyWorkloadAwsWiringToEnv,
  awsEmulatorSqsHostBlocks,
  effectiveLoopbackPorts,
  loopbackForwarderPlan,
  getActiveWorkloadAwsWiring,
  resolveHostDefaultCredentials,
} from './workload-aws-wiring.js';
import { repointLocalSqsQueueUrlsInEnv, sqsEmulatorOriginOf } from './aws-emulator-sqs-routing.js';
import type { WorkloadAwsWiring } from './workload-aws-wiring.js';

const execFileAsync = promisify(execFile);

export class DockerRunnerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DockerRunnerError';
    Object.setPrototypeOf(this, DockerRunnerError.prototype);
  }
}

export interface DockerRunOptions {
  image: string;
  mounts: { hostPath: string; containerPath: string; readOnly?: boolean }[];
  /**
   * Docker rejects duplicate mount targets: each `containerPath` must be unique across `mounts`
   * and `extraMounts`.
   */
  extraMounts?: { hostPath: string; containerPath: string; readOnly?: boolean }[];
  env: Record<string, string>;
  sensitiveEnvKeys?: ReadonlySet<string>;
  cmd: string[];
  hostPort: number;
  containerPort?: number;
  host?: string;
  debugPort?: number;
  platform?: string;
  entryPoint?: string[];
  workingDir?: string;
  name?: string;
  network?: string;
  tmpfs?: { target: string; sizeMb: number };
  extraHosts?: { host: string; ip: string }[];
  extraPorts?: { hostPort: number; containerPort: number }[];
  autoRemove?: boolean;
}

export async function pullImage(
  image: string,
  skipPull: boolean,
  platform?: string
): Promise<void> {
  const logger = getLogger().child('docker');
  if (skipPull) {
    logger.debug(`Skipping docker pull for ${displayIdent(image)} (--no-pull)`);
    return;
  }
  const pullArgs = [
    'pull',
    ...(platform ? ['--platform', platform] : []),
    dockerImageOperand(image),
  ];
  if (getLogger().getLevel() === 'debug') {
    logger.info(
      `Pulling ${displayIdent(image)}${platform ? ` (${displayIdent(platform)})` : ''}...`
    );
    try {
      await runDockerForeground(pullArgs);
    } catch (err) {
      const e = err as Error;
      throw new DockerRunnerError(`docker pull ${displayIdent(image)} failed: ${e.message}`);
    }
    return;
  }
  logger.debug(`Pulling ${displayIdent(image)} (silent — pass --verbose to stream progress)`);
  try {
    await runDockerStreaming(pullArgs, {
      streamLive: false,
      progressLabel: `Pulling ${displayIdent(image)}`,
    });
  } catch (err) {
    const e = err as {
      exitCode?: number | null;
      stderr?: string;
      stdout?: string;
      message?: string;
    };
    // No `exitCode` means the spawn itself failed (e.g. docker binary missing), not the pull.
    if (e.exitCode === undefined || e.exitCode === null) {
      throw new DockerRunnerError(
        `docker pull ${displayIdent(image)} failed: ${displayToolOutput(e.message ?? String(err))}`
      );
    }
    const detail = e.stderr?.trim() || e.stdout?.trim() || '(no output)';
    throw new DockerRunnerError(
      `docker pull ${displayIdent(image)} exited with code ${e.exitCode}: ${displayToolOutput(detail)}`
    );
  }
}

export async function runDetached(opts: DockerRunOptions): Promise<string> {
  const wiring = getActiveWorkloadAwsWiring();
  if (!wiring) return runDetachedContainer(opts);
  const wired = await withWorkloadAwsWiring(opts, wiring);
  if (
    opts.network === 'host' &&
    wiring.mixed &&
    effectiveLoopbackPorts(wired.env, wiring).includes(wiring.mixed.resignPort)
  ) {
    throw new DockerRunnerError(
      'AWS Emulator mixed mode (a "real-aws" exception in --env-vars) needs the re-signing sidecar, which cannot ' +
        'run on the host network. Drop the host network for this workload, or use --aws-emulator without a ' +
        '"real-aws" exception.'
    );
  }
  const ports = opts.network === 'host' ? [] : effectiveLoopbackPorts(wired.env, wiring);
  // Pull the forwarder image before the workload starts, so the forwarder is up right after it.
  if (ports.length > 0) await prepareLoopbackForwarder(wiring);
  const id = await runDetachedContainer(wired);
  await attachLoopbackForwarder(id, wiring, ports);
  return id;
}

export async function withWorkloadAwsWiring(
  opts: DockerRunOptions,
  wiring: WorkloadAwsWiring
): Promise<DockerRunOptions> {
  const defaults =
    wiring.mode === 'forward' && !opts.env['AWS_ACCESS_KEY_ID']
      ? await resolveHostDefaultCredentials()
      : undefined;
  const env = applyWorkloadAwsWiringToEnv(opts.env, wiring, defaults);
  if (
    opts.network === 'host' &&
    wiring.sidecar?.passthrough &&
    env['AWS_ENDPOINT_URL_SQS'] === wiring.sidecar.endpoint
  ) {
    delete env['AWS_ENDPOINT_URL_SQS'];
    const emulator = sqsEmulatorOriginOf(env);
    if (emulator) repointLocalSqsQueueUrlsInEnv(env, wiring.sidecar.endpoint, emulator);
  }
  const sqsBlocks = awsEmulatorSqsHostBlocks(env, wiring);
  const extraHosts =
    sqsBlocks.length > 0 ? [...(opts.extraHosts ?? []), ...sqsBlocks] : opts.extraHosts;
  const credsPath = `${getEmbedConfig().awsBindMountPath}/credentials`;
  const emulatorOnly = workloadGetsEmulatorKeysOnly(opts.env, wiring);
  const extra = (opts.extraMounts ?? []).filter(
    (m) => !emulatorOnly || m.containerPath !== credsPath
  );
  const taken = new Set([...opts.mounts, ...extra].map((m) => m.containerPath));
  for (const m of wiring.mounts) {
    if (!taken.has(m.containerPath)) extra.push({ ...m, readOnly: true });
  }
  return { ...opts, env, extraMounts: extra, ...(extraHosts ? { extraHosts } : {}) };
}

export async function prepareLoopbackForwarder(wiring: WorkloadAwsWiring): Promise<void> {
  try {
    await ensureForwarderImage(wiring.skipPull === true);
  } catch (err) {
    if (wiring.mode === 'emulator' || wiring.mixed) {
      throw new DockerRunnerError(
        `--aws-emulator: the loopback forwarder image could not be pulled: ${(err as Error).message}`
      );
    }
  }
}

const warnedForwarderPorts = new Set<string>();

function warnForwarderOnce(key: string, message: string): void {
  if (warnedForwarderPorts.has(key)) return;
  warnedForwarderPorts.add(key);
  getLogger().warn(message);
}

async function isContainerRunning(containerId: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync(getDockerCmd(), [
      'inspect',
      '-f',
      '{{.State.Running}}',
      containerId,
    ]);
    return stdout.trim() === 'true';
  } catch (err) {
    return !/no such (object|container)/i.test((err as { stderr?: string }).stderr ?? '');
  }
}

const signalGuarded = new Map<string, number>();
let signalListeners: { signal: 'SIGINT' | 'SIGTERM'; listener: () => void }[] = [];

/**
 * Removal on signal must be synchronous (`docker rm -f`) to finish before another listener's async
 * shutdown exits.
 */
async function removeOnSignalWhile<T>(
  containers: readonly string[],
  fn: () => Promise<T>
): Promise<T> {
  // Use one listener per signal process-wide: concurrent attaches would each think another
  // listener handles the exit.
  if (signalListeners.length === 0) {
    signalListeners = (['SIGINT', 'SIGTERM'] as const).map((signal) => {
      const listener = (): void => {
        const names = [...signalGuarded.keys()];
        if (names.length > 0) {
          try {
            execFileSync(getDockerCmd(), ['rm', '-f', ...names], {
              stdio: 'ignore',
              timeout: 15_000,
            });
          } catch {
            // Best effort: the container may already be gone.
          }
        }
        if (process.listenerCount(signal) === 1) process.exit(signalExitCode(signal));
      };
      process.on(signal, listener);
      return { signal, listener };
    });
  }
  for (const c of containers) signalGuarded.set(c, (signalGuarded.get(c) ?? 0) + 1);
  try {
    return await fn();
  } finally {
    for (const c of containers) {
      const n = (signalGuarded.get(c) ?? 1) - 1;
      if (n > 0) signalGuarded.set(c, n);
      else signalGuarded.delete(c);
    }
    if (signalGuarded.size === 0) {
      for (const { signal, listener } of signalListeners) process.off(signal, listener);
      signalListeners = [];
    }
  }
}

const forwardedPortsByContainer = new Map<string, readonly number[]>();

export async function attachLoopbackForwarder(
  containerId: string,
  wiring: WorkloadAwsWiring,
  ports: readonly number[] = forwardedPortsByContainer.get(containerId) ?? wiring.loopbackPorts
): Promise<void> {
  if (samePorts(ports, wiring.loopbackPorts)) forwardedPortsByContainer.delete(containerId);
  else forwardedPortsByContainer.set(containerId, ports);
  if (ports.length === 0) return;
  const plan = loopbackForwarderPlan(wiring, ports);
  const fatal = forwarderFailureIsFatal(wiring, plan);
  const label = forwarderEndpointLabel(wiring);
  const forwarderName = newLoopbackForwarderName();
  let result;
  try {
    result = await removeOnSignalWhile([containerId, forwarderName], () =>
      startLoopbackForwarder({
        workloadContainer: containerId,
        ports: plan.ports,
        probe: wiring.probeHealth ? 'health' : 'tcp',
        name: forwarderName,
        ...(wiring.skipPull ? { skipPull: true } : {}),
        ...(wiring.caHostPath ? { caHostPath: wiring.caHostPath } : {}),
        ...(plan.resignConfigHostPath ? { resignConfigHostPath: plan.resignConfigHostPath } : {}),
      })
    );
  } catch (err) {
    if (!(await isContainerRunning(containerId))) return;
    const message = `${label}: ${(err as Error).message}`;
    if (fatal) {
      await removeContainer(containerId);
      throw new DockerRunnerError(message);
    }
    warnForwarderOnce('start', message);
    return;
  }
  if (result.ok) return;
  const message = describeForwarderFailure(result, label);
  if (fatal) {
    await removeContainer(containerId);
    throw new DockerRunnerError(message);
  }
  warnForwarderOnce(String(result.failedPort ?? 0), message);
}

/**
 * Remove the forwarder after the workload: it shares no pid namespace, so it outlives the
 * workload.
 */
export async function startNamespaceOwnerForwarder(opts: {
  name: string;
  namespace: LoopbackForwarderNamespace;
  ports: readonly number[];
  wiring: WorkloadAwsWiring;
  workloadLabel: string;
}): Promise<string | undefined> {
  const { name, wiring } = opts;
  const label = forwarderEndpointLabel(wiring);
  const plan = loopbackForwarderPlan(wiring, opts.ports);
  const fatal = forwarderFailureIsFatal(wiring, plan);
  await prepareLoopbackForwarder(wiring);
  const args = buildNamespaceOwnerForwarderDockerArgs({
    name,
    namespace: opts.namespace,
    ports: plan.ports,
    probe: wiring.probeHealth ? 'health' : 'tcp',
    ...(wiring.skipPull ? { skipPull: true } : {}),
    ...(wiring.caHostPath ? { caHostPath: wiring.caHostPath } : {}),
    ...(plan.resignConfigHostPath ? { resignConfigHostPath: plan.resignConfigHostPath } : {}),
  });
  getLogger()
    .child('docker')
    .debug(`Starting loopback forwarder ${name} for ports ${opts.ports.join(',')}`);
  const fail = async (key: string, message: string, remove = true): Promise<undefined> => {
    if (remove) await removeContainer(name);
    if (fatal) throw new DockerRunnerError(message);
    warnForwarderOnce(key, message);
    return undefined;
  };
  return removeOnSignalWhile([name], async () => {
    let id: string;
    try {
      id = (await execFileAsync(getDockerCmd(), args)).stdout.trim();
    } catch (error) {
      // A failed `run -d` can still have created the container, so `fail` must remove it, except
      // on a name conflict.
      const err = error as { stderr?: string };
      // On a name conflict another run owns the container: never remove it.
      const conflict = /is already (?:in use|used) by|Conflict\. The container name/.test(
        err.stderr ?? ''
      );
      return fail(
        'start',
        `${label}: could not start the loopback forwarder for ${opts.workloadLabel} ` +
          `(it holds the ${opts.workloadLabel}'s network aliases and published ports): ` +
          displayToolOutput(err.stderr?.trim() || describeExitWithoutArgv(error)),
        !conflict
      );
    }
    let result: LoopbackForwarderResult;
    try {
      result = await awaitLoopbackForwarderStatus(name);
    } catch (err) {
      return fail('start', `${label}: ${(err as Error).message}`);
    }
    if (result.ok) return id || name;
    return fail(String(result.failedPort ?? 0), describeForwarderFailure(result, label));
  });
}

export function rememberForwardedPorts(
  containerId: string,
  wiring: WorkloadAwsWiring,
  ports: readonly number[]
): void {
  if (samePorts(ports, wiring.loopbackPorts)) forwardedPortsByContainer.delete(containerId);
  else forwardedPortsByContainer.set(containerId, ports);
}

function forwarderEndpointLabel(wiring: WorkloadAwsWiring): string {
  if (wiring.mode === 'emulator') return `--aws-emulator ${wiring.emulatorEndpoint?.url ?? ''}`;
  if (wiring.mixed) return `--aws-emulator ${wiring.mixed.emulatorEndpoint.url} (mixed mode)`;
  return 'The AWS endpoint override (AWS_ENDPOINT_URL*)';
}

function forwarderFailureIsFatal(
  wiring: WorkloadAwsWiring,
  plan: { resignConfigHostPath?: string }
): boolean {
  return wiring.mode === 'emulator' || plan.resignConfigHostPath !== undefined;
}

function samePorts(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((p) => b.includes(p));
}

async function runDetachedContainer(opts: DockerRunOptions): Promise<string> {
  const args: string[] = ['run', '-d'];
  if (opts.autoRemove !== false) args.push('--rm');

  if (opts.name) {
    args.push('--name', opts.name);
  }
  if (opts.network) {
    args.push('--network', opts.network);
  }
  if (opts.platform) {
    args.push('--platform', opts.platform);
    warnIfEmulatedPlatform(opts.platform, opts.name ? { label: opts.name } : {});
  }
  if (opts.extraHosts) {
    for (const entry of opts.extraHosts) {
      args.push('--add-host', `${entry.host}:${entry.ip}`);
    }
  }

  const host = opts.host ?? '127.0.0.1';
  args.push('-p', `${host}:${opts.hostPort}:${opts.containerPort ?? 8080}`);
  if (opts.debugPort !== undefined) {
    args.push('-p', `${host}:${opts.debugPort}:${opts.debugPort}`);
  }
  for (const extra of opts.extraPorts ?? []) {
    args.push('-p', `${host}:${extra.hostPort}:${extra.containerPort}`);
  }

  for (const mount of opts.mounts) {
    const ro = mount.readOnly ? ':ro' : '';
    args.push('-v', `${mount.hostPath}:${mount.containerPath}${ro}`);
  }
  if (opts.extraMounts) {
    for (const mount of opts.extraMounts) {
      const ro = mount.readOnly ? ':ro' : '';
      args.push('-v', `${mount.hostPath}:${mount.containerPath}${ro}`);
    }
  }

  const sensitiveKeys =
    opts.sensitiveEnvKeys && opts.sensitiveEnvKeys.size > 0
      ? new Set<string>([...SENSITIVE_ENV_KEYS, ...opts.sensitiveEnvKeys])
      : SENSITIVE_ENV_KEYS;
  const { passthrough: passthroughEnv, collisions } = appendEnvFlags(args, opts.env, sensitiveKeys);

  if (opts.tmpfs) {
    args.push('--tmpfs', `${opts.tmpfs.target}:rw,size=${opts.tmpfs.sizeMb}m`);
  }

  if (opts.workingDir) {
    args.push('--workdir', opts.workingDir);
  }

  let entryPointTail: string[] = [];
  if (opts.entryPoint && opts.entryPoint.length > 0) {
    args.push('--entrypoint', opts.entryPoint[0]!);
    entryPointTail = opts.entryPoint.slice(1);
  }

  args.push(
    ...noImplicitEcrPullArgs(opts.image),
    dockerImageOperand(opts.image, opts.name ? `Container ${displayIdent(opts.name)}` : undefined),
    ...entryPointTail,
    ...opts.cmd
  );

  const logger = getLogger().child('docker');
  logger.debug(
    `${getDockerCmd()} ${redactDockerArgvValues(args)
      .map((a) => displayUntrustedValue(a))
      .join(' ')}`
  );
  if (collisions.length > 0) {
    logger.warn(
      describeRefusedSensitiveEnvKeys(
        `Container for image ${displayUntrustedValue(opts.image)}`,
        collisions
      )
    );
  }

  // finch's Lima VM puts value-less `-e KEY` values on argv anyway.
  const forwardedKeys = Object.keys(passthroughEnv);
  const expandedKeys = envVarsExpandedKeys();
  const refusal = finchSecretArgvRefusal(
    forwardedKeys.filter((k) => opts.sensitiveEnvKeys?.has(k) || expandedKeys.has(k)),
    { label: 'Container for image', name: opts.image }
  );
  if (refusal !== undefined) throw new DockerRunnerError(refusal);
  warnFinchArgvExposure(forwardedKeys);

  try {
    const { stdout } = await execFileAsync(getDockerCmd(), args, {
      maxBuffer: 10 * 1024 * 1024,
      ...execEnvForSecrets(passthroughEnv),
    });
    return stdout.trim();
  } catch (error) {
    const err = error as { stderr?: string; message?: string };
    // Never use `err.message`: execFile puts the whole argv, env values included, into it.
    throw new DockerRunnerError(
      `docker run failed: ${displayToolOutput(err.stderr?.trim() || describeExitWithoutArgv(error))}`
    );
  }
}

/**
 * studio matches ready banners at column 0, so it prefixes container output; keep in sync with
 * `studio-serve-manager`.
 */
export const PREFIX_CONTAINER_OUTPUT_ENV = 'CDKL_PREFIX_CONTAINER_OUTPUT';

export const MAX_HELD_LINE_CHARS = 64 * 1024;

/**
 * Write each prefixed line in one `write` and hold partial tails; split on `\n` only, as studio's
 * `streamLines` does.
 */
export function createPrefixedLineRelay(
  prefix: string,
  out: Pick<NodeJS.WritableStream, 'write'>
): { push: (chunk: Buffer) => void; flush: () => void } {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  const emit = (text: string): void => {
    let nl = text.indexOf('\n');
    if (nl !== -1) nl += pending.length;
    pending += text;
    while (nl !== -1) {
      out.write(`${prefix}${pending.slice(0, nl + 1)}`);
      pending = pending.slice(nl + 1);
      nl = pending.indexOf('\n');
    }
    while (pending.length >= MAX_HELD_LINE_CHARS) {
      const high = pending.charCodeAt(MAX_HELD_LINE_CHARS - 1);
      const cut = high >= 0xd800 && high <= 0xdbff ? MAX_HELD_LINE_CHARS - 1 : MAX_HELD_LINE_CHARS;
      out.write(`${prefix}${pending.slice(0, cut)}\n`);
      pending = pending.slice(cut);
    }
  };
  return {
    push: (chunk) => emit(decoder.write(chunk)),
    flush: () => {
      emit(decoder.end());
      if (pending.length > 0) {
        out.write(`${prefix}${pending}\n`);
        pending = '';
      }
    },
  };
}

export function streamLogs(
  containerId: string,
  opts: {
    onOutput?: (chunk: Buffer) => void;
    prefix?: string;
  } = {}
): () => void {
  const proc = spawn(getDockerCmd(), ['logs', '-f', containerId], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (opts.onOutput) {
    const tap = opts.onOutput;
    proc.stdout?.on('data', (chunk: Buffer) => tap(chunk));
    proc.stderr?.on('data', (chunk: Buffer) => tap(chunk));
  }
  let flush = (): void => undefined;
  if (opts.prefix !== undefined || process.env[PREFIX_CONTAINER_OUTPUT_ENV] === '1') {
    const tag =
      opts.prefix ?? `[${flattenToOneLine(containerId.slice(0, 12)).replace(/[\]\s]/g, '_')}] `;
    const stdoutRelay = createPrefixedLineRelay(tag, process.stdout);
    const stderrRelay = createPrefixedLineRelay(tag, process.stderr);
    proc.stdout?.on('data', (chunk: Buffer) => stdoutRelay.push(chunk));
    proc.stderr?.on('data', (chunk: Buffer) => stderrRelay.push(chunk));
    flush = (): void => {
      stdoutRelay.flush();
      stderrRelay.flush();
    };
    proc.on('close', () => flush());
  } else {
    proc.stdout?.on('data', (chunk: Buffer) => process.stdout.write(chunk));
    proc.stderr?.on('data', (chunk: Buffer) => process.stderr.write(chunk));
  }
  proc.on('error', () => {
    /** docker errors surface via runDetached / removeContainer */
  });
  return () => {
    flush();
    if (!proc.killed) proc.kill('SIGTERM');
  };
}

export async function removeContainer(containerId: string): Promise<void> {
  if (!containerId) return;
  forwardedPortsByContainer.delete(containerId);
  const logger = getLogger().child('docker');
  try {
    await execFileAsync(getDockerCmd(), ['rm', '-f', containerId]);
    logger.debug(`Removed container ${containerId}`);
  } catch (error) {
    const err = error as { stderr?: string; message?: string };
    logger.debug(
      `docker rm -f ${containerId} failed: ${err.stderr || err.message || String(error)}`
    );
  }
}

export async function ensureDockerAvailable(): Promise<void> {
  const cmd = getDockerCmd();
  try {
    await execFileAsync(cmd, ['version', '--format', '{{.Server.Version}}']);
  } catch (error) {
    const err = error as { code?: string; stderr?: string; message?: string };
    if (err.code === 'ENOENT') {
      throw new DockerRunnerError(
        `${cmd} is not installed or not on PATH. ${getEmbedConfig().cliName} invoke needs Docker (or a compatible CLI specified via CDK_DOCKER) — install it and retry.`
      );
    }
    throw new DockerRunnerError(
      `${cmd} daemon is not reachable: ${err.stderr?.trim() || err.message || String(error)}. ` +
        'Start Docker Desktop / the docker daemon and retry.'
    );
  }
}

export function pickFreePort(): Promise<number> {
  return new Promise<number>((resolvePort, rejectPort) => {
    const server = createServer();
    server.unref();
    server.on('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        rejectPort(new Error('Could not allocate a host port'));
        return;
      }
      const port = address.port;
      server.close(() => resolvePort(port));
    });
  });
}

export const SENSITIVE_ENV_KEYS: ReadonlySet<string> = new Set([
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
]);

/**
 * Sensitive keys that are client-read or malformed get no flag (hijack or host-value leak).
 * Callers must pass `passthrough` in the spawn env.
 */
export function appendEnvFlags(
  args: string[],
  env: Record<string, string>,
  sensitiveKeys: ReadonlySet<string>
): { passthrough: Record<string, string>; collisions: string[] } {
  const passthrough: Record<string, string> = {};
  const collisions: string[] = [];
  const expandedKeys = envVarsExpandedKeys();
  const filledOnArgv: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    const expanded = expandedKeys.has(k) && !isMalformedEnvKey(k) && !isDockerClientEnvKey(k);
    if (sensitiveKeys.has(k) || expanded) {
      if (isMalformedEnvKey(k) || isDockerClientEnvKey(k)) {
        collisions.push(k);
        continue;
      }
      args.push('-e', k);
      // `defineOwnKey` keeps a key named `__proto__` from being dropped.
      defineOwnKey(passthrough, k, v);
    } else {
      args.push('-e', `${k}=${v}`);
      if (expandedKeys.has(k)) filledOnArgv.push(k);
    }
  }
  warnFilledOnArgv(filledOnArgv);
  return { passthrough, collisions };
}

const filledOnArgvWarned = new Set<string>();

export function resetFilledOnArgvWarningsForTest(): void {
  filledOnArgvWarned.clear();
}

function warnFilledOnArgv(keys: readonly string[]): void {
  const fresh = [...new Set(keys)].filter((k) => !filledOnArgvWarned.has(k));
  if (fresh.length === 0) return;
  for (const k of fresh) filledOnArgvWarned.add(k);
  getLogger().warn(
    `--env-vars value(s) ${fresh.map((k) => displayIdent(k)).join(', ')} came from the ` +
      `environment through \${NAME} but are passed on the docker run command line, where other ` +
      `local processes can read them: the name is one the container client reads itself ` +
      `(such as HTTPS_PROXY), or cannot travel without its value. If the value is a secret, give ` +
      `the variable another name.`
  );
}

export function describeRefusedSensitiveEnvKeys(subject: string, keys: readonly string[]): string {
  return (
    `${subject}: sensitive env var(s) ${keys.map(displayUntrustedValue).join(', ')} ` +
    `share a name with a variable the container client reads (docker, or the CDK_DOCKER binary) ` +
    `or have a malformed name (empty, or containing '=' / NUL), and were NOT passed to the ` +
    `container at all (a colliding name would hijack that client; a malformed name cannot form ` +
    `a valid environment variable). Rename the variable if the container needs it.`
  );
}

export function execEnvForSecrets(passthrough: Record<string, string>): {
  env?: NodeJS.ProcessEnv;
} {
  const keys = Object.keys(passthrough).filter(
    (k) => !isMalformedEnvKey(k) && !isDockerClientEnvKey(k)
  );
  if (keys.length === 0) return {};
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of keys) defineOwnKey(env as Record<string, string>, k, passthrough[k]!);
  return { env };
}

export function redactAwsCredentialsInArgs(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const cur = args[i]!;
    const next = args[i + 1];
    if (cur === '-e' && typeof next === 'string') {
      const eqIdx = next.indexOf('=');
      if (eqIdx > 0) {
        const key = next.substring(0, eqIdx);
        if (SENSITIVE_ENV_KEYS.has(key)) {
          out.push('-e', `${key}=***`);
          i++;
          continue;
        }
      }
    }
    out.push(cur);
  }
  return out;
}

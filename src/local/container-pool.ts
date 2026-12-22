import { getLogger } from '../utils/logger.js';
import { pickFreePort, removeContainer, runDetached, streamLogs } from './docker-runner.js';
import { architectureToPlatform } from './docker-image-builder.js';
import type { ResolvedImageLambda, ResolvedZipLambda } from './lambda-resolver.js';
import { waitForRieReady } from './rie-client.js';
import { resolveRuntimeCodeMountPath, resolveRuntimeImage } from './runtime-image.js';
import { getEmbedConfig } from './embed-config.js';
import { createContainerStartGuard } from './container-start-guard.js';
import { displayIdent } from '../utils/ident-display.js';

export interface ContainerHandle {
  logicalId: string;
  containerId: string;
  containerName: string;
  hostPort: number;
  containerHost: string;
  stopLogStream: () => void;
}

interface ContainerPoolEntry {
  logicalId: string;
  warm: ContainerHandle[];
  inUse: Set<ContainerHandle>;
  waitQueue: Array<{ resolve: (h: ContainerHandle) => void; reject: (err: Error) => void }>;
  idleTimer: NodeJS.Timeout | null;
  growthMutex: Promise<void>;
  drainResolvers: Array<() => void>;
}

export type ContainerSpec = ZipContainerSpec | ImageContainerSpec;

interface ContainerSpecBase {
  env: Record<string, string>;
  sensitiveEnvKeys?: ReadonlySet<string>;
  containerHost: string;
  debugPort?: number;
  tmpfs?: { target: string; sizeMb: number };
  extraHosts?: { host: string; ip: string }[];
  profileCredentialsFile?: { hostPath: string; containerPath: string };
}

export interface ZipContainerSpec extends ContainerSpecBase {
  kind: 'zip';
  lambda: ResolvedZipLambda;
  codeDir: string;
  optDir?: string;
}

export interface ImageContainerSpec extends ContainerSpecBase {
  kind: 'image';
  lambda: ResolvedImageLambda;
  image: string;
  platform: string;
  command: string[];
  entryPoint?: string[];
  rieMount?: { hostPath: string; containerPath: string; readOnly: true };
  workingDir?: string;
}

export interface ContainerPoolOptions {
  perLambdaConcurrency: number;
  skipPull?: boolean;
  idleMs?: number;
  streamLogs?: boolean;
}

export interface ContainerPool {
  acquire(logicalId: string): Promise<ContainerHandle>;
  release(handle: ContainerHandle): void;
  dispose(): Promise<void>;
}

const DEFAULT_IDLE_MS = 60_000;
const MAX_PER_LAMBDA_CONCURRENCY = 4;
const MIN_PER_LAMBDA_CONCURRENCY = 1;

export function createContainerPool(
  specs: Map<string, ContainerSpec>,
  options: ContainerPoolOptions
): ContainerPool {
  const logger = getLogger().child('container-pool');
  const concurrencyCap = clampConcurrency(options.perLambdaConcurrency);
  const idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
  const streamingEnabled = options.streamLogs !== false;

  const entries = new Map<string, ContainerPoolEntry>();
  // After dispose(), a late release() must not re-arm timers or repopulate freed entries.
  let disposed = false;

  const inFlightStarts = new Set<Promise<ContainerHandle>>();

  /**
   * A `docker run` still in flight at dispose() must be awaited and removed; inFlightStarts only
   * sees successful starts.
   */
  const startGuard = createContainerStartGuard({ cancelledCode: 'CONTAINER_POOL_DISPOSED' });
  const startedNotReady = new Set<string>();

  for (const logicalId of specs.keys()) {
    entries.set(logicalId, emptyEntry(logicalId));
  }

  function emptyEntry(logicalId: string): ContainerPoolEntry {
    return {
      logicalId,
      warm: [],
      inUse: new Set(),
      waitQueue: [],
      idleTimer: null,
      growthMutex: Promise.resolve(),
      drainResolvers: [],
    };
  }

  async function startOne(spec: ContainerSpec): Promise<ContainerHandle> {
    const hostPort = await pickFreePort();
    const name = `${getEmbedConfig().resourceNamePrefix}-${spec.lambda.logicalId}-${process.pid}-${Math.floor(
      Math.random() * 1_000_000
    )}`;
    logger.debug(
      `Starting container ${name} for ${spec.lambda.logicalId} (kind=${spec.kind}) on ${spec.containerHost}:${hostPort}`
    );

    let containerId: string;
    if (spec.kind === 'zip') {
      // Docker rejects two mounts at `/opt`, so multiple layers must be pre-merged into one
      // directory.
      const optMount = spec.optDir
        ? [{ hostPath: spec.optDir, containerPath: '/opt', readOnly: true }]
        : [];
      const extraMounts = spec.profileCredentialsFile
        ? [
            ...optMount,
            {
              hostPath: spec.profileCredentialsFile.hostPath,
              containerPath: spec.profileCredentialsFile.containerPath,
              readOnly: true,
            },
          ]
        : optMount;
      // provided.al2/al2023 need the code at /var/runtime; other runtimes at /var/task.
      const containerCodePath = resolveRuntimeCodeMountPath(spec.lambda.runtime);
      const image = resolveRuntimeImage(spec.lambda.runtime);
      containerId = await startGuard.run(
        () =>
          runDetached({
            image,
            platform: architectureToPlatform(spec.lambda.architecture),
            mounts: [{ hostPath: spec.codeDir, containerPath: containerCodePath, readOnly: true }],
            extraMounts,
            env: spec.env,
            ...(spec.sensitiveEnvKeys !== undefined && { sensitiveEnvKeys: spec.sensitiveEnvKeys }),
            cmd: [spec.lambda.handler],
            hostPort,
            host: spec.containerHost,
            name,
            ...(spec.debugPort !== undefined && { debugPort: spec.debugPort }),
            ...(spec.tmpfs !== undefined && { tmpfs: spec.tmpfs }),
            ...(spec.extraHosts !== undefined && { extraHosts: spec.extraHosts }),
          }),
        name
      );
    } else {
      containerId = await startGuard.run(
        () =>
          runDetached({
            image: spec.image,
            mounts: [],
            extraMounts: [
              ...(spec.rieMount ? [spec.rieMount] : []),
              ...(spec.profileCredentialsFile
                ? [
                    {
                      hostPath: spec.profileCredentialsFile.hostPath,
                      containerPath: spec.profileCredentialsFile.containerPath,
                      readOnly: true,
                    },
                  ]
                : []),
            ],
            env: spec.env,
            ...(spec.sensitiveEnvKeys !== undefined && { sensitiveEnvKeys: spec.sensitiveEnvKeys }),
            cmd: spec.command,
            hostPort,
            host: spec.containerHost,
            name,
            platform: spec.platform,
            ...(spec.entryPoint !== undefined && { entryPoint: spec.entryPoint }),
            ...(spec.workingDir !== undefined && { workingDir: spec.workingDir }),
            ...(spec.debugPort !== undefined && { debugPort: spec.debugPort }),
            ...(spec.tmpfs !== undefined && { tmpfs: spec.tmpfs }),
            ...(spec.extraHosts !== undefined && { extraHosts: spec.extraHosts }),
          }),
        name
      );
    }
    const stopLogStream = streamingEnabled ? streamLogs(containerId) : (): void => undefined;
    startedNotReady.add(containerId);
    try {
      await waitForRieReady(spec.containerHost, hostPort, 30_000);
    } catch (err) {
      stopLogStream();
      await removeContainer(containerId).catch(() => undefined);
      throw err;
    } finally {
      startedNotReady.delete(containerId);
    }
    return {
      logicalId: spec.lambda.logicalId,
      containerId,
      containerName: name,
      hostPort,
      containerHost: spec.containerHost,
      stopLogStream,
    };
  }

  async function withMutex<T>(entry: ContainerPoolEntry, body: () => Promise<T>): Promise<T> {
    const previous = entry.growthMutex;
    let release!: () => void;
    entry.growthMutex = new Promise<void>((r) => (release = r));
    try {
      await previous;
      return await body();
    } finally {
      release();
    }
  }

  async function tearDown(handle: ContainerHandle): Promise<void> {
    try {
      handle.stopLogStream();
    } catch (err) {
      logger.debug(
        `stopLogStream(${displayIdent(handle.containerName)}) failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    try {
      await removeContainer(handle.containerId);
    } catch (err) {
      logger.warn(
        `Failed to remove container ${handle.containerName}: ${err instanceof Error ? err.message : String(err)}. Continuing cleanup.`
      );
    }
  }

  function poolSize(entry: ContainerPoolEntry): number {
    return entry.warm.length + entry.inUse.size;
  }

  function resetIdleTimer(entry: ContainerPoolEntry): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (entry.warm.length === 0) return;
    entry.idleTimer = setTimeout(() => {
      void gcIdle(entry);
    }, idleMs);
    entry.idleTimer.unref?.();
  }

  async function gcIdle(entry: ContainerPoolEntry): Promise<void> {
    const handles = entry.warm.splice(0, entry.warm.length);
    entry.idleTimer = null;
    if (handles.length === 0) return;
    logger.debug(`Idle GC: tearing down ${handles.length} container(s) for ${entry.logicalId}`);
    await Promise.allSettled(handles.map((h) => tearDown(h)));
  }

  return {
    async acquire(logicalId: string): Promise<ContainerHandle> {
      // Must check: a pre-warm or late request after dispose() must not start a container.
      if (disposed) {
        throw new Error(`Container pool disposed; not starting ${displayIdent(logicalId)}.`);
      }
      const entry = entries.get(logicalId);
      if (!entry) {
        throw new Error(
          `containerPool.acquire: no spec registered for Lambda ${displayIdent(logicalId)}. This is a bug — every reachable route's Lambda should be registered at server boot.`
        );
      }

      if (entry.warm.length > 0) {
        const handle = entry.warm.shift()!;
        entry.inUse.add(handle);
        if (entry.idleTimer) {
          clearTimeout(entry.idleTimer);
          entry.idleTimer = null;
        }
        return handle;
      }

      return await withMutex(entry, async () => {
        if (entry.warm.length > 0) {
          const handle = entry.warm.shift()!;
          entry.inUse.add(handle);
          return handle;
        }

        if (poolSize(entry) < concurrencyCap) {
          const spec = specs.get(logicalId)!;
          const startPromise = startOne(spec);
          inFlightStarts.add(startPromise);
          let handle: ContainerHandle;
          try {
            handle = await startPromise;
          } finally {
            inFlightStarts.delete(startPromise);
          }
          entry.inUse.add(handle);
          return handle;
        }

        return await new Promise<ContainerHandle>((resolveAcquire, rejectAcquire) => {
          entry.waitQueue.push({ resolve: resolveAcquire, reject: rejectAcquire });
        });
      });
    },

    release(handle: ContainerHandle): void {
      const entry = entries.get(handle.logicalId);
      if (!entry) return;
      entry.inUse.delete(handle);

      if (disposed) {
        entry.warm.push(handle);
        if (entry.inUse.size === 0) {
          for (const resolve of entry.drainResolvers.splice(0, entry.drainResolvers.length)) {
            try {
              resolve();
            } catch {
              /** swallow */
            }
          }
        }
        return;
      }

      const waiter = entry.waitQueue.shift();
      if (waiter) {
        entry.inUse.add(handle);
        waiter.resolve(handle);
        return;
      }

      entry.warm.push(handle);
      resetIdleTimer(entry);

      if (entry.inUse.size === 0 && entry.drainResolvers.length > 0) {
        for (const resolve of entry.drainResolvers.splice(0, entry.drainResolvers.length)) {
          try {
            resolve();
          } catch {
            /** swallow */
          }
        }
      }
    },

    async dispose(): Promise<void> {
      if (disposed) {
        logger.debug('Container pool dispose() called more than once; ignoring');
        return;
      }
      disposed = true;
      // stopAll() must run before the first await so no `docker run` can begin afterwards.
      const pendingRuns = startGuard.stopAll();
      logger.debug('Disposing container pool');

      for (const entry of entries.values()) {
        if (entry.idleTimer) {
          clearTimeout(entry.idleTimer);
          entry.idleTimer = null;
        }
        for (const waiter of entry.waitQueue.splice(0, entry.waitQueue.length)) {
          try {
            waiter.reject(
              new Error(`Container pool disposed while ${entry.logicalId} was waiting`)
            );
          } catch {
            /** swallow */
          }
        }
      }

      const drainTimeoutMs = 30_000;
      const drainStart = Date.now();
      const entryDrains: Array<Promise<{ entry: ContainerPoolEntry; timedOut: boolean }>> = [];
      for (const entry of entries.values()) {
        if (entry.inUse.size === 0) continue;
        entryDrains.push(
          new Promise<{ entry: ContainerPoolEntry; timedOut: boolean }>((resolveDrain) => {
            entry.drainResolvers.push(() => resolveDrain({ entry, timedOut: false }));
            const t = setTimeout(() => {
              resolveDrain({ entry, timedOut: true });
            }, drainTimeoutMs);
            t.unref?.();
          })
        );
      }
      if (entryDrains.length > 0) {
        logger.debug(
          `Waiting for ${entryDrains.length} entry/entries' in-flight handle(s) to drain before teardown`
        );
        const drainResults = await Promise.all(entryDrains);
        let anyTimedOut = false;
        for (const r of drainResults) {
          if (r.timedOut) {
            anyTimedOut = true;
            logger.warn(
              `Container pool dispose timed out waiting for ${r.entry.inUse.size} in-flight handle(s) on ${r.entry.logicalId} after ${drainTimeoutMs}ms; tearing down anyway. The verify.sh \`docker rm -f ${getEmbedConfig().resourceNamePrefix}-*\` sweep is the safety net.`
            );
          }
        }
        if (!anyTimedOut) {
          logger.debug(`In-flight drain completed in ${Date.now() - drainStart}ms`);
        }
      }

      const allHandles: ContainerHandle[] = [];
      for (const entry of entries.values()) {
        allHandles.push(...entry.warm.splice(0, entry.warm.length));
        for (const h of entry.inUse) allHandles.push(h);
        entry.inUse.clear();
      }

      const startPromises = [...inFlightStarts];
      if (startPromises.length > 0) {
        logger.debug(
          `Waiting for ${startPromises.length} in-flight container start(s) to settle before teardown`
        );
        const drainTimeoutMs = 5_000;
        const wrapped = startPromises.map((p) =>
          Promise.race([
            p.then((h): { kind: 'ok'; handle: ContainerHandle } => ({ kind: 'ok', handle: h })),
            new Promise<{ kind: 'timeout' }>((r) => {
              const t = setTimeout(() => r({ kind: 'timeout' }), drainTimeoutMs);
              t.unref?.();
            }),
          ]).catch((err: unknown) => {
            logger.debug(
              `In-flight startOne rejected during dispose: ${err instanceof Error ? err.message : String(err)}`
            );
            return { kind: 'rejected' as const };
          })
        );
        const results = await Promise.all(wrapped);
        let timedOut = 0;
        for (const r of results) {
          if (r.kind === 'ok') {
            allHandles.push(r.handle);
          } else if (r.kind === 'timeout') {
            timedOut++;
          }
        }
        if (timedOut > 0) {
          logger.debug(
            `${timedOut} in-flight start(s) still pending after ${drainTimeoutMs}ms; removing them by id once their docker run returns.`
          );
        }
        inFlightStarts.clear();
      }

      const interruptedIds = [...(await pendingRuns), ...startedNotReady];
      startedNotReady.clear();
      await Promise.allSettled([
        ...allHandles.map((h) => tearDown(h)),
        ...interruptedIds.map((id) =>
          removeContainer(id).catch((err: unknown) => {
            logger.warn(
              `Failed to remove container ${id}: ${err instanceof Error ? err.message : String(err)}. Continuing cleanup.`
            );
          })
        ),
      ]);
      entries.clear();
    },
  };
}

function clampConcurrency(input: number): number {
  if (!Number.isFinite(input)) return 2;
  return Math.min(
    MAX_PER_LAMBDA_CONCURRENCY,
    Math.max(MIN_PER_LAMBDA_CONCURRENCY, Math.trunc(input))
  );
}

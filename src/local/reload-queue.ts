export interface ReloadQueue {
  schedule(changedPaths: readonly string[]): void;
  stop(): Promise<void>;
  idle(): Promise<void>;
  readonly stopped: boolean;
}

export interface ReloadQueueOptions {
  run: (changedPaths: readonly string[], signal: AbortSignal) => Promise<void>;
  onError?: (err: unknown) => void;
  onCoalesced?: (pendingPathCount: number) => void;
}

/**
 * Await this before tearing down containers, forwarders or networks. The watcher closes first so
 * nothing new reaches the queue.
 */
export async function stopWatchReloads(args: {
  watcher: { close(): Promise<void> } | undefined;
  queue: ReloadQueue | undefined;
  onWatcherCloseError?: (err: unknown) => void;
}): Promise<void> {
  const closing = args.watcher
    ? args.watcher.close().catch((err: unknown) => args.onWatcherCloseError?.(err))
    : Promise.resolve();
  const draining = args.queue ? args.queue.stop() : Promise.resolve();
  await closing;
  await draining;
}

export function createReloadQueue(options: ReloadQueueOptions): ReloadQueue {
  const abort = new AbortController();
  let stopped = false;
  let current: Promise<void> | undefined;
  let pending: Set<string> | undefined;
  let started = 0;
  let finished = 0;

  const runBatch = async (batch: readonly string[]): Promise<void> => {
    try {
      // The inner async call turns a sync throw from `run` into a rejection, so this always yields
      // before settling.
      await (async () => options.run(batch, abort.signal))();
    } catch (err) {
      try {
        options.onError?.(err);
      } catch {
        /** a throwing onError must not wedge the queue */
      }
    }
  };

  const start = (paths: readonly string[]): void => {
    void (async () => {
      let next: readonly string[] | undefined = paths;
      while (next) {
        started += 1;
        current = runBatch(next);
        await current;
        finished += 1;
        next = !stopped && pending ? [...pending] : undefined;
        pending = undefined;
      }
      current = undefined;
    })();
  };

  const idle = async (): Promise<void> => {
    // Wait only for work in flight or pending now, so constant firings cannot hold this open.
    const target = started + (pending ? 1 : 0);
    while (current && finished < target) await current;
  };

  return {
    schedule(changedPaths) {
      if (stopped) return;
      if (!current) {
        start(changedPaths);
        return;
      }
      const wasPending = pending !== undefined;
      pending ??= new Set<string>();
      for (const p of changedPaths) pending.add(p);
      if (wasPending) options.onCoalesced?.(pending.size);
    },
    async stop() {
      if (!stopped) {
        stopped = true;
        pending = undefined;
        abort.abort();
      }
      await idle();
    },
    idle,
    get stopped() {
      return stopped;
    },
  };
}

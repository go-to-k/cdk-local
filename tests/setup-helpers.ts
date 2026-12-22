/// <reference types="node" />

export interface SignalProcessLike {
  exit: (code?: number) => never;
  prependListener: (signal: string, listener: (...args: unknown[]) => void) => unknown;
  listeners: (signal: string) => Array<(...args: unknown[]) => void>;
  removeListener: (signal: string, listener: (...args: unknown[]) => void) => unknown;
}

export const REAL_EXIT_KEY = '__cdk_local_test_original_exit__';
export const FAST_TERMINATE_KEY = '__cdk_local_test_fast_terminate__';

export const TERMINATE_SIGNALS = ['SIGTERM', 'SIGINT'] as const;

type GlobalsBag = Record<string, unknown>;

/** setupFiles re-run per test file, so capture process.exit only once: later files see the no-op. */
export function resolveRealExit(
  globals: GlobalsBag,
  proc: Pick<SignalProcessLike, 'exit'>
): (code?: number) => never {
  if (typeof globals[REAL_EXIT_KEY] !== 'function') {
    globals[REAL_EXIT_KEY] = proc.exit;
  }
  return globals[REAL_EXIT_KEY] as (code?: number) => never;
}

/**
 * Must be prepended: leftover CLI SIGTERM handlers suppress default termination and stall the
 * worker.
 */
export function installTerminateGuard(
  globals: GlobalsBag,
  proc: SignalProcessLike,
  realExit: (code?: number) => never
): (...args: unknown[]) => void {
  const existing = globals[FAST_TERMINATE_KEY] as ((...args: unknown[]) => void) | undefined;
  if (existing) {
    return existing;
  }

  const fastTerminate = (): void => {
    realExit(0);
  };
  globals[FAST_TERMINATE_KEY] = fastTerminate;
  for (const signal of TERMINATE_SIGNALS) {
    proc.prependListener(signal, fastTerminate);
  }
  return fastTerminate;
}

export function pruneForeignSignalListeners(
  proc: SignalProcessLike,
  keep: (...args: unknown[]) => void
): void {
  for (const signal of TERMINATE_SIGNALS) {
    for (const listener of proc.listeners(signal)) {
      if (listener !== keep) {
        proc.removeListener(signal, listener);
      }
    }
  }
}

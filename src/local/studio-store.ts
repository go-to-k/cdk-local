import {
  StudioEventBus,
  type StudioInvocationEvent,
  type StudioLogEvent,
} from './studio-events.js';

export interface StudioStoreOptions {
  maxInvocations?: number;
  maxLogs?: number;
  bindGraceMs?: number;
}

export interface StudioHistory {
  invocations: StudioInvocationEvent[];
  logs: StudioLogEvent[];
}

export interface StudioLogSearchOptions {
  target?: string;
  limit?: number;
}

export interface StudioStore {
  history: () => StudioHistory;
  searchLogs: (query: string, opts?: StudioLogSearchOptions) => StudioLogEvent[];
  logsForInvocation: (id: string) => StudioLogEvent[];
  invocation: (id: string) => StudioInvocationEvent | undefined;
  dispose: () => void;
}

export function createStudioStore(
  bus: StudioEventBus,
  options: StudioStoreOptions = {}
): StudioStore {
  const maxInvocations = options.maxInvocations ?? 200;
  const maxLogs = options.maxLogs ?? 5000;
  const bindGraceMs = options.bindGraceMs ?? 250;

  // Re-setting an id keeps its Map position, so start/end stay one entry in insertion order.
  const invocations = new Map<string, StudioInvocationEvent>();
  const logs: StudioLogEvent[] = [];

  const onInvocation = (ev: StudioInvocationEvent): void => {
    invocations.set(ev.id, { ...invocations.get(ev.id), ...ev });
    if (invocations.size > maxInvocations) {
      const oldest = invocations.keys().next().value;
      if (oldest !== undefined) invocations.delete(oldest);
    }
  };

  const onLog = (ev: StudioLogEvent): void => {
    logs.push(ev);
    if (logs.length > maxLogs) logs.shift();
  };

  bus.on('invocation', onInvocation);
  bus.on('log', onLog);

  let disposed = false;

  return {
    history: (): StudioHistory => ({
      invocations: [...invocations.values()],
      logs: [...logs],
    }),

    searchLogs: (query, opts = {}): StudioLogEvent[] => {
      const needle = query.toLowerCase();
      const limit = opts.limit ?? 200;
      const matches: StudioLogEvent[] = [];
      for (let i = logs.length - 1; i >= 0 && matches.length < limit; i -= 1) {
        const log = logs[i];
        if (!log) continue;
        if (opts.target !== undefined && log.target !== opts.target) continue;
        if (needle === '' || log.line.toLowerCase().includes(needle)) matches.push(log);
      }
      return matches;
    },

    logsForInvocation: (id): StudioLogEvent[] => {
      const inv = invocations.get(id);
      if (!inv) return [];
      // Single-shot invoke kinds bind strictly by container id, even if empty: a time-window
      // fallback would show another invocation's logs.
      if (inv.kind === 'lambda' || inv.kind === 'agentcore') {
        return logs.filter((l) => l.containerId === id);
      }
      const from = inv.ts;
      const to = inv.ts + (inv.durationMs ?? 0) + bindGraceMs;
      return logs.filter((l) => l.target === inv.target && l.ts >= from && l.ts <= to);
    },

    invocation: (id): StudioInvocationEvent | undefined => invocations.get(id),

    dispose: (): void => {
      if (disposed) return;
      disposed = true;
      bus.off('invocation', onInvocation);
      bus.off('log', onLog);
    },
  };
}

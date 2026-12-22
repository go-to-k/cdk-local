import * as chokidar from 'chokidar';
import { getLogger } from '../utils/logger.js';

export interface FileWatcher {
  close(): Promise<void>;
}

export interface FileWatcherOptions {
  paths: readonly string[];
  onChange: (changedPaths: readonly string[]) => void;
  debounceMs?: number;
  ignoreInitial?: boolean;
  /** Must decide on the path alone: chokidar's pre-stat call omits stats. */
  ignored?: (path: string) => boolean;
  /**
   * Kept separate from ignored: include filtering there could prune directories the watcher must
   * descend into.
   */
  shouldTrigger?: (path: string) => boolean;
}

const DEFAULT_DEBOUNCE_MS = 500;

export function createFileWatcher(options: FileWatcherOptions): FileWatcher {
  const logger = getLogger().child('start-api-watch');
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const ignoreInitial = options.ignoreInitial !== false;

  const watcher = chokidar.watch([...options.paths], {
    ignoreInitial,
    // Following symlinks risks cycling into node_modules.
    followSymlinks: false,
    ignorePermissionErrors: true,
    ...(options.ignored && { ignored: options.ignored }),
  });

  let timer: NodeJS.Timeout | null = null;
  let pending = new Set<string>();
  // Check closed in both fire() and the timer callback: events can arrive while close() is
  // awaiting.
  let closed = false;
  const fire = (path: string): void => {
    if (closed) return;
    pending.add(path);
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (closed) return;
      const changed = Array.from(pending);
      pending = new Set<string>();
      try {
        options.onChange(changed);
      } catch (err) {
        logger.warn(`onChange callback threw: ${err instanceof Error ? err.message : String(err)}`);
      }
    }, debounceMs);
    timer.unref?.();
  };

  const onEvent = (path: string): void => {
    if (options.shouldTrigger && !options.shouldTrigger(path)) return;
    fire(path);
  };

  watcher.on('add', onEvent);
  watcher.on('change', onEvent);
  watcher.on('unlink', onEvent);

  watcher.on('error', (err) => {
    logger.warn(
      `chokidar error: ${err instanceof Error ? err.message : String(err)}. ` +
        `--watch may be degraded for the remainder of this session — file changes ` +
        `may no longer trigger reloads. Restart cdkl to recover.`
    );
  });

  return {
    close: async (): Promise<void> => {
      closed = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      await watcher.close();
    },
  };
}

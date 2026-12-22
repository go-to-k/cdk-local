import { CdkLocalError } from '../utils/error-handler.js';
import { removeContainer } from './docker-runner.js';

/**
 * Call stop()/stopAll() synchronously, before cleanup's first await. A failed `docker run -d` can
 * still leave a container.
 */
export interface ContainerStartGuard {
  run(start: () => Promise<string>, name?: string): Promise<string>;
  stop(): Promise<string | undefined>;
  stopAll(): Promise<string[]>;
}

export interface ContainerStartGuardOptions {
  cancelledCode: string;
  remove?: (nameOrId: string) => Promise<void>;
}

/** On a name conflict the container belongs to someone else: never remove it by that name. */
const NAME_CONFLICT = /is already (?:in use|used) by|Conflict\. The container name/;

export function createContainerStartGuard(
  options: ContainerStartGuardOptions
): ContainerStartGuard {
  const remove = options.remove ?? removeContainer;
  let stopping = false;
  const inFlight = new Set<Promise<string | undefined>>();
  const cancelled = (): CdkLocalError =>
    new CdkLocalError('Shutting down: the container is not used.', options.cancelledCode);
  const stopAll = async (): Promise<string[]> => {
    stopping = true;
    const ids = await Promise.all([...inFlight]);
    return ids.filter((id): id is string => id !== undefined);
  };
  return {
    async run(start, name) {
      if (stopping) throw cancelled();
      const started = start();
      const outcome = started.then(
        (id) => id,
        async (err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          if (name !== undefined && !NAME_CONFLICT.test(message)) {
            try {
              await remove(name);
            } catch {
              // Best effort: no container by that name is the usual outcome.
            }
          }
          return undefined;
        }
      );
      inFlight.add(outcome);
      try {
        const id = await started;
        // Do not use the container after shutdown began: an invoke would run the handler after ^C.
        if (stopping) throw cancelled();
        return id;
      } catch (err) {
        await outcome;
        throw err;
      } finally {
        inFlight.delete(outcome);
      }
    },
    async stop() {
      return (await stopAll())[0];
    },
    stopAll,
  };
}

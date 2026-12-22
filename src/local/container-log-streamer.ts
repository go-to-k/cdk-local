import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { getDockerCmd } from '../utils/docker-cmd.js';

/**
 * A `docker stop`+`start` passes through `exited`; only `expectRestart` keeps the follower
 * re-attaching then.
 */
/**
 * drain before stop: stopping right at container exit can lose all output of a short-lived
 * container.
 */
export type ContainerLogStopper = (() => void) & { drain(timeoutMs: number): Promise<void> };

export function attachContainerLogStreamer(
  prefix: string,
  containerId: string,
  opts: {
    expectRestart?: () => boolean;
  } = {}
): ContainerLogStopper {
  let stopping = false;
  let current: ChildProcess | undefined;
  let stdoutBuf = '';
  let stderrBuf = '';
  const maxReattaches = 50;
  let reattachCount = 0;
  let pendingRespawn: ReturnType<typeof setTimeout> | undefined;
  // 'close' (not 'exit') means all piped output has arrived.
  const closed = new WeakSet<ChildProcess>();

  const spawnOnce = (sinceArg: string | undefined): void => {
    const args = [
      'logs',
      '-f',
      ...(sinceArg !== undefined ? ['--since', sinceArg] : []),
      containerId,
    ];
    const proc = spawn(getDockerCmd(), args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    current = proc;
    proc.on('close', () => closed.add(proc));
    proc.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuf = writePrefixedLines(prefix, stdoutBuf + chunk.toString('utf-8'), process.stdout);
    });
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf = writePrefixedLines(prefix, stderrBuf + chunk.toString('utf-8'), process.stderr);
    });
    proc.on('error', () => {
      /** surfaced through the parent's docker-wait result */
    });
    proc.on('exit', () => {
      if (stopping) return;
      if (reattachCount >= maxReattaches) {
        process.stderr.write(
          `${prefix}cdkl: docker logs -f re-attached ${maxReattaches} times; giving up. ` +
            `Run \`docker logs -f ${containerId}\` manually to keep watching.\n`
        );
        return;
      }
      reattachCount += 1;
      considerRespawn();
    });
  };

  const considerRespawn = (): void => {
    execFile(
      getDockerCmd(),
      ['inspect', '--format', '{{.State.Status}}', containerId],
      (err, stdout) => {
        if (stopping) return;
        if (!err) {
          const status = stdout.trim().toLowerCase();
          if (status === 'exited' || status === 'dead' || status === 'removing') {
            if (opts.expectRestart?.()) {
              pendingRespawn = setTimeout(() => {
                pendingRespawn = undefined;
                if (!stopping) considerRespawn();
              }, 200);
              return;
            }
            return;
          }
        }
        pendingRespawn = setTimeout(() => {
          pendingRespawn = undefined;
          if (stopping) return;
          // `--since 0s` avoids re-emitting pre-restart logs.
          spawnOnce('0s');
        }, 200);
      }
    );
  };

  spawnOnce(undefined);

  const stop = (): void => {
    stopping = true;
    if (pendingRespawn !== undefined) {
      clearTimeout(pendingRespawn);
      pendingRespawn = undefined;
    }
    if (stdoutBuf) {
      process.stdout.write(prefix + stdoutBuf + '\n');
      stdoutBuf = '';
    }
    if (stderrBuf) {
      process.stderr.write(prefix + stderrBuf + '\n');
      stderrBuf = '';
    }
    if (current && !current.killed) current.kill('SIGTERM');
  };
  const drain = (timeoutMs: number): Promise<void> => {
    const proc = current;
    if (stopping || !proc || closed.has(proc)) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const timer = setTimeout(done, timeoutMs);
      function done(): void {
        clearTimeout(timer);
        proc!.off('close', done);
        resolve();
      }
      proc.on('close', done);
    });
  };
  return Object.assign(stop, { drain });
}

export function writePrefixedLines(
  prefix: string,
  buffer: string,
  out: NodeJS.WritableStream
): string {
  const lines = buffer.split('\n');
  const remainder = lines.pop() ?? '';
  for (const line of lines) {
    out.write(prefix + line + '\n');
  }
  return remainder;
}

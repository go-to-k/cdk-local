import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

const { spawnMock, execFileMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  execFileMock: vi.fn(),
}));
vi.mock('node:child_process', () => ({
  spawn: spawnMock,
  execFile: execFileMock,
}));

const { attachContainerLogStreamer, writePrefixedLines } = await import(
  '../../../src/local/container-log-streamer.js'
);

function makeFakeProc(): {
  proc: EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    killed: boolean;
    kill: (signal: string) => void;
  };
  killSpy: ReturnType<typeof vi.fn>;
} {
  const proc = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    killed: boolean;
    kill: (signal: string) => void;
  };
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.killed = false;
  const killSpy = vi.fn((_signal: string) => {
    proc.killed = true;
  });
  proc.kill = killSpy;
  return { proc, killSpy };
}

function defaultExecFileImpl(
  _cmd: string,
  _args: readonly string[],
  cb: (err: Error | null, stdout: string, stderr: string) => void
): void {
  cb(null, 'running\n', '');
}

describe('attachContainerLogStreamer', () => {
  let stdoutWrites: string[];
  let stderrWrites: string[];
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    spawnMock.mockReset();
    execFileMock.mockReset();
    execFileMock.mockImplementation(defaultExecFileImpl);
    stdoutWrites = [];
    stderrWrites = [];
    stdoutSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(((chunk: string | Uint8Array): boolean => {
        stdoutWrites.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
        return true;
      }) as unknown as (typeof process.stdout)['write']);
    stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(((chunk: string | Uint8Array): boolean => {
        stderrWrites.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
        return true;
      }) as unknown as (typeof process.stderr)['write']);
  });

  function restoreStdSpies(): void {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
  }

  it('spawns `docker logs -f <id>` and prefixes each emitted stdout line', async () => {
    const { proc } = makeFakeProc();
    spawnMock.mockReturnValue(proc);

    const stop = attachContainerLogStreamer('[svc=BackendApi r=0 c=AppContainer] ', 'cid-xyz');

    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [, args, spawnOpts] = spawnMock.mock.calls[0]! as [string, string[], unknown];
    expect(args).toEqual(['logs', '-f', 'cid-xyz']);
    expect(spawnOpts).toMatchObject({ stdio: ['ignore', 'pipe', 'pipe'] });

    proc.stdout.write('hello world\nready on :3000\n');
    await Promise.resolve();

    stop();
    restoreStdSpies();

    expect(stdoutWrites).toEqual([
      '[svc=BackendApi r=0 c=AppContainer] hello world\n',
      '[svc=BackendApi r=0 c=AppContainer] ready on :3000\n',
    ]);
  });

  it('buffers a partial stdout line until the trailing `\\n` arrives', async () => {
    const { proc } = makeFakeProc();
    spawnMock.mockReturnValue(proc);

    const stop = attachContainerLogStreamer('[p] ', 'cid');

    proc.stdout.write('part-');
    await Promise.resolve();
    expect(stdoutWrites).toEqual([]);

    proc.stdout.write('one\npart-two\n');
    await Promise.resolve();

    stop();
    restoreStdSpies();

    expect(stdoutWrites).toEqual(['[p] part-one\n', '[p] part-two\n']);
  });

  it('routes stderr lines to process.stderr (not stdout)', async () => {
    const { proc } = makeFakeProc();
    spawnMock.mockReturnValue(proc);

    const stop = attachContainerLogStreamer('[p] ', 'cid');

    proc.stderr.write('warning: deprecated\n');
    await Promise.resolve();

    stop();
    restoreStdSpies();

    expect(stderrWrites).toEqual(['[p] warning: deprecated\n']);
    expect(stdoutWrites).toEqual([]);
  });

  it('stop() drains the tail and SIGTERMs the process', async () => {
    const { proc, killSpy } = makeFakeProc();
    spawnMock.mockReturnValue(proc);

    const stop = attachContainerLogStreamer('[p] ', 'cid');

    proc.stdout.write('no-newline');
    proc.stderr.write('partial-err');
    await Promise.resolve();

    stop();
    restoreStdSpies();

    expect(stdoutWrites).toEqual(['[p] no-newline\n']);
    expect(stderrWrites).toEqual(['[p] partial-err\n']);
    expect(killSpy).toHaveBeenCalledTimes(1);
    expect(killSpy).toHaveBeenCalledWith('SIGTERM');
  });

  it('stop() is safe to call twice (no second kill on an already-killed proc)', async () => {
    const { proc, killSpy } = makeFakeProc();
    spawnMock.mockReturnValue(proc);

    const stop = attachContainerLogStreamer('[p] ', 'cid');

    stop();
    stop();
    restoreStdSpies();

    expect(killSpy).toHaveBeenCalledTimes(1);
  });

  it('swallows a `proc.error` event so a docker-cli foot-gun never throws into the caller', () => {
    const { proc } = makeFakeProc();
    spawnMock.mockReturnValue(proc);

    const stop = attachContainerLogStreamer('[p] ', 'cid');
    expect(() => proc.emit('error', new Error('docker not found'))).not.toThrow();

    stop();
    restoreStdSpies();
  });

  it('re-attaches `docker logs -f --since 0s` when the child exits unsolicited (soft-reload `docker restart` case)', async () => {
    vi.useFakeTimers();
    const { proc: first } = makeFakeProc();
    const { proc: second } = makeFakeProc();
    spawnMock.mockReturnValueOnce(first).mockReturnValueOnce(second);

    const stop = attachContainerLogStreamer('[p] ', 'cid');
    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [, firstArgs] = spawnMock.mock.calls[0]! as [string, string[]];
    expect(firstArgs).toEqual(['logs', '-f', 'cid']);

    first.emit('exit', 0, null);
    await vi.advanceTimersByTimeAsync(300);

    expect(spawnMock).toHaveBeenCalledTimes(2);
    const [, secondArgs] = spawnMock.mock.calls[1]! as [string, string[]];
    expect(secondArgs).toEqual(['logs', '-f', '--since', '0s', 'cid']);

    second.stdout.write('post-restart-line\n');
    await Promise.resolve();
    stop();
    restoreStdSpies();
    expect(stdoutWrites).toContain('[p] post-restart-line\n');
    vi.useRealTimers();
  });

  it('does NOT respawn after stop() (intentional teardown is honored)', async () => {
    vi.useFakeTimers();
    const { proc: first } = makeFakeProc();
    spawnMock.mockReturnValueOnce(first);

    const stop = attachContainerLogStreamer('[p] ', 'cid');
    stop();
    first.emit('exit', 0, null);
    await vi.advanceTimersByTimeAsync(300);

    restoreStdSpies();
    expect(spawnMock).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('emits ONE cap-reached warning and stops respawning after 50 re-attaches', async () => {
    vi.useFakeTimers();
    const procs = Array.from({ length: 51 }, () => makeFakeProc().proc);
    procs.forEach((p) => spawnMock.mockReturnValueOnce(p));

    const stop = attachContainerLogStreamer('[svc=Demo r=0 c=app] ', 'cid');
    expect(spawnMock).toHaveBeenCalledTimes(1);

    for (let i = 0; i < 50; i++) {
      procs[i]!.emit('exit', 0, null);
      await vi.advanceTimersByTimeAsync(300);
    }

    const spawnCountAtCap = spawnMock.mock.calls.length;
    expect(spawnCountAtCap).toBe(51);
    const stderrWritesBefore = stderrWrites.length;
    procs[50]!.emit('exit', 0, null);
    await vi.advanceTimersByTimeAsync(300);
    expect(spawnMock).toHaveBeenCalledTimes(spawnCountAtCap);
    const newStderr = stderrWrites.slice(stderrWritesBefore);
    expect(newStderr).toHaveLength(1);
    expect(newStderr[0]).toBe(
      '[svc=Demo r=0 c=app] cdkl: docker logs -f re-attached 50 times; giving up. ' +
        'Run `docker logs -f cid` manually to keep watching.\n'
    );

    stop();
    restoreStdSpies();
    vi.useRealTimers();
  });

  it('stop() clears a pending respawn timer (event-loop is not held by a queued setTimeout)', async () => {
    vi.useFakeTimers();
    const { proc: first } = makeFakeProc();
    const { proc: second } = makeFakeProc();
    spawnMock.mockReturnValueOnce(first).mockReturnValueOnce(second);

    const stop = attachContainerLogStreamer('[p] ', 'cid');
    expect(spawnMock).toHaveBeenCalledTimes(1);

    first.emit('exit', 0, null);
    // Do not advance timers here: `stop()` must hit the still-pending 200ms respawn timer.
    await Promise.resolve();
    await Promise.resolve();

    stop();

    await vi.advanceTimersByTimeAsync(300);
    expect(spawnMock).toHaveBeenCalledTimes(1);

    restoreStdSpies();
    vi.useRealTimers();
  });

  it('does NOT respawn when docker inspect reports the container is `exited` (natural-exit skip)', async () => {
    vi.useFakeTimers();
    execFileMock.mockImplementation(
      (
        _cmd: string,
        _args: readonly string[],
        cb: (err: Error | null, stdout: string, stderr: string) => void
      ) => cb(null, 'exited\n', '')
    );
    const { proc: first } = makeFakeProc();
    spawnMock.mockReturnValueOnce(first);

    const stop = attachContainerLogStreamer('[p] ', 'cid');
    expect(spawnMock).toHaveBeenCalledTimes(1);

    first.emit('exit', 0, null);
    await vi.advanceTimersByTimeAsync(300);
    expect(spawnMock).toHaveBeenCalledTimes(1);

    stop();
    restoreStdSpies();
    vi.useRealTimers();
  });

  it('keeps polling through `exited` while the owner expects a restart, then re-attaches', async () => {
    vi.useFakeTimers();
    let status = 'exited';
    execFileMock.mockImplementation(
      (
        _cmd: string,
        _args: readonly string[],
        cb: (err: Error | null, stdout: string, stderr: string) => void
      ) => cb(null, `${status}\n`, '')
    );
    const { proc: first } = makeFakeProc();
    const { proc: second } = makeFakeProc();
    spawnMock.mockReturnValueOnce(first).mockReturnValueOnce(second);
    let cycling = true;
    const stop = attachContainerLogStreamer('[p] ', 'cid', { expectRestart: () => cycling });

    first.emit('exit', 0, null);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(execFileMock.mock.calls.length).toBeGreaterThan(2);

    status = 'running';
    await vi.advanceTimersByTimeAsync(500);
    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(spawnMock.mock.calls[1]![1]).toEqual(['logs', '-f', '--since', '0s', 'cid']);

    cycling = false;
    stop();
    restoreStdSpies();
    vi.useRealTimers();
  });

  it('stops polling `exited` once the owner no longer expects a restart', async () => {
    vi.useFakeTimers();
    execFileMock.mockImplementation(
      (
        _cmd: string,
        _args: readonly string[],
        cb: (err: Error | null, stdout: string, stderr: string) => void
      ) => cb(null, 'exited\n', '')
    );
    const { proc: first } = makeFakeProc();
    spawnMock.mockReturnValueOnce(first);
    let cycling = true;
    const stop = attachContainerLogStreamer('[p] ', 'cid', { expectRestart: () => cycling });

    first.emit('exit', 0, null);
    await vi.advanceTimersByTimeAsync(500);
    cycling = false;
    await vi.advanceTimersByTimeAsync(300);
    const inspectsAtEnd = execFileMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(execFileMock.mock.calls.length).toBe(inspectsAtEnd);
    expect(spawnMock).toHaveBeenCalledTimes(1);

    stop();
    restoreStdSpies();
    vi.useRealTimers();
  });

  it('does NOT respawn when docker inspect reports `dead` or `removing` (terminal-state coverage)', async () => {
    for (const status of ['dead', 'removing']) {
      vi.useFakeTimers();
      spawnMock.mockReset();
      execFileMock.mockReset();
      execFileMock.mockImplementation(
        (
          _cmd: string,
          _args: readonly string[],
          cb: (err: Error | null, stdout: string, stderr: string) => void
        ) => cb(null, `${status}\n`, '')
      );
      const { proc: first } = makeFakeProc();
      spawnMock.mockReturnValueOnce(first);

      const stop = attachContainerLogStreamer('[p] ', 'cid');
      first.emit('exit', 0, null);
      await vi.advanceTimersByTimeAsync(300);
      expect(spawnMock, `${status} status must skip respawn`).toHaveBeenCalledTimes(1);

      stop();
      vi.useRealTimers();
    }
    restoreStdSpies();
  });

  it('falls open and respawns when docker inspect errors (status unknown → assume alive)', async () => {
    vi.useFakeTimers();
    execFileMock.mockImplementation(
      (
        _cmd: string,
        _args: readonly string[],
        cb: (err: Error | null, stdout: string, stderr: string) => void
      ) => cb(new Error('docker daemon unavailable'), '', '')
    );
    const { proc: first } = makeFakeProc();
    const { proc: second } = makeFakeProc();
    spawnMock.mockReturnValueOnce(first).mockReturnValueOnce(second);

    const stop = attachContainerLogStreamer('[p] ', 'cid');
    first.emit('exit', 0, null);
    await vi.advanceTimersByTimeAsync(300);
    expect(spawnMock).toHaveBeenCalledTimes(2);

    stop();
    restoreStdSpies();
    vi.useRealTimers();
  });
});

describe('writePrefixedLines (helper)', () => {
  it('writes every complete line prefixed and returns the trailing partial', () => {
    const writes: string[] = [];
    const out = {
      write: (chunk: string): boolean => {
        writes.push(chunk);
        return true;
      },
    } as unknown as NodeJS.WritableStream;

    const remainder = writePrefixedLines('[p] ', 'one\ntwo\nthr', out);

    expect(writes).toEqual(['[p] one\n', '[p] two\n']);
    expect(remainder).toBe('thr');
  });

  it('returns the original buffer unchanged when no `\\n` is present', () => {
    const out = { write: vi.fn() } as unknown as NodeJS.WritableStream;
    const remainder = writePrefixedLines('[p] ', 'no-newline', out);
    expect(remainder).toBe('no-newline');
    expect(out.write).not.toHaveBeenCalled();
  });
});

describe('attachContainerLogStreamer drain (go-to-k/cdk-local#990)', () => {
  beforeEach(() => {
    spawnMock.mockReset();
    execFileMock.mockReset();
    execFileMock.mockImplementation(defaultExecFileImpl);
  });

  it('waits for docker logs -f to close, so output written at exit is relayed before stop', async () => {
    const { proc } = makeFakeProc();
    spawnMock.mockReturnValue(proc);
    const writes: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    });
    try {
      const stop = attachContainerLogStreamer('[app] ', 'cid');
      let drained = false;
      const pending = stop.drain(5000).then(() => {
        drained = true;
      });
      await Promise.resolve();
      expect(drained).toBe(false);
      proc.stdout.write('LATE_LINE\n');
      await new Promise((r) => setImmediate(r));
      proc.emit('close', 0, null);
      await pending;
      stop();
      expect(writes.join('')).toContain('[app] LATE_LINE');
    } finally {
      spy.mockRestore();
    }
  });

  it('gives up after the timeout when the stream never closes', async () => {
    vi.useFakeTimers();
    try {
      const { proc } = makeFakeProc();
      spawnMock.mockReturnValue(proc);
      const stop = attachContainerLogStreamer('[app] ', 'cid');
      let drained = false;
      const pending = stop.drain(2000).then(() => {
        drained = true;
      });
      await vi.advanceTimersByTimeAsync(1999);
      expect(drained).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(drained).toBe(true);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps waiting after exit until close, then resolves at once, as it does once stopped', async () => {
    const { proc } = makeFakeProc();
    spawnMock.mockReturnValue(proc);
    const stop = attachContainerLogStreamer('[app] ', 'cid');
    (proc as unknown as { exitCode: number }).exitCode = 0;
    let drained = false;
    const pending = stop.drain(60_000).then(() => {
      drained = true;
    });
    await new Promise((r) => setImmediate(r));
    expect(drained).toBe(false);
    proc.emit('close', 0, null);
    await pending;
    await expect(stop.drain(60_000)).resolves.toBeUndefined();
    stop();
    await expect(stop.drain(60_000)).resolves.toBeUndefined();
  });
});

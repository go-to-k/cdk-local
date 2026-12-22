/** A second stop signal must not abandon the running cleanup; only the third force-exits. */
export interface ShutdownSignalOptions {
  /** Single-flight cleanup; must not reject. */
  cleanup: () => Promise<void>;
  stoppingMessage: (signal: string) => string;
  forceExitHint: string;
  info: (message: string) => void;
  warn: (message: string) => void;
  exit?: (code: number) => void;
  writeStderr?: (text: string) => void;
}

export type StopSignal = 'SIGINT' | 'SIGTERM';

export function signalExitCode(signal: StopSignal): number {
  return signal === 'SIGINT' ? 130 : 143;
}

export interface ShutdownSignalHandler {
  (signal: StopSignal): void;
  (signal: 'uncaughtException' | 'unhandledRejection', exitCode: number): void;
}

export function createShutdownSignalHandler(options: ShutdownSignalOptions): ShutdownSignalHandler {
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const writeStderr = options.writeStderr ?? ((text: string) => void process.stderr.write(text));
  let count = 0;
  const handler = (signal: string, exitCode?: number): void => {
    const code = exitCode ?? signalExitCode(signal === 'SIGINT' ? 'SIGINT' : 'SIGTERM');
    count += 1;
    if (count === 1) {
      options.info(options.stoppingMessage(signal));
      void options.cleanup().then(() => exit(code));
      return;
    }
    if (count === 2) {
      options.warn(
        `Received ${signal} again; still shutting down — waiting for the cleanup to remove the ` +
          'containers and networks. Send it once more to force-exit (that skips the cleanup).'
      );
      return;
    }
    writeStderr(
      `Force-exit on repeated ${signal}; container cleanup skipped. ${options.forceExitHint}\n`
    );
    exit(code);
  };
  return handler as ShutdownSignalHandler;
}

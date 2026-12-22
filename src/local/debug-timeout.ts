/**
 * The RIE enforces the function timeout while `--inspect-brk` waits for a debugger, so debugging
 * must lift it.
 */

export const DEBUG_FUNCTION_TIMEOUT_SEC = 36_000;

export function applyDebuggerEnv(dockerEnv: Record<string, string>, debugPort: number): void {
  dockerEnv['NODE_OPTIONS'] = `--inspect-brk=0.0.0.0:${debugPort}`;
  dockerEnv['AWS_LAMBDA_FUNCTION_TIMEOUT'] = String(DEBUG_FUNCTION_TIMEOUT_SEC);
}

export function rieInvokeTimeoutMs(timeoutSec: number, debugging: boolean): number {
  const effectiveSec = debugging ? Math.max(timeoutSec, DEBUG_FUNCTION_TIMEOUT_SEC) : timeoutSec;
  return Math.max(30_000, effectiveSec * 2 * 1000);
}

export function debugTimeoutNotice(flag: string): string {
  return (
    `${flag}: the function Timeout is lifted to ${DEBUG_FUNCTION_TIMEOUT_SEC} seconds while debugging, ` +
    'so the handler waits for a debugger to attach.'
  );
}

import type { Command } from 'commander';

/**
 * Commander runs the action during parse(), which would start docker etc. and can crash the vitest
 * worker.
 */
export function withoutAction(cmd: Command): Command {
  cmd.action(() => {});
  return cmd;
}

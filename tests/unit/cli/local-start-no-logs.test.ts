import { describe, it, expect } from 'vite-plus/test';
import { Command } from 'commander';
import {
  createLocalStartServiceCommand,
} from '../../../src/cli/commands/local-start-service.js';
import {
  createLocalStartAlbCommand,
} from '../../../src/cli/commands/local-start-alb.js';
import { addCommonEcsServiceOptions } from '../../../src/cli/commands/ecs-service-emulator.js';
import { withoutAction } from '../../helpers/without-action.js';

function parseWith(create: () => Command, argv: string[]): { logs: unknown } {
  // `withoutAction`: a plain `parse()` runs the real action, which shells out to `docker` and
  // leaves child processes alive.
  const cmd = withoutAction(create());
  cmd.exitOverride();
  cmd.configureOutput({ writeOut: () => {}, writeErr: () => {} });
  cmd.parse(argv, { from: 'user' });
  return cmd.opts() as { logs: unknown };
}

describe('--no-logs CLI binding (Issue #227 review fix — Test G1)', () => {
  it('addCommonEcsServiceOptions registers `--no-logs` (NOT inline in either factory)', () => {
    const common = addCommonEcsServiceOptions(new Command());
    const opt = common.options.find((o) => o.long === '--no-logs');
    expect(opt).toBeDefined();
  });

  it('start-service: parse without `--no-logs` populates opts().logs=true → emulator treats this as default-on', () => {
    const opts = parseWith(createLocalStartServiceCommand, [
      'MyStack:Svc',
    ]);
    expect(opts.logs).toBe(true);
    expect(opts.logs !== false).toBe(true);
  });

  it('start-service: parse with `--no-logs` populates opts().logs=false → emulator flips streamLogs OFF', () => {
    const opts = parseWith(createLocalStartServiceCommand, [
      'MyStack:Svc',
      '--no-logs',
    ]);
    expect(opts.logs).toBe(false);
    expect(opts.logs !== false).toBe(false);
  });

  it('start-alb: parse without `--no-logs` populates opts().logs=true → emulator treats this as default-on', () => {
    const opts = parseWith(createLocalStartAlbCommand, [
      'MyStack:WebLB',
    ]);
    expect(opts.logs).toBe(true);
    expect(opts.logs !== false).toBe(true);
  });

  it('start-alb: parse with `--no-logs` populates opts().logs=false → emulator flips streamLogs OFF', () => {
    const opts = parseWith(createLocalStartAlbCommand, [
      'MyStack:WebLB',
      '--no-logs',
    ]);
    expect(opts.logs).toBe(false);
    expect(opts.logs !== false).toBe(false);
  });
});

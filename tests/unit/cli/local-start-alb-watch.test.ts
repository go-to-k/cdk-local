import { describe, it, expect } from 'vite-plus/test';
import { Command } from 'commander';
import {
  addAlbSpecificOptions,
  albStrategy,
  createLocalStartAlbCommand,
} from '../../../src/cli/commands/local-start-alb.js';
import { type EcsServiceEmulatorOptions } from '../../../src/cli/commands/ecs-service-emulator.js';
import { withoutAction } from '../../helpers/without-action.js';

describe('start-alb --watch (Phase 3 of #214)', () => {
  it('--watch defaults to false', () => {
    const cmd = addAlbSpecificOptions(new Command());
    const watch = cmd.options.find((o) => o.long === '--watch');
    expect(watch).toBeDefined();
    expect(watch?.defaultValue).toBe(false);
  });

  it('albStrategy opts into the emulator --watch reload pathway via supportsWatch=true', () => {
    expect(albStrategy(emptyOptions()).supportsWatch).toBe(true);
  });

  it('parses `--watch` from argv via createLocalStartAlbCommand (site-level binding)', () => {
    // `withoutAction`: a plain `parse()` runs the real action, which shells out to `docker` and
    // leaves child processes alive.
    const cmd = withoutAction(createLocalStartAlbCommand());
    cmd.exitOverride();
    cmd.configureOutput({ writeOut: () => {}, writeErr: () => {} });
    cmd.parse(['MyStack:WebLB', '--watch'], { from: 'user' });
    expect(cmd.opts().watch).toBe(true);

    const cmd2 = withoutAction(createLocalStartAlbCommand());
    cmd2.exitOverride();
    cmd2.configureOutput({ writeOut: () => {}, writeErr: () => {} });
    cmd2.parse(['MyStack:WebLB'], { from: 'user' });
    expect(cmd2.opts().watch).toBe(false);
  });
});

function emptyOptions(): EcsServiceEmulatorOptions {
  return {
    output: 'cdk.out',
    verbose: false,
    cluster: 'cdkl',
    containerHost: '127.0.0.1',
    pull: true,
    maxTasks: 3,
    restartPolicy: 'on-failure',
  };
}

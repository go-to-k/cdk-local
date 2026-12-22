import { describe, it, expect } from 'vite-plus/test';
import { Command } from 'commander';
import {
  addStartServiceSpecificOptions,
  createLocalStartServiceCommand,
  serviceStrategy,
} from '../../../src/cli/commands/local-start-service.js';
import { addCommonEcsServiceOptions } from '../../../src/cli/commands/ecs-service-emulator.js';

function longFlagsOf(cmd: Command): string[] {
  return cmd.options
    .map((o) => o.long)
    .filter((l): l is string => typeof l === 'string')
    .sort();
}

describe('start-service option surface contract (addStartServiceSpecificOptions)', () => {
  it('addStartServiceSpecificOptions registers exactly the known start-service-only flags', () => {
    const flags = longFlagsOf(addStartServiceSpecificOptions(new Command()));
    expect(flags).toEqual([
      '--host-port',
      '--image-build-arg',
      '--image-build-secret',
      '--image-context',
      '--image-override',
      '--image-target',
      '--no-interactive-overrides',
      '--strict-overrides',
      '--watch',
    ]);
  });

  it('createLocalStartServiceCommand surface equals common + start-service-specific (no inline drift)', () => {
    const full = longFlagsOf(createLocalStartServiceCommand());
    const expected = Array.from(
      new Set([
        ...longFlagsOf(addCommonEcsServiceOptions(new Command())),
        ...longFlagsOf(addStartServiceSpecificOptions(new Command())),
      ])
    ).sort();
    expect(full).toEqual(expected);
  });

  it('--watch defaults to false', () => {
    const cmd = addStartServiceSpecificOptions(new Command());
    const watch = cmd.options.find((o) => o.long === '--watch');
    expect(watch?.defaultValue).toBe(false);
  });
});

describe('serviceStrategy', () => {
  it('opts into the emulator --watch reload pathway via supportsWatch=true', () => {
    expect(serviceStrategy().supportsWatch).toBe(true);
  });
});

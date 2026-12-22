import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as path from 'node:path';
import { describe, it, expect } from 'vite-plus/test';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EMULATOR_SOURCE = path.join(
  __dirname,
  '../../../src/cli/commands/ecs-service-emulator.ts'
);

describe('ecs-service-emulator resolveServiceAndRunnerOpts binding (Phase 2 of issue #214)', () => {
  it('runOneTarget and rollOneTarget both call resolveServiceAndRunnerOpts', () => {
    const source = readFileSync(EMULATOR_SOURCE, 'utf-8');
    const callCount = (source.match(/resolveServiceAndRunnerOpts\s*\(/g) ?? []).length;
    // The count of 3 includes the function declaration plus two call sites.
    expect(callCount).toBeGreaterThanOrEqual(3);

    expect(source).toMatch(
      /async\s+function\s+runOneTarget[\s\S]*?await\s+resolveServiceAndRunnerOpts\(/
    );

    expect(source).toMatch(
      /async\s+function\s+rollOneTarget[\s\S]*?await\s+resolveServiceAndRunnerOpts\(/
    );
  });

  it('the rolling reload path passes quiet:true to resolveServiceAndRunnerOpts', () => {
    const source = readFileSync(EMULATOR_SOURCE, 'utf-8');
    expect(source).toMatch(
      /async\s+function\s+rollOneTarget[\s\S]*?resolveServiceAndRunnerOpts\([\s\S]*?quiet:\s*true/
    );
  });
});

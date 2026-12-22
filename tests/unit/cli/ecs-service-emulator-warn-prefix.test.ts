import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as path from 'node:path';
import { describe, it, expect } from 'vite-plus/test';

const SOURCE = readFileSync(
  path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../../src/cli/commands/ecs-service-emulator.ts'
  ),
  'utf-8'
);

describe('ecs-service-emulator listener WARN prefix', () => {
  it('embeds no literal WARN:/ERROR: prefix in a logged message (the logger adds it)', () => {
    expect(/`\s*(WARN|ERROR):/.test(SOURCE)).toBe(false);
  });

  it('still emits the privileged-port + degraded-HTTPS listener warnings', () => {
    expect(SOURCE).toContain('is privileged (< 1024) and cannot be');
    expect(SOURCE).toContain('is HTTPS in the cloud but serving HTTP');
  });
});

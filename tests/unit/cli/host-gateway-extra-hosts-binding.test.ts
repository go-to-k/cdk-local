import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as path from 'node:path';
import { describe, it, expect } from 'vite-plus/test';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const COMMANDS_DIR = path.join(__dirname, '../../../src/cli/commands');
const read = (file: string): string => readFileSync(path.join(COMMANDS_DIR, file), 'utf-8');

describe('host.docker.internal reachability wired at every container run site', () => {
  it('cdkl invoke resolves the mapping and passes it to runDetached as extraHosts', () => {
    const src = read('local-invoke.ts');
    expect(src).toMatch(/resolveHostGatewayExtraHosts\(\)/);
    expect(src).toMatch(/extraHosts:\s*hostGatewayExtraHosts/);
  });

  it('cdkl run-task resolves the mapping and sets it on the runEcsTask options', () => {
    const src = read('local-run-task.ts');
    expect(src).toMatch(/resolveHostGatewayExtraHosts\(\)/);
    expect(src).toMatch(/runOpts\.hostGatewayExtraHosts\s*=/);
    expect(src).toMatch(/runEcsTask\(/);
  });

  it('the ECS service emulator (start-service / start-alb) resolves and sets it on taskOpts', () => {
    const src = read('ecs-service-emulator.ts');
    expect(src).toMatch(/resolveHostGatewayExtraHosts\(\)/);
    expect(src).toMatch(/taskOpts\.hostGatewayExtraHosts\s*=/);
  });
});

/**
 * go-to-k/cdkd#8401: `cdkl run-task --detach` hands the wiring's temp files
 * (the CA bundle and the rest the containers mount) over once the containers
 * started, and tears down a detached run that failed while starting. Driven
 * with docker, synth and the runner mocked (same seams as
 * local-run-task-ident-display.test.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const h = vi.hoisted(() => ({
  stackName: 'S',
  logicalId: 'TD',
  family: 'fam',
  runEcsTask: vi.fn(),
  cleanupEcsRun: vi.fn(),
  keepTempFiles: vi.fn(),
}));

vi.mock('../../../src/local/workload-aws-wiring.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/local/workload-aws-wiring.js')>();
  return {
    ...real,
    activateWorkloadAwsWiring: vi.fn(async () => {
      real.setActiveWorkloadAwsWiring({
        mode: 'forward',
        env: {},
        scrubEnvKeys: [],
        mounts: [],
        loopbackPorts: [],
        probeHealth: false,
        dispose: () => undefined,
        keepTempFiles: h.keepTempFiles,
      });
    }),
  };
});
vi.mock('../../../src/local/docker-runner.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ensureDockerAvailable: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../src/local/docker-version.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveHostGatewayExtraHosts: vi.fn().mockResolvedValue([]),
}));
vi.mock('../../../src/utils/role-arn.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  applyRoleArnIfSet: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../src/cli/config-loader.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveApp: vi.fn().mockReturnValue('node app.js'),
}));
vi.mock('../../../src/synthesis/synthesizer.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Synthesizer: vi.fn().mockImplementation(() => ({
    synthesize: vi.fn().mockImplementation(async () => ({
      stacks: [
        {
          stackName: h.stackName,
          displayName: h.stackName,
          artifactId: h.stackName,
          dependencyNames: [],
          region: 'us-east-1',
          template: {
            Resources: {
              [h.logicalId]: {
                Type: 'AWS::ECS::TaskDefinition',
                Properties: {
                  Family: h.family,
                  ContainerDefinitions: [{ Name: 'app', Image: 'nginx' }],
                },
              },
            },
          },
        },
      ],
    })),
  })),
}));
vi.mock('../../../src/cli/commands/local-state-source.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createLocalStateProvider: vi.fn().mockReturnValue(undefined),
}));
vi.mock('../../../src/local/ecs-task-runner.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createEcsRunState: vi.fn().mockReturnValue({ containers: [], entries: new Map() }),
  cleanupEcsRun: h.cleanupEcsRun,
  runEcsTask: h.runEcsTask,
}));

const { createLocalRunTaskCommand } = await import('../../../src/cli/commands/local-run-task.js');
const { resetWorkloadAwsWiringForTest } = await import('../../../src/local/workload-aws-wiring.js');

async function runTask(args: string[]): Promise<string[]> {
  const lines: string[] = [];
  for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => lines.push(a.map(String).join(' ')));
  }
  const cmd = createLocalRunTaskCommand();
  cmd.exitOverride();
  await cmd.parseAsync(['S:TD', '--no-pull', ...args], { from: 'user' }).catch(() => undefined);
  return lines;
}

describe('run-task --detach and the wiring temp files (cdkd#8401)', () => {
  const savedApp = process.env['CDKL_APP'];
  beforeEach(() => {
    process.env['CDKL_APP'] = 'node app.js';
    h.runEcsTask.mockReset();
    h.cleanupEcsRun.mockReset().mockResolvedValue(undefined);
    h.keepTempFiles.mockReset().mockReturnValue(['/tmp/cdk-local-ca-x']);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    resetWorkloadAwsWiringForTest();
    if (savedApp === undefined) delete process.env['CDKL_APP'];
    else process.env['CDKL_APP'] = savedApp;
  });

  it('a started detached task keeps the files and names their directories', async () => {
    h.runEcsTask.mockResolvedValue({ state: { network: { networkName: 'n' }, forwarders: [], startedContainers: [] }, exitCode: 0 });
    const lines = await runTask(['--detach']);
    expect(h.keepTempFiles).toHaveBeenCalledTimes(1);
    expect(h.cleanupEcsRun).not.toHaveBeenCalled();
    expect(lines.some((l) => l.includes('mount files from /tmp/cdk-local-ca-x'))).toBe(true);
  });

  it('a detached run that failed while starting keeps nothing and tears down what it started', async () => {
    h.runEcsTask.mockRejectedValue(new Error('second container failed'));
    await runTask(['--detach']);
    expect(h.keepTempFiles).not.toHaveBeenCalled();
    expect(h.cleanupEcsRun).toHaveBeenCalledTimes(1);
  });

  it('a foreground run keeps nothing', async () => {
    h.runEcsTask.mockResolvedValue({ state: { network: { networkName: 'n' } }, exitCode: 0 });
    await runTask([]);
    expect(h.keepTempFiles).not.toHaveBeenCalled();
    expect(h.cleanupEcsRun).toHaveBeenCalledTimes(1);
  });
});

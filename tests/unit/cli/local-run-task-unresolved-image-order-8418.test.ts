/**
 * go-to-k/cdkd#8418: `cdkl run-task` defers an image it cannot resolve so
 * `--image-override` can replace it. An override only ever replaces the
 * representative container (first essential, else first), so:
 *   - a sidecar's unresolvable image refuses right after resolution, before
 *     the `--assume-role` STS call and before the override build;
 *   - the representative's, covered by `--image-override`, runs;
 *   - `--strict-overrides` keeps the image's own refusal.
 *
 * REAL: target parsing, the resolver, `resolveRunTaskImageOverride`.
 * MOCKED: docker, synth, STS, the override build and the runner.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const h = vi.hoisted(() => ({
  runEcsTask: vi.fn(),
  runImageOverrideBuilds: vi.fn(),
  resolveImageOverrides: undefined as undefined | ((...a: unknown[]) => Promise<unknown>),
  stsSend: vi.fn(),
  stacks: [] as unknown[],
}));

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
vi.mock('@aws-sdk/client-sts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  STSClient: vi.fn(() => ({ send: h.stsSend, destroy: vi.fn() })),
}));
vi.mock('../../../src/synthesis/synthesizer.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Synthesizer: vi.fn().mockImplementation(() => ({
    synthesize: vi.fn(async () => ({ stacks: h.stacks })),
  })),
}));
vi.mock('../../../src/local/image-override-engine.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/local/image-override-engine.js')>();
  return {
    ...real,
    runImageOverrideBuilds: h.runImageOverrideBuilds,
    // The boot prompt, answered "no Dockerfile" when a case sets it.
    resolveImageOverrides: vi.fn((...a: unknown[]) =>
      h.resolveImageOverrides
        ? h.resolveImageOverrides(...a)
        : (real.resolveImageOverrides as (...x: unknown[]) => Promise<unknown>)(...a)
    ),
  };
});
vi.mock('../../../src/local/ecs-task-runner.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createEcsRunState: vi.fn().mockReturnValue({ containers: [], entries: new Map() }),
  cleanupEcsRun: vi.fn().mockResolvedValue(undefined),
  runEcsTask: h.runEcsTask,
}));

const { createLocalRunTaskCommand, resolveRunTaskImageOverride } = await import(
  '../../../src/cli/commands/local-run-task.js'
);

const UNPARSEABLE = { 'Fn::If': ['Cond', 'a', 'b'] };

function stackWith(
  containers: Array<{ name: string; image: unknown; essential: boolean; command?: unknown[] }>
) {
  return {
    stackName: 'S',
    displayName: 'S',
    artifactId: 'S',
    dependencyNames: [],
    region: 'us-east-1',
    template: {
      Resources: {
        TD: {
          Type: 'AWS::ECS::TaskDefinition',
          Metadata: { 'aws:cdk:path': 'S/TD/Resource' },
          Properties: {
            Family: 'fam',
            ContainerDefinitions: containers.map((c) => ({
              Name: c.name,
              Image: c.image,
              Essential: c.essential,
              ...(c.command && { Command: c.command }),
            })),
          },
        },
      },
    },
  };
}

let dir: string;
let dockerfile: string;
const savedApp = process.env['CDKL_APP'];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cdkl-8418-'));
  dockerfile = join(dir, 'Dockerfile');
  writeFileSync(dockerfile, 'FROM scratch\n');
  process.env['CDKL_APP'] = 'node app.js';
  h.runEcsTask.mockReset();
  h.runEcsTask.mockResolvedValue({
    state: { network: { networkName: 'cdkl-unit-net' } },
    exitCode: 0,
    essentialContainerName: undefined,
  });
  h.stsSend.mockReset();
  h.stsSend.mockResolvedValue({
    Credentials: { AccessKeyId: 'a', SecretAccessKey: 'b', SessionToken: 'c' },
    Account: '123456789012',
  });
  h.runImageOverrideBuilds.mockReset();
  h.runImageOverrideBuilds.mockImplementation(
    async (overrides: Map<string, unknown>) =>
      new Map([...overrides.keys()].map((k) => [k, `cdkl-override-${k}:local`]))
  );
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  if (savedApp === undefined) delete process.env['CDKL_APP'];
  else process.env['CDKL_APP'] = savedApp;
});

/** Run the command; the refusal's text, or `undefined` when it did not refuse. */
async function runTask(args: string[], interactive = false): Promise<string | undefined> {
  const cmd = createLocalRunTaskCommand();
  cmd.exitOverride();
  const out: string[] = [];
  const err = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  const con = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
    out.push(a.map(String).join(' '));
  });
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  const savedExitCode = process.exitCode;
  process.exitCode = undefined;
  try {
    await cmd.parseAsync(['S/TD', '--no-pull', ...(interactive ? [] : ['--no-interactive-overrides']), ...args], {
      from: 'user',
    }).catch((e: unknown) => out.push(String(e)));
    const failed =
      process.exitCode === 1 || exit.mock.calls.some((c) => c[0] === 1) || out.length > 0;
    return failed && out.join('\n').includes('Error') ? out.join('\n') : undefined;
  } finally {
    process.exitCode = savedExitCode;
    err.mockRestore();
    con.mockRestore();
    exit.mockRestore();
  }
}

describe('cdkl run-task: an unresolvable image refuses at the right point (go-to-k/cdkd#8418)', () => {
  it('a sidecar refuses before the --assume-role STS call and the override build', async () => {
    h.stacks = [
      stackWith([
        { name: 'app', image: 'public.ecr.aws/docker/library/nginx:latest', essential: true },
        { name: 'sidecar', image: UNPARSEABLE, essential: false },
      ]),
    ];
    const err = await runTask([
      '--image-override',
      `S/TD=${dockerfile}`,
      '--assume-role',
      'arn:aws:iam::123456789012:role/r',
    ]);
    expect(err).toMatch(/sidecar.* has an unparseable Image property/);
    expect(h.stsSend).not.toHaveBeenCalled();
    expect(h.runImageOverrideBuilds).not.toHaveBeenCalled();
    expect(h.runEcsTask).not.toHaveBeenCalled();
  });

  it('the representative container, covered by --image-override, runs', async () => {
    h.stacks = [stackWith([{ name: 'app', image: UNPARSEABLE, essential: true }])];
    const refusal = await runTask(['--image-override', `S/TD=${dockerfile}`]);
    expect(refusal).toBeUndefined();
    expect(h.runImageOverrideBuilds).toHaveBeenCalledTimes(1);
    expect(h.runEcsTask).toHaveBeenCalledTimes(1);
  });

  it('the representative container with nothing to cover it refuses before any AWS call', async () => {
    h.stacks = [stackWith([{ name: 'app', image: UNPARSEABLE, essential: true }])];
    const err = await runTask(['--assume-role', 'arn:aws:iam::123456789012:role/r']);
    expect(err).toMatch(/app.* has an unparseable Image property/);
    expect(h.stsSend).not.toHaveBeenCalled();
    expect(h.runEcsTask).not.toHaveBeenCalled();
  });

  it('in a terminal, a declined boot prompt refuses before the --assume-role STS call', async () => {
    h.stacks = [stackWith([{ name: 'app', image: UNPARSEABLE, essential: true }])];
    h.resolveImageOverrides = async () => new Map();
    const tty = [process.stdin, process.stdout].map((s) => Object.getOwnPropertyDescriptor(s, 'isTTY'));
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    try {
      const refusal = await runTask(['--assume-role', 'arn:aws:iam::123456789012:role/r'], true);
      expect(refusal).toMatch(/app.* has an unparseable Image property/);
    } finally {
      h.resolveImageOverrides = undefined;
      [process.stdin, process.stdout].forEach((s, i) => {
        if (tty[i]) Object.defineProperty(s, 'isTTY', tty[i]!);
        else delete (s as { isTTY?: boolean }).isTTY;
      });
    }
    expect(h.stsSend).not.toHaveBeenCalled();
    expect(h.runEcsTask).not.toHaveBeenCalled();
  });

  it('an unresolved Command element does not mask the image refusal', async () => {
    h.stacks = [
      stackWith([
        {
          name: 'app',
          image: UNPARSEABLE,
          essential: true,
          command: ['run', { 'Fn::ImportValue': 'SomeExport' }],
        },
      ]),
    ];
    // A terminal whose boot prompt is declined: the image is decided by the
    // override pass, which must come before the Command check.
    h.resolveImageOverrides = async () => new Map();
    const tty = [process.stdin, process.stdout].map((s) => Object.getOwnPropertyDescriptor(s, 'isTTY'));
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    try {
      const refusal = await runTask([], true);
      expect(refusal).toMatch(/app.* has an unparseable Image property/);
    } finally {
      h.resolveImageOverrides = undefined;
      [process.stdin, process.stdout].forEach((s, i) => {
        if (tty[i]) Object.defineProperty(s, 'isTTY', tty[i]!);
        else delete (s as { isTTY?: boolean }).isTTY;
      });
    }
    expect(h.runEcsTask).not.toHaveBeenCalled();
  });

  it('the override build waits for the task-role check', async () => {
    // Bare --assume-role with no TaskRoleArn refuses; the build must not run first.
    h.stacks = [
      stackWith([{ name: 'app', image: 'public.ecr.aws/docker/library/nginx:latest', essential: true }]),
    ];
    const refusal = await runTask(['--image-override', `S/TD=${dockerfile}`, '--assume-role']);
    expect(refusal).toBeDefined();
    expect(h.runImageOverrideBuilds).not.toHaveBeenCalled();
    expect(h.runEcsTask).not.toHaveBeenCalled();
  });

  it('--strict-overrides keeps the image\'s own refusal when nothing covers it', async () => {
    const task = {
      stack: { stackName: 'S' },
      taskDefinitionLogicalId: 'TD',
      family: 'fam',
      resource: { Type: 'AWS::ECS::TaskDefinition' },
      containers: [
        {
          name: 'app',
          essential: true,
          image: { kind: 'unresolved', unresolvedReason: 'IMAGE-REASON-8418' },
        },
      ],
    };
    await expect(
      resolveRunTaskImageOverride({
        task: task as never,
        target: 'S/TD',
        options: { strictOverrides: true, interactiveOverrides: false },
      })
    ).rejects.toThrow('IMAGE-REASON-8418');
    expect(h.runImageOverrideBuilds).not.toHaveBeenCalled();
  });
});

import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

// An image reference from the assembly is a bare docker positional: one led by `-` must be
// refused before any docker process starts, by every command that runs one.
const { execFileMock, spawnMock } = vi.hoisted(() => ({
  execFileMock: vi.fn(),
  spawnMock: vi.fn(() => {
    throw new Error('spawn must not be reached');
  }),
}));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: (
    cmd: string,
    args: string[],
    options: unknown,
    cb?: (err: Error | null, result: { stdout: string; stderr: string }) => void
  ) => {
    execFileMock(cmd, args, options);
    (cb ?? (options as typeof cb))?.(null, { stdout: 'cid\n', stderr: '' });
  },
  spawn: spawnMock,
}));

const { pullImage, runDetached } = await import('../../../src/local/docker-runner.js');
const { resolveRieWrap } = await import('../../../src/local/rie-mount.js');
const { pullEcrImage } = await import('../../../src/local/ecr-puller.js');
const { buildDockerRunArgs } = await import('../../../src/local/ecs-task-runner.js');
const { assertEcsTaskImagesResolvable, resolveEcsTaskTarget } = await import(
  '../../../src/local/ecs-task-resolver.js'
);
const { resolveAgentCoreImage } = await import(
  '../../../src/cli/commands/local-invoke-agentcore.js'
);
const { DockerImageReferenceError } = await import('../../../src/utils/docker-image-operand.js');
import type { ResolvedAgentCoreRuntime } from '../../../src/local/agentcore-resolver.js';
import type { ResolvedEcsContainer, ResolvedEcsTask } from '../../../src/local/ecs-task-resolver.js';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';
import type { TemplateResource } from '../../../src/types/resource.js';

const OPTION_SHAPED = '--privileged';

async function rejection(p: Promise<unknown>): Promise<Error> {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error('expected a rejection');
}

beforeEach(() => {
  execFileMock.mockReset();
  spawnMock.mockClear();
});

describe('docker-runner refuses an option-shaped image before docker runs', () => {
  it('runDetached names the container', async () => {
    const err = await rejection(
      runDetached({ image: OPTION_SHAPED, name: 'web', mounts: [], env: {}, cmd: [], hostPort: 1 })
    );
    expect(err).toBeInstanceOf(DockerImageReferenceError);
    expect(err.message).toMatch(/^Container web has the image reference --privileged, /);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it('runDetached still runs a legitimate image', async () => {
    await runDetached({ image: 'nginx:1', mounts: [], env: {}, cmd: [], hostPort: 1 });
    expect(execFileMock).toHaveBeenCalledTimes(1);
  });

  it('the RIE wrap rethrows the refusal instead of warning and running the image as built', async () => {
    const err = await rejection(
      resolveRieWrap({ image: OPTION_SHAPED, platform: 'linux/amd64', skipPull: true })
    );
    expect(err).toBeInstanceOf(DockerImageReferenceError);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('pullImage throws the refusal itself, not a wrapped pull failure', async () => {
    const err = await rejection(pullImage(OPTION_SHAPED, false));
    expect(err).toBeInstanceOf(DockerImageReferenceError);
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

describe('pullEcrImage names the workload before any docker process starts', () => {
  const uri = '123456789012.dkr.ecr.us-east-1.amazonaws.com/repo:t ag';
  it.each([
    [{ logicalId: 'MyFn' }, /^Resource MyFn has the image reference "/],
    [{ containerName: 'web' }, /^Container web has the image reference "/],
    [undefined, /^A container has the image reference "/],
  ])('workload %j', async (workload, expected) => {
    const err = await rejection(
      pullEcrImage(uri, { skipPull: false, ...(workload !== undefined && { workload }) })
    );
    expect(err).toBeInstanceOf(DockerImageReferenceError);
    expect(err.message).toMatch(expected);
    expect(spawnMock).not.toHaveBeenCalled();
    expect(execFileMock).not.toHaveBeenCalled();
  });
});

describe('ECS', () => {
  function stack(image: unknown): StackInfo {
    const resources: Record<string, TemplateResource> = {
      Task: {
        Type: 'AWS::ECS::TaskDefinition',
        Properties: {
          Family: 'demo',
          ContainerDefinitions: [{ Name: 'App', Image: image, Essential: true }],
        },
      },
    };
    return {
      stackName: 'App',
      displayName: 'App',
      artifactId: 'App',
      template: { Resources: resources },
      dependencyNames: [],
      region: 'us-east-1',
    } as StackInfo;
  }

  it.each([
    ['a flat Image', OPTION_SHAPED],
    ['an Fn::Sub Image', { 'Fn::Sub': '-v/:/host' }],
  ])('resolution refuses %s, naming the container, the task and --image-override', (_, image) => {
    const task = resolveEcsTaskTarget('App:Task', [stack(image)]);
    expect(() => assertEcsTaskImagesResolvable(task)).toThrow(
      /^Container App in task Task has the Image -\S+, which is not a valid image reference: .*--image-override/
    );
    expect(() => assertEcsTaskImagesResolvable(task, new Set(['App']))).not.toThrow();
  });

  it('resolution keeps a legitimate public image', () => {
    const task = resolveEcsTaskTarget('App:Task', [stack('public.ecr.aws/nginx/nginx:1')]);
    expect(task.containers[0]!.image).toStrictEqual({
      kind: 'public',
      uri: 'public.ecr.aws/nginx/nginx:1',
    });
  });

  it('buildDockerRunArgs refuses an option-shaped image, naming the container and task', () => {
    const t = {
      taskDefinitionLogicalId: 'TaskDef',
      family: 'fam',
      networkMode: 'bridge',
      containers: [],
      volumes: [],
      warnings: [],
      stack: { stackName: 'S' },
    } as unknown as ResolvedEcsTask;
    const c = {
      name: 'app',
      image: { kind: 'public', uri: OPTION_SHAPED },
      environment: {},
      sensitiveEnvKeys: [],
      secrets: [],
      portMappings: [],
      mountPoints: [],
      dependsOn: [],
      links: [],
      essential: true,
      ulimits: [],
      warnings: [],
    } as unknown as ResolvedEcsContainer;
    const build = (image: string) =>
      buildDockerRunArgs({
        task: t,
        container: c,
        image,
        network: 'net',
        volumeByName: new Map(),
        secrets: [],
        envOverrides: undefined,
        containerHost: '127.0.0.1',
        roleArn: undefined,
        platformOverride: undefined,
        region: undefined,
      });
    expect(() => build(OPTION_SHAPED)).toThrow(DockerImageReferenceError);
    expect(() => build(OPTION_SHAPED)).toThrow(/^Container app in task fam has the image reference /);
    expect(build('nginx').args).toContain('nginx');
  });
});

describe('invoke-agentcore', () => {
  it('refuses an option-shaped ContainerUri before pulling, naming the runtime', async () => {
    const resolved = {
      stack: { stackName: 'App' },
      logicalId: 'ChatAgent',
      resource: { Type: 'AWS::BedrockAgentCore::Runtime', Properties: {} },
      environmentVariables: {},
      protocol: 'HTTP',
      containerUri: OPTION_SHAPED,
    } as unknown as ResolvedAgentCoreRuntime;
    const err = await rejection(
      resolveAgentCoreImage(resolved, { pull: true, build: true } as never, 'linux/arm64')
    );
    expect(err).toBeInstanceOf(DockerImageReferenceError);
    expect(err.message).toMatch(/^AgentCore Runtime ChatAgent has the image reference --privileged, /);
    expect(spawnMock).not.toHaveBeenCalled();
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it('keeps a legitimate ContainerUri', async () => {
    const resolved = {
      stack: { stackName: 'App' },
      logicalId: 'ChatAgent',
      resource: { Type: 'AWS::BedrockAgentCore::Runtime', Properties: {} },
      environmentVariables: {},
      protocol: 'HTTP',
      containerUri: 'ghcr.io/owner/agent:1',
    } as unknown as ResolvedAgentCoreRuntime;
    await expect(
      resolveAgentCoreImage(resolved, { pull: false, build: true } as never, 'linux/arm64')
    ).resolves.toBe('ghcr.io/owner/agent:1');
  });
});

// go-to-k/cdk-local#1038: an ECS task's platform is resolved ONCE
// (`--platform` > `RuntimePlatform.CpuArchitecture` > unset) and the image
// step (CDK-asset build, public / ECR pull) uses the same value `docker run`
// gets. The CDK-asset tag carries the build architecture, so `--no-build`
// never reuses an image built for another one.
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResolvedEcsContainer, ResolvedEcsTask } from '../../../src/local/ecs-task-resolver.js';

const { stubs, manifestRef } = vi.hoisted(() => ({
  stubs: {
    pullImage: vi.fn(async () => undefined),
    pullEcrImage: vi.fn(async (uri: string) => uri),
    buildDockerImage: vi.fn(async (_asset: unknown, _dir: string, o: { tag: string }) => o.tag),
    isImageInLocalCache: vi.fn(async () => true),
  },
  manifestRef: { value: undefined as unknown },
}));

vi.mock('../../../src/local/docker-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/local/docker-runner.js')>()),
  pullImage: stubs.pullImage,
}));
vi.mock('../../../src/local/ecr-puller.js', () => ({
  isImageInLocalCache: stubs.isImageInLocalCache,
  pullEcrImage: stubs.pullEcrImage,
}));
vi.mock('../../../src/assets/docker-build.js', () => ({
  buildDockerImage: stubs.buildDockerImage,
}));
vi.mock('../../../src/assets/asset-manifest-loader.js', () => ({
  AssetManifestLoader: class {
    async loadStackManifest(): Promise<unknown> {
      return manifestRef.value;
    }
  },
}));

const { prepareImages, buildDockerRunArgs, resolveEcsTaskPlatform, ecsAssetImageTag } =
  await import('../../../src/local/ecs-task-runner.js');

function container(image: object): ResolvedEcsContainer {
  return {
    name: 'app',
    image,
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
}

function task(image: object, cpu?: 'ARM64' | 'X86_64'): ResolvedEcsTask {
  return {
    taskDefinitionLogicalId: 'TaskDef',
    family: 'fam',
    networkMode: 'bridge',
    containers: [container(image)],
    volumes: [],
    warnings: [],
    stack: { stackName: 'S', assetManifestPath: '/cdk.out/S.assets.json' },
    ...(cpu && { runtimePlatform: { cpuArchitecture: cpu, operatingSystemFamily: 'LINUX' } }),
  } as unknown as ResolvedEcsTask;
}

const ASSET = { kind: 'cdk-asset', assetHash: 'abcdef0123456789ffff' };

function runPlatform(t: ResolvedEcsTask, platformOverride: string | undefined): string | undefined {
  const { args } = buildDockerRunArgs({
    task: t,
    container: t.containers[0]!,
    image: 'img',
    network: 'net',
    volumeByName: new Map(),
    secrets: [],
    envOverrides: undefined,
    containerHost: '127.0.0.1',
    roleArn: undefined,
    platformOverride,
    region: undefined,
  });
  const i = args.indexOf('--platform');
  return i >= 0 ? args[i + 1] : undefined;
}

beforeEach(() => {
  for (const s of Object.values(stubs)) s.mockClear();
  manifestRef.value = { dockerImages: { abcdef0123456789ffff: { source: { directory: 'x' } } } };
});

describe('resolveEcsTaskPlatform (#1038)', () => {
  it('--platform > RuntimePlatform > unset', () => {
    expect(resolveEcsTaskPlatform(task(ASSET, 'X86_64'), 'linux/arm64')).toBe('linux/arm64');
    expect(resolveEcsTaskPlatform(task(ASSET, 'ARM64'), undefined)).toBe('linux/arm64');
    expect(resolveEcsTaskPlatform(task(ASSET, 'X86_64'), undefined)).toBe('linux/amd64');
    expect(resolveEcsTaskPlatform(task(ASSET), undefined)).toBeUndefined();
  });
});

describe('ecsAssetImageTag (#1038)', () => {
  it('suffixes the build architecture, and keeps the arch-less tag when none', () => {
    expect(ecsAssetImageTag('abcdef0123456789ffff', 'linux/arm64')).toBe(
      'cdkl-run-task-abcdef0123456789-arm64'
    );
    expect(ecsAssetImageTag('abcdef0123456789ffff', 'linux/amd64')).toBe(
      'cdkl-run-task-abcdef0123456789-amd64'
    );
    expect(ecsAssetImageTag('abcdef0123456789ffff', 'linux/arm64/v8')).toBe(
      'cdkl-run-task-abcdef0123456789-arm64-v8'
    );
    expect(ecsAssetImageTag('abcdef0123456789ffff', undefined)).toBe(
      'cdkl-run-task-abcdef0123456789'
    );
  });
});

describe('the image step uses the platform docker run gets (#1038)', () => {
  const cases: Array<[string, 'ARM64' | 'X86_64' | undefined, string | undefined, string | undefined]> = [
    ['RuntimePlatform ARM64, no flag', 'ARM64', undefined, 'linux/arm64'],
    ['RuntimePlatform X86_64, no flag', 'X86_64', undefined, 'linux/amd64'],
    ['--platform wins over RuntimePlatform', 'X86_64', 'linux/arm64', 'linux/arm64'],
    ['neither: no --platform anywhere', undefined, undefined, undefined],
  ];

  for (const [name, cpu, flag, expected] of cases) {
    it(`CDK-asset build: ${name}`, async () => {
      const t = task(ASSET, cpu);
      const out = new Map<string, string>();
      await prepareImages(t, out, {
        skipPull: false,
        ...(flag && { platformOverride: flag }),
      } as never);
      const buildOpts = stubs.buildDockerImage.mock.calls[0]![2] as { platform?: string; tag: string };
      expect(buildOpts.platform).toBe(expected);
      expect(runPlatform(t, flag)).toBe(expected);
      expect(out.get('app')).toBe(
        ecsAssetImageTag('abcdef0123456789ffff', expected)
      );
    });

    it(`public + ECR pulls: ${name}`, async () => {
      const pub = task({ kind: 'public', uri: 'public.ecr.aws/x/y:1' }, cpu);
      await prepareImages(pub, new Map(), { skipPull: false, ...(flag && { platformOverride: flag }) } as never);
      expect(stubs.pullImage).toHaveBeenCalledWith('public.ecr.aws/x/y:1', false, expected);

      const ecr = task({ kind: 'ecr', uri: '111122223333.dkr.ecr.us-east-1.amazonaws.com/r:1' }, cpu);
      await prepareImages(ecr, new Map(), { skipPull: false, ...(flag && { platformOverride: flag }) } as never);
      const ecrOpts = stubs.pullEcrImage.mock.calls[0]![1] as { platform?: string };
      expect(ecrOpts.platform).toBe(expected);
    });
  }

  it('with no resolved platform the tag follows the asset own platform (what the build uses)', async () => {
    manifestRef.value = {
      dockerImages: { abcdef0123456789ffff: { source: { directory: 'x', platform: 'linux/arm64' } } },
    };
    const out = new Map<string, string>();
    await prepareImages(task(ASSET), out, { skipPull: false } as never);
    expect(out.get('app')).toBe('cdkl-run-task-abcdef0123456789-arm64');
  });

  it('--no-build looks up the tag for the resolved architecture', async () => {
    await prepareImages(task(ASSET, 'ARM64'), new Map(), { skipPull: false, skipBuild: true } as never);
    await prepareImages(task(ASSET, 'X86_64'), new Map(), { skipPull: false, skipBuild: true } as never);
    expect(stubs.isImageInLocalCache.mock.calls.map((c) => c[0])).toEqual([
      'cdkl-run-task-abcdef0123456789-arm64',
      'cdkl-run-task-abcdef0123456789-amd64',
    ]);
    expect(stubs.buildDockerImage).not.toHaveBeenCalled();
  });
});

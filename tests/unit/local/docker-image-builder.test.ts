import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

// Mock the docker-cmd helpers used by buildDockerImage / isImageInLocalCache.
// `vi.mock` is hoisted ABOVE top-level `const`s, so the stub functions must
// be created via `vi.hoisted(...)` (the canonical vi.mock-factory-hoisting
// workaround).
const {
  mockRunDocker,
  mockSpawnStreaming,
  // Per-call selective failure on `runDockerStreaming` for the
  // `image inspect` (cache miss) flow.
  failureMatch,
} = vi.hoisted(() => ({
  mockRunDocker: vi.fn(),
  mockSpawnStreaming: vi.fn(),
  failureMatch: { match: undefined as ((args: string[]) => boolean) | undefined },
}));

vi.mock('../../../src/utils/docker-cmd.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/utils/docker-cmd.js')>(
    '../../../src/utils/docker-cmd.js'
  );
  return {
    ...actual,
    // The wrapper records every call AND honors per-test queue results
    // via `mockRunDocker.mockResolvedValueOnce` / `mockRejectedValueOnce`.
    // The `failureMatch` predicate is the per-args targeted failure path
    // for the `--no-build` cache-miss test (matches the args, fails only
    // for `image inspect`).
    runDockerStreaming: (args: string[], opts?: unknown) => {
      if (failureMatch.match && failureMatch.match(args)) {
        return Promise.reject(Object.assign(new Error('cache miss'), { stderr: 'No such image' }));
      }
      return mockRunDocker(args, opts);
    },
    spawnStreaming: mockSpawnStreaming,
  };
});

import {
  architectureToPlatform,
  platformTagSuffix,
  buildContainerImage,
  resetEmulationWarningsForTesting,
  warnIfEmulatedPlatform,
} from '../../../src/local/docker-image-builder.js';
import type { Logger } from '../../../src/utils/logger.js';
import { LocalInvokeBuildError } from '../../../src/utils/error-handler.js';
import { setAwsEmulatorServiceRouting } from '../../../src/utils/aws-proxy.js';
import { resetDockerRegistryConfigForTest } from '../../../src/utils/docker-registry-config.js';

beforeEach(() => {
  mockRunDocker.mockReset();
  mockRunDocker.mockResolvedValue({ stdout: '', stderr: '' });
  mockSpawnStreaming.mockReset();
  // Default: executable-mode `spawnStreaming` returns a tag matching the
  // executable's command so the re-tag branch sees `actualTag !== tag`
  // and computeLocalTag's executable-field branch is reachable. Tests
  // that need a specific stdout override per-call via mockResolvedValueOnce.
  mockSpawnStreaming.mockResolvedValue({ stdout: 'executable-output-tag\n', stderr: '' });
  failureMatch.match = undefined;
});

describe('architectureToPlatform', () => {
  it('maps x86_64 to linux/amd64', () => {
    expect(architectureToPlatform('x86_64')).toBe('linux/amd64');
  });
  it('maps arm64 to linux/arm64', () => {
    expect(architectureToPlatform('arm64')).toBe('linux/arm64');
  });
});

describe('platformTagSuffix (#1038)', () => {
  it('renders a tag-safe suffix, empty for no platform', () => {
    expect(platformTagSuffix('linux/arm64')).toBe('-arm64');
    expect(platformTagSuffix('linux/arm64/v8')).toBe('-arm64-v8');
    expect(platformTagSuffix(undefined)).toBe('');
  });
});

describe('warnIfEmulatedPlatform', () => {
  const realArch = process.arch;
  const setArch = (arch: string) => {
    Object.defineProperty(process, 'arch', { value: arch, configurable: true });
  };
  const fakeLogger = () => {
    const warn = vi.fn();
    return { logger: { warn } as unknown as Logger, warn };
  };

  beforeEach(() => {
    resetEmulationWarningsForTesting();
  });
  afterEach(() => {
    Object.defineProperty(process, 'arch', { value: realArch, configurable: true });
  });

  it('warns when the target platform arch differs from the host (amd64 on arm64 host)', () => {
    setArch('arm64');
    const { logger, warn } = fakeLogger();
    warnIfEmulatedPlatform('linux/amd64', { logger });
    expect(warn).toHaveBeenCalledTimes(1);
    const msg = warn.mock.calls[0][0] as string;
    expect(msg).toContain('linux/amd64');
    expect(msg).toContain('linux/arm64');
    expect(msg).toContain('emulation');
    expect(msg).toContain('Rosetta');
  });

  it('warns the other direction too (arm64 target on an amd64 host)', () => {
    setArch('x64');
    const { logger, warn } = fakeLogger();
    warnIfEmulatedPlatform('linux/arm64', { logger });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('linux/arm64');
  });

  it('does not warn when the target platform matches the host arch', () => {
    setArch('arm64');
    const { logger, warn } = fakeLogger();
    warnIfEmulatedPlatform('linux/arm64', { logger });
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not warn when no platform is resolved (docker picks the host arch)', () => {
    setArch('arm64');
    const { logger, warn } = fakeLogger();
    warnIfEmulatedPlatform(undefined, { logger });
    expect(warn).not.toHaveBeenCalled();
  });

  it('dedupes by platform so a warm pool / per-request boot warns once', () => {
    setArch('arm64');
    const { logger, warn } = fakeLogger();
    warnIfEmulatedPlatform('linux/amd64', { logger });
    warnIfEmulatedPlatform('linux/amd64', { logger, label: 'cdkl-fn-2' });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('includes the label in the message when provided', () => {
    setArch('arm64');
    const { logger, warn } = fakeLogger();
    warnIfEmulatedPlatform('linux/amd64', { logger, label: 'cdkl-MyFn-abc' });
    expect(warn.mock.calls[0][0]).toContain('cdkl-MyFn-abc');
  });
});

describe('buildContainerImage', () => {
  it('emits docker build with --platform from architecture (x86_64 → linux/amd64)', async () => {
    const tag = await buildContainerImage(
      { source: { directory: 'asset.x86' } },
      '/cdk.out',
      { architecture: 'x86_64' }
    );
    expect(tag).toMatch(/^cdkl-invoke-/);
    // The first runDocker call is the `docker build` invocation.
    const args = mockRunDocker.mock.calls[0]![0] as string[];
    expect(args[0]).toBe('build');
    expect(args).toContain('--platform');
    expect(args[args.indexOf('--platform') + 1]).toBe('linux/amd64');
  });

  it('emits docker build with --platform linux/arm64 for arm64', async () => {
    await buildContainerImage(
      { source: { directory: 'asset.arm' } },
      '/cdk.out',
      { architecture: 'arm64' }
    );
    const args = mockRunDocker.mock.calls[0]![0] as string[];
    expect(args[args.indexOf('--platform') + 1]).toBe('linux/arm64');
  });

  it('sets BUILDX_NO_DEFAULT_ATTESTATIONS=1 in the build env (CDK CLI parity)', async () => {
    await buildContainerImage(
      { source: { directory: 'asset.attest' } },
      '/cdk.out',
      { architecture: 'x86_64' }
    );
    const buildOpts = mockRunDocker.mock.calls[0]![1] as { env?: Record<string, string> };
    expect(buildOpts.env?.['BUILDX_NO_DEFAULT_ATTESTATIONS']).toBe('1');
  });

  // go-to-k/cdk-local#917: the build's docker config follows the workload's
  // ECR exception — the host's own when excepted, one with no ECR credential
  // when not (so a FROM in real ECR is never answered by the host's helper).
  it('routes the build docker config by the workload ECR exception under --aws-emulator', async () => {
    setAwsEmulatorServiceRouting({
      realServices: [],
      override: { endpoint: 'https://127.0.0.1:9403' },
      envOverrides: { Parameters: {}, Marked: { AWS_ENDPOINT_URL_ECR: 'real-aws' } },
    });
    try {
      await buildContainerImage({ source: { directory: 'asset.m' } }, '/cdk.out', {
        architecture: 'x86_64',
        workload: { logicalId: 'Marked' },
      });
      await buildContainerImage({ source: { directory: 'asset.u' } }, '/cdk.out', {
        architecture: 'x86_64',
        workload: { logicalId: 'Unmarked' },
      });
      const envOf = (i: number) =>
        (mockRunDocker.mock.calls[i]![1] as { env: Record<string, string | undefined> }).env;
      expect(envOf(0)['DOCKER_CONFIG']).toBe(process.env['DOCKER_CONFIG']);
      expect(envOf(1)['DOCKER_CONFIG']).toBeDefined();
      expect(envOf(1)['DOCKER_CONFIG']).not.toBe(process.env['DOCKER_CONFIG']);
      expect(envOf(1)['BUILDX_NO_DEFAULT_ATTESTATIONS']).toBe('1');
      // The `executable` arm (a script that runs `docker build` itself) gets
      // the same docker config.
      await buildContainerImage(
        { source: { executable: ['./build.sh'] } },
        '/cdk.out',
        { architecture: 'x86_64', workload: { logicalId: 'Unmarked' } }
      );
      const execOpts = mockSpawnStreaming.mock.calls[0]![2] as {
        env: Record<string, string | undefined>;
      };
      expect(execOpts.env['DOCKER_CONFIG']).toBe(envOf(1)['DOCKER_CONFIG']);
    } finally {
      setAwsEmulatorServiceRouting(undefined);
      resetDockerRegistryConfigForTest();
    }
  });

  it('returns a stable tag for the same source (cache reproducibility)', async () => {
    const a = await buildContainerImage(
      { source: { directory: 'asset.same' } },
      '/cdk.out',
      { architecture: 'x86_64' }
    );
    const b = await buildContainerImage(
      { source: { directory: 'asset.same' } },
      '/cdk.out',
      { architecture: 'x86_64' }
    );
    expect(a).toBe(b);
  });

  it('returns different tags for different build args', async () => {
    const a = await buildContainerImage(
      { source: { directory: 'asset.x', dockerBuildArgs: { FOO: 'bar' } } },
      '/cdk.out',
      { architecture: 'x86_64' }
    );
    const b = await buildContainerImage(
      { source: { directory: 'asset.x', dockerBuildArgs: { FOO: 'baz' } } },
      '/cdk.out',
      { architecture: 'x86_64' }
    );
    expect(a).not.toBe(b);
  });

  it('per-field fingerprint coverage: every documented source field individually busts the cache', async () => {
    // Catches a regression where a future refactor drops a `pushField` /
    // `pushMap` line from `computeLocalTag`. Walks every field of
    // `DockerImageAssetSource` and asserts the tag differs from a baseline.
    const baseline = await buildContainerImage(
      { source: { directory: 'asset.base' } },
      '/cdk.out',
      { architecture: 'x86_64' }
    );
    const variants: Array<{ name: string; src: object }> = [
      { name: 'directory', src: { directory: 'asset.different' } },
      { name: 'executable', src: { directory: 'asset.base', executable: ['./build.sh'] } },
      { name: 'dockerFile', src: { directory: 'asset.base', dockerFile: 'Other.Dockerfile' } },
      {
        name: 'dockerBuildTarget',
        src: { directory: 'asset.base', dockerBuildTarget: 'prod' },
      },
      { name: 'networkMode', src: { directory: 'asset.base', networkMode: 'host' } },
      { name: 'platform', src: { directory: 'asset.base', platform: 'linux/amd64' } },
      { name: 'dockerBuildSsh', src: { directory: 'asset.base', dockerBuildSsh: 'default' } },
      {
        name: 'dockerBuildArgs',
        src: { directory: 'asset.base', dockerBuildArgs: { K: 'V' } },
      },
      {
        name: 'dockerBuildContexts',
        src: { directory: 'asset.base', dockerBuildContexts: { src: '../src' } },
      },
      {
        name: 'dockerBuildSecrets',
        src: { directory: 'asset.base', dockerBuildSecrets: { id: 'src=x' } },
      },
      {
        name: 'dockerOutputs',
        src: { directory: 'asset.base', dockerOutputs: ['type=docker'] },
      },
      {
        name: 'cacheFrom',
        src: { directory: 'asset.base', cacheFrom: [{ type: 'registry' }] },
      },
      { name: 'cacheTo', src: { directory: 'asset.base', cacheTo: { type: 'inline' } } },
      { name: 'cacheDisabled', src: { directory: 'asset.base', cacheDisabled: true } },
    ];
    const tagsByField = new Map<string, string>();
    for (const v of variants) {
      const tag = await buildContainerImage({ source: v.src }, '/cdk.out', {
        architecture: 'x86_64',
      });
      tagsByField.set(v.name, tag);
      expect(tag, `${v.name} change should produce a tag different from baseline`).not.toBe(
        baseline
      );
    }
    // Every variant produces a UNIQUE tag (no two fields collide on the same digest).
    const uniqueTags = new Set([baseline, ...tagsByField.values()]);
    expect(uniqueTags.size).toBe(variants.length + 1);
  });

  it('returns different tags for different BuildKit fields (secrets / contexts / cache)', async () => {
    const base = await buildContainerImage(
      { source: { directory: 'asset.x' } },
      '/cdk.out',
      { architecture: 'x86_64' }
    );
    const withSecret = await buildContainerImage(
      { source: { directory: 'asset.x', dockerBuildSecrets: { npmrc: 'src=./.npmrc' } } },
      '/cdk.out',
      { architecture: 'x86_64' }
    );
    const withContext = await buildContainerImage(
      { source: { directory: 'asset.x', dockerBuildContexts: { sources: '../sources' } } },
      '/cdk.out',
      { architecture: 'x86_64' }
    );
    const noCache = await buildContainerImage(
      { source: { directory: 'asset.x', cacheDisabled: true } },
      '/cdk.out',
      { architecture: 'x86_64' }
    );
    // Each variant must bust the cache key so a Dockerfile change to one
    // of these fields gets rebuilt.
    expect(new Set([base, withSecret, withContext, noCache]).size).toBe(4);
  });

  it('wraps docker build failures in LocalInvokeBuildError', async () => {
    mockRunDocker.mockImplementationOnce(() =>
      Promise.reject(Object.assign(new Error('failed'), { stderr: 'Dockerfile syntax error' }))
    );
    await expect(
      buildContainerImage(
        { source: { directory: 'asset.bad' } },
        '/cdk.out',
        { architecture: 'x86_64' }
      )
    ).rejects.toBeInstanceOf(LocalInvokeBuildError);
  });

  describe('noBuild=true (--no-build)', () => {
    it('skips docker build and returns the cached tag (happy path)', async () => {
      const tag = await buildContainerImage(
        { source: { directory: 'asset.cached' } },
        '/cdk.out',
        { architecture: 'x86_64', noBuild: true }
      );
      expect(tag).toMatch(/^cdkl-invoke-/);
      // Exactly one runDocker call: `image inspect <tag>`. NO `build`.
      expect(mockRunDocker).toHaveBeenCalledTimes(1);
      const args = mockRunDocker.mock.calls[0]![0] as string[];
      expect(args).toEqual(['image', 'inspect', tag]);
    });

    it('errors clearly when the cached tag is missing', async () => {
      failureMatch.match = (args) => args[0] === 'image' && args[1] === 'inspect';
      await expect(
        buildContainerImage(
          { source: { directory: 'asset.missing' } },
          '/cdk.out',
          { architecture: 'x86_64', noBuild: true }
        )
      ).rejects.toThrow(/not in local registry.*--no-build is set/);
    });

    it('builds and keys the tag by an explicit platform override (#1038)', async () => {
      const source = { source: { directory: 'asset.override' } };
      const amd = await buildContainerImage(source, '/cdk.out', { architecture: 'arm64', noBuild: true });
      const sameAsAmd = await buildContainerImage(source, '/cdk.out', {
        architecture: 'x86_64',
        noBuild: true,
      });
      const v7 = await buildContainerImage(source, '/cdk.out', {
        architecture: 'arm64',
        platform: 'linux/arm/v7',
        noBuild: true,
      });
      const amdViaPlatform = await buildContainerImage(source, '/cdk.out', {
        architecture: 'arm64',
        platform: 'linux/amd64',
        noBuild: true,
      });
      // `platform: linux/amd64` is the x86_64 build, whatever `architecture` says.
      expect(amdViaPlatform).toBe(sameAsAmd);
      expect(new Set([amd, sameAsAmd, v7]).size).toBe(3);
    });

    it('never matches an image built for the other architecture (#1037)', async () => {
      const source = { source: { directory: 'asset.arch' } };
      const x86 = await buildContainerImage(source, '/cdk.out', {
        architecture: 'x86_64',
        noBuild: true,
      });
      const arm = await buildContainerImage(source, '/cdk.out', {
        architecture: 'arm64',
        noBuild: true,
      });
      expect(x86).not.toBe(arm);
      expect(mockRunDocker.mock.calls.map((c) => (c[0] as string[])[2])).toEqual([x86, arm]);
    });

    it('reuses the same tag noBuild produces as a no-noBuild build', async () => {
      const built = await buildContainerImage(
        { source: { directory: 'asset.match' } },
        '/cdk.out',
        { architecture: 'x86_64' }
      );
      const verified = await buildContainerImage(
        { source: { directory: 'asset.match' } },
        '/cdk.out',
        { architecture: 'x86_64', noBuild: true }
      );
      expect(built).toBe(verified);
    });
  });
});

// go-to-k/cdk-local#745: `buildContainerImage` is how `invoke`, `start-api`,
// the ALB / CloudFront front doors and `invoke-agentcore` / `start-agentcore`
// reach `buildDockerImage`, so it must FORWARD the containment bound. A
// dropped `assetOutdir` narrows to the manifest directory and refuses a
// cdk.Stage image, whose context CDK stages one level above its manifest.
describe('buildContainerImage — source.directory containment bound (#745)', () => {
  it('forwards assetOutdir, so a cdk.Stage context `../asset.<hash>` builds', async () => {
    await buildContainerImage(
      { source: { directory: '../asset.stagectx' } },
      '/tmp/cdkl-745-app/cdk.out/assembly-S',
      { architecture: 'x86_64', assetOutdir: '/tmp/cdkl-745-app/cdk.out' }
    );
    const build = mockRunDocker.mock.calls.find((c) => (c[0] as string[])[0] === 'build');
    expect((build![1] as { cwd: string }).cwd).toBe('/tmp/cdkl-745-app/cdk.out/asset.stagectx');
  });

  it('refuses the same context without assetOutdir, and an escaping one with it', async () => {
    await expect(
      buildContainerImage(
        { source: { directory: '../asset.stagectx' } },
        '/tmp/cdkl-745-app/cdk.out/assembly-S',
        { architecture: 'x86_64' }
      )
    ).rejects.toBeInstanceOf(LocalInvokeBuildError);
    await expect(
      buildContainerImage(
        { source: { directory: '../../victim' } },
        '/tmp/cdkl-745-app/cdk.out/assembly-S',
        { architecture: 'x86_64', assetOutdir: '/tmp/cdkl-745-app/cdk.out' }
      )
    ).rejects.toThrow(/Refusing to build it/);
    expect(mockRunDocker.mock.calls.some((c) => (c[0] as string[])[0] === 'build')).toBe(false);
  });
});

it('renders a control character in the asset directory flattened in a build-failure message (#745)', async () => {
  mockRunDocker.mockImplementation(async (args: string[]) => {
    if (args[0] === 'build') throw Object.assign(new Error('boom'), { stderr: 'boom' });
    return { stdout: '', stderr: '' };
  });
  const err = await buildContainerImage(
    { source: { directory: 'asset.x\x1b[2K\rFORGED' } },
    '/tmp/cdkl-745-app/cdk.out',
    { architecture: 'x86_64' }
  ).catch((e: unknown) => e as Error);
  expect((err as Error).message).toMatch(/docker build failed for container Lambda asset/);
  expect((err as Error).message).not.toMatch(/[\x1b\r]/);
});

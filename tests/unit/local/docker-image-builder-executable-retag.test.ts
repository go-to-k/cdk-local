import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

// Covers the `actualTag !== tag` re-tag branch of `buildContainerImage`
// (the `invoke` local container-Lambda build). In `executable` source mode
// the user script returns its own image tag on stdout; the builder then
// re-tags it to the deterministic `<resourceNamePrefix>-invoke-<hash>` tag so
// downstream `docker run` / `--no-build` cache reuse keep working unchanged.
// Ported from the consuming host (cdkd) alongside the docker-image-builder
// shim; the host's copy was deleted (cdk-local owns the impl, owns the test).

const { mockBuildDockerImage, mockRunDocker } = vi.hoisted(() => ({
  mockBuildDockerImage: vi.fn(),
  mockRunDocker: vi.fn(),
}));

// Mock the build path so we can control `actualTag` per-test.
vi.mock('../../../src/assets/docker-build.js', () => ({
  buildDockerImage: mockBuildDockerImage,
}));

// Mock the docker-cmd helper so the re-tag `docker tag <actualTag> <tag>`
// call lands in a captured mock instead of real docker.
vi.mock('../../../src/utils/docker-cmd.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/utils/docker-cmd.js')>(
    '../../../src/utils/docker-cmd.js'
  );
  return {
    ...actual,
    runDockerStreaming: mockRunDocker,
  };
});

// Silence the logger so tests don't dump WARN lines.
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    getLevel: () => 'info',
    child: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      getLevel: () => 'info',
    }),
  }),
}));

// Loaded at MODULE scope, not per-case (issue #615's sibling shape): an
// `await import` inside a test body charges the module graph's first load --
// vitest transform included -- to that case's 5000ms budget, the mechanism
// behind the 1-in-27 cfn-local-state-provider-load timeout. The `vi.mock`
// registrations above are hoisted, so import position does not affect them.
const { buildContainerImage } = await import('../../../src/local/docker-image-builder.js');

beforeEach(() => {
  mockBuildDockerImage.mockReset();
  mockRunDocker.mockReset();
  mockRunDocker.mockResolvedValue({ stdout: '', stderr: '' });
});

describe('docker-image-builder: executable source re-tag', () => {
  it('re-tags the executable-built image to the deterministic local tag', async () => {
    // Executable mode: script returned its own tag on stdout.
    mockBuildDockerImage.mockResolvedValueOnce('user-script-image:v1');
    const tag = await buildContainerImage(
      { source: { executable: ['./build.sh'] } },
      '/cdk.out',
      { architecture: 'x86_64' }
    );
    expect(tag).toMatch(/^cdkl-invoke-/);
    // Exactly one docker tag call with the right argv.
    const tagCall = mockRunDocker.mock.calls.find(
      ([args]) => Array.isArray(args) && args[0] === 'tag'
    );
    expect(tagCall).toBeDefined();
    expect(tagCall![0]).toEqual(['tag', 'user-script-image:v1', tag]);
  });

  it('skips the re-tag when actualTag matches the requested tag (directory mode)', async () => {
    // The build returns the input tag verbatim — re-tag is a no-op.
    mockBuildDockerImage.mockImplementationOnce(async (_asset, _ctx, opts) => opts.tag!);
    await buildContainerImage({ source: { directory: 'asset.x' } }, '/cdk.out', {
      architecture: 'x86_64',
    });
    const tagCall = mockRunDocker.mock.calls.find(
      ([args]) => Array.isArray(args) && args[0] === 'tag'
    );
    expect(tagCall).toBeUndefined();
  });

  it('wraps the docker tag failure with actualTag + requested tag in the message', async () => {
    mockBuildDockerImage.mockResolvedValueOnce('user-script-image:v1');
    mockRunDocker.mockImplementationOnce(async (args: string[]) => {
      if (args[0] === 'tag') {
        const err = Object.assign(new Error('tag failed'), { stderr: 'permission denied' });
        throw err;
      }
      return { stdout: '', stderr: '' };
    });
    await expect(
      buildContainerImage({ source: { executable: ['./build.sh'] } }, '/cdk.out', {
        architecture: 'x86_64',
      })
    ).rejects.toThrow(/re-tagging user-script-image:v1 → cdkl-invoke-/);
  });

  it('renders a forging actualTag as one JSON literal and escapes the stderr (#761)', async () => {
    mockBuildDockerImage.mockResolvedValueOnce("img'forged");
    mockRunDocker.mockImplementationOnce(async () => {
      throw Object.assign(new Error('tag failed'), { stderr: 'denied\u001b[2K\rINFO ok' });
    });
    await expect(
      buildContainerImage({ source: { executable: ['./build.sh'] } }, '/cdk.out', {
        architecture: 'x86_64',
      })
    ).rejects.toThrow(
      /re-tagging "img'forged" → cdkl-invoke-[0-9a-f]+: denied\\u001b\[2K\\u000dINFO ok$/
    );
  });

  it('refuses an actualTag docker would not read as one image operand, before docker tag', async () => {
    mockBuildDockerImage.mockResolvedValueOnce("img' x\u001b[2Kforged");
    await expect(
      buildContainerImage({ source: { executable: ['./build.sh'] } }, '/cdk.out', {
        architecture: 'x86_64',
      })
    ).rejects.toThrow(/^A container has the image reference "img' x \[2Kforged", which is not a valid/);
    expect(mockRunDocker.mock.calls.some((c) => (c[0] as string[])[0] === 'tag')).toBe(false);
  });

  it('prints a plain actualTag bare and a plain stderr unchanged (#761)', async () => {
    mockBuildDockerImage.mockResolvedValueOnce('user-script-image:v1');
    mockRunDocker.mockImplementationOnce(async () => {
      throw Object.assign(new Error('tag failed'), { stderr: 'permission denied' });
    });
    await expect(
      buildContainerImage({ source: { executable: ['./build.sh'] } }, '/cdk.out', {
        architecture: 'x86_64',
      })
    ).rejects.toThrow(
      /^docker tag failed re-tagging user-script-image:v1 → cdkl-invoke-[0-9a-f]+: permission denied$/
    );
  });
});

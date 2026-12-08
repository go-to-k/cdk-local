// go-to-k/cdk-local#1038 class sites outside the ECS task runner: start-api's
// ZIP base-image pre-pull fetches each variant the pool runs, and a
// start-service `--watch` reload rebuilds an `--image-override` for the
// platform the re-synthesized task runs as (else the live replicas' platform).
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const { pullImageMock } = vi.hoisted(() => ({ pullImageMock: vi.fn(async () => undefined) }));
vi.mock('../../../src/local/docker-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/local/docker-runner.js')>()),
  pullImage: pullImageMock,
}));

const { prepullZipBaseImages } = await import('../../../src/cli/commands/local-start-api.js');
const { reloadPlatformFor, liveReplicaPlatform } = await import(
  '../../../src/cli/commands/ecs-service-emulator.js'
);
const { promoteSoftReloadOnPlatformChange } = await import(
  '../../../src/local/source-change-classifier.js'
);
const { getLogger } = await import('../../../src/utils/logger.js');

beforeEach(() => pullImageMock.mockClear());

describe('prepullZipBaseImages (#1038)', () => {
  const zip = (runtime: string, architecture: 'x86_64' | 'arm64') =>
    ({ kind: 'zip', lambda: { runtime, architecture } }) as never;

  it('pulls one variant per image + platform, the one the pool runs', async () => {
    await prepullZipBaseImages(
      [
        zip('nodejs20.x', 'arm64'),
        zip('nodejs20.x', 'x86_64'),
        zip('nodejs20.x', 'arm64'),
        { kind: 'image' } as never,
      ],
      false
    );
    const calls = pullImageMock.mock.calls.map((c) => [c[1], c[2]]);
    expect(calls).toEqual([
      [false, 'linux/arm64'],
      [false, 'linux/amd64'],
    ]);
    expect(new Set(pullImageMock.mock.calls.map((c) => c[0])).size).toBe(1);
  });
});

describe('reloadPlatformFor (#1038)', () => {
  const base = {
    target: 'S:Svc',
    stacks: [],
    extraStateProviders: undefined,
    logger: getLogger(),
  };
  const task = (cpu?: 'ARM64' | 'X86_64') => ({
    task: cpu ? { runtimePlatform: { cpuArchitecture: cpu, operatingSystemFamily: 'LINUX' } } : {},
  });

  it('--platform wins without resolving anything', async () => {
    const peek = vi.fn();
    expect(
      await reloadPlatformFor({
        ...base,
        options: { platform: 'linux/amd64' } as never,
        livePlatform: 'linux/arm64',
        peek: peek as never,
      })
    ).toBe('linux/amd64');
    expect(peek).not.toHaveBeenCalled();
  });

  it('follows the re-synthesized RuntimePlatform, and none means the host', async () => {
    const at = async (cpu?: 'ARM64' | 'X86_64') =>
      reloadPlatformFor({
        ...base,
        options: {} as never,
        livePlatform: 'linux/arm64',
        peek: (async () => task(cpu)) as never,
      });
    expect(await at('X86_64')).toBe('linux/amd64');
    expect(await at('ARM64')).toBe('linux/arm64');
    expect(await at()).toBeUndefined();
  });

  it('falls back to the live replicas platform when the fresh resolution fails', async () => {
    expect(
      await reloadPlatformFor({
        ...base,
        options: {} as never,
        livePlatform: 'linux/amd64',
        peek: (async () => undefined) as never,
      })
    ).toBe('linux/amd64');
  });
});

describe('liveReplicaPlatform: the live platform survives rolls (#1038)', () => {
  const service = (cpu: 'ARM64' | 'X86_64') =>
    ({
      task: { runtimePlatform: { cpuArchitecture: cpu, operatingSystemFamily: 'LINUX' } },
    }) as never;
  const soft = { kind: 'soft-reload' as const, reason: 's', newAssetSourceDir: '/d' };

  it('reads the live replica stamp, not the boot-time descriptor', () => {
    // Booted ARM64; a roll moved the replicas to amd64.
    const ctl = { service: service('ARM64'), runState: { replicas: [{ deployedPlatform: 'linux/amd64' }] } };
    expect(liveReplicaPlatform(ctl, undefined)).toBe('linux/amd64');
  });

  it('A -> B -> A: switching back is still a rebuild, the replicas run B', () => {
    const ctl = { service: service('ARM64'), runState: { replicas: [{ deployedPlatform: 'linux/amd64' }] } };
    const v = promoteSoftReloadOnPlatformChange(soft, 'linux/arm64', liveReplicaPlatform(ctl, undefined));
    expect(v.kind).toBe('rebuild');
    // And a later edit that keeps B stays a soft reload.
    expect(
      promoteSoftReloadOnPlatformChange(soft, 'linux/amd64', liveReplicaPlatform(ctl, undefined)).kind
    ).toBe('soft-reload');
  });

  it('skips a shutting-down replica, and falls back to the descriptor without a stamp', () => {
    const ctl = {
      service: service('X86_64'),
      runState: { replicas: [{ shuttingDown: true, deployedPlatform: 'linux/arm64' }, {}] },
    };
    expect(liveReplicaPlatform(ctl, undefined)).toBe('linux/amd64');
    expect(liveReplicaPlatform({ ...ctl, runState: { replicas: [] } }, 'linux/arm64')).toBe('linux/arm64');
  });
});

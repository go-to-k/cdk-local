import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const { execFileMock, streamMock } = vi.hoisted(() => ({
  execFileMock: vi.fn(),
  streamMock: vi.fn(),
}));

vi.mock('node:child_process', () => ({
  execFile: (...rest: unknown[]) => {
    const cb = rest[rest.length - 1] as (
      err: Error | null,
      result?: { stdout: string; stderr: string }
    ) => void;
    try {
      cb(null, { stdout: execFileMock(rest[1] as string[]) as string, stderr: '' });
    } catch (err) {
      cb(err as Error);
    }
  },
  spawn: vi.fn(),
}));
vi.mock('../../../src/utils/docker-cmd.js', async (importActual) => ({
  ...(await importActual<object>()),
  runDockerStreaming: streamMock,
}));

const PROBE = ['version', '--format', '{{.Server.Arch}}'];
const image = (arch: string): string =>
  `amazon/amazon-ecs-local-container-endpoints:latest-${arch}`;
const archDescriptor = Object.getOwnPropertyDescriptor(process, 'arch')!;

function givenArch(host: string, engine: string | Error): void {
  Object.defineProperty(process, 'arch', { ...archDescriptor, value: host });
  execFileMock.mockImplementation((args: string[]) => {
    if (args.join(' ') !== PROBE.join(' ')) return 'id\n';
    if (engine instanceof Error) throw engine;
    return `${engine}\n`;
  });
}

/** The engine probe is cached per module instance. */
async function freshEcsNetwork(): Promise<typeof import('../../../src/local/ecs-network.js')> {
  vi.resetModules();
  return import('../../../src/local/ecs-network.js');
}

function expectSidecar(arch: string): void {
  expect(streamMock.mock.calls[0]![0]).toEqual(['pull', '--platform', `linux/${arch}`, image(arch)]);
  const run = execFileMock.mock.calls.map((c) => c[0] as string[]).find((a) => a[0] === 'run')!;
  expect(run.at(-1)).toBe(image(arch));
  expect(run[run.indexOf('--platform') + 1]).toBe(`linux/${arch}`);
}

beforeEach(() => {
  execFileMock.mockReset();
  streamMock.mockReset();
  streamMock.mockResolvedValue({ stdout: '', stderr: '' });
});

afterEach(() => {
  Object.defineProperty(process, 'arch', archDescriptor);
});

describe('metadata sidecar image and platform', () => {
  it.each([
    ['arm64', 'x64', 'arm64'],
    ['aarch64', 'x64', 'arm64'],
    ['amd64', 'arm64', 'amd64'],
    ['x86_64', 'arm64', 'amd64'],
  ])('follows the engine (%s) over the host (%s)', async (engine, host, expected) => {
    givenArch(host, engine);
    await (await freshEcsNetwork()).createTaskNetwork();
    expectSidecar(expected);
  });

  it.each([
    ['arm64', '<no value>', 'arm64'],
    ['x64', '<no value>', 'amd64'],
    ['arm64', new Error("can't evaluate field Arch"), 'arm64'],
    ['x64', new Error("can't evaluate field Arch"), 'amd64'],
  ])('falls back to the host (%s) when the engine reports %s', async (host, engine, expected) => {
    givenArch(host, engine);
    await (await freshEcsNetwork()).createTaskNetwork();
    expectSidecar(expected);
  });

  it('applies to the shared service network', async () => {
    givenArch('x64', 'arm64');
    await (await freshEcsNetwork()).createSharedSvcNetwork();
    expectSidecar('arm64');
  });

  it('probes the engine once per process', async () => {
    givenArch('x64', 'arm64');
    const { createTaskNetwork } = await freshEcsNetwork();
    await createTaskNetwork();
    await createTaskNetwork();
    const probes = execFileMock.mock.calls.filter((c) => (c[0] as string[])[0] === 'version');
    expect(probes).toEqual([[PROBE]]);
  });
});

import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import type { ResolvedLambda, ResolvedZipLambda } from '../../../src/local/lambda-resolver.js';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';

// Mock the docker / RIE boundary so the runner can be exercised without Docker.
const {
  runDetachedMock,
  pickFreePortMock,
  removeContainerMock,
  pullImageMock,
  streamLogsMock,
  waitForRieReadyMock,
  invokeRieMock,
  rieWrapMock,
} = vi.hoisted(() => ({
  rieWrapMock: vi.fn(),
  runDetachedMock: vi.fn(),
  pickFreePortMock: vi.fn(),
  removeContainerMock: vi.fn(),
  pullImageMock: vi.fn(),
  streamLogsMock: vi.fn(() => () => undefined),
  waitForRieReadyMock: vi.fn(),
  invokeRieMock: vi.fn(),
}));

vi.mock('../../../src/local/docker-runner.js', () => ({
  runDetached: runDetachedMock,
  pickFreePort: pickFreePortMock,
  removeContainer: removeContainerMock,
  pullImage: pullImageMock,
  streamLogs: streamLogsMock,
}));

vi.mock('../../../src/local/rie-client.js', () => ({
  waitForRieReady: waitForRieReadyMock,
  invokeRie: invokeRieMock,
}));

// The IMAGE plan's ECR fallback and the RIE mount (#867) without docker.
vi.mock('../../../src/local/ecr-puller.js', () => ({
  parseEcrUri: vi.fn(() => ({ accountId: '111122223333', region: 'us-east-1' })),
  // A ref distinct from Code.ImageUri: the wrap must get the image `docker run` starts.
  pullEcrImage: vi.fn(() => Promise.resolve('local/pulled:tag')),
}));
vi.mock('../../../src/local/rie-mount.js', () => ({ resolveRieWrap: rieWrapMock }));

// #1038: the IMAGE plan's local-build branch (only reached when a test gives
// the Lambda an asset manifest path).
const buildContainerImageMock = vi.hoisted(() => vi.fn(async () => 'cdkl-invoke-built'));
vi.mock('../../../src/local/docker-image-builder.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/local/docker-image-builder.js')>()),
  buildContainerImage: buildContainerImageMock,
}));
vi.mock('../../../src/assets/asset-manifest-loader.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/assets/asset-manifest-loader.js')>()),
  AssetManifestLoader: class {
    async loadStackManifest(): Promise<unknown> {
      return { dockerImages: {} };
    }
  },
  getDockerImageBySourceHash: vi.fn(() => ({ hash: 'h', asset: { source: { directory: 'd' } } })),
}));

vi.mock('../../../src/local/runtime-image.js', () => ({
  resolveRuntimeImage: vi.fn(() => 'public.ecr.aws/lambda/nodejs:20'),
  resolveRuntimeCodeMountPath: vi.fn(() => '/var/task'),
  resolveRuntimeFileExtension: vi.fn(() => '.js'),
}));

const { createFrontDoorLambdaRunner } = await import(
  '../../../src/local/front-door-lambda-runner.js'
);
const { resetEmbedConfig, setEmbedConfig } = await import('../../../src/local/embed-config.js');
const { recordAssumedRole, resetWorkloadIdentity } = await import(
  '../../../src/utils/workload-identity.js'
);
const { getLogger } = await import('../../../src/utils/logger.js');

// A real on-disk asset directory: resolveZipImagePlan now stats codePath (to
// distinguish an unzipped dir from a `.zip` file via materializeAssetCodeDir),
// so the fixture must exist on disk like a real resolved CDK asset.
let codeDir: string;

function zipLambda(overrides: Partial<ResolvedZipLambda> = {}): ResolvedZipLambda {
  return {
    kind: 'zip',
    stack: { stackName: 'S' } as unknown as StackInfo,
    logicalId: 'EchoFn',
    resource: { Type: 'AWS::Lambda::Function', Properties: {} },
    memoryMb: 128,
    timeoutSec: 10,
    layers: [],
    runtime: 'nodejs20.x',
    handler: 'index.handler',
    codePath: codeDir,
    architecture: 'x86_64',
    ...overrides,
  } as ResolvedZipLambda;
}

beforeEach(() => {
  codeDir = mkdtempSync(join(tmpdir(), 'cdkl-fd-code-'));
  writeFileSync(join(codeDir, 'index.js'), 'exports.handler = () => {};');
  runDetachedMock.mockReset().mockResolvedValue('container-abc');
  pickFreePortMock.mockReset().mockResolvedValue(54321);
  removeContainerMock.mockReset().mockResolvedValue(undefined);
  pullImageMock.mockReset().mockResolvedValue(undefined);
  waitForRieReadyMock.mockReset().mockResolvedValue(undefined);
  invokeRieMock.mockReset().mockResolvedValue({ payload: { statusCode: 200 }, raw: '{}' });
  rieWrapMock.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  if (codeDir) rmSync(codeDir, { recursive: true, force: true });
});

describe('createFrontDoorLambdaRunner', () => {
  it('boots a ZIP Lambda container (pull + run + wait for RIE) on start()', async () => {
    const runner = createFrontDoorLambdaRunner(zipLambda(), { containerHost: '127.0.0.1' });
    await runner.start();

    // Pull + run pin the platform to the Lambda's declared architecture so a
    // provided.* bootstrap does not hit an "exec format error" on a host whose
    // native arch differs.
    expect(pullImageMock).toHaveBeenCalledWith(
      'public.ecr.aws/lambda/nodejs:20',
      false,
      'linux/amd64'
    );
    expect(runDetachedMock).toHaveBeenCalledTimes(1);
    const runArgs = runDetachedMock.mock.calls[0]![0];
    expect(runArgs.image).toBe('public.ecr.aws/lambda/nodejs:20');
    expect(runArgs.platform).toBe('linux/amd64');
    expect(runArgs.cmd).toEqual(['index.handler']);
    expect(runArgs.mounts).toEqual([
      { hostPath: codeDir, containerPath: '/var/task', readOnly: true },
    ]);
    expect(runArgs.hostPort).toBe(54321);
    expect(runArgs.env.AWS_LAMBDA_FUNCTION_NAME).toBe('EchoFn');
    expect(waitForRieReadyMock).toHaveBeenCalledWith('127.0.0.1', 54321, 30_000);
  });

  it('pins --platform to the declared arm64 architecture for a ZIP Lambda', async () => {
    const runner = createFrontDoorLambdaRunner(zipLambda({ architecture: 'arm64' }), {
      containerHost: '127.0.0.1',
    });
    await runner.start();
    expect(pullImageMock).toHaveBeenCalledWith(
      'public.ecr.aws/lambda/nodejs:20',
      false,
      'linux/arm64'
    );
    expect(runDetachedMock.mock.calls[0]![0].platform).toBe('linux/arm64');
  });

  it('extracts a .zip-packaged asset and mounts the extracted dir, cleaning it up on stop()', async () => {
    // A `Code.fromAsset('bundle.zip')` Lambda: codePath points at the zip FILE,
    // which must be extracted before the bind-mount (a zip cannot be mounted as
    // a dir). The extracted temp dir is removed on stop().
    const zipPath = join(codeDir, 'asset.deadbeef.zip');
    writeFileSync(zipPath, zipSync({ 'index.js': strToU8('exports.handler = () => {};') }));

    const runner = createFrontDoorLambdaRunner(zipLambda({ codePath: zipPath }), {
      containerHost: '127.0.0.1',
    });
    await runner.start();

    const mount = runDetachedMock.mock.calls[0]![0].mounts[0];
    expect(mount.containerPath).toBe('/var/task');
    // The mount is a freshly-extracted dir, NOT the zip file itself.
    expect(mount.hostPath).not.toBe(zipPath);
    expect(existsSync(join(mount.hostPath, 'index.js'))).toBe(true);

    const extracted = mount.hostPath;
    await runner.stop();
    expect(existsSync(extracted)).toBe(false);
  });

  it('uses a caller-provided containerEnv overlay + forwards sensitiveEnvKeys (issue #380)', async () => {
    const containerEnv = {
      AWS_LAMBDA_FUNCTION_NAME: 'EchoFn',
      TABLE_NAME: 'deployed-table',
      AWS_ACCESS_KEY_ID: 'AKIA',
      SECRET_VALUE: 'shh',
    };
    const runner = createFrontDoorLambdaRunner(zipLambda(), {
      containerHost: '127.0.0.1',
      containerEnv,
      sensitiveEnvKeys: new Set(['SECRET_VALUE']),
    });
    await runner.start();

    const runArgs = runDetachedMock.mock.calls[0]![0];
    // The overlay REPLACES the runner's default base (it already carries the
    // AWS_LAMBDA_* identity vars from resolveLambdaContainerEnv).
    expect(runArgs.env).toEqual(containerEnv);
    expect(runArgs.env.TABLE_NAME).toBe('deployed-table');
    // Sensitive keys are forwarded so they stay off the docker run argv.
    expect(runArgs.sensitiveEnvKeys).toEqual(new Set(['SECRET_VALUE']));
  });

  it('is idempotent — a second start() does not boot a second container', async () => {
    const runner = createFrontDoorLambdaRunner(zipLambda(), { containerHost: '127.0.0.1' });
    await runner.start();
    await runner.start();
    expect(runDetachedMock).toHaveBeenCalledTimes(1);
  });

  it('passes skipPull through when --no-pull is set', async () => {
    const runner = createFrontDoorLambdaRunner(zipLambda(), {
      containerHost: '127.0.0.1',
      skipPull: true,
    });
    await runner.start();
    expect(pullImageMock).toHaveBeenCalledWith('public.ecr.aws/lambda/nodejs:20', true, 'linux/amd64');
  });

  it('invoke() POSTs the event to RIE and returns the parsed payload', async () => {
    invokeRieMock.mockResolvedValue({ payload: { statusCode: 201, body: 'hi' }, raw: '{}' });
    const runner = createFrontDoorLambdaRunner(zipLambda(), { containerHost: '127.0.0.1' });
    await runner.start();
    const payload = await runner.invoke({ path: '/' });
    expect(invokeRieMock).toHaveBeenCalledTimes(1);
    const [host, port, event, timeoutMs] = invokeRieMock.mock.calls[0]!;
    expect(host).toBe('127.0.0.1');
    expect(port).toBe(54321);
    expect(event).toEqual({ path: '/' });
    // default timeout = max(30s, timeoutSec*2*1000) = 30s for timeoutSec=10.
    expect(timeoutMs).toBe(30_000);
    expect(payload).toEqual({ statusCode: 201, body: 'hi' });
  });

  it('renders the logical id bare when plain and as a JSON literal when forging (#761)', async () => {
    const plain = createFrontDoorLambdaRunner(zipLambda(), { containerHost: '127.0.0.1' });
    await expect(plain.invoke({})).rejects.toThrow(
      'FrontDoorLambdaRunner(EchoFn).invoke called before start() completed.'
    );
    const forged = createFrontDoorLambdaRunner(zipLambda({ logicalId: "a' b" }), {
      containerHost: '127.0.0.1',
    });
    await expect(forged.invoke({})).rejects.toThrow(
      `FrontDoorLambdaRunner("a' b").invoke called before start() completed.`
    );
  });

  it('invoke() before start() throws (rather than hitting an undefined port)', async () => {
    const runner = createFrontDoorLambdaRunner(zipLambda(), { containerHost: '127.0.0.1' });
    await expect(runner.invoke({})).rejects.toThrow(/before start/);
  });

  it('cleans up the container when RIE never becomes ready', async () => {
    waitForRieReadyMock.mockRejectedValue(new Error('RIE timeout'));
    const runner = createFrontDoorLambdaRunner(zipLambda(), { containerHost: '127.0.0.1' });
    await expect(runner.start()).rejects.toThrow(/RIE timeout/);
    expect(removeContainerMock).toHaveBeenCalledWith('container-abc');
  });

  it('stop() removes the container and is idempotent', async () => {
    const runner = createFrontDoorLambdaRunner(zipLambda(), { containerHost: '127.0.0.1' });
    await runner.start();
    await runner.stop();
    await runner.stop();
    expect(removeContainerMock).toHaveBeenCalledTimes(1);
    expect(removeContainerMock).toHaveBeenCalledWith('container-abc');
  });

  it('rejects start() after stop()', async () => {
    const runner = createFrontDoorLambdaRunner(zipLambda(), { containerHost: '127.0.0.1' });
    await runner.stop();
    await expect(runner.start()).rejects.toThrow(/after stop/);
  });
});

describe('createFrontDoorLambdaRunner — caller workload identity (go-to-k/cdk-local#783)', () => {
  const KEYS = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN'] as const;
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    process.env['AWS_ACCESS_KEY_ID'] = 'AKIAROLE';
    process.env['AWS_SECRET_ACCESS_KEY'] = 'roleSecret';
    process.env['AWS_SESSION_TOKEN'] = 'roleToken';
    resetWorkloadIdentity();
    resetEmbedConfig();
  });

  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    resetWorkloadIdentity();
    resetEmbedConfig();
    vi.restoreAllMocks();
  });

  it('caller mode restores the caller triple in the forwarded env (not the role)', async () => {
    setEmbedConfig({ workloadIdentity: 'caller' });
    recordAssumedRole({ accessKeyId: 'AKIACALLER', secretAccessKey: 'callerSecret' });
    await createFrontDoorLambdaRunner(zipLambda(), { containerHost: '127.0.0.1' }).start();
    const env = runDetachedMock.mock.calls[0]![0].env;
    expect(env.AWS_ACCESS_KEY_ID).toBe('AKIACALLER');
    expect(env.AWS_SECRET_ACCESS_KEY).toBe('callerSecret');
    expect('AWS_SESSION_TOKEN' in env).toBe(false);
  });

  it('caller mode with no static caller triple strips the triple and warns once', async () => {
    setEmbedConfig({ workloadIdentity: 'caller' });
    recordAssumedRole(undefined);
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
    await createFrontDoorLambdaRunner(zipLambda(), { containerHost: '127.0.0.1' }).start();
    const env = runDetachedMock.mock.calls[0]![0].env;
    expect('AWS_ACCESS_KEY_ID' in env).toBe(false);
    expect('AWS_SECRET_ACCESS_KEY' in env).toBe(false);
    expect('AWS_SESSION_TOKEN' in env).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('role mode forwards the process env as before', async () => {
    recordAssumedRole({ accessKeyId: 'AKIACALLER', secretAccessKey: 'callerSecret' });
    await createFrontDoorLambdaRunner(zipLambda(), { containerHost: '127.0.0.1' }).start();
    const env = runDetachedMock.mock.calls[0]![0].env;
    expect(env.AWS_ACCESS_KEY_ID).toBe('AKIAROLE');
    expect(env.AWS_SESSION_TOKEN).toBe('roleToken');
  });
});

describe('createFrontDoorLambdaRunner — container-image Lambda under the mounted RIE (#867)', () => {
  const RIE = '/var/rapid/aws-lambda-rie';
  const IMAGE = '111122223333.dkr.ecr.us-east-1.amazonaws.com/repo:tag';
  function imageLambda(): ResolvedLambda {
    return {
      kind: 'image',
      stack: { stackName: 'S' } as unknown as StackInfo,
      logicalId: 'ImgFn',
      resource: { Type: 'AWS::Lambda::Function', Properties: {} },
      memoryMb: 128,
      timeoutSec: 10,
      layers: [],
      imageUri: IMAGE,
      imageConfig: { command: ['h'], entryPoint: ['/custom', '-x'], workingDirectory: '/w' },
      architecture: 'arm64',
    } as unknown as ResolvedLambda;
  }

  it('mounts the RIE read-only, makes it the entrypoint and hands it the effective program', async () => {
    const mount = { hostPath: '/cache/aws-lambda-rie', containerPath: RIE, readOnly: true as const };
    rieWrapMock.mockResolvedValue({ mount, entryPoint: [RIE], cmd: ['/custom', '-x', 'h'] });
    const runner = createFrontDoorLambdaRunner(imageLambda(), {
      containerHost: '127.0.0.1',
      skipPull: true,
    });
    await runner.start();
    expect(rieWrapMock).toHaveBeenCalledWith({
      image: 'local/pulled:tag',
      platform: 'linux/arm64',
      entryPoint: ['/custom', '-x'],
      command: ['h'],
      skipPull: true,
    });
    const runArgs = runDetachedMock.mock.calls[0]![0];
    expect(runArgs.mounts).toEqual([mount]);
    expect(runArgs.entryPoint).toEqual([RIE]);
    expect(runArgs.cmd).toEqual(['/custom', '-x', 'h']);
    expect(runArgs.workingDir).toBe('/w');
  });

  it('pulls and runs the --platform override, not the declared architecture (#1038)', async () => {
    const { pullEcrImage } = await import('../../../src/local/ecr-puller.js');
    vi.mocked(pullEcrImage).mockClear();
    const runner = createFrontDoorLambdaRunner(imageLambda(), {
      containerHost: '127.0.0.1',
      platformOverride: 'linux/amd64',
    });
    await runner.start();
    expect(vi.mocked(pullEcrImage).mock.calls[0]![1]).toMatchObject({ platform: 'linux/amd64' });
    expect(runDetachedMock.mock.calls[0]![0].platform).toBe('linux/amd64');
  });

  it('builds a local asset for the --platform override it runs as (#1038)', async () => {
    buildContainerImageMock.mockClear();
    const lambda = {
      ...imageLambda(),
      stack: { stackName: 'S', assetManifestPath: '/cdk.out/S.assets.json' },
    } as unknown as ResolvedLambda;
    const runner = createFrontDoorLambdaRunner(lambda, {
      containerHost: '127.0.0.1',
      platformOverride: 'linux/amd64',
    });
    await runner.start();
    expect(buildContainerImageMock.mock.calls[0]![2]).toMatchObject({ platform: 'linux/amd64' });
    expect(runDetachedMock.mock.calls[0]![0].platform).toBe('linux/amd64');
  });

  it('keeps the ImageConfig shape when no wrap resolves', async () => {
    const runner = createFrontDoorLambdaRunner(imageLambda(), { containerHost: '127.0.0.1' });
    await runner.start();
    expect(rieWrapMock.mock.calls[0]![0]).toMatchObject({ skipPull: false });
    const runArgs = runDetachedMock.mock.calls[0]![0];
    expect(runArgs.mounts).toEqual([]);
    expect(runArgs.entryPoint).toEqual(['/custom', '-x']);
    expect(runArgs.cmd).toEqual(['h']);
  });
});

// go-to-k/cdk-local#973: start-alb / start-cloudfront boot their Lambda targets
// before serving, so a signal's cleanup can call stop() while start() is still
// in `docker run`.
describe('createFrontDoorLambdaRunner — stop() during start() (#973)', () => {
  it('waits for a `docker run` in flight and removes the container it returns', async () => {
    let finish!: (id: string) => void;
    runDetachedMock.mockImplementationOnce(() => new Promise<string>((r) => (finish = r)));
    const runner = createFrontDoorLambdaRunner(zipLambda(), { containerHost: '127.0.0.1' });
    const starting = runner.start();
    for (let i = 0; i < 50 && runDetachedMock.mock.calls.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(runDetachedMock).toHaveBeenCalledTimes(1);
    const stopping = runner.stop();
    finish('cid-late');
    await stopping;
    expect(removeContainerMock).toHaveBeenCalledWith('cid-late');
    await expect(starting).rejects.toMatchObject({ code: 'FRONT_DOOR_LAMBDA_STOPPED' });
    expect(waitForRieReadyMock).not.toHaveBeenCalled();
  });

  it('a `docker run` that fails after stop() is removed by its cdkl- name', async () => {
    let fail!: (e: Error) => void;
    runDetachedMock.mockImplementationOnce(() => new Promise<string>((_r, j) => (fail = j)));
    const runner = createFrontDoorLambdaRunner(zipLambda(), { containerHost: '127.0.0.1' });
    const starting = runner.start();
    for (let i = 0; i < 50 && runDetachedMock.mock.calls.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const name = runDetachedMock.mock.calls[0]![0].name as string;
    const stopping = runner.stop();
    fail(new Error('docker run failed: exit signal SIGINT'));
    await stopping;
    expect(name).toMatch(/^cdkl-alblambda-EchoFn-\d+-\d+$/);
    expect(removeContainerMock).toHaveBeenCalledWith(name);
    await expect(starting).rejects.toThrow('SIGINT');
  });

  it('stop() before the run begins refuses it: no container is started', async () => {
    let releasePort!: (p: number) => void;
    pickFreePortMock.mockImplementationOnce(() => new Promise<number>((r) => (releasePort = r)));
    const runner = createFrontDoorLambdaRunner(zipLambda(), { containerHost: '127.0.0.1' });
    const starting = runner.start();
    for (let i = 0; i < 50 && pickFreePortMock.mock.calls.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    await runner.stop();
    releasePort(54321);
    await expect(starting).rejects.toMatchObject({ code: 'FRONT_DOOR_LAMBDA_STOPPED' });
    expect(runDetachedMock).not.toHaveBeenCalled();
  });

  it('stop() while the plan resolves removes the tmpdir the plan materialized', async () => {
    // A `.zip` asset is extracted to a tmpdir BEFORE the base-image pull; stop()
    // during that pull sees no plan yet, so start() must remove the tmpdir.
    const zipPath = join(codeDir, 'asset.deadbeef.zip');
    writeFileSync(zipPath, zipSync({ 'index.js': strToU8('exports.handler = () => {};') }));
    let releasePull!: () => void;
    pullImageMock.mockImplementationOnce(() => new Promise<void>((r) => (releasePull = r)));
    const before = new Set(readdirSync(tmpdir()));
    const runner = createFrontDoorLambdaRunner(zipLambda({ codePath: zipPath }), {
      containerHost: '127.0.0.1',
    });
    const starting = runner.start();
    for (let i = 0; i < 50 && pullImageMock.mock.calls.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    // Only this run's extraction dir: parallel suites create tmpdirs too.
    const created = readdirSync(tmpdir()).filter(
      (d) => !before.has(d) && d.startsWith('cdkl-lambda-zip-')
    );
    expect(created.length).toBeGreaterThan(0);
    await runner.stop();
    releasePull();
    await expect(starting).rejects.toThrow('stopped while starting');
    for (const d of created) expect(existsSync(join(tmpdir(), d))).toBe(false);
    expect(runDetachedMock).not.toHaveBeenCalled();
  });
});

import { describe, it, expect, vi } from 'vite-plus/test';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';
import type { ResolvedDistribution, ResolvedOrigin } from '../../../src/local/cloudfront-resolver.js';

// Site-level binding test for the deployed-S3 read-through origin wiring
// (issue #405): resolveDeployedS3Origins promotes an `s3-unresolved` origin to
// `s3-deployed` by reading the bucket's physical name from `--from-cfn-stack`
// state, and annotateDeployedS3Origins re-applies that promotion on a `--watch`
// reload (the pure resolver re-emits the origin as `s3-unresolved`). The state
// provider is mocked so no real AWS is touched.

const { createProviderMock, readerMock, bucketResolverMock, profileRegionMock } = vi.hoisted(() => ({
  createProviderMock: vi.fn(),
  profileRegionMock: vi.fn(async () => undefined as string | undefined),
  // Stub the reader so the binding test can assert the options threaded into it
  // (cache flag, region, credentials) without building a real S3 client.
  readerMock: vi.fn(() => {
    const fn = (async () => ({ statusCode: 404, headers: {}, body: Buffer.alloc(0) })) as never;
    (fn as { close: unknown }).close = async (): Promise<void> => undefined;
    (fn as { clearCache: unknown }).clearCache = (): void => undefined;
    return fn;
  }),
  // Stub the GetDistributionConfig fallback (no real CloudFront call).
  bucketResolverMock: vi.fn(async () => undefined as string | undefined),
}));

// Only the provider dispatcher is stubbed; the state-source predicates run for
// real, so "is a state source active?" is decided by the options bag itself.
vi.mock('../../../src/utils/profile-region.js', () => ({ resolveProfileRegion: profileRegionMock }));
vi.mock('../../../src/cli/commands/local-state-source.js', async (importActual) => ({
  ...(await importActual<typeof import('../../../src/cli/commands/local-state-source.js')>()),
  createLocalStateProvider: createProviderMock,
}));

vi.mock('../../../src/local/cloudfront-s3-origin.js', () => ({
  createS3OriginReader: readerMock,
}));

vi.mock('../../../src/local/cloudfront-distribution-config.js', () => ({
  resolveDeployedOriginBucket: bucketResolverMock,
}));

const { resolveDeployedS3Origins, annotateDeployedS3Origins, warnUnusedCacheOrigin, warnUnsupported } =
  await import(
  '../../../src/cli/commands/local-start-cloudfront.js'
);
const { setLogger } = await import('../../../src/utils/logger.js');

const logger = { info: vi.fn(), warn: vi.fn() } as never;

function distribution(origin: ResolvedOrigin): ResolvedDistribution {
  return {
    logicalId: 'Dist',
    stackName: 'Stack',
    behaviors: [{ targetOriginId: 'o1' }],
    origins: new Map([['o1', origin]]),
    customErrorResponses: [],
  };
}

const stacks = [{ stackName: 'Stack', region: 'us-west-2' } as StackInfo];

describe('resolveDeployedS3Origins', () => {
  it('promotes an s3-unresolved origin to s3-deployed using the state physical id', async () => {
    createProviderMock.mockReturnValue({
      dispose: vi.fn(),
      load: vi.fn().mockResolvedValue({ resources: { Bucket123: { physicalId: 'my-site-bucket' } } }),
    });
    const dist = distribution({ kind: 's3-unresolved', originId: 'o1', bucketLogicalId: 'Bucket123' });

    const { readers, buckets } = await resolveDeployedS3Origins(
      dist,
      stacks,
      { fromCfnStack: 'Stack' } as never,
      undefined,
      logger
    );

    expect(dist.origins.get('o1')).toEqual({
      kind: 's3-deployed',
      originId: 'o1',
      bucketName: 'my-site-bucket',
    });
    expect(readers.has('o1')).toBe(true);
    expect(buckets.get('o1')).toBe('my-site-bucket');
  });

  it("an env-agnostic stack reads CloudFormation in the --profile's region, as every command does (#1054)", async () => {
    profileRegionMock.mockResolvedValueOnce('eu-west-1');
    createProviderMock.mockReturnValue({ dispose: vi.fn(), load: vi.fn().mockResolvedValue(undefined) });
    const dist = distribution({ kind: 's3-unresolved', originId: 'o1', bucketLogicalId: 'Bucket123' });
    await resolveDeployedS3Origins(
      dist,
      [{ stackName: 'Stack' } as StackInfo],
      { fromCfnStack: true, profile: 'p' } as never,
      undefined,
      logger
    );
    expect(profileRegionMock).toHaveBeenCalledWith('p');
    expect(createProviderMock.mock.calls.at(-1)![2]).toBe('eu-west-1');
  });

  it('is a no-op without --from-cfn-stack (stays s3-unresolved)', async () => {
    const dist = distribution({ kind: 's3-unresolved', originId: 'o1', bucketLogicalId: 'Bucket123' });

    const { readers } = await resolveDeployedS3Origins(dist, stacks, {} as never, undefined, logger);

    expect(dist.origins.get('o1')?.kind).toBe('s3-unresolved');
    expect(readers.size).toBe(0);
  });

  it("promotes the origin under a host's extra state provider, with no --from-cfn-stack (go-to-k/cdk-local#699)", async () => {
    const load = vi.fn().mockResolvedValue({
      resources: { Bucket123: { physicalId: 'host-state-bucket' } },
    });
    createProviderMock.mockReturnValue({ load, dispose: vi.fn() });
    const providers = { fromState: vi.fn() };
    const dist = distribution({ kind: 's3-unresolved', originId: 'o1', bucketLogicalId: 'Bucket123' });

    const { readers, buckets } = await resolveDeployedS3Origins(
      dist,
      stacks,
      { fromState: true, stateBucket: 'b' } as never,
      undefined,
      logger,
      providers
    );

    // The dispatcher was handed the host's registry and the full bag.
    expect(createProviderMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ fromState: true, stateBucket: 'b' }),
      'Stack',
      'us-west-2',
      providers
    );
    // The provider is no longer pinned to real AWS (`realAwsOnly` is gone).
    expect(createProviderMock.mock.calls.at(-1)).toHaveLength(4);
    expect(dist.origins.get('o1')?.kind).toBe('s3-deployed');
    expect(readers.has('o1')).toBe(true);
    expect(buckets.get('o1')).toBe('host-state-bucket');
    // The info line names the flag that is actually active.
    expect((logger as { info: ReturnType<typeof vi.fn> }).info).toHaveBeenLastCalledWith(
      expect.stringContaining('on demand under --from-state.')
    );
  });

  it('disposes the provider it loaded, and falls back to the state record region for the reader', async () => {
    const dispose = vi.fn();
    createProviderMock.mockReturnValue({
      dispose,
      load: vi.fn().mockResolvedValue({
        region: 'eu-west-1',
        resources: { Bucket123: { physicalId: 'b' } },
      }),
    });
    readerMock.mockClear();
    const dist = distribution({ kind: 's3-unresolved', originId: 'o1', bucketLogicalId: 'Bucket123' });
    // An env-agnostic stack: no synth region.
    await resolveDeployedS3Origins(
      dist,
      [{ stackName: 'Stack' } as StackInfo],
      { fromState: true } as never,
      undefined,
      logger,
      { fromState: vi.fn() }
    );
    expect(dispose).toHaveBeenCalledOnce();
    expect(readerMock).toHaveBeenCalledWith('b', expect.objectContaining({ region: 'eu-west-1' }));
  });

  it("stays a no-op when the host's provider is registered but its flag is off", async () => {
    createProviderMock.mockClear();
    const dist = distribution({ kind: 's3-unresolved', originId: 'o1', bucketLogicalId: 'Bucket123' });

    const { readers } = await resolveDeployedS3Origins(
      dist,
      stacks,
      { fromState: false } as never,
      undefined,
      logger,
      { fromState: vi.fn() }
    );

    expect(createProviderMock).not.toHaveBeenCalled();
    expect(dist.origins.get('o1')?.kind).toBe('s3-unresolved');
    expect(readers.size).toBe(0);
  });

  it('leaves the origin unresolved when the bucket physical id is not in state', async () => {
    createProviderMock.mockReturnValue({
      dispose: vi.fn(),
      load: vi.fn().mockResolvedValue({ resources: {} }),
    });
    const dist = distribution({ kind: 's3-unresolved', originId: 'o1', bucketLogicalId: 'Bucket123' });

    const { readers, buckets } = await resolveDeployedS3Origins(
      dist,
      stacks,
      { fromCfnStack: 'Stack' } as never,
      undefined,
      logger
    );

    expect(dist.origins.get('o1')?.kind).toBe('s3-unresolved');
    expect(readers.size).toBe(0);
    expect(buckets.size).toBe(0);
  });

  it('does not touch an origin that already has a local source', async () => {
    createProviderMock.mockReturnValue({
      dispose: vi.fn(),
      load: vi.fn().mockResolvedValue({ resources: {} }),
    });
    const dist = distribution({ kind: 's3', originId: 'o1', localDirs: ['/tmp/site'] });

    const { readers } = await resolveDeployedS3Origins(
      dist,
      stacks,
      { fromCfnStack: 'Stack' } as never,
      undefined,
      logger
    );

    expect(dist.origins.get('o1')?.kind).toBe('s3');
    expect(readers.size).toBe(0);
  });

  it('uses a literal bucketName from the DomainName directly (external/imported bucket)', async () => {
    createProviderMock.mockReturnValue({
      dispose: vi.fn(),
      load: vi.fn().mockResolvedValue({ resources: {} }),
    });
    readerMock.mockClear();
    const dist = distribution({ kind: 's3-unresolved', originId: 'o1', bucketName: 'ext-bucket' });

    const { readers, buckets } = await resolveDeployedS3Origins(
      dist,
      stacks,
      { fromCfnStack: 'Stack' } as never,
      undefined,
      logger
    );

    expect(buckets.get('o1')).toBe('ext-bucket');
    expect(readers.has('o1')).toBe(true);
    expect(readerMock).toHaveBeenCalledWith('ext-bucket', expect.anything());
    expect(dist.origins.get('o1')).toMatchObject({ kind: 's3-deployed', bucketName: 'ext-bucket' });
  });

  it('falls back to GetDistributionConfig for a deployedConfigOnly origin (pure intrinsic)', async () => {
    createProviderMock.mockReturnValue({
      dispose: vi.fn(),
      load: vi.fn().mockResolvedValue({ resources: { Dist: { physicalId: 'E123ABC' } } }),
    });
    bucketResolverMock.mockResolvedValueOnce('resolved-from-config');
    readerMock.mockClear();
    const dist = distribution({ kind: 's3-unresolved', originId: 'o1', deployedConfigOnly: true });

    const { buckets } = await resolveDeployedS3Origins(
      dist,
      stacks,
      { fromCfnStack: 'Stack' } as never,
      undefined,
      logger
    );

    expect(bucketResolverMock).toHaveBeenCalledWith(
      expect.objectContaining({ distributionId: 'E123ABC', originId: 'o1' })
    );
    expect(buckets.get('o1')).toBe('resolved-from-config');
    expect(dist.origins.get('o1')).toMatchObject({
      kind: 's3-deployed',
      bucketName: 'resolved-from-config',
    });
  });

  it('leaves a deployedConfigOnly origin unresolved when GetDistributionConfig cannot resolve it', async () => {
    createProviderMock.mockReturnValue({
      dispose: vi.fn(),
      load: vi.fn().mockResolvedValue({ resources: { Dist: { physicalId: 'E123ABC' } } }),
    });
    bucketResolverMock.mockResolvedValueOnce(undefined);
    const dist = distribution({ kind: 's3-unresolved', originId: 'o1', deployedConfigOnly: true });

    const { readers } = await resolveDeployedS3Origins(
      dist,
      stacks,
      { fromCfnStack: 'Stack' } as never,
      undefined,
      logger
    );

    expect(dist.origins.get('o1')?.kind).toBe('s3-unresolved');
    expect(readers.size).toBe(0);
  });

  it('threads extraStateProviders into createLocalStateProvider (host --from-state parity, issue #426)', async () => {
    createProviderMock.mockReturnValue({
      dispose: vi.fn(),
      load: vi.fn().mockResolvedValue({ resources: { Bucket123: { physicalId: 'b' } } }),
    });
    createProviderMock.mockClear();
    const extraStateProviders = { marker: 'providers' } as never;

    await resolveDeployedS3Origins(
      distribution({ kind: 's3-unresolved', originId: 'o1', bucketLogicalId: 'Bucket123' }),
      stacks,
      { fromCfnStack: 'Stack' } as never,
      undefined,
      logger,
      extraStateProviders
    );

    expect(createProviderMock).toHaveBeenCalledWith(
      expect.anything(),
      'Stack',
      'us-west-2',
      extraStateProviders
    );
    // No `realAwsOnly` behaviour argument: the S3 origin client routes per
    // service (emulator unless S3 is excepted), so its names resolve per service.
    expect(createProviderMock.mock.calls.at(-1)).toHaveLength(4);
  });

  it('threads cache: true into the reader only when --cache-origin is set', async () => {
    createProviderMock.mockReturnValue({
      dispose: vi.fn(),
      load: vi.fn().mockResolvedValue({ resources: { Bucket123: { physicalId: 'b' } } }),
    });

    readerMock.mockClear();
    await resolveDeployedS3Origins(
      distribution({ kind: 's3-unresolved', originId: 'o1', bucketLogicalId: 'Bucket123' }),
      stacks,
      { fromCfnStack: 'Stack', cacheOrigin: true } as never,
      undefined,
      logger
    );
    expect(readerMock).toHaveBeenCalledWith('b', expect.objectContaining({ cache: true }));

    readerMock.mockClear();
    await resolveDeployedS3Origins(
      distribution({ kind: 's3-unresolved', originId: 'o1', bucketLogicalId: 'Bucket123' }),
      stacks,
      { fromCfnStack: 'Stack' } as never,
      undefined,
      logger
    );
    const opts = readerMock.mock.calls[0]?.[1] as { cache?: boolean } | undefined;
    expect(opts?.cache).toBeUndefined();
  });
});

describe('annotateDeployedS3Origins', () => {
  it('re-promotes a reloaded s3-unresolved origin to s3-deployed from the boot map', () => {
    const dist = distribution({ kind: 's3-unresolved', originId: 'o1', bucketLogicalId: 'Bucket123' });
    annotateDeployedS3Origins(dist, new Map([['o1', 'my-site-bucket']]));
    expect(dist.origins.get('o1')).toEqual({
      kind: 's3-deployed',
      originId: 'o1',
      bucketName: 'my-site-bucket',
    });
  });

  it('does not override an origin that resolved a local source on reload', () => {
    const dist = distribution({ kind: 's3', originId: 'o1', localDirs: ['/tmp/site'] });
    annotateDeployedS3Origins(dist, new Map([['o1', 'my-site-bucket']]));
    expect(dist.origins.get('o1')?.kind).toBe('s3');
  });
});

describe('warnUnusedCacheOrigin', () => {
  function captureWarns(): string[] {
    const warns: string[] = [];
    setLogger({
      info: () => undefined,
      warn: (m: string) => warns.push(m),
      error: () => undefined,
      debug: () => undefined,
    } as never);
    return warns;
  }

  it('warns when --cache-origin is set without --from-cfn-stack (no-op flag)', () => {
    const warns = captureWarns();
    warnUnusedCacheOrigin({ cacheOrigin: true } as never);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('--cache-origin has no effect without --from-cfn-stack');
  });

  it('is silent when --cache-origin is set WITH --from-cfn-stack', () => {
    const warns = captureWarns();
    warnUnusedCacheOrigin({ cacheOrigin: true, fromCfnStack: 'Stack' } as never);
    expect(warns).toHaveLength(0);
  });

  it("is silent when --cache-origin is set with a host's active state provider (go-to-k/cdk-local#699)", () => {
    const warns = captureWarns();
    warnUnusedCacheOrigin({ cacheOrigin: true, fromState: true } as never, { fromState: vi.fn() });
    expect(warns).toHaveLength(0);
  });

  it("names the host's flag beside --from-cfn-stack when no state source is active", () => {
    const warns = captureWarns();
    warnUnusedCacheOrigin({ cacheOrigin: true } as never, { fromState: vi.fn() });
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('no effect without --from-cfn-stack or --from-state');
  });

  it('is silent when --cache-origin is not set', () => {
    const warns = captureWarns();
    warnUnusedCacheOrigin({} as never);
    expect(warns).toHaveLength(0);
  });
});

describe('warnUnsupported — unresolved S3 origin remedy (go-to-k/cdkd#4967)', () => {
  function captured(): string[] {
    const warns: string[] = [];
    setLogger({
      info: () => undefined,
      warn: (m: string) => warns.push(m),
      error: () => undefined,
      debug: () => undefined,
    } as never);
    return warns;
  }
  const unresolved = (): ResolvedDistribution =>
    distribution({ kind: 's3-unresolved', originId: 'o1', bucketLogicalId: 'Bucket123' });

  it("names a host's state flag beside --from-cfn-stack", () => {
    const warns = captured();
    warnUnsupported(unresolved(), { fromState: vi.fn() });
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('Pass --from-cfn-stack or --from-state to serve the deployed bucket');
  });

  it('names only --from-cfn-stack for the standalone CLI', () => {
    const warns = captured();
    warnUnsupported(unresolved());
    expect(warns[0]).toContain('Pass --from-cfn-stack to serve the deployed bucket');
  });
});

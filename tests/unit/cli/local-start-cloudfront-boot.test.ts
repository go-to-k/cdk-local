import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResolvedDistribution, ResolvedOrigin } from '../../../src/local/cloudfront-resolver.js';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';

// Mock the two external boundaries `bootLambdaUrlOrigins` drives: the Lambda
// resolver and the RIE runner factory. We assert the orchestration (dedup,
// pure-S3 short-circuit, partial-boot rollback) without any Docker.
const { resolveLambdaTargetMock, createRunnerMock, resolveContainerEnvMock, runners } = vi.hoisted(
  () => ({
    resolveLambdaTargetMock: vi.fn(),
    createRunnerMock: vi.fn(),
    resolveContainerEnvMock: vi.fn(),
    runners: [] as Array<{
      logicalId: string;
      start: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
      invoke: ReturnType<typeof vi.fn>;
    }>,
  })
);

vi.mock('../../../src/local/lambda-resolver.js', () => ({
  resolveLambdaTarget: resolveLambdaTargetMock,
}));
vi.mock('../../../src/local/front-door-lambda-runner.js', () => ({
  createFrontDoorLambdaRunner: createRunnerMock,
}));
// bootLambdaUrlOrigins imports ONLY `resolveLambdaContainerEnv` (a value) from
// local-invoke.js — the rest are erased types — so a minimal module mock is safe.
vi.mock('../../../src/cli/commands/local-invoke.js', () => ({
  resolveLambdaContainerEnv: resolveContainerEnvMock,
}));

const {
  bootLambdaUrlOrigins,
  bootLambdaEdgeFunctions,
  buildLambdaEnvOptions,
  buildLambdaBootOptions,
  warnUnusedEnvVars,
} = await import(
  '../../../src/cli/commands/local-start-cloudfront.js'
);

function distributionWith(origins: ResolvedOrigin[]): ResolvedDistribution {
  return {
    logicalId: 'Dist',
    stackName: 'Stack',
    behaviors: [],
    origins: new Map(origins.map((o) => [o.originId, o])),
    customErrorResponses: [],
  };
}

const stacks: StackInfo[] = [
  { stackName: 'Stack', displayName: 'Stack', artifactId: 'Stack', template: {}, dependencyNames: [] },
];
const bootOpts = { containerHost: '127.0.0.1', skipPull: false, envOptions: {} };

beforeEach(() => {
  resolveLambdaTargetMock.mockReset();
  createRunnerMock.mockReset();
  resolveContainerEnvMock.mockReset();
  runners.length = 0;
  resolveLambdaTargetMock.mockImplementation((id: string) => ({ logicalId: id.slice(id.indexOf(':') + 1) }));
  // The shared env resolver is exercised in its own tests; here it is a stub so
  // the orchestration (dedup / rollback) is isolated from state/STS resolution.
  resolveContainerEnvMock.mockResolvedValue({
    env: {},
    sensitiveEnvKeys: [],
    assumeRoleApplied: false,
  });
  createRunnerMock.mockImplementation((lambda: { logicalId: string }) => {
    const runner = {
      logicalId: lambda.logicalId,
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      invoke: vi.fn().mockResolvedValue({ statusCode: 200, body: '' }),
    };
    runners.push(runner);
    return runner;
  });
});

describe('bootLambdaUrlOrigins', () => {
  it('boots no container for a pure-S3 distribution (stays Docker-free)', async () => {
    const dist = distributionWith([{ kind: 's3', originId: 'o1', localDirs: ['/tmp/x'] }]);
    const { invokers, runners: r } = await bootLambdaUrlOrigins(dist, stacks, bootOpts);
    expect(invokers.size).toBe(0);
    expect(r).toHaveLength(0);
    expect(createRunnerMock).not.toHaveBeenCalled();
    expect(resolveLambdaTargetMock).not.toHaveBeenCalled();
  });

  it('resolves the container env per backing Lambda and threads it into the runner (issue #380)', async () => {
    resolveContainerEnvMock.mockResolvedValue({
      env: { TABLE_NAME: 'deployed-table', AWS_ACCESS_KEY_ID: 'AKIA' },
      sensitiveEnvKeys: ['SECRET_VALUE'],
      assumeRoleApplied: true,
    });
    const dist = distributionWith([
      { kind: 'lambda-url', originId: 'a', functionLogicalId: 'Fn', functionUrlLogicalId: 'FnUrl' },
    ]);
    const envOptions = { fromCfnStack: 'MyStack', assumeRole: true as const, region: 'us-east-1' };
    const profileCredentials = { accessKeyId: 'AK', secretAccessKey: 'SK' };
    await bootLambdaUrlOrigins(dist, stacks, {
      containerHost: '127.0.0.1',
      skipPull: false,
      envOptions,
      profileCredentials,
    });
    // The shared resolver is called with the resolved Lambda + the threaded
    // state/assume-role options + the profile credentials.
    expect(resolveContainerEnvMock).toHaveBeenCalledWith(
      { logicalId: 'Fn' },
      envOptions,
      profileCredentials,
      undefined
    );
    // The resolver's env + sensitive keys reach the runner factory.
    const runnerOpts = createRunnerMock.mock.calls[0]![1];
    expect(runnerOpts.containerEnv).toEqual({
      TABLE_NAME: 'deployed-table',
      AWS_ACCESS_KEY_ID: 'AKIA',
    });
    expect(runnerOpts.sensitiveEnvKeys).toEqual(new Set(['SECRET_VALUE']));
  });

  it('boots one runner per UNIQUE backing function (dedups shared functions)', async () => {
    const dist = distributionWith([
      { kind: 'lambda-url', originId: 'a', functionLogicalId: 'Fn', functionUrlLogicalId: 'FnUrlA' },
      { kind: 'lambda-url', originId: 'b', functionLogicalId: 'Fn', functionUrlLogicalId: 'FnUrlB' },
      { kind: 'lambda-url', originId: 'c', functionLogicalId: 'Other', functionUrlLogicalId: 'OtherUrl' },
    ]);
    const { invokers, runners: r } = await bootLambdaUrlOrigins(dist, stacks, bootOpts);
    expect(r).toHaveLength(2); // Fn + Other, NOT three
    expect(invokers.has('Fn')).toBe(true);
    expect(invokers.has('Other')).toBe(true);
    for (const runner of r) expect(runner.start).toHaveBeenCalledOnce();
  });

  it('stops already-started runners and throws when a later boot fails (partial-boot rollback)', async () => {
    let call = 0;
    createRunnerMock.mockImplementation((lambda: { logicalId: string }) => {
      call += 1;
      const willFail = call === 2;
      const runner = {
        logicalId: lambda.logicalId,
        start: willFail
          ? vi.fn().mockRejectedValue(new Error('docker daemon not running'))
          : vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue(undefined),
        invoke: vi.fn(),
      };
      runners.push(runner);
      return runner;
    });
    const dist = distributionWith([
      { kind: 'lambda-url', originId: 'a', functionLogicalId: 'First', functionUrlLogicalId: 'U1' },
      { kind: 'lambda-url', originId: 'b', functionLogicalId: 'Second', functionUrlLogicalId: 'U2' },
    ]);
    // Wraps the underlying failure (the cause's message is surfaced) in a
    // LocalStartCloudFrontError naming the function that failed to boot.
    await expect(bootLambdaUrlOrigins(dist, stacks, bootOpts)).rejects.toThrow(
      /Failed to boot the Lambda Function URL origin's backing function Second.*docker daemon not running/
    );
    // The first (successfully started) runner is torn down on the rollback.
    expect(runners[0]!.stop).toHaveBeenCalledOnce();
  });
});

describe('bootLambdaUrlOrigins failure names the function through displayIdent (#761)', () => {
  async function failMessage(functionLogicalId: string): Promise<string> {
    createRunnerMock.mockImplementation((lambda: { logicalId: string }) => ({
      logicalId: lambda.logicalId,
      start: vi.fn().mockRejectedValue(new Error('boom')),
      stop: vi.fn().mockResolvedValue(undefined),
      invoke: vi.fn(),
    }));
    const dist = distributionWith([
      { kind: 'lambda-url', originId: 'a', functionLogicalId, functionUrlLogicalId: 'U1' },
    ]);
    const err = await bootLambdaUrlOrigins(dist, stacks, bootOpts).then(
      () => undefined,
      (e: unknown) => e
    );
    return (err as Error).message;
  }

  it('renders a plain id bare', async () => {
    expect(await failMessage('Plain')).toContain("backing function Plain: boom");
  });

  it('renders a forging id as one JSON literal', async () => {
    expect(await failMessage("a' b")).toContain(`backing function "a' b": boom`);
  });
});

describe('backing functions resolve within the distribution stack (go-to-k/cdk-local#798)', () => {
  const twoStacks: StackInfo[] = [
    ...stacks,
    { stackName: 'Other', displayName: 'Other', artifactId: 'Other', template: {}, dependencyNames: [] },
  ];

  it('bootLambdaUrlOrigins qualifies the Function URL origin target with the distribution stack', async () => {
    const dist = distributionWith([
      { kind: 'lambda-url', originId: 'a', functionLogicalId: 'Fn', functionUrlLogicalId: 'FnUrl' },
    ]);
    await bootLambdaUrlOrigins(dist, twoStacks, bootOpts);
    expect(resolveLambdaTargetMock).toHaveBeenCalledWith('Stack:Fn', twoStacks);
  });

  it('bootLambdaEdgeFunctions qualifies the Lambda@Edge target with the distribution stack', async () => {
    const dist: ResolvedDistribution = {
      ...distributionWith([{ kind: 's3', originId: 'o1', localDirs: ['/tmp/x'] }]),
      behaviors: [
        { targetOriginId: 'o1', lambdaEdge: { viewerRequest: { functionLogicalId: 'EdgeFn', includeBody: false } } } as never,
      ],
    };
    await bootLambdaEdgeFunctions(dist, twoStacks, bootOpts);
    expect(resolveLambdaTargetMock).toHaveBeenCalledWith('Stack:EdgeFn', twoStacks);
  });
});

describe("host extra state providers reach the Lambda container env (go-to-k/cdk-local#699)", () => {
  const providers = { fromState: vi.fn() };

  it('bootLambdaUrlOrigins forwards the registry to the shared env resolver', async () => {
    const dist = distributionWith([
      { kind: 'lambda-url', originId: 'a', functionLogicalId: 'Fn', functionUrlLogicalId: 'FnUrl' },
    ]);
    await bootLambdaUrlOrigins(dist, stacks, { ...bootOpts, extraStateProviders: providers });
    expect(resolveContainerEnvMock).toHaveBeenCalledWith(
      { logicalId: 'Fn' },
      bootOpts.envOptions,
      undefined,
      providers
    );
  });

  it('bootLambdaEdgeFunctions forwards the registry to the shared env resolver', async () => {
    const dist: ResolvedDistribution = {
      ...distributionWith([{ kind: 's3', originId: 'o1', localDirs: ['/tmp/x'] }]),
      behaviors: [
        {
          targetOriginId: 'o1',
          lambdaEdge: {
            viewerRequest: { functionLogicalId: 'EdgeFn', includeBody: false },
          },
        } as never,
      ],
    };
    await bootLambdaEdgeFunctions(dist, stacks, { ...bootOpts, extraStateProviders: providers });
    expect(resolveContainerEnvMock).toHaveBeenCalledWith(
      { logicalId: 'EdgeFn' },
      bootOpts.envOptions,
      undefined,
      providers
    );
  });

  it("buildLambdaEnvOptions carries the host's own fields when providers are registered", () => {
    const options = {
      fromState: true,
      stateBucket: 'my-state-bucket',
      statePrefix: 'cdkd',
      region: 'us-east-1',
      port: '3000',
    } as never;
    expect(buildLambdaEnvOptions(options, providers)).toMatchObject({
      fromState: true,
      stateBucket: 'my-state-bucket',
      statePrefix: 'cdkd',
      region: 'us-east-1',
    });
  });

  it('buildLambdaEnvOptions stays an exact allow-list with no providers registered', () => {
    const options = {
      fromState: true,
      fromCfnStack: 'MyStack',
      region: 'us-east-1',
      port: '3000',
    } as never;
    expect(buildLambdaEnvOptions(options, undefined)).toEqual({
      fromCfnStack: 'MyStack',
      region: 'us-east-1',
    });
  });

  it('buildLambdaBootOptions publishes origin containers on loopback whatever --host is', () => {
    for (const host of ['0.0.0.0', '192.168.1.5', '127.0.0.1']) {
      const boot = buildLambdaBootOptions({ host, port: '3000' } as never, undefined, undefined);
      expect(boot.containerHost).toBe('127.0.0.1');
    }
  });

  it('buildLambdaBootOptions carries the registry the command hands both boot paths', () => {
    const options = { host: '127.0.0.1', pull: false, fromState: true } as never;
    const boot = buildLambdaBootOptions(options, undefined, providers);
    expect(boot.extraStateProviders).toBe(providers);
    expect(boot.skipPull).toBe(true);
    expect(boot.envOptions).toMatchObject({ fromState: true });
    expect('extraStateProviders' in buildLambdaBootOptions(options, undefined, undefined)).toBe(false);
  });
});

describe('--env-vars reaches the origin containers, not Lambda@Edge (go-to-k/cdk-local#863)', () => {
  const edgeDist = (): ResolvedDistribution => ({
    ...distributionWith([
      { kind: 'lambda-url', originId: 'a', functionLogicalId: 'Fn', functionUrlLogicalId: 'FnUrl' },
    ]),
    behaviors: [
      {
        targetOriginId: 'a',
        lambdaEdge: { viewerRequest: { functionLogicalId: 'EdgeFn', includeBody: false } },
      } as never,
    ],
  });
  const withEnv = buildLambdaBootOptions(
    { host: '127.0.0.1', pull: true, envVars: './env.json', fromCfnStack: 'S' } as never,
    undefined,
    undefined
  );

  it('buildLambdaEnvOptions carries --env-vars into the shared env options', () => {
    expect(withEnv.envOptions).toEqual({ fromCfnStack: 'S', envVars: './env.json' });
    expect('envVars' in buildLambdaEnvOptions({ fromCfnStack: 'S' } as never, undefined)).toBe(false);
  });

  it('bootLambdaUrlOrigins resolves the Function URL Lambda env with --env-vars', async () => {
    await bootLambdaUrlOrigins(edgeDist(), stacks, withEnv);
    expect(resolveContainerEnvMock).toHaveBeenCalledWith(
      { logicalId: 'Fn' },
      { fromCfnStack: 'S', envVars: './env.json' },
      undefined,
      undefined
    );
  });

  it('bootLambdaEdgeFunctions resolves the edge Lambda env WITHOUT --env-vars', async () => {
    await bootLambdaEdgeFunctions(edgeDist(), stacks, withEnv);
    expect(resolveContainerEnvMock).toHaveBeenCalledWith(
      { logicalId: 'EdgeFn' },
      { fromCfnStack: 'S' },
      undefined,
      undefined
    );
    // The shared options object the Function URL path reads is left intact.
    expect(withEnv.envOptions.envVars).toBe('./env.json');
  });
});

describe('warnUnusedEnvVars (go-to-k/cdk-local#863)', () => {
  const warn = vi.fn();
  beforeEach(async () => {
    warn.mockReset();
    const { getLogger } = await import('../../../src/utils/logger.js');
    vi.spyOn(getLogger(), 'warn').mockImplementation(warn);
  });

  it('warns when no origin takes --env-vars', () => {
    warnUnusedEnvVars(distributionWith([{ kind: 's3', originId: 'o', localDirs: ['/x'] }]), {
      envVars: 'e.json',
    } as never);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^--env-vars has no effect/));
  });

  it.each([
    [{ kind: 'lambda-url', originId: 'a', functionLogicalId: 'Fn', functionUrlLogicalId: 'U' }],
    [{ kind: 'web-function', originId: 'w', endpointLogicalId: 'Ep' }],
  ] as const)('stays quiet when a %o origin takes it', (origin) => {
    warnUnusedEnvVars(distributionWith([origin as ResolvedOrigin]), { envVars: 'e.json' } as never);
    expect(warn).not.toHaveBeenCalled();
  });

  it('stays quiet without --env-vars', () => {
    warnUnusedEnvVars(distributionWith([]), {} as never);
    expect(warn).not.toHaveBeenCalled();
  });
});

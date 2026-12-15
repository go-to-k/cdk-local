/**
 * go-to-k/cdk-local#1054 — under `--aws-emulator`, a host factory marked with
 * `withSideAwareStateProvider` builds one copy of the stack per call: the flag
 * names how the REAL-AWS copy was deployed, and the AWS Emulator copy is
 * detected among AWS Emulator's CloudFormation and the marked host's emulator
 * side. An unmarked factory, and a run outside AWS Emulator, keep the old path.
 *
 * CloudFormation is mocked at the SDK client: each copy is served by the
 * client's ACTUAL endpoint configuration, so a provider built for the wrong
 * side reads the wrong copy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const EMU_ENDPOINT = 'https://127.0.0.1:9297';
const EMU_KEY = 'EMUKEY';

/** Every CloudFormation client built: its endpoint and credential source. */
const { clients, cfnHas } = vi.hoisted(() => ({
  clients: [] as Array<{ endpoint: unknown; credentials: unknown; profile: unknown }>,
  cfnHas: { real: false, emu: false },
}));

vi.mock('@aws-sdk/client-cloudformation', () => {
  class ListStackResourcesCommand {}
  class DescribeStacksCommand {}
  class CloudFormationClient {
    private readonly side: 'real' | 'emu';
    constructor(config: { endpoint?: unknown; credentials?: unknown; profile?: unknown }) {
      clients.push({ endpoint: config.endpoint, credentials: config.credentials, profile: config.profile });
      this.side = config.endpoint === EMU_ENDPOINT ? 'emu' : 'real';
    }
    async send(cmd: unknown): Promise<unknown> {
      if (cmd instanceof ListStackResourcesCommand) {
        if (!cfnHas[this.side]) throw new Error('Stack with id S does not exist');
        const p = `cfn-${this.side}`;
        return {
          StackResourceSummaries: [
            { LogicalResourceId: 'Table', PhysicalResourceId: `${p}-t`, ResourceType: 'AWS::DynamoDB::Table' },
            { LogicalResourceId: 'Secret', PhysicalResourceId: `${p}-s`, ResourceType: 'AWS::SecretsManager::Secret' },
            { LogicalResourceId: 'Fn', PhysicalResourceId: `${p}-fn`, ResourceType: 'AWS::Lambda::Function' },
          ],
        };
      }
      return { Stacks: [{ Outputs: [] }] };
    }
    destroy(): void {}
  }
  return { CloudFormationClient, ListStackResourcesCommand, DescribeStacksCommand, ListExportsCommand: class {} };
});

const {
  createLocalStateProvider,
  isSideAwareStateProvider,
  withSideAwareStateProvider,
} = await import('../../../src/cli/commands/local-state-source.js');
const { CfnLocalStateProvider } = await import('../../../src/local/cfn-local-state-provider.js');
const { AmbiguousEmulatorStateError, resetEmulatorStateAnnouncements } = await import(
  '../../../src/local/emulator-state-source.js'
);
const { setActiveWorkloadAwsWiring } = await import('../../../src/local/workload-aws-wiring.js');
const { setAwsEmulatorServiceRouting, setAwsEndpointOverride } = await import(
  '../../../src/utils/aws-proxy.js'
);
const { getLogger } = await import('../../../src/utils/logger.js');
type LocalStateProvider = import('../../../src/local/local-state-provider.js').LocalStateProvider;
type LocalStateRecord = import('../../../src/local/local-state-provider.js').LocalStateRecord;
type Factory = import('../../../src/cli/commands/local-state-source.js').LocalStateProviderFactory;

const EMU = { endpoint: EMU_ENDPOINT, credentials: { accessKeyId: EMU_KEY, secretAccessKey: 'e' } };

function wiring(mode: 'mixed' | 'emulator'): Parameters<typeof setActiveWorkloadAwsWiring>[0] {
  return {
    mode: mode === 'mixed' ? 'forward' : 'emulator',
    env: {},
    scrubEnvKeys: [],
    mounts: [],
    loopbackPorts: [],
    probeHealth: false,
    dispose: () => undefined,
    ...(mode === 'mixed' && {
      mixed: {
        realServices: ['DYNAMODB'],
        emulatorEndpoint: { url: EMU_ENDPOINT, hostname: '127.0.0.1', port: 9297, loopback: true },
        resignPort: 47297,
        resignEndpoint: 'https://127.0.0.1:47297',
        emulatorCredentials: EMU.credentials,
        resignConfigHostPath: '/tmp/x',
        emulatorClientOverride: EMU,
      },
    }),
  } as Parameters<typeof setActiveWorkloadAwsWiring>[0];
}

function record(prefix: string): LocalStateRecord {
  return {
    resources: {
      Table: { physicalId: `${prefix}-t`, resourceType: 'AWS::DynamoDB::Table', properties: {} },
      Secret: { physicalId: `${prefix}-s`, resourceType: 'AWS::SecretsManager::Secret', properties: {} },
      Fn: { physicalId: `${prefix}-fn`, resourceType: 'AWS::Lambda::Function', properties: {} },
      Rt: { physicalId: `${prefix}-rt`, resourceType: 'AWS::BedrockAgentCore::Runtime', properties: {} },
    },
    outputs: {},
    region: 'us-east-1',
  } as unknown as LocalStateRecord;
}

/** Which copy the host has, and every host method call as `<copy>:<method>(<arg>)`. */
let hostHas: { real: boolean; emu: boolean };
let calls: string[];

function hostProvider(copy: 'host-real' | 'host-emu'): LocalStateProvider {
  const has = (): boolean => hostHas[copy === 'host-real' ? 'real' : 'emu'];
  const log = (m: string, a = ''): void => void calls.push(`${copy}:${m}(${a})`);
  return {
    label: '--from-state',
    load: async () => (has() ? record(copy) : undefined),
    buildCrossStackResolver: async () => (log('crossStack'), undefined),
    resolveDeployedFunctionEnv: async (id) => (log('fnEnv', id), { FROM: copy }),
    resolveLambdaExecutionRoleArn: async (id) => (log('lambdaRole', id), `arn:${copy}`),
    resolveAgentCoreRuntimeRoleArn: async (id) => (log('runtimeRole', id), `arn:${copy}:rt`),
    resolveTemplateSsmParameters: async () => (log('ssm'), { values: { P: copy }, secureStringLogicalIds: [] }),
    getLastLoadError: () => (has() ? undefined : `no cdkd state (${copy})`),
    dispose: () => undefined,
  };
}

let sides: string[];
const hostFactory: Factory = (_opts, behavior) => {
  sides.push(behavior.side ?? 'none');
  return hostProvider(behavior.side === 'real' ? 'host-real' : 'host-emu');
};
const marked = {
  fromState: withSideAwareStateProvider(hostFactory, { destroyHint: 'cdkd destroy --aws-emulator' }),
};

let warn: ReturnType<typeof vi.spyOn>;
let info: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  hostHas = { real: false, emu: false };
  cfnHas.real = false;
  cfnHas.emu = false;
  calls = [];
  sides = [];
  clients.length = 0;
  resetEmulatorStateAnnouncements();
  warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
  info = vi.spyOn(getLogger(), 'info').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  setActiveWorkloadAwsWiring(undefined);
  setAwsEmulatorServiceRouting(undefined);
  setAwsEndpointOverride(undefined);
});

function mixedMode(envOverrides: Record<string, Record<string, string>> = {
  Parameters: { AWS_ENDPOINT_URL_DYNAMODB: 'real-aws' },
}): void {
  setActiveWorkloadAwsWiring(wiring('mixed'));
  setAwsEmulatorServiceRouting({ realServices: ['DYNAMODB'], override: EMU, envOverrides });
}
function emulatorOnly(): void {
  // Every one of cdk-local's own clients goes to AWS Emulator.
  setActiveWorkloadAwsWiring(wiring('emulator'));
  setAwsEndpointOverride(EMU);
}

const ids = (r: LocalStateRecord | undefined): Record<string, string | undefined> =>
  Object.fromEntries(
    Object.entries(r?.resources ?? {})
      .filter(([k]) => k !== 'Fn' && k !== 'Rt')
      .map(([k, v]) => [k, v.physicalId])
  );
const infoLines = (): string[] => info.mock.calls.map((c: unknown[]) => String(c[0]));
const warnLines = (): string[] => warn.mock.calls.map((c: unknown[]) => String(c[0]));
const CFN = { fromCfnStack: true, stackRegion: 'us-east-1' };
const STATE = { fromState: true, stackRegion: 'us-east-1' };

describe('withSideAwareStateProvider', () => {
  it('marks the factory and still calls it with the same arguments', () => {
    expect(isSideAwareStateProvider(marked.fromState)).toBe(true);
    expect(isSideAwareStateProvider(hostFactory)).toBe(false);
    expect(isSideAwareStateProvider(undefined)).toBe(false);
    marked.fromState({}, { workload: { logicalId: 'Fn' } });
    expect(sides).toEqual(['none']);
  });
});

describe('an unmarked host factory keeps the old path', () => {
  it.each([
    ['outside AWS Emulator', undefined],
    ['AWS Emulator alone', 'emulator' as const],
    ['mixed mode', 'mixed' as const],
  ])('%s: called once, with no side, and its provider returned as is', (_n, mode) => {
    if (mode === 'mixed') mixedMode();
    else if (mode) emulatorOnly();
    const factory = vi.fn(hostFactory);
    const p = createLocalStateProvider(STATE, 'S', undefined, { fromState: factory });
    expect(factory).toHaveBeenCalledTimes(1);
    expect(factory.mock.calls[0]![1]).toEqual({});
    expect(p!.label).toBe('--from-state');
    expect(sides).toEqual(['none']);
  });

  it('--from-cfn-stack in mixed mode never calls it; each copy from its own endpoint', async () => {
    mixedMode();
    cfnHas.real = true;
    cfnHas.emu = true;
    const p = createLocalStateProvider(CFN, 'S', undefined, { fromState: hostFactory });
    expect(ids(await p!.load('S', undefined))).toEqual({ Table: 'cfn-real-t', Secret: 'cfn-emu-s' });
    expect(sides).toEqual([]);
    expect(infoLines()).toEqual([]);
    // Emulator client: AWS Emulator's endpoint and credentials; real client: neither.
    expect(clients.map((c) => c.endpoint).sort()).toEqual([EMU_ENDPOINT, undefined]);
  });
});

describe('a marked host factory outside AWS Emulator', () => {
  it('--from-state: called once with no side, its provider returned as is', async () => {
    hostHas.emu = true;
    const p = createLocalStateProvider(STATE, 'S', undefined, marked);
    expect(p!.label).toBe('--from-state');
    expect(sides).toEqual(['none']);
  });

  it('--from-cfn-stack: CloudFormation on real AWS only; a miss still warns', async () => {
    const p = createLocalStateProvider(CFN, 'S', undefined, marked);
    expect(p).toBeInstanceOf(CfnLocalStateProvider);
    expect(await p!.load('S', undefined)).toBeUndefined();
    expect(sides).toEqual([]);
    expect(warnLines()).toEqual([expect.stringMatching(/^--from-cfn-stack: ListStackResources\(.*S.*\) failed.*Falling back\.$/)]);
    expect(clients[0]!.endpoint).toBeUndefined();
  });
});

describe('a marked host factory with forward wiring but no AWS Emulator', () => {
  it('bare --from-cfn-stack reads real CloudFormation only; the host is never asked', async () => {
    setActiveWorkloadAwsWiring({ ...wiring('mixed'), mixed: undefined, mode: 'forward' } as never);
    cfnHas.real = true;
    hostHas.emu = true;
    const p = createLocalStateProvider(CFN, 'S', undefined, marked);
    expect(p).toBeInstanceOf(CfnLocalStateProvider);
    expect(ids(await p!.load('S', undefined))).toEqual({ Table: 'cfn-real-t', Secret: 'cfn-real-s' });
    expect(sides).toEqual([]);
  });

  it('--from-state: the factory is called once with no side', () => {
    setActiveWorkloadAwsWiring({ ...wiring('mixed'), mixed: undefined, mode: 'forward' } as never);
    createLocalStateProvider(STATE, 'S', undefined, marked);
    expect(sides).toEqual(['none']);
  });
});

describe('a marked host factory in mixed mode', () => {
  it('--from-cfn-stack: real copy from real CloudFormation, emulator copy deployed by the host (the #8374 setup)', async () => {
    mixedMode();
    cfnHas.real = true;
    hostHas.emu = true;
    const p = createLocalStateProvider(CFN, 'S', undefined, marked);
    expect(p!.label).toBe('--from-cfn-stack (AWS Emulator)');
    expect(ids(await p!.load('S', undefined))).toEqual({ Table: 'cfn-real-t', Secret: 'host-emu-s' });
    // The host builds the emulator copy only: real AWS is the flag's.
    expect(sides).toEqual(['emulator']);
    expect(infoLines()).toEqual([
      expect.stringMatching(/^Stack .*S.*: AWS Emulator copy read as deployed by --from-state\.$/),
    ]);
    // The emulator CloudFormation candidate's miss is the detector's to report.
    expect(warn).not.toHaveBeenCalled();
    const emuClient = clients.find((c) => c.endpoint === EMU_ENDPOINT)!;
    expect(await (emuClient.credentials as () => Promise<{ accessKeyId: string }>)()).toMatchObject({
      accessKeyId: EMU_KEY,
    });
    expect(clients.filter((c) => c.endpoint === undefined)).toHaveLength(1);
  });

  it('--from-cfn-stack: a real CloudFormation miss still warns', async () => {
    mixedMode();
    hostHas.emu = true;
    const p = createLocalStateProvider(CFN, 'S', undefined, marked);
    await p!.load('S', undefined);
    expect(warnLines()).toContainEqual(expect.stringMatching(/^--from-cfn-stack: ListStackResources\(.*S.*\) failed.*Falling back\.$/));
  });

  it('--from-cfn-stack: an emulator copy deployed by CloudFormation reads as before', async () => {
    mixedMode();
    cfnHas.real = true;
    cfnHas.emu = true;
    const p = createLocalStateProvider(CFN, 'S', undefined, marked);
    expect(ids(await p!.load('S', undefined))).toEqual({ Table: 'cfn-real-t', Secret: 'cfn-emu-s' });
    expect(infoLines()).toEqual([expect.stringMatching(/read as deployed by --from-cfn-stack\.$/)]);
  });

  it('an explicit --from-cfn-stack <name> names CloudFormation stacks: the host is not asked', async () => {
    mixedMode();
    cfnHas.real = true;
    hostHas.emu = true;
    const p = createLocalStateProvider({ ...CFN, fromCfnStack: 'Custom' }, 'S', undefined, marked);
    await p!.load('S', undefined);
    expect(sides).toEqual([]);
  });

  it('--from-state: real copy from the host, emulator copy deployed by the host', async () => {
    mixedMode();
    hostHas.real = true;
    hostHas.emu = true;
    const p = createLocalStateProvider(STATE, 'S', undefined, marked);
    expect(ids(await p!.load('S', undefined))).toEqual({ Table: 'host-real-t', Secret: 'host-emu-s' });
    expect(sides).toEqual(['real', 'emulator']);
  });

  it('--from-state: an emulator copy deployed by CloudFormation is read from AWS Emulator', async () => {
    mixedMode();
    hostHas.real = true;
    cfnHas.emu = true;
    const p = createLocalStateProvider(STATE, 'S', undefined, marked);
    expect(ids(await p!.load('S', undefined))).toEqual({ Table: 'host-real-t', Secret: 'cfn-emu-s' });
    expect(infoLines()).toEqual([expect.stringMatching(/read as deployed by --from-cfn-stack\.$/)]);
    expect(clients.map((c) => c.endpoint)).toEqual([EMU_ENDPOINT]);
  });

  it.each([
    ['--from-cfn-stack', CFN, (): void => void (cfnHas.real = true)],
    ['--from-state', STATE, (): void => void (hostHas.real = true)],
  ])('%s: an emulator copy both sources have is refused, naming how to remove each', async (_n, opts, real) => {
    mixedMode();
    real();
    cfnHas.emu = true;
    hostHas.emu = true;
    const p = createLocalStateProvider(opts, 'S', undefined, marked);
    const read = p!.load('S', undefined);
    await expect(read).rejects.toBeInstanceOf(AmbiguousEmulatorStateError);
    await expect(p!.load('S', undefined)).rejects.toThrow(
      /^(?=.*as --from-state reads it \(remove it with cdkd destroy --aws-emulator\))(?=.*as --from-cfn-stack reads it \(remove it with cdk destroy against AWS Emulator\)).*Destroy one of them in AWS Emulator, then run again\.$/
    );
  });

  it('a second emulator copy deployed after a first read is still refused (watch reloads)', async () => {
    mixedMode();
    cfnHas.real = true;
    hostHas.emu = true;
    const p = createLocalStateProvider(CFN, 'S', undefined, marked);
    await p!.load('S', undefined);
    cfnHas.emu = true;
    await expect(p!.load('S', undefined)).rejects.toBeInstanceOf(AmbiguousEmulatorStateError);
  });

  it('no emulator copy anywhere: a warning naming every source tried', async () => {
    mixedMode();
    cfnHas.real = true;
    const p = createLocalStateProvider(CFN, 'S', undefined, marked);
    expect(ids(await p!.load('S', undefined))).toEqual({ Table: 'cfn-real-t' });
    expect(warnLines()).toContainEqual(
      expect.stringMatching(
        /^--from-cfn-stack \(AWS Emulator\): stack .*S.* could not be read from AWS Emulator \(no AWS Emulator copy of stack .*S.* in any source \(--from-cfn-stack: ListStackResources.*; --from-state: no cdkd state \(host-emu\)\)\)/
      )
    );
  });

  it('a host error only NAMED like the dispatcher configuration error is still withheld', async () => {
    mixedMode();
    cfnHas.real = true;
    const lookAlike = {
      fromState: withSideAwareStateProvider(() => {
        const err = new Error('s3://private-bucket/look-alike');
        err.name = 'LocalStateSourceError';
        throw err;
      }),
    };
    const p = createLocalStateProvider(CFN, 'S', undefined, lookAlike);
    await p!.load('S', undefined);
    expect(warnLines().join('\n')).not.toContain('private-bucket');
  });

  /** The emulator side's miss, quoted by the merge or printed as the detector's own. */
  const EMU_SOURCES = /--from-cfn-stack: ListStackResources.*; --from-state: no cdkd state \(host-emu\)/;
  const MERGE_EMU = expect.stringMatching(
    new RegExp(`^--from-cfn-stack \\(AWS Emulator\\): stack .*S.* could not be read from AWS Emulator \\(no AWS Emulator copy.*${EMU_SOURCES.source}`)
  );
  const DETECTOR_EMU = expect.stringMatching(
    new RegExp(`^--from-cfn-stack \\(AWS Emulator\\): no AWS Emulator copy of stack .*S.*${EMU_SOURCES.source}.*Falling back\\.$`)
  );
  /** The real CloudFormation provider's own miss, printed on each load as before. */
  const REAL_MISS = expect.stringMatching(/^--from-cfn-stack: ListStackResources\(.*S.*\) failed.*Falling back\.$/);
  const DROPS = { AWS_ENDPOINT_URL_DYNAMODB: 'real-aws' };
  const ALL = {
    AWS_ENDPOINT_URL_DYNAMODB: 'real-aws',
    AWS_ENDPOINT_URL_SECRETS_MANAGER: 'real-aws',
    AWS_ENDPOINT_URL_LAMBDA: 'real-aws',
  };

  it.each([
    ['real copy present, resources dropped', DROPS, [true, true], [MERGE_EMU]],
    ['real copy missing too', DROPS, [false, false], [REAL_MISS, DETECTOR_EMU, REAL_MISS]],
    ['every resource excepted', ALL, [true, true], [DETECTOR_EMU]],
    ['reload: real copy appears', DROPS, [false, true], [REAL_MISS, DETECTOR_EMU]],
    ['reload: real copy disappears', DROPS, [true, false], [MERGE_EMU, REAL_MISS]],
  ])(
    'emulator copy missing, %s: the full warning list, the emulator miss exactly once',
    async (_n, params, realHas, expected) => {
      mixedMode({ Parameters: params });
      const p = createLocalStateProvider(CFN, 'S', undefined, marked);
      for (const has of realHas) {
        cfnHas.real = has;
        await p!.load('S', undefined);
      }
      expect(warnLines()).toEqual(expected);
    }
  );

  it('standalone --from-cfn-stack, reload from neither copy to real-with-drops: the unresolved warning still prints', async () => {
    mixedMode({ Parameters: DROPS });
    const p = createLocalStateProvider(CFN, 'S', undefined);
    cfnHas.real = false;
    await p!.load('S', undefined);
    cfnHas.real = true;
    await p!.load('S', undefined);
    expect(warnLines().filter((l) => l.includes('stay unresolved'))).toHaveLength(1);
  });

  it('no emulator copy anywhere: ONE warning, the merge quoting every source (the detector stays quiet)', async () => {
    mixedMode();
    cfnHas.real = true;
    const p = createLocalStateProvider(CFN, 'S', undefined, marked);
    await p!.load('S', undefined);
    expect(warnLines().filter((l) => l.includes('no AWS Emulator copy'))).toHaveLength(1);
    expect(warnLines().filter((l) => l.includes('could not be read from AWS Emulator'))).toHaveLength(1);
  });

  it('a host factory that throws: left out, its text withheld', async () => {
    mixedMode();
    cfnHas.real = true;
    const throwing = {
      fromState: withSideAwareStateProvider(() => {
        throw new Error('secret-ish diagnostic s3://private-bucket');
      }),
    };
    const p = createLocalStateProvider(CFN, 'S', undefined, throwing);
    await p!.load('S', undefined);
    const all = warnLines().join('\n');
    expect(all).toMatch(/--from-state: Error; \d+-character message withheld/);
    expect(all).not.toContain('private-bucket');
  });
});

describe('a marked host factory under --aws-emulator alone', () => {
  it('--from-state reads a copy CloudFormation deployed into AWS Emulator', async () => {
    emulatorOnly();
    cfnHas.emu = true;
    const p = createLocalStateProvider(STATE, 'S', undefined, marked);
    expect(ids(await p!.load('S', undefined))).toEqual({ Table: 'cfn-emu-t', Secret: 'cfn-emu-s' });
    expect(sides).toEqual(['emulator']);
    expect(clients.map((c) => c.endpoint)).toEqual([EMU_ENDPOINT]);
  });

  it('--from-cfn-stack reads a copy the host deployed, with no region needed for it', async () => {
    emulatorOnly();
    hostHas.emu = true;
    const saved = { r: process.env['AWS_REGION'], d: process.env['AWS_DEFAULT_REGION'] };
    delete process.env['AWS_REGION'];
    delete process.env['AWS_DEFAULT_REGION'];
    try {
      const p = createLocalStateProvider({ fromCfnStack: true }, 'S', undefined, marked);
      expect(ids(await p!.load('S', undefined))).toEqual({ Table: 'host-emu-t', Secret: 'host-emu-s' });
    } finally {
      if (saved.r !== undefined) process.env['AWS_REGION'] = saved.r;
      if (saved.d !== undefined) process.env['AWS_DEFAULT_REGION'] = saved.d;
    }
  });

  it('both: refused', async () => {
    emulatorOnly();
    cfnHas.emu = true;
    hostHas.emu = true;
    const p = createLocalStateProvider(STATE, 'S', undefined, marked);
    await expect(p!.load('S', undefined)).rejects.toThrow(/Destroy one of them in AWS Emulator/);
  });

  it('neither: a warning naming every source', async () => {
    emulatorOnly();
    const p = createLocalStateProvider(STATE, 'S', undefined, marked);
    expect(await p!.load('S', undefined)).toBeUndefined();
    expect(warnLines()).toEqual([
      expect.stringMatching(/^--from-state \(AWS Emulator\): no AWS Emulator copy .*--from-state: .*; --from-cfn-stack: ListStackResources/),
    ]);
  });

  it('standalone --from-cfn-stack (no host) is the plain CloudFormation provider', () => {
    emulatorOnly();
    const p = createLocalStateProvider(CFN, 'S', undefined);
    expect(p).toBeInstanceOf(CfnLocalStateProvider);
    expect(p!.label).toBe('--from-cfn-stack');
  });
});

/**
 * The class behind several review findings: a provider method answered by the
 * wrong copy. In mixed mode each method has ONE expected side: names per
 * service; deployed-function env, cross-stack exports, the last-load error from
 * the emulator; execution / runtime role ARNs from real AWS (role hops stay on
 * real AWS); SSM template parameters where the workload's SSM calls go.
 */
describe('mixed mode: every provider method is answered by its side', () => {
  const run = async (
    p: LocalStateProvider
  ): Promise<Record<string, unknown>> => {
    await p.load('S', undefined);
    calls = [];
    return {
      fnEnv: await p.resolveDeployedFunctionEnv!('host-emu-fn'),
      lambdaRole: await p.resolveLambdaExecutionRoleArn!('host-emu-fn'),
      runtimeRole: await p.resolveAgentCoreRuntimeRoleArn!('host-emu-rt'),
      runtimeByFnId: await p.resolveAgentCoreRuntimeRoleArn!('host-emu-fn'),
      ssm: (await p.resolveTemplateSsmParameters!({} as never)).values['P'],
      crossStack: (await p.buildCrossStackResolver('us-east-1'), calls.find((c) => c.includes('crossStack'))),
      calls: [...calls],
    };
  };

  it('a workload with exceptions: roles from real AWS (by logical ID), the rest from the emulator', async () => {
    mixedMode();
    hostHas.real = true;
    hostHas.emu = true;
    const got = await run(createLocalStateProvider(STATE, 'S', undefined, marked)!);
    expect(got).toMatchObject({
      fnEnv: { FROM: 'host-emu' },
      lambdaRole: 'arn:host-real',
      runtimeRole: 'arn:host-real:rt',
      // Typed: a Lambda function's ID names no AgentCore runtime.
      runtimeByFnId: undefined,
      ssm: 'host-emu',
      crossStack: 'host-emu:crossStack()',
    });
    expect(got['calls']).toContain('host-real:lambdaRole(host-real-fn)');
  });

  it('SSM excepted for the workload: SSM template parameters from real AWS', async () => {
    mixedMode({
      Parameters: { AWS_ENDPOINT_URL_DYNAMODB: 'real-aws', AWS_ENDPOINT_URL_SSM: 'real-aws' },
    });
    hostHas.real = true;
    hostHas.emu = true;
    const got = await run(createLocalStateProvider(STATE, 'S', undefined, marked)!);
    expect(got['ssm']).toBe('host-real');
  });

  it.each([
    ['--from-state', STATE],
    ['--from-cfn-stack', CFN],
  ])('%s, a workload with no exception of its own: names from the emulator, roles still from real AWS', async (_n, opts) => {
    setActiveWorkloadAwsWiring(wiring('mixed'));
    setAwsEmulatorServiceRouting({
      realServices: [],
      override: EMU,
      envOverrides: { FnA: { AWS_ENDPOINT_URL_DYNAMODB: 'real-aws' } },
    });
    hostHas.real = true;
    hostHas.emu = true;
    cfnHas.real = true;
    const roleOf = vi
      .spyOn(CfnLocalStateProvider.prototype, 'resolveLambdaExecutionRoleArn')
      .mockImplementation(async (id) => `arn:cfn:${id}`);
    const p = createLocalStateProvider(opts, 'S', undefined, marked, { workload: { logicalId: 'FnB' } })!;
    expect(ids(await p.load('S', undefined))).toEqual({ Table: 'host-emu-t', Secret: 'host-emu-s' });
    const role = await p.resolveLambdaExecutionRoleArn!('host-emu-fn');
    expect(role).toBe(opts === STATE ? 'arn:host-real' : 'arn:cfn:cfn-real-fn');
    roleOf.mockRestore();
    // The real copy is never read for names.
    expect(sides).toEqual(opts === STATE ? ['emulator', 'real'] : ['emulator']);
  });
});

describe('mixed mode, no host: every provider method is answered by its side', () => {
  it('a workload with no exception of its own: role ARNs from the real CloudFormation copy', async () => {
    setActiveWorkloadAwsWiring(wiring('mixed'));
    setAwsEmulatorServiceRouting({
      realServices: [],
      override: EMU,
      envOverrides: { FnA: { AWS_ENDPOINT_URL_DYNAMODB: 'real-aws' } },
    });
    cfnHas.real = true;
    cfnHas.emu = true;
    const asked: string[] = [];
    vi.spyOn(CfnLocalStateProvider.prototype, 'resolveLambdaExecutionRoleArn').mockImplementation(
      async function (this: InstanceType<typeof CfnLocalStateProvider>, id) {
        asked.push(`${this.label}:${id}`);
        return 'arn';
      }
    );
    vi.spyOn(CfnLocalStateProvider.prototype, 'resolveTemplateSsmParameters').mockImplementation(
      async function (this: InstanceType<typeof CfnLocalStateProvider>) {
        return { values: { P: this.label }, secureStringLogicalIds: [] };
      }
    );
    const p = createLocalStateProvider(CFN, 'S', undefined, undefined, { workload: { logicalId: 'FnB' } })!;
    expect(ids(await p.load('S', undefined))).toEqual({ Table: 'cfn-emu-t', Secret: 'cfn-emu-s' });
    // The real copy is built only for the role lookup.
    expect(clients.map((c) => c.endpoint)).toEqual([EMU_ENDPOINT]);
    await p.resolveLambdaExecutionRoleArn!('cfn-emu-fn');
    expect(asked).toEqual(['--from-cfn-stack:cfn-real-fn']);
    expect((await p.resolveTemplateSsmParameters!({} as never)).values['P']).toBe(
      '--from-cfn-stack (AWS Emulator)'
    );
    // A resource the real copy lacks resolves no role, rather than asking real AWS for an emulator name.
    expect(await p.resolveLambdaExecutionRoleArn!('not-in-state')).toBeUndefined();
  });

  it.each([
    ['not excepted', { AWS_ENDPOINT_URL_DYNAMODB: 'real-aws' }, '--from-cfn-stack (AWS Emulator)'],
    ['excepted', { AWS_ENDPOINT_URL_DYNAMODB: 'real-aws', AWS_ENDPOINT_URL_SSM: 'real-aws' }, '--from-cfn-stack'],
  ])('SSM %s: SSM template parameters from that side', async (_n, params, expected) => {
    mixedMode({ Parameters: params });
    cfnHas.real = true;
    cfnHas.emu = true;
    vi.spyOn(CfnLocalStateProvider.prototype, 'resolveTemplateSsmParameters').mockImplementation(
      async function (this: InstanceType<typeof CfnLocalStateProvider>) {
        return { values: { P: this.label }, secureStringLogicalIds: [] };
      }
    );
    const p = createLocalStateProvider(CFN, 'S', undefined)!;
    await p.load('S', undefined);
    expect((await p.resolveTemplateSsmParameters!({} as never)).values['P']).toBe(expected);
  });
});

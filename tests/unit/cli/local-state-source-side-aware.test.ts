/**
 * go-to-k/cdk-local#1054 — under `--aws-emulator`, a host factory marked with
 * `withSideAwareStateProvider` builds one copy of the stack per call: the flag
 * names how the REAL-AWS copy was deployed, and the AWS Emulator copy is
 * detected among AWS Emulator's CloudFormation and the marked host's emulator
 * side. An unmarked factory, and a run outside AWS Emulator, keep the old path.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  createLocalStateProvider,
  isSideAwareStateProvider,
  withSideAwareStateProvider,
  type LocalStateProviderBehavior,
  type LocalStateProviderFactory,
} from '../../../src/cli/commands/local-state-source.js';
import { CfnLocalStateProvider } from '../../../src/local/cfn-local-state-provider.js';
import { AmbiguousEmulatorStateError } from '../../../src/local/emulator-state-source.js';
import type { LocalStateProvider, LocalStateRecord } from '../../../src/local/local-state-provider.js';
import { setActiveWorkloadAwsWiring } from '../../../src/local/workload-aws-wiring.js';
import { setAwsEmulatorServiceRouting } from '../../../src/utils/aws-proxy.js';
import { getLogger } from '../../../src/utils/logger.js';

const EMU = { endpoint: 'https://127.0.0.1:9297' };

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
        emulatorEndpoint: { url: EMU.endpoint, hostname: '127.0.0.1', port: 9297, loopback: true },
        resignPort: 47297,
        resignEndpoint: 'https://127.0.0.1:47297',
        emulatorCredentials: { accessKeyId: 'EMU', secretAccessKey: 'e' },
        resignConfigHostPath: '/tmp/x',
        emulatorClientOverride: EMU,
      },
    }),
  } as Parameters<typeof setActiveWorkloadAwsWiring>[0];
}

/** Table (DynamoDB, excepted to real AWS) and Secret (served by the emulator). */
function record(prefix: string): LocalStateRecord {
  return {
    resources: {
      Table: { physicalId: `${prefix}-t`, resourceType: 'AWS::DynamoDB::Table', properties: {} },
      Secret: { physicalId: `${prefix}-s`, resourceType: 'AWS::SecretsManager::Secret', properties: {} },
    },
    outputs: {},
    region: 'us-east-1',
  } as unknown as LocalStateRecord;
}

/** Which copy each source has: keyed `cfn-real`, `cfn-emu`, `host-real`, `host-emu`. */
let has: Record<string, boolean>;
let calls: Array<LocalStateProviderBehavior['side'] | 'none'>;

function hostProvider(key: string): LocalStateProvider {
  return {
    label: '--from-state',
    load: async () => (has[key] ? record(key) : undefined),
    buildCrossStackResolver: async () => undefined,
    getLastLoadError: () => (has[key] ? undefined : `no cdkd state (${key})`),
    dispose: () => undefined,
  };
}

const hostFactory: LocalStateProviderFactory = (_opts, behavior) => {
  calls.push(behavior.side ?? 'none');
  return hostProvider(behavior.side === 'real' ? 'host-real' : 'host-emu');
};
const marked = { fromState: withSideAwareStateProvider(hostFactory) };
const unmarked = { fromState: hostFactory };

let warn: ReturnType<typeof vi.spyOn>;
let info: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  has = {};
  calls = [];
  warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
  info = vi.spyOn(getLogger(), 'info').mockImplementation(() => undefined);
  vi.spyOn(CfnLocalStateProvider.prototype, 'load').mockImplementation(async function (
    this: CfnLocalStateProvider
  ) {
    const key = this.label.includes('AWS Emulator') ? 'cfn-emu' : 'cfn-real';
    return has[key] ? record(key) : undefined;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  setActiveWorkloadAwsWiring(undefined);
  setAwsEmulatorServiceRouting(undefined);
});

function mixedMode(): void {
  setActiveWorkloadAwsWiring(wiring('mixed'));
  setAwsEmulatorServiceRouting({
    realServices: ['DYNAMODB'],
    override: EMU,
    envOverrides: { Parameters: { AWS_ENDPOINT_URL_DYNAMODB: 'real-aws' } },
  });
}

const ids = (r: LocalStateRecord | undefined): Record<string, string | undefined> =>
  Object.fromEntries(Object.entries(r?.resources ?? {}).map(([k, v]) => [k, v.physicalId]));
const infoLines = (): string[] => info.mock.calls.map((c) => String(c[0]));
const CFN = { fromCfnStack: true, stackRegion: 'us-east-1' };
const STATE = { fromState: true, stackRegion: 'us-east-1' };

describe('withSideAwareStateProvider', () => {
  it('marks the factory and still calls it with the same arguments', () => {
    expect(isSideAwareStateProvider(marked.fromState)).toBe(true);
    expect(isSideAwareStateProvider(hostFactory)).toBe(false);
    expect(isSideAwareStateProvider(undefined)).toBe(false);
    marked.fromState({}, { workload: { logicalId: 'Fn' } });
    expect(calls).toEqual(['none']);
  });
});

describe('an unmarked host factory keeps the old path', () => {
  it.each([
    ['outside AWS Emulator', undefined],
    ['AWS Emulator alone', 'emulator' as const],
    ['mixed mode', 'mixed' as const],
  ])('%s: called once, with no side, and its provider returned as is', async (_n, mode) => {
    if (mode === 'mixed') mixedMode();
    else if (mode) setActiveWorkloadAwsWiring(wiring(mode));
    const factory = vi.fn(hostFactory);
    const p = createLocalStateProvider(STATE, 'S', undefined, { fromState: factory });
    expect(factory).toHaveBeenCalledTimes(1);
    expect(factory.mock.calls[0]![1]).toEqual({});
    expect(p!.label).toBe('--from-state');
    expect(calls).toEqual(['none']);
  });

  it('--from-cfn-stack in mixed mode never calls it', async () => {
    mixedMode();
    has = { 'cfn-real': true, 'cfn-emu': true };
    const p = createLocalStateProvider(CFN, 'S', undefined, unmarked);
    expect(ids(await p!.load('S', undefined))).toEqual({ Table: 'cfn-real-t', Secret: 'cfn-emu-s' });
    expect(calls).toEqual([]);
    expect(infoLines()).toEqual([]);
  });
});

describe('a marked host factory outside AWS Emulator', () => {
  it('--from-state: called once with no side, its provider returned as is', async () => {
    has = { 'host-emu': true };
    const p = createLocalStateProvider(STATE, 'S', undefined, marked);
    expect(p!.label).toBe('--from-state');
    expect(ids(await p!.load('S', undefined))).toEqual({ Table: 'host-emu-t', Secret: 'host-emu-s' });
    expect(calls).toEqual(['none']);
  });

  it('--from-cfn-stack: CloudFormation only, the host never asked', () => {
    const p = createLocalStateProvider(CFN, 'S', undefined, marked);
    expect(p).toBeInstanceOf(CfnLocalStateProvider);
    expect(calls).toEqual([]);
  });
});

describe('a marked host factory in mixed mode', () => {
  it('--from-cfn-stack: real copy from CloudFormation, emulator copy deployed by the host (the #8374 setup)', async () => {
    mixedMode();
    has = { 'cfn-real': true, 'host-emu': true };
    const p = createLocalStateProvider(CFN, 'S', undefined, marked);
    expect(ids(await p!.load('S', undefined))).toEqual({ Table: 'cfn-real-t', Secret: 'host-emu-s' });
    // The host builds the emulator copy only: real AWS is the flag's.
    expect(calls).toEqual(['emulator']);
    expect(infoLines()).toEqual([
      expect.stringMatching(/^Stack .*S.*: AWS Emulator copy read as deployed by --from-state\.$/),
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('--from-cfn-stack: an emulator copy deployed by CloudFormation reads as before', async () => {
    mixedMode();
    has = { 'cfn-real': true, 'cfn-emu': true };
    const p = createLocalStateProvider(CFN, 'S', undefined, marked);
    expect(ids(await p!.load('S', undefined))).toEqual({ Table: 'cfn-real-t', Secret: 'cfn-emu-s' });
    expect(infoLines()).toEqual([expect.stringMatching(/read as deployed by --from-cfn-stack\.$/)]);
  });

  it('--from-state: real copy from the host, emulator copy deployed by the host', async () => {
    mixedMode();
    has = { 'host-real': true, 'host-emu': true };
    const p = createLocalStateProvider(STATE, 'S', undefined, marked);
    expect(ids(await p!.load('S', undefined))).toEqual({ Table: 'host-real-t', Secret: 'host-emu-s' });
    expect(calls).toEqual(['real', 'emulator']);
  });

  it('--from-state: an emulator copy deployed by CloudFormation is read from AWS Emulator', async () => {
    mixedMode();
    has = { 'host-real': true, 'cfn-emu': true };
    const p = createLocalStateProvider(STATE, 'S', undefined, marked);
    expect(ids(await p!.load('S', undefined))).toEqual({ Table: 'host-real-t', Secret: 'cfn-emu-s' });
    expect(infoLines()).toEqual([expect.stringMatching(/read as deployed by --from-cfn-stack\.$/)]);
  });

  it.each([
    ['--from-cfn-stack', CFN, { 'cfn-real': true }],
    ['--from-state', STATE, { 'host-real': true }],
  ])('%s: an emulator copy both sources have is refused', async (_n, opts, real) => {
    mixedMode();
    has = { ...real, 'cfn-emu': true, 'host-emu': true };
    const p = createLocalStateProvider(opts, 'S', undefined, marked);
    await expect(p!.load('S', undefined)).rejects.toBeInstanceOf(AmbiguousEmulatorStateError);
  });

  it('no emulator copy anywhere: the usual warning, naming every source tried', async () => {
    mixedMode();
    has = { 'cfn-real': true };
    const p = createLocalStateProvider(CFN, 'S', undefined, marked);
    expect(ids(await p!.load('S', undefined))).toEqual({ Table: 'cfn-real-t' });
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /could not be read from AWS Emulator \(no AWS Emulator copy of stack .*S.* in any source \(--from-cfn-stack: .*; --from-state: no cdkd state \(host-emu\)\)\)/
      )
    );
  });

  it('a workload with no exception reads the emulator copy alone: no real copy built', async () => {
    setActiveWorkloadAwsWiring(wiring('mixed'));
    setAwsEmulatorServiceRouting({
      realServices: [],
      override: EMU,
      envOverrides: { FnA: { AWS_ENDPOINT_URL_DYNAMODB: 'real-aws' } },
    });
    has = { 'host-emu': true, 'host-real': true };
    const p = createLocalStateProvider(STATE, 'S', undefined, marked, { workload: { logicalId: 'FnB' } });
    expect(ids(await p!.load('S', undefined))).toEqual({ Table: 'host-emu-t', Secret: 'host-emu-s' });
    expect(calls).toEqual(['emulator']);
  });
});

describe('a marked host factory under --aws-emulator alone', () => {
  it('--from-state reads a copy CloudFormation deployed into AWS Emulator', async () => {
    setActiveWorkloadAwsWiring(wiring('emulator'));
    has = { 'cfn-real': true };
    const p = createLocalStateProvider(STATE, 'S', undefined, marked);
    expect(ids(await p!.load('S', undefined))).toEqual({ Table: 'cfn-real-t', Secret: 'cfn-real-s' });
    expect(calls).toEqual(['emulator']);
  });

  it('--from-cfn-stack reads a copy the host deployed into AWS Emulator', async () => {
    setActiveWorkloadAwsWiring(wiring('emulator'));
    has = { 'host-emu': true };
    const p = createLocalStateProvider(CFN, 'S', undefined, marked);
    expect(ids(await p!.load('S', undefined))).toEqual({ Table: 'host-emu-t', Secret: 'host-emu-s' });
  });

  it('both: refused', async () => {
    setActiveWorkloadAwsWiring(wiring('emulator'));
    has = { 'cfn-real': true, 'host-emu': true };
    const p = createLocalStateProvider(STATE, 'S', undefined, marked);
    await expect(p!.load('S', undefined)).rejects.toThrow(/Destroy one of them in AWS Emulator/);
  });

  it('--from-state with no region for CloudFormation: the host alone, the reason kept', async () => {
    setActiveWorkloadAwsWiring(wiring('emulator'));
    const saved = { r: process.env['AWS_REGION'], d: process.env['AWS_DEFAULT_REGION'] };
    delete process.env['AWS_REGION'];
    delete process.env['AWS_DEFAULT_REGION'];
    try {
      const p = createLocalStateProvider({ fromState: true }, 'S', undefined, marked);
      expect(await p!.load('S', undefined)).toBeUndefined();
      expect(p!.getLastLoadError!()).toMatch(/--from-cfn-stack: --from-cfn-stack requires a region/);
      has = { 'host-emu': true };
      expect(ids(await p!.load('S', undefined))).toEqual({ Table: 'host-emu-t', Secret: 'host-emu-s' });
    } finally {
      if (saved.r !== undefined) process.env['AWS_REGION'] = saved.r;
      if (saved.d !== undefined) process.env['AWS_DEFAULT_REGION'] = saved.d;
    }
  });

  it('standalone --from-cfn-stack (no host) is the plain CloudFormation provider', () => {
    setActiveWorkloadAwsWiring(wiring('emulator'));
    const p = createLocalStateProvider(CFN, 'S', undefined);
    expect(p).toBeInstanceOf(CfnLocalStateProvider);
    expect(p!.label).toBe('--from-cfn-stack');
  });
});

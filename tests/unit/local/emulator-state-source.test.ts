/**
 * go-to-k/cdk-local#1054 — `createEmulatorStateDetector`: the AWS Emulator copy
 * of a stack is read from the ONE candidate source that has it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  AmbiguousEmulatorStateError,
  createEmulatorStateDetector,
  resetEmulatorStateAnnouncements,
  type EmulatorStateCandidate,
} from '../../../src/local/emulator-state-source.js';
import type { LocalStateProvider, LocalStateRecord } from '../../../src/local/local-state-provider.js';
import { getLogger } from '../../../src/utils/logger.js';

const LABEL = '--from-state (AWS Emulator)';

class TrustedError extends Error {}

function record(id: string): LocalStateRecord {
  return {
    resources: { T: { physicalId: id, resourceType: 'AWS::DynamoDB::Table', properties: {} } },
    outputs: {},
    region: 'us-east-1',
  } as unknown as LocalStateRecord;
}

function fake(label: string, present: () => boolean, why = `${label} has none`) {
  const p = {
    label,
    load: vi.fn(async () => (present() ? record(label) : undefined)),
    buildCrossStackResolver: vi.fn(async () => undefined),
    resolveDeployedFunctionEnv: vi.fn(async () => ({ FROM: label })),
    resolveLambdaExecutionRoleArn: vi.fn(async () => `arn:${label}`),
    resolveTemplateSsmParameters: vi.fn(async () => ({ values: { P: label }, secureStringLogicalIds: [] })),
    getLastLoadError: vi.fn(() => (present() ? undefined : why)),
    dispose: vi.fn(),
  };
  return p satisfies LocalStateProvider;
}

const candidate = (flag: string, provider: LocalStateProvider): EmulatorStateCandidate => ({
  flag,
  create: () => provider,
});

let info: ReturnType<typeof vi.spyOn>;
let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  resetEmulatorStateAnnouncements();
  info = vi.spyOn(getLogger(), 'info').mockImplementation(() => undefined);
  warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe('createEmulatorStateDetector', () => {
  it('reads the one candidate that has the stack, says which once per command, and answers for it', async () => {
    const cfn = fake('cfn', () => false);
    const host = fake('host', () => true);
    const d = createEmulatorStateDetector(
      [candidate('--from-cfn-stack', cfn), candidate('--from-state', host)],
      LABEL
    );
    expect(d.label).toBe(LABEL);
    expect((await d.load('S', 'us-east-1'))!.resources['T']!.physicalId).toBe('host');
    await d.load('S', 'us-east-1');
    // A second detector for the same stack (another workload group) says nothing new.
    const again = createEmulatorStateDetector(
      [candidate('--from-cfn-stack', fake('cfn', () => false)), candidate('--from-state', fake('host', () => true))],
      LABEL
    );
    await again.load('S', undefined);
    expect(info.mock.calls.map((c: unknown[]) => String(c[0]))).toEqual([
      expect.stringMatching(/^Stack .*S.*: AWS Emulator copy read as deployed by --from-state\.$/),
    ]);
    // Every read asks every candidate: a copy deployed later is still caught.
    expect(cfn.load).toHaveBeenCalledTimes(2);
    expect(await d.resolveDeployedFunctionEnv!('fn')).toEqual({ FROM: 'host' });
    expect(await d.resolveLambdaExecutionRoleArn!('fn')).toBe('arn:host');
    expect((await d.resolveTemplateSsmParameters!({} as never)).values).toEqual({ P: 'host' });
    await d.buildCrossStackResolver('us-east-1');
    expect(host.buildCrossStackResolver).toHaveBeenCalledWith('us-east-1');
    expect(cfn.buildCrossStackResolver).not.toHaveBeenCalled();
    expect(d.getLastLoadError!()).toBeUndefined();
  });

  it('refuses a stack two candidates have, naming each and how to remove it', async () => {
    const d = createEmulatorStateDetector(
      [
        { ...candidate('--from-cfn-stack', fake('cfn', () => true)), destroyHint: 'cdk destroy' },
        candidate('--from-state', fake('host', () => true)),
      ],
      LABEL
    );
    await expect(d.load('S', 'us-east-1')).rejects.toBeInstanceOf(AmbiguousEmulatorStateError);
    await expect(d.load('S', 'us-east-1')).rejects.toThrow(
      /Stack .*S.* is deployed into AWS Emulator in more than one way.*as --from-cfn-stack reads it \(remove it with cdk destroy\); as --from-state reads it\. Destroy one of them/
    );
  });

  it('a copy that appears after a successful read is refused on the next read', async () => {
    let cfnHas = false;
    const d = createEmulatorStateDetector(
      [candidate('--from-cfn-stack', fake('cfn', () => cfnHas)), candidate('--from-state', fake('host', () => true))],
      LABEL
    );
    await d.load('S', undefined);
    cfnHas = true;
    await expect(d.load('S', undefined)).rejects.toBeInstanceOf(AmbiguousEmulatorStateError);
  });

  it('nothing anywhere: one warning naming each reason, a build failure and a throwing load included', async () => {
    const throwing = { ...fake('boom', () => false), load: vi.fn(async () => Promise.reject(new Error('private detail'))) };
    const d = createEmulatorStateDetector(
      [
        candidate('--from-state', fake('host', () => false, 'no cdkd state for S')),
        {
          flag: '--from-cfn-stack',
          create: () => {
            throw new TrustedError('--from-cfn-stack requires a region\nto query CloudFormation.');
          },
        },
        candidate('--from-other', throwing),
      ],
      LABEL,
      { isTrustedError: (err) => err instanceof TrustedError }
    );
    expect(await d.load('S', undefined)).toBeUndefined();
    await d.load('S', undefined);
    const reason = d.getLastLoadError!();
    expect(reason).toMatch(
      /^no AWS Emulator copy of stack .*S.* in any source \(--from-state: no cdkd state for S; --from-cfn-stack: --from-cfn-stack requires a region to query CloudFormation\.; --from-other: Error; \d+-character message withheld/
    );
    expect(reason).not.toContain('private detail');
    expect(warn.mock.calls.map((c: unknown[]) => String(c[0]))).toEqual([`${LABEL}: ${reason}. Falling back.`]);
  });

  it('only an error of the trusted class prints verbatim: a look-alike name is withheld', async () => {
    const lookAlike = new Error('s3://private-bucket/look-alike');
    lookAlike.name = 'LocalStateSourceError';
    const d = createEmulatorStateDetector(
      [
        {
          flag: '--from-state',
          create: () => {
            throw lookAlike;
          },
        },
      ],
      LABEL,
      { isTrustedError: (err) => err instanceof TrustedError }
    );
    await d.load('S', undefined);
    expect(d.getLastLoadError!()).not.toContain('private-bucket');
  });

  it('a candidate that failed to build is built again on the next read', async () => {
    let fail = true;
    const host = fake('host', () => true);
    const create = vi.fn(() => {
      if (fail) throw new Error('transient');
      return host;
    });
    const d = createEmulatorStateDetector([{ flag: '--from-state', create }], LABEL);
    expect(await d.load('S', undefined)).toBeUndefined();
    fail = false;
    expect((await d.load('S', undefined))!.resources['T']!.physicalId).toBe('host');
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('a factory exception other than the dispatcher configuration error is withheld', async () => {
    const d = createEmulatorStateDetector(
      [
        {
          flag: '--from-state',
          create: () => {
            throw new Error('s3://private-bucket/state');
          },
        },
      ],
      LABEL
    );
    await d.load('S', undefined);
    expect(d.getLastLoadError!()).not.toContain('private-bucket');
  });

  it('builds each candidate once, disposes every one built, is terminal, and stays writable', async () => {
    const cfn = fake('cfn', () => true);
    const host = fake('host', () => false);
    const create = vi.fn(() => cfn);
    const d = createEmulatorStateDetector(
      [{ flag: '--from-cfn-stack', create }, candidate('--from-state', host)],
      LABEL
    );
    await d.load('S', undefined);
    await d.load('S', undefined);
    expect(create).toHaveBeenCalledTimes(1);
    d.resolveTemplateSsmParameters = async () => ({ values: { N: 'x' }, secureStringLogicalIds: [] });
    expect((await d.resolveTemplateSsmParameters({} as never)).values).toEqual({ N: 'x' });
    d.dispose();
    d.dispose();
    expect(cfn.dispose).toHaveBeenCalledTimes(1);
    expect(host.dispose).toHaveBeenCalledTimes(1);
    await expect(d.load('S', undefined)).rejects.toThrow(/after dispose/);
    expect(d.label).toBe(LABEL);
  });

  it('a candidate still being built when disposed is disposed once built', async () => {
    const late = fake('late', () => true);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const d = createEmulatorStateDetector(
      [{ flag: '--from-state', create: async () => (await gate, late) }],
      LABEL
    );
    const pending = d.load('S', undefined).catch(() => undefined);
    d.dispose();
    release();
    await pending;
    expect(late.dispose).toHaveBeenCalledTimes(1);
  });
});

describe('createEmulatorStateDetector Fn::GetAtt read-back (#1063)', () => {
  it('delegates to the copy read, or reports nothing attempted when that source has no read-back', async () => {
    const withReadback = {
      ...fake('cfn', () => true),
      resolveAttribute: vi.fn(async () => ({ value: 'arn:emu' })),
    };
    const d = createEmulatorStateDetector([candidate('--from-cfn-stack', withReadback)], LABEL);
    await d.load('S', 'us-east-1');
    expect(await d.resolveAttribute!('T', 'AWS::DynamoDB::Table', 'cfn', 'Arn')).toEqual({
      value: 'arn:emu',
    });
    expect(withReadback.resolveAttribute).toHaveBeenCalledWith('T', 'AWS::DynamoDB::Table', 'cfn', 'Arn');

    const host = createEmulatorStateDetector([candidate('--from-state', fake('host', () => true))], LABEL);
    await host.load('S', 'us-east-1');
    expect(await host.resolveAttribute!('T', 'AWS::DynamoDB::Table', 'host', 'Arn')).toEqual({
      reason: expect.any(String),
      notAttempted: true,
    });
  });
});

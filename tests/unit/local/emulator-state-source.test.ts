/**
 * go-to-k/cdk-local#1054 — `createEmulatorStateDetector`: the AWS Emulator copy
 * of a stack is read from the ONE candidate source that has it.
 */
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  AmbiguousEmulatorStateError,
  createEmulatorStateDetector,
  type EmulatorStateCandidate,
} from '../../../src/local/emulator-state-source.js';
import type { LocalStateProvider, LocalStateRecord } from '../../../src/local/local-state-provider.js';
import { getLogger } from '../../../src/utils/logger.js';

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

afterEach(() => vi.restoreAllMocks());

describe('createEmulatorStateDetector', () => {
  it('reads the one candidate that has the stack, says which once, and answers for it', async () => {
    const info = vi.spyOn(getLogger(), 'info').mockImplementation(() => undefined);
    const cfn = fake('cfn', () => false);
    const host = fake('host', () => true);
    const d = createEmulatorStateDetector([candidate('--from-cfn-stack', cfn), candidate('--from-state', host)]);
    expect((await d.load('S', 'us-east-1'))!.resources['T']!.physicalId).toBe('host');
    await d.load('S', 'us-east-1');
    const lines = info.mock.calls.map((c) => String(c[0]));
    expect(lines).toEqual([expect.stringMatching(/^Stack .*S.*: AWS Emulator copy read as deployed by --from-state\.$/)]);
    // The second read goes straight to the source found.
    expect(cfn.load).toHaveBeenCalledTimes(1);
    expect(host.load).toHaveBeenCalledTimes(2);
    expect(d.label).toBe('host');
    expect(await d.resolveDeployedFunctionEnv!('fn')).toEqual({ FROM: 'host' });
    expect(await d.resolveLambdaExecutionRoleArn!('fn')).toBe('arn:host');
    expect((await d.resolveTemplateSsmParameters!({} as never)).values).toEqual({ P: 'host' });
    await d.buildCrossStackResolver('us-east-1');
    expect(host.buildCrossStackResolver).toHaveBeenCalledWith('us-east-1');
    expect(cfn.buildCrossStackResolver).not.toHaveBeenCalled();
    expect(d.getLastLoadError!()).toBeUndefined();
  });

  it('refuses a stack two candidates have, naming both and the remedy', async () => {
    const d = createEmulatorStateDetector([
      candidate('--from-cfn-stack', fake('cfn', () => true)),
      candidate('--from-state', fake('host', () => true)),
    ]);
    const read = d.load('S', 'us-east-1');
    await expect(read).rejects.toBeInstanceOf(AmbiguousEmulatorStateError);
    await expect(d.load('S', 'us-east-1')).rejects.toThrow(
      /Stack .*S.* is deployed into AWS Emulator in more than one way \(--from-cfn-stack and --from-state\).*Destroy one of them in AWS Emulator/
    );
  });

  it('returns nothing when no candidate has the stack, naming each reason, a build failure included', async () => {
    const d = createEmulatorStateDetector([
      candidate('--from-state', fake('host', () => false, 'no cdkd state for S')),
      {
        flag: '--from-cfn-stack',
        create: () => {
          throw new Error('--from-cfn-stack requires a region\nto query CloudFormation.');
        },
      },
    ]);
    expect(await d.load('S', undefined)).toBeUndefined();
    expect(d.getLastLoadError!()).toMatch(
      /^no AWS Emulator copy of stack .*S.* in any source \(--from-state: no cdkd state for S; --from-cfn-stack: --from-cfn-stack requires a region to query CloudFormation\.\)$/
    );
    // Before any successful read the first buildable candidate answers.
    expect(d.label).toBe('host');
  });

  it('detects again when the source found earlier no longer has the stack', async () => {
    let hostHas = true;
    let cfnHas = false;
    const d = createEmulatorStateDetector([
      candidate('--from-cfn-stack', fake('cfn', () => cfnHas)),
      candidate('--from-state', fake('host', () => hostHas)),
    ]);
    await d.load('S', undefined);
    hostHas = false;
    cfnHas = true;
    expect((await d.load('S', undefined))!.resources['T']!.physicalId).toBe('cfn');
  });

  it('builds each candidate once, disposes every one built, and stays writable for the nested wrapper', async () => {
    const cfn = fake('cfn', () => true);
    const host = fake('host', () => false);
    const create = vi.fn(() => cfn);
    const d = createEmulatorStateDetector([{ flag: '--from-cfn-stack', create }, candidate('--from-state', host)]);
    await d.load('S', undefined);
    await d.load('S', undefined);
    expect(create).toHaveBeenCalledTimes(1);
    d.resolveTemplateSsmParameters = async () => ({ values: { N: 'x' }, secureStringLogicalIds: [] });
    expect((await d.resolveTemplateSsmParameters({} as never)).values).toEqual({ N: 'x' });
    d.dispose();
    expect(cfn.dispose).toHaveBeenCalledTimes(1);
    expect(host.dispose).toHaveBeenCalledTimes(1);
  });
});

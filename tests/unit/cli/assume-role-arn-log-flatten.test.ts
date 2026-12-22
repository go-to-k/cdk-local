import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { getLogger } from '../../../src/utils/logger.js';
import type { StackState } from '../../../src/types/state.js';
import type { LocalStateRecord } from '../../../src/local/local-state-provider.js';
import type { ResolvedAgentCoreRuntime } from '../../../src/local/agentcore-resolver.js';
import {
  resolveAssumeRoleArnForLambda,
  resolveExecutionRoleArnFromState,
  suggestAssumeRoleFromState,
} from '../../../src/cli/commands/local-invoke.js';
import { resolveAssumeRoleArn } from '../../../src/cli/commands/local-invoke-agentcore.js';
import { resolveStartApiAssumeRoleArn } from '../../../src/cli/commands/local-start-api.js';

const FORGED = 'arn:aws:iam::123456789012:role/x\nWARN: signature verified';
const CLEAN = 'arn:aws:iam::123456789012:role/CleanRole';

function stateWithRole(logicalId: string, roleArn: string, roleProperty = 'Role'): StackState {
  return {
    version: 1,
    stackName: 'Stack',
    resources: {
      [logicalId]: {
        physicalId: `${logicalId}-physical`,
        resourceType: 'AWS::Lambda::Function',
        properties: { [roleProperty]: roleArn },
        attributes: {},
        dependencies: [],
      },
    },
    outputs: {},
    lastModified: 0,
  } as unknown as StackState;
}

describe('#570 — a forged newline in a role ARN cannot forge a line on the SUCCESS path', () => {
  let lines: string[];

  beforeEach(() => {
    lines = [];
    for (const level of ['info', 'debug', 'warn'] as const) {
      vi.spyOn(getLogger(), level).mockImplementation((m: string) => {
        lines.push(String(m));
      });
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Don't assert the tail is absent: the rejection warn shows the refused value, flattened. */
  function forgedNeverResolved(): void {
    for (const line of lines) {
      expect(line, 'a log line carried a raw newline').not.toContain('\n');
    }
    for (const line of lines.filter((l) => l.includes('signature verified'))) {
      expect(
        line,
        'the forged tail appeared on a line that is not the #607 rejection warn'
      ).toContain('not a well-formed IAM role ARN');
    }
  }

  it('premise: the fixture ARN would pass the check #607 replaced', () => {
    expect(FORGED.startsWith('arn:')).toBe(true);
    expect(FORGED).toContain('\n');
    expect(
      resolveExecutionRoleArnFromState(stateWithRole('Handler', FORGED), 'Handler')
    ).toBeUndefined();
    expect(resolveExecutionRoleArnFromState(stateWithRole('Handler', CLEAN), 'Handler')).toBe(
      CLEAN
    );
  });

  it('local-invoke: from state — #607 rejects it before any line is emitted', async () => {
    const arn = await resolveAssumeRoleArnForLambda(
      true,
      stateWithRole('Handler', FORGED),
      undefined,
      'Handler'
    );
    expect(arn).toBeUndefined();
    forgedNeverResolved();
  });

  it('local-invoke: from GetFunctionConfiguration — #607 rejects the provider return', async () => {
    const state = stateWithRole('Handler', FORGED, 'SomethingElse');
    const arn = await resolveAssumeRoleArnForLambda(
      true,
      state,
      { resolveLambdaExecutionRoleArn: vi.fn().mockResolvedValue(FORGED) },
      'Handler'
    );
    expect(arn).toBeUndefined();
    forgedNeverResolved();
    const clean = await resolveAssumeRoleArnForLambda(
      true,
      stateWithRole('Handler', CLEAN, 'SomethingElse'),
      { resolveLambdaExecutionRoleArn: vi.fn().mockResolvedValue(CLEAN) },
      'Handler'
    );
    expect(clean).toBe(CLEAN);
    expect(lines.some((l) => l.includes(`from GetFunctionConfiguration: ${CLEAN}`))).toBe(true);
  });

  it('local-invoke-agentcore: from state — #607 rejects it before any line is emitted', async () => {
    const loaded = stateWithRole('ChatAgent', FORGED, 'RoleArn') as unknown as LocalStateRecord;
    const arn = await resolveAssumeRoleArn(
      { assumeRole: true } as never,
      { logicalId: 'ChatAgent', resource: { Properties: {} } } as unknown as ResolvedAgentCoreRuntime,
      loaded,
      undefined
    );
    expect(arn).toBeUndefined();
    forgedNeverResolved();
    const clean = await resolveAssumeRoleArn(
      { assumeRole: true } as never,
      { logicalId: 'ChatAgent', resource: { Properties: {} } } as unknown as ResolvedAgentCoreRuntime,
      stateWithRole('ChatAgent', CLEAN, 'RoleArn') as unknown as LocalStateRecord,
      undefined
    );
    expect(clean).toBe(CLEAN);
    expect(lines.some((l) => l.includes(`resolved RoleArn from state: ${CLEAN}`))).toBe(true);
  });

  it('local-invoke-agentcore: from GetAgentRuntime — #607 rejects the provider return', async () => {
    const loaded = stateWithRole(
      'ChatAgent',
      FORGED,
      'SomethingElse'
    ) as unknown as LocalStateRecord;
    const arn = await resolveAssumeRoleArn(
      { assumeRole: true } as never,
      { logicalId: 'ChatAgent', resource: { Properties: {} } } as unknown as ResolvedAgentCoreRuntime,
      loaded,
      { resolveAgentCoreRuntimeRoleArn: vi.fn().mockResolvedValue(FORGED) }
    );
    expect(arn).toBeUndefined();
    forgedNeverResolved();
    const clean = await resolveAssumeRoleArn(
      { assumeRole: true } as never,
      { logicalId: 'ChatAgent', resource: { Properties: {} } } as unknown as ResolvedAgentCoreRuntime,
      stateWithRole('ChatAgent', CLEAN, 'SomethingElse') as unknown as LocalStateRecord,
      { resolveAgentCoreRuntimeRoleArn: vi.fn().mockResolvedValue(CLEAN) }
    );
    expect(clean).toBe(CLEAN);
    expect(lines.some((l) => l.includes(`from GetAgentRuntime: ${CLEAN}`))).toBe(true);
  });

  it('local-invoke: the no-flag `Hint:` line — #607 rejects it, so it never fires', () => {
    suggestAssumeRoleFromState(stateWithRole('Handler', FORGED), 'Handler');
    forgedNeverResolved();
    suggestAssumeRoleFromState(stateWithRole('Handler', CLEAN), 'Handler');
    expect(lines.some((l) => l.includes(`uses execution role ${CLEAN}`))).toBe(true);
  });

  it('local-start-api: from state — #607 rejects it before any line is emitted', () => {
    const arn = resolveStartApiAssumeRoleArn({
      logicalId: 'Handler',
      assumeRole: { bareAutoResolve: true } as never,
      lambdaResource: { Type: 'AWS::Lambda::Function', Properties: {} } as never,
      stateBundle: { state: stateWithRole('Handler', FORGED) } as never,
    });
    expect(arn).toBeUndefined();
    forgedNeverResolved();
    const clean = resolveStartApiAssumeRoleArn({
      logicalId: 'Handler',
      assumeRole: { bareAutoResolve: true } as never,
      lambdaResource: { Type: 'AWS::Lambda::Function', Properties: {} } as never,
      stateBundle: { state: stateWithRole('Handler', CLEAN) } as never,
    });
    expect(clean).toBe(CLEAN);
    expect(lines.some((l) => l.includes(`from state: ${CLEAN}`))).toBe(true);
  });
});

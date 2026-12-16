import { describe, expect, it, vi } from 'vite-plus/test';
import {
  createMixedModeStateProvider,
  withRealSideRoleLookups,
} from '../../../src/local/aws-emulator-mixed-mode.js';
import type {
  AttributeReadback,
  LocalStateProvider,
  LocalStateRecord,
} from '../../../src/local/local-state-provider.js';
import { prefetchStateAttributes } from '../../../src/local/state-attribute-readback.js';
import { substituteAgainstState } from '../../../src/local/state-resolver.js';
import { getLogger } from '../../../src/utils/logger.js';

/**
 * go-to-k/cdk-local#1063: in AWS Emulator mixed mode an `Fn::GetAtt` read-back
 * goes to the side the record came from, and an emulator physical ID never
 * reaches real AWS.
 */

const res = (resourceType: string, physicalId: string) => ({
  resourceType,
  physicalId,
  properties: {},
});

const realRecord: LocalStateRecord = {
  resources: {
    Secret: res('AWS::SecretsManager::Secret', 'real-secret'),
    Table: res('AWS::DynamoDB::Table', 'real-table'),
  },
  outputs: {},
  region: 'us-east-1',
};
const emuRecord: LocalStateRecord = {
  resources: {
    Secret: res('AWS::SecretsManager::Secret', 'emu-secret'),
    Table: res('AWS::DynamoDB::Table', 'emu-table'),
  },
  outputs: {},
  region: 'us-east-1',
};

function side(record: LocalStateRecord | undefined, tag: string) {
  const resolveAttribute = vi.fn(
    async (_id: string, _type: string, physicalId: string, attribute: string) =>
      ({ value: `${tag}:${physicalId}:${attribute}` }) as AttributeReadback
  );
  const provider = {
    label: '--from-cfn-stack',
    load: vi.fn(async () => record),
    buildCrossStackResolver: vi.fn(async () => undefined),
    dispose: vi.fn(),
    resolveAttribute,
  } satisfies LocalStateProvider;
  return provider;
}

const reads = [
  { 'Fn::GetAtt': ['Secret', 'Id'] },
  { 'Fn::GetAtt': ['Table', 'Arn'] },
];

describe('mixed mode Fn::GetAtt read-back', () => {
  it('reads a real-AWS record in real AWS and an emulator record in the emulator', async () => {
    const real = side(realRecord, 'real');
    const emulator = side(emuRecord, 'emu');
    const p = createMixedModeStateProvider({ emulator, real, realServices: ['SECRETS_MANAGER'] });
    const loaded = (await p.load('S', 'us-east-1'))!;
    const out = await prefetchStateAttributes(p, loaded.resources, reads);

    expect(real.resolveAttribute).toHaveBeenCalledExactlyOnceWith(
      'Secret',
      'AWS::SecretsManager::Secret',
      'real-secret',
      'Id'
    );
    expect(emulator.resolveAttribute).toHaveBeenCalledExactlyOnceWith(
      'Table',
      'AWS::DynamoDB::Table',
      'emu-table',
      'Arn'
    );
    expect(substituteAgainstState(reads[0], { resources: out })).toEqual({
      kind: 'literal',
      value: 'real:real-secret:Id',
    });
    expect(substituteAgainstState(reads[1], { resources: out })).toEqual({
      kind: 'literal',
      value: 'emu:emu-table:Arn',
    });
  });

  it('never sends an emulator physical ID to real AWS', async () => {
    const real = side(realRecord, 'real');
    const emulator = side(emuRecord, 'emu');
    const p = createMixedModeStateProvider({ emulator, real, realServices: ['SECRETS_MANAGER'] });
    await p.load('S', 'us-east-1');
    // A caller asking for a real-side logical ID under the emulator's physical
    // ID (a record from an older load) is refused, not forwarded.
    expect(
      await p.resolveAttribute!('Secret', 'AWS::SecretsManager::Secret', 'emu-secret', 'Id')
    ).toEqual({ reason: expect.stringMatching(/real AWS record/) });
    // Same logical ID, a different type: refused too.
    expect(await p.resolveAttribute!('Secret', 'AWS::SQS::Queue', 'real-secret', 'Arn')).toEqual({
      reason: expect.stringMatching(/real AWS record/),
    });
    for (const call of real.resolveAttribute.mock.calls) {
      expect(call[2]).not.toMatch(/^emu-/);
    }
    expect(real.resolveAttribute).not.toHaveBeenCalled();
  });

  it('reads every record from the emulator when real AWS could not be read', async () => {
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
    try {
      const real = side(undefined, 'real');
      const emulator = side(emuRecord, 'emu');
      const p = createMixedModeStateProvider({ emulator, real, realServices: ['SECRETS_MANAGER'] });
      const loaded = (await p.load('S', 'us-east-1'))!;
      await prefetchStateAttributes(p, loaded.resources, reads);
      expect(real.resolveAttribute).not.toHaveBeenCalled();
      expect(emulator.resolveAttribute).toHaveBeenCalledTimes(2);
      expect(emulator.resolveAttribute.mock.calls.map((c) => c[2]).sort()).toEqual([
        'emu-secret',
        'emu-table',
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it('reads only excepted records from real AWS when the emulator has no copy', async () => {
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
    try {
      const real = side(realRecord, 'real');
      const emulator = side(undefined, 'emu');
      const p = createMixedModeStateProvider({ emulator, real, realServices: ['SECRETS_MANAGER'] });
      const loaded = (await p.load('S', 'us-east-1'))!;
      await prefetchStateAttributes(p, loaded.resources, reads);
      expect(real.resolveAttribute).toHaveBeenCalledExactlyOnceWith(
        'Secret',
        'AWS::SecretsManager::Secret',
        'real-secret',
        'Id'
      );
      expect(emulator.resolveAttribute).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('a workload excepting nothing reads every attribute from the emulator', async () => {
    const emulator = side(emuRecord, 'emu');
    const real = side(realRecord, 'real');
    const p = withRealSideRoleLookups(emulator, () => real);
    const loaded = (await p.load('S', 'us-east-1'))!;
    await prefetchStateAttributes(p, loaded.resources, reads);
    expect(emulator.resolveAttribute).toHaveBeenCalledTimes(2);
    expect(real.resolveAttribute).not.toHaveBeenCalled();
    expect(real.load).not.toHaveBeenCalled();
  });
});

describe('mixed mode read-back with an emulator side that cannot read back', () => {
  it('reports nothing attempted, so the usual drop warning carries no cause', async () => {
    const real = side(realRecord, 'real');
    const { resolveAttribute: _none, ...emulator } = side(emuRecord, 'emu');
    const p = createMixedModeStateProvider({ emulator, real, realServices: ['SECRETS_MANAGER'] });
    await p.load('S', 'us-east-1');
    expect(await p.resolveAttribute!('Table', 'AWS::DynamoDB::Table', 'emu-table', 'Arn')).toEqual({
      reason: expect.any(String),
      notAttempted: true,
    });
  });
});

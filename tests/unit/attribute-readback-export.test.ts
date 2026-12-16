import { describe, expect, it } from 'vite-plus/test';
import * as main from '../../src/index.js';
import * as internal from '../../src/internal.js';
import type { StackInfo } from '../../src/synthesis/assembly-reader.js';
import type { ResourceState } from '../../src/types/state.js';

/**
 * go-to-k/cdk-local#1072: the `--from-cfn-stack` `Fn::GetAtt` read-back is
 * reachable from `cdk-local/internal`, so a host with its own copy of
 * `run-task` / `invoke` / `start-api` / `invoke-agentcore` (cdkd,
 * go-to-k/cdkd#8431) reads an uncaptured attribute back the way cdk-local's
 * commands do, and the public substituter resolves it.
 */

const QUEUE_URL = 'https://sqs.us-east-1.amazonaws.com/123456789012/q';
const QUEUE_ARN = 'arn:aws:sqs:us-east-1:123456789012:q';

function cfnRecords(): Record<string, ResourceState> {
  const record = (physicalId: string, resourceType: string): ResourceState => ({
    physicalId,
    resourceType,
    properties: {},
    attributes: {},
    dependencies: [],
  });
  return {
    Queue: record(QUEUE_URL, 'AWS::SQS::Queue'),
    Bucket: record('my-bucket', 'AWS::S3::Bucket'),
  };
}

/** A provider whose read-back answers `Queue.Arn` and fails `Bucket.Arn`. */
function readbackProvider(calls: string[]) {
  return {
    resolveAttribute: async (logicalId: string, _type: string, _id: string, attribute: string) => {
      calls.push(`${logicalId}.${attribute}`);
      if (logicalId === 'Queue' && attribute === 'Arn') return { value: QUEUE_ARN };
      return { reason: 'AccessDenied on GetResource' };
    },
  };
}

describe('the Fn::GetAtt read-back exports (#1072)', () => {
  it('are exported from cdk-local/internal, not the main entry', () => {
    for (const name of [
      'prefetchStateAttributes',
      'prefetchEcsStateAttributes',
      'ecsTargetTaskDefinitions',
      'sharedEcsPrefetchScope',
    ]) {
      expect(internal, `cdk-local/internal is missing ${name}`).toHaveProperty(name);
      expect(typeof (internal as Record<string, unknown>)[name]).toBe('function');
      expect(main).not.toHaveProperty(name);
    }
  });

  it('prefetchStateAttributes feeds the public substituter, naming a failed read', async () => {
    const calls: string[] = [];
    const loaded = cfnRecords();
    const env = {
      QUEUE_ARN: { 'Fn::GetAtt': ['Queue', 'Arn'] },
      BUCKET_ARN: { 'Fn::GetAtt': ['Bucket', 'Arn'] },
    };
    const resources = await internal.prefetchStateAttributes(
      readbackProvider(calls),
      loaded,
      Object.values(env)
    );
    expect(calls.sort()).toEqual(['Bucket.Arn', 'Queue.Arn']);
    // The loaded map is left as it was: a host keeps it for other readers.
    expect(loaded['Queue']!.attributes).toEqual({});

    const { env: out, audit } = await main.substituteEnvVarsFromStateAsync(env, {
      resources,
    });
    expect(out['QUEUE_ARN']).toBe(QUEUE_ARN);
    expect(out).not.toHaveProperty('BUCKET_ARN');
    // The failure cause reaches the substituter's reason (source path: both
    // entries import the same `state-attribute-readback.ts` module; that the
    // built entries share one chunk for it is checked on `dist/` in the PR).
    const bucket = audit.unresolved.find((u) => u.key === 'BUCKET_ARN');
    expect(bucket?.reason).toContain('AccessDenied on GetResource');
  });

  it('prefetchStateAttributes returns the loaded map itself without a read-back', async () => {
    const loaded = cfnRecords();
    const env = [{ 'Fn::GetAtt': ['Queue', 'Arn'] }];
    expect(await internal.prefetchStateAttributes(undefined, loaded, env)).toBe(loaded);
    expect(await internal.prefetchStateAttributes({}, loaded, env)).toBe(loaded);
  });

  it('prefetchEcsStateAttributes reads only the target task definition, scoped by sharedEcsPrefetchScope', async () => {
    const taskDef = (envLogicalId: string) => ({
      Type: 'AWS::ECS::TaskDefinition',
      Properties: {
        ContainerDefinitions: [
          {
            Name: 'app',
            Image: 'x',
            Environment: [{ Name: 'V', Value: { 'Fn::GetAtt': [envLogicalId, 'Arn'] } }],
          },
        ],
      },
    });
    const stack = {
      stackName: 'S',
      region: 'us-east-1',
      template: {
        Resources: {
          Queue: { Type: 'AWS::SQS::Queue' },
          Bucket: { Type: 'AWS::S3::Bucket' },
          TaskDef: taskDef('Queue'),
          OtherTask: taskDef('Bucket'),
        },
      },
    } as unknown as StackInfo;

    expect([...(internal.ecsTargetTaskDefinitions('TaskDef', stack) ?? [])]).toEqual([
      'TaskDef',
    ]);
    const calls: string[] = [];
    // Typed through the export, so dropping `type EcsPrefetchScope` fails typecheck.
    const scope: internal.EcsPrefetchScope = internal.sharedEcsPrefetchScope(stack, 'TaskDef');
    const resources = await internal.prefetchEcsStateAttributes(
      readbackProvider(calls) as never,
      cfnRecords(),
      stack,
      scope
    );
    expect(calls).toEqual(['Queue.Arn']);
    expect(resources['Queue']!.attributes).toEqual({ Arn: QUEUE_ARN });
  });
});

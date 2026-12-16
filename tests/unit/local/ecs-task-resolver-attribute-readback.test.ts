import { describe, expect, it, vi } from 'vite-plus/test';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';
import {
  prefetchEcsStateAttributes,
  resolveEcsTaskTarget,
} from '../../../src/local/ecs-task-resolver.js';
import type { AttributeReadback } from '../../../src/local/local-state-provider.js';
import type { ResourceState } from '../../../src/types/state.js';

/**
 * go-to-k/cdk-local#1063, ECS: under `--from-cfn-stack` a container's
 * `Fn::GetAtt` env / secret / argv value is read back from the deployed
 * resource before the sync resolution, instead of being dropped.
 */

const QUEUE_URL = 'https://sqs.us-east-1.amazonaws.com/123456789012/q';
const QUEUE_ARN = 'arn:aws:sqs:us-east-1:123456789012:q';
const SECRET_ARN = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:s-AbCdEf';

function record(physicalId: string, resourceType: string): ResourceState {
  return { physicalId, resourceType, properties: {}, attributes: {}, dependencies: [] };
}

function cfnRecords(): Record<string, ResourceState> {
  return {
    Queue: record(QUEUE_URL, 'AWS::SQS::Queue'),
    Secret: record(SECRET_ARN, 'AWS::SecretsManager::Secret'),
    Key: record('AKIAEXAMPLE', 'AWS::IAM::AccessKey'),
    Repo: record('my-repo', 'AWS::ECR::Repository'),
    TaskDef: record('arn:td', 'AWS::ECS::TaskDefinition'),
  };
}

function stack(): StackInfo {
  return {
    stackName: 'S',
    region: 'us-east-1',
    template: {
      Resources: {
        Queue: { Type: 'AWS::SQS::Queue' },
        Secret: { Type: 'AWS::SecretsManager::Secret' },
        Key: { Type: 'AWS::IAM::AccessKey' },
        Repo: { Type: 'AWS::ECR::Repository' },
        TaskDef: {
          Type: 'AWS::ECS::TaskDefinition',
          Properties: {
            ContainerDefinitions: [
              {
                Name: 'app',
                Image: 'public.ecr.aws/docker/library/busybox:latest',
                Environment: [
                  { Name: 'QUEUE_ARN', Value: { 'Fn::GetAtt': ['Queue', 'Arn'] } },
                  { Name: 'QUEUE_NAME', Value: { 'Fn::Sub': 'name=${Queue.QueueName}' } },
                  { Name: 'AWS_SECRET', Value: { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] } },
                  { Name: 'PLAIN', Value: 'x' },
                ],
                Secrets: [{ Name: 'DB', ValueFrom: { 'Fn::GetAtt': ['Secret', 'Id'] } }],
                Command: [
                  'run',
                  { 'Fn::GetAtt': ['Queue', 'Arn'] },
                  { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] },
                ],
              },
              {
                Name: 'sidecar',
                Image: 'public.ecr.aws/docker/library/busybox:latest',
                Environment: [{ Name: 'REPO', Value: { 'Fn::GetAtt': ['Repo', 'Arn'] } }],
              },
            ],
          },
        },
      },
    },
  } as unknown as StackInfo;
}

function provider() {
  const values: Record<string, unknown> = {
    'Queue.Arn': QUEUE_ARN,
    'Queue.QueueName': 'q',
    'Secret.Id': SECRET_ARN,
    'Key.SecretAccessKey': 'wJalrXUtnFEMI/K7MDENG',
    'Repo.Arn': 'arn:aws:ecr:us-east-1:123456789012:repository/my-repo',
  };
  const resolveAttribute = vi.fn(
    async (logicalId: string, _t: string, _p: string, attribute: string): Promise<AttributeReadback> =>
      Object.hasOwn(values, `${logicalId}.${attribute}`)
        ? { value: values[`${logicalId}.${attribute}`] }
        : { reason: 'not in the model' }
  );
  return { resolveAttribute, label: 'x', load: vi.fn(), buildCrossStackResolver: vi.fn(), dispose: vi.fn() };
}

describe('prefetchEcsStateAttributes + resolveEcsTaskTarget (#1063)', () => {
  it('resolves GetAtt env / secret / argv values; a credential attribute stays off the argv', async () => {
    const p = provider();
    const s = stack();
    const stateResources = await prefetchEcsStateAttributes(p, cfnRecords(), s);
    const task = resolveEcsTaskTarget('S:TaskDef', [s], { stateResources });
    const app = task.containers.find((c) => c.name === 'app')!;

    expect(app.environment['QUEUE_ARN']).toBe(QUEUE_ARN);
    expect(app.environment['QUEUE_NAME']).toBe('name=q');
    expect(app.environment['PLAIN']).toBe('x');
    // A credential attribute is served through the value-less `-e KEY` channel.
    expect(app.environment['AWS_SECRET']).toBe('wJalrXUtnFEMI/K7MDENG');
    expect(app.sensitiveEnvKeys).toEqual(['AWS_SECRET']);
    expect(app.secrets).toEqual([{ name: 'DB', valueFrom: SECRET_ARN }]);
    expect(app.warnings).toEqual([]);
    // The argv element reading a credential is refused, the other resolved.
    expect(app.command).toEqual(['run', QUEUE_ARN, '']);
    expect(app.unresolvedCommandElements).toEqual([
      expect.objectContaining({ field: 'Command', index: 2, reason: expect.stringMatching(/secret/) }),
    ]);
  });

  it('reads each resource attribute once, never for a secret-capable argv-only read', async () => {
    const p = provider();
    const s = stack();
    // Drop the env read of the credential: only the argv one remains.
    const def = (s.template.Resources!['TaskDef']!.Properties!['ContainerDefinitions'] as Array<
      Record<string, unknown>
    >)[0]!;
    def['Environment'] = (def['Environment'] as Array<{ Name: string }>).filter(
      (e) => e.Name !== 'AWS_SECRET'
    );
    await prefetchEcsStateAttributes(p, cfnRecords(), s);
    const asked = p.resolveAttribute.mock.calls.map((c) => `${c[0]}.${c[3]}`).sort();
    expect(asked).toEqual(['Queue.Arn', 'Queue.QueueName', 'Repo.Arn', 'Secret.Id']);
  });

  it('narrows to the named containers (mixed-mode per-container state)', async () => {
    const p = provider();
    await prefetchEcsStateAttributes(p, cfnRecords(), stack(), new Set(['sidecar']));
    expect(p.resolveAttribute.mock.calls.map((c) => `${c[0]}.${c[3]}`)).toEqual(['Repo.Arn']);
  });

  it('a failed read-back keeps the warn-and-drop, naming the cause', async () => {
    const p = {
      ...provider(),
      resolveAttribute: vi.fn(
        async (): Promise<AttributeReadback> => ({
          reason: 'Cloud Control GetResource failed: AccessDeniedException (HTTP 403)',
        })
      ),
    };
    const s = stack();
    const stateResources = await prefetchEcsStateAttributes(p, cfnRecords(), s);
    const task = resolveEcsTaskTarget('S:TaskDef', [s], { stateResources });
    const app = task.containers.find((c) => c.name === 'app')!;
    expect(app.environment['QUEUE_ARN']).toBeUndefined();
    expect(app.warnings).toContainEqual(
      expect.stringMatching(
        /^Environment QUEUE_ARN dropped: .*reading it from the deployed resource failed: .*AccessDeniedException/
      )
    );
  });

  it('makes no call without a read-back, or when nothing is uncaptured', async () => {
    const records = cfnRecords();
    expect(await prefetchEcsStateAttributes(undefined, records, stack())).toBe(records);
    const p = provider();
    const literal = {
      stackName: 'S',
      region: 'us-east-1',
      template: {
        Resources: {
          TaskDef: {
            Type: 'AWS::ECS::TaskDefinition',
            Properties: {
              ContainerDefinitions: [
                { Name: 'a', Image: 'x', Environment: [{ Name: 'Q', Value: { Ref: 'Queue' } }] },
              ],
            },
          },
        },
      },
    } as unknown as StackInfo;
    expect(await prefetchEcsStateAttributes(p, records, literal)).toBe(records);
    expect(p.resolveAttribute).not.toHaveBeenCalled();
  });
});

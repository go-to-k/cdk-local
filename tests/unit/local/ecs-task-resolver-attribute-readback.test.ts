import { describe, expect, it, vi } from 'vite-plus/test';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';
import {
  ecsTargetTaskDefinitions,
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
    OtherTask: record('arn:td2', 'AWS::ECS::TaskDefinition'),
    Inner: record('arn:aws:cloudformation:us-east-1:123456789012:stack/Inner/x', 'AWS::CloudFormation::Stack'),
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
        Inner: { Type: 'AWS::CloudFormation::Stack' },
        OtherTask: {
          Type: 'AWS::ECS::TaskDefinition',
          Properties: {
            ContainerDefinitions: [
              {
                Name: 'other',
                Image: 'x',
                Environment: [{ Name: 'T', Value: { 'Fn::GetAtt': ['Secret', 'Name'] } }],
              },
            ],
          },
        },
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
                  { Name: 'INNER', Value: { 'Fn::GetAtt': ['Inner', 'Outputs.Token'] } },
                ],
                Secrets: [
                  { Name: 'DB', ValueFrom: { 'Fn::GetAtt': ['Secret', 'Id'] } },
                  // A nested output holding a secret ARN (kept) and one holding
                  // anything else (refused, never echoed).
                  { Name: 'NESTED_ARN', ValueFrom: { 'Fn::GetAtt': ['Inner', 'Outputs.SecretArn'] } },
                  { Name: 'NESTED_RAW', ValueFrom: { 'Fn::GetAtt': ['Inner', 'Outputs.Token'] } },
                ],
                // One distinct attribute per argv field: each is read for itself.
                Command: [
                  'run',
                  { 'Fn::GetAtt': ['Queue', 'QueueUrl'] },
                  { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] },
                ],
                EntryPoint: [{ 'Fn::GetAtt': ['Repo', 'RepositoryUri'] }],
                HealthCheck: { Command: ['CMD', { 'Fn::GetAtt': ['Secret', 'Name'] }] },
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
    'Repo.RepositoryUri': '123456789012.dkr.ecr.us-east-1.amazonaws.com/my-repo',
    'Queue.QueueUrl': QUEUE_URL,
    'Secret.Name': 's',
    'Inner.Outputs.Token': 'nested-secret-token',
    'Inner.Outputs.SecretArn': SECRET_ARN,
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
    // A credential attribute and a nested stack output are served through the
    // value-less `-e KEY` channel.
    expect(app.environment['AWS_SECRET']).toBe('wJalrXUtnFEMI/K7MDENG');
    expect(app.environment['INNER']).toBe('nested-secret-token');
    expect(app.sensitiveEnvKeys).toEqual(['AWS_SECRET', 'INNER']);
    // A nested-output ValueFrom is kept only as a secret pointer ARN.
    expect(app.secrets).toEqual([
      { name: 'DB', valueFrom: SECRET_ARN },
      { name: 'NESTED_ARN', valueFrom: SECRET_ARN },
    ]);
    expect(app.droppedSecretNames).toEqual(['NESTED_RAW']);
    expect(app.warnings).toEqual([
      expect.stringMatching(/^Secret NESTED_RAW dropped: .*is or may be a secret/),
    ]);
    expect(JSON.stringify(app.warnings)).not.toContain('nested-secret-token');
    // The argv element reading a credential is refused, the others resolved.
    expect(app.command).toEqual(['run', QUEUE_URL, '']);
    expect(app.entryPoint).toEqual(['123456789012.dkr.ecr.us-east-1.amazonaws.com/my-repo']);
    expect(app.healthCheck?.command).toEqual(['CMD', 's']);
    expect(app.unresolvedCommandElements).toEqual([
      expect.objectContaining({ field: 'Command', index: 2, reason: expect.stringMatching(/secret/) }),
    ]);
  });

  it('reads each attribute once, each argv field for itself, never a secret-capable argv-only read', async () => {
    const p = provider();
    const s = stack();
    // Drop the env read of the credential: only the argv one remains.
    const def = (s.template.Resources!['TaskDef']!.Properties!['ContainerDefinitions'] as Array<
      Record<string, unknown>
    >)[0]!;
    def['Environment'] = (def['Environment'] as Array<{ Name: string }>).filter(
      (e) => e.Name !== 'AWS_SECRET'
    );
    await prefetchEcsStateAttributes(p, cfnRecords(), s, {
      taskDefinitions: new Set(['TaskDef']),
    });
    const asked = p.resolveAttribute.mock.calls.map((c) => `${c[0]}.${c[3]}`).sort();
    expect(asked).toEqual([
      'Inner.Outputs.SecretArn',
      'Inner.Outputs.Token',
      'Queue.Arn',
      'Queue.QueueName',
      'Queue.QueueUrl',
      'Repo.Arn',
      'Repo.RepositoryUri',
      'Secret.Id',
      'Secret.Name',
    ]);
  });

  it('reads only the target task definition (run-task / a service target)', async () => {
    expect(ecsTargetTaskDefinitions('S:TaskDef', stack())).toEqual(new Set(['TaskDef']));
    expect(ecsTargetTaskDefinitions('S:Missing', stack())).toBeUndefined();
    expect(ecsTargetTaskDefinitions(undefined, stack())).toBeUndefined();
    const withService = stack();
    withService.template.Resources!['Svc'] = {
      Type: 'AWS::ECS::Service',
      Properties: { TaskDefinition: { Ref: 'OtherTask' } },
    };
    expect(ecsTargetTaskDefinitions('S:Svc', withService)).toEqual(new Set(['OtherTask']));
    const p = provider();
    await prefetchEcsStateAttributes(p, cfnRecords(), withService, {
      taskDefinitions: new Set(['OtherTask']),
    });
    expect(p.resolveAttribute.mock.calls.map((c) => `${c[0]}.${c[3]}`)).toEqual(['Secret.Name']);
  });

  it('refuses a Host.SourcePath reading a secret-capable attribute, quoting no value', async () => {
    const p = provider();
    const s = stack();
    const td = s.template.Resources!['TaskDef']!.Properties!;
    td['Volumes'] = [{ Name: 'v', Host: { SourcePath: { 'Fn::GetAtt': ['Inner', 'Outputs.Token'] } } }];
    const stateResources = await prefetchEcsStateAttributes(p, cfnRecords(), s);
    let message = '';
    try {
      resolveEcsTaskTarget('S:TaskDef', [s], { stateResources });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/Host\.SourcePath is built from a value that is or may be a secret/);
    expect(message).not.toContain('nested-secret-token');
  });

  it('narrows to the named containers (mixed-mode per-container state)', async () => {
    const p = provider();
    await prefetchEcsStateAttributes(p, cfnRecords(), stack(), {
      container: (name) => name === 'sidecar',
    });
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

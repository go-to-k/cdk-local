import { describe, expect, it } from 'vite-plus/test';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';
import {
  applyCrossStackResolverToTask,
  resolveEcsTaskTarget,
  type EcsImageResolutionContext,
} from '../../../src/local/ecs-task-resolver.js';

/**
 * go-to-k/cdk-local#1063: every ECS sink that must not receive a secret asks
 * ONE sensitivity predicate, which covers a secret-capable `Fn::GetAtt` AND a
 * `Ref` to a sensitive parameter (a decrypted SecureString, a nested-stack
 * parameter its parent passed a secret through). These cases take the
 * `Ref`-to-a-sensitive-parameter shape, which only the second source sees.
 */

const SECRET_ARN = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:db-AbCdEf';
const SECRET_TEXT = 'p@ss-not-an-arn';

function stack(container: Record<string, unknown>, extra: Record<string, unknown> = {}): StackInfo {
  return {
    stackName: 'S',
    region: 'us-east-1',
    template: {
      Parameters: {
        Pw: { Type: 'String' },
        PwArn: { Type: 'String' },
      },
      Resources: {
        TaskDef: {
          Type: 'AWS::ECS::TaskDefinition',
          Properties: {
            ContainerDefinitions: [{ Name: 'app', Image: 'busybox', ...container }],
            ...extra,
          },
        },
      },
    },
  } as unknown as StackInfo;
}

const context: EcsImageResolutionContext = {
  stateResources: {},
  stateParameters: { Pw: SECRET_TEXT, PwArn: SECRET_ARN },
  stateSensitiveParameters: ['Pw', 'PwArn'],
};

describe('ECS sinks and a sensitive parameter Ref', () => {
  it('Secrets ValueFrom: kept as a secret ARN, refused (never quoted) otherwise', () => {
    const task = resolveEcsTaskTarget(
      'S:TaskDef',
      [
        stack({
          Secrets: [
            { Name: 'RAW', ValueFrom: { Ref: 'Pw' } },
            { Name: 'ARN', ValueFrom: { Ref: 'PwArn' } },
          ],
        }),
      ],
      context
    );
    const app = task.containers[0]!;
    expect(app.secrets).toEqual([{ name: 'ARN', valueFrom: SECRET_ARN }]);
    expect(app.droppedSecretNames).toEqual(['RAW']);
    expect(JSON.stringify(app.warnings)).not.toContain(SECRET_TEXT);
  });

  it('Secrets ValueFrom through the cross-stack post-pass: refused, never quoted', async () => {
    const task = resolveEcsTaskTarget(
      'S:TaskDef',
      [
        stack({
          Secrets: [
            { Name: 'MIX', ValueFrom: { 'Fn::Join': ['', [{ 'Fn::ImportValue': 'X' }, { Ref: 'Pw' }]] } },
          ],
        }),
      ],
      context
    );
    await applyCrossStackResolverToTask(task, {
      resources: {},
      parameters: { Pw: SECRET_TEXT },
      sensitiveParameters: new Set(['Pw']),
      crossStackResolver: {
        resolveImport: async () => 'prefix-',
        resolveGetStackOutput: async () => undefined,
      },
    });
    const app = task.containers[0]!;
    expect(app.secrets).toEqual([]);
    expect(app.droppedSecretNames).toEqual(['MIX']);
    // Dropped by the post-pass with the sensitivity reason, not left at the
    // sync pass's cross-stack one.
    expect(app.warnings).toEqual([
      expect.stringMatching(/^Secret MIX dropped: its ValueFrom is built from a value that is or may be a secret/),
    ]);
    expect(JSON.stringify(app.warnings)).not.toContain(SECRET_TEXT);
  });

  it('Host.SourcePath: refused, never quoted', () => {
    let message = '';
    try {
      resolveEcsTaskTarget(
        'S:TaskDef',
        [
          stack(
            { MountPoints: [{ SourceVolume: 'v', ContainerPath: '/d' }] },
            { Volumes: [{ Name: 'v', Host: { SourcePath: { 'Fn::Sub': '/data/${Pw}' } } }] }
          ),
        ],
        context
      );
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/Host\.SourcePath is built from a value that is or may be a secret/);
    expect(message).not.toContain(SECRET_TEXT);
  });

  it('TaskRoleArn Fn::Join: a sensitive parameter is refused even when it forms a role ARN', () => {
    const roleOf = (piece: unknown) =>
      resolveEcsTaskTarget(
        'S:TaskDef',
        [stack({}, { TaskRoleArn: { 'Fn::Join': ['', ['arn:aws:iam::123456789012:role/', piece]] } })],
        context
      ).taskRoleArn;
    // `p@ss-not-an-arn` is a valid role name: the ARN would put the secret
    // in AssumeRole's logs and errors.
    expect(roleOf({ Ref: 'Pw' })).toBeUndefined();
  });

  it('TaskRoleArn Fn::Join: a custom-resource / credential attribute', () => {
    const records = {
      Custom: {
        physicalId: 'c',
        resourceType: 'Custom::RoleMaker',
        properties: {},
        attributes: { RoleName: 'made-role', Junk: 'not a role name!' },
      },
      Key: {
        physicalId: 'AKIAEXAMPLE',
        resourceType: 'AWS::IAM::AccessKey',
        properties: {},
        attributes: { SecretAccessKey: 'wJalrXUtnFEMI' },
      },
    } as never;
    const roleOf = (piece: unknown) =>
      resolveEcsTaskTarget(
        'S:TaskDef',
        [stack({}, { TaskRoleArn: { 'Fn::Join': ['', ['arn:aws:iam::123456789012:role/', piece]] } })],
        { stateResources: records }
      ).taskRoleArn;
    // Only suspected (any custom-resource attribute): used as a role ARN...
    expect(roleOf({ 'Fn::GetAtt': ['Custom', 'RoleName'] })).toBe(
      'arn:aws:iam::123456789012:role/made-role'
    );
    // ...and refused when it does not form one.
    expect(roleOf({ 'Fn::GetAtt': ['Custom', 'Junk'] })).toBeUndefined();
    // A credential attribute is a certain secret: refused whatever the shape.
    expect(roleOf({ 'Fn::GetAtt': ['Key', 'SecretAccessKey'] })).toBeUndefined();
  });

  it('Environment {{resolve:}} built from the parameter: dropped, not served as its token', () => {
    const task = resolveEcsTaskTarget(
      'S:TaskDef',
      [
        stack({
          Environment: [
            {
              Name: 'DB_PASSWORD',
              Value: { 'Fn::Sub': '{{resolve:secretsmanager:${PwArn}:SecretString:password}}' },
            },
          ],
        }),
      ],
      context
    );
    const app = task.containers[0]!;
    expect(app.environment['DB_PASSWORD']).toBeUndefined();
    expect(app.warnings).toEqual([
      expect.stringMatching(/^Environment DB_PASSWORD dropped: .*dynamic reference/),
    ]);
  });
});

import { describe, expect, it, vi } from 'vite-plus/test';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';
import type { ResolvedLambda } from '../../../src/local/lambda-resolver.js';
import type { AttributeReadback, LocalStateProvider } from '../../../src/local/local-state-provider.js';

/**
 * Site bindings for go-to-k/cdk-local#1063: each command that substitutes a
 * container value against a `--from-cfn-stack` record reads its uncaptured
 * `Fn::GetAtt`s back through the provider, while the provider is alive, before
 * substituting.
 */

vi.mock('@aws-sdk/client-sts', () => ({
  STSClient: class {
    async send(): Promise<unknown> {
      return { Account: '123456789012' };
    }
    destroy(): void {}
  },
  AssumeRoleCommand: class {},
  GetCallerIdentityCommand: class {},
}));

const { resolveLambdaContainerEnv } = await import('../../../src/cli/commands/local-invoke.js');
const runTask = await import('../../../src/cli/commands/local-run-task.js');
const service = await import('../../../src/cli/commands/ecs-service-emulator.js');
const { resolveNestedStackParameters } = await import('../../../src/local/nested-stack-state.js');
const agentcore = await import('../../../src/cli/commands/local-invoke-agentcore.js');
const { buildContainerSpec } = await import('../../../src/cli/commands/local-start-api.js');

const QUEUE_URL = 'https://sqs.us-east-1.amazonaws.com/123456789012/q';
const QUEUE_ARN = 'arn:aws:sqs:us-east-1:123456789012:q';

function cfnProvider(extra: Pick<LocalStateProvider, 'resolveDeployedFunctionEnv'> = {}) {
  const resolveAttribute = vi.fn(
    async (_id: string, _type: string, _physical: string, attribute: string): Promise<AttributeReadback> =>
      attribute === 'Arn' ? { value: QUEUE_ARN } : { reason: 'nope' }
  );
  const provider = {
    label: '--from-cfn-stack',
    load: vi.fn(async (_stackName?: string, _region?: string) => ({
      resources: {
        Queue: { physicalId: QUEUE_URL, resourceType: 'AWS::SQS::Queue', properties: {}, attributes: {} },
        Handler: { physicalId: 'fn', resourceType: 'AWS::Lambda::Function', properties: {} },
      },
      outputs: {},
      region: 'us-east-1',
    })),
    buildCrossStackResolver: vi.fn(async () => undefined),
    dispose: vi.fn(),
    resolveAttribute,
    ...extra,
  };
  return provider;
}

function lambda(env: Record<string, unknown>): ResolvedLambda {
  const stack: StackInfo = {
    stackName: 'Stack',
    displayName: 'Stack',
    artifactId: 'Stack',
    template: { Resources: {} },
    dependencyNames: [],
    region: 'us-east-1',
  };
  return {
    kind: 'zip',
    stack,
    logicalId: 'Handler',
    resource: {
      Type: 'AWS::Lambda::Function',
      Properties: { Environment: { Variables: env } },
      Metadata: { 'aws:cdk:path': 'Stack/Handler/Resource' },
    },
    memoryMb: 256,
    timeoutSec: 7,
    layers: [],
    runtime: 'nodejs20.x',
    handler: 'index.handler',
    codePath: '/tmp/code',
  } as unknown as ResolvedLambda;
}

function ecsStack(): StackInfo {
  return {
    stackName: 'Stack',
    region: 'us-east-1',
    template: {
      Resources: {
        Queue: { Type: 'AWS::SQS::Queue' },
        TaskDef: {
          Type: 'AWS::ECS::TaskDefinition',
          Properties: {
            ContainerDefinitions: [
              {
                Name: 'app',
                Image: 'public.ecr.aws/docker/library/busybox:latest',
                Environment: [{ Name: 'QUEUE_ARN', Value: { 'Fn::GetAtt': ['Queue', 'Arn'] } }],
              },
            ],
          },
        },
      },
    },
  } as unknown as StackInfo;
}

describe('Lambda env (cdkl invoke and every resolveLambdaContainerEnv consumer)', () => {
  it('reads the GetAtt back before the deployed-env fallback, which then is not needed', async () => {
    const provider = cfnProvider({
      resolveDeployedFunctionEnv: vi.fn(async () => ({ QUEUE_ARN: 'stale-deployed-value' })),
    });
    const result = await resolveLambdaContainerEnv(
      lambda({ QUEUE_ARN: { 'Fn::GetAtt': ['Queue', 'Arn'] } }),
      { fromTest: true },
      undefined,
      { fromTest: (() => provider) as never }
    );
    expect(result.env['QUEUE_ARN']).toBe(QUEUE_ARN);
    expect(provider.resolveAttribute).toHaveBeenCalledExactlyOnceWith(
      'Queue',
      'AWS::SQS::Queue',
      QUEUE_URL,
      'Arn'
    );
    expect(provider.resolveDeployedFunctionEnv).not.toHaveBeenCalled();
    expect(result.sensitiveEnvKeys).not.toContain('QUEUE_ARN');
  });

  it('falls back to the deployed function env when the read-back fails', async () => {
    const provider = cfnProvider({
      resolveDeployedFunctionEnv: vi.fn(async () => ({ QUEUE_URL_ATTR: 'from-deployed' })),
    });
    const result = await resolveLambdaContainerEnv(
      lambda({ QUEUE_URL_ATTR: { 'Fn::GetAtt': ['Queue', 'QueueUrl'] } }),
      { fromTest: true },
      undefined,
      { fromTest: (() => provider) as never }
    );
    expect(result.env['QUEUE_URL_ATTR']).toBe('from-deployed');
    expect(provider.resolveDeployedFunctionEnv).toHaveBeenCalledWith('fn');
  });

  it('a dynamic reference built from a nested output is filled from the deployed env, never served as its token', async () => {
    const provider = cfnProvider({
      resolveDeployedFunctionEnv: vi.fn(async () => ({ PASSWORD: 'deployed-plain' })),
    });
    provider.load.mockResolvedValue({
      resources: {
        Inner: {
          physicalId: 'arn:aws:cloudformation:us-east-1:123456789012:stack/I/x',
          resourceType: 'AWS::CloudFormation::Stack',
          properties: {},
          attributes: {},
        },
        Handler: { physicalId: 'fn', resourceType: 'AWS::Lambda::Function', properties: {} },
      },
      outputs: {},
      region: 'us-east-1',
    } as never);
    provider.resolveAttribute.mockResolvedValue({
      value: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:db-AbCdEf',
    });
    const result = await resolveLambdaContainerEnv(
      lambda({
        PASSWORD: {
          'Fn::Join': [
            '',
            ['{{resolve:secretsmanager:', { 'Fn::GetAtt': ['Inner', 'Outputs.SecretArn'] }, ':SecretString:password}}'],
          ],
        },
      }),
      { fromTest: true },
      undefined,
      { fromTest: (() => provider) as never }
    );
    expect(result.env['PASSWORD']).toBe('deployed-plain');
    expect(result.sensitiveEnvKeys).toContain('PASSWORD');
  });

  it('makes no read-back call for an env with no GetAtt', async () => {
    const provider = cfnProvider();
    await resolveLambdaContainerEnv(
      lambda({ Q: { Ref: 'Queue' }, L: 'x' }),
      { fromTest: true },
      undefined,
      { fromTest: (() => provider) as never }
    );
    expect(provider.resolveAttribute).not.toHaveBeenCalled();
  });
});

describe('ECS context builders (run-task, start-service / start-alb)', () => {
  it('run-task: the context carries the read-back attribute', async () => {
    const provider = cfnProvider();
    const ctx = await runTask.buildEcsImageResolutionContext(ecsStack(), provider, {} as never);
    expect(ctx?.stateResources?.['Queue']?.attributes).toEqual({ Arn: QUEUE_ARN });
  });

  it('start-service: the context carries the read-back attribute', async () => {
    const provider = cfnProvider();
    const ctx = await service.buildEcsImageResolutionContext(
      'Stack:TaskDef',
      [ecsStack()],
      {} as never,
      provider
    );
    expect(ctx?.stateResources?.['Queue']?.attributes).toEqual({ Arn: QUEUE_ARN });
  });

  it('mixed mode: a per-container provider reads back before it is disposed', async () => {
    const { setAwsEmulatorServiceRouting } = await import('../../../src/utils/aws-proxy.js');
    setAwsEmulatorServiceRouting({
      realServices: [],
      override: { endpoint: 'https://127.0.0.1:9397', credentials: { accessKeyId: 'E', secretAccessKey: 'e' } },
      envOverrides: { app: { AWS_ENDPOINT_URL_SQS: 'real-aws' } },
    });
    try {
      const provider = cfnProvider();
      const ctx: { containerStates?: Record<string, { stateResources?: Record<string, { attributes?: unknown }> }> } = {};
      await service.loadMixedModeContainerStates(ctx as never, ecsStack(), () => provider);
      expect(ctx.containerStates?.['app']?.stateResources?.['Queue']?.attributes).toEqual({
        Arn: QUEUE_ARN,
      });
      expect(provider.resolveAttribute.mock.invocationCallOrder[0]).toBeLessThan(
        provider.dispose.mock.invocationCallOrder[0]!
      );
    } finally {
      setAwsEmulatorServiceRouting(undefined);
    }
  });
});

describe('AgentCore runtime env (invoke-agentcore / start-agentcore)', () => {
  it('reads an uncaptured GetAtt of the runtime env back', async () => {
    const provider = cfnProvider();
    const loaded = await provider.load('Stack', 'us-east-1');
    const { env } = await agentcore.buildContainerEnv(
      {
        stack: { stackName: 'Stack', region: 'us-east-1' },
        logicalId: 'Agent',
        resource: { Type: 'AWS::BedrockAgentCore::Runtime', Properties: {} },
        containerUri: 'repo:tag',
        environmentVariables: { QUEUE_ARN: { 'Fn::GetAtt': ['Queue', 'Arn'] } },
        protocol: 'HTTP',
      } as never,
      { fromCfnStack: true, platform: 'linux/arm64', pull: true, build: true } as never,
      undefined,
      undefined,
      provider,
      loaded as never,
      undefined
    );
    expect(env['QUEUE_ARN']).toBe(QUEUE_ARN);
    expect(provider.resolveAttribute).toHaveBeenCalledTimes(1);
  });
});

describe('nested stack parameters', () => {
  it("resolves a parent Fn::GetAtt handed to the child from the parent's read-back", async () => {
    const provider = cfnProvider();
    const parent = {
      stackName: 'Parent',
      region: 'us-east-1',
      template: { Resources: { Queue: { Type: 'AWS::SQS::Queue' } } },
    } as unknown as StackInfo;
    const child = {
      stackName: 'ParentChild',
      region: 'us-east-1',
      template: { Resources: {} },
      nestedStack: {
        logicalId: 'Child',
        parentStackName: 'Parent',
        parameters: { referencetoQueueArn: { 'Fn::GetAtt': ['Queue', 'Arn'] } },
      },
    } as unknown as StackInfo;
    const out = await resolveNestedStackParameters(child, parent, provider);
    expect(out.values).toEqual({ referencetoQueueArn: QUEUE_ARN });
    expect(out.secureStringLogicalIds).toEqual([]);
  });

  it("names the parent's read-back failure in the nested-parameter warning", async () => {
    const { getLogger } = await import('../../../src/utils/logger.js');
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
    try {
      const provider = cfnProvider();
      provider.resolveAttribute.mockResolvedValue({
        reason: 'Cloud Control GetResource failed: AccessDeniedException (HTTP 403)',
      });
      const parent = {
        stackName: 'Parent',
        region: 'us-east-1',
        template: { Resources: { Queue: { Type: 'AWS::SQS::Queue' } } },
      } as unknown as StackInfo;
      const child = {
        stackName: 'ParentChild',
        region: 'us-east-1',
        template: { Resources: {} },
        nestedStack: {
          logicalId: 'Child',
          parentStackName: 'Parent',
          parameters: { referencetoQueueArn: { 'Fn::GetAtt': ['Queue', 'Arn'] } },
        },
      } as unknown as StackInfo;
      const out = await resolveNestedStackParameters(child, parent, provider);
      expect(out.values).toEqual({});
      expect(String(warn.mock.calls[0]?.[0])).toMatch(
        /Reading the parent's attributes failed \(referencetoQueueArn: Cloud Control GetResource failed: AccessDeniedException/
      );
    } finally {
      warn.mockRestore();
    }
  });
});

describe('mixed mode: the shared ECS state skips containers routed apart (#1063)', () => {
  it('reads nothing on the shared side for a container its own group reads', async () => {
    const { setAwsEmulatorServiceRouting } = await import('../../../src/utils/aws-proxy.js');
    setAwsEmulatorServiceRouting({
      realServices: ['SQS'],
      override: { endpoint: 'https://127.0.0.1:9397', credentials: { accessKeyId: 'E', secretAccessKey: 'e' } },
      envOverrides: {
        Parameters: { AWS_ENDPOINT_URL_SQS: 'real-aws' },
        app: { AWS_ENDPOINT_URL_SQS: null },
      },
    });
    try {
      const scope = service.sharedEcsPrefetchScope(ecsStack(), 'Stack:TaskDef');
      expect(scope.taskDefinitions).toEqual(new Set(['TaskDef']));
      expect(scope.container?.('app')).toBe(false);
      const shared = cfnProvider();
      await runTask.buildEcsImageResolutionContext(
        ecsStack(),
        shared,
        {} as never,
        () => cfnProvider(),
        'Stack:TaskDef'
      );
      expect(shared.resolveAttribute).not.toHaveBeenCalled();
    } finally {
      setAwsEmulatorServiceRouting(undefined);
    }
  });
});

describe('start-api buildContainerSpec (#1063)', () => {
  it('substitutes the env from envResources, the read-back copy, not state.resources', async () => {
    const { rmSync } = await import('node:fs');
    const inlineTmpDirs = new Set<string>();
    const stack = {
      stackName: 'S',
      displayName: 'S',
      artifactId: 'S',
      dependencyNames: [],
      region: 'us-east-1',
      template: {
        Resources: {
          Queue: { Type: 'AWS::SQS::Queue' },
          Fn: {
            Type: 'AWS::Lambda::Function',
            Properties: {
              Runtime: 'nodejs20.x',
              Handler: 'index.handler',
              Code: { ZipFile: 'exports.handler = () => {};' },
              Environment: { Variables: { QUEUE_ARN: { 'Fn::GetAtt': ['Queue', 'Arn'] } } },
            },
          },
        },
      },
    } as unknown as StackInfo;
    const loaded = {
      Queue: { physicalId: QUEUE_URL, resourceType: 'AWS::SQS::Queue', properties: {}, attributes: {} },
    };
    const stateByStack = new Map([
      [
        'S',
        {
          region: 'us-east-1',
          state: { version: 1, stackName: 'S', resources: loaded, outputs: {}, lastModified: 0 },
          envResources: { Queue: { ...loaded.Queue, attributes: { Arn: QUEUE_ARN } } },
        },
      ],
    ]);
    try {
      const spec = await buildContainerSpec({
        logicalId: 'Fn',
        stacks: [stack],
        overrides: undefined,
        assumeRole: undefined,
        containerHost: '127.0.0.1',
        stsRegion: 'us-east-1',
        inlineTmpDirs,
        layerTmpDirs: new Set(),
        stateByStack,
        skipPull: true,
      } as never);
      expect(spec.env['QUEUE_ARN']).toBe(QUEUE_ARN);
    } finally {
      for (const d of inlineTmpDirs) rmSync(d, { recursive: true, force: true });
    }
  });
});

describe('start-service builder: the shared read-back is scoped to the target (#1063)', () => {
  it('reads only the target service task definition', async () => {
    const provider = cfnProvider();
    const s = ecsStack();
    s.template.Resources!['Other'] = {
      Type: 'AWS::ECS::TaskDefinition',
      Properties: {
        ContainerDefinitions: [
          { Name: 'o', Image: 'x', Environment: [{ Name: 'N', Value: { 'Fn::GetAtt': ['Queue', 'QueueName'] } }] },
        ],
      },
    };
    s.template.Resources!['Svc'] = {
      Type: 'AWS::ECS::Service',
      Properties: { TaskDefinition: { Ref: 'TaskDef' } },
    };
    await service.buildEcsImageResolutionContext('Stack:Svc', [s], {} as never, provider);
    expect(provider.resolveAttribute.mock.calls.map((c) => `${c[0]}.${c[3]}`)).toEqual(['Queue.Arn']);
  });
});

describe('nested stack parameters: a {{resolve:}} built from a sensitive parent value', () => {
  it('is dropped, not handed to the child as its token', async () => {
    const { getLogger } = await import('../../../src/utils/logger.js');
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
    try {
      const provider = {
        ...cfnProvider(),
        resolveTemplateSsmParameters: vi.fn(async () => ({
          values: { PwArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:db-AbCdEf' },
          secureStringLogicalIds: ['PwArn'],
        })),
      };
      const parent = {
        stackName: 'Parent',
        region: 'us-east-1',
        template: { Parameters: { PwArn: { Type: 'String' } }, Resources: {} },
      } as unknown as StackInfo;
      const child = {
        stackName: 'ParentChild',
        region: 'us-east-1',
        template: { Resources: {} },
        nestedStack: {
          logicalId: 'Child',
          parentStackName: 'Parent',
          parameters: {
            Pw: { 'Fn::Sub': '{{resolve:secretsmanager:${PwArn}:SecretString:password}}' },
            Arn: { Ref: 'PwArn' },
          },
        },
      } as unknown as StackInfo;
      const out = await resolveNestedStackParameters(child, parent, provider);
      expect(out.values).toEqual({
        Arn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:db-AbCdEf',
      });
      expect(out.secureStringLogicalIds).toEqual(['Arn']);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('nested stack parameters: an unselected Fn::Select element does not decide', () => {
  it('keeps the selected sensitive value when another element spells a reference', async () => {
    const ARN = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:db-AbCdEf';
    const provider = {
      ...cfnProvider(),
      resolveTemplateSsmParameters: vi.fn(async () => ({
        values: { PwArn: ARN },
        secureStringLogicalIds: ['PwArn'],
      })),
    };
    const parent = {
      stackName: 'Parent',
      region: 'us-east-1',
      template: { Parameters: { PwArn: { Type: 'String' } }, Resources: {} },
    } as unknown as StackInfo;
    const child = {
      stackName: 'ParentChild',
      region: 'us-east-1',
      template: { Resources: {} },
      nestedStack: {
        logicalId: 'Child',
        parentStackName: 'Parent',
        parameters: {
          Picked: {
            'Fn::Select': [
              0,
              [{ Ref: 'PwArn' }, { 'Fn::Sub': '{{resolve:secretsmanager:${PwArn}:SecretString:pw}}' }],
            ],
          },
        },
      },
    } as unknown as StackInfo;
    const out = await resolveNestedStackParameters(child, parent, provider);
    expect(out.values).toEqual({ Picked: ARN });
    expect(out.secureStringLogicalIds).toEqual(['Picked']);
  });
});


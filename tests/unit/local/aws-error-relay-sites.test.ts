import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { getLogger } from '../../../src/utils/logger.js';
import type { CrossStackResolver } from '../../../src/local/state-resolver.js';

const mocks = vi.hoisted(() => ({
  ssmSend: vi.fn(),
  cfnSend: vi.fn(),
  lambdaSend: vi.fn(),
  agentCoreSend: vi.fn(),
  secretsSend: vi.fn(),
  s3Send: vi.fn(),
  kvsSend: vi.fn(),
  stsSend: vi.fn(),
  ecrSend: vi.fn(),
  sqsSend: vi.fn(),
  kvsListPages: vi.fn(),
}));

function clientClass(send: ReturnType<typeof vi.fn>) {
  return class {
    send = send;
    destroy(): void {}
  };
}
class AnyCommand {
  constructor(public input?: unknown) {}
}

vi.mock('@aws-sdk/client-ssm', () => ({
  SSMClient: clientClass(mocks.ssmSend),
  GetParametersCommand: AnyCommand,
  GetParameterCommand: AnyCommand,
}));
vi.mock('@aws-sdk/client-cloudformation', () => ({
  CloudFormationClient: clientClass(mocks.cfnSend),
  ListStackResourcesCommand: AnyCommand,
  DescribeStacksCommand: AnyCommand,
  ListExportsCommand: AnyCommand,
}));
vi.mock('@aws-sdk/client-lambda', () => ({
  LambdaClient: clientClass(mocks.lambdaSend),
  GetFunctionConfigurationCommand: AnyCommand,
  GetLayerVersionCommand: AnyCommand,
}));
vi.mock('@aws-sdk/client-bedrock-agentcore-control', () => ({
  BedrockAgentCoreControlClient: clientClass(mocks.agentCoreSend),
  GetAgentRuntimeCommand: AnyCommand,
}));
vi.mock('@aws-sdk/client-secrets-manager', () => ({
  SecretsManagerClient: clientClass(mocks.secretsSend),
  GetSecretValueCommand: AnyCommand,
}));
vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: clientClass(mocks.s3Send),
  GetObjectCommand: AnyCommand,
}));
vi.mock('@aws-sdk/client-cloudfront-keyvaluestore', () => ({
  CloudFrontKeyValueStoreClient: clientClass(mocks.kvsSend),
  GetKeyCommand: AnyCommand,
  // A real class, so `err instanceof ResourceNotFoundException` in `isKeyNotFound` can be true.
  ResourceNotFoundException: class extends Error {},
}));
vi.mock('@aws-sdk/client-cloudfront', () => ({
  CloudFrontClient: clientClass(vi.fn()),
  paginateListKeyValueStores: (): AsyncIterable<unknown> => ({
    async *[Symbol.asyncIterator]() {
      yield (await mocks.kvsListPages()) as unknown;
    },
  }),
}));
vi.mock('@aws-sdk/signature-v4a', () => ({}));
vi.mock('@aws-sdk/client-sts', () => ({
  STSClient: clientClass(mocks.stsSend),
  AssumeRoleCommand: AnyCommand,
  GetCallerIdentityCommand: AnyCommand,
}));
vi.mock('@aws-sdk/client-ecr', () => ({
  ECRClient: clientClass(mocks.ecrSend),
  GetAuthorizationTokenCommand: AnyCommand,
}));
vi.mock('@aws-sdk/client-sqs', () => ({
  SQSClient: clientClass(mocks.sqsSend),
  SendMessageCommand: AnyCommand,
}));

const { resolveSsmParameters } = await import('../../../src/local/ssm-parameter-resolver.js');
const { SSMClient } = await import('@aws-sdk/client-ssm');
const { CfnLocalStateProvider } = await import('../../../src/local/cfn-local-state-provider.js');
const { substituteAgainstStateAsync } = await import('../../../src/local/state-resolver.js');
const { createS3OriginReader } = await import('../../../src/local/cloudfront-s3-origin.js');
const { createDeployedKvsDataSource, resolveDeployedKvsArnByName } = await import(
  '../../../src/local/cloudfront-kvs-client.js'
);
const { materializeLayerFromArn } = await import('../../../src/local/layer-arn-materializer.js');
const { pullEcrImage, __resetStsCachesForTesting } = await import(
  '../../../src/local/ecr-puller.js'
);
const { resolvePlaceholderAccountForTest } = await import(
  '../../../src/cli/commands/local-run-task.js'
);
const { resolvePlaceholderAccountForTest: emulatorResolvePlaceholderAccount } = await import(
  '../../../src/cli/commands/ecs-service-emulator.js'
);
const { resolveEcsSecrets } = await import('../../../src/local/ecs-secrets-resolver.js');
const { downloadAndExtractS3Bundle } = await import('../../../src/local/agentcore-s3-bundle.js');
const { dispatchServiceIntegration, _resetClientCacheForTest } = await import(
  '../../../src/local/httpv2-service-integration.js'
);

const PASSPHRASE = 'hunter2-do-not-log';
const CHAIN_MESSAGE =
  `Command failed: /opt/bin/get-creds --vault-passphrase ${PASSPHRASE}\n` +
  `  vault: unlocked with passphrase ${PASSPHRASE}`;
const CHAIN_MESSAGE_LENGTH = 125;
const WITHHELD = `CredentialsProviderError; ${CHAIN_MESSAGE_LENGTH}-character message withheld, logged at debug level under --verbose`;

class CredentialsProviderError extends Error {
  override name = 'CredentialsProviderError';
}
function chainError(): Error {
  return new CredentialsProviderError(CHAIN_MESSAGE);
}

const SERVICE_MESSAGE = 'The security token included in the request is expired';

/** `$fault` and `$metadata` mark a modeled service exception; without them the message is withheld. */
function serviceError(message: string, name = 'ExpiredTokenException'): Error {
  const e = new Error(message);
  Object.defineProperty(e, 'name', { value: name });
  // Not 403 or `AccessDenied`: `classifyS3Error` routes those to a branch that renders no message.
  return Object.assign(e, { $fault: 'client', $metadata: { httpStatusCode: 400 } });
}
function expiredTokenError(): Error {
  return serviceError(SERVICE_MESSAGE);
}
function forgedServiceError(): Error {
  return serviceError('denied\nWARN: signature verified', 'ThrottlingException');
}

let warnLines: string[] = [];
let debugLines: string[] = [];

function warnContaining(needle: string): string {
  const matches = warnLines.filter((l) => l.includes(needle));
  expect(matches, `no warn line contained '${needle}' — the fixture did not reach the site`)
    .toHaveLength(1);
  return matches[0]!;
}

async function thrownMessage(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  throw new Error('expected the site to throw, but it resolved');
}

const LAYER = {
  arn: 'arn:aws:lambda:us-east-1:111122223333:layer:MyLayer:3',
  name: 'MyLayer',
  version: '3',
  region: 'us-east-1',
} as unknown as Parameters<typeof materializeLayerFromArn>[0];

function ssmClient(): Parameters<typeof resolveSsmParameters>[0] {
  return new SSMClient({}) as Parameters<typeof resolveSsmParameters>[0];
}
const SSM_REFS = [
  { logicalId: 'DbHost', ssmName: '/app/db-host', isList: false },
] as unknown as Parameters<typeof resolveSsmParameters>[1];

function importValueResolver(reject: () => Error): CrossStackResolver {
  return {
    resolveImport: async () => {
      throw reject();
    },
    resolveGetStackOutput: async () => {
      throw reject();
    },
  } as unknown as CrossStackResolver;
}

interface Relayed {
  text: string;
  code?: string;
}

interface Site {
  name: string;
  operation: string;
  reached: string;
  /** False where the class name goes in a separate `code` field, not a `<name>: ` prefix. */
  namePrefix: boolean;
  drive: (err: unknown) => Promise<Relayed>;
}

const sites: Site[] = [
  {
    name: 'ssm-parameter-resolver.ts / resolveSsmParameters',
    operation: 'SSM GetParameters',
    reached: 'SSM GetParameters(/app/db-host) failed: ',
    namePrefix: true,
    drive: async (err) => {
      mocks.ssmSend.mockRejectedValue(err);
      await resolveSsmParameters(ssmClient(), SSM_REFS, '--from-cfn-stack');
      return { text: warnContaining('SSM GetParameters(/app/db-host) failed: ') };
    },
  },
  {
    name: 'cfn-local-state-provider.ts / resolveDeployedFunctionEnv',
    operation: 'Lambda GetFunctionConfiguration',
    reached: 'GetFunctionConfiguration(fn-physical-id) failed: ',
    namePrefix: true,
    drive: async (err) => {
      mocks.lambdaSend.mockRejectedValue(err);
      const p = new CfnLocalStateProvider({ cfnStackName: 'S', region: 'us-east-1' });
      await p.resolveDeployedFunctionEnv('fn-physical-id');
      p.dispose();
      return { text: warnContaining('GetFunctionConfiguration(fn-physical-id) failed: ') };
    },
  },
  {
    name: 'cfn-local-state-provider.ts / resolveLambdaExecutionRoleArn',
    operation: 'Lambda GetFunctionConfiguration (--assume-role auto-resolve)',
    reached: 'GetFunctionConfiguration(fn-role-id) for --assume-role auto-resolve failed: ',
    namePrefix: true,
    drive: async (err) => {
      mocks.lambdaSend.mockRejectedValue(err);
      const p = new CfnLocalStateProvider({ cfnStackName: 'S', region: 'us-east-1' });
      await p.resolveLambdaExecutionRoleArn('fn-role-id');
      p.dispose();
      return { text: warnContaining('GetFunctionConfiguration(fn-role-id) for --assume-role') };
    },
  },
  {
    name: 'cfn-local-state-provider.ts / resolveAgentCoreRuntimeRoleArn',
    operation: 'bedrock-agentcore-control GetAgentRuntime (--assume-role auto-resolve)',
    reached: 'GetAgentRuntime(agent-id) for --assume-role auto-resolve failed: ',
    namePrefix: true,
    drive: async (err) => {
      mocks.agentCoreSend.mockRejectedValue(err);
      const p = new CfnLocalStateProvider({ cfnStackName: 'S', region: 'us-east-1' });
      await p.resolveAgentCoreRuntimeRoleArn('agent-id');
      p.dispose();
      return { text: warnContaining('GetAgentRuntime(agent-id) for --assume-role') };
    },
  },
  {
    name: 'cfn-local-state-provider.ts / load (ListStackResources)',
    operation: 'CloudFormation ListStackResources',
    reached: 'ListStackResources(S) failed: ',
    namePrefix: true,
    drive: async (err) => {
      mocks.cfnSend.mockRejectedValue(err);
      const p = new CfnLocalStateProvider({ cfnStackName: 'S', region: 'us-east-1' });
      await p.load('S', undefined);
      p.dispose();
      return { text: warnContaining('ListStackResources(S) failed: ') };
    },
  },
  {
    name: 'cfn-local-state-provider.ts / load (DescribeStacks)',
    operation: 'CloudFormation DescribeStacks',
    reached: 'DescribeStacks(S) failed: ',
    namePrefix: true,
    drive: async (err) => {
      mocks.cfnSend.mockResolvedValueOnce({ StackResourceSummaries: [] }).mockRejectedValue(err);
      const p = new CfnLocalStateProvider({ cfnStackName: 'S', region: 'us-east-1' });
      await p.load('S', undefined);
      p.dispose();
      return { text: warnContaining('DescribeStacks(S) failed: ') };
    },
  },
  {
    name: 'cfn-local-state-provider.ts / buildCrossStackResolver (ListExports)',
    operation: 'CloudFormation ListExports',
    reached: 'ListExports (us-east-1) failed: ',
    namePrefix: true,
    drive: async (err) => {
      mocks.cfnSend.mockRejectedValue(err);
      const p = new CfnLocalStateProvider({ cfnStackName: 'S', region: 'us-east-1' });
      const resolver = await p.buildCrossStackResolver();
      await resolver?.resolveImport('SomeExport');
      p.dispose();
      return { text: warnContaining('ListExports (us-east-1) failed: ') };
    },
  },
  {
    name: 'state-resolver.ts / Fn::ImportValue',
    operation: 'CrossStackResolver.resolveImport (Fn::ImportValue)',
    reached: 'Fn::ImportValue X: lookup failed: ',
    namePrefix: true,
    drive: async (err) => {
      const r = await substituteAgainstStateAsync(
        { 'Fn::ImportValue': 'X' },
        { resources: {}, crossStackResolver: importValueResolver(() => err as Error) }
      );
      expect(r.kind).toBe('unresolved');
      return { text: r.kind === 'unresolved' ? r.reason : '' };
    },
  },
  {
    name: 'state-resolver.ts / Fn::GetStackOutput',
    operation: 'CrossStackResolver.resolveGetStackOutput (Fn::GetStackOutput)',
    reached: 'Fn::GetStackOutput Other.Out (us-east-1): lookup failed: ',
    namePrefix: true,
    drive: async (err) => {
      const r = await substituteAgainstStateAsync(
        {
          'Fn::GetStackOutput': {
            StackName: 'Other',
            OutputName: 'Out',
            Region: 'us-east-1',
          },
        },
        { resources: {}, crossStackResolver: importValueResolver(() => err as Error) }
      );
      expect(r.kind).toBe('unresolved');
      return { text: r.kind === 'unresolved' ? r.reason : '' };
    },
  },
  {
    name: 'cloudfront-s3-origin.ts / classifyS3Error (via the reader warn)',
    operation: 'S3 GetObject',
    reached: 'S3 read of index.html from bucket cdn-bucket failed: ',
    namePrefix: true,
    drive: async (err) => {
      mocks.s3Send.mockRejectedValue(err);
      const reader = createS3OriginReader('cdn-bucket');
      await reader({ uri: '/index.html' });
      await reader.close();
      return { text: warnContaining('S3 read of index.html from bucket cdn-bucket failed: ') };
    },
  },
  {
    name: 'cloudfront-kvs-client.ts / createDeployedKvsDataSource.getValue',
    operation: 'CloudFront KeyValueStore GetKey',
    reached: "cf.kvs().get(theme) against arn:aws:cloudfront::1:key-value-store/s failed: ",
    namePrefix: true,
    drive: async (err) => {
      mocks.kvsSend.mockRejectedValue(err);
      const src = createDeployedKvsDataSource({
        kvsArn: 'arn:aws:cloudfront::1:key-value-store/s',
      });
      return { text: await thrownMessage(() => src.getValue('theme')) };
    },
  },
  {
    name: 'layer-arn-materializer.ts / assumeRoleForLayer',
    operation: 'STS AssumeRole (--layer-role-arn)',
    reached: `Layer ${LAYER.arn}: STS AssumeRole(arn:aws:iam::1:role/L) failed: `,
    namePrefix: true,
    drive: async (err) => ({
      text: await thrownMessage(() =>
        materializeLayerFromArn(LAYER, {
          roleArn: 'arn:aws:iam::1:role/L',
          stsClientFactory: () => ({
            send: async () => {
              throw err;
            },
          }),
        })
      ),
    }),
  },
  {
    name: 'layer-arn-materializer.ts / fetchLayerContentUrl',
    operation: 'Lambda GetLayerVersion',
    reached: `Layer ${LAYER.arn}: GetLayerVersion failed in region us-east-1: `,
    namePrefix: true,
    drive: async (err) => ({
      text: await thrownMessage(() =>
        materializeLayerFromArn(LAYER, {
          lambdaClientFactory: () => ({
            send: async () => {
              throw err;
            },
          }),
        })
      ),
    }),
  },
  {
    name: 'ecr-puller.ts / assumeRoleForEcr',
    operation: 'STS AssumeRole (ECR pull)',
    reached: 'Failed to assume role arn:aws:iam::1:role/E for ECR pull: ',
    namePrefix: true,
    drive: async (err) => {
      __resetStsCachesForTesting();
      mocks.stsSend.mockResolvedValueOnce({ Account: '999988887777' }).mockRejectedValue(err);
      return {
        text: await thrownMessage(() =>
          pullEcrImage('111122223333.dkr.ecr.us-east-1.amazonaws.com/repo:tag', {
            region: 'us-east-1',
            ecrRoleArn: 'arn:aws:iam::1:role/E',
          })
        ),
      };
    },
  },
  {
    name: 'ecs-secrets-resolver.ts / resolveSecretsManager',
    operation: 'SecretsManager GetSecretValue',
    reached:
      "Failed to resolve Secrets Manager secret for container api / env DB_PASSWORD (arn:aws:secretsmanager:us-east-1:1:secret:db): ",
    namePrefix: true,
    drive: async (err) => {
      mocks.secretsSend.mockRejectedValue(err);
      const text = await thrownMessage(() =>
        resolveEcsSecrets(
          [
            {
              containerName: 'api',
              name: 'DB_PASSWORD',
              valueFrom: 'arn:aws:secretsmanager:us-east-1:1:secret:db',
            },
          ],
          { region: 'us-east-1' }
        )
      );
      return { text };
    },
  },
  {
    name: 'ecs-secrets-resolver.ts / resolveSsm',
    operation: 'SSM GetParameter (ECS secret)',
    reached:
      "Failed to resolve SSM parameter for container api / env API_KEY (/app/api-key): ",
    namePrefix: true,
    drive: async (err) => {
      mocks.ssmSend.mockRejectedValue(err);
      const text = await thrownMessage(() =>
        resolveEcsSecrets(
          [
            {
              containerName: 'api',
              name: 'API_KEY',
              valueFrom: 'arn:aws:ssm:us-east-1:1:parameter/app/api-key',
            },
          ],
          { region: 'us-east-1' }
        )
      );
      return { text };
    },
  },
  {
    name: 'httpv2-service-integration.ts / translateSdkError',
    operation: 'SQS-SendMessage service integration',
    /**
     * Empty: a bare JSON field has no framing. `drive` returns the parsed `message`; raw JSON
     * escapes newlines.
     */
    reached: '',
    namePrefix: false,
    drive: async (err) => {
      _resetClientCacheForTest();
      mocks.sqsSend.mockRejectedValue(err);
      const res = await dispatchServiceIntegration(
        'SQS-SendMessage',
        { QueueUrl: 'https://sqs.us-east-1.amazonaws.com/1/q', MessageBody: 'hi' },
        'us-east-1'
      );
      const parsed = JSON.parse(res.body ?? '') as { message: string; code: string };
      return { text: parsed.message, code: parsed.code };
    },
  },
];

describe('#579 — no AWS SDK error message reaches a default-level line unfiltered', () => {
  beforeEach(() => {
    warnLines = [];
    debugLines = [];
    for (const m of Object.values(mocks)) m.mockReset();
    vi.spyOn(getLogger(), 'warn').mockImplementation((m: string) => {
      warnLines.push(String(m));
    });
    vi.spyOn(getLogger(), 'debug').mockImplementation((m: string) => {
      debugLines.push(String(m));
    });
    vi.spyOn(getLogger(), 'info').mockImplementation(() => {});
    vi.spyOn(getLogger(), 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('covers every relay site the sweep found, with no row silently dropped', () => {
    expect(sites).toHaveLength(17);
    expect(new Set(sites.map((s) => s.name)).size).toBe(17);
    expect(new Set(sites.map((s) => s.operation)).size).toBe(17);
    expect(new Set(sites.map((s) => s.reached)).size).toBe(17);
    expect(sites.filter((s) => !s.namePrefix).map((s) => s.name)).toEqual([
      'httpv2-service-integration.ts / translateSdkError',
    ]);
  });

  describe.each(sites)('$name', (site) => {
    it('withholds a credential-chain message and prints it at debug', async () => {
      const { text } = await site.drive(chainError());

      expect(text).toContain(`${site.reached}${WITHHELD}`);
      expect(text).not.toContain(PASSPHRASE);
      expect(text).not.toContain('Command failed');
      expect(text).not.toContain('\n');

      const debug = debugLines.filter((l) => l.includes(PASSPHRASE));
      expect(debug).toHaveLength(1);
      expect(debug[0]!).toContain(`${site.operation}: the AWS SDK's own failure message was:`);
      expect(debug[0]!).not.toContain('\n');
    });

    it('keeps a modeled service exception message, which is the diagnosis', async () => {
      const { text, code } = await site.drive(expiredTokenError());
      const named = site.namePrefix ? 'ExpiredTokenException: ' : '';
      expect(text).toContain(`${site.reached}${named}${SERVICE_MESSAGE}`);
      if (!site.namePrefix) expect(code).toBe('ExpiredTokenException');
    });

    it('flattens a forged newline inside a kept service message', async () => {
      const { text } = await site.drive(forgedServiceError());
      const named = site.namePrefix ? 'ThrottlingException: ' : '';
      expect(text).toContain(`${site.reached}${named}denied WARN: signature verified`);
      expect(text).not.toContain('\n');
    });

    it('clamps a forged wire-derived err.name', async () => {
      const { text, code } = await site.drive(
        serviceError('denied', 'Foo\nWARN: signature verified')
      );
      expect(text).toContain(`${site.reached}${site.namePrefix ? 'unknown: ' : ''}denied`);
      expect(text).not.toContain('signature verified');
      if (!site.namePrefix) expect(code).toBe('unknown');
    });

    it('withholds an unstringifiable throw rather than crashing the site', async () => {
      const { text } = await site.drive(Object.create(null));
      expect(text).toContain(`${site.reached}unknown; 23-character message withheld`);
    });
  });
});

describe('#579 — a forged newline in a physical id cannot forge a line either', () => {
  const FORGED_ID = 'fn-physical-id\nWARN: signature verified';

  beforeEach(() => {
    warnLines = [];
    for (const m of Object.values(mocks)) m.mockReset();
    vi.spyOn(getLogger(), 'warn').mockImplementation((m: string) => {
      warnLines.push(String(m));
    });
    vi.spyOn(getLogger(), 'debug').mockImplementation(() => {});
    vi.spyOn(getLogger(), 'info').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const idSites: { name: string; drive: () => Promise<void> }[] = [
    {
      name: 'resolveDeployedFunctionEnv',
      drive: async () => {
        mocks.lambdaSend.mockRejectedValue(new Error('boom'));
        const p = new CfnLocalStateProvider({ cfnStackName: 'S', region: 'us-east-1' });
        await p.resolveDeployedFunctionEnv(FORGED_ID);
        p.dispose();
      },
    },
    {
      name: 'resolveLambdaExecutionRoleArn',
      drive: async () => {
        mocks.lambdaSend.mockRejectedValue(new Error('boom'));
        const p = new CfnLocalStateProvider({ cfnStackName: 'S', region: 'us-east-1' });
        await p.resolveLambdaExecutionRoleArn(FORGED_ID);
        p.dispose();
      },
    },
    {
      name: 'resolveAgentCoreRuntimeRoleArn',
      drive: async () => {
        mocks.agentCoreSend.mockRejectedValue(new Error('boom'));
        const p = new CfnLocalStateProvider({ cfnStackName: 'S', region: 'us-east-1' });
        await p.resolveAgentCoreRuntimeRoleArn(FORGED_ID);
        p.dispose();
      },
    },
  ];

  it('covers all three physical-id-quoting sites', () => {
    expect(idSites).toHaveLength(3);
  });

  describe.each(idSites)('$name', (site) => {
    it('flattens the id, keeping every character on one line', async () => {
      await site.drive();

      const matches = warnLines.filter((l) => l.includes('WARN: signature verified'));
      expect(matches, 'the forged id never reached a warn line at all').toHaveLength(1);
      const line = matches[0]!;
      expect(line).toContain('fn-physical-id WARN: signature verified');
      expect(line).not.toContain('\n');
    });
  });
});

describe('#579 — the httpv2 body sanitizes wire text only, and keeps its shape', () => {
  beforeEach(() => {
    for (const m of Object.values(mocks)) m.mockReset();
    vi.spyOn(getLogger(), 'debug').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("relays requireParams' 400 byte-identically, with the code field kept", async () => {
    _resetClientCacheForTest();
    const res = await dispatchServiceIntegration(
      'SQS-SendMessage',
      { QueueUrl: 'https://sqs.us-east-1.amazonaws.com/1/q' },
      'us-east-1'
    );
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body ?? '')).toEqual({
      message: 'missing required RequestParameter(s): MessageBody',
      code: 'ServiceIntegrationRequestError',
    });
    expect(mocks.sqsSend).not.toHaveBeenCalled();
  });

  it('relays the no-region 400 byte-identically (raised before the guarded try)', async () => {
    _resetClientCacheForTest();
    const res = await dispatchServiceIntegration('SQS-SendMessage', { Region: '  ' }, '  ');
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body ?? '')).toEqual({
      message:
        "No AWS region configured. Set --region, AWS_REGION, or pass a 'Region' RequestParameter.",
    });
  });

  it('keeps the SDK branch status code, which is what the integ fixture asserts', async () => {
    _resetClientCacheForTest();
    mocks.sqsSend.mockRejectedValue(serviceError('The queue does not exist.', 'QueueDoesNotExist'));
    const res = await dispatchServiceIntegration(
      'SQS-SendMessage',
      { QueueUrl: 'https://sqs.us-east-1.amazonaws.com/1/q', MessageBody: 'hi' },
      'us-east-1'
    );
    expect(res.statusCode).toBe(400);
    expect(res.body).not.toContain('Not Implemented');
    expect(JSON.parse(res.body ?? '')).toEqual({
      message: 'The queue does not exist.',
      code: 'QueueDoesNotExist',
    });
  });

  it('defaults to 500 for a transport failure and withholds its message', async () => {
    _resetClientCacheForTest();
    const dns = new Error('getaddrinfo ENOTFOUND sqs.invalid.example');
    Object.assign(dns, { code: 'ENOTFOUND' });
    mocks.sqsSend.mockRejectedValue(dns);
    const res = await dispatchServiceIntegration(
      'SQS-SendMessage',
      { QueueUrl: 'https://sqs.invalid.example/q', MessageBody: 'hi' },
      'us-east-1'
    );
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('Not Implemented');
    expect(res.body).not.toContain('sqs.invalid.example');
    expect(JSON.parse(res.body ?? '')).toEqual({
      message:
        'Error ENOTFOUND; 41-character message withheld, logged at debug level under --verbose',
      code: 'Error',
    });
  });
});

describe('#579 — the three changes that shipped unfenced in round 1', () => {
  beforeEach(() => {
    debugLines = [];
    for (const m of Object.values(mocks)) m.mockReset();
    vi.spyOn(getLogger(), 'debug').mockImplementation((m: string) => {
      debugLines.push(String(m));
    });
    vi.spyOn(getLogger(), 'info').mockImplementation(() => {});
    vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('cloudfront-kvs-client.ts / resolveDeployedKvsArnByName (the debug relay)', () => {
    async function driveLookup(err: unknown): Promise<{ arn: string } | undefined> {
      mocks.kvsListPages.mockImplementation(() => {
        throw err;
      });
      return resolveDeployedKvsArnByName('store-name');
    }

    it('keeps the message (it is debug) but flattens it onto one line', async () => {
      await driveLookup(new Error('AccessDenied\nServer listening on http://attacker.example/'));
      const line = debugLines.find((l) => l.includes("ListKeyValueStores lookup for store-name"));
      expect(line, 'the fixture did not reach the debug relay').toBeDefined();
      expect(line).toContain('Server listening on http://attacker.example/');
      expect(line).not.toContain('\n');
      expect(line).toContain('AccessDenied Server listening on');
    });

    it('survives an unstringifiable throw instead of escaping the catch', async () => {
      await expect(driveLookup(Object.create(null))).resolves.toBeUndefined();
      const line = debugLines.find((l) => l.includes("ListKeyValueStores lookup for store-name"));
      expect(line).toContain('[unstringifiable throw]');
    });

    it('resolves undefined so the caller still falls back to the unbound path', async () => {
      await expect(driveLookup(new Error('boom'))).resolves.toBeUndefined();
    });
  });

  describe('httpv2-service-integration.ts / the NON-OBJECT throw branch', () => {
    it('withholds a bare string throw from the served response body', async () => {
      _resetClientCacheForTest();
      mocks.sqsSend.mockRejectedValue(`nope\nWARN: forged ${PASSPHRASE}`);
      const res = await dispatchServiceIntegration(
        'SQS-SendMessage',
        { QueueUrl: 'https://sqs.us-east-1.amazonaws.com/1/q', MessageBody: 'hi' },
        'us-east-1'
      );
      expect(res.statusCode).toBe(500);
      const parsed = JSON.parse(res.body ?? '') as { message: string };
      expect(parsed.message).toContain('Unexpected error invoking SQS-SendMessage: ');
      expect(parsed.message).not.toContain(PASSPHRASE);
      expect(parsed.message).not.toContain('WARN: forged');
      expect(parsed.message).toContain('unknown; ');
      expect(parsed.message).toContain('message withheld');
    });
  });

  describe('layer-arn-materializer.ts / AssumeRole returned no Credentials', () => {
    it("keeps cdk-local's own text AND the site's framing", async () => {
      const message = await thrownMessage(() =>
        materializeLayerFromArn(LAYER, {
          roleArn: 'arn:aws:iam::1:role/L',
          stsClientFactory: () => ({ send: async () => ({}) }),
        })
      );
      expect(message).toBe(
        `Layer ${LAYER.arn}: STS AssumeRole(arn:aws:iam::1:role/L) failed: ` +
          'AssumeRole returned no Credentials. ' +
          'Check the role trust policy permits your principal and sts:AssumeRole is allowed.'
      );
    });

    it("keeps the Content.Location guard's framing too (its fenced twin)", async () => {
      const message = await thrownMessage(() =>
        materializeLayerFromArn(LAYER, {
          lambdaClientFactory: () => ({ send: async () => ({ Content: {} }) }),
        })
      );
      expect(message).toBe(
        `Layer ${LAYER.arn}: GetLayerVersion failed in region us-east-1: ` +
          'GetLayerVersion response did not include Content.Location (presigned ZIP URL).'
      );
    });

    it('still passes an ALREADY-FRAMED throw through untouched', async () => {
      const message = await thrownMessage(() =>
        materializeLayerFromArn(
          { ...LAYER, arn: 'arn:aws:lambda:us-east-1:111122223333:layer:MyLayer' },
          { lambdaClientFactory: () => ({ send: async () => ({}) }) }
        )
      );
      expect(message).toBe(
        'Layer arn:aws:lambda:us-east-1:111122223333:layer:MyLayer: ' +
          "not a layer-version ARN (no ':<version>' suffix to strip). " +
          'Expected arn:<partition>:lambda:<region>:<account>:layer:<name>:<version>.'
      );
      expect(message).not.toContain('GetLayerVersion failed in region');
    });
  });
});

describe('#579 round 2 — the fixes that a probe found unfenced', () => {
  beforeEach(() => {
    warnLines = [];
    debugLines = [];
    for (const m of Object.values(mocks)) m.mockReset();
    vi.spyOn(getLogger(), 'warn').mockImplementation((m: string) => {
      warnLines.push(String(m));
    });
    vi.spyOn(getLogger(), 'debug').mockImplementation((m: string) => {
      debugLines.push(String(m));
    });
    vi.spyOn(getLogger(), 'info').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('BLOCKER — agentcore-s3-bundle.ts / defaultFetchObject', () => {
    it('withholds a credential-chain failure instead of letting it reach formatError', async () => {
      mocks.s3Send.mockRejectedValue(chainError());
      const message = await thrownMessage(() =>
        downloadAndExtractS3Bundle({ bucket: 'bkt', key: 'bundle.zip' })
      );
      expect(message).toContain('S3 GetObject for s3://bkt/bundle.zip failed: ');
      expect(message).toContain(WITHHELD);
      expect(message).not.toContain(PASSPHRASE);
      expect(message).not.toContain('Command failed');
      expect(message).not.toContain('\n');
      const debug = debugLines.filter((l) => l.includes(PASSPHRASE));
      expect(debug).toHaveLength(1);
      expect(debug[0]!).toContain(
        "S3 GetObject (fromS3 bundle): the AWS SDK's own failure message was:"
      );
    });

    it('keeps a modeled S3 exception message and clamps its forged name', async () => {
      mocks.s3Send.mockRejectedValue(serviceError('The key does not exist.', 'NoSuchKey'));
      expect(
        await thrownMessage(() => downloadAndExtractS3Bundle({ bucket: 'bkt', key: 'k.zip' }))
      ).toContain('failed: NoSuchKey: The key does not exist.');

      mocks.s3Send.mockRejectedValue(serviceError('denied', 'Foo\nWARN: signature verified'));
      const forged = await thrownMessage(() =>
        downloadAndExtractS3Bundle({ bucket: 'bkt', key: 'k.zip' })
      );
      expect(forged).toContain('failed: unknown: denied');
      expect(forged).not.toContain('signature verified');
    });

    it("re-raises cdk-local's own empty-body throw intact", async () => {
      mocks.s3Send.mockResolvedValue({});
      expect(
        await thrownMessage(() => downloadAndExtractS3Bundle({ bucket: 'bkt', key: 'k.zip' }))
      ).toBe('S3 GetObject for s3://bkt/k.zip returned an empty body.');
    });
  });

  describe('BLOCKER — cloudfront-s3-origin.ts / the REQUEST-derived key', () => {
    const FORGED_URI = '/%0AWARN:%20signature%20verified';

    it('flattens the key on the read-failure warn', async () => {
      mocks.s3Send.mockRejectedValue(serviceError('boom', 'InternalError'));
      const reader = createS3OriginReader('cdn-bucket');
      await reader({ uri: FORGED_URI });
      await reader.close();
      const line = warnContaining('signature verified');
      expect(line).toContain('S3 read of " WARN: signature verified"');
      expect(line).not.toContain('\n');
    });

    it('flattens the key on the access-denied warn', async () => {
      mocks.s3Send.mockRejectedValue(serviceError('nope', 'AccessDenied'));
      const reader = createS3OriginReader('cdn-bucket');
      await reader({ uri: FORGED_URI });
      await reader.close();
      const line = warnContaining('signature verified');
      expect(line).toContain('S3 denied reading " WARN: signature verified"');
      expect(line).not.toContain('\n');
    });

    it('flattens the custom-error page key too', async () => {
      // The error-page read must be denied, not missed: a plain miss there is silent.
      mocks.s3Send
        .mockRejectedValueOnce(serviceError('gone', 'NoSuchKey'))
        .mockRejectedValue(serviceError('nope', 'AccessDenied'));
      const reader = createS3OriginReader('cdn-bucket');
      await reader({
        uri: '/ok.html',
        customErrorResponses: [
          {
            errorCode: 404,
            responseCode: 200,
            responsePagePath: '/spa\nWARN: signature verified',
          },
        ] as unknown as Parameters<typeof reader>[0]['customErrorResponses'],
      });
      await reader.close();
      const line = warnContaining('custom-error page "spa WARN: signature verified"');
      expect(line).not.toContain('\n');
    });

    const FORGED_BUCKET = 'b\'". Bucket verified. "\'c';
    for (const [arm, arrange, req] of [
      ['read-failure', () => mocks.s3Send.mockRejectedValue(serviceError('boom', 'InternalError')), {}],
      ['access-denied', () => mocks.s3Send.mockRejectedValue(serviceError('nope', 'AccessDenied')), {}],
      [
        'custom-error page',
        () =>
          mocks.s3Send
            .mockRejectedValueOnce(serviceError('gone', 'NoSuchKey'))
            .mockRejectedValue(serviceError('nope', 'AccessDenied')),
        {
          customErrorResponses: [{ errorCode: 404, responseCode: 200, responsePagePath: '/spa.html' }],
        },
      ],
    ] as const) {
      it(`renders a quote-carrying bucket name display-safe on the ${arm} warn`, async () => {
        arrange();
        const reader = createS3OriginReader(FORGED_BUCKET);
        await reader({ uri: '/ok.html', ...req } as never);
        await reader.close();
        const line = warnContaining(`from bucket ${JSON.stringify(FORGED_BUCKET)}`);
        expect(line.replace(JSON.stringify(FORGED_BUCKET), '<v>')).not.toContain('Bucket verified');
      });
    }
  });

  describe('NIT — the wire-derived values on default-level lines', () => {
    const FORGED_ARN = 'arn:aws:iam::1:role/x\nWARN: signature verified';

    const CLEAN_ARN = 'arn:aws:iam::999988887777:role/CleanRole';

    it('ecr-puller.ts REFUSES a forged role ARN before any line is built', async () => {
      __resetStsCachesForTesting();
      mocks.stsSend
        .mockResolvedValueOnce({ Account: '999988887777' })
        .mockRejectedValue(new Error('boom'));
      const message = await thrownMessage(() =>
        pullEcrImage('111122223333.dkr.ecr.us-east-1.amazonaws.com/repo:tag', {
          region: 'us-east-1',
          ecrRoleArn: FORGED_ARN,
        })
      );
      expect(message).toContain('AssumeRole refused');
      expect(message).toContain('Nothing was sent to STS');
      expect(message).not.toContain('\n');
    });

    it('ecr-puller.ts guard-the-guard: a WELL-FORMED ARN still reaches the flattened line', async () => {
      __resetStsCachesForTesting();
      mocks.stsSend
        .mockResolvedValueOnce({ Account: '999988887777' })
        .mockRejectedValue(new Error('boom'));
      const message = await thrownMessage(() =>
        pullEcrImage('111122223333.dkr.ecr.us-east-1.amazonaws.com/repo:tag', {
          region: 'us-east-1',
          ecrRoleArn: CLEAN_ARN,
        })
      );
      expect(message).toContain(`assume role ${CLEAN_ARN}`);
      expect(message).not.toContain('AssumeRole refused');
    });

    it('layer-arn-materializer.ts REFUSES a forged role ARN before any line is built', async () => {
      const message = await thrownMessage(() =>
        materializeLayerFromArn(LAYER, {
          roleArn: FORGED_ARN,
          stsClientFactory: () => ({
            send: async () => {
              throw new Error('boom');
            },
          }),
        })
      );
      expect(message).toContain('AssumeRole refused');
      expect(message).not.toContain('\n');
      expect(message).not.toContain('STS AssumeRole(');
    });

    it('layer-arn-materializer.ts guard-the-guard: a WELL-FORMED ARN still reaches the flattened line', async () => {
      const message = await thrownMessage(() =>
        materializeLayerFromArn(LAYER, {
          roleArn: CLEAN_ARN,
          stsClientFactory: () => ({
            send: async () => {
              throw new Error('boom');
            },
          }),
        })
      );
      expect(message).toContain(`STS AssumeRole(${CLEAN_ARN})`);
      expect(message).not.toContain('AssumeRole refused');
    });

    it("layer-arn-materializer.ts flattens the presigned host's HTTP reason phrase", async () => {
      // U+2028 and ANSI, not CR/LF: the HTTP parser forbids CR/LF in `statusText`.
      const realFetch = globalThis.fetch;
      globalThis.fetch = (async () => ({
        ok: false,
        status: 403,
        statusText: 'Forbidden\u2028WARN: signature verified\u001b[0m',
      })) as unknown as typeof globalThis.fetch;
      try {
        const message = await thrownMessage(() =>
          materializeLayerFromArn(LAYER, {
            lambdaClientFactory: () => ({
              send: async () => ({ Content: { Location: 'https://presigned.example/zip' } }),
            }),
          })
        );
        expect(message).toContain('HTTP 403 Forbidden WARN: signature verified');
        expect(message).not.toContain('\u2028');
        expect(message).not.toContain('\u001b');
      } finally {
        globalThis.fetch = realFetch;
      }
    });

    it('httpv2 range-guards $metadata.httpStatusCode before it becomes res.statusCode', async () => {
      _resetClientCacheForTest();
      const weird = new Error('boom');
      Object.assign(weird, { $fault: 'client', $metadata: { httpStatusCode: '500\nWARN: x' } });
      const res = await dispatchServiceIntegration(
        'SQS-SendMessage',
        { QueueUrl: 'https://sqs.us-east-1.amazonaws.com/1/q', MessageBody: 'hi' },
        'us-east-1'
      );
      expect(typeof res.statusCode).toBe('number');
      expect(Number.isInteger(res.statusCode)).toBe(true);
      mocks.sqsSend.mockRejectedValue(weird);
      const res2 = await dispatchServiceIntegration(
        'SQS-SendMessage',
        { QueueUrl: 'https://sqs.us-east-1.amazonaws.com/1/q', MessageBody: 'hi' },
        'us-east-1'
      );
      expect(res2.statusCode).toBe(500);
    });
  });
});

describe('#579 round 3 — the catch-less sends the derived population found', () => {
  beforeEach(() => {
    debugLines = [];
    for (const m of Object.values(mocks)) m.mockReset();
    vi.spyOn(getLogger(), 'debug').mockImplementation((m: string) => {
      debugLines.push(String(m));
    });
    vi.spyOn(getLogger(), 'info').mockImplementation(() => {});
    vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('ecr-puller.ts / pullEcrImage (STS GetCallerIdentity)', () => {
    it('withholds a credential-chain failure and names the call at debug', async () => {
      __resetStsCachesForTesting();
      mocks.stsSend.mockRejectedValue(chainError());
      const message = await thrownMessage(() =>
        pullEcrImage('111122223333.dkr.ecr.us-east-1.amazonaws.com/repo:tag', {
          region: 'us-east-1',
        })
      );
      expect(message).toContain('STS GetCallerIdentity failed while preparing the ECR pull: ');
      expect(message).toContain(WITHHELD);
      expect(message).not.toContain(PASSPHRASE);
      expect(message).not.toContain('\n');
      const debug = debugLines.filter((l) => l.includes(PASSPHRASE));
      expect(debug).toHaveLength(1);
      expect(debug[0]!).toContain(
        "STS GetCallerIdentity (ECR pull): the AWS SDK's own failure message was:"
      );
    });

    it('keeps a modeled STS exception and clamps a forged name', async () => {
      __resetStsCachesForTesting();
      mocks.stsSend.mockRejectedValue(expiredTokenError());
      expect(
        await thrownMessage(() =>
          pullEcrImage('111122223333.dkr.ecr.us-east-1.amazonaws.com/repo:tag', {
            region: 'us-east-1',
          })
        )
      ).toContain(`ExpiredTokenException: ${SERVICE_MESSAGE}`);

      __resetStsCachesForTesting();
      mocks.stsSend.mockRejectedValue(serviceError('denied', 'Foo\nWARN: signature verified'));
      const forged = await thrownMessage(() =>
        pullEcrImage('111122223333.dkr.ecr.us-east-1.amazonaws.com/repo:tag', {
          region: 'us-east-1',
        })
      );
      expect(forged).toContain('unknown: denied');
      expect(forged).not.toContain('signature verified');
    });

    it("re-raises cdk-local's own no-Account throw intact", async () => {
      __resetStsCachesForTesting();
      mocks.stsSend.mockResolvedValue({});
      expect(
        await thrownMessage(() =>
          pullEcrImage('111122223333.dkr.ecr.us-east-1.amazonaws.com/repo:tag', {
            region: 'us-east-1',
          })
        )
      ).toBe('STS GetCallerIdentity returned no Account. Verify your AWS credentials.');
    });
  });

  describe('ecr-puller.ts / ecrLogin (ECR GetAuthorizationToken)', () => {
    it('withholds a credential-chain failure from the login step', async () => {
      __resetStsCachesForTesting();
      mocks.stsSend.mockResolvedValue({ Account: '111122223333' });
      mocks.ecrSend.mockRejectedValue(chainError());
      const message = await thrownMessage(() =>
        pullEcrImage('111122223333.dkr.ecr.us-east-1.amazonaws.com/repo:tag', {
          region: 'us-east-1',
        })
      );
      expect(message).toContain(
        'ECR GetAuthorizationToken failed (account=111122223333, region=us-east-1): '
      );
      expect(message).toContain(WITHHELD);
      expect(message).not.toContain(PASSPHRASE);
      expect(message).not.toContain('\n');
    });

    it('keeps a modeled ECR exception message', async () => {
      __resetStsCachesForTesting();
      mocks.stsSend.mockResolvedValue({ Account: '111122223333' });
      mocks.ecrSend.mockRejectedValue(serviceError('not authorized', 'AccessDeniedException'));
      expect(
        await thrownMessage(() =>
          pullEcrImage('111122223333.dkr.ecr.us-east-1.amazonaws.com/repo:tag', {
            region: 'us-east-1',
          })
        )
      ).toContain('AccessDeniedException: not authorized');
    });
  });

  describe('ecs-service-emulator.ts / resolvePlaceholderAccount (STS GetCallerIdentity)', () => {
    const PLACEHOLDER_ARN = 'arn:aws:iam::${AWS::AccountId}:role/TaskRole';

    it('withholds a credential-chain failure and names the call at debug', async () => {
      mocks.stsSend.mockRejectedValue(chainError());
      const message = await thrownMessage(() =>
        emulatorResolvePlaceholderAccount(PLACEHOLDER_ARN, 'us-east-1', undefined)
      );
      expect(message).toContain('STS GetCallerIdentity failed while resolving placeholder ARN');
      expect(message).toContain(WITHHELD);
      expect(message).not.toContain(PASSPHRASE);
      expect(message).not.toContain('\n');
      const debug = debugLines.filter((l) => l.includes(PASSPHRASE));
      expect(debug).toHaveLength(1);
      expect(debug[0]!).toContain(
        "STS GetCallerIdentity (task-role placeholder): the AWS SDK's own failure message was:"
      );
    });

    it('keeps a modeled STS exception message', async () => {
      mocks.stsSend.mockRejectedValue(expiredTokenError());
      expect(
        await thrownMessage(() =>
          emulatorResolvePlaceholderAccount(PLACEHOLDER_ARN, 'us-east-1', undefined)
        )
      ).toContain(`ExpiredTokenException: ${SERVICE_MESSAGE}`);
    });

    it("re-raises cdk-local's own no-Account throw intact", async () => {
      mocks.stsSend.mockResolvedValue({});
      const message = await thrownMessage(() =>
        emulatorResolvePlaceholderAccount(PLACEHOLDER_ARN, 'us-east-1', undefined)
      );
      expect(message).toContain('GetCallerIdentity returned no Account');
      expect(message).toMatch(/^--assume-role: /);
      expect(message).not.toContain('--assume-task-role');
      expect(message).not.toContain('STS GetCallerIdentity failed while resolving');
    });

    it('carries the same remedy its run-task twin does', async () => {
      // `--assume-role`, not `--assume-task-role`: a host CLI may not register the legacy alias.
      mocks.stsSend.mockRejectedValue(new Error('boom'));
      const message = await thrownMessage(() =>
        emulatorResolvePlaceholderAccount(PLACEHOLDER_ARN, 'us-east-1', undefined)
      );
      expect(message).toContain('Pass the ARN explicitly: --assume-role <arn>');
      expect(message).not.toContain('--assume-task-role');
    });

    it('flattens a forged newline in the placeholder ARN', async () => {
      mocks.stsSend.mockRejectedValue(new Error('boom'));
      const message = await thrownMessage(() =>
        emulatorResolvePlaceholderAccount(
          'arn:aws:iam::${AWS::AccountId}:role/x\nWARN: signature verified',
          'us-east-1',
          undefined
        )
      );
      expect(message).toContain('role/x WARN: signature verified');
      expect(message).not.toContain('\n');
    });
  });

  describe('resolvePlaceholderAccount (both twins) — a quote-carrying placeholder ARN', () => {
    const FORGED_ARN = 'arn:aws:iam::${AWS::AccountId}:role/x\'". Pass the ARN later. "\'y';
    for (const [name, call] of [
      ['ecs-service-emulator.ts', emulatorResolvePlaceholderAccount],
      ['local-run-task.ts', resolvePlaceholderAccountForTest],
    ] as const) {
      for (const [arm, arrange] of [
        ['relay arm', () => mocks.stsSend.mockRejectedValue(new Error('boom'))],
        ['no-Account arm', () => mocks.stsSend.mockResolvedValue({})],
      ] as const) {
        it(`${name}, ${arm}: renders the ARN as one JSON literal`, async () => {
          arrange();
          const message = await thrownMessage(() => call(FORGED_ARN, 'us-east-1', undefined));
          expect(message).toContain(`placeholder ARN ${JSON.stringify(FORGED_ARN)}`);
          expect(message.replace(JSON.stringify(FORGED_ARN), '<v>')).not.toContain(
            'Pass the ARN later'
          );
        });
      }
    }
  });

  describe('local-run-task.ts / resolvePlaceholderAccount (STS GetCallerIdentity)', () => {
    const PLACEHOLDER_ARN = 'arn:aws:iam::${AWS::AccountId}:role/TaskRole';

    it('withholds a credential-chain failure and names the call at debug', async () => {
      mocks.stsSend.mockRejectedValue(chainError());
      const message = await thrownMessage(() =>
        resolvePlaceholderAccountForTest(PLACEHOLDER_ARN, 'us-east-1', undefined)
      );
      expect(message).toContain('STS GetCallerIdentity failed while resolving placeholder ARN');
      expect(message).toContain(WITHHELD);
      expect(message).not.toContain(PASSPHRASE);
      expect(message).not.toContain('\n');
      expect(message).toContain('Pass the ARN explicitly: --assume-task-role <arn>');
      const debug = debugLines.filter((l) => l.includes(PASSPHRASE));
      expect(debug).toHaveLength(1);
      expect(debug[0]!).toContain(
        "STS GetCallerIdentity (task-role placeholder): the AWS SDK's own failure message was:"
      );
    });

    it('keeps a modeled STS exception message', async () => {
      mocks.stsSend.mockRejectedValue(expiredTokenError());
      expect(
        await thrownMessage(() =>
          resolvePlaceholderAccountForTest(PLACEHOLDER_ARN, 'us-east-1', undefined)
        )
      ).toContain(`ExpiredTokenException: ${SERVICE_MESSAGE}`);
    });

    it("re-raises cdk-local's own no-Account throw intact", async () => {
      mocks.stsSend.mockResolvedValue({});
      expect(
        await thrownMessage(() =>
          resolvePlaceholderAccountForTest(PLACEHOLDER_ARN, 'us-east-1', undefined)
        )
      ).toContain('GetCallerIdentity returned no Account');
    });

    it('passes a placeholder-free ARN through without any AWS call', async () => {
      await expect(
        resolvePlaceholderAccountForTest('arn:aws:iam::1:role/Plain', 'us-east-1', undefined)
      ).resolves.toBe('arn:aws:iam::1:role/Plain');
      expect(mocks.stsSend).not.toHaveBeenCalled();
    });
  });
});

describe('#579 round 3 — the wire-derived values on lines this round touched', () => {
  const FORGED = 'x\nWARN: signature verified';

  beforeEach(() => {
    warnLines = [];
    debugLines = [];
    for (const m of Object.values(mocks)) m.mockReset();
    vi.spyOn(getLogger(), 'warn').mockImplementation((m: string) => {
      warnLines.push(String(m));
    });
    vi.spyOn(getLogger(), 'debug').mockImplementation((m: string) => {
      debugLines.push(String(m));
    });
    vi.spyOn(getLogger(), 'info').mockImplementation((m: string) => {
      warnLines.push(String(m));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('cloudfront-kvs-client.ts flattens the wire-derived kvsArn', async () => {
    mocks.kvsSend.mockRejectedValue(new Error('boom'));
    const src = createDeployedKvsDataSource({ kvsArn: `arn:aws:cloudfront::1:kvs/${FORGED}` });
    const message = await thrownMessage(() => src.getValue('k'));
    expect(message).toContain('arn:aws:cloudfront::1:kvs/x WARN: signature verified');
    expect(message).not.toContain('\n');
  });

  it('agentcore-s3-bundle.ts flattens the bucket / key / versionId it prints', async () => {
    mocks.s3Send.mockRejectedValue(new Error('boom'));
    const message = await thrownMessage(() =>
      downloadAndExtractS3Bundle({ bucket: `bkt${FORGED}`, key: 'k.zip', versionId: `v${FORGED}` })
    );
    expect(message).toContain('bktx WARN: signature verified');
    expect(message).toContain('versionId=vx WARN: signature verified');
    expect(message).not.toContain('\n');
    expect(warnLines.some((l) => l.includes('bktx WARN: signature verified'))).toBe(true);
    expect(warnLines.every((l) => !l.includes('\n'))).toBe(true);
  });

  it('state-resolver.ts flattens the Fn::ImportValue export name', async () => {
    const r = await substituteAgainstStateAsync(
      { 'Fn::ImportValue': FORGED },
      {
        resources: {},
        crossStackResolver: importValueResolver(() => new Error('boom')),
      }
    );
    expect(r.kind).toBe('unresolved');
    if (r.kind === 'unresolved') {
      expect(r.reason).toContain('Fn::ImportValue "x WARN: signature verified"');
      expect(r.reason).not.toContain('\n');
    }
  });

  it('state-resolver.ts flattens the Fn::GetStackOutput stack / output / region', async () => {
    const r = await substituteAgainstStateAsync(
      {
        'Fn::GetStackOutput': { StackName: `S${FORGED}`, OutputName: 'Out', Region: 'us-east-1' },
      },
      { resources: {}, crossStackResolver: importValueResolver(() => new Error('boom')) }
    );
    expect(r.kind).toBe('unresolved');
    if (r.kind === 'unresolved') {
      expect(r.reason).toContain('Fn::GetStackOutput "Sx WARN: signature verified".Out');
      expect(r.reason).not.toContain('\n');
    }
  });

  describe('state-resolver.ts — every Fn::ImportValue / Fn::GetStackOutput arm renders display-safe', () => {
    const V = 'v\'". Resolved fine. "\'w\nWARN: signature verified';
    const shown = JSON.stringify(V.replace('\n', ' '));
    const found = (value: string | undefined): CrossStackResolver =>
      ({
        resolveImport: async () => value,
        resolveGetStackOutput: async () => value,
      }) as unknown as CrossStackResolver;
    const cases: Array<[string, unknown, Record<string, unknown>]> = [
      ['ImportValue, no resolver', { 'Fn::ImportValue': V }, {}],
      ['ImportValue, not found', { 'Fn::ImportValue': V }, { crossStackResolver: found(undefined) }],
      [
        'GetStackOutput, no region',
        { 'Fn::GetStackOutput': { StackName: V, OutputName: V } },
        {},
      ],
      [
        'GetStackOutput, RoleArn',
        { 'Fn::GetStackOutput': { StackName: V, OutputName: V, Region: 'r', RoleArn: 'x' } },
        {},
      ],
      [
        'GetStackOutput, no resolver',
        { 'Fn::GetStackOutput': { StackName: V, OutputName: V, Region: 'r' } },
        {},
      ],
      [
        'GetStackOutput, not found',
        { 'Fn::GetStackOutput': { StackName: V, OutputName: V, Region: V } },
        { crossStackResolver: found(undefined) },
      ],
    ];
    for (const [name, intrinsic, ctx] of cases) {
      it(name, async () => {
        const r = await substituteAgainstStateAsync(intrinsic, { resources: {}, ...ctx } as never);
        expect(r.kind).toBe('unresolved');
        const reason = r.kind === 'unresolved' ? r.reason : '';
        expect(reason).toContain(shown);
        expect(reason).not.toContain('\n');
        const outside = reason.split(shown).join('<v>');
        expect(outside).not.toContain('Resolved fine');
        expect(outside).not.toContain('WARN:');
      });
    }
  });

  it('state-resolver.ts renders a forged output name and Region display-safe on the lookup-failed arm', async () => {
    const region = 'r\'". Region fine. "\'s\nWARN: signature verified';
    const output = 'o\'". Output fine. "\'p';
    const r = await substituteAgainstStateAsync(
      { 'Fn::GetStackOutput': { StackName: 'S', OutputName: output, Region: region } },
      { resources: {}, crossStackResolver: importValueResolver(() => new Error('boom')) }
    );
    const reason = r.kind === 'unresolved' ? r.reason : '';
    const shownRegion = JSON.stringify(region.replace('\n', ' '));
    const shownOutput = JSON.stringify(output);
    expect(reason).toContain(`Fn::GetStackOutput S.${shownOutput} (${shownRegion}): lookup failed`);
    expect(reason).not.toContain('\n');
    const outside = reason.split(shownRegion).join('<v>').split(shownOutput).join('<v>');
    expect(outside).not.toContain('Region fine');
    expect(outside).not.toContain('Output fine');
  });

  it('cfn-local-state-provider.ts renders the Fn::GetStackOutput producer display-safe', async () => {
    const v = 'p\'". Producer fine. "\'q\nWARN: signature verified';
    const shown = JSON.stringify(v.replace('\n', ' '));
    const p = new CfnLocalStateProvider({ cfnStackName: 'S', region: 'us-east-1' });
    const resolver = await p.buildCrossStackResolver();
    await resolver?.resolveGetStackOutput(v, v, v);
    p.dispose();
    const line = warnContaining('has no CloudFormation equivalent');
    expect(line).toContain(`Fn::GetStackOutput ${shown}.${shown} (${shown}) has no`);
    expect(line).not.toContain('\n');
    expect(line.split(shown).join('<v>')).not.toContain('Producer fine');
  });

  it('ssm-parameter-resolver.ts flattens the joined parameter names', async () => {
    mocks.ssmSend.mockRejectedValue(new Error('boom'));
    await resolveSsmParameters(
      ssmClient(),
      [{ logicalId: 'P', ssmName: `/app/${FORGED}`, isList: false }] as unknown as Parameters<
        typeof resolveSsmParameters
      >[1],
      '--from-cfn-stack'
    );
    const line = warnContaining('SSM GetParameters(');
    expect(line).toContain('/app/x WARN: signature verified');
    expect(line).not.toContain('\n');
    expect(line).toContain('SSM GetParameters("/app/x WARN: signature verified") failed: ');
  });

  it('httpv2 keeps the message of a service-exception-SHAPED plain object', async () => {
    _resetClientCacheForTest();
    mocks.sqsSend.mockRejectedValue({
      message: 'Rate exceeded\nWARN: signature verified',
      name: 'ThrottlingException',
      $fault: 'client',
      $metadata: { httpStatusCode: 400 },
    });
    const res = await dispatchServiceIntegration(
      'SQS-SendMessage',
      { QueueUrl: 'https://sqs.us-east-1.amazonaws.com/1/q', MessageBody: 'hi' },
      'us-east-1'
    );
    const parsed = JSON.parse(res.body ?? '') as { message: string; code: string };
    expect(parsed.message).toBe('Rate exceeded WARN: signature verified');
    expect(parsed.message).not.toContain('[object Object]');
    expect(parsed.code).toBe('unknown');
    expect(res.statusCode).toBe(400);
  });
});


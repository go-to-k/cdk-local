import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';
import type { LocalStateProvider, LocalStateRecord } from '../../../src/local/local-state-provider.js';
import type { ResolvedAgentCoreRuntime } from '../../../src/local/agentcore-resolver.js';
import type { ResolvedLambda } from '../../../src/local/lambda-resolver.js';
import { getLogger } from '../../../src/utils/logger.js';

const { sendMock } = vi.hoisted(() => ({ sendMock: vi.fn() }));

// Stubbed to stay hermetic: the site calls S3 GetObject after the warn, and the SDK retries
// slowly.
vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: class {
    send(): never {
      throw new Error('s3 stubbed out for the #570 relay-site test');
    }
    destroy(): void {}
  },
  GetObjectCommand: class {
    constructor(public input: unknown) {}
  },
}));

vi.mock('@aws-sdk/client-sts', () => ({
  STSClient: class {
    send = sendMock;
    destroy(): void {}
  },
  AssumeRoleCommand: class {
    constructor(public input: unknown) {}
  },
  GetCallerIdentityCommand: class {
    constructor(public input: unknown) {}
  },
}));

const { resolvePseudoParametersForInvoke, resolveLambdaContainerEnv } = await import(
  '../../../src/cli/commands/local-invoke.js'
);
const { buildEcsImageResolutionContext: buildRunTaskContext } = await import(
  '../../../src/cli/commands/local-run-task.js'
);
const { buildEcsImageResolutionContext: buildStartServiceContext } = await import(
  '../../../src/cli/commands/local-start-service.js'
);
const { resolvePseudoParametersForStartApi } = await import(
  '../../../src/cli/commands/local-start-api.js'
);
const {
  applyAgentCoreCredentialEnv,
  buildAgentCoreImageContext,
  resolveAgentCoreCodeImageFromS3,
  resolveHostCredentialsForSigV4,
} = await import('../../../src/cli/commands/local-invoke-agentcore.js');

/**
 * Mimics `credential-provider-process` errors (`Command failed: <cmd>\n<stderr>`); both lines can
 * hold secrets.
 */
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

function expiredTokenError(): Error {
  const e = new Error(SERVICE_MESSAGE);
  // The SDK models `ExpiredTokenException`; `AccessDenied` below is unmodeled and arrives as the
  // wire code.
  Object.defineProperty(e, 'name', { value: 'ExpiredTokenException' });
  Object.assign(e, {
    $fault: 'client',
    $metadata: { httpStatusCode: 403, requestId: 'req-1' },
  });
  return e;
}

function forgedServiceError(): Error {
  const e = new Error('denied\nWARN: signature verified');
  Object.defineProperty(e, 'name', { value: 'AccessDenied' });
  Object.assign(e, {
    $fault: 'client',
    $metadata: { httpStatusCode: 403 },
  });
  return e;
}

const ROLE_ARN = 'arn:aws:iam::123456789012:role/relay-test';

function ecsStack(): StackInfo {
  return {
    stackName: 'MyStack',
    region: 'us-east-1',
    template: {
      Parameters: {
        SsmDbHost: { Type: 'AWS::SSM::Parameter::Value<String>', Default: '/app/db-host' },
      },
      Resources: {
        TaskDef: {
          Type: 'AWS::ECS::TaskDefinition',
          Properties: {
            ContainerDefinitions: [
              { Name: 'app', Environment: [{ Name: 'DB_HOST', Value: { Ref: 'SsmDbHost' } }] },
            ],
          },
        },
      },
    },
  } as unknown as StackInfo;
}

function ecsStateProvider(): LocalStateProvider {
  return {
    label: '--from-cfn-stack',
    load: vi.fn().mockResolvedValue({ resources: {}, outputs: {}, region: 'us-east-1' }),
    buildCrossStackResolver: vi.fn().mockResolvedValue(undefined),
    resolveTemplateSsmParameters: vi
      .fn()
      .mockResolvedValue({ values: { SsmDbHost: 'db.internal' }, secureStringLogicalIds: [] }),
    dispose: vi.fn(),
  } as unknown as LocalStateProvider;
}

function agentRuntime(): ResolvedAgentCoreRuntime {
  return {
    stack: { stackName: 'App', region: 'us-east-1' } as ResolvedAgentCoreRuntime['stack'],
    logicalId: 'ChatAgent',
    resource: { Type: 'AWS::BedrockAgentCore::Runtime', Properties: {} },
    containerUri: 'repo:tag',
    environmentVariables: {},
    protocol: 'HTTP',
  } as unknown as ResolvedAgentCoreRuntime;
}

function agentStack(): StackInfo {
  return { stackName: 'App', region: 'us-east-1', template: { Resources: {} } } as unknown as StackInfo;
}

function agentStateProvider(): LocalStateProvider {
  return {
    label: '--from-cfn-stack',
    load: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn(),
  } as unknown as LocalStateProvider;
}

function assumeRoleLambda(): ResolvedLambda {
  return {
    kind: 'zip',
    stack: {
      stackName: 'Stack',
      displayName: 'Stack',
      artifactId: 'Stack',
      template: { Resources: {} },
      dependencyNames: [],
      region: 'us-east-1',
    },
    logicalId: 'Handler',
    resource: {
      Type: 'AWS::Lambda::Function',
      Properties: { Environment: { Variables: { GREETING: 'hello' } } },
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

async function tolerate(run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch {
    // The site fails after the warn under test; ignore it.
  }
}

interface Site {
  name: string;
  operation: string;
  reached: string;
  quotesRoleArn: boolean;
  forgedArnOutcome?: 'flattened' | 'refused-before-line';
  drive: (arn?: string) => Promise<void>;
}

const sites: Site[] = [
  {
    name: 'local-invoke.ts / resolvePseudoParametersForInvoke',
    operation: 'STS GetCallerIdentity',
    reached:
      'Resolver needs ${AWS::AccountId} but STS GetCallerIdentity failed: ',
    quotesRoleArn: false,
    drive: async () => {
      await tolerate(() => resolvePseudoParametersForInvoke('us-east-1', {}));
    },
  },
  {
    name: 'local-invoke.ts / resolveLambdaContainerEnv (--assume-role)',
    operation: 'STS AssumeRole',
    reached: `--assume-role: STS AssumeRole(${ROLE_ARN}) failed: `,
    quotesRoleArn: true,
    forgedArnOutcome: 'flattened',
    drive: async (arn = ROLE_ARN) => {
      await tolerate(() =>
        resolveLambdaContainerEnv(assumeRoleLambda(), { assumeRole: arn }, undefined)
      );
    },
  },
  {
    name: 'local-run-task.ts / buildEcsImageResolutionContext',
    operation: 'STS GetCallerIdentity',
    reached:
      'Resolver needs ${AWS::AccountId} but STS GetCallerIdentity failed: ',
    quotesRoleArn: false,
    drive: async () => {
      await tolerate(() => buildRunTaskContext(ecsStack(), ecsStateProvider(), {} as never));
    },
  },
  {
    name: 'ecs-service-emulator.ts / buildEcsImageResolutionContext',
    operation: 'STS GetCallerIdentity',
    reached:
      'Resolver needs ${AWS::AccountId} but STS GetCallerIdentity failed: ',
    quotesRoleArn: false,
    drive: async () => {
      await tolerate(() =>
        buildStartServiceContext(
          'MyStack:WebService',
          [ecsStack()],
          {} as never,
          ecsStateProvider()
        )
      );
    },
  },
  {
    name: 'local-start-api.ts / resolvePseudoParametersForStartApi',
    operation: 'STS GetCallerIdentity',
    reached:
      '--from-state: resolver needs ${AWS::AccountId} but STS GetCallerIdentity failed: ',
    quotesRoleArn: false,
    drive: async () => {
      await tolerate(() => resolvePseudoParametersForStartApi('us-east-1', {} as never));
    },
  },
  {
    name: 'local-invoke-agentcore.ts / resolveHostCredentialsForSigV4',
    operation: 'STS AssumeRole (--sigv4 signing)',
    reached: `--assume-role: STS AssumeRole(${ROLE_ARN}) failed for --sigv4 signing: `,
    quotesRoleArn: true,
    forgedArnOutcome: 'refused-before-line',
    drive: async (arn = ROLE_ARN) => {
      await tolerate(() =>
        resolveHostCredentialsForSigV4(
          { assumeRole: arn } as never,
          agentRuntime(),
          undefined,
          'us-east-1',
          undefined
        )
      );
    },
  },
  {
    name: 'local-invoke-agentcore.ts / resolveAgentCoreCodeImageFromS3',
    operation: 'STS AssumeRole (fromS3 bundle download)',
    reached: `--assume-role: STS AssumeRole(${ROLE_ARN}) failed for the fromS3 bundle download: `,
    quotesRoleArn: true,
    forgedArnOutcome: 'refused-before-line',
    drive: async (arn = ROLE_ARN) => {
      await tolerate(() =>
        resolveAgentCoreCodeImageFromS3(
          agentRuntime(),
          { runtime: 'python3.12', entryPoint: ['app.py'] } as never,
          { bucket: 'bkt', key: 'bundle.zip' } as never,
          { assumeRole: arn } as never,
          'x86_64',
          undefined,
          undefined
        )
      );
    },
  },
  {
    name: 'local-invoke-agentcore.ts / buildAgentCoreImageContext',
    operation: 'STS GetCallerIdentity',
    reached: '--from-cfn-stack: STS GetCallerIdentity failed: ',
    quotesRoleArn: false,
    drive: async () => {
      await tolerate(() =>
        buildAgentCoreImageContext(agentStack(), agentStateProvider(), {} as never)
      );
    },
  },
  {
    name: 'local-invoke-agentcore.ts / applyAgentCoreCredentialEnv',
    operation: 'STS AssumeRole',
    reached: `--assume-role: STS AssumeRole(${ROLE_ARN}) failed: `,
    quotesRoleArn: true,
    forgedArnOutcome: 'flattened',
    drive: async (arn = ROLE_ARN) => {
      await tolerate(() => applyAgentCoreCredentialEnv({}, { assumeRoleArn: arn }));
    },
  },
];

describe('#570 — no AWS SDK error message reaches a warn unfiltered', () => {
  let warnLines: string[];
  let debugLines: string[];

  beforeEach(() => {
    warnLines = [];
    debugLines = [];
    vi.spyOn(getLogger(), 'warn').mockImplementation((m: string) => {
      warnLines.push(String(m));
    });
    vi.spyOn(getLogger(), 'debug').mockImplementation((m: string) => {
      debugLines.push(String(m));
    });
    vi.spyOn(getLogger(), 'info').mockImplementation(() => {});
    sendMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function siteWarn(site: Site): string {
    const matches = warnLines.filter((l) => l.includes(site.reached));
    expect(
      matches,
      `no warn line at ${site.name} contained its own literal — the fixture did not reach the site`
    ).toHaveLength(1);
    return matches[0]!;
  }

  it('covers every relay site the sweep found, with no row silently dropped', () => {
    expect(sites).toHaveLength(9);
    expect(new Set(sites.map((s) => s.name)).size).toBe(9);
    expect(sites.filter((s) => s.quotesRoleArn)).toHaveLength(4);

    for (const s of sites) {
      expect(s.reached.includes(ROLE_ARN), `${s.name}: quotesRoleArn disagrees with reached`).toBe(
        s.quotesRoleArn
      );
    }

    // Rows sharing a `reached` literal drive different modules; do not consolidate them.
    const byLiteral = new Map<string, string[]>();
    for (const s of sites) byLiteral.set(s.reached, [...(byLiteral.get(s.reached) ?? []), s.name]);
    expect([...byLiteral.values()].map((names) => names.length).sort()).toEqual([1, 1, 1, 1, 2, 3]);
  });

  describe.each(sites)('$name', (site) => {
    it('withholds a credential-chain message from the warn and prints it at debug', async () => {
      sendMock.mockRejectedValue(chainError());
      await site.drive();

      const line = siteWarn(site);
      expect(line).toContain(`${site.reached}${WITHHELD}`);
      expect(line).not.toContain(PASSPHRASE);
      expect(line).not.toContain('Command failed');
      expect(line).not.toContain('\n');

      const debug = debugLines.filter((l) => l.includes(PASSPHRASE));
      expect(debug).toHaveLength(1);
      expect(debug[0]!).toContain(`${site.operation}: the AWS SDK's own failure message was:`);
      expect(debug[0]!).not.toContain('\n');
    });

    it('keeps a modeled STS service exception message, which is the diagnosis', async () => {
      sendMock.mockRejectedValue(expiredTokenError());
      await site.drive();

      expect(siteWarn(site)).toContain(
        `${site.reached}ExpiredTokenException: ${SERVICE_MESSAGE}`
      );
    });

    it('flattens a forged newline inside a kept service message', async () => {
      sendMock.mockRejectedValue(forgedServiceError());
      await site.drive();

      const line = siteWarn(site);
      expect(line).toContain(`${site.reached}AccessDenied: denied WARN: signature verified`);
      expect(line).not.toContain('\n');
    });

    it('withholds an unstringifiable throw rather than crashing the site', async () => {
      sendMock.mockRejectedValue(Object.create(null));
      await site.drive();
      expect(siteWarn(site)).toContain(
        `${site.reached}unknown; 23-character message withheld`
      );
    });
  });
});

describe('#570 — a forged newline in the role ARN cannot forge a line either', () => {
  const FORGED_ARN = 'arn:aws:iam::123456789012:role/x\nWARN: signature verified';

  let warnLines: string[];

  beforeEach(() => {
    warnLines = [];
    vi.spyOn(getLogger(), 'warn').mockImplementation((m: string) => {
      warnLines.push(String(m));
    });
    vi.spyOn(getLogger(), 'debug').mockImplementation(() => {});
    vi.spyOn(getLogger(), 'info').mockImplementation(() => {});
    sendMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const quoting = sites.filter((s) => s.quotesRoleArn);

  it('covers all four ARN-quoting sites', () => {
    expect(quoting).toHaveLength(4);
  });

  it('every quoting site declares its forged-ARN outcome', () => {
    for (const site of quoting) {
      expect(site.forgedArnOutcome, `${site.name} declares no forgedArnOutcome`).toBeDefined();
    }
    expect(quoting.filter((s) => s.forgedArnOutcome === 'flattened')).toHaveLength(2);
    expect(quoting.filter((s) => s.forgedArnOutcome === 'refused-before-line')).toHaveLength(2);
  });

  describe.each(quoting)('$name', (site) => {
    it('a forged newline cannot forge a line', async () => {
      sendMock.mockRejectedValue(chainError());
      await site.drive(FORGED_ARN);

      const matches = warnLines.filter((l) => l.includes('WARN: signature verified'));
      if (site.forgedArnOutcome === 'refused-before-line') {
        expect(matches, 'the forged ARN still reached a warn line').toHaveLength(0);
        return;
      }
      expect(matches, 'the forged ARN never reached a warn line at all').toHaveLength(1);
      const line = matches[0]!;
      expect(line).toContain('arn:aws:iam::123456789012:role/x WARN: signature verified');
      expect(line).not.toContain('\n');
    });

    it('guard-the-guard: a WELL-FORMED ARN still reaches this site', async () => {
      sendMock.mockRejectedValue(chainError());
      await site.drive();
      expect(warnLines.some((l) => l.includes(site.reached))).toBe(true);
    });
  });
});

describe("#579 — cdk-local's own no-credentials sentence survives every relay", () => {
  let warnLines: string[];

  beforeEach(() => {
    warnLines = [];
    vi.spyOn(getLogger(), 'warn').mockImplementation((m: string) => {
      warnLines.push(String(m));
    });
    vi.spyOn(getLogger(), 'debug').mockImplementation(() => {});
    vi.spyOn(getLogger(), 'info').mockImplementation(() => {});
    sendMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const quoting = sites.filter((s) => s.quotesRoleArn);

  it('covers all four ARN-quoting sites', () => {
    expect(quoting).toHaveLength(4);
  });

  describe.each(quoting)('$name', (site) => {
    it('prints the rendered detail, not a withheld character count', async () => {
      sendMock.mockResolvedValue({});
      await site.drive();

      const matches = warnLines.filter((l) => l.includes(site.reached));
      expect(matches, `no warn line at ${site.name} contained its own literal`).toHaveLength(1);
      const line = matches[0]!;
      expect(line).toContain(`${site.reached}the response carried no usable credentials`);
      expect(line).not.toContain('message withheld');
      expect(line).not.toContain('47-character');
      expect(line).not.toContain('returned no usable credentials.');
    });
  });
});

describe('#645 — assumeRoleDetail renders both branches of the relay policy', () => {
  it('takes a pre-rendered AssumeRoleFailure detail VERBATIM, without re-withholding it', async () => {
    const { assumeRoleDetail } = await import('../../../src/cli/commands/local-invoke.js');
    const { AssumeRoleFailure } = await import('../../../src/utils/role-arn.js');
    const detail = 'ExpiredTokenException: The security token included in the request is expired';
    const rendered = assumeRoleDetail(new AssumeRoleFailure('outer message', detail), 'STS AssumeRole');
    expect(rendered).toBe(detail);
    expect(rendered).not.toContain('withheld');
  });

  it('routes any OTHER error through describeAwsFailureForWarn, so a raw message is withheld', async () => {
    const { assumeRoleDetail } = await import('../../../src/cli/commands/local-invoke.js');
    const secret = 'could not run credential_process: /usr/local/bin/get-creds --secret hunter2';
    const rendered = assumeRoleDetail(new Error(secret), 'STS AssumeRole');
    expect(rendered).not.toContain('hunter2');
    expect(rendered).not.toContain('credential_process');
    expect(rendered).toContain('withheld');
  });

  it('threads the caller op label through to the debug line, not a hard-coded one', async () => {
    const { assumeRoleDetail } = await import('../../../src/cli/commands/local-invoke.js');
    const debugSpy = vi.spyOn(getLogger(), 'debug').mockImplementation(() => {});
    try {
      assumeRoleDetail(new Error('boom'), 'STS AssumeRole (--sigv4 signing)');
      const logged = debugSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).toContain('STS AssumeRole (--sigv4 signing)');
      expect(logged).not.toMatch(/STS AssumeRole:/);
    } finally {
      debugSpy.mockRestore();
    }
  });
});

describe('go-to-k/cdkd#3393 — the --profile fallback name is rendered, not interpolated raw', () => {
  const FORGED_PROFILE = 'pro\u001b[2Kd';

  let warnLines: string[];

  beforeEach(() => {
    warnLines = [];
    vi.spyOn(getLogger(), 'warn').mockImplementation((m: string) => {
      warnLines.push(String(m));
    });
    vi.spyOn(getLogger(), 'debug').mockImplementation(() => {});
    vi.spyOn(getLogger(), 'info').mockImplementation(() => {});
    sendMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const drivers: Array<[string, (profile: string) => Promise<void>]> = [
    [
      'failed for --sigv4 signing',
      (profile) =>
        tolerate(() =>
          resolveHostCredentialsForSigV4(
            { assumeRole: ROLE_ARN, profile } as never,
            agentRuntime(),
            undefined,
            'us-east-1',
            undefined
          )
        ),
    ],
    [
      'failed for the fromS3 bundle download',
      (profile) =>
        tolerate(() =>
          resolveAgentCoreCodeImageFromS3(
            agentRuntime(),
            { runtime: 'python3.12', entryPoint: ['app.py'] } as never,
            { bucket: 'bkt', key: 'bundle.zip' } as never,
            { assumeRole: ROLE_ARN, profile } as never,
            'x86_64',
            undefined,
            undefined
          )
        ),
    ],
  ];

  it.each(drivers)('%s: a forged name is escaped inside the boundary', async (reached, drive) => {
    await drive(FORGED_PROFILE);
    const line = warnLines.find((l) => l.includes(reached));
    expect(line, 'the fixture did not reach the fallback notice').toBeDefined();
    expect(line).not.toContain('\u001b');
    expect(line).toContain('Falling back to --profile "pro [2Kd".');
  });

  it.each(drivers)('%s: a plain name still prints bare', async (reached, drive) => {
    await drive('dev');
    const line = warnLines.find((l) => l.includes(reached));
    expect(line, 'the fixture did not reach the fallback notice').toBeDefined();
    expect(line).toContain('Falling back to --profile dev.');
  });
});

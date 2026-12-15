/**
 * go-to-k/cdk-local#1054 — the SINK guard: in AWS Emulator mixed mode no role
 * reaches real STS (nor its session-policy emulation) when it is in AWS
 * Emulator's account or another partition, whatever route resolved it (a role
 * record from the emulator copy, an SSM parameter or a nested stack's parent
 * value read there, a placeholder filled with the emulator's account).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const EMU_ENDPOINT = 'https://127.0.0.1:9297';
const REAL_ACCOUNT = '123456789012';
const EMU_ACCOUNT = '000000000000';

const { calls } = vi.hoisted(() => ({ calls: [] as string[] }));

vi.mock('@aws-sdk/client-sts', () => {
  class GetCallerIdentityCommand {}
  class AssumeRoleCommand {
    constructor(public input: { RoleArn: string }) {}
  }
  class STSClient {
    private readonly emulator: boolean;
    constructor(config: { endpoint?: unknown } = {}) {
      this.emulator = config.endpoint === EMU_ENDPOINT;
    }
    async send(cmd: unknown): Promise<unknown> {
      if (cmd instanceof GetCallerIdentityCommand) {
        calls.push(this.emulator ? 'emulator:GetCallerIdentity' : 'real:GetCallerIdentity');
        const account = this.emulator ? EMU_ACCOUNT : REAL_ACCOUNT;
        return { Account: account, Arn: `arn:aws:iam::${account}:user/u` };
      }
      if (cmd instanceof AssumeRoleCommand) {
        calls.push(`real:AssumeRole(${cmd.input.RoleArn})`);
        return {
          Credentials: { AccessKeyId: 'ASIA', SecretAccessKey: 's', SessionToken: 't', Expiration: new Date() },
        };
      }
      throw new Error('unexpected command');
    }
    destroy(): void {}
  }
  return { STSClient, GetCallerIdentityCommand, AssumeRoleCommand, GetFederationTokenCommand: class {} };
});

const { assumeRoleCredentials, mixedModeRoleRefusal, resetCallerIdentitiesForTest } = await import(
  '../../../src/utils/role-arn.js'
);
const { setActiveWorkloadAwsWiring } = await import('../../../src/local/workload-aws-wiring.js');
const { setAwsEmulatorServiceRouting } = await import('../../../src/utils/aws-proxy.js');

/** Mixed mode with IAM excepted, STS (the account lookup) on AWS Emulator. */
const mixed = (): void => {
  setActiveWorkloadAwsWiring({
    mode: 'forward',
    dispose: () => undefined,
    mixed: { emulatorClientOverride: { endpoint: EMU_ENDPOINT } },
  } as never);
  setAwsEmulatorServiceRouting({ realServices: ['IAM'], override: { endpoint: EMU_ENDPOINT }, envOverrides: {} });
};

beforeEach(() => {
  calls.length = 0;
  resetCallerIdentitiesForTest();
});
afterEach(() => {
  setActiveWorkloadAwsWiring(undefined);
  setAwsEmulatorServiceRouting(undefined);
});

const role = (account: string, partition = 'aws'): string => `arn:${partition}:iam::${account}:role/App-FnRole`;

describe('mixedModeRoleRefusal', () => {
  it('outside mixed mode: no check, no call', async () => {
    expect(await mixedModeRoleRefusal(role(EMU_ACCOUNT), 'us-east-1', undefined)).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("the real caller's own account passes with one identity call", async () => {
    mixed();
    expect(await mixedModeRoleRefusal(role(REAL_ACCOUNT), 'us-east-1', undefined)).toBeUndefined();
    expect(calls).toEqual(['real:GetCallerIdentity']);
  });

  it('a cross-account role in real AWS passes', async () => {
    mixed();
    expect(await mixedModeRoleRefusal(role('210987654321'), 'us-east-1', undefined)).toBeUndefined();
  });

  it("AWS Emulator's account, or another partition, is refused with the cause and the next step", async () => {
    mixed();
    expect(await mixedModeRoleRefusal(role(EMU_ACCOUNT), 'us-east-1', undefined)).toMatch(
      /AWS Emulator's account.*Pass the real role ARN: --assume-role <arn>/
    );
    expect(await mixedModeRoleRefusal(role(REAL_ACCOUNT, 'aws-us-gov'), 'us-east-1', undefined)).toMatch(
      /partition aws-us-gov.*--assume-role <arn>/
    );
  });
});

describe('assumeRoleCredentials in mixed mode', () => {
  it.each([
    ['a role record kept from the emulator copy', role(EMU_ACCOUNT)],
    ['an SSM or nested-stack parameter read from AWS Emulator', `arn:aws:iam::${EMU_ACCOUNT}:role/FromParam`],
    ["a placeholder filled with AWS Emulator's account", `arn:aws:iam::${EMU_ACCOUNT}:role/TaskRole30FC0FBB`],
  ])('%s never reaches real STS', async (_route, arn) => {
    mixed();
    await expect(
      assumeRoleCredentials({ roleArn: arn, region: 'us-east-1', profile: undefined, sessionNameSuffix: 'x' })
    ).rejects.toThrow(/not attempted: .*AWS Emulator's account/);
    expect(calls.filter((c) => c.includes('AssumeRole('))).toEqual([]);
  });

  it('a real role is assumed', async () => {
    mixed();
    await assumeRoleCredentials({
      roleArn: role(REAL_ACCOUNT),
      region: 'us-east-1',
      profile: undefined,
      sessionNameSuffix: 'x',
    });
    expect(calls).toContain(`real:AssumeRole(${role(REAL_ACCOUNT)})`);
  });
});

describe('the account filling a role ARN (placeholders, the template-role path)', () => {
  it("is the real caller's in mixed mode, even with STS on AWS Emulator", async () => {
    const { accountLookupStsClientConfig } = await import('../../../src/utils/workload-identity.js');
    const { setAwsEmulatorServiceRouting } = await import('../../../src/utils/aws-proxy.js');
    setAwsEmulatorServiceRouting({ realServices: ['IAM'], override: { endpoint: EMU_ENDPOINT }, envOverrides: {} });
    try {
      expect(accountLookupStsClientConfig({ region: 'us-east-1' }).endpoint).toBe(EMU_ENDPOINT);
      expect(accountLookupStsClientConfig({ region: 'us-east-1', forRole: true }).endpoint).toBeUndefined();
    } finally {
      setAwsEmulatorServiceRouting(undefined);
    }
  });
});

describe('the guard asks AWS Emulator itself for its account', () => {
  it('STS excepted to real AWS (a caller-mode deploy into another account): a real cross-account role passes', async () => {
    setActiveWorkloadAwsWiring({
      mode: 'forward',
      dispose: () => undefined,
      mixed: { emulatorClientOverride: { endpoint: EMU_ENDPOINT } },
    } as never);
    setAwsEmulatorServiceRouting({
      realServices: ['IAM', 'STS'],
      override: { endpoint: EMU_ENDPOINT },
      envOverrides: { Parameters: { AWS_ENDPOINT_URL_IAM: 'real-aws', AWS_ENDPOINT_URL_STS: 'real-aws' } },
    });
    expect(await mixedModeRoleRefusal(role('210987654321'), 'us-east-1', undefined)).toBeUndefined();
    // The second lookup went to AWS Emulator, never to a real endpoint.
    expect(calls).toEqual(['real:GetCallerIdentity', 'emulator:GetCallerIdentity']);
    // AWS Emulator's own account is still refused.
    expect(await mixedModeRoleRefusal(role(EMU_ACCOUNT), 'us-east-1', undefined)).toMatch(/AWS Emulator's account/);
  });

  it('no emulator routing installed: never refused on account grounds', async () => {
    setActiveWorkloadAwsWiring({
      mode: 'forward',
      dispose: () => undefined,
      mixed: { emulatorClientOverride: { endpoint: EMU_ENDPOINT } },
    } as never);
    expect(await mixedModeRoleRefusal(role(EMU_ACCOUNT), 'us-east-1', undefined)).toBeUndefined();
  });

  it('forRole keeps the deploy-account choice and skips only the emulator branch', async () => {
    const { accountLookupStsClientConfig } = await import('../../../src/utils/workload-identity.js');
    setAwsEmulatorServiceRouting({
      realServices: ['IAM', 'STS'],
      override: { endpoint: EMU_ENDPOINT },
      envOverrides: { Parameters: { AWS_ENDPOINT_URL_IAM: 'real-aws', AWS_ENDPOINT_URL_STS: 'real-aws' } },
    });
    // STS excepted: forRole and the ordinary lookup take the same real route.
    expect(Object.keys(accountLookupStsClientConfig({ region: 'us-east-1', forRole: true })).sort()).toEqual(
      Object.keys(accountLookupStsClientConfig({ region: 'us-east-1' })).sort()
    );
    expect(accountLookupStsClientConfig({ region: 'us-east-1', forRole: true }).endpoint).toBeUndefined();
    expect(accountLookupStsClientConfig({ region: 'us-east-1', emulatorAccount: true }).endpoint).toBe(EMU_ENDPOINT);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

/**
 * go-to-k/cdkd#8404: an ECS task `Secrets[].ValueFrom` is read in the region
 * its ARN names, never the configured default (`--region`, `AWS_REGION`, the
 * profile's, the AWS Emulator run's `config` region): Secrets Manager and SSM
 * answer a full ARN from another region with not-found.
 *
 * Generated over service x route (plain, AWS Emulator mixed mode's real side,
 * its emulator side), reading the region of the client the read was SENT
 * through, not merely constructed.
 */

const h = vi.hoisted(() => ({
  sent: [] as { service: 'sm' | 'ssm'; region: unknown; endpoint: unknown }[],
}));

vi.mock('@aws-sdk/client-secrets-manager', () => ({
  SecretsManagerClient: class {
    constructor(private readonly cfg: Record<string, unknown>) {}
    send = async (): Promise<unknown> => {
      h.sent.push({ service: 'sm', region: this.cfg['region'], endpoint: this.cfg['endpoint'] });
      return { SecretString: 'v' };
    };
    destroy(): void {}
  },
  GetSecretValueCommand: class {
    constructor(public input: unknown) {}
  },
}));
vi.mock('@aws-sdk/client-ssm', () => ({
  SSMClient: class {
    constructor(private readonly cfg: Record<string, unknown>) {}
    send = async (): Promise<unknown> => {
      h.sent.push({ service: 'ssm', region: this.cfg['region'], endpoint: this.cfg['endpoint'] });
      return { Parameter: { Value: 'v' } };
    };
    destroy(): void {}
  },
  GetParameterCommand: class {
    constructor(public input: unknown) {}
  },
}));

const { resolveEcsSecrets, secretRegion } = await import(
  '../../../src/local/ecs-secrets-resolver.js'
);
const { setAwsEmulatorServiceRouting, setAwsEndpointOverride } = await import(
  '../../../src/utils/aws-proxy.js'
);

const ARN_REGION = 'ap-northeast-1';
const DEFAULT_REGION = 'us-east-1';
const EMU = 'https://127.0.0.1:9403';
const SERVICE_ID = { sm: 'SECRETS_MANAGER', ssm: 'SSM' } as const;

function arnFor(service: 'sm' | 'ssm', region = ARN_REGION): string {
  return service === 'sm'
    ? `arn:aws:secretsmanager:${region}:123456789012:secret:RealSecret-SsviTo`
    : `arn:aws:ssm:${region}:123456789012:parameter/app/value`;
}

function installRoute(route: 'plain' | 'mixed-real' | 'mixed-emulator', service: 'sm' | 'ssm'): void {
  if (route === 'plain') return;
  setAwsEmulatorServiceRouting({
    realServices: [],
    override: { endpoint: EMU, credentials: { accessKeyId: 'EMUKEY', secretAccessKey: 'x'.repeat(40) } },
    envOverrides:
      route === 'mixed-real'
        ? { Parameters: {}, App: { [`AWS_ENDPOINT_URL_${SERVICE_ID[service]}`]: 'real-aws' } }
        : { Parameters: {} },
  });
}

beforeEach(() => {
  h.sent.length = 0;
});
afterEach(() => {
  setAwsEmulatorServiceRouting(undefined);
  setAwsEndpointOverride(undefined);
});

const CASES = (['sm', 'ssm'] as const).flatMap((service) =>
  (['plain', 'mixed-real', 'mixed-emulator'] as const).map((route) => [service, route] as const)
);

describe('resolveEcsSecrets reads each secret in its ARN region (go-to-k/cdkd#8404)', () => {
  it('covers every service x route (population floor)', () => {
    expect(CASES).toHaveLength(6);
  });

  it.each(CASES)('%s / %s', async (service, route) => {
    installRoute(route, service);
    await resolveEcsSecrets([{ containerName: 'App', name: 'ENV', valueFrom: arnFor(service) }], {
      region: DEFAULT_REGION,
    });
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toMatchObject({ service, region: ARN_REGION });
    if (route === 'mixed-emulator') expect(h.sent[0]!.endpoint).toBe(EMU);
    else expect(h.sent[0]!.endpoint).toBeUndefined();
  });

  it('an ARN region wins with no configured region at all', async () => {
    await resolveEcsSecrets(
      [
        { containerName: 'App', name: 'A', valueFrom: arnFor('sm') },
        { containerName: 'App', name: 'B', valueFrom: arnFor('ssm') },
      ],
      {}
    );
    expect(h.sent.map((s) => s.region)).toEqual([ARN_REGION, ARN_REGION]);
  });

  it('two ARNs in two regions are each read in their own', async () => {
    await resolveEcsSecrets(
      [
        { containerName: 'App', name: 'A', valueFrom: arnFor('sm', 'eu-west-1') },
        { containerName: 'App', name: 'B', valueFrom: arnFor('sm', 'ap-northeast-1') },
        { containerName: 'App', name: 'C', valueFrom: arnFor('ssm', 'us-west-2') },
      ],
      { region: DEFAULT_REGION }
    );
    expect(h.sent.map((s) => `${s.service}:${String(s.region)}`).sort()).toEqual([
      'sm:ap-northeast-1',
      'sm:eu-west-1',
      'ssm:us-west-2',
    ]);
  });
});

describe('secretRegion', () => {
  it.each([
    [arnFor('sm'), DEFAULT_REGION, ARN_REGION],
    [arnFor('ssm'), undefined, ARN_REGION],
    ['arn:aws:secretsmanager::123456789012:secret:s', DEFAULT_REGION, DEFAULT_REGION],
    ['/app/value', DEFAULT_REGION, DEFAULT_REGION],
    ['/app/value', undefined, undefined],
  ])('%s with fallback %s -> %s', (value, fallback, expected) => {
    expect(secretRegion(value, fallback)).toBe(expected);
  });
});

import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { smSend, ssmSend } = vi.hoisted(() => ({
  smSend: vi.fn(),
  ssmSend: vi.fn(),
}));

vi.mock('@aws-sdk/client-secrets-manager', () => ({
  SecretsManagerClient: class {
    send = smSend;
    destroy(): void {}
  },
  // Retains `input` so a test can assert the base ARN is sent, not the suffixed `valueFrom`.
  GetSecretValueCommand: class {
    constructor(public input: unknown) {}
  },
}));

vi.mock('@aws-sdk/client-ssm', () => ({
  SSMClient: class {
    send = ssmSend;
    destroy(): void {}
  },
  GetParameterCommand: class {},
}));

const { resolveEcsSecrets, EcsSecretsResolutionError } = await import(
  '../../../src/local/ecs-secrets-resolver.js'
);

const ARN_WITH_JSON_KEY =
  'arn:aws:secretsmanager:us-east-1:123456789012:secret:app-db:password::';

async function jsonKeyFailure(stored: string): Promise<string> {
  smSend.mockResolvedValue({ SecretString: stored });
  try {
    await resolveEcsSecrets([
      { containerName: 'ApiContainer', name: 'DB_PASSWORD', valueFrom: ARN_WITH_JSON_KEY },
    ]);
  } catch (err) {
    expect(err).toBeInstanceOf(EcsSecretsResolutionError);
    return (err as Error).message;
  }
  return expect.fail('resolveEcsSecrets should have thrown on a non-JSON secret value');
}

function expectStillActionable(message: string): void {
  expect(message).toContain('Container ApiContainer');
  expect(message).toContain('secret DB_PASSWORD');
  expect(message).toContain('json-key password');
  expect(message).toContain('not valid JSON (SyntaxError)');
  expect(message).toContain('withheld');
}

describe('resolveEcsSecrets json-key parse failure (issue #554)', () => {
  beforeEach(() => {
    smSend.mockReset();
    ssmSend.mockReset();
  });

  it('withholds the ~10-character prefix V8 quotes from a long secret', async () => {
    // Assert on the prefix: V8 truncates its quote, so `not.toContain(secret)` could never fail.
    const secret = 'supersecretpassword12345';
    const message = await jsonKeyFailure(secret);

    expect(message).not.toContain('supersecre');
    expect(message).not.toContain('Unexpected token');

    expectStillActionable(message);
  });

  it('withholds a SHORT secret, which V8 quotes in FULL rather than truncating', async () => {
    // Short enough for V8 to quote in full, and absent from the message's other literals.
    const secret = 'pw42';
    const message = await jsonKeyFailure(secret);

    expect(message).not.toContain(secret);
    expect(message).not.toContain('Unexpected token');

    expectStillActionable(message);
  });

  it('still extracts the key when the secret IS valid JSON', async () => {
    smSend.mockResolvedValue({ SecretString: JSON.stringify({ password: 'pw42' }) });

    const out = await resolveEcsSecrets([
      { containerName: 'ApiContainer', name: 'DB_PASSWORD', valueFrom: ARN_WITH_JSON_KEY },
    ]);

    expect(out).toEqual([
      {
        containerName: 'ApiContainer',
        name: 'DB_PASSWORD',
        valueFrom: ARN_WITH_JSON_KEY,
        value: 'pw42',
      },
    ]);

    expect(smSend).toHaveBeenCalledTimes(1);
    expect((smSend.mock.calls[0]![0] as { input: unknown }).input).toEqual({
      SecretId: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:app-db',
    });
  });
});

describe('the three VALUE-consuming sibling branches must stay value-free (issue #554)', () => {
  beforeEach(() => {
    smSend.mockReset();
    ssmSend.mockReset();
  });

  const PLAINTEXT = 'pw42';
  const OTHER_KEY = 'dbUsernameField';

  it.each([
    [
      'the secret root is not a JSON object',
      { SecretString: JSON.stringify([PLAINTEXT]) },
      'the secret root is not a JSON object',
    ],
    [
      'no such key exists in the secret JSON',
      { SecretString: JSON.stringify({ [OTHER_KEY]: PLAINTEXT }) },
      'no such key exists in the secret JSON',
    ],
  ])('%s', async (_label, response, surviving) => {
    smSend.mockResolvedValue(response);

    let caught: unknown;
    try {
      await resolveEcsSecrets([
        { containerName: 'ApiContainer', name: 'DB_PASSWORD', valueFrom: ARN_WITH_JSON_KEY },
      ]);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(EcsSecretsResolutionError);
    const message = (caught as Error).message;

    expect(message).toContain(surviving);
    expect(message).toContain('Container ApiContainer');
    expect(message).toContain('secret DB_PASSWORD');
    expect(message).toContain('json-key password');

    expect(message).not.toContain(PLAINTEXT);
    expect(message).not.toContain(OTHER_KEY);
  });

  it('binary secret: reports no string value without relaying the bytes in ANY encoding', async () => {
    const bytes = new TextEncoder().encode(PLAINTEXT);
    smSend.mockResolvedValue({ SecretBinary: bytes });

    let caught: unknown;
    try {
      await resolveEcsSecrets([
        { containerName: 'ApiContainer', name: 'DB_PASSWORD', valueFrom: ARN_WITH_JSON_KEY },
      ]);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(EcsSecretsResolutionError);
    const message = (caught as Error).message;

    expect(message).toContain('returned no SecretString');
    expect(message).toContain('Binary secrets are not supported');

    expect(message).not.toContain(PLAINTEXT);
    expect(message).not.toContain(Array.from(bytes).join(','));
    const indexKeyed = JSON.stringify(
      Object.fromEntries(Array.from(bytes).map((b, i) => [String(i), b]))
    );
    expect(message).not.toContain(indexKeyed);
    expect(message).not.toContain(Buffer.from(bytes).toString('base64'));
  });
});

describe('json-key refusal renders template-chosen names (#761)', () => {
  it("quotes a container and env name carrying cdk-local's own quote", async () => {
    smSend.mockResolvedValue({ SecretString: 'not json' });
    const err = await resolveEcsSecrets([
      { containerName: "Api' ok", name: 'DB\u001bX', valueFrom: ARN_WITH_JSON_KEY },
    ]).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(
      /^Container "Api' ok" secret "DB X" specified json-key password but the secret value is not valid JSON/
    );
  });
});

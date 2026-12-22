/** The command mocks retain `input` so tests can assert `WithDecryption` and the extracted `Name`. */

import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { SSMClient } from '@aws-sdk/client-ssm';
import type { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';

const { smSend, ssmSend, smCtors, ssmCtors, smDestroy, ssmDestroy } = vi.hoisted(() => ({
  smSend: vi.fn(),
  ssmSend: vi.fn(),
  smCtors: { count: 0 },
  ssmCtors: { count: 0 },
  smDestroy: vi.fn(),
  ssmDestroy: vi.fn(),
}));

vi.mock('@aws-sdk/client-secrets-manager', () => ({
  SecretsManagerClient: class {
    constructor() {
      smCtors.count += 1;
    }
    send = smSend;
    destroy = smDestroy;
  },
  GetSecretValueCommand: class {
    constructor(public input: unknown) {}
  },
}));

vi.mock('@aws-sdk/client-ssm', () => ({
  SSMClient: class {
    constructor() {
      ssmCtors.count += 1;
    }
    send = ssmSend;
    destroy = ssmDestroy;
  },
  GetParameterCommand: class {
    constructor(public input: unknown) {}
  },
}));

const { resolveEcsSecrets, EcsSecretsResolutionError } = await import(
  '../../../src/local/ecs-secrets-resolver.js'
);

const SSM_ARN = 'arn:aws:ssm:us-east-1:123456789012:parameter/app/db/password';
const SSM_NAME = '/app/db/password';

const SM_ARN = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:app-token';

function entry(
  valueFrom: string,
  name = 'DB_PASSWORD'
): { containerName: string; name: string; valueFrom: string } {
  return { containerName: 'ApiContainer', name, valueFrom };
}

function sentParameterInput(): unknown {
  expect(ssmSend).toHaveBeenCalledTimes(1);
  return (ssmSend.mock.calls[0]![0] as { input: unknown }).input;
}

async function ssmFailure(): Promise<string> {
  try {
    await resolveEcsSecrets([entry(SSM_ARN)]);
  } catch (err) {
    expect(err).toBeInstanceOf(EcsSecretsResolutionError);
    return (err as Error).message;
  }
  return expect.fail('resolveEcsSecrets should have thrown for this SSM response');
}

describe('resolveSsm — the GetParameter call (issue #557)', () => {
  beforeEach(() => {
    smSend.mockReset();
    ssmSend.mockReset();
    smDestroy.mockReset();
    ssmDestroy.mockReset();
    smCtors.count = 0;
    ssmCtors.count = 0;
  });

  it('requests decryption — a dropped WithDecryption yields ciphertext, silently', async () => {
    ssmSend.mockResolvedValue({ Parameter: { Value: 'plaintext' } });
    await resolveEcsSecrets([entry(SSM_ARN)]);
    expect((sentParameterInput() as { WithDecryption?: unknown }).WithDecryption).toBe(true);
  });

  it('sends exactly the parameter NAME classifySecretArn extracted, not the ARN', async () => {
    ssmSend.mockResolvedValue({ Parameter: { Value: 'plaintext' } });
    await resolveEcsSecrets([entry(SSM_ARN)]);
    expect(sentParameterInput()).toEqual({ Name: SSM_NAME, WithDecryption: true });
  });

  it('returns Parameter.Value verbatim — no parsing, no json-key extraction', async () => {
    const stored = '{"password":"hunter2"}';
    ssmSend.mockResolvedValue({ Parameter: { Value: stored } });
    const out = await resolveEcsSecrets([entry(SSM_ARN)]);
    expect(out).toEqual([
      {
        containerName: 'ApiContainer',
        name: 'DB_PASSWORD',
        valueFrom: SSM_ARN,
        value: stored,
      },
    ]);
  });

  it('keeps an empty-string parameter value rather than treating it as missing', async () => {
    ssmSend.mockResolvedValue({ Parameter: { Value: '' } });
    const out = await resolveEcsSecrets([entry(SSM_ARN)]);
    expect(out[0]!.value).toBe('');
  });
});

describe('resolveSsm — the failure shapes (issue #557)', () => {
  beforeEach(() => {
    smSend.mockReset();
    ssmSend.mockReset();
    smDestroy.mockReset();
    ssmDestroy.mockReset();
    smCtors.count = 0;
    ssmCtors.count = 0;
  });

  it('throws when the response carries a Parameter with no Value', async () => {
    ssmSend.mockResolvedValue({ Parameter: { Name: SSM_NAME } });
    const message = await ssmFailure();
    expect(message).toContain(`SSM parameter ${SSM_NAME} returned no Value`);
    expect(message).toContain('container ApiContainer');
    expect(message).toContain('env DB_PASSWORD');
    expect(message).not.toContain('Failed to resolve SSM parameter');
  });

  it('throws the same way when the response carries no Parameter at all', async () => {
    ssmSend.mockResolvedValue({});
    const message = await ssmFailure();
    expect(message).toContain(`SSM parameter ${SSM_NAME} returned no Value`);
    expect(message).not.toContain('Failed to resolve SSM parameter');
  });

  /** `$fault` marks a service exception, whose message is kept; without it the message is withheld. */
  function ssmServiceError(message: string, name: string): Error {
    const e = new Error(message);
    Object.defineProperty(e, 'name', { value: name });
    return Object.assign(e, { $fault: 'client', $metadata: { httpStatusCode: 400 } });
  }

  it('wraps an SDK rejection with the container, env, parameter name and cause', async () => {
    ssmSend.mockRejectedValue(
      ssmServiceError('Parameter /app/db/password not found.', 'ParameterNotFound')
    );
    const message = await ssmFailure();
    expect(message).toContain(
      "Failed to resolve SSM parameter for container ApiContainer / env DB_PASSWORD"
    );
    expect(message).toContain(`(${SSM_NAME})`);
    expect(message).toContain('ParameterNotFound: Parameter /app/db/password not found.');
  });

  it('wraps an InvalidParameters-style rejection the same way', async () => {
    ssmSend.mockRejectedValue(
      ssmServiceError('InvalidParameters: /app/db/password', 'InvalidParameters')
    );
    const message = await ssmFailure();
    expect(message).toContain('Failed to resolve SSM parameter');
    expect(message).toContain('InvalidParameters: /app/db/password');
  });

  it('withholds a non-Error rejection instead of relaying it (issue #579)', async () => {
    ssmSend.mockRejectedValue('socket hang up');
    const message = await ssmFailure();
    expect(message).toContain('Failed to resolve SSM parameter');
    expect(message).not.toContain('socket hang up');
    expect(message).toContain('unknown; 14-character message withheld');
  });
});

describe('resolveEcsSecrets — SSM and Secrets Manager entries in one batch (issue #557)', () => {
  beforeEach(() => {
    smSend.mockReset();
    ssmSend.mockReset();
    smDestroy.mockReset();
    ssmDestroy.mockReset();
    smCtors.count = 0;
    ssmCtors.count = 0;
  });

  it('routes each ValueFrom shape to its own client and keeps entry order', async () => {
    smSend.mockResolvedValue({ SecretString: 'sm-value' });
    ssmSend.mockResolvedValue({ Parameter: { Value: 'ssm-value' } });

    const out = await resolveEcsSecrets([
      entry(SM_ARN, 'API_TOKEN'),
      entry(SSM_ARN, 'DB_PASSWORD'),
    ]);

    expect(out.map((r) => [r.name, r.value])).toEqual([
      ['API_TOKEN', 'sm-value'],
      ['DB_PASSWORD', 'ssm-value'],
    ]);
    expect(smSend).toHaveBeenCalledTimes(1);
    expect(ssmSend).toHaveBeenCalledTimes(1);
    expect((smSend.mock.calls[0]![0] as { input: unknown }).input).toEqual({ SecretId: SM_ARN });
    expect(sentParameterInput()).toEqual({ Name: SSM_NAME, WithDecryption: true });
  });

  it('keeps two SSM entries correlated to their own parameters', async () => {
    const OTHER_ARN = 'arn:aws:ssm:us-east-1:123456789012:parameter/app/api/key';
    ssmSend.mockImplementation((cmd: { input: { Name: string } }) =>
      Promise.resolve({ Parameter: { Value: `value-for${cmd.input.Name}` } })
    );

    const out = await resolveEcsSecrets([
      entry(SSM_ARN, 'DB_PASSWORD'),
      entry(OTHER_ARN, 'API_KEY'),
    ]);

    expect(out.map((r) => [r.name, r.value])).toEqual([
      ['DB_PASSWORD', 'value-for/app/db/password'],
      ['API_KEY', 'value-for/app/api/key'],
    ]);
  });

  it('rejects a ValueFrom that is neither shape, without calling either client', async () => {
    await expect(
      resolveEcsSecrets([entry('arn:aws:s3:::my-bucket/secret.txt', 'DB_PASSWORD')])
    ).rejects.toThrow(/unsupported ValueFrom shape/);
    expect(ssmSend).not.toHaveBeenCalled();
    expect(smSend).not.toHaveBeenCalled();
  });

  it('destroys the clients it constructed, and never one the caller supplied', async () => {
    ssmSend.mockResolvedValue({ Parameter: { Value: 'ssm-value' } });
    await resolveEcsSecrets([entry(SSM_ARN)]);
    expect(ssmDestroy).toHaveBeenCalledTimes(1);
    expect(smDestroy).toHaveBeenCalledTimes(1);

    smDestroy.mockReset();
    ssmDestroy.mockReset();
    const borrowed = { send: ssmSend, destroy: ssmDestroy };
    await resolveEcsSecrets([entry(SSM_ARN)], { ssmClient: borrowed as unknown as SSMClient });
    expect(ssmDestroy).not.toHaveBeenCalled();
    expect(smDestroy).toHaveBeenCalledTimes(1);

    smDestroy.mockReset();
    ssmDestroy.mockReset();
    smSend.mockResolvedValue({ SecretString: 'sm-value' });
    const borrowedSm = { send: smSend, destroy: smDestroy };
    await resolveEcsSecrets([entry(SM_ARN, 'API_TOKEN')], {
      secretsManagerClient: borrowedSm as unknown as SecretsManagerClient,
    });
    expect(smDestroy).not.toHaveBeenCalled();
    expect(ssmDestroy).toHaveBeenCalledTimes(1);
  });

  it('constructs no SDK client at all for an empty batch', async () => {
    await expect(resolveEcsSecrets([])).resolves.toEqual([]);
    expect(ssmCtors.count).toBe(0);
    expect(smCtors.count).toBe(0);
  });

  it('fails the whole batch when only the SSM half fails', async () => {
    smSend.mockResolvedValue({ SecretString: 'sm-value' });
    ssmSend.mockRejectedValue(new Error('AccessDeniedException'));
    await expect(
      resolveEcsSecrets([entry(SM_ARN, 'API_TOKEN'), entry(SSM_ARN, 'DB_PASSWORD')])
    ).rejects.toBeInstanceOf(EcsSecretsResolutionError);
  });
});

describe('the unsupported-shape refusal renders its values display-safe', () => {
  it('puts each quote-carrying value in one JSON literal', async () => {
    const forged = {
      containerName: 'C\'". Healthy container. "\'c',
      name: 'N\'". Healthy secret. "\'n',
      valueFrom: 'arn:aws:s3:::b/x\'". Healthy shape. "\'y',
    };
    const message = await resolveEcsSecrets([forged]).then(
      () => '',
      (err: unknown) => (err instanceof Error ? err.message : String(err))
    );
    expect(message).toContain(
      `Container ${JSON.stringify(forged.containerName)} secret ${JSON.stringify(forged.name)} ` +
        `references an unsupported ValueFrom shape ${JSON.stringify(forged.valueFrom)}. `
    );
    // Cut out the exact literals: a regex would pair a raw value's own quotes into a fake literal.
    let outside = message;
    for (const v of Object.values(forged)) outside = outside.split(JSON.stringify(v)).join('<v>');
    expect(outside).not.toContain('Healthy');
  });
});

describe('resolver messages render template-chosen names (#761)', () => {
  beforeEach(() => {
    smSend.mockReset();
    ssmSend.mockReset();
  });

  async function failureFor(
    containerName: string,
    name: string,
    valueFrom: string
  ): Promise<string> {
    try {
      await resolveEcsSecrets([{ containerName, name, valueFrom }]);
    } catch (err) {
      return (err as Error).message;
    }
    return expect.fail('resolveEcsSecrets should have thrown');
  }

  it('SSM returned no Value: plain bare, forging quoted', async () => {
    ssmSend.mockResolvedValue({});
    expect(await failureFor('Api', 'DB_PASSWORD', SSM_ARN)).toBe(
      'SSM parameter /app/db/password returned no Value for container Api / env DB_PASSWORD.'
    );
    expect(await failureFor("Api' x", 'DB\u001b[2Kforged', SSM_ARN)).toBe(
      `SSM parameter /app/db/password returned no Value for container "Api' x" / env "DB [2Kforged".`
    );
  });

  it('SSM transport failure prefix: plain bare, forging quoted', async () => {
    ssmSend.mockRejectedValue(new Error('network down'));
    expect(await failureFor('Api', 'DB_PASSWORD', SSM_ARN)).toMatch(
      /^Failed to resolve SSM parameter for container Api \/ env DB_PASSWORD \(\/app\/db\/password\): /
    );
    expect(await failureFor("Api' x", "DB' y", SSM_ARN)).toMatch(
      /^Failed to resolve SSM parameter for container "Api' x" \/ env "DB' y" \(\/app\/db\/password\): /
    );
  });

  it('Secrets Manager transport failure prefix: plain bare, forging quoted', async () => {
    smSend.mockRejectedValue(new Error('network down'));
    expect(await failureFor('Api', 'DB_PASSWORD', SM_ARN)).toMatch(
      /^Failed to resolve Secrets Manager secret for container Api \/ env DB_PASSWORD \(arn:aws:secretsmanager:us-east-1:123456789012:secret:app-token\): /
    );
    expect(await failureFor("Api' x", "DB' y", SM_ARN)).toMatch(
      /^Failed to resolve Secrets Manager secret for container "Api' x" \/ env "DB' y" \(arn:aws:secretsmanager:us-east-1:123456789012:secret:app-token\): /
    );
  });

  it('Secrets Manager returned no SecretString: plain bare, forging quoted', async () => {
    smSend.mockResolvedValue({});
    expect(await failureFor('Api', 'DB_PASSWORD', SM_ARN)).toBe(
      'Secrets Manager returned no SecretString for container Api / env DB_PASSWORD (arn:aws:secretsmanager:us-east-1:123456789012:secret:app-token). Binary secrets are not supported.'
    );
    expect(await failureFor("Api' x", "DB' y", SM_ARN)).toBe(
      `Secrets Manager returned no SecretString for container "Api' x" / env "DB' y" (arn:aws:secretsmanager:us-east-1:123456789012:secret:app-token). Binary secrets are not supported.`
    );
  });
});

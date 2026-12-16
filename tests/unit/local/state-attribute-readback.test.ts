import { describe, expect, it, vi } from 'vite-plus/test';
import {
  attributeFromModel,
  attributeReadbackFailure,
  cloudControlIdentifierFor,
  prefetchStateAttributes,
  uncapturedGetAttReads,
} from '../../../src/local/state-attribute-readback.js';
import type { AttributeReadback } from '../../../src/local/local-state-provider.js';
import {
  resolveWithSensitivity,
  substituteAgainstState,
  substituteEnvVarsFromState,
  substituteEnvVarsFromStateAsync,
} from '../../../src/local/state-resolver.js';
import type { ResourceState } from '../../../src/types/state.js';

/** A `--from-cfn-stack`-shaped record: physical ID and type, no attributes. */
function record(physicalId: string, resourceType: string): ResourceState {
  return { physicalId, resourceType, properties: {}, attributes: {}, dependencies: [] };
}

const QUEUE_URL = 'https://sqs.us-east-1.amazonaws.com/123456789012/q';
const QUEUE_ARN = 'arn:aws:sqs:us-east-1:123456789012:q';

function resources(): Record<string, ResourceState> {
  return {
    Queue: record(QUEUE_URL, 'AWS::SQS::Queue'),
    Table: record('t', 'AWS::DynamoDB::Table'),
    Key: record('AKIAEXAMPLE', 'AWS::IAM::AccessKey'),
  };
}

function providerOf(
  answer: (logicalId: string, attribute: string) => AttributeReadback | Promise<AttributeReadback>
) {
  const resolveAttribute = vi.fn(
    async (logicalId: string, _type: string, _physicalId: string, attribute: string) =>
      answer(logicalId, attribute)
  );
  return { resolveAttribute };
}

describe('prefetchStateAttributes (go-to-k/cdk-local#1063)', () => {
  it('makes no call and returns the same map when every GetAtt is captured or there is none', async () => {
    const res = resources();
    res['Queue']!.attributes = { Arn: QUEUE_ARN };
    const provider = providerOf(() => ({ value: 'never' }));
    const out = await prefetchStateAttributes(provider, res, [
      'literal',
      { Ref: 'Queue' },
      { 'Fn::GetAtt': ['Queue', 'Arn'] },
    ]);
    expect(out).toBe(res);
    expect(provider.resolveAttribute).not.toHaveBeenCalled();
  });

  it('returns the same map for a provider without a read-back (a host --from-state)', async () => {
    const res = resources();
    expect(await prefetchStateAttributes({}, res, [{ 'Fn::GetAtt': ['Queue', 'Arn'] }])).toBe(res);
    expect(await prefetchStateAttributes(undefined, res, [{ 'Fn::GetAtt': 'Queue.Arn' }])).toBe(
      res
    );
  });

  it('fills an uncaptured attribute so the sync substituter resolves it, without mutating the input', async () => {
    const res = resources();
    const provider = providerOf(() => ({ value: QUEUE_ARN }));
    const value = { 'Fn::GetAtt': ['Queue', 'Arn'] };
    const out = await prefetchStateAttributes(provider, res, [value]);

    expect(provider.resolveAttribute).toHaveBeenCalledExactlyOnceWith(
      'Queue',
      'AWS::SQS::Queue',
      QUEUE_URL,
      'Arn'
    );
    expect(substituteAgainstState(value, { resources: out })).toEqual({
      kind: 'literal',
      value: QUEUE_ARN,
    });
    // The provider's own record is left as loaded.
    expect(res['Queue']!.attributes).toEqual({});
    expect(out['Table']).toBe(res['Table']);
  });

  it('reads Fn::Sub ${X.Attr} placeholders and dotted-string GetAtts, each pair once', async () => {
    const res = resources();
    const provider = providerOf((id, attr) => ({ value: `${id}:${attr}` }));
    const out = await prefetchStateAttributes(provider, res, [
      { 'Fn::Sub': 'q=${Queue.Arn} s=${Table.StreamArn}' },
      { 'Fn::GetAtt': 'Queue.Arn' },
      { 'Fn::Join': ['', [{ 'Fn::GetAtt': ['Table', 'StreamArn'] }]] },
    ]);
    expect(provider.resolveAttribute).toHaveBeenCalledTimes(2);
    expect(
      substituteAgainstState({ 'Fn::Sub': 'q=${Queue.Arn} s=${Table.StreamArn}' }, { resources: out })
    ).toEqual({ kind: 'literal', value: 'q=Queue:Arn s=Table:StreamArn' });
  });

  it('reads distinct resources concurrently', async () => {
    const res = resources();
    let inFlight = 0;
    let peak = 0;
    const provider = providerOf(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return { value: 'v' };
    });
    await prefetchStateAttributes(provider, res, [
      { 'Fn::GetAtt': ['Queue', 'Arn'] },
      { 'Fn::GetAtt': ['Table', 'Arn'] },
    ]);
    expect(peak).toBe(2);
  });

  it('skips a logical ID with no record (a parameter, a resource not deployed)', async () => {
    const provider = providerOf(() => ({ value: 'v' }));
    const out = await prefetchStateAttributes(provider, resources(), [
      { 'Fn::GetAtt': ['Missing', 'Arn'] },
    ]);
    expect(provider.resolveAttribute).not.toHaveBeenCalled();
    expect(substituteAgainstState({ 'Fn::GetAtt': ['Missing', 'Arn'] }, { resources: out })).toEqual(
      expect.objectContaining({ kind: 'unresolved' })
    );
  });

  it('names a failed read-back in the warn-and-drop reason and leaves the attribute absent', async () => {
    const provider = providerOf(() => ({
      reason: 'Cloud Control GetResource failed: AccessDeniedException (HTTP 403)',
    }));
    const out = await prefetchStateAttributes(provider, resources(), [
      { 'Fn::GetAtt': ['Queue', 'Arn'] },
    ]);
    expect(attributeReadbackFailure(out['Queue']!, 'Arn')).toMatch(/AccessDenied/);
    const { audit } = substituteEnvVarsFromState(
      { QUEUE_ARN: { 'Fn::GetAtt': ['Queue', 'Arn'] } },
      { resources: out }
    );
    expect(audit.unresolved).toEqual([
      {
        key: 'QUEUE_ARN',
        reason: expect.stringMatching(
          /attribute not captured .*, and reading it from the deployed resource failed: Cloud Control GetResource failed: AccessDeniedException/
        ),
      },
    ]);
  });

  it('turns a provider that throws into a reason, never a rejected run', async () => {
    const provider = {
      resolveAttribute: vi.fn(async () => {
        throw Object.assign(new Error('secret text'), { name: 'CredentialsProviderError' });
      }),
    };
    const out = await prefetchStateAttributes(provider, resources(), [
      { 'Fn::GetAtt': ['Queue', 'Arn'] },
    ]);
    const reason = attributeReadbackFailure(out['Queue']!, 'Arn');
    expect(reason).toContain('CredentialsProviderError');
    expect(reason).not.toContain('secret text');
  });

  it('keeps a read-back credential attribute classified as a secret (off the docker run argv)', async () => {
    const provider = providerOf(() => ({ value: 'wJalrXUtnFEMI/K7MDENG' }));
    const value = { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] };
    const out = await prefetchStateAttributes(provider, resources(), [value]);
    const { result, consumedSensitive } = resolveWithSensitivity(value, { resources: out });
    expect(result).toEqual({ kind: 'literal', value: 'wJalrXUtnFEMI/K7MDENG' });
    expect(consumedSensitive).toBe(true);
    const { audit } = substituteEnvVarsFromState({ K: value }, { resources: out });
    expect(audit.sensitiveKeys).toEqual(['K']);
  });

  it('honors `skip` and an own-key `__proto__` logical ID', async () => {
    const res: Record<string, ResourceState> = {};
    Object.defineProperty(res, '__proto__', {
      value: record(QUEUE_URL, 'AWS::SQS::Queue'),
      enumerable: true,
      writable: true,
      configurable: true,
    });
    expect(uncapturedGetAttReads(res, [{ 'Fn::GetAtt': ['__proto__', 'Arn'] }])).toEqual([
      ['__proto__', 'Arn'],
    ]);
    expect(
      uncapturedGetAttReads(res, [{ 'Fn::GetAtt': ['__proto__', 'Arn'] }], () => true)
    ).toEqual([]);
  });
});

describe('cloudControlIdentifierFor', () => {
  it('sends the physical ID for a single-field identifier', () => {
    expect(
      cloudControlIdentifierFor('AWS::SQS::Queue', QUEUE_URL, {
        provisioningType: 'FULLY_MUTABLE',
        primaryIdentifier: ['/properties/QueueUrl'],
      })
    ).toEqual({ identifier: QUEUE_URL });
    expect(
      cloudControlIdentifierFor('AWS::SNS::Topic', 'arn:aws:sns:us-east-1:1:t', {
        primaryIdentifier: ['/properties/TopicArn'],
      })
    ).toEqual({ identifier: 'arn:aws:sns:us-east-1:1:t' });
  });

  it('never sends a physical ID that is not the identifier', () => {
    // Composite identifier: the physical ID is at most one field.
    expect(
      cloudControlIdentifierFor('AWS::ECS::Service', 'arn:aws:ecs:us-east-1:1:service/c/s', {
        primaryIdentifier: ['/properties/ServiceArn', '/properties/Cluster'],
      })
    ).toEqual({ reason: expect.stringMatching(/ServiceArn \+ Cluster/) });
    // ARN identifier, name physical ID.
    expect(
      cloudControlIdentifierFor('AWS::Events::Rule', 'my-rule', {
        primaryIdentifier: ['/properties/Arn'],
      })
    ).toEqual({ reason: expect.stringMatching(/not an ARN/) });
    // A composite physical ID against a single field.
    expect(
      cloudControlIdentifierFor('AWS::Events::Rule', 'bus|rule', {
        primaryIdentifier: ['/properties/Name'],
      })
    ).toEqual({ reason: expect.stringMatching(/composite/) });
    expect(
      cloudControlIdentifierFor('AWS::X::Y', 'id', { provisioningType: 'NON_PROVISIONABLE' })
    ).toEqual({ reason: expect.stringMatching(/not supported by Cloud Control/) });
    expect(cloudControlIdentifierFor('AWS::X::Y', 'id', { primaryIdentifier: [] })).toEqual({
      reason: expect.stringMatching(/no primary identifier/),
    });
  });
});

describe('attributeFromModel', () => {
  it('reads an exact property, else a dotted path into nested objects', () => {
    const model = {
      Arn: 'a',
      Endpoint: { Address: 'h', Port: 5432 },
      'Outputs.X': 'literal-dotted',
      Nothing: null,
    };
    expect(attributeFromModel(model, 'Arn')).toBe('a');
    expect(attributeFromModel(model, 'Endpoint.Address')).toBe('h');
    expect(attributeFromModel(model, 'Endpoint.Port')).toBe(5432);
    expect(attributeFromModel(model, 'Outputs.X')).toBe('literal-dotted');
    expect(attributeFromModel(model, 'Endpoint')).toEqual({ Address: 'h', Port: 5432 });
    expect(attributeFromModel(model, 'Missing')).toBeUndefined();
    expect(attributeFromModel(model, 'Arn.Deeper')).toBeUndefined();
    expect(attributeFromModel(model, 'Nothing')).toBeUndefined();
    expect(attributeFromModel(model, 'constructor')).toBeUndefined();
  });
});

describe('read-back edges (#1063 review)', () => {
  it('records no cause for a source that attempted nothing (notAttempted)', async () => {
    const provider = providerOf(() => ({ reason: 'no read-back here', notAttempted: true }));
    const out = await prefetchStateAttributes(provider, resources(), [
      { 'Fn::GetAtt': ['Queue', 'Arn'] },
    ]);
    expect(attributeReadbackFailure(out['Queue']!, 'Arn')).toBeUndefined();
    const { audit } = substituteEnvVarsFromState(
      { Q: { 'Fn::GetAtt': ['Queue', 'Arn'] } },
      { resources: out }
    );
    expect(audit.unresolved[0]!.reason).not.toContain('reading it from the deployed resource');
  });

  it('runs at most 5 reads at once', async () => {
    const many: Record<string, ResourceState> = {};
    const values: unknown[] = [];
    for (let i = 0; i < 12; i += 1) {
      many[`Q${i}`] = record(`q${i}`, 'AWS::SQS::Queue');
      values.push({ 'Fn::GetAtt': [`Q${i}`, 'Arn'] });
    }
    let inFlight = 0;
    let peak = 0;
    const provider = providerOf(async (id) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 2));
      inFlight -= 1;
      return { value: id };
    });
    const out = await prefetchStateAttributes(provider, many, values);
    expect(peak).toBe(5);
    expect(out['Q11']!.attributes).toEqual({ Arn: 'Q11' });
  });

  it('keeps a list-valued attribute a list for Fn::Select / Fn::Join', async () => {
    const provider = providerOf(() => ({ value: ['Z1:a.example', 'Z2:b.example'] }));
    const res = { Endpoint: record('vpce-1', 'AWS::EC2::VPCEndpoint') };
    const out = await prefetchStateAttributes(provider, res, [
      { 'Fn::GetAtt': ['Endpoint', 'DnsEntries'] },
    ]);
    expect(
      substituteAgainstState(
        { 'Fn::Select': [0, { 'Fn::GetAtt': ['Endpoint', 'DnsEntries'] }] },
        { resources: out }
      )
    ).toEqual({ kind: 'literal', value: 'Z1:a.example' });
    expect(
      substituteAgainstState(
        { 'Fn::Join': [',', { 'Fn::GetAtt': 'Endpoint.DnsEntries' }] },
        { resources: out }
      )
    ).toEqual({ kind: 'literal', value: 'Z1:a.example,Z2:b.example' });
    // As a whole env value it stays JSON, as a recorded list attribute does.
    expect(
      substituteAgainstState({ 'Fn::GetAtt': ['Endpoint', 'DnsEntries'] }, { resources: out })
    ).toEqual({ kind: 'literal', value: JSON.stringify(['Z1:a.example', 'Z2:b.example']) });
  });

  it('reports a dynamic reference built from a secret-capable attribute unresolved, not as its token', async () => {
    const res = {
      Inner: record('arn:aws:cloudformation:us-east-1:1:stack/I/x', 'AWS::CloudFormation::Stack'),
    };
    const provider = providerOf(() => ({
      value: 'arn:aws:secretsmanager:us-east-1:1:secret:db-AbCdEf',
    }));
    const value = {
      'Fn::Join': [
        '',
        ['{{resolve:secretsmanager:', { 'Fn::GetAtt': ['Inner', 'Outputs.SecretArn'] }, ':SecretString:password}}'],
      ],
    };
    const out = await prefetchStateAttributes(provider, res, [value]);
    const { env, audit } = substituteEnvVarsFromState({ PASSWORD: value }, { resources: out });
    expect(env['PASSWORD']).toBeUndefined();
    expect(audit.unresolved).toEqual([
      { key: 'PASSWORD', reason: expect.stringMatching(/dynamic reference .* not resolved locally/) },
    ]);
    const asyncResult = await substituteEnvVarsFromStateAsync({ PASSWORD: value }, { resources: out });
    expect(asyncResult.env['PASSWORD']).toBeUndefined();
  });
});

describe('sensitive-parameter Ref sinks (#1063 round 2)', () => {
  it('a {{resolve:}} built from a sensitive parameter is unresolved, sync and async', async () => {
    const value = { 'Fn::Sub': '{{resolve:secretsmanager:${PwArn}:SecretString:password}}' };
    const context = {
      resources: {},
      parameters: { PwArn: 'arn:aws:secretsmanager:us-east-1:1:secret:db-AbCdEf' },
      sensitiveParameters: new Set(['PwArn']),
    };
    const sync = substituteEnvVarsFromState({ PASSWORD: value }, context);
    expect(sync.env['PASSWORD']).toBeUndefined();
    expect(sync.audit.unresolved[0]!.reason).toMatch(/dynamic reference/);
    const async_ = await substituteEnvVarsFromStateAsync({ PASSWORD: value }, context);
    expect(async_.env['PASSWORD']).toBeUndefined();
    expect(async_.audit.unresolved[0]!.reason).toMatch(/dynamic reference/);
    // A non-sensitive parameter still builds the token for the dynamic-reference pass.
    const plain = substituteEnvVarsFromState(
      { PASSWORD: value },
      { ...context, sensitiveParameters: new Set<string>() }
    );
    expect(plain.env['PASSWORD']).toBe(
      '{{resolve:secretsmanager:arn:aws:secretsmanager:us-east-1:1:secret:db-AbCdEf:SecretString:password}}'
    );
  });
});

describe('the assembled reference, not the template text, decides (#1063 round 3)', () => {
  const ARN = 'arn:aws:secretsmanager:us-east-1:1:secret:db-AbCdEf';
  const context = (params: Record<string, string>) => ({
    resources: {},
    parameters: params,
    sensitiveParameters: new Set(Object.keys(params)),
  });

  it('refuses a reference split across Fn::Join elements around a sensitive Ref', async () => {
    const value = {
      'Fn::Join': ['', ['{{res', 'olve:secretsmanager:', { Ref: 'PwArn' }, ':SecretString:pw}}']],
    };
    const ctx = context({ PwArn: ARN });
    expect(substituteEnvVarsFromState({ K: value }, ctx).env['K']).toBeUndefined();
    expect((await substituteEnvVarsFromStateAsync({ K: value }, ctx)).env['K']).toBeUndefined();
  });

  it('refuses a reference straddling template text and a sensitive value', () => {
    const value = { 'Fn::Join': ['', ['{{res', { Ref: 'Tail' }]] };
    const ctx = context({ Tail: 'olve:secretsmanager:x:SecretString:pw}}' });
    expect(substituteEnvVarsFromState({ K: value }, ctx).audit.unresolved[0]!.reason).toMatch(
      /dynamic reference/
    );
  });

  it("serves a SecureString's own plaintext holding token text when Ref'd whole", () => {
    const plaintext = 'p-{{resolve:secretsmanager:x:SecretString:pw}}';
    const ctx = context({ Pw: plaintext });
    expect(substituteEnvVarsFromState({ K: { Ref: 'Pw' } }, ctx).env['K']).toBe(plaintext);
  });

  it('refuses an embedded SecureString holding token text (the documented false positive)', () => {
    const plaintext = 'p-{{resolve:secretsmanager:x:SecretString:pw}}';
    const ctx = context({ Pw: plaintext });
    const out = substituteEnvVarsFromState({ K: { 'Fn::Join': ['', ['x=', { Ref: 'Pw' }]] } }, ctx);
    expect(out.env['K']).toBeUndefined();
    expect(out.audit.unresolved[0]!.reason).toMatch(/dynamic reference/);
    expect(out.audit.unresolved[0]!.reason).not.toContain('SecretString:pw');
  });

  it('refuses a Fn::Select over Fn::Split of a sensitive value holding token text (false positive)', () => {
    const ctx = context({ P: 'x|p-{{resolve:secretsmanager:x:SecretString:pw}}' });
    const value = { 'Fn::Select': [1, { 'Fn::Split': ['|', { Ref: 'P' }] }] };
    const out = substituteEnvVarsFromState({ K: value }, ctx);
    expect(out.env['K']).toBeUndefined();
    expect(out.audit.unresolved[0]!.reason).toMatch(/dynamic reference/);
  });

  it('refuses a reference assembled from a split sensitive value and template text', async () => {
    const ctx = context({ P: '{{res|tail' });
    const value = {
      'Fn::Join': [
        '',
        [{ 'Fn::Select': [0, { 'Fn::Split': ['|', { Ref: 'P' }] }] }, 'olve:secretsmanager:x:SecretString:pw}}'],
      ],
    };
    expect(substituteEnvVarsFromState({ K: value }, ctx).env['K']).toBeUndefined();
    expect((await substituteEnvVarsFromStateAsync({ K: value }, ctx)).env['K']).toBeUndefined();
  });
});

describe('a cross-stack value resolved from a dynamic reference counts as sensitive (#1063 round 5)', () => {
  const context = (plaintext: string) => ({
    resources: {},
    consumerRegion: 'us-east-1',
    crossStackResolver: {
      resolveImport: async () => '{{resolve:ssm:/shared/part}}',
      resolveGetStackOutput: async () => undefined,
    },
    resolveDynamicReferences: async () => plaintext,
  });

  it('refuses a reference the template completes around the resolved plaintext', async () => {
    const value = {
      'Fn::Join': ['', [{ 'Fn::ImportValue': 'X' }, 'olve:secretsmanager:a:SecretString:b}}']],
    };
    const out = await substituteEnvVarsFromStateAsync({ K: value }, context('{{res'));
    expect(out.env['K']).toBeUndefined();
    expect(out.audit.unresolved[0]!.reason).toMatch(/dynamic reference/);
  });

  it('serves the resolved plaintext whole, token text and all', async () => {
    const plaintext = 'p-{{resolve:secretsmanager:a:SecretString:b}}';
    const out = await substituteEnvVarsFromStateAsync(
      { K: { 'Fn::ImportValue': 'X' } },
      context(plaintext)
    );
    expect(out.env['K']).toBe(plaintext);
    expect(out.audit.sensitiveKeys).toEqual(['K']);
  });
});


import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

// `resolveAttribute` (go-to-k/cdk-local#1063): DescribeType + DescribeStacks on
// the CloudFormation client, GetResource on the Cloud Control client.
const { cfnSend, ccSend, ccDestroy } = vi.hoisted(() => ({
  cfnSend: vi.fn(),
  ccSend: vi.fn(),
  ccDestroy: vi.fn(),
}));

vi.mock('@aws-sdk/client-cloudformation', () => {
  const command = (name: string) =>
    class {
      readonly name = name;
      readonly input: unknown;
      constructor(input: unknown) {
        this.input = input;
      }
    };
  return {
    CloudFormationClient: class {
      send = cfnSend;
      destroy(): void {}
    },
    DescribeTypeCommand: command('DescribeType'),
    DescribeStacksCommand: command('DescribeStacks'),
    DescribeStackResourceCommand: command('DescribeStackResource'),
    ListStackResourcesCommand: command('ListStackResources'),
    ListExportsCommand: command('ListExports'),
  };
});

vi.mock('@aws-sdk/client-cloudcontrol', () => ({
  CloudControlClient: class {
    send = ccSend;
    destroy = ccDestroy;
  },
  GetResourceCommand: class {
    readonly input: { TypeName: string; Identifier: string };
    constructor(input: { TypeName: string; Identifier: string }) {
      this.input = input;
    }
  },
}));

const { CfnLocalStateProvider } = await import('../../../src/local/cfn-local-state-provider.js');

const QUEUE_URL = 'https://sqs.us-east-1.amazonaws.com/123456789012/q';
const QUEUE_ARN = 'arn:aws:sqs:us-east-1:123456789012:q';

function describeType(primaryIdentifier: string[], provisioningType = 'FULLY_MUTABLE') {
  return { ProvisioningType: provisioningType, Schema: JSON.stringify({ primaryIdentifier }) };
}

function model(properties: Record<string, unknown>) {
  return { ResourceDescription: { Properties: JSON.stringify(properties) } };
}

function provider() {
  return new CfnLocalStateProvider({ cfnStackName: 'S', region: 'us-east-1' });
}

describe('CfnLocalStateProvider.resolveAttribute', () => {
  beforeEach(() => {
    cfnSend.mockReset();
    ccSend.mockReset();
    ccDestroy.mockReset();
  });

  it('reads the attribute from the Cloud Control model, identified by the physical ID', async () => {
    cfnSend.mockResolvedValueOnce(describeType(['/properties/QueueUrl']));
    ccSend.mockResolvedValueOnce(model({ QueueUrl: QUEUE_URL, Arn: QUEUE_ARN }));
    const p = provider();

    expect(await p.resolveAttribute('Queue', 'AWS::SQS::Queue', QUEUE_URL, 'Arn')).toEqual({
      value: QUEUE_ARN,
    });
    const describe = cfnSend.mock.calls[0]![0] as { name: string; input: unknown };
    expect(describe.name).toBe('DescribeType');
    expect(describe.input).toEqual({ Type: 'RESOURCE', TypeName: 'AWS::SQS::Queue' });
    expect((ccSend.mock.calls[0]![0] as { input: unknown }).input).toEqual({
      TypeName: 'AWS::SQS::Queue',
      Identifier: QUEUE_URL,
    });
    p.dispose();
    expect(ccDestroy).toHaveBeenCalledTimes(1);
  });

  it('reads each resource once, and each type once, however many attributes are asked (concurrently too)', async () => {
    cfnSend.mockResolvedValue(describeType(['/properties/TableName']));
    ccSend.mockImplementation(async (cmd: { input: { Identifier: string } }) =>
      model({ Arn: `arn:${cmd.input.Identifier}`, StreamArn: `stream:${cmd.input.Identifier}` })
    );
    const p = provider();
    const results = await Promise.all([
      p.resolveAttribute('A', 'AWS::DynamoDB::Table', 'a', 'Arn'),
      p.resolveAttribute('A', 'AWS::DynamoDB::Table', 'a', 'StreamArn'),
      p.resolveAttribute('B', 'AWS::DynamoDB::Table', 'b', 'Arn'),
    ]);
    expect(results).toEqual([{ value: 'arn:a' }, { value: 'stream:a' }, { value: 'arn:b' }]);
    expect(ccSend).toHaveBeenCalledTimes(2);
    expect(cfnSend).toHaveBeenCalledTimes(1);
    // A later ask is a cache hit.
    expect(await p.resolveAttribute('A', 'AWS::DynamoDB::Table', 'a', 'Arn')).toEqual({
      value: 'arn:a',
    });
    expect(ccSend).toHaveBeenCalledTimes(2);
    p.dispose();
  });

  it('reads nested properties for a dotted attribute (Endpoint.Address)', async () => {
    cfnSend.mockResolvedValueOnce(describeType(['/properties/DBClusterIdentifier']));
    ccSend.mockResolvedValueOnce(model({ Endpoint: { Address: 'db.example', Port: '5432' } }));
    const p = provider();
    expect(
      await p.resolveAttribute('Db', 'AWS::RDS::DBCluster', 'db', 'Endpoint.Address')
    ).toEqual({ value: 'db.example' });
    p.dispose();
  });

  it('never sends a physical ID that is not the Cloud Control identifier', async () => {
    cfnSend.mockResolvedValueOnce(
      describeType(['/properties/ServiceArn', '/properties/Cluster'])
    );
    const p = provider();
    const out = await p.resolveAttribute('Svc', 'AWS::ECS::Service', 'arn:svc', 'Name');
    expect(out).toEqual({ reason: expect.stringMatching(/ServiceArn \+ Cluster/) });
    expect(ccSend).not.toHaveBeenCalled();
    p.dispose();
  });

  it('skips a type Cloud Control does not provision', async () => {
    cfnSend.mockResolvedValueOnce(describeType([], 'NON_PROVISIONABLE'));
    const p = provider();
    expect(await p.resolveAttribute('X', 'AWS::Old::Thing', 'x', 'Arn')).toEqual({
      reason: expect.stringMatching(/not supported by Cloud Control/),
    });
    expect(ccSend).not.toHaveBeenCalled();
    p.dispose();
  });

  it('reports AccessDenied / an absent attribute as a reason, never throws', async () => {
    cfnSend.mockResolvedValue(describeType(['/properties/QueueUrl']));
    ccSend.mockRejectedValueOnce(
      Object.assign(new Error('not authorized to perform cloudformation:GetResource'), {
        name: 'AccessDeniedException',
        $metadata: { httpStatusCode: 403 },
      })
    );
    const p = provider();
    expect(await p.resolveAttribute('Q', 'AWS::SQS::Queue', QUEUE_URL, 'Arn')).toEqual({
      reason: expect.stringMatching(/^Cloud Control GetResource failed: .*AccessDeniedException.*HTTP 403/),
    });
    ccSend.mockResolvedValueOnce(model({ QueueUrl: QUEUE_URL }));
    expect(await p.resolveAttribute('Q2', 'AWS::SQS::Queue', `${QUEUE_URL}2`, 'Arn')).toEqual({
      reason: expect.stringMatching(/model of AWS::SQS::Queue has no Arn/),
    });
    p.dispose();
  });

  it('reports a DescribeType failure (no permission, emulator without the API) as a reason', async () => {
    cfnSend.mockRejectedValueOnce(
      Object.assign(new Error('unknown operation'), { name: 'UnsupportedOperation' })
    );
    const p = provider();
    expect(await p.resolveAttribute('Q', 'AWS::SQS::Queue', QUEUE_URL, 'Arn')).toEqual({
      reason: expect.stringMatching(/^CloudFormation DescribeType failed: .*UnsupportedOperation/),
    });
    expect(ccSend).not.toHaveBeenCalled();
    p.dispose();
  });

  it('does not read a custom resource back', async () => {
    const p = provider();
    expect(await p.resolveAttribute('Cr', 'Custom::Thing', 'id', 'Value')).toEqual({
      reason: expect.stringMatching(/custom resource/),
    });
    expect(cfnSend).not.toHaveBeenCalled();
    expect(ccSend).not.toHaveBeenCalled();
    p.dispose();
  });

  it("reads a nested stack's Outputs.<Name> with DescribeStacks on its ARN, once per stack", async () => {
    const arn = 'arn:aws:cloudformation:us-east-1:1:stack/Child/abc';
    cfnSend.mockResolvedValueOnce({
      Stacks: [{ Outputs: [{ OutputKey: 'QueueArn', OutputValue: QUEUE_ARN }] }],
    });
    const p = provider();
    expect(
      await p.resolveAttribute('Child', 'AWS::CloudFormation::Stack', arn, 'Outputs.QueueArn')
    ).toEqual({ value: QUEUE_ARN });
    expect(
      await p.resolveAttribute('Child', 'AWS::CloudFormation::Stack', arn, 'Outputs.Missing')
    ).toEqual({ reason: expect.stringMatching(/no output Missing/) });
    expect(cfnSend).toHaveBeenCalledTimes(1);
    const call = cfnSend.mock.calls[0]![0] as { name: string; input: unknown };
    expect(call.name).toBe('DescribeStacks');
    expect(call.input).toEqual({ StackName: arn });
    expect(ccSend).not.toHaveBeenCalled();
    p.dispose();
  });

  it('re-reads after load() (a reload), and retries a failed call instead of caching it', async () => {
    cfnSend.mockImplementation(async (cmd: { name: string }) => {
      if (cmd.name === 'DescribeType') return describeType(['/properties/QueueUrl']);
      if (cmd.name === 'ListStackResources') return { StackResourceSummaries: [] };
      if (cmd.name === 'DescribeStacks') return { Stacks: [{ Outputs: [] }] };
      return {};
    });
    ccSend
      .mockRejectedValueOnce(Object.assign(new Error('try again'), { name: 'ServiceUnavailableException' }))
      .mockResolvedValueOnce(model({ Arn: 'first' }))
      .mockResolvedValueOnce(model({ Arn: 'second' }));
    const p = provider();
    expect(await p.resolveAttribute('Q', 'AWS::SQS::Queue', QUEUE_URL, 'Arn')).toEqual({
      reason: expect.stringMatching(/ServiceUnavailableException/),
    });
    // Not cached: the next ask retries.
    expect(await p.resolveAttribute('Q', 'AWS::SQS::Queue', QUEUE_URL, 'Arn')).toEqual({
      value: 'first',
    });
    expect(await p.resolveAttribute('Q', 'AWS::SQS::Queue', QUEUE_URL, 'Arn')).toEqual({
      value: 'first',
    });
    expect(ccSend).toHaveBeenCalledTimes(2);
    await p.load('S', 'us-east-1');
    expect(await p.resolveAttribute('Q', 'AWS::SQS::Queue', QUEUE_URL, 'Arn')).toEqual({
      value: 'second',
    });
    expect(ccSend).toHaveBeenCalledTimes(3);
    // The type's schema is read once for the run.
    expect(cfnSend.mock.calls.filter((c) => (c[0] as { name: string }).name === 'DescribeType')).toHaveLength(1);
    p.dispose();
  });

  it('retries a failed DescribeType on the next ask instead of caching the failure', async () => {
    cfnSend
      .mockRejectedValueOnce(Object.assign(new Error('internal'), { name: 'InternalFailure' }))
      .mockResolvedValueOnce(describeType(['/properties/QueueUrl']));
    ccSend.mockResolvedValue(model({ Arn: QUEUE_ARN }));
    const p = provider();
    expect(await p.resolveAttribute('Q', 'AWS::SQS::Queue', QUEUE_URL, 'Arn')).toEqual({
      reason: expect.stringMatching(/DescribeType failed: .*InternalFailure/),
    });
    expect(await p.resolveAttribute('Q', 'AWS::SQS::Queue', QUEUE_URL, 'Arn')).toEqual({
      value: QUEUE_ARN,
    });
    expect(cfnSend).toHaveBeenCalledTimes(2);
    p.dispose();
  });

  it('caches a deterministic skip (no retry of a composite identifier)', async () => {
    cfnSend.mockResolvedValue(describeType(['/properties/A', '/properties/B']));
    const p = provider();
    await p.resolveAttribute('X', 'AWS::X::Y', 'x', 'Arn');
    await p.resolveAttribute('X', 'AWS::X::Y', 'x', 'Arn');
    expect(cfnSend).toHaveBeenCalledTimes(1);
    p.dispose();
  });

  it('rides out a throttled DescribeType / GetResource with backoff before failing', async () => {
    vi.useFakeTimers();
    try {
      const throttle = (name: string) => Object.assign(new Error('Rate exceeded'), { name });
      cfnSend
        .mockRejectedValueOnce(throttle('Throttling'))
        .mockRejectedValueOnce(throttle('Throttling'))
        .mockResolvedValueOnce(describeType(['/properties/QueueUrl']));
      ccSend
        .mockRejectedValueOnce(throttle('ThrottlingException'))
        .mockResolvedValueOnce(model({ Arn: QUEUE_ARN }));
      const p = provider();
      const read = p.resolveAttribute('Q', 'AWS::SQS::Queue', QUEUE_URL, 'Arn');
      await vi.runAllTimersAsync();
      expect(await read).toEqual({ value: QUEUE_ARN });
      expect(cfnSend).toHaveBeenCalledTimes(3);
      expect(ccSend).toHaveBeenCalledTimes(2);
      p.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails with the throttle as the cause once the backoff is exhausted', async () => {
    vi.useFakeTimers();
    try {
      cfnSend.mockRejectedValue(Object.assign(new Error('Rate exceeded'), { name: 'Throttling' }));
      const p = provider();
      const read = p.resolveAttribute('Q', 'AWS::SQS::Queue', QUEUE_URL, 'Arn');
      await vi.runAllTimersAsync();
      expect(await read).toEqual({
        reason: expect.stringMatching(/DescribeType failed: .*Throttling/),
      });
      // The first attempt plus one per backoff step.
      expect(cfnSend).toHaveBeenCalledTimes(6);
      p.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not retry an error that is not a throttle', async () => {
    cfnSend.mockResolvedValue(describeType(['/properties/QueueUrl']));
    ccSend.mockRejectedValueOnce(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }));
    const p = provider();
    expect(await p.resolveAttribute('Q', 'AWS::SQS::Queue', QUEUE_URL, 'Arn')).toEqual({
      reason: expect.stringMatching(/AccessDeniedException/),
    });
    expect(ccSend).toHaveBeenCalledTimes(1);
    p.dispose();
  });

  it('throws on use after dispose()', async () => {
    const p = provider();
    p.dispose();
    await expect(p.resolveAttribute('Q', 'AWS::SQS::Queue', QUEUE_URL, 'Arn')).rejects.toThrow(
      /after dispose/
    );
  });
});

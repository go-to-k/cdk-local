import { describe, it, expect } from 'vite-plus/test';
import {
  PARTITION_TABLE,
  derivePartitionAndUrlSuffix,
  derivePseudoParametersFromRegion,
  tryResolveImageFnJoin,
} from '../../../src/local/intrinsic-image.js';
import type { TemplateResource } from '../../../src/types/resource.js';
import * as ecsTaskResolver from '../../../src/local/ecs-task-resolver.js';

const shout = (region: string): string => region.toUpperCase();

describe('one partition authority (issue #575, go-to-k/cdkd#1821)', () => {
  it('ecs-task-resolver re-exports the SAME symbols, not a second copy', () => {
    expect(ecsTaskResolver.PARTITION_TABLE).toBe(PARTITION_TABLE);
    expect(ecsTaskResolver.derivePartitionAndUrlSuffix).toBe(derivePartitionAndUrlSuffix);
  });

  it('both entry points agree for every row of the REAL table', () => {
    const probes = [
      ...PARTITION_TABLE.flatMap((row) => [`${row.regionPrefix}east-1`, `${row.regionPrefix}west-2`]),
      'us-east-1',
      'eu-west-2',
      'ap-northeast-1',
      'xy-somewhere-9',
    ];
    const disagreements = probes
      .map((region) => ({
        region,
        viaTable: derivePartitionAndUrlSuffix(region),
        viaPseudo: derivePseudoParametersFromRegion(region),
      }))
      .filter(
        ({ viaTable, viaPseudo }) =>
          viaPseudo?.partition !== viaTable.partition || viaPseudo?.urlSuffix !== viaTable.urlSuffix
      );
    expect(disagreements).toEqual([]);
    expect(probes.length).toBe(PARTITION_TABLE.length * 2 + 4);
  });

  it('both entry points agree for every row when the region is UPPER-CASE', () => {
    const disagreements = PARTITION_TABLE.map((row) => shout(`${row.regionPrefix}east-1`))
      .map((region) => ({
        region,
        viaTable: derivePartitionAndUrlSuffix(region),
        viaPseudo: derivePseudoParametersFromRegion(region),
      }))
      .filter(
        ({ viaTable, viaPseudo }) =>
          viaPseudo?.partition !== viaTable.partition || viaPseudo?.urlSuffix !== viaTable.urlSuffix
      );
    expect(disagreements).toEqual([]);
  });
});

describe('derivePseudoParametersFromRegion — all eight partitions', () => {
  const canonical: Array<{ region: string; partition: string; urlSuffix: string }> = [
    { region: 'us-east-1', partition: 'aws', urlSuffix: 'amazonaws.com' },
    { region: 'ap-northeast-1', partition: 'aws', urlSuffix: 'amazonaws.com' },
    { region: 'cn-north-1', partition: 'aws-cn', urlSuffix: 'amazonaws.com.cn' },
    { region: 'us-gov-west-1', partition: 'aws-us-gov', urlSuffix: 'amazonaws.com' },
    { region: 'us-iso-east-1', partition: 'aws-iso', urlSuffix: 'c2s.ic.gov' },
    { region: 'us-isob-east-1', partition: 'aws-iso-b', urlSuffix: 'sc2s.sgov.gov' },
    { region: 'us-isof-south-1', partition: 'aws-iso-f', urlSuffix: 'csp.hci.ic.gov' },
    { region: 'eu-isoe-west-1', partition: 'aws-iso-e', urlSuffix: 'cloud.adc-e.uk' },
    { region: 'eusc-de-east-1', partition: 'aws-eusc', urlSuffix: 'amazonaws.eu' },
  ];

  for (const { region, partition, urlSuffix } of canonical) {
    it(`resolves ${region} to ${partition} / ${urlSuffix}`, () => {
      expect(derivePseudoParametersFromRegion(region)).toEqual({ region, partition, urlSuffix });
    });
  }

  it('covers all eight partitions', () => {
    expect(new Set(canonical.map((r) => r.partition)).size).toBe(8);
  });

  it('exercises every row of the REAL table, so a future row forces a case here', () => {
    // The canonical list is hand-written on purpose: generated regions would test the
    // implementation against itself.
    const uncovered = PARTITION_TABLE.filter(
      (row) => !canonical.some((c) => c.region.startsWith(row.regionPrefix))
    ).map((row) => row.regionPrefix);
    expect(uncovered).toEqual([]);
  });

  it('falls back to the commercial partition for an unknown region', () => {
    expect(derivePseudoParametersFromRegion('xy-somewhere-9')).toEqual({
      region: 'xy-somewhere-9',
      partition: 'aws',
      urlSuffix: 'amazonaws.com',
    });
  });

  it('returns undefined for undefined / empty region', () => {
    expect(derivePseudoParametersFromRegion(undefined)).toBeUndefined();
    expect(derivePseudoParametersFromRegion('')).toBeUndefined();
  });

  it('passes accountId through when supplied, and omits the field otherwise', () => {
    expect(derivePseudoParametersFromRegion('eusc-de-east-1', '123456789012')).toEqual({
      accountId: '123456789012',
      region: 'eusc-de-east-1',
      partition: 'aws-eusc',
      urlSuffix: 'amazonaws.eu',
    });
    expect(derivePseudoParametersFromRegion('eusc-de-east-1')).not.toHaveProperty('accountId');
  });
});

describe('derivePseudoParametersFromRegion — case asymmetry is deliberate', () => {
  /**
   * The returned region stays verbatim: lower-casing it would change what ${AWS::Region}
   * substitutes.
   */
  it('resolves the right partition from an upper-case region', () => {
    expect(derivePseudoParametersFromRegion('CN-NORTH-1')).toEqual({
      region: 'CN-NORTH-1',
      partition: 'aws-cn',
      urlSuffix: 'amazonaws.com.cn',
    });
  });

  it('returns the region byte-identical to the input for every row of the REAL table', () => {
    const mangled = PARTITION_TABLE.map((row) => shout(`${row.regionPrefix}east-1`))
      .map((region) => ({ region, returned: derivePseudoParametersFromRegion(region)?.region }))
      .filter(({ region, returned }) => returned !== region);
    expect(mangled).toEqual([]);
  });

  it('a mixed-case region keeps its casing while still resolving non-commercially', () => {
    expect(derivePseudoParametersFromRegion('Us-IsoF-South-1')).toEqual({
      region: 'Us-IsoF-South-1',
      partition: 'aws-iso-f',
      urlSuffix: 'csp.hci.ic.gov',
    });
  });
});

/** Exact count, not > 0: an empty or shortened table still passes the toEqual([]) assertions here. */
describe('PARTITION_TABLE is non-empty (the floor under every [] assertion here)', () => {
  it('carries exactly the seven non-commercial partitions', () => {
    expect(PARTITION_TABLE.length).toBe(7);
    expect([...new Set(PARTITION_TABLE.map((r) => r.partition))].sort()).toEqual([
      'aws-cn',
      'aws-eusc',
      'aws-iso',
      'aws-iso-b',
      'aws-iso-e',
      'aws-iso-f',
      'aws-us-gov',
    ]);
    expect(PARTITION_TABLE.map((r) => r.partition)).not.toContain('aws');
  });
});

describe('region -> pseudo parameters -> ECR image URI (issue #575, go-to-k/cdkd#1821)', () => {
  const repoResources: Record<string, TemplateResource> = {
    Repo1: { Type: 'AWS::ECR::Repository', Properties: {} },
  };

  function canonicalFromEcrJoin(repoLogicalId: string, tagOrDigest: string): unknown {
    return {
      'Fn::Join': [
        '',
        [
          { 'Fn::Select': [4, { 'Fn::Split': [':', { 'Fn::GetAtt': [repoLogicalId, 'Arn'] }] }] },
          '.dkr.ecr.',
          { 'Fn::Select': [3, { 'Fn::Split': [':', { 'Fn::GetAtt': [repoLogicalId, 'Arn'] }] }] },
          '.',
          { Ref: 'AWS::URLSuffix' },
          '/',
          { Ref: repoLogicalId },
          `:${tagOrDigest}`,
        ],
      ],
    };
  }

  it.each([
    ['us-isof-south-1', 'csp.hci.ic.gov'],
    ['eu-isoe-west-1', 'cloud.adc-e.uk'],
    ['eusc-de-east-1', 'amazonaws.eu'],
    ['cn-north-1', 'amazonaws.com.cn'],
    ['us-east-1', 'amazonaws.com'],
  ])('builds the %s ECR host from the derived suffix (%s)', (region, expectedSuffix) => {
    const pseudoParameters = derivePseudoParametersFromRegion(region);
    expect(pseudoParameters, 'the region must resolve at all').toBeDefined();

    const result = tryResolveImageFnJoin(canonicalFromEcrJoin('Repo1', 'latest'), repoResources, {
      pseudoParameters,
      stateResources: {
        Repo1: {
          physicalId: 'my-repo-name',
          resourceType: 'AWS::ECR::Repository',
          properties: {},
          attributes: {
            Arn: `arn:${pseudoParameters!.partition}:ecr:${region}:111111111111:repository/my-repo-name`,
          },
          dependencies: [],
        },
      },
    });

    expect(result).toEqual({
      kind: 'resolved',
      uri: `111111111111.dkr.ecr.${region}.${expectedSuffix}/my-repo-name:latest`,
    });
  });

  it('would have produced a non-existent host before the table was completed', () => {
    for (const region of ['us-isof-south-1', 'eu-isoe-west-1', 'eusc-de-east-1']) {
      expect(derivePseudoParametersFromRegion(region)!.urlSuffix).not.toBe('amazonaws.com');
    }
  });
});

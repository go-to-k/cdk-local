import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  describeS3OriginDomain,
  extractKvsAssociations,
  pickBucketLogicalIdFromOrigin,
  pickFunctionLogicalIdFromArn,
  pickFunctionUrlLogicalIdFromOrigin,
  pickKvsLogicalIdFromArn,
  pickLambdaEdgeFunctionLogicalId,
  pickTargetFunctionLogicalId,
  pickWebFunctionEndpointLogicalIdFromOrigin,
  resolveBucketDeploymentDirs,
  resolveCloudFrontDistribution,
} from '../../../src/local/cloudfront-resolver.js';
import { serveFromStaticOrigin } from '../../../src/local/cloudfront-static-origin.js';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { getLogger } from '../../../src/utils/logger.js';

let outDir: string;

beforeEach(() => {
  outDir = mkdtempSync(join(tmpdir(), 'cdkl-cf-resolver-'));
});
afterEach(() => {
  rmSync(outDir, { recursive: true, force: true });
});

/** Build a StackInfo backed by an on-disk asset manifest + staged asset dir. */
function buildStack(template: CloudFormationTemplate, assetHash?: string): StackInfo {
  const assetManifestPath = join(outDir, 'Stack.assets.json');
  const files: Record<string, unknown> = {};
  if (assetHash) {
    const assetPath = `asset.${assetHash}`;
    mkdirSync(join(outDir, assetPath), { recursive: true });
    writeFileSync(join(outDir, assetPath, 'index.html'), '<h1>root</h1>');
    files[assetHash] = {
      displayName: 'Site',
      source: { path: assetPath, packaging: 'zip' },
      destinations: { current: { bucketName: 'b', objectKey: `${assetHash}.zip` } },
    };
  }
  writeFileSync(assetManifestPath, JSON.stringify({ version: '1', files, dockerImages: {} }));
  return {
    stackName: 'Stack',
    displayName: 'Stack',
    artifactId: 'Stack',
    template,
    assetManifestPath,
    dependencyNames: [],
  };
}

const HASH = 'a'.repeat(64);

function s3DistributionTemplate(): CloudFormationTemplate {
  return {
    Resources: {
      SiteBucket: { Type: 'AWS::S3::Bucket', Properties: {} },
      RewriteFn: {
        Type: 'AWS::CloudFront::Function',
        Properties: {
          FunctionCode:
            "function handler(event){var r=event.request; if(r.uri.endsWith('/')) r.uri+='index.html'; return r;}",
          FunctionConfig: { Runtime: 'cloudfront-js-2.0', Comment: 'c' },
        },
      },
      Deploy: {
        Type: 'Custom::CDKBucketDeployment',
        Properties: {
          DestinationBucketName: { Ref: 'SiteBucket' },
          SourceObjectKeys: [`${HASH}.zip`],
        },
      },
      Dist: {
        Type: 'AWS::CloudFront::Distribution',
        Properties: {
          DistributionConfig: {
            DefaultRootObject: 'index.html',
            Origins: [
              {
                Id: 'origin1',
                DomainName: { 'Fn::GetAtt': ['SiteBucket', 'RegionalDomainName'] },
                S3OriginConfig: { OriginAccessIdentity: '' },
              },
            ],
            DefaultCacheBehavior: {
              TargetOriginId: 'origin1',
              ViewerProtocolPolicy: 'redirect-to-https',
              FunctionAssociations: [
                { EventType: 'viewer-request', FunctionARN: { 'Fn::GetAtt': ['RewriteFn', 'FunctionARN'] } },
              ],
            },
            CustomErrorResponses: [{ ErrorCode: 403, ResponseCode: 200, ResponsePagePath: '/index.html' }],
          },
        },
      },
    },
  };
}

describe('resolveCloudFrontDistribution — S3 origin happy path', () => {
  it('resolves behaviors, the viewer-request function, the S3 origin dir, and custom errors', () => {
    const stack = buildStack(s3DistributionTemplate(), HASH);
    const resolved = resolveCloudFrontDistribution({ stack, logicalId: 'Dist' });

    expect(resolved.defaultRootObject).toBe('index.html');
    expect(resolved.behaviors).toHaveLength(1);
    const def = resolved.behaviors[0]!;
    expect(def.pathPattern).toBeUndefined();
    expect(def.targetOriginId).toBe('origin1');
    expect(def.viewerProtocolPolicy).toBe('redirect-to-https');
    expect(def.viewerRequest?.logicalId).toBe('RewriteFn');
    expect(def.viewerResponse).toBeUndefined();
    expect(def.lambdaEdge).toBeUndefined();

    const origin = resolved.origins.get('origin1');
    expect(origin?.kind).toBe('s3');
    if (origin?.kind === 's3') {
      expect(origin.localDirs).toHaveLength(1);
      expect(origin.localDirs[0]).toContain(`asset.${HASH}`);
    }

    expect(resolved.customErrorResponses).toEqual([
      { errorCode: 403, responseCode: 200, responsePagePath: '/index.html' },
    ]);
  });
});

describe('resolveCloudFrontDistribution — unresolved + custom origins', () => {
  it('marks an S3 origin with no BucketDeployment as s3-unresolved', () => {
    const template = s3DistributionTemplate();
    delete (template.Resources as Record<string, unknown>)['Deploy'];
    const stack = buildStack(template, HASH);
    const resolved = resolveCloudFrontDistribution({ stack, logicalId: 'Dist' });
    const origin = resolved.origins.get('origin1');
    expect(origin?.kind).toBe('s3-unresolved');
  });

  it('honors an --origin override even when resolution would succeed', () => {
    const stack = buildStack(s3DistributionTemplate(), HASH);
    const overrideDir = mkdtempSync(join(tmpdir(), 'cdkl-cf-override-'));
    try {
      const resolved = resolveCloudFrontDistribution({
        stack,
        logicalId: 'Dist',
        originOverrides: new Map([['origin1', overrideDir]]),
      });
      const origin = resolved.origins.get('origin1');
      expect(origin?.kind).toBe('s3');
      if (origin?.kind === 's3') expect(origin.localDirs[0]).toBe(overrideDir);
      // The user's own directory: its links are served, not contained (#745).
      expect(origin?.kind === 's3' && origin.fromAssembly).toBeUndefined();
    } finally {
      rmSync(overrideDir, { recursive: true, force: true });
    }
  });

  it('classifies a non-S3 origin as custom', () => {
    const template: CloudFormationTemplate = {
      Resources: {
        Dist: {
          Type: 'AWS::CloudFront::Distribution',
          Properties: {
            DistributionConfig: {
              Origins: [
                {
                  Id: 'api',
                  DomainName: 'api.example.com',
                  CustomOriginConfig: { OriginProtocolPolicy: 'https-only' },
                },
              ],
              DefaultCacheBehavior: { TargetOriginId: 'api' },
            },
          },
        },
      },
    };
    const stack = buildStack(template);
    const resolved = resolveCloudFrontDistribution({ stack, logicalId: 'Dist' });
    const origin = resolved.origins.get('api');
    expect(origin?.kind).toBe('custom');
    if (origin?.kind === 'custom') expect(origin.domainName).toBe('api.example.com');
  });

  it('pickLambdaEdgeFunctionLogicalId resolves a Version ref, a direct ref, and rejects the unresolvable', () => {
    const template: CloudFormationTemplate = {
      Resources: {
        Fn: { Type: 'AWS::Lambda::Function', Properties: {} },
        Ver: { Type: 'AWS::Lambda::Version', Properties: { FunctionName: { Ref: 'Fn' } } },
        Bucket: { Type: 'AWS::S3::Bucket', Properties: {} },
      },
    };
    // Ref to a Version -> its FunctionName -> the function.
    expect(pickLambdaEdgeFunctionLogicalId({ Ref: 'Ver' }, template)).toBe('Fn');
    // A direct (unqualified) function ref.
    expect(pickLambdaEdgeFunctionLogicalId({ Ref: 'Fn' }, template)).toBe('Fn');
    // GetAtt form on the Version.
    expect(pickLambdaEdgeFunctionLogicalId({ 'Fn::GetAtt': ['Ver', 'FunctionArn'] }, template)).toBe('Fn');
    // A literal ARN string (imported / cross-region EdgeFunction) is unresolvable.
    expect(pickLambdaEdgeFunctionLogicalId('arn:aws:lambda:us-east-1:1:function:x:1', template)).toBeUndefined();
    // A ref to a non-function / non-version resource.
    expect(pickLambdaEdgeFunctionLogicalId({ Ref: 'Bucket' }, template)).toBeUndefined();
  });

  it('resolves a Lambda@Edge association through its Version to the backing function', () => {
    const template = s3DistributionTemplate();
    template.Resources!['EdgeFn'] = { Type: 'AWS::Lambda::Function', Properties: {} };
    template.Resources!['EdgeFnVersion'] = {
      Type: 'AWS::Lambda::Version',
      Properties: { FunctionName: { Ref: 'EdgeFn' } },
    };
    const dc = (template.Resources!['Dist']!.Properties as Record<string, Record<string, unknown>>)[
      'DistributionConfig'
    ]!;
    (dc['DefaultCacheBehavior'] as Record<string, unknown>)['LambdaFunctionAssociations'] = [
      { EventType: 'origin-request', LambdaFunctionARN: { Ref: 'EdgeFnVersion' }, IncludeBody: true },
    ];
    const stack = buildStack(template, HASH);
    const resolved = resolveCloudFrontDistribution({ stack, logicalId: 'Dist' });
    expect(resolved.behaviors[0]!.lambdaEdge?.originRequest).toEqual({
      functionLogicalId: 'EdgeFn',
      includeBody: true,
    });
  });

  it('resolves multiple event-type slots and warn-skips an unresolvable association', () => {
    const template = s3DistributionTemplate();
    template.Resources!['EdgeFn'] = { Type: 'AWS::Lambda::Function', Properties: {} };
    template.Resources!['EdgeFnVersion'] = {
      Type: 'AWS::Lambda::Version',
      Properties: { FunctionName: { Ref: 'EdgeFn' } },
    };
    const dc = (template.Resources!['Dist']!.Properties as Record<string, Record<string, unknown>>)[
      'DistributionConfig'
    ]!;
    (dc['DefaultCacheBehavior'] as Record<string, unknown>)['LambdaFunctionAssociations'] = [
      { EventType: 'viewer-request', LambdaFunctionARN: { Ref: 'EdgeFnVersion' } },
      { EventType: 'viewer-response', LambdaFunctionARN: { Ref: 'EdgeFnVersion' } },
      // Unresolvable (literal ARN) -> warn-skipped, siblings still resolve.
      { EventType: 'origin-request', LambdaFunctionARN: 'arn:aws:lambda:us-east-1:1:function:x:1' },
    ];
    const stack = buildStack(template, HASH);
    const edge = resolveCloudFrontDistribution({ stack, logicalId: 'Dist' }).behaviors[0]!.lambdaEdge;
    expect(edge?.viewerRequest?.functionLogicalId).toBe('EdgeFn');
    expect(edge?.viewerResponse?.functionLogicalId).toBe('EdgeFn');
    expect(edge?.originRequest).toBeUndefined();
  });

  it('resolves CacheBehaviors[] in declared order after the default', () => {
    const template = s3DistributionTemplate();
    const dc = (template.Resources!['Dist']!.Properties as Record<string, Record<string, unknown>>)[
      'DistributionConfig'
    ]!;
    dc['CacheBehaviors'] = [{ PathPattern: '/api/*', TargetOriginId: 'origin1' }];
    const stack = buildStack(template, HASH);
    const resolved = resolveCloudFrontDistribution({ stack, logicalId: 'Dist' });
    expect(resolved.behaviors.map((b) => b.pathPattern)).toEqual([undefined, '/api/*']);
  });

  it('skips a CacheBehaviors[] entry with a non-literal PathPattern (no silent catch-all)', () => {
    const template = s3DistributionTemplate();
    const dc = (template.Resources!['Dist']!.Properties as Record<string, Record<string, unknown>>)[
      'DistributionConfig'
    ]!;
    // An intrinsic / missing PathPattern would default to '*' and shadow the
    // default behavior; it must be skipped instead.
    dc['CacheBehaviors'] = [{ PathPattern: { Ref: 'Something' }, TargetOriginId: 'origin1' }];
    const stack = buildStack(template, HASH);
    const resolved = resolveCloudFrontDistribution({ stack, logicalId: 'Dist' });
    expect(resolved.behaviors.map((b) => b.pathPattern)).toEqual([undefined]);
  });

  // go-to-k/cdk-local#1010: the skipped behavior's requests reach the default
  // behavior, so its own guards do not run on them; the warning says so.
  it('names a skipped behavior and every guard it loses', () => {
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
    const template = s3DistributionTemplate();
    const dc = (template.Resources!['Dist']!.Properties as Record<string, Record<string, unknown>>)[
      'DistributionConfig'
    ]!;
    dc['CacheBehaviors'] = [
      { PathPattern: '/ok/*', TargetOriginId: 'origin1' },
      {
        PathPattern: { 'Fn::Join': ['', ['/', { Ref: 'Prefix' }, '/*']] },
        TargetOriginId: 'origin1',
        FunctionAssociations: [
          { EventType: 'viewer-request', FunctionARN: { 'Fn::GetAtt': ['RewriteFn', 'FunctionARN'] } },
        ],
        LambdaFunctionAssociations: [
          { EventType: 'origin-request', LambdaFunctionARN: { Ref: 'EdgeVersion' } },
        ],
      },
    ];
    const stack = buildStack(template, HASH);
    resolveCloudFrontDistribution({ stack, logicalId: 'Dist' });
    const messages = warn.mock.calls.map((c) => String(c[0]));
    warn.mockRestore();
    const skipped = messages.find((m) => m.includes('no literal PathPattern'));
    expect(skipped).toMatch(
      /Distribution Dist: CacheBehaviors\[1\] \(TargetOriginId origin1\) has no literal PathPattern.*served by the default behavior instead, WITHOUT this behavior's CloudFront Function viewer-request, Lambda@Edge origin-request\./
    );
  });

  it('warns for a function association it cannot run instead of dropping it silently', () => {
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
    const template = s3DistributionTemplate();
    const dc = (template.Resources!['Dist']!.Properties as Record<string, Record<string, unknown>>)[
      'DistributionConfig'
    ]!;
    (dc['DefaultCacheBehavior'] as Record<string, unknown>)['FunctionAssociations'] = [
      { EventType: { Ref: 'Evt' }, FunctionARN: { 'Fn::GetAtt': ['RewriteFn', 'FunctionARN'] } },
      { EventType: 'viewer-request', FunctionARN: { 'Fn::GetAtt': ['NotAFunction', 'FunctionARN'] } },
    ];
    const stack = buildStack(template, HASH);
    const resolved = resolveCloudFrontDistribution({ stack, logicalId: 'Dist' });
    const messages = warn.mock.calls.map((c) => String(c[0]));
    warn.mockRestore();
    expect(resolved.behaviors[0]?.viewerRequest).toBeUndefined();
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/CloudFront Function RewriteFn has EventType \(not a literal\).*it will not run/),
        expect.stringMatching(/names NotAFunction, which is not an AWS::CloudFront::Function in the template; it will not run/),
      ])
    );
  });

  it('warns for a Lambda@Edge association with a non-literal EventType', () => {
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
    const template = s3DistributionTemplate();
    template.Resources!['EdgeFn'] = { Type: 'AWS::Lambda::Function', Properties: {} };
    const dc = (template.Resources!['Dist']!.Properties as Record<string, Record<string, unknown>>)[
      'DistributionConfig'
    ]!;
    (dc['DefaultCacheBehavior'] as Record<string, unknown>)['LambdaFunctionAssociations'] = [
      { EventType: { Ref: 'Evt' }, LambdaFunctionARN: { Ref: 'EdgeFn' } },
    ];
    const resolved = resolveCloudFrontDistribution({ stack: buildStack(template, HASH), logicalId: 'Dist' });
    const messages = warn.mock.calls.map((c) => String(c[0]));
    warn.mockRestore();
    expect(resolved.behaviors[0]?.lambdaEdge).toBeUndefined();
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/Lambda@Edge function EdgeFn has EventType \(not a literal\).*it will not run/),
      ])
    );
  });

  it('throws on a distribution with no DistributionConfig', () => {
    const template: CloudFormationTemplate = {
      Resources: { Dist: { Type: 'AWS::CloudFront::Distribution', Properties: {} } },
    };
    const stack = buildStack(template);
    expect(() => resolveCloudFrontDistribution({ stack, logicalId: 'Dist' })).toThrow(
      /has no DistributionConfig/
    );
  });
});

/** A distribution whose default origin is a Lambda Function URL origin. */
function functionUrlDistributionTemplate(
  targetFunctionArn: unknown = { Ref: 'Handler' }
): CloudFormationTemplate {
  return {
    Resources: {
      Handler: {
        Type: 'AWS::Lambda::Function',
        Properties: { Runtime: 'nodejs20.x', Handler: 'index.handler', Code: { ZipFile: 'x' } },
      },
      HandlerUrl: {
        Type: 'AWS::Lambda::Url',
        Properties: { TargetFunctionArn: targetFunctionArn, AuthType: 'NONE' },
      },
      Dist: {
        Type: 'AWS::CloudFront::Distribution',
        Properties: {
          DistributionConfig: {
            Origins: [
              {
                Id: 'lambda',
                // origins.FunctionUrlOrigin: strip scheme + trailing slash off
                // {Fn::GetAtt: [HandlerUrl, 'FunctionUrl']}.
                DomainName: {
                  'Fn::Select': [
                    2,
                    { 'Fn::Split': ['/', { 'Fn::GetAtt': ['HandlerUrl', 'FunctionUrl'] }] },
                  ],
                },
                CustomOriginConfig: { OriginProtocolPolicy: 'https-only' },
              },
            ],
            DefaultCacheBehavior: { TargetOriginId: 'lambda' },
          },
        },
      },
    },
  };
}

describe('resolveCloudFrontDistribution — Lambda Function URL origin', () => {
  it('resolves a FunctionUrlOrigin to lambda-url (Ref TargetFunctionArn)', () => {
    const stack = buildStack(functionUrlDistributionTemplate({ Ref: 'Handler' }));
    const resolved = resolveCloudFrontDistribution({ stack, logicalId: 'Dist' });
    const origin = resolved.origins.get('lambda');
    expect(origin?.kind).toBe('lambda-url');
    if (origin?.kind === 'lambda-url') {
      expect(origin.functionLogicalId).toBe('Handler');
      expect(origin.functionUrlLogicalId).toBe('HandlerUrl');
    }
  });

  it('resolves a FunctionUrlOrigin to lambda-url (Fn::GetAtt Arn TargetFunctionArn)', () => {
    const stack = buildStack(
      functionUrlDistributionTemplate({ 'Fn::GetAtt': ['Handler', 'Arn'] })
    );
    const resolved = resolveCloudFrontDistribution({ stack, logicalId: 'Dist' });
    const origin = resolved.origins.get('lambda');
    expect(origin?.kind).toBe('lambda-url');
    if (origin?.kind === 'lambda-url') expect(origin.functionLogicalId).toBe('Handler');
  });

  it('falls back to custom when the AWS::Lambda::Url resource is absent', () => {
    const template = functionUrlDistributionTemplate();
    delete (template.Resources as Record<string, unknown>)['HandlerUrl'];
    const stack = buildStack(template);
    const resolved = resolveCloudFrontDistribution({ stack, logicalId: 'Dist' });
    expect(resolved.origins.get('lambda')?.kind).toBe('custom');
  });

  it('falls back to custom when TargetFunctionArn does not resolve to a Lambda function', () => {
    const template = functionUrlDistributionTemplate({ Ref: 'Handler' });
    // Make the referenced resource a non-Lambda.
    (template.Resources as Record<string, { Type: string }>)['Handler']!.Type = 'AWS::SNS::Topic';
    const stack = buildStack(template);
    const resolved = resolveCloudFrontDistribution({ stack, logicalId: 'Dist' });
    expect(resolved.origins.get('lambda')?.kind).toBe('custom');
  });
});

/** A distribution whose default origin is an HttpOrigin on a Web Function endpoint's DomainName. */
function webFunctionDistributionTemplate(
  customOriginConfig: Record<string, unknown> = { OriginProtocolPolicy: 'https-only' },
  endpointType = 'AWS::Lambda::WebFunctionEndpoint',
  authType: unknown = 'ApplicationManaged',
  signingBehavior: string | null = 'always-amz-auth'
): CloudFormationTemplate {
  return {
    Resources: {
      WebFn: { Type: 'AWS::Lambda::WebFunction', Properties: { FunctionName: 'web' } },
      Endpoint: {
        Type: endpointType,
        Properties: { FunctionName: { Ref: 'WebFn' }, RevisionWeights: [], AuthType: authType },
      },
      Oac: {
        Type: 'AWS::CloudFront::OriginAccessControl',
        Properties: {
          OriginAccessControlConfig: {
            Name: 'oac',
            OriginAccessControlOriginType: 'lambda',
            SigningBehavior: signingBehavior,
            SigningProtocol: 'sigv4',
          },
        },
      },
      Dist: {
        Type: 'AWS::CloudFront::Distribution',
        Properties: {
          DistributionConfig: {
            Origins: [
              {
                Id: 'web',
                DomainName: { 'Fn::GetAtt': ['Endpoint', 'DomainName'] },
                ...(signingBehavior !== null && {
                  OriginAccessControlId: { 'Fn::GetAtt': ['Oac', 'Id'] },
                }),
                CustomOriginConfig: customOriginConfig,
              },
            ],
            DefaultCacheBehavior: { TargetOriginId: 'web' },
          },
        },
      },
    },
  };
}

describe('resolveCloudFrontDistribution — Lambda Web Function endpoint origin', () => {
  it('resolves an HttpOrigin on the endpoint DomainName to web-function', () => {
    const stack = buildStack(webFunctionDistributionTemplate());
    const resolved = resolveCloudFrontDistribution({ stack, logicalId: 'Dist' });
    expect(resolved.origins.get('web')).toEqual({
      kind: 'web-function',
      originId: 'web',
      endpointLogicalId: 'Endpoint',
    });
  });

  it('carries a literal OriginReadTimeout', () => {
    const stack = buildStack(
      webFunctionDistributionTemplate({ OriginProtocolPolicy: 'https-only', OriginReadTimeout: 90 })
    );
    const origin = resolveCloudFrontDistribution({ stack, logicalId: 'Dist' }).origins.get('web');
    expect(origin).toEqual({
      kind: 'web-function',
      originId: 'web',
      endpointLogicalId: 'Endpoint',
      readTimeoutSeconds: 90,
    });
  });

  it('drops a non-literal or non-positive OriginReadTimeout', () => {
    for (const value of [{ Ref: 'Timeout' }, 0, -1, '30']) {
      const stack = buildStack(
        webFunctionDistributionTemplate({ OriginProtocolPolicy: 'https-only', OriginReadTimeout: value })
      );
      const origin = resolveCloudFrontDistribution({ stack, logicalId: 'Dist' }).origins.get('web');
      expect(origin).toEqual({ kind: 'web-function', originId: 'web', endpointLogicalId: 'Endpoint' });
    }
  });

  it.each([
    ['IamAuth behind an always-amz-auth OAC', 'IamAuth', 'always-amz-auth', undefined],
    ['IamAuth with no OAC', 'IamAuth', null, 'deny'],
    ['IamAuth behind an OAC that signs always (unsupported for web origins)', 'IamAuth', 'always', 'deny'],
    ['IamAuth behind a never OAC', 'IamAuth', 'never', 'deny'],
    ['a non-literal AuthType with no OAC', { Ref: 'Auth' }, null, 'deny'],
    ['ApplicationManaged with no OAC', 'ApplicationManaged', null, undefined],
  ] as const)('%s', (_name, authType, signing, expected) => {
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
    const stack = buildStack(
      webFunctionDistributionTemplate(undefined, undefined, authType, signing)
    );
    const origin = resolveCloudFrontDistribution({ stack, logicalId: 'Dist' }).origins.get('web');
    expect(origin?.kind === 'web-function' ? origin.iamAuth : 'not-web').toBe(expected);
    const lines = warn.mock.calls.map((c) => String(c[0])).join('\n');
    if (expected === 'deny') expect(lines).toContain('Origin web: Web Function endpoint Endpoint requires IAM auth');
    warn.mockRestore();
  });

  it('serves an IamAuth origin behind an imported OAC, warning that it assumes always-amz-auth', () => {
    const t = webFunctionDistributionTemplate(undefined, undefined, 'IamAuth');
    const dc = t.Resources!['Dist']!.Properties!['DistributionConfig'] as Record<string, unknown>;
    (dc['Origins'] as Record<string, unknown>[])[0]!['OriginAccessControlId'] = 'E2IMPORTED';
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
    const origin = resolveCloudFrontDistribution({ stack: buildStack(t), logicalId: 'Dist' }).origins.get('web');
    expect(origin?.kind === 'web-function' && origin.iamAuth).toBeFalsy();
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain('assumes it signs (always-amz-auth)');
    warn.mockRestore();
  });

  it('stays custom when the DomainName GetAtt names a resource of another type', () => {
    const stack = buildStack(
      webFunctionDistributionTemplate(undefined, 'AWS::ElasticLoadBalancingV2::LoadBalancer')
    );
    const resolved = resolveCloudFrontDistribution({ stack, logicalId: 'Dist' });
    expect(resolved.origins.get('web')?.kind).toBe('custom');
  });

  it('pickWebFunctionEndpointLogicalIdFromOrigin reads only GetAtt DomainName on an endpoint', () => {
    const template = webFunctionDistributionTemplate();
    expect(
      pickWebFunctionEndpointLogicalIdFromOrigin(
        { 'Fn::GetAtt': ['Endpoint', 'DomainName'] },
        template
      )
    ).toBe('Endpoint');
    for (const value of [
      { 'Fn::GetAtt': ['Endpoint', 'EndpointArn'] },
      { 'Fn::GetAtt': ['Missing', 'DomainName'] },
      { 'Fn::GetAtt': ['WebFn', 'DomainName'] },
      { Ref: 'Endpoint' },
      'abc.lambda-url.us-east-1.on.aws',
    ]) {
      expect(pickWebFunctionEndpointLogicalIdFromOrigin(value, template)).toBeUndefined();
    }
  });
});

describe('resolveCloudFrontDistribution — ResponseHeadersPolicy CORS', () => {
  /** S3 template whose behavior(s) reference an RHP carrying a CORS block. */
  function corsTemplate(opts?: {
    perPathPolicy?: boolean;
    managedPolicyLiteral?: boolean;
  }): CloudFormationTemplate {
    const template = s3DistributionTemplate();
    const resources = template.Resources as Record<string, unknown>;
    resources['Rhp'] = {
      Type: 'AWS::CloudFront::ResponseHeadersPolicy',
      Properties: {
        ResponseHeadersPolicyConfig: {
          CorsConfig: {
            AccessControlAllowCredentials: false,
            AccessControlAllowHeaders: { Items: ['*', 'Authorization'] },
            AccessControlAllowMethods: { Items: ['POST'] },
            AccessControlAllowOrigins: { Items: ['http://127.0.0.1:5050'] },
            OriginOverride: true,
          },
        },
      },
    };
    const dc = (resources['Dist'] as { Properties: { DistributionConfig: Record<string, unknown> } })
      .Properties.DistributionConfig;
    const policyValue = opts?.managedPolicyLiteral
      ? '60669652-455b-4ae9-85a4-c4c02393f86c'
      : { Ref: 'Rhp' };
    if (opts?.perPathPolicy) {
      dc['CacheBehaviors'] = [
        { PathPattern: '/api/*', TargetOriginId: 'origin1', ResponseHeadersPolicyId: policyValue },
      ];
    } else {
      (dc['DefaultCacheBehavior'] as Record<string, unknown>)['ResponseHeadersPolicyId'] =
        policyValue;
    }
    return template;
  }

  it('resolves the default behavior CORS from its ResponseHeadersPolicy', () => {
    const stack = buildStack(corsTemplate(), HASH);
    const resolved = resolveCloudFrontDistribution({ stack, logicalId: 'Dist' });
    const cors = resolved.behaviors[0]!.cors;
    expect(cors).toBeDefined();
    expect(cors!.AllowOrigins).toEqual(['http://127.0.0.1:5050']);
    expect(cors!.AllowMethods).toEqual(['POST']);
    expect(cors!.AllowHeaders).toEqual(['*', 'Authorization']);
    expect(cors!.AllowCredentials).toBe(false);
  });

  it('resolves CORS per CacheBehaviors[] entry (path-specific policy)', () => {
    const stack = buildStack(corsTemplate({ perPathPolicy: true }), HASH);
    const resolved = resolveCloudFrontDistribution({ stack, logicalId: 'Dist' });
    expect(resolved.behaviors[0]!.cors).toBeUndefined(); // default behavior: no policy
    const apiBehavior = resolved.behaviors.find((b) => b.pathPattern === '/api/*');
    expect(apiBehavior?.cors?.AllowOrigins).toEqual(['http://127.0.0.1:5050']);
  });

  it('leaves cors undefined for an AWS-managed policy id literal (not fetchable)', () => {
    const stack = buildStack(corsTemplate({ managedPolicyLiteral: true }), HASH);
    const resolved = resolveCloudFrontDistribution({ stack, logicalId: 'Dist' });
    expect(resolved.behaviors[0]!.cors).toBeUndefined();
  });

  it('leaves cors undefined when the behavior has no ResponseHeadersPolicy', () => {
    const stack = buildStack(s3DistributionTemplate(), HASH);
    const resolved = resolveCloudFrontDistribution({ stack, logicalId: 'Dist' });
    expect(resolved.behaviors[0]!.cors).toBeUndefined();
  });

  it('resolves the same policy security headers alongside its CORS', () => {
    const template = corsTemplate();
    const rhp = (template.Resources as Record<string, { Properties: Record<string, unknown> }>)[
      'Rhp'
    ]!;
    (rhp.Properties['ResponseHeadersPolicyConfig'] as Record<string, unknown>)[
      'SecurityHeadersConfig'
    ] = { FrameOptions: { FrameOption: 'DENY', Override: true } };
    const resolved = resolveCloudFrontDistribution({ stack: buildStack(template, HASH), logicalId: 'Dist' });
    expect(resolved.behaviors[0]!.cors).toBeDefined();
    expect(resolved.behaviors[0]!.responseHeaders).toEqual({
      remove: [],
      skipped: [],
      set: [{ name: 'x-frame-options', value: 'DENY', override: true }],
    });
  });

  it('leaves responseHeaders undefined for a CORS-only policy', () => {
    const stack = buildStack(corsTemplate(), HASH);
    const resolved = resolveCloudFrontDistribution({ stack, logicalId: 'Dist' });
    expect(resolved.behaviors[0]!.responseHeaders).toBeUndefined();
  });
});

describe('intrinsic helpers', () => {
  it('pickFunctionLogicalIdFromArn unwraps Fn::GetAtt', () => {
    expect(pickFunctionLogicalIdFromArn({ 'Fn::GetAtt': ['Fn', 'FunctionARN'] })).toBe('Fn');
    expect(pickFunctionLogicalIdFromArn('literal')).toBeUndefined();
  });

  it('pickFunctionUrlLogicalIdFromOrigin unwraps the FunctionUrlOrigin domain shape', () => {
    const domain = {
      'Fn::Select': [2, { 'Fn::Split': ['/', { 'Fn::GetAtt': ['U', 'FunctionUrl'] }] }],
    };
    expect(pickFunctionUrlLogicalIdFromOrigin(domain)).toBe('U');
    // Wrong select index (not 2).
    expect(
      pickFunctionUrlLogicalIdFromOrigin({
        'Fn::Select': [1, { 'Fn::Split': ['/', { 'Fn::GetAtt': ['U', 'FunctionUrl'] }] }],
      })
    ).toBeUndefined();
    // Wrong attribute (a RegionalDomainName S3 origin must not match).
    expect(
      pickFunctionUrlLogicalIdFromOrigin({
        'Fn::Select': [2, { 'Fn::Split': ['/', { 'Fn::GetAtt': ['U', 'DomainName'] }] }],
      })
    ).toBeUndefined();
    expect(pickFunctionUrlLogicalIdFromOrigin('literal.example.com')).toBeUndefined();
  });

  it('pickTargetFunctionLogicalId unwraps Ref and Fn::GetAtt Arn', () => {
    expect(pickTargetFunctionLogicalId({ Ref: 'Handler' })).toBe('Handler');
    expect(pickTargetFunctionLogicalId({ 'Fn::GetAtt': ['Handler', 'Arn'] })).toBe('Handler');
    expect(pickTargetFunctionLogicalId('arn:literal')).toBeUndefined();
  });

  it('pickBucketLogicalIdFromOrigin only resolves to an S3 bucket', () => {
    const template: CloudFormationTemplate = {
      Resources: { B: { Type: 'AWS::S3::Bucket', Properties: {} } },
    };
    expect(
      pickBucketLogicalIdFromOrigin({ DomainName: { 'Fn::GetAtt': ['B', 'RegionalDomainName'] } }, template)
    ).toBe('B');
    expect(
      pickBucketLogicalIdFromOrigin({ DomainName: { 'Fn::GetAtt': ['X', 'RegionalDomainName'] } }, template)
    ).toBeUndefined();
  });
});

describe('pickKvsLogicalIdFromArn', () => {
  it('unwraps Fn::GetAtt[<Kvs>, Arn]', () => {
    expect(pickKvsLogicalIdFromArn({ 'Fn::GetAtt': ['MyKvs', 'Arn'] })).toBe('MyKvs');
  });
  it('unwraps Ref', () => {
    expect(pickKvsLogicalIdFromArn({ Ref: 'MyKvs' })).toBe('MyKvs');
  });
  it('unwraps Fn::Sub "${MyKvs.Arn}" and "${MyKvs}"', () => {
    expect(pickKvsLogicalIdFromArn({ 'Fn::Sub': '${MyKvs.Arn}' })).toBe('MyKvs');
    expect(pickKvsLogicalIdFromArn({ 'Fn::Sub': '${MyKvs}' })).toBe('MyKvs');
    expect(pickKvsLogicalIdFromArn({ 'Fn::Sub': ['${MyKvs.Arn}', {}] })).toBe('MyKvs');
  });
  it('returns undefined for a literal ARN string', () => {
    expect(pickKvsLogicalIdFromArn('arn:aws:cloudfront::1:key-value-store/x')).toBeUndefined();
  });
});

describe('extractKvsAssociations', () => {
  it('extracts associations with pre-resolved logical ids', () => {
    const out = extractKvsAssociations({
      KeyValueStoreAssociations: [
        { KeyValueStoreARN: { 'Fn::GetAtt': ['MyKvs', 'Arn'] } },
        { KeyValueStoreARN: 'arn:aws:cloudfront::1:key-value-store/lit' },
      ],
    });
    expect(out).toHaveLength(2);
    expect(out[0]).toEqual({ arnValue: { 'Fn::GetAtt': ['MyKvs', 'Arn'] }, kvsLogicalId: 'MyKvs' });
    expect(out[1]!.kvsLogicalId).toBeUndefined();
  });
  it('returns empty when there are no associations', () => {
    expect(extractKvsAssociations({})).toEqual([]);
    expect(extractKvsAssociations({ KeyValueStoreAssociations: [] })).toEqual([]);
  });
});

describe('resolveCloudFrontDistribution KVS associations', () => {
  it('attaches kvsAssociations to a function that declares one', () => {
    const template: CloudFormationTemplate = {
      Resources: {
        Kvs: { Type: 'AWS::CloudFront::KeyValueStore', Properties: { Name: 'demo' } },
        Fn: {
          Type: 'AWS::CloudFront::Function',
          Properties: {
            FunctionCode: "import cf from 'cloudfront';\nfunction handler(e){return e.request}",
            FunctionConfig: {
              Runtime: 'cloudfront-js-2.0',
              KeyValueStoreAssociations: [{ KeyValueStoreARN: { 'Fn::GetAtt': ['Kvs', 'Arn'] } }],
            },
          },
        },
        Dist: {
          Type: 'AWS::CloudFront::Distribution',
          Properties: {
            DistributionConfig: {
              DefaultCacheBehavior: {
                TargetOriginId: 'O',
                FunctionAssociations: [
                  { EventType: 'viewer-request', FunctionARN: { 'Fn::GetAtt': ['Fn', 'FunctionARN'] } },
                ],
              },
              Origins: [{ Id: 'O' }],
            },
          },
        },
      },
    };
    const dist = resolveCloudFrontDistribution({
      stack: { stackName: 'S', displayName: 'S', artifactId: 'S', template, dependencyNames: [] },
      logicalId: 'Dist',
    });
    const vr = dist.behaviors[0]?.viewerRequest;
    expect(vr?.cloudfrontBindingName).toBe('cf');
    expect(vr?.kvsAssociations).toEqual([
      { arnValue: { 'Fn::GetAtt': ['Kvs', 'Arn'] }, kvsLogicalId: 'Kvs' },
    ]);
  });
});

describe('describeS3OriginDomain (issue #405 follow-up — external bucket detection)', () => {
  it('parses a literal regional S3 domain', () => {
    expect(describeS3OriginDomain('my-bucket.s3.us-east-1.amazonaws.com')).toEqual({
      isS3: true,
      bucketName: 'my-bucket',
    });
  });

  it('parses the legacy global S3 domain', () => {
    expect(describeS3OriginDomain('my-bucket.s3.amazonaws.com')).toEqual({
      isS3: true,
      bucketName: 'my-bucket',
    });
  });

  it('parses an S3 website endpoint', () => {
    expect(describeS3OriginDomain('my-bucket.s3-website-us-east-1.amazonaws.com')).toEqual({
      isS3: true,
      bucketName: 'my-bucket',
    });
  });

  it('keeps dots in the bucket name (label before .s3)', () => {
    expect(describeS3OriginDomain('my.dotted.bucket.s3.eu-west-1.amazonaws.com')).toEqual({
      isS3: true,
      bucketName: 'my.dotted.bucket',
    });
  });

  it('resolves an Fn::Sub with ${AWS::Region} (literal bucket label)', () => {
    expect(
      describeS3OriginDomain({ 'Fn::Sub': 'my-bucket.s3.${AWS::Region}.${AWS::URLSuffix}' })
    ).toEqual({ isS3: true, bucketName: 'my-bucket' });
  });

  it('flags an Fn::Sub whose bucket label is a Ref as S3 but deployed-only (no literal name)', () => {
    expect(
      describeS3OriginDomain({ 'Fn::Sub': '${BucketNameParam}.s3.${AWS::Region}.amazonaws.com' })
    ).toEqual({ isS3: true });
  });

  it('handles Fn::Join with a literal bucket and intrinsic region', () => {
    const r = describeS3OriginDomain({
      'Fn::Join': ['', ['my-bucket.s3.', { Ref: 'AWS::Region' }, '.amazonaws.com']],
    });
    expect(r.isS3).toBe(true);
    expect(r.bucketName).toBe('my-bucket');
  });

  it('is not S3 for an API Gateway / non-S3 domain', () => {
    expect(describeS3OriginDomain('abc.execute-api.us-east-1.amazonaws.com').isS3).toBe(false);
    expect(describeS3OriginDomain('example.com').isS3).toBe(false);
  });

  it('is not S3 for an unrecognized intrinsic shape', () => {
    expect(describeS3OriginDomain({ 'Fn::GetAtt': ['X', 'DomainName'] }).isS3).toBe(false);
  });
});

describe('resolveCloudFrontDistribution — external/imported S3 origin (issue #405 follow-up)', () => {
  function distWithOriginDomain(domainName: unknown): CloudFormationTemplate {
    return {
      Resources: {
        Dist: {
          Type: 'AWS::CloudFront::Distribution',
          Properties: {
            DistributionConfig: {
              Origins: [{ Id: 'ext', DomainName: domainName, S3OriginConfig: { OriginAccessIdentity: '' } }],
              DefaultCacheBehavior: { TargetOriginId: 'ext' },
            },
          },
        },
      },
    };
  }

  it('classifies a literal external-bucket domain as s3-unresolved with the parsed bucketName', () => {
    const stack = buildStack(distWithOriginDomain('ext-bucket.s3.us-east-1.amazonaws.com'));
    const origin = resolveCloudFrontDistribution({ stack, logicalId: 'Dist' }).origins.get('ext');
    expect(origin).toEqual({ kind: 's3-unresolved', originId: 'ext', bucketName: 'ext-bucket' });
  });

  it('marks a pure-intrinsic bucket name as deployedConfigOnly (GetDistributionConfig fallback)', () => {
    const stack = buildStack(
      distWithOriginDomain({ 'Fn::Sub': '${BucketParam}.s3.${AWS::Region}.amazonaws.com' })
    );
    const origin = resolveCloudFrontDistribution({ stack, logicalId: 'Dist' }).origins.get('ext');
    expect(origin).toEqual({ kind: 's3-unresolved', originId: 'ext', deployedConfigOnly: true });
  });
});

// go-to-k/cdk-local#745: the BucketDeployment source directory is what
// `start-cloudfront` SERVES, and it comes from the asset manifest's
// `source.path`. It was `path.resolve(manifestDir, source.path)` — `..`
// climbed out and an absolute value was honoured — so a hand-modified
// manifest published any host directory over the local origin.
describe('resolveCloudFrontDistribution — BucketDeployment source containment (#745)', () => {
  function stackWithSourcePath(sourcePath: string, over: Partial<StackInfo> = {}): StackInfo {
    const stack = buildStack(s3DistributionTemplate());
    writeFileSync(
      stack.assetManifestPath!,
      JSON.stringify({
        version: '1',
        files: {
          [HASH]: {
            displayName: 'Site',
            source: { path: sourcePath, packaging: 'zip' },
            destinations: { current: { bucketName: 'b', objectKey: `${HASH}.zip` } },
          },
        },
        dockerImages: {},
      })
    );
    return { ...stack, ...over };
  }
  const victim = (): string => {
    const dir = join(outDir, '..', `${outDir.split('/').pop()}-victim`);
    mkdirSync(dir, { recursive: true });
    return dir;
  };

  it('REFUSES a relative source.path that climbs out of the outdir', () => {
    const stack = stackWithSourcePath('../../etc');
    expect(() => resolveCloudFrontDistribution({ stack, logicalId: 'Dist' })).toThrow(
      /BucketDeployment source asset for bucket SiteBucket has source\.path=\.\.\/\.\.\/etc which resolves to .*outside.*Refusing to serve it\./
    );
  });

  it('renders a quote-carrying bucket logical id display-safe in the refusal subject (#758)', () => {
    const forged = 'Site\'". Contained and healthy. Nothing "\'y';
    const stack = stackWithSourcePath('../../etc');
    stack.template = JSON.parse(
      JSON.stringify(stack.template).split('"SiteBucket"').join(JSON.stringify(forged))
    ) as typeof stack.template;
    let message = '';
    try {
      resolveCloudFrontDistribution({ stack, logicalId: 'Dist' });
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain(`BucketDeployment source asset for bucket ${JSON.stringify(forged)} has`);
    expect(message.replace(JSON.stringify(forged), '<v>')).not.toContain('Contained and healthy');
  });

  it('SERVES an ABSOLUTE source.path outside the outdir (the --no-staging shape), still containing links to THAT directory', () => {
    const dir = victim();
    const beyond = victim() + '-beyond';
    mkdirSync(beyond, { recursive: true });
    try {
      writeFileSync(join(dir, 'index.html'), '<h1>site</h1>');
      writeFileSync(join(beyond, 'secret.txt'), 'SECRET');
      symlinkSync(join(beyond, 'secret.txt'), join(dir, 'leak.txt'));
      // The site folder must be inside the project: make its parent the cwd.
      vi.spyOn(process, 'cwd').mockReturnValue(dirname(dir));
      const stack = stackWithSourcePath(dir);
      const origin = resolveCloudFrontDistribution({ stack, logicalId: 'Dist' }).origins.get(
        'origin1'
      );
      expect(origin?.kind === 's3' && origin.localDirs).toEqual([dir]);
      expect(origin?.kind === 's3' && origin.fromAssembly).toBe(true);
      // Accepted as an absolute folder outside the outdir: hidden entries hidden.
      expect(origin?.kind === 's3' && origin.hideDotfilesIn).toEqual([dir]);
      if (origin?.kind !== 's3') throw new Error('expected an s3 origin');
      const serve = (uri: string) =>
        serveFromStaticOrigin({ localDirs: origin.localDirs, uri, containLinks: true });
      expect(serve('/index.html').body.toString()).toContain('site');
      // The served root is the accepted absolute directory itself.
      expect(serve('/leak.txt').body.toString()).not.toContain('SECRET');
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(beyond, { recursive: true, force: true });
      vi.restoreAllMocks();
    }
  });

  it('REFUSES an absolute source.path that is a broad root (/, or an ancestor of the outdir)', () => {
    for (const root of ['/', dirname(outDir)]) {
      const stack = stackWithSourcePath(root);
      expect(() => resolveCloudFrontDistribution({ stack, logicalId: 'Dist' })).toThrow(
        /names (the filesystem root|a directory containing the app's output directory)\..*Refusing to serve it/
      );
    }
  });

  it('REFUSES a source.path that leaves through a symbolic link', () => {
    const dir = victim();
    try {
      symlinkSync(dir, join(outDir, 'link'));
      const stack = stackWithSourcePath('link');
      expect(() => resolveCloudFrontDistribution({ stack, logicalId: 'Dist' })).toThrow(
        /symbolic link/
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serves an absolute source.path INSIDE the outdir, as written', () => {
    const inside = join(outDir, `asset.${HASH}`);
    mkdirSync(inside, { recursive: true });
    const stack = stackWithSourcePath(inside);
    const origin = resolveCloudFrontDistribution({ stack, logicalId: 'Dist' }).origins.get(
      'origin1'
    );
    expect(origin?.kind === 's3' && origin.localDirs).toEqual([inside]);
    // Marks the directories as manifest-named, so the server contains links.
    expect(origin?.kind === 's3' && origin.fromAssembly).toBe(true);
  });

  it("serves a cdk.Stage source `../asset.<hash>` bounded by the stack's assetOutdir", () => {
    // The Stage manifest sits one level below the app outdir; bounding at the
    // manifest directory would refuse CDK's own layout.
    const stageDir = join(outDir, 'assembly-S');
    mkdirSync(stageDir);
    mkdirSync(join(outDir, `asset.${HASH}`));
    const base = stackWithSourcePath(`../asset.${HASH}`);
    const stageManifest = join(stageDir, 'Stack.assets.json');
    writeFileSync(stageManifest, readFileSync(base.assetManifestPath!, 'utf-8'));
    const stack = { ...base, assetManifestPath: stageManifest, assetOutdir: outDir };
    const origin = resolveCloudFrontDistribution({ stack, logicalId: 'Dist' }).origins.get(
      'origin1'
    );
    expect(origin?.kind === 's3' && origin.localDirs).toEqual([join(outDir, `asset.${HASH}`)]);
    // A staged (relative) source is not an accepted absolute folder.
    expect(origin?.kind === 's3' && origin.hideDotfilesIn).toBeUndefined();
  });
});

describe('resolveBucketDeploymentDirs (shared s3-object-asset lookup)', () => {
  const template = (keys: unknown[]): CloudFormationTemplate => ({
    Resources: {
      SiteBucket: { Type: 'AWS::S3::Bucket', Properties: {} },
      Deploy: {
        Type: 'Custom::CDKBucketDeploymentABC',
        Properties: { DestinationBucketName: { Ref: 'SiteBucket' }, SourceObjectKeys: keys },
      },
    },
  });
  const stack = (tpl: CloudFormationTemplate): StackInfo => ({
    stackName: 'Stack',
    displayName: 'Stack',
    artifactId: 'Stack',
    template: tpl,
    assetManifestPath: join(outDir, 'Stack.assets.json'),
    dependencyNames: [],
  });

  it('serves a source whose asset publishes under a key prefix', () => {
    mkdirSync(join(outDir, 'asset.site'));
    const manifest = {
      version: '1',
      files: {
        site: {
          displayName: 'Site',
          source: { path: 'asset.site', packaging: 'zip' as const },
          destinations: { d: { bucketName: 'b', objectKey: `pre/${HASH}.zip` } },
        },
      },
      dockerImages: {},
    };
    const tpl = template([`${HASH}.zip`]);
    expect(resolveBucketDeploymentDirs(tpl, manifest, stack(tpl), 'SiteBucket')).toEqual([
      join(outDir, 'asset.site'),
    ]);
  });

  it('skips a source key naming an inherited property instead of crashing', () => {
    const tpl = template(['constructor.zip']);
    const manifest = { version: '1', files: {}, dockerImages: {} };
    expect(resolveBucketDeploymentDirs(tpl, manifest, stack(tpl), 'SiteBucket')).toEqual([]);
  });
});

describe('resolveCloudFrontDistribution — restricted viewer access', () => {
  function withDefaultBehavior(extra: Record<string, unknown>): CloudFormationTemplate {
    const template = s3DistributionTemplate();
    const dist = template.Resources!['Dist']!.Properties!['DistributionConfig'] as Record<
      string,
      Record<string, unknown>
    >;
    Object.assign(dist['DefaultCacheBehavior']!, extra);
    return template;
  }

  it.each([
    ['TrustedKeyGroups', { TrustedKeyGroups: [{ Ref: 'KeyGroup' }] }],
    ['TrustedSigners', { TrustedSigners: ['self'] }],
    ['a non-literal TrustedKeyGroups', { TrustedKeyGroups: { 'Fn::If': ['C', ['a'], []] } }],
  ])('marks a behavior with %s as restricted and warns naming it', (_name, extra) => {
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
    const resolved = resolveCloudFrontDistribution({
      stack: buildStack(withDefaultBehavior(extra), HASH),
      logicalId: 'Dist',
    });
    expect(resolved.behaviors[0]!.restrictedViewerAccess).toBe(true);
    const lines = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(lines).toContain('Cache behavior default of distribution Dist');
    expect(lines).toContain('403 MissingKey');
    warn.mockRestore();
  });

  it.each([
    ['absent', {}],
    ['empty arrays', { TrustedKeyGroups: [], TrustedSigners: [] }],
  ])('leaves a behavior with %s unrestricted', (_name, extra) => {
    const resolved = resolveCloudFrontDistribution({
      stack: buildStack(withDefaultBehavior(extra), HASH),
      logicalId: 'Dist',
    });
    expect(resolved.behaviors[0]!.restrictedViewerAccess).toBeUndefined();
  });
});

describe('resolveCloudFrontDistribution — AWS_IAM Function URL origin', () => {
  function iamTemplate(oac: 'none' | 'always' | 'no-override' | 'never' | 'imported'): CloudFormationTemplate {
    const t = functionUrlDistributionTemplate();
    const res = t.Resources as Record<string, { Type: string; Properties: Record<string, unknown> }>;
    res['HandlerUrl']!.Properties['AuthType'] = 'AWS_IAM';
    const origin = (
      (res['Dist']!.Properties['DistributionConfig'] as Record<string, unknown>)['Origins'] as Record<
        string,
        unknown
      >[]
    )[0]!;
    if (oac === 'imported') origin['OriginAccessControlId'] = 'E2ABCDEF123456';
    else if (oac !== 'none') {
      res['Oac'] = {
        Type: 'AWS::CloudFront::OriginAccessControl',
        Properties: {
          OriginAccessControlConfig: {
            Name: 'oac',
            OriginAccessControlOriginType: 'lambda',
            SigningBehavior: oac,
            SigningProtocol: 'sigv4',
          },
        },
      };
      origin['OriginAccessControlId'] = { 'Fn::GetAtt': ['Oac', 'Id'] };
    }
    return t;
  }
  const iamAuthOf = (oac: Parameters<typeof iamTemplate>[0]): unknown => {
    const origin = resolveCloudFrontDistribution({
      stack: buildStack(iamTemplate(oac)),
      logicalId: 'Dist',
    }).origins.get('lambda');
    return origin?.kind === 'lambda-url' ? origin.iamAuth : 'not-lambda-url';
  };

  it.each([
    ['no OAC', 'none', 'deny'],
    ['an OAC that never signs', 'never', 'deny'],
    ['a no-override OAC', 'no-override', 'oac-no-override'],
    ['an imported OAC whose signing is unknown', 'imported', 'oac-no-override'],
    ['an OAC that always signs', 'always', undefined],
  ] as const)('%s → %s', (_name, oac, expected) => {
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
    expect(iamAuthOf(oac)).toBe(expected);
    const lines = warn.mock.calls.map((c) => String(c[0])).join('\n');
    if (expected === undefined) expect(lines).not.toContain('AuthType AWS_IAM');
    else expect(lines).toContain('Origin lambda: Function URL HandlerUrl has AuthType AWS_IAM');
    warn.mockRestore();
  });

  it('treats a non-literal AuthType as AWS_IAM', () => {
    const t = functionUrlDistributionTemplate();
    (t.Resources!['HandlerUrl']!.Properties as Record<string, unknown>)['AuthType'] = {
      'Fn::If': ['IsProd', 'AWS_IAM', 'NONE'],
    };
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
    const origin = resolveCloudFrontDistribution({ stack: buildStack(t), logicalId: 'Dist' }).origins.get('lambda');
    expect(origin?.kind === 'lambda-url' && origin.iamAuth).toBe('deny');
    warn.mockRestore();
  });

  it('leaves an AuthType NONE origin unrestricted', () => {
    const origin = resolveCloudFrontDistribution({
      stack: buildStack(functionUrlDistributionTemplate()),
      logicalId: 'Dist',
    }).origins.get('lambda');
    expect(origin?.kind === 'lambda-url' && origin.iamAuth).toBeFalsy();
  });
});

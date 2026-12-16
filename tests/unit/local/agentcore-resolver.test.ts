import { describe, expect, it, vi } from 'vite-plus/test';
import {
  AgentCoreResolutionError,
  agentCoreTargetWorkload,
  pickAgentCoreCandidateStack,
  resolveAgentCoreTarget,
} from '../../../src/local/agentcore-resolver.js';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';
import type { CloudFormationTemplate, TemplateResource } from '../../../src/types/resource.js';
import { getLogger } from '../../../src/utils/logger.js';

function buildStack(
  stackName: string,
  resources: Record<string, TemplateResource>,
  region?: string
): StackInfo {
  const template: CloudFormationTemplate = { Resources: resources };
  return {
    stackName,
    displayName: stackName,
    artifactId: stackName,
    template,
    dependencyNames: [],
    ...(region !== undefined && { region }),
  };
}

function withPath(resource: TemplateResource, cdkPath: string): TemplateResource {
  return { ...resource, Metadata: { 'aws:cdk:path': cdkPath } };
}

function containerRuntime(
  overrides: Record<string, unknown> = {},
  containerUri: unknown = '123456789012.dkr.ecr.us-east-1.amazonaws.com/agent:v1'
): TemplateResource {
  return {
    Type: 'AWS::BedrockAgentCore::Runtime',
    Properties: {
      AgentRuntimeName: 'my-agent',
      RoleArn: 'arn:aws:iam::123456789012:role/AgentRole',
      ProtocolConfiguration: 'HTTP',
      AgentRuntimeArtifact: { ContainerConfiguration: { ContainerUri: containerUri } },
      EnvironmentVariables: { MODEL_ID: 'anthropic.claude' },
      ...overrides,
    },
  };
}

describe('resolveAgentCoreTarget — happy path', () => {
  it('resolves a literal container URI, env vars, role, and HTTP protocol', () => {
    const stack = buildStack('App', { ChatAgent: containerRuntime() });
    const resolved = resolveAgentCoreTarget('ChatAgent', [stack]);
    expect(resolved.logicalId).toBe('ChatAgent');
    expect(resolved.stack.stackName).toBe('App');
    expect(resolved.containerUri).toBe('123456789012.dkr.ecr.us-east-1.amazonaws.com/agent:v1');
    expect(resolved.environmentVariables).toEqual({ MODEL_ID: 'anthropic.claude' });
    expect(resolved.roleArn).toBe('arn:aws:iam::123456789012:role/AgentRole');
    expect(resolved.protocol).toBe('HTTP');
  });

  it('treats an absent ProtocolConfiguration as HTTP', () => {
    const stack = buildStack('App', {
      ChatAgent: containerRuntime({ ProtocolConfiguration: undefined }),
    });
    expect(resolveAgentCoreTarget('ChatAgent', [stack]).protocol).toBe('HTTP');
  });

  it('returns {} when EnvironmentVariables is absent and undefined roleArn for an intrinsic RoleArn', () => {
    const stack = buildStack('App', {
      ChatAgent: containerRuntime({
        EnvironmentVariables: undefined,
        RoleArn: { 'Fn::GetAtt': ['AgentRole', 'Arn'] },
      }),
    });
    const resolved = resolveAgentCoreTarget('ChatAgent', [stack]);
    expect(resolved.environmentVariables).toEqual({});
    expect(resolved.roleArn).toBeUndefined();
  });

  it('returns an Fn::Sub container URI verbatim (asset-hash matching happens downstream)', () => {
    const sub = '${AWS::AccountId}.dkr.ecr.${AWS::Region}.${AWS::URLSuffix}/cdk-assets:abcdef0123';
    const stack = buildStack('App', {
      ChatAgent: containerRuntime({}, { 'Fn::Sub': sub }),
    });
    expect(resolveAgentCoreTarget('ChatAgent', [stack]).containerUri).toBe(sub);
  });

  it('resolves an imported-ECR Fn::Join via region-derived pseudo parameters', () => {
    const join = {
      'Fn::Join': ['', ['123456789012.dkr.ecr.us-east-1.', { Ref: 'AWS::URLSuffix' }, '/repo:tag']],
    };
    const stack = buildStack('App', { ChatAgent: containerRuntime({}, join) }, 'us-east-1');
    expect(resolveAgentCoreTarget('ChatAgent', [stack]).containerUri).toBe(
      '123456789012.dkr.ecr.us-east-1.amazonaws.com/repo:tag'
    );
  });

  it('substitutes ${AWS::*} in an Fn::Sub container URI when an imageContext is supplied', () => {
    const sub = '${AWS::AccountId}.dkr.ecr.${AWS::Region}.${AWS::URLSuffix}/agent:tag';
    const stack = buildStack('App', { ChatAgent: containerRuntime({}, { 'Fn::Sub': sub }) });
    const resolved = resolveAgentCoreTarget('ChatAgent', [stack], {
      pseudoParameters: {
        accountId: '123456789012',
        region: 'us-east-1',
        partition: 'aws',
        urlSuffix: 'amazonaws.com',
      },
    });
    expect(resolved.containerUri).toBe('123456789012.dkr.ecr.us-east-1.amazonaws.com/agent:tag');
  });

  /**
   * Same-stack `AWS::ECR::Repository` ContainerUri — the shape CDK emits for
   * `Runtime.fromImageUri(repo.repositoryUriForTag('latest'))`. Resolves
   * under `--from-cfn-stack` by reading the deployed repo's physical name
   * from state + synthesizing the URI from the resolved pseudo parameters.
   * Locks the implicit fix from PR #149 (`deepen --from-cfn-stack`).
   */
  it('resolves a same-stack AWS::ECR::Repository Fn::Join (Fn::GetAtt RepositoryUri) under state', () => {
    const join = {
      'Fn::Join': ['', [{ 'Fn::GetAtt': ['MyRepo', 'RepositoryUri'] }, ':latest']],
    };
    const stack = buildStack(
      'App',
      {
        MyRepo: { Type: 'AWS::ECR::Repository', Properties: {} },
        ChatAgent: containerRuntime({}, join),
      },
      'us-east-1'
    );
    const resolved = resolveAgentCoreTarget('ChatAgent', [stack], {
      pseudoParameters: {
        accountId: '123456789012',
        region: 'us-east-1',
        partition: 'aws',
        urlSuffix: 'amazonaws.com',
      },
      stateResources: {
        MyRepo: {
          logicalId: 'MyRepo',
          physicalId: 'app-myrepo-abc123',
          resourceType: 'AWS::ECR::Repository',
        },
      },
    });
    expect(resolved.containerUri).toBe(
      '123456789012.dkr.ecr.us-east-1.amazonaws.com/app-myrepo-abc123:latest'
    );
  });

  /**
   * Alternative same-stack ECR shape: `Ref: <RepoLogicalId>` (rather than
   * `Fn::GetAtt: RepositoryUri`) interleaved with the URI components.
   * `Ref` on an `AWS::ECR::Repository` resolves to its physical name from
   * state; the surrounding components come from pseudoParameters.
   */
  it('resolves a same-stack AWS::ECR::Repository Fn::Join (Ref to the repo) under state', () => {
    const join = {
      'Fn::Join': [
        '',
        [
          { Ref: 'AWS::AccountId' },
          '.dkr.ecr.',
          { Ref: 'AWS::Region' },
          '.',
          { Ref: 'AWS::URLSuffix' },
          '/',
          { Ref: 'MyRepo' },
          ':latest',
        ],
      ],
    };
    const stack = buildStack(
      'App',
      {
        MyRepo: { Type: 'AWS::ECR::Repository', Properties: {} },
        ChatAgent: containerRuntime({}, join),
      },
      'us-east-1'
    );
    const resolved = resolveAgentCoreTarget('ChatAgent', [stack], {
      pseudoParameters: {
        accountId: '123456789012',
        region: 'us-east-1',
        partition: 'aws',
        urlSuffix: 'amazonaws.com',
      },
      stateResources: {
        MyRepo: {
          logicalId: 'MyRepo',
          physicalId: 'app-myrepo-xyz789',
          resourceType: 'AWS::ECR::Repository',
        },
      },
    });
    expect(resolved.containerUri).toBe(
      '123456789012.dkr.ecr.us-east-1.amazonaws.com/app-myrepo-xyz789:latest'
    );
  });
});

describe('resolveAgentCoreTarget — unresolvable container URI', () => {
  it('throws an actionable error for an unsupported intrinsic container URI', () => {
    const stack = buildStack('App', {
      ChatAgent: containerRuntime({}, { 'Fn::ImportValue': 'SomeExportedUri' }),
    });
    expect(() => resolveAgentCoreTarget('App:ChatAgent', [stack])).toThrow(
      AgentCoreResolutionError
    );
    expect(() => resolveAgentCoreTarget('App:ChatAgent', [stack])).toThrow(/cannot resolve/);
  });

  /**
   * A same-stack ECR Fn::Join without `--from-cfn-stack` (no state) still
   * errors with the actionable "build the agent as a fromAsset image, or
   * pin a literal / imported ECR image URI" hint, but the message now
   * points the user at `--from-cfn-stack` as the resolution path.
   */
  it('errors with a --from-cfn-stack hint when a same-stack ECR Fn::Join is invoked without state', () => {
    const join = {
      'Fn::Join': ['', [{ 'Fn::GetAtt': ['MyRepo', 'RepositoryUri'] }, ':latest']],
    };
    const stack = buildStack(
      'App',
      {
        MyRepo: { Type: 'AWS::ECR::Repository', Properties: {} },
        ChatAgent: containerRuntime({}, join),
      },
      'us-east-1'
    );
    expect(() => resolveAgentCoreTarget('ChatAgent', [stack])).toThrow(AgentCoreResolutionError);
    expect(() => resolveAgentCoreTarget('ChatAgent', [stack])).toThrow(
      /references same-stack ECR repository MyRepo/
    );
    expect(() => resolveAgentCoreTarget('ChatAgent', [stack])).toThrow(/--from-cfn-stack/);
  });

  /**
   * When the user already passed `--from-cfn-stack` but the
   * provider's `load()` failed (typical: synth stack name does NOT
   * match the deployed CFN stack name), the remedy hint must flip
   * away from "pass --from-cfn-stack" — telling the user to re-pass
   * a flag they already passed is misleading. The captured failure
   * message rides in `imageContext.stateLoadFailureMessage`.
   */
  it('flips the needs-state remedy when the state-source load failed (failure detail in imageContext)', () => {
    const join = {
      'Fn::Join': ['', [{ 'Fn::GetAtt': ['MyRepo', 'RepositoryUri'] }, ':latest']],
    };
    const stack = buildStack(
      'App',
      {
        MyRepo: { Type: 'AWS::ECR::Repository', Properties: {} },
        ChatAgent: containerRuntime({}, join),
      },
      'us-east-1'
    );
    const imageContext = {
      stateLoadFailureMessage:
        "ListStackResources(dev-goto-Reco-App) failed: ValidationError HTTP 400: Stack with id dev-goto-Reco-App does not exist (region='ap-northeast-1')",
    };
    expect(() => resolveAgentCoreTarget('ChatAgent', [stack], imageContext)).toThrow(
      /the state-source attempt failed: ListStackResources\(dev-goto-Reco-App\) failed:/
    );
    expect(() => resolveAgentCoreTarget('ChatAgent', [stack], imageContext)).toThrow(
      /--from-cfn-stack <deployed-name>/
    );
    expect(() => resolveAgentCoreTarget('ChatAgent', [stack], imageContext)).not.toThrow(
      /pass --from-cfn-stack to load/
    );
  });

  it('names the missing repository record when a loaded state lacks it (go-to-k/cdkd#8418)', () => {
    const join = {
      'Fn::Join': ['', [{ 'Fn::GetAtt': ['MyRepo', 'RepositoryUri'] }, ':latest']],
    };
    const stack = buildStack(
      'App',
      {
        MyRepo: { Type: 'AWS::ECR::Repository', Properties: {} },
        ChatAgent: containerRuntime({}, join),
      },
      'us-east-1'
    );
    const imageContext = { stateResources: {} };
    expect(() => resolveAgentCoreTarget('ChatAgent', [stack], imageContext)).toThrow(
      /references same-stack ECR repository MyRepo via Fn::Join\. The loaded stack state has no record of the repository — deploy the stack if the repository is missing, or check that the selected state source reads it/
    );
    expect(() => resolveAgentCoreTarget('ChatAgent', [stack], imageContext)).not.toThrow(
      /unsupported|without state/
    );
  });
});

describe('resolveAgentCoreTarget — target matching', () => {
  it('matches a CDK display path', () => {
    const stack = buildStack('App', {
      ChatAgent: withPath(containerRuntime(), 'App/ChatAgent/Resource'),
    });
    expect(resolveAgentCoreTarget('App/ChatAgent', [stack]).logicalId).toBe('ChatAgent');
  });

  it('matches the stack:logicalId form', () => {
    const stack = buildStack('App', { ChatAgent: containerRuntime() });
    expect(resolveAgentCoreTarget('App:ChatAgent', [stack]).logicalId).toBe('ChatAgent');
  });

  it('requires a stack prefix in a multi-stack app', () => {
    const a = buildStack('A', { ChatAgent: containerRuntime() });
    const b = buildStack('B', { Other: containerRuntime() });
    expect(() => resolveAgentCoreTarget('ChatAgent', [a, b])).toThrow(AgentCoreResolutionError);
  });

  it('throws a not-found error listing available runtimes', () => {
    const stack = buildStack('App', { ChatAgent: containerRuntime() });
    expect(() => resolveAgentCoreTarget('App:Missing', [stack])).toThrow(/ChatAgent/);
  });

  it('rejects a non-AgentCore resource', () => {
    const stack = buildStack('App', {
      NotAgent: { Type: 'AWS::Lambda::Function', Properties: {} },
    });
    expect(() => resolveAgentCoreTarget('App:NotAgent', [stack])).toThrow(
      /not AWS::BedrockAgentCore::Runtime/
    );
  });
});

describe('resolveAgentCoreTarget — CodeConfiguration (managed runtime)', () => {
  function codeRuntime(code: Record<string, unknown>): TemplateResource {
    return {
      Type: 'AWS::BedrockAgentCore::Runtime',
      Properties: {
        AgentRuntimeName: 'my-agent',
        ProtocolConfiguration: 'HTTP',
        AgentRuntimeArtifact: { CodeConfiguration: code },
      },
    };
  }

  it('extracts runtime, entryPoint, and the fromCodeAsset hash (Prefix <hash>.zip); intrinsic Bucket => no s3Source', () => {
    const stack = buildStack('App', {
      ChatAgent: codeRuntime({
        Code: { S3: { Bucket: { 'Fn::Sub': 'cdk-assets-${AWS::AccountId}' }, Prefix: 'abc123def456.zip' } },
        EntryPoint: ['app.py'],
        Runtime: 'PYTHON_3_13',
      }),
    });
    const resolved = resolveAgentCoreTarget('App:ChatAgent', [stack]);
    expect(resolved.containerUri).toBeUndefined();
    expect(resolved.codeArtifact).toEqual({
      runtime: 'PYTHON_3_13',
      entryPoint: ['app.py'],
      codeAssetHash: 'abc123def456',
    });
    // The CDK staging bucket is an Fn::Sub intrinsic, so this is fromCodeAsset.
    expect(resolved.codeArtifact?.s3Source).toBeUndefined();
  });

  it('carries s3Source for a fromS3 bundle (literal Bucket + Prefix)', () => {
    const stack = buildStack('App', {
      ChatAgent: codeRuntime({
        Code: { S3: { Bucket: 'my-bundles', Prefix: 'agents/chat.zip' } },
        EntryPoint: ['app.py'],
        Runtime: 'PYTHON_3_12',
      }),
    });
    const resolved = resolveAgentCoreTarget('App:ChatAgent', [stack]);
    expect(resolved.codeArtifact?.s3Source).toEqual({
      bucket: 'my-bundles',
      key: 'agents/chat.zip',
    });
  });

  it('captures a Code.S3.VersionId on the fromS3 s3Source', () => {
    const stack = buildStack('App', {
      ChatAgent: codeRuntime({
        Code: { S3: { Bucket: 'my-bundles', Prefix: 'chat.zip', VersionId: 'v-42' } },
        EntryPoint: ['app.py'],
        Runtime: 'PYTHON_3_12',
      }),
    });
    const resolved = resolveAgentCoreTarget('App:ChatAgent', [stack]);
    expect(resolved.codeArtifact?.s3Source).toEqual({
      bucket: 'my-bundles',
      key: 'chat.zip',
      versionId: 'v-42',
    });
  });

  it('captures bucketIntrinsic for a Ref bucket (same-stack), leaving bucket unset', () => {
    const stack = buildStack('App', {
      ChatAgent: codeRuntime({
        Code: { S3: { Bucket: { Ref: 'MyBucketABCD' }, Prefix: 'agent.zip' } },
        EntryPoint: ['app.py'],
        Runtime: 'PYTHON_3_12',
      }),
    });
    const resolved = resolveAgentCoreTarget('App:ChatAgent', [stack]);
    expect(resolved.codeArtifact?.s3Source).toEqual({
      bucketIntrinsic: { Ref: 'MyBucketABCD' },
      key: 'agent.zip',
    });
    expect(resolved.codeArtifact?.s3Source?.bucket).toBeUndefined();
  });

  it('captures bucketIntrinsic for a Fn::ImportValue bucket', () => {
    const stack = buildStack('App', {
      ChatAgent: codeRuntime({
        Code: { S3: { Bucket: { 'Fn::ImportValue': 'SharedBundleBucket' }, Prefix: 'agent.zip' } },
        EntryPoint: ['app.py'],
        Runtime: 'PYTHON_3_12',
      }),
    });
    const resolved = resolveAgentCoreTarget('App:ChatAgent', [stack]);
    expect(resolved.codeArtifact?.s3Source).toEqual({
      bucketIntrinsic: { 'Fn::ImportValue': 'SharedBundleBucket' },
      key: 'agent.zip',
    });
  });

  it('captures bucketIntrinsic for a Fn::GetStackOutput bucket', () => {
    const intrinsic = {
      'Fn::GetStackOutput': { StackName: 'SharedStack', OutputName: 'BundleBucketName' },
    };
    const stack = buildStack('App', {
      ChatAgent: codeRuntime({
        Code: { S3: { Bucket: intrinsic, Prefix: 'agent.zip' } },
        EntryPoint: ['app.py'],
        Runtime: 'PYTHON_3_12',
      }),
    });
    const resolved = resolveAgentCoreTarget('App:ChatAgent', [stack]);
    expect(resolved.codeArtifact?.s3Source?.bucketIntrinsic).toEqual(intrinsic);
  });

  it('does NOT mark Fn::Sub as a fromS3 bucketIntrinsic (preserves fromCodeAsset routing)', () => {
    // fromCodeAsset's staging bucket renders as `{Fn::Sub: "cdk-hnb659fds-..."}`.
    // Routing it down the fromS3 path would try to S3-download a CDK staging
    // asset that should be read from cdk.out — the explicit intrinsic whitelist
    // prevents that misroute.
    const stack = buildStack('App', {
      ChatAgent: codeRuntime({
        Code: {
          S3: {
            Bucket: { 'Fn::Sub': 'cdk-hnb659fds-assets-${AWS::AccountId}-${AWS::Region}' },
            Prefix: 'abc123def456.zip',
          },
        },
        EntryPoint: ['app.py'],
        Runtime: 'PYTHON_3_12',
      }),
    });
    const resolved = resolveAgentCoreTarget('App:ChatAgent', [stack]);
    expect(resolved.codeArtifact?.s3Source).toBeUndefined();
  });

  it('strips a key prefix from Code.S3.Prefix when deriving the hash', () => {
    const stack = buildStack('App', {
      ChatAgent: codeRuntime({
        Code: { S3: { Bucket: 'b', Prefix: 'assets/abc123.zip' } },
        EntryPoint: ['opentelemetry-instrument', 'main.py'],
        Runtime: 'PYTHON_3_12',
      }),
    });
    const resolved = resolveAgentCoreTarget('App:ChatAgent', [stack]);
    expect(resolved.codeArtifact?.codeAssetHash).toBe('abc123');
    expect(resolved.codeArtifact?.entryPoint).toEqual(['opentelemetry-instrument', 'main.py']);
  });

  it('throws when Runtime is missing', () => {
    const stack = buildStack('App', {
      ChatAgent: codeRuntime({ Code: { S3: { Bucket: 'b', Prefix: 'h.zip' } }, EntryPoint: ['app.py'] }),
    });
    expect(() => resolveAgentCoreTarget('App:ChatAgent', [stack])).toThrow(/no string Runtime/);
  });

  it('throws when EntryPoint is missing/empty', () => {
    const stack = buildStack('App', {
      ChatAgent: codeRuntime({ Code: { S3: { Bucket: 'b', Prefix: 'h.zip' } }, Runtime: 'PYTHON_3_12' }),
    });
    expect(() => resolveAgentCoreTarget('App:ChatAgent', [stack])).toThrow(/no EntryPoint/);
  });

  it('throws when Code.S3.Prefix is a non-literal intrinsic', () => {
    const stack = buildStack('App', {
      ChatAgent: codeRuntime({
        Code: { S3: { Bucket: 'b', Prefix: { Ref: 'SomeParam' } } },
        EntryPoint: ['app.py'],
        Runtime: 'PYTHON_3_12',
      }),
    });
    expect(() => resolveAgentCoreTarget('App:ChatAgent', [stack])).toThrow(/not a literal string/);
  });
});

describe('resolveAgentCoreTarget — A2A + AGUI protocols', () => {
  it('resolves an A2A-protocol runtime', () => {
    const stack = buildStack('App', {
      ChatAgent: containerRuntime({ ProtocolConfiguration: 'A2A' }),
    });
    expect(resolveAgentCoreTarget('ChatAgent', [stack]).protocol).toBe('A2A');
  });

  it('resolves an AGUI-protocol runtime', () => {
    const stack = buildStack('App', {
      ChatAgent: containerRuntime({ ProtocolConfiguration: 'AGUI' }),
    });
    expect(resolveAgentCoreTarget('ChatAgent', [stack]).protocol).toBe('AGUI');
  });

  it('rejects an unknown protocol with a supported-protocols list', () => {
    const stack = buildStack('App', {
      ChatAgent: containerRuntime({ ProtocolConfiguration: 'CUSTOM' }),
    });
    expect(() => resolveAgentCoreTarget('App:ChatAgent', [stack])).toThrow(/CUSTOM protocol/);
    expect(() => resolveAgentCoreTarget('App:ChatAgent', [stack])).toThrow(/HTTP \/ MCP \/ A2A \/ AGUI/);
  });
});

describe('resolveAgentCoreTarget — MCP protocol', () => {
  it('resolves an MCP-protocol runtime', () => {
    const stack = buildStack('App', {
      ChatAgent: containerRuntime({ ProtocolConfiguration: 'MCP' }),
    });
    expect(resolveAgentCoreTarget('App:ChatAgent', [stack]).protocol).toBe('MCP');
  });
});

describe('resolveAgentCoreTarget — JWT authorizer extraction', () => {
  it('extracts discoveryUrl + allowedAudience + allowedClients', () => {
    const stack = buildStack('App', {
      ChatAgent: containerRuntime({
        AuthorizerConfiguration: {
          CustomJWTAuthorizer: {
            DiscoveryUrl: 'https://idp.example.com/.well-known/openid-configuration',
            AllowedAudience: ['aud-1', 'aud-2'],
            AllowedClients: ['client-9'],
          },
        },
      }),
    });
    const resolved = resolveAgentCoreTarget('App:ChatAgent', [stack]);
    expect(resolved.jwtAuthorizer).toEqual({
      discoveryUrl: 'https://idp.example.com/.well-known/openid-configuration',
      allowedAudience: ['aud-1', 'aud-2'],
      allowedClients: ['client-9'],
    });
  });

  it('returns undefined when there is no AuthorizerConfiguration', () => {
    const stack = buildStack('App', { ChatAgent: containerRuntime() });
    expect(resolveAgentCoreTarget('App:ChatAgent', [stack]).jwtAuthorizer).toBeUndefined();
  });

  it('omits the audience/client allowlists when absent (discoveryUrl only)', () => {
    const stack = buildStack('App', {
      ChatAgent: containerRuntime({
        AuthorizerConfiguration: {
          CustomJWTAuthorizer: {
            DiscoveryUrl: 'https://idp.example.com/.well-known/openid-configuration',
          },
        },
      }),
    });
    expect(resolveAgentCoreTarget('App:ChatAgent', [stack]).jwtAuthorizer).toEqual({
      discoveryUrl: 'https://idp.example.com/.well-known/openid-configuration',
    });
  });

  it('skips (undefined) when DiscoveryUrl is an unresolved intrinsic', () => {
    const stack = buildStack('App', {
      ChatAgent: containerRuntime({
        AuthorizerConfiguration: {
          CustomJWTAuthorizer: { DiscoveryUrl: { Ref: 'SomeParam' } },
        },
      }),
    });
    expect(resolveAgentCoreTarget('App:ChatAgent', [stack]).jwtAuthorizer).toBeUndefined();
  });

  it('extracts AllowedScopes', () => {
    const stack = buildStack('App', {
      ChatAgent: containerRuntime({
        AuthorizerConfiguration: {
          CustomJWTAuthorizer: {
            DiscoveryUrl: 'https://idp.example.com/.well-known/openid-configuration',
            AllowedScopes: ['read', 'write'],
          },
        },
      }),
    });
    const resolved = resolveAgentCoreTarget('App:ChatAgent', [stack]);
    expect(resolved.jwtAuthorizer?.allowedScopes).toEqual(['read', 'write']);
  });

  it('extracts CustomClaims (STRING + EQUALS)', () => {
    const stack = buildStack('App', {
      ChatAgent: containerRuntime({
        AuthorizerConfiguration: {
          CustomJWTAuthorizer: {
            DiscoveryUrl: 'https://idp.example.com/.well-known/openid-configuration',
            CustomClaims: [
              {
                InboundTokenClaimName: 'department',
                InboundTokenClaimValueType: 'STRING',
                AuthorizingClaimMatchValue: {
                  ClaimMatchOperator: 'EQUALS',
                  ClaimMatchValue: { MatchValueString: 'engineering' },
                },
              },
            ],
          },
        },
      }),
    });
    expect(resolveAgentCoreTarget('App:ChatAgent', [stack]).jwtAuthorizer?.customClaims).toEqual([
      {
        name: 'department',
        valueType: 'STRING',
        operator: 'EQUALS',
        value: 'engineering',
      },
    ]);
  });

  it('extracts CustomClaims (STRING_ARRAY + CONTAINS)', () => {
    const stack = buildStack('App', {
      ChatAgent: containerRuntime({
        AuthorizerConfiguration: {
          CustomJWTAuthorizer: {
            DiscoveryUrl: 'https://idp.example.com/.well-known/openid-configuration',
            CustomClaims: [
              {
                InboundTokenClaimName: 'groups',
                InboundTokenClaimValueType: 'STRING_ARRAY',
                AuthorizingClaimMatchValue: {
                  ClaimMatchOperator: 'CONTAINS',
                  ClaimMatchValue: { MatchValueString: 'admins' },
                },
              },
            ],
          },
        },
      }),
    });
    expect(resolveAgentCoreTarget('App:ChatAgent', [stack]).jwtAuthorizer?.customClaims).toEqual([
      { name: 'groups', valueType: 'STRING_ARRAY', operator: 'CONTAINS', value: 'admins' },
    ]);
  });

  it('extracts CustomClaims (STRING_ARRAY + CONTAINS_ANY uses MatchValueStringList)', () => {
    const stack = buildStack('App', {
      ChatAgent: containerRuntime({
        AuthorizerConfiguration: {
          CustomJWTAuthorizer: {
            DiscoveryUrl: 'https://idp.example.com/.well-known/openid-configuration',
            CustomClaims: [
              {
                InboundTokenClaimName: 'roles',
                InboundTokenClaimValueType: 'STRING_ARRAY',
                AuthorizingClaimMatchValue: {
                  ClaimMatchOperator: 'CONTAINS_ANY',
                  ClaimMatchValue: { MatchValueStringList: ['admin', 'maintainer'] },
                },
              },
            ],
          },
        },
      }),
    });
    expect(resolveAgentCoreTarget('App:ChatAgent', [stack]).jwtAuthorizer?.customClaims).toEqual([
      {
        name: 'roles',
        valueType: 'STRING_ARRAY',
        operator: 'CONTAINS_ANY',
        value: ['admin', 'maintainer'],
      },
    ]);
  });

  it('skips a CustomClaims entry with an unknown ClaimMatchOperator (warn-and-keep-rest)', () => {
    const stack = buildStack('App', {
      ChatAgent: containerRuntime({
        AuthorizerConfiguration: {
          CustomJWTAuthorizer: {
            DiscoveryUrl: 'https://idp.example.com/.well-known/openid-configuration',
            CustomClaims: [
              {
                InboundTokenClaimName: 'unknown-op',
                InboundTokenClaimValueType: 'STRING',
                AuthorizingClaimMatchValue: {
                  ClaimMatchOperator: 'NOT_A_REAL_OP',
                  ClaimMatchValue: { MatchValueString: 'x' },
                },
              },
              {
                InboundTokenClaimName: 'department',
                InboundTokenClaimValueType: 'STRING',
                AuthorizingClaimMatchValue: {
                  ClaimMatchOperator: 'EQUALS',
                  ClaimMatchValue: { MatchValueString: 'eng' },
                },
              },
            ],
          },
        },
      }),
    });
    const claims = resolveAgentCoreTarget('App:ChatAgent', [stack]).jwtAuthorizer?.customClaims;
    expect(claims).toEqual([
      { name: 'department', valueType: 'STRING', operator: 'EQUALS', value: 'eng' },
    ]);
  });

  it('skips a CustomClaims entry with an unknown InboundTokenClaimValueType (warn-and-keep-rest)', () => {
    const stack = buildStack('App', {
      ChatAgent: containerRuntime({
        AuthorizerConfiguration: {
          CustomJWTAuthorizer: {
            DiscoveryUrl: 'https://idp.example.com/.well-known/openid-configuration',
            CustomClaims: [
              {
                InboundTokenClaimName: 'unknown-type',
                InboundTokenClaimValueType: 'NUMBER',
                AuthorizingClaimMatchValue: {
                  ClaimMatchOperator: 'EQUALS',
                  ClaimMatchValue: { MatchValueString: 'x' },
                },
              },
              {
                InboundTokenClaimName: 'department',
                InboundTokenClaimValueType: 'STRING',
                AuthorizingClaimMatchValue: {
                  ClaimMatchOperator: 'EQUALS',
                  ClaimMatchValue: { MatchValueString: 'eng' },
                },
              },
            ],
          },
        },
      }),
    });
    const claims = resolveAgentCoreTarget('App:ChatAgent', [stack]).jwtAuthorizer?.customClaims;
    expect(claims).toEqual([
      { name: 'department', valueType: 'STRING', operator: 'EQUALS', value: 'eng' },
    ]);
  });

  it('skips a CONTAINS_ANY entry whose MatchValueStringList is missing or empty', () => {
    const stack = buildStack('App', {
      ChatAgent: containerRuntime({
        AuthorizerConfiguration: {
          CustomJWTAuthorizer: {
            DiscoveryUrl: 'https://idp.example.com/.well-known/openid-configuration',
            CustomClaims: [
              {
                InboundTokenClaimName: 'roles',
                InboundTokenClaimValueType: 'STRING_ARRAY',
                AuthorizingClaimMatchValue: {
                  ClaimMatchOperator: 'CONTAINS_ANY',
                  ClaimMatchValue: { MatchValueStringList: [] },
                },
              },
            ],
          },
        },
      }),
    });
    expect(
      resolveAgentCoreTarget('App:ChatAgent', [stack]).jwtAuthorizer?.customClaims
    ).toBeUndefined();
  });

  it('skips a CustomClaims entry with no InboundTokenClaimName', () => {
    const stack = buildStack('App', {
      ChatAgent: containerRuntime({
        AuthorizerConfiguration: {
          CustomJWTAuthorizer: {
            DiscoveryUrl: 'https://idp.example.com/.well-known/openid-configuration',
            CustomClaims: [
              {
                // missing InboundTokenClaimName
                InboundTokenClaimValueType: 'STRING',
                AuthorizingClaimMatchValue: {
                  ClaimMatchOperator: 'EQUALS',
                  ClaimMatchValue: { MatchValueString: 'x' },
                },
              },
            ],
          },
        },
      }),
    });
    expect(
      resolveAgentCoreTarget('App:ChatAgent', [stack]).jwtAuthorizer?.customClaims
    ).toBeUndefined();
  });

  it('returns undefined when CustomClaims is not an array (defensive default)', () => {
    const stack = buildStack('App', {
      ChatAgent: containerRuntime({
        AuthorizerConfiguration: {
          CustomJWTAuthorizer: {
            DiscoveryUrl: 'https://idp.example.com/.well-known/openid-configuration',
            CustomClaims: 'not-an-array',
          },
        },
      }),
    });
    expect(
      resolveAgentCoreTarget('App:ChatAgent', [stack]).jwtAuthorizer?.customClaims
    ).toBeUndefined();
  });

  it('keeps every valid rule when CustomClaims has multiple entries', () => {
    const stack = buildStack('App', {
      ChatAgent: containerRuntime({
        AuthorizerConfiguration: {
          CustomJWTAuthorizer: {
            DiscoveryUrl: 'https://idp.example.com/.well-known/openid-configuration',
            CustomClaims: [
              {
                InboundTokenClaimName: 'department',
                InboundTokenClaimValueType: 'STRING',
                AuthorizingClaimMatchValue: {
                  ClaimMatchOperator: 'EQUALS',
                  ClaimMatchValue: { MatchValueString: 'eng' },
                },
              },
              {
                InboundTokenClaimName: 'groups',
                InboundTokenClaimValueType: 'STRING_ARRAY',
                AuthorizingClaimMatchValue: {
                  ClaimMatchOperator: 'CONTAINS',
                  ClaimMatchValue: { MatchValueString: 'admins' },
                },
              },
            ],
          },
        },
      }),
    });
    expect(resolveAgentCoreTarget('App:ChatAgent', [stack]).jwtAuthorizer?.customClaims).toEqual([
      { name: 'department', valueType: 'STRING', operator: 'EQUALS', value: 'eng' },
      { name: 'groups', valueType: 'STRING_ARRAY', operator: 'CONTAINS', value: 'admins' },
    ]);
  });
});

describe('pickAgentCoreCandidateStack', () => {
  it('returns the only stack when no prefix is given (single-stack app)', () => {
    const stack = buildStack('App', { ChatAgent: containerRuntime() });
    expect(pickAgentCoreCandidateStack('ChatAgent', [stack])?.stackName).toBe('App');
  });

  it('returns undefined when the prefix is omitted in a multi-stack app (ambiguous)', () => {
    const a = buildStack('A', { ChatAgent: containerRuntime() });
    const b = buildStack('B', { Other: containerRuntime() });
    expect(pickAgentCoreCandidateStack('ChatAgent', [a, b])).toBeUndefined();
  });

  it('resolves the stack from a stack-qualified target', () => {
    const a = buildStack('A', { ChatAgent: containerRuntime() });
    const b = buildStack('B', { Other: containerRuntime() });
    expect(pickAgentCoreCandidateStack('B:Other', [a, b])?.stackName).toBe('B');
  });

  it('returns undefined when the stack pattern matches nothing', () => {
    const stack = buildStack('App', { ChatAgent: containerRuntime() });
    expect(pickAgentCoreCandidateStack('Missing:ChatAgent', [stack])).toBeUndefined();
  });
});

describe('resolveAgentCoreTarget — assembly-chosen identifiers render through displayIdent (#761)', () => {
  it('renders a plain logical id bare', () => {
    const stack = buildStack('App', {
      ChatAgent: containerRuntime({ ProtocolConfiguration: 'BOGUS' }),
    });
    expect(() => resolveAgentCoreTarget('ChatAgent', [stack])).toThrow(
      'AgentCore Runtime ChatAgent in App uses the BOGUS protocol.'
    );
  });

  it('renders a logical id that could forge a boundary as one JSON literal', () => {
    const stack = buildStack('App', {
      "a' b": containerRuntime({ ProtocolConfiguration: 'BOGUS' }),
    });
    expect(() => resolveAgentCoreTarget("App:a' b", [stack])).toThrow(
      `AgentCore Runtime "a' b" in App uses the BOGUS protocol.`
    );
  });

  it('renders a control character in a logical id as a space inside a JSON literal', () => {
    const stack = buildStack('App', {
      'x\u001b[2Kforged': containerRuntime({ ProtocolConfiguration: 'BOGUS' }),
    });
    expect(() => resolveAgentCoreTarget('App:x\u001b[2Kforged', [stack])).toThrow(
      'AgentCore Runtime "x [2Kforged" in App uses the BOGUS protocol.'
    );
  });
});

// go-to-k/cdk-local#902: the runtime's mixed-mode workload, found before the
// `--from-cfn-stack` provider is built.
describe('agentCoreTargetWorkload', () => {
  it('names the runtime by logical ID and aws:cdk:path, by either target form', () => {
    const stacks = [
      buildStack('S', { Agent1234: withPath(containerRuntime(), 'S/Agent/Runtime') }),
    ];
    const want = { logicalId: 'Agent1234', cdkPath: 'S/Agent/Runtime' };
    expect(agentCoreTargetWorkload('S/Agent', stacks)).toEqual(want);
    expect(agentCoreTargetWorkload('Agent1234', stacks)).toEqual(want);
    expect(agentCoreTargetWorkload('S/Missing', stacks)).toBeUndefined();
  });
});

// go-to-k/cdk-local#1010: a Cognito-backed CustomJWTAuthorizer synthesizes
// its DiscoveryUrl as a Fn::Join and its AllowedClients as `Ref <Client>`.
describe('resolveAgentCoreTarget — intrinsic JWT authorizer settings (#1010)', () => {
  const COGNITO_DISCOVERY = {
    'Fn::Join': [
      '',
      [
        'https://cognito-idp.',
        { Ref: 'AWS::Region' },
        '.amazonaws.com/',
        { Ref: 'Pool' },
        '/.well-known/openid-configuration',
      ],
    ],
  };
  const STATE_CONTEXT = {
    pseudoParameters: { region: 'eu-west-1', accountId: '123456789012', partition: 'aws' },
    stateResources: {
      Pool: { physicalId: 'eu-west-1_AbC123', resourceType: 'AWS::Cognito::UserPool', properties: {} },
      Client: { physicalId: 'client123', resourceType: 'AWS::Cognito::UserPoolClient', properties: {} },
    },
  } as never;

  function cognitoRuntime(authorizer: unknown): StackInfo {
    return buildStack('App', {
      ChatAgent: containerRuntime({ AuthorizerConfiguration: authorizer }),
    });
  }

  function warnings(run: () => void): string[] {
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
    try {
      run();
      return warn.mock.calls.map((c) => String(c[0]));
    } finally {
      warn.mockRestore();
    }
  }

  it('resolves DiscoveryUrl and AllowedClients from the deployed state', () => {
    const stack = cognitoRuntime({
      CustomJWTAuthorizer: { DiscoveryUrl: COGNITO_DISCOVERY, AllowedClients: [{ Ref: 'Client' }] },
    });
    let resolved: ReturnType<typeof resolveAgentCoreTarget> | undefined;
    const messages = warnings(() => {
      resolved = resolveAgentCoreTarget('App:ChatAgent', [stack], STATE_CONTEXT);
    });
    expect(resolved?.jwtAuthorizer).toEqual({
      discoveryUrl:
        'https://cognito-idp.eu-west-1.amazonaws.com/eu-west-1_AbC123/.well-known/openid-configuration',
      allowedClients: ['client123'],
    });
    expect(messages).toEqual([]);
  });

  it('serves unauthenticated without state, warning that names the runtime, its endpoints and DiscoveryUrl', () => {
    const stack = cognitoRuntime({
      CustomJWTAuthorizer: { DiscoveryUrl: COGNITO_DISCOVERY, AllowedClients: [{ Ref: 'Client' }] },
    });
    let resolved: ReturnType<typeof resolveAgentCoreTarget> | undefined;
    const messages = warnings(() => {
      resolved = resolveAgentCoreTarget('App:ChatAgent', [stack]);
    });
    expect(resolved?.jwtAuthorizer).toBeUndefined();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatch(
      /AgentCore Runtime ChatAgent: CustomJWTAuthorizer\.DiscoveryUrl could not be resolved \(no deployed-state source is active\), so its inbound endpoints \(\/invocations, and the \/ws bridge of a warm serve\) are served WITHOUT inbound JWT verification/
    );
    expect(messages[0]).not.toContain('invoke-agentcore');
  });

  it('names the state load failure when the state source could not load', () => {
    const stack = cognitoRuntime({ CustomJWTAuthorizer: { DiscoveryUrl: COGNITO_DISCOVERY } });
    const messages = warnings(() =>
      resolveAgentCoreTarget('App:ChatAgent', [stack], {
        stateLoadFailureMessage: 'Stack App does not exist',
      } as never)
    );
    expect(messages[0]).toContain("the stack's deployed state did not load: Stack App does not exist");
  });

  it('warns for an Fn::If AuthorizerConfiguration instead of dropping it silently', () => {
    const stack = cognitoRuntime({
      'Fn::If': ['UseAuth', { CustomJWTAuthorizer: { DiscoveryUrl: 'https://x' } }, { Ref: 'AWS::NoValue' }],
    });
    let resolved: ReturnType<typeof resolveAgentCoreTarget> | undefined;
    const messages = warnings(() => {
      resolved = resolveAgentCoreTarget('App:ChatAgent', [stack], STATE_CONTEXT);
    });
    expect(resolved?.jwtAuthorizer).toBeUndefined();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatch(/AuthorizerConfiguration is an intrinsic \(Fn::If\).*WITHOUT inbound JWT verification/);
  });

  it('drops the audience / client check, warned, when an AllowedClients entry stays unresolved', () => {
    const stack = cognitoRuntime({
      CustomJWTAuthorizer: {
        DiscoveryUrl: 'https://idp.example.com/.well-known/openid-configuration',
        AllowedAudience: ['aud-1'],
        AllowedClients: [{ Ref: 'Client' }],
      },
    });
    let resolved: ReturnType<typeof resolveAgentCoreTarget> | undefined;
    const messages = warnings(() => {
      resolved = resolveAgentCoreTarget('App:ChatAgent', [stack]);
    });
    expect(resolved?.jwtAuthorizer).toEqual({
      discoveryUrl: 'https://idp.example.com/.well-known/openid-configuration',
    });
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatch(
      /CustomJWTAuthorizer AllowedClients \[0\] could not be resolved .*the token audience \/ client is NOT checked/
    );
  });

  it('warns for a CustomJWTAuthorizer that is itself an intrinsic', () => {
    const stack = cognitoRuntime({
      CustomJWTAuthorizer: { 'Fn::If': ['UseAuth', { DiscoveryUrl: 'https://x' }, { Ref: 'AWS::NoValue' }] },
    });
    let resolved: ReturnType<typeof resolveAgentCoreTarget> | undefined;
    const messages = warnings(() => {
      resolved = resolveAgentCoreTarget('App:ChatAgent', [stack], STATE_CONTEXT);
    });
    expect(resolved?.jwtAuthorizer).toBeUndefined();
    expect(messages[0]).toMatch(/CustomJWTAuthorizer is an intrinsic \(Fn::If\).*WITHOUT inbound JWT verification/);
  });

  it('warns for an AuthorizerConfiguration with no CustomJWTAuthorizer', () => {
    const stack = cognitoRuntime({ SomeFutureAuthorizer: { Foo: 'bar' } });
    const messages = warnings(() => resolveAgentCoreTarget('App:ChatAgent', [stack]));
    expect(messages[0]).toMatch(
      /AuthorizerConfiguration declares no CustomJWTAuthorizer \(keys: SomeFutureAuthorizer\).*WITHOUT inbound JWT verification/
    );
  });

  it('does not resolve a DiscoveryUrl from a SecureString parameter (it would be printed)', () => {
    const stack = cognitoRuntime({ CustomJWTAuthorizer: { DiscoveryUrl: { Ref: 'SecretUrl' } } });
    let resolved: ReturnType<typeof resolveAgentCoreTarget> | undefined;
    const messages = warnings(() => {
      resolved = resolveAgentCoreTarget('App:ChatAgent', [stack], {
        stateResources: {},
        stateParameters: { SecretUrl: 'https://secret.example.com/.well-known/openid-configuration', PlainUrl: 'https://p' },
        stateSensitiveParameters: ['SecretUrl'],
      } as never);
    });
    expect(resolved?.jwtAuthorizer).toBeUndefined();
    expect(messages[0]).toContain('CustomJWTAuthorizer.DiscoveryUrl could not be resolved');
    expect(messages.join('\n')).not.toContain('secret.example.com');
    const plain = cognitoRuntime({ CustomJWTAuthorizer: { DiscoveryUrl: { Ref: 'PlainUrl' } } });
    warnings(() => {
      resolved = resolveAgentCoreTarget('App:ChatAgent', [plain], {
        stateResources: {},
        stateParameters: { SecretUrl: 'x', PlainUrl: 'https://p' },
        stateSensitiveParameters: ['SecretUrl'],
      } as never);
    });
    expect(resolved?.jwtAuthorizer?.discoveryUrl).toBe('https://p');
  });

  it('keeps the resolved scopes and warns for an unresolved one', () => {
    const stack = cognitoRuntime({
      CustomJWTAuthorizer: {
        DiscoveryUrl: 'https://idp.example.com/.well-known/openid-configuration',
        AllowedScopes: ['read', { Ref: 'ScopeParam' }],
      },
    });
    let resolved: ReturnType<typeof resolveAgentCoreTarget> | undefined;
    const messages = warnings(() => {
      resolved = resolveAgentCoreTarget('App:ChatAgent', [stack], STATE_CONTEXT);
    });
    expect(resolved?.jwtAuthorizer?.allowedScopes).toEqual(['read']);
    expect(messages[0]).toMatch(/AllowedScopes \[1\] could not be resolved/);
  });
});

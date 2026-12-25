import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const { buildContainerImageMock, manifestRef } = vi.hoisted(() => ({
  buildContainerImageMock: vi.fn(async () => 'cdkl-agent:local'),
  manifestRef: { value: undefined as unknown },
}));

vi.mock('../../../src/assets/asset-manifest-loader.js', async (importActual) => ({
  ...(await importActual<object>()),
  AssetManifestLoader: class {
    async loadStackManifest(): Promise<unknown> {
      return manifestRef.value;
    }
  },
}));
vi.mock('../../../src/local/docker-image-builder.js', async (importActual) => ({
  ...(await importActual<object>()),
  buildContainerImage: buildContainerImageMock,
}));

const { resolveAgentCoreImage } = await import('../../../src/cli/commands/local-invoke-agentcore.js');
const { DockerImageReferenceError } = await import('../../../src/utils/docker-image-operand.js');
import type { ResolvedAgentCoreRuntime } from '../../../src/local/agentcore-resolver.js';

const HASH = 'a'.repeat(64);

function runtime(containerUri: string): ResolvedAgentCoreRuntime {
  return {
    stack: { stackName: 'App', assetManifestPath: '/cdk.out/App.assets.json' },
    logicalId: 'ChatAgent',
    resource: { Type: 'AWS::BedrockAgentCore::Runtime', Properties: {} },
    environmentVariables: {},
    protocol: 'HTTP',
    containerUri,
  } as unknown as ResolvedAgentCoreRuntime;
}

beforeEach(() => {
  buildContainerImageMock.mockClear();
  manifestRef.value = { dockerImages: { [HASH]: { source: { directory: 'asset' } } } };
});

describe('invoke-agentcore image operand check and the fromAsset manifest match', () => {
  it('builds an unsubstituted fromAsset ContainerUri that matches a manifest entry', async () => {
    const uri =
      '${AWS::AccountId}.dkr.ecr.${AWS::Region}.${AWS::URLSuffix}/cdk-hnb659fds-container-assets-' +
      '${AWS::AccountId}-${AWS::Region}:' +
      HASH;
    await expect(
      resolveAgentCoreImage(runtime(uri), { pull: true, build: true } as never, 'linux/arm64')
    ).resolves.toBe('cdkl-agent:local');
    expect(buildContainerImageMock).toHaveBeenCalledTimes(1);
  });

  it('still refuses an option-shaped ContainerUri that matches no manifest entry', async () => {
    await expect(
      resolveAgentCoreImage(runtime('--privileged'), { pull: true, build: true } as never, 'linux/arm64')
    ).rejects.toBeInstanceOf(DockerImageReferenceError);
    expect(buildContainerImageMock).not.toHaveBeenCalled();
  });
});

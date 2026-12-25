import { describe, expect, it, vi } from 'vite-plus/test';
import { warnUnenforcedMutualTls } from '../../../src/cli/commands/local-start-api.js';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';
import { getLogger } from '../../../src/utils/logger.js';

function stack(resources: Record<string, unknown>): StackInfo {
  return {
    stackName: 'S',
    displayName: 'S',
    artifactId: 'S',
    template: { Resources: resources },
    dependencyNames: [],
  } as unknown as StackInfo;
}

describe('warnUnenforcedMutualTls', () => {
  it('warns for each custom domain that requires mutual TLS, and only those', () => {
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
    warnUnenforcedMutualTls([
      stack({
        Rest: {
          Type: 'AWS::ApiGateway::DomainName',
          Properties: { MutualTlsAuthentication: { TruststoreUri: 's3://b/t.pem' } },
        },
        Http: {
          Type: 'AWS::ApiGatewayV2::DomainName',
          Properties: { MutualTlsAuthentication: { TruststoreUri: 's3://b/t.pem' } },
        },
        Plain: { Type: 'AWS::ApiGateway::DomainName', Properties: {} },
      }),
    ]);
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('S/Rest requires mutual TLS');
    expect(lines[1]).toContain('S/Http requires mutual TLS');
    expect(lines.join('\n')).toContain('--mtls-truststore');
    warn.mockRestore();
  });
});

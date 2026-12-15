/**
 * go-to-k/cdk-local#1058: a state-backed env substitution that reads a
 * credential attribute (by the shared table or its name) flags the key
 * sensitive, so it reaches the container through the env file, not argv.
 */
import { describe, expect, it } from 'vite-plus/test';
import {
  substituteEnvVarsFromState,
  substituteEnvVarsFromStateAsync,
} from '../../../src/local/state-resolver.js';
import type { ResourceState } from '../../../src/types/state.js';

const record = (resourceType: string, attributes: Record<string, unknown>): ResourceState =>
  ({ physicalId: 'id', resourceType, properties: {}, attributes }) as ResourceState;

const resources = {
  Stream: record('AWS::IVS::StreamKey', { Value: 'sk_plaintext', Arn: 'arn:aws:ivs:key' }),
  Key: record('AWS::IAM::AccessKey', { SecretAccessKey: 'wJalr' }),
  Hook: record('AWS::CodePipeline::Webhook', { Url: 'https://hook?token=x' }),
};

const env = {
  STREAM_KEY: { 'Fn::GetAtt': ['Stream', 'Value'] },
  JOINED: { 'Fn::Join': ['', ['k=', { 'Fn::GetAtt': 'Key.SecretAccessKey' }]] },
  SUB: { 'Fn::Sub': 'u=${Hook.Url}' },
  SHADOWED: { 'Fn::Sub': ['u=${Hook.Url}', { 'Hook.Url': 'local' }] },
  ARN: { 'Fn::GetAtt': ['Stream', 'Arn'] },
  // A binding the template never references is not substituted.
  UNUSED: { 'Fn::Sub': ['plain', { K: { 'Fn::GetAtt': ['Stream', 'Value'] } }] },
  USED: { 'Fn::Sub': ['k=${K}', { K: { 'Fn::GetAtt': ['Stream', 'Value'] } }] },
};

describe('state env substitution judges credential attributes', () => {
  it('sync: flags every credential read and nothing else', () => {
    const { env: out, audit } = substituteEnvVarsFromState(env, resources);
    expect(out['STREAM_KEY']).toBe('sk_plaintext');
    expect(out['SHADOWED']).toBe('u=local');
    expect(out['UNUSED']).toBe('plain');
    expect([...audit.sensitiveKeys].sort()).toEqual(['JOINED', 'STREAM_KEY', 'SUB', 'USED']);
  });

  it('async: flags every credential read and nothing else', async () => {
    const { audit } = await substituteEnvVarsFromStateAsync(env, { resources });
    expect([...audit.sensitiveKeys].sort()).toEqual(['JOINED', 'STREAM_KEY', 'SUB', 'USED']);
  });
});

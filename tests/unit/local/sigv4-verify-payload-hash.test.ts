import { createHash } from 'node:crypto';
import { Sha256 } from '@aws-crypto/sha256-js';
import { SignatureV4 } from '@smithy/signature-v4';
import { describe, expect, it } from 'vite-plus/test';
import {
  verifySigV4,
  type ResolvedCredentials,
  type SigV4VerifyRequest,
} from '../../../src/local/sigv4-verify.js';

const NOW = new Date('2026-01-01T00:00:00Z');
const CREDS: ResolvedCredentials = {
  accessKeyId: 'AKIALOCALEXAMPLE',
  secretAccessKey: 'local-secret',
};
const loadLocal = async (): Promise<ResolvedCredentials> => CREDS;
const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

async function sign(
  body: string,
  extraHeaders?: Record<string, string>
): Promise<Record<string, string>> {
  const signer = new SignatureV4({
    applyChecksum: extraHeaders !== undefined,
    credentials: CREDS,
    region: 'us-east-1',
    service: 'execute-api',
    sha256: Sha256,
  });
  const signed = await signer.sign(
    {
      method: 'POST',
      protocol: 'http:',
      hostname: '127.0.0.1',
      port: 3000,
      path: '/items',
      headers: { host: '127.0.0.1:3000', ...(extraHeaders ?? {}) },
      body,
    } as never,
    { signingDate: NOW }
  );
  return Object.fromEntries(
    Object.entries(signed.headers as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])
  );
}

function request(headers: Record<string, string>, body: string): SigV4VerifyRequest {
  return { method: 'POST', rawUrl: '/items', headers, body: Buffer.from(body) };
}

const verify = (req: SigV4VerifyRequest): ReturnType<typeof verifySigV4> =>
  verifySigV4(req, loadLocal, { now: () => NOW, strict: true });

describe('verifySigV4 — x-amz-content-sha256', () => {
  it('allows a signed hex digest that equals the body hash', async () => {
    const headers = await sign('{"a":1}', { 'x-amz-content-sha256': sha('{"a":1}') });
    expect(headers['authorization']).toContain('x-amz-content-sha256');
    expect((await verify(request(headers, '{"a":1}'))).allow).toBe(true);
  });

  it('denies a signed hex digest that does not equal the body hash', async () => {
    const headers = await sign('{"a":1}', { 'x-amz-content-sha256': sha('{"a":1}') });
    expect((await verify(request(headers, '{"a":2}'))).allow).toBe(false);
  });

  it('denies a signed digest mismatch even on the warn-and-pass foreign-identity path', async () => {
    const headers = await sign('{"a":1}', { 'x-amz-content-sha256': sha('{"a":1}') });
    const foreign = async (): Promise<ResolvedCredentials> => ({
      accessKeyId: 'AKIAOTHER',
      secretAccessKey: 'x',
    });
    const result = await verifySigV4(request(headers, '{"a":2}'), foreign, { now: () => NOW });
    expect(result.allow).toBe(false);
  });

  it('allows a signed UNSIGNED-PAYLOAD with any body', async () => {
    const headers = await sign('ignored', { 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD' });
    expect((await verify(request(headers, 'a different body'))).allow).toBe(true);
  });

  it('ignores an unsigned digest header and hashes the body instead', async () => {
    const headers = await sign('{"a":1}');
    expect(headers['authorization']).not.toContain('x-amz-content-sha256');
    const withHeader = { ...headers, 'x-amz-content-sha256': sha('{"a":1}') };
    expect((await verify(request(withHeader, '{"a":1}'))).allow).toBe(true);
    expect((await verify(request(withHeader, '{"a":2}'))).allow).toBe(false);
  });

  it('ignores an unsigned UNSIGNED-PAYLOAD header', async () => {
    const headers = await sign('{"a":1}');
    const withHeader = { ...headers, 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD' };
    expect((await verify(request(withHeader, '{"a":2}'))).allow).toBe(false);
  });
});

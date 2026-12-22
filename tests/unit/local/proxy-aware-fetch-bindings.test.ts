import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResolvedArnLambdaLayer } from '../../../src/local/lambda-resolver.js';

/**
 * Use .invalid hosts so a reverted call site never reaches AWS. Assert the binding before the
 * outcome, capturing any rejection.
 */

const { proxyAwareFetchMock } = vi.hoisted(() => ({ proxyAwareFetchMock: vi.fn() }));

vi.mock('../../../src/utils/aws-proxy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/utils/aws-proxy.js')>()),
  proxyAwareFetch: proxyAwareFetchMock,
}));

const { materializeLayerFromArn } = await import('../../../src/local/layer-arn-materializer.js');
const { createJwksCache, verifyJwtViaDiscovery } = await import(
  '../../../src/local/cognito-jwt.js'
);
const { getLogger, setLogger } = await import('../../../src/utils/logger.js');

function emptyZip(): Buffer {
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  return eocd;
}

const PRESIGNED_URL =
  'https://awslambda-layers.s3.us-east-1.amazonaws.invalid/snapshots/l.zip?X-Amz-Signature=deadbeef';
const JWKS_URL = 'https://cognito-idp.us-east-1.amazonaws.invalid/pool/.well-known/jwks.json';
const DISCOVERY_URL = 'https://idp.invalid/.well-known/openid-configuration';

const layer: ResolvedArnLambdaLayer = {
  kind: 'arn',
  logicalId: 'arn:aws:lambda:us-east-1:111122223333:layer:MyLayer:3',
  arn: 'arn:aws:lambda:us-east-1:111122223333:layer:MyLayer:3',
  region: 'us-east-1',
  accountId: '111122223333',
  name: 'MyLayer',
  version: '3',
};

const cleanupDirs: string[] = [];

afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  proxyAwareFetchMock.mockReset();
});

describe('proxy-aware fetch call-site bindings (issue #647)', () => {
  it('the layer ZIP download goes through proxyAwareFetch when no fetchZip seam is supplied', async () => {
    proxyAwareFetchMock.mockResolvedValue(new Response(emptyZip(), { status: 200 }));

    const outcome = await materializeLayerFromArn(layer, {
      lambdaClientFactory: () => ({
        send: async () => ({ Content: { Location: PRESIGNED_URL } }),
      }),
    }).catch((err: unknown) => err);

    expect(proxyAwareFetchMock).toHaveBeenCalledTimes(1);
    expect(proxyAwareFetchMock).toHaveBeenCalledWith(PRESIGNED_URL);
    expect(outcome).toEqual(expect.any(String));
    cleanupDirs.push(outcome as string);
  });

  it('the JWKS cache reads through proxyAwareFetch when no fetchImpl seam is supplied', async () => {
    proxyAwareFetchMock.mockResolvedValue(
      new Response(JSON.stringify({ keys: [] }), { status: 200 })
    );

    const entry = await createJwksCache().fetchAndCache(JWKS_URL);

    expect(proxyAwareFetchMock).toHaveBeenCalledWith(JWKS_URL, { timeoutMs: 10_000 });
    expect(entry.passThrough).toBe(false);
  });

  it('flattens a multi-line transport error out of the layer-download failure', async () => {
    proxyAwareFetchMock.mockRejectedValue(
      new Error('connect ECONNREFUSED 10.0.0.1:3128\nWARN: forged second line\r\nthird')
    );

    const err = await materializeLayerFromArn(layer, {
      lambdaClientFactory: () => ({
        send: async () => ({ Content: { Location: PRESIGNED_URL } }),
      }),
    }).catch((e: unknown) => e as Error);

    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain('failed to download layer ZIP');
    expect(err.message).not.toMatch(/[\r\n]/);
    expect(err.message).toContain('forged second line');
  });

  it('flattens a multi-line transport error out of the JWKS-unreachable warn', async () => {
    const warn = vi.fn();
    const previous = getLogger();
    setLogger({ ...previous, warn, child: () => ({ ...previous, warn }) } as never);
    try {
      proxyAwareFetchMock.mockRejectedValue(
        new Error('self-signed certificate\nWARN: forged\nline')
      );
      const entry = await createJwksCache().fetchAndCache(JWKS_URL);
      expect(entry.passThrough).toBe(true);
    } finally {
      setLogger(previous);
    }
    const line = warn.mock.calls.map((c) => String(c[0])).find((l) => l.includes('JWKS unreachable'));
    expect(line).toBeDefined();
    expect(line).not.toMatch(/[\r\n]/);
    expect(line).toContain('forged');
  });

  it('flattens a multi-line transport error out of the OIDC-discovery warn', async () => {
    const warn = vi.fn();
    const previous = getLogger();
    setLogger({ ...previous, warn, child: () => ({ ...previous, warn }) } as never);
    try {
      proxyAwareFetchMock.mockRejectedValue(
        new Error('tunneling socket could not be established\nWARN: forged\r\nline')
      );
      await verifyJwtViaDiscovery(
        { kind: 'discovery', discoveryUrl: DISCOVERY_URL, allowedAudience: ['aud'] },
        'Bearer not.a.jwt',
        createJwksCache({ fetchImpl: async () => new Response('{"keys":[]}', { status: 200 }) })
      );
    } finally {
      setLogger(previous);
    }
    const line = warn.mock.calls
      .map((c) => String(c[0]))
      .find((l) => l.includes('OIDC discovery unreachable'));
    expect(line).toBeDefined();
    expect(line).not.toMatch(/[\r\n]/);
    expect(line).toContain('forged');
  });

  it('caps an enormous transport error rather than relaying it whole', async () => {
    proxyAwareFetchMock.mockRejectedValue(new Error('z'.repeat(5000)));

    const err = await materializeLayerFromArn(layer, {
      lambdaClientFactory: () => ({
        send: async () => ({ Content: { Location: PRESIGNED_URL } }),
      }),
    }).catch((e: unknown) => e as Error);

    expect(err.message.length).toBeLessThan(1000);
    expect(err.message).toContain('truncated');
  });

  it('OIDC discovery reads through proxyAwareFetch when no fetchImpl seam is supplied', async () => {
    proxyAwareFetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          issuer: 'https://idp.invalid',
          jwks_uri: 'https://idp.invalid/.well-known/jwks.json',
        }),
        { status: 200 }
      )
    );

    await verifyJwtViaDiscovery(
      { kind: 'discovery', discoveryUrl: DISCOVERY_URL, allowedAudience: ['aud'] },
      'Bearer not.a.jwt',
      // The JWKS fetch is seamed so only the discovery read reaches the mock.
      createJwksCache({ fetchImpl: async () => new Response('{"keys":[]}', { status: 200 }) })
    );

    expect(proxyAwareFetchMock).toHaveBeenCalledTimes(1);
    expect(proxyAwareFetchMock).toHaveBeenCalledWith(DISCOVERY_URL, { timeoutMs: 10_000 });
  });
});

import { generateKeyPairSync, createSign } from 'node:crypto';
import { describe, expect, it, vi } from 'vite-plus/test';
import {
  buildCognitoJwksUrl,
  buildJwksUrlFromIssuer,
  createJwksCache,
  shouldWarn,
  verifyCognitoJwt,
  verifyJwtAuthorizer,
  verifyJwtViaDiscovery,
  WARN_REEMIT_INTERVAL_MS,
} from '../../../src/local/cognito-jwt.js';
import type {
  CognitoUserPoolAuthorizer,
  JwtAuthorizer,
} from '../../../src/local/authorizer-resolver.js';

/**
 * Test helper: produce an RSA keypair, an RFC 7518 JWK for the public
 * half, and a sign() that mints an RS256-signed JWT for the given header
 * + payload. We use this fixture for end-to-end JWT-verify tests.
 */
function makeJwtFixture(): {
  jwk: { kid: string; kty: string; n: string; e: string };
  sign: (header: Record<string, unknown>, payload: Record<string, unknown>) => string;
} {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' }) as Record<string, string>;
  const fullJwk = {
    kid: 'test-kid',
    kty: jwk['kty']!,
    n: jwk['n']!,
    e: jwk['e']!,
  };
  return {
    jwk: fullJwk,
    sign(header, payload) {
      const headerB64 = base64Url(Buffer.from(JSON.stringify({ ...header, kid: 'test-kid', alg: 'RS256' })));
      const payloadB64 = base64Url(Buffer.from(JSON.stringify(payload)));
      const signingInput = `${headerB64}.${payloadB64}`;
      const signer = createSign('RSA-SHA256');
      signer.update(signingInput);
      signer.end();
      const sigB64 = base64Url(signer.sign(privateKey));
      return `${signingInput}.${sigB64}`;
    },
  };
}

function base64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

const COGNITO_AUTH: CognitoUserPoolAuthorizer = {
  kind: 'cognito',
  logicalId: 'Auth',
  pools: [
    {
      userPoolArn: 'arn:aws:cognito-idp:us-east-1:111:userpool/us-east-1_x',
      region: 'us-east-1',
      userPoolId: 'us-east-1_x',
    },
  ],
  userPoolArn: 'arn:aws:cognito-idp:us-east-1:111:userpool/us-east-1_x',
  region: 'us-east-1',
  userPoolId: 'us-east-1_x',
  declaredAt: 'S/Method',
};

const JWT_AUTH: JwtAuthorizer = {
  kind: 'jwt',
  logicalId: 'Auth',
  issuer: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_x',
  audience: ['test-audience'],
  region: 'us-east-1',
  userPoolId: 'us-east-1_x',
  declaredAt: 'S/Route',
};

describe('JWKS URL builders', () => {
  it('buildCognitoJwksUrl', () => {
    expect(buildCognitoJwksUrl('us-east-1', 'us-east-1_xyz')).toBe(
      'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_xyz/.well-known/jwks.json'
    );
  });
  it('buildJwksUrlFromIssuer strips trailing slash', () => {
    expect(buildJwksUrlFromIssuer('https://issuer.example.com/')).toBe(
      'https://issuer.example.com/.well-known/jwks.json'
    );
    expect(buildJwksUrlFromIssuer('https://issuer.example.com')).toBe(
      'https://issuer.example.com/.well-known/jwks.json'
    );
  });
});

describe('createJwksCache — JWKS fetch failure → pass-through', () => {
  it('warns and falls back to pass-through when fetch throws', async () => {
    const cache = createJwksCache({
      fetchImpl: async () => {
        throw new Error('connect ECONNREFUSED');
      },
    });
    const entry = await cache.fetchAndCache('https://no.example/jwks.json');
    expect(entry.passThrough).toBe(true);
    expect(entry.byKid.size).toBe(0);
  });

  it('caches successful fetches by URL', async () => {
    const fetchImpl = async (): Promise<{
      ok: boolean;
      status: number;
      text: () => Promise<string>;
    }> => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          keys: [{ kid: 'k1', kty: 'RSA', n: 'n', e: 'AQAB' }],
        }),
    });
    let now = 0;
    const cache = createJwksCache({ fetchImpl, now: () => now });
    const e1 = await cache.fetchAndCache('https://issuer/.well-known/jwks.json');
    expect(e1.byKid.has('k1')).toBe(true);
    expect(e1.passThrough).toBe(false);
    // Second call within TTL returns the same entry (no new fetch).
    const e2 = await cache.fetchAndCache('https://issuer/.well-known/jwks.json');
    expect(e2).toBe(e1);
  });
});

describe('verifyCognitoJwt — pass-through', () => {
  it('allows every JWT when JWKS is unreachable', async () => {
    const cache = createJwksCache({
      fetchImpl: async () => {
        throw new Error('boom');
      },
    });
    const fixture = makeJwtFixture();
    const token = fixture.sign(
      {},
      {
        sub: 'user-1',
        exp: Math.floor(Date.now() / 1000) + 3600,
        iss: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_x',
      }
    );
    const result = await verifyCognitoJwt(COGNITO_AUTH, `Bearer ${token}`, cache);
    expect(result.allow).toBe(true);
  });

  it('rejects a missing Authorization header', async () => {
    const cache = createJwksCache({
      fetchImpl: async () => {
        throw new Error('boom');
      },
    });
    const result = await verifyCognitoJwt(COGNITO_AUTH, undefined, cache);
    expect(result.allow).toBe(false);
  });

  it('rejects a non-Bearer Authorization header', async () => {
    const cache = createJwksCache({
      fetchImpl: async () => {
        throw new Error('boom');
      },
    });
    const result = await verifyCognitoJwt(COGNITO_AUTH, 'Basic xyz', cache);
    expect(result.allow).toBe(false);
  });
});

describe('verifyCognitoJwt — happy path with real JWKS', () => {
  it('verifies an RS256-signed token against the user pool JWKS', async () => {
    const fixture = makeJwtFixture();
    const cache = createJwksCache({
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ keys: [fixture.jwk] }),
      }),
    });
    const token = fixture.sign(
      {},
      {
        sub: 'user-1',
        exp: Math.floor(Date.now() / 1000) + 3600,
        iss: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_x',
      }
    );
    const result = await verifyCognitoJwt(COGNITO_AUTH, `Bearer ${token}`, cache);
    expect(result.allow).toBe(true);
    expect(result.principalId).toBe('user-1');
    expect((result.context as Record<string, unknown>)['sub']).toBe('user-1');
  });

  it('rejects an expired token', async () => {
    const fixture = makeJwtFixture();
    const cache = createJwksCache({
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ keys: [fixture.jwk] }),
      }),
    });
    const token = fixture.sign(
      {},
      {
        sub: 'user-1',
        exp: Math.floor(Date.now() / 1000) - 60,
        iss: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_x',
      }
    );
    const result = await verifyCognitoJwt(COGNITO_AUTH, `Bearer ${token}`, cache);
    expect(result.allow).toBe(false);
  });

  it('rejects a wrong issuer', async () => {
    const fixture = makeJwtFixture();
    const cache = createJwksCache({
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ keys: [fixture.jwk] }),
      }),
    });
    const token = fixture.sign(
      {},
      {
        sub: 'user-1',
        exp: Math.floor(Date.now() / 1000) + 3600,
        iss: 'https://attacker.example.com/x',
      }
    );
    const result = await verifyCognitoJwt(COGNITO_AUTH, `Bearer ${token}`, cache);
    expect(result.allow).toBe(false);
  });
});

describe('verifyJwtAuthorizer — audience check', () => {
  it('accepts a token whose aud matches the configured audience', async () => {
    const fixture = makeJwtFixture();
    const cache = createJwksCache({
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ keys: [fixture.jwk] }),
      }),
    });
    const token = fixture.sign(
      {},
      {
        sub: 'user-1',
        exp: Math.floor(Date.now() / 1000) + 3600,
        iss: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_x',
        aud: 'test-audience',
      }
    );
    const result = await verifyJwtAuthorizer(JWT_AUTH, `Bearer ${token}`, cache);
    expect(result.allow).toBe(true);
  });

  it('rejects a token whose aud does not match', async () => {
    const fixture = makeJwtFixture();
    const cache = createJwksCache({
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ keys: [fixture.jwk] }),
      }),
    });
    const token = fixture.sign(
      {},
      {
        sub: 'user-1',
        exp: Math.floor(Date.now() / 1000) + 3600,
        iss: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_x',
        aud: 'wrong-audience',
      }
    );
    const result = await verifyJwtAuthorizer(JWT_AUTH, `Bearer ${token}`, cache);
    expect(result.allow).toBe(false);
  });

  it('accepts client_id when aud is absent (Cognito access tokens)', async () => {
    const fixture = makeJwtFixture();
    const cache = createJwksCache({
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ keys: [fixture.jwk] }),
      }),
    });
    const token = fixture.sign(
      {},
      {
        sub: 'user-1',
        exp: Math.floor(Date.now() / 1000) + 3600,
        iss: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_x',
        client_id: 'test-audience',
      }
    );
    const result = await verifyJwtAuthorizer(JWT_AUTH, `Bearer ${token}`, cache);
    expect(result.allow).toBe(true);
  });
});

describe('verifyCognitoJwt — malformed token', () => {
  it('rejects a non-3-part token', async () => {
    const cache = createJwksCache({
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ keys: [] }),
      }),
    });
    const result = await verifyCognitoJwt(COGNITO_AUTH, 'Bearer abc.def', cache);
    expect(result.allow).toBe(false);
  });

  it('rejects a token whose kid is not in the JWKS', async () => {
    const fixture = makeJwtFixture();
    const cache = createJwksCache({
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({ keys: [{ kid: 'other-kid', kty: 'RSA', n: 'n', e: 'AQAB' }] }),
      }),
    });
    const token = fixture.sign(
      {},
      {
        sub: 'user-1',
        exp: Math.floor(Date.now() / 1000) + 3600,
        iss: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_x',
      }
    );
    const result = await verifyCognitoJwt(COGNITO_AUTH, `Bearer ${token}`, cache);
    expect(result.allow).toBe(false);
  });
});

/**
 * Should-fix #5: pass-through must accept every JWT including malformed
 * tokens (design says "every JWT accepted as if valid" → "every Bearer
 * token accepted"). Pre-fix the parseJwt check above the JWKS fetch
 * denied malformed tokens even in pass-through mode.
 */
describe('verifyCognitoJwt — pass-through accepts malformed tokens', () => {
  it('allows a non-JWT garbage token in pass-through mode', async () => {
    const cache = createJwksCache({
      fetchImpl: async () => {
        throw new Error('boom');
      },
    });
    const result = await verifyCognitoJwt(COGNITO_AUTH, 'Bearer not-a-jwt', cache);
    expect(result.allow).toBe(true);
    expect(result.principalId).toBe('unknown');
    expect(result.context).toEqual({});
  });

  it('allows a 2-part malformed token in pass-through mode', async () => {
    const cache = createJwksCache({
      fetchImpl: async () => {
        throw new Error('boom');
      },
    });
    const result = await verifyCognitoJwt(COGNITO_AUTH, 'Bearer abc.def', cache);
    expect(result.allow).toBe(true);
  });
});

/**
 * Security: a malformed Bearer token against a MULTI-pool authorizer
 * must reject (401) even when pool[0] would happily pass-through, so
 * unparseable / no-iss tokens cannot bypass the configured-issuer guard.
 * Closes the security review blocker on PR #488 (multi-pool federation).
 */
describe('verifyCognitoJwt — multi-pool federation safety on malformed tokens', () => {
  const MULTI_POOL_AUTH: CognitoUserPoolAuthorizer = {
    kind: 'cognito',
    logicalId: 'Auth',
    pools: [
      {
        userPoolArn: 'arn:aws:cognito-idp:us-east-1:111:userpool/us-east-1_x',
        region: 'us-east-1',
        userPoolId: 'us-east-1_x',
      },
      {
        userPoolArn: 'arn:aws:cognito-idp:us-east-1:111:userpool/us-east-1_y',
        region: 'us-east-1',
        userPoolId: 'us-east-1_y',
      },
    ],
    userPoolArn: 'arn:aws:cognito-idp:us-east-1:111:userpool/us-east-1_x',
    region: 'us-east-1',
    userPoolId: 'us-east-1_x',
    declaredAt: 'S/Method',
  };

  it('rejects malformed (unparseable) tokens under multi-pool even if pool[0] is pass-through', async () => {
    const cache = createJwksCache({
      fetchImpl: async () => {
        throw new Error('boom — both pools unreachable');
      },
    });
    const result = await verifyCognitoJwt(MULTI_POOL_AUTH, 'Bearer not-a-jwt', cache);
    expect(result.allow).toBe(false);
  });

  it('rejects 2-part malformed tokens under multi-pool even if pool[0] is pass-through', async () => {
    const cache = createJwksCache({
      fetchImpl: async () => {
        throw new Error('boom');
      },
    });
    const result = await verifyCognitoJwt(MULTI_POOL_AUTH, 'Bearer abc.def', cache);
    expect(result.allow).toBe(false);
  });
});

/**
 * Should-fix #7: a transient JWKS-fetch failure should NOT lock
 * pass-through for a full 1hr — short failure TTL (~60s default) means
 * the next minute's request retries the fetch.
 */
describe('createJwksCache — failure TTL is shorter than success TTL', () => {
  it('failure entry expires after the failure TTL, allowing a retry', async () => {
    let now = 0;
    let attempts = 0;
    const cache = createJwksCache({
      now: () => now,
      ttlMs: 60 * 60 * 1000, // 1hr success TTL
      failureTtlMs: 60 * 1000, // 60s failure TTL
      fetchImpl: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('blip');
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({ keys: [{ kid: 'k1', kty: 'RSA', n: 'n', e: 'AQAB' }] }),
        };
      },
    });
    const e1 = await cache.fetchAndCache('https://issuer/.well-known/jwks.json');
    expect(e1.passThrough).toBe(true);

    // 30s later: still in pass-through (within failure TTL).
    now = 30 * 1000;
    const e2 = await cache.fetchAndCache('https://issuer/.well-known/jwks.json');
    expect(e2).toBe(e1);
    expect(attempts).toBe(1);

    // 90s later: failure TTL expired, retry succeeds.
    now = 90 * 1000;
    const e3 = await cache.fetchAndCache('https://issuer/.well-known/jwks.json');
    expect(e3.passThrough).toBe(false);
    expect(e3.byKid.has('k1')).toBe(true);
    expect(attempts).toBe(2);
  });

  it('success TTL refreshes after the configured ttlMs (covers the existing-but-untested branch)', async () => {
    let now = 0;
    let fetchCalls = 0;
    const cache = createJwksCache({
      now: () => now,
      ttlMs: 1000, // 1s for fast test
      fetchImpl: async () => {
        fetchCalls += 1;
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              keys: [{ kid: `k${fetchCalls}`, kty: 'RSA', n: 'n', e: 'AQAB' }],
            }),
        };
      },
    });
    await cache.fetchAndCache('https://issuer/.well-known/jwks.json');
    expect(fetchCalls).toBe(1);

    // Advance now() past TTL — next fetchAndCache must re-fetch.
    now = 2000;
    const e2 = await cache.fetchAndCache('https://issuer/.well-known/jwks.json');
    expect(fetchCalls).toBe(2);
    expect(e2.byKid.has('k2')).toBe(true);
  });
});

/**
 * The existing test suite covered fetch THROW (network exception). This
 * pins the OTHER failure-mode branch: the response arrives but is HTTP
 * non-2xx (e.g. 500 from the JWKS endpoint).
 */
describe('createJwksCache — JWKS HTTP-error path', () => {
  it('falls through to pass-through when response.ok is false', async () => {
    const cache = createJwksCache({
      fetchImpl: async () => ({
        ok: false,
        status: 500,
        text: async () => 'Internal Server Error',
      }),
    });
    const entry = await cache.fetchAndCache('https://issuer/.well-known/jwks.json');
    expect(entry.passThrough).toBe(true);
    expect(entry.byKid.size).toBe(0);
  });
});

/**
 * Pin extractBearer's whitespace / case tolerance via verifyCognitoJwt:
 * the helper itself is private but every JWT path goes through it, so
 * verifying via the public surface is enough.
 */
describe('verifyCognitoJwt — extractBearer edge cases', () => {
  it('accepts a lowercase bearer scheme (case-insensitive)', async () => {
    const cache = createJwksCache({
      fetchImpl: async () => {
        throw new Error('boom');
      },
    });
    // Pass-through mode allows the "valid Bearer token" path; we only
    // care that extractBearer didn't reject the lowercase scheme.
    const result = await verifyCognitoJwt(COGNITO_AUTH, 'bearer xyz', cache);
    expect(result.allow).toBe(true);
  });

  it('accepts a Bearer scheme with double space before the token', async () => {
    const cache = createJwksCache({
      fetchImpl: async () => {
        throw new Error('boom');
      },
    });
    const result = await verifyCognitoJwt(COGNITO_AUTH, 'Bearer  xyz', cache);
    expect(result.allow).toBe(true);
  });

  it('accepts a raw token without the Bearer scheme, as the deployed authorizers do (#1015)', async () => {
    const fx = makeJwtFixture();
    const cache = createJwksCache({
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ keys: [fx.jwk] }) }),
    });
    const exp = Math.floor(Date.now() / 1000) + 600;
    const idToken = fx.sign({}, { iss: JWT_AUTH.issuer, aud: 'test-audience', exp });
    expect((await verifyCognitoJwt(COGNITO_AUTH, idToken, cache)).allow).toBe(true);
    expect((await verifyJwtAuthorizer(JWT_AUTH, idToken, cache)).allow).toBe(true);
  });

  it('rejects a bare Bearer scheme as no token, even in pass-through', async () => {
    const cache = createJwksCache({
      fetchImpl: async () => {
        throw new Error('boom');
      },
    });
    expect((await verifyCognitoJwt(COGNITO_AUTH, 'Bearer', cache)).allow).toBe(false);
  });

  it('marks a token whose signature does not verify as signatureInvalid (#1012)', async () => {
    const fx = makeJwtFixture();
    const cache = createJwksCache({
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ keys: [fx.jwk] }) }),
    });
    const token = fx.sign({}, { iss: JWT_AUTH.issuer, exp: Math.floor(Date.now() / 1000) + 600 });
    const [h, p] = token.split('.');
    const other = makeJwtFixture().sign({}, { iss: JWT_AUTH.issuer });
    const forged = `${h}.${p}.${other.split('.')[2]}`;
    const result = await verifyCognitoJwt(COGNITO_AUTH, `Bearer ${forged}`, cache);
    expect(result).toMatchObject({ allow: false, signatureInvalid: true });
    const expired = fx.sign({}, { iss: JWT_AUTH.issuer, exp: 1 });
    expect((await verifyCognitoJwt(COGNITO_AUTH, `Bearer ${expired}`, cache)).signatureInvalid).toBeUndefined();
  });

  it('rejects a Bearer scheme with no token (just whitespace)', async () => {
    const cache = createJwksCache({
      fetchImpl: async () => {
        throw new Error('boom');
      },
    });
    const result = await verifyCognitoJwt(COGNITO_AUTH, 'Bearer ', cache);
    expect(result.allow).toBe(false);
  });

  /**
   * Bearer regex tightened to `[A-Za-z0-9._\-]+` (JWT character class).
   * Pre-fix the regex was `(.+)`, so embedded whitespace in the header
   * (`Bearer foo bar`) captured `foo bar` as the token — the JWT parser
   * then quietly failed on the embedded space. Reject early at the
   * extract layer instead, which gives a cleaner 401.
   */
  it('rejects a Bearer header with embedded whitespace inside the token', async () => {
    const cache = createJwksCache({
      fetchImpl: async () => {
        throw new Error('boom');
      },
    });
    const result = await verifyCognitoJwt(COGNITO_AUTH, 'Bearer foo bar', cache);
    expect(result.allow).toBe(false);
  });

  it('accepts a real-looking JWT token (base64url + dots)', async () => {
    const cache = createJwksCache({
      fetchImpl: async () => {
        throw new Error('boom');
      },
    });
    // JWT character class: A-Z a-z 0-9 . _ -
    const result = await verifyCognitoJwt(
      COGNITO_AUTH,
      'Bearer eyJhbGciOiJSUzI1NiIsImtpZCI6ImtpZC0xIn0.eyJzdWIiOiJ1Iiwib2suaWdub3JlIjp0cnVlfQ.sig-abc_def',
      cache
    );
    expect(result.allow).toBe(true);
  });

  it('rejects a Bearer header containing non-JWT characters in the token', async () => {
    const cache = createJwksCache({
      fetchImpl: async () => {
        throw new Error('boom');
      },
    });
    // Quote chars / spaces / `=` / `+` / `/` are all outside the JWT class.
    expect((await verifyCognitoJwt(COGNITO_AUTH, 'Bearer "abc"', cache)).allow).toBe(false);
    expect((await verifyCognitoJwt(COGNITO_AUTH, 'Bearer abc=def', cache)).allow).toBe(false);
    expect((await verifyCognitoJwt(COGNITO_AUTH, 'Bearer a+b/c', cache)).allow).toBe(false);
  });
});

/**
 * Issue #456: multi-pool federation. The authorizer carries `pools: [1+]`;
 * verifyCognitoJwt picks the matching pool by the token's `iss` claim
 * and verifies against that pool's JWKS only. A token issued by pool A
 * cannot be verified against pool B's keys; a token whose `iss` does not
 * match any configured pool rejects with 401 without touching JWKS.
 */
describe('verifyCognitoJwt — multi-pool federation', () => {
  /** Build a 2-pool authorizer using fresh keys per pool. */
  function makeMultiPoolFixture(): {
    auth: CognitoUserPoolAuthorizer;
    poolA: ReturnType<typeof makeJwtFixture>;
    poolB: ReturnType<typeof makeJwtFixture>;
  } {
    const auth: CognitoUserPoolAuthorizer = {
      kind: 'cognito',
      logicalId: 'MultiAuth',
      pools: [
        {
          userPoolArn: 'arn:aws:cognito-idp:us-east-1:111:userpool/us-east-1_tenantA',
          region: 'us-east-1',
          userPoolId: 'us-east-1_tenantA',
        },
        {
          userPoolArn: 'arn:aws:cognito-idp:us-west-2:111:userpool/us-west-2_tenantB',
          region: 'us-west-2',
          userPoolId: 'us-west-2_tenantB',
        },
      ],
      // Legacy single-pool aliases point at pools[0].
      userPoolArn: 'arn:aws:cognito-idp:us-east-1:111:userpool/us-east-1_tenantA',
      region: 'us-east-1',
      userPoolId: 'us-east-1_tenantA',
      declaredAt: 'S/Method',
    };
    return { auth, poolA: makeJwtFixture(), poolB: makeJwtFixture() };
  }

  it('verifies a token issued by the SECOND configured pool against its JWKS', async () => {
    const { auth, poolA, poolB } = makeMultiPoolFixture();
    // Per-URL fetch: pool A's JWKS returns poolA's key only; pool B's
    // returns poolB's key only.
    const cache = createJwksCache({
      fetchImpl: async (url: string) => {
        const key = url.includes('us-east-1_tenantA') ? poolA.jwk : poolB.jwk;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ keys: [key] }),
        };
      },
    });
    const tokenFromB = poolB.sign(
      {},
      {
        sub: 'tenant-b-user',
        exp: Math.floor(Date.now() / 1000) + 3600,
        iss: 'https://cognito-idp.us-west-2.amazonaws.com/us-west-2_tenantB',
      }
    );
    const result = await verifyCognitoJwt(auth, `Bearer ${tokenFromB}`, cache);
    expect(result.allow).toBe(true);
    expect(result.principalId).toBe('tenant-b-user');
  });

  it('rejects when issuer matches no configured pool', async () => {
    const { auth, poolA } = makeMultiPoolFixture();
    const cache = createJwksCache({
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ keys: [poolA.jwk] }),
      }),
    });
    // Token signed legitimately by poolA, but `iss` claims a pool that
    // isn't in the authorizer's `pools[]` — reject without touching JWKS.
    const fakeToken = poolA.sign(
      {},
      {
        sub: 'attacker',
        exp: Math.floor(Date.now() / 1000) + 3600,
        iss: 'https://cognito-idp.eu-west-1.amazonaws.com/eu-west-1_unregistered',
      }
    );
    const result = await verifyCognitoJwt(auth, `Bearer ${fakeToken}`, cache);
    expect(result.allow).toBe(false);
  });

  it('rejects a token from pool A signed with pool B keys (signature mismatch)', async () => {
    const { auth, poolA, poolB } = makeMultiPoolFixture();
    // poolA's JWKS contains poolA's key only.
    const cache = createJwksCache({
      fetchImpl: async (url: string) => {
        const key = url.includes('us-east-1_tenantA') ? poolA.jwk : poolB.jwk;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ keys: [key] }),
        };
      },
    });
    // Token claims pool A as issuer but is signed with pool B's private
    // key. verifyAndShape pulls pool A's JWKS (per the `iss` match), but
    // the kid won't be found (poolA and poolB are independent keypairs).
    const crossSignedToken = poolB.sign(
      {},
      {
        sub: 'attacker',
        exp: Math.floor(Date.now() / 1000) + 3600,
        iss: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_tenantA',
      }
    );
    const result = await verifyCognitoJwt(auth, `Bearer ${crossSignedToken}`, cache);
    expect(result.allow).toBe(false);
  });

  it('single-element pools[] behaves identically to the legacy single-pool case (backward compat)', async () => {
    const fixture = makeJwtFixture();
    const cache = createJwksCache({
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ keys: [fixture.jwk] }),
      }),
    });
    const auth: CognitoUserPoolAuthorizer = {
      kind: 'cognito',
      logicalId: 'Auth',
      pools: [
        {
          userPoolArn: 'arn:aws:cognito-idp:us-east-1:111:userpool/us-east-1_solo',
          region: 'us-east-1',
          userPoolId: 'us-east-1_solo',
        },
      ],
      userPoolArn: 'arn:aws:cognito-idp:us-east-1:111:userpool/us-east-1_solo',
      region: 'us-east-1',
      userPoolId: 'us-east-1_solo',
      declaredAt: 'S/Method',
    };
    const token = fixture.sign(
      {},
      {
        sub: 'user-1',
        exp: Math.floor(Date.now() / 1000) + 3600,
        iss: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_solo',
      }
    );
    const result = await verifyCognitoJwt(auth, `Bearer ${token}`, cache);
    expect(result.allow).toBe(true);
    expect(result.principalId).toBe('user-1');
  });

  it('JWKS pass-through is per-pool (one pool reachable, the other not)', async () => {
    const { auth, poolA } = makeMultiPoolFixture();
    let aFetched = 0;
    let bFetched = 0;
    const cache = createJwksCache({
      fetchImpl: async (url: string) => {
        if (url.includes('us-east-1_tenantA')) {
          aFetched++;
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ keys: [poolA.jwk] }),
          };
        }
        bFetched++;
        // pool B's endpoint is unreachable — falls back to pass-through.
        throw new Error('pool B network unreachable');
      },
      // Failure-mode TTL of 0 keeps the test deterministic; we just want
      // to assert each pool's URL is fetched at least once.
      failureTtlMs: 0,
    });
    // Token issued by pool A — verifies normally against pool A's JWKS,
    // never triggers pool B's fetch.
    const tokenA = poolA.sign(
      {},
      {
        sub: 'user-a',
        exp: Math.floor(Date.now() / 1000) + 3600,
        iss: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_tenantA',
      }
    );
    const resultA = await verifyCognitoJwt(auth, `Bearer ${tokenA}`, cache);
    expect(resultA.allow).toBe(true);
    expect(aFetched).toBe(1);
    expect(bFetched).toBe(0);

    // Now a token issued by pool B — its JWKS fetch fails, so the
    // pass-through path accepts the token (matches PR 8b's "JWKS
    // unreachable → allow every Bearer token" design intent).
    // Use the SAME signing key as poolA (sig won't verify but
    // pass-through skips verification).
    const tokenB = poolA.sign(
      {},
      {
        sub: 'user-b',
        exp: Math.floor(Date.now() / 1000) + 3600,
        iss: 'https://cognito-idp.us-west-2.amazonaws.com/us-west-2_tenantB',
      }
    );
    const resultB = await verifyCognitoJwt(auth, `Bearer ${tokenB}`, cache);
    expect(resultB.allow).toBe(true);
    expect(bFetched).toBeGreaterThanOrEqual(1);
  });
});

describe('verifyJwtViaDiscovery (AgentCore customJwtAuthorizer)', () => {
  const ISSUER = 'https://idp.example.com';
  const DISCOVERY = `${ISSUER}/.well-known/openid-configuration`;
  // Deliberately NOT the `<issuer>/.well-known/jwks.json` convention URL, so
  // the test proves the jwks_uri is read from the discovery document.
  const JWKS_URI = `${ISSUER}/oauth2/keys`;

  function setup(fixture: ReturnType<typeof makeJwtFixture>): {
    discoveryFetch: ReturnType<typeof vi.fn>;
    cache: ReturnType<typeof createJwksCache>;
  } {
    const discoveryDoc = JSON.stringify({ issuer: ISSUER, jwks_uri: JWKS_URI });
    const discoveryFetch = vi.fn(async (url: string) => ({
      ok: url === DISCOVERY,
      status: url === DISCOVERY ? 200 : 404,
      text: async () => (url === DISCOVERY ? discoveryDoc : '{}'),
    }));
    const jwksBody = JSON.stringify({ keys: [fixture.jwk] });
    const cache = createJwksCache({
      fetchImpl: async (url: string) => ({
        ok: url === JWKS_URI,
        status: url === JWKS_URI ? 200 : 404,
        text: async () => (url === JWKS_URI ? jwksBody : '{}'),
      }),
    });
    return { discoveryFetch, cache };
  }

  const future = (): number => Math.floor(Date.now() / 1000) + 3600;

  it('allows a valid token, reading jwks_uri + issuer from the discovery doc', async () => {
    const f = makeJwtFixture();
    const { discoveryFetch, cache } = setup(f);
    const token = f.sign({}, { iss: ISSUER, exp: future(), aud: 'aud-1' });
    const r = await verifyJwtViaDiscovery(
      { discoveryUrl: DISCOVERY, allowedAudience: ['aud-1'] },
      `Bearer ${token}`,
      cache,
      { fetchImpl: discoveryFetch, warnedAt: new Map() }
    );
    expect(r.allow).toBe(true);
    expect(discoveryFetch).toHaveBeenCalledWith(DISCOVERY);
  });

  it('allows when client_id matches allowedClients', async () => {
    const f = makeJwtFixture();
    const { discoveryFetch, cache } = setup(f);
    const token = f.sign({}, { iss: ISSUER, exp: future(), client_id: 'client-9' });
    const r = await verifyJwtViaDiscovery(
      { discoveryUrl: DISCOVERY, allowedClients: ['client-9'] },
      `Bearer ${token}`,
      cache,
      { fetchImpl: discoveryFetch, warnedAt: new Map() }
    );
    expect(r.allow).toBe(true);
  });

  it('denies a token whose audience is not allowed', async () => {
    const f = makeJwtFixture();
    const { discoveryFetch, cache } = setup(f);
    const token = f.sign({}, { iss: ISSUER, exp: future(), aud: 'other' });
    const r = await verifyJwtViaDiscovery(
      { discoveryUrl: DISCOVERY, allowedAudience: ['aud-1'] },
      `Bearer ${token}`,
      cache,
      { fetchImpl: discoveryFetch, warnedAt: new Map() }
    );
    expect(r.allow).toBe(false);
  });

  it('denies an expired token', async () => {
    const f = makeJwtFixture();
    const { discoveryFetch, cache } = setup(f);
    const token = f.sign({}, { iss: ISSUER, exp: Math.floor(Date.now() / 1000) - 10, aud: 'aud-1' });
    const r = await verifyJwtViaDiscovery(
      { discoveryUrl: DISCOVERY, allowedAudience: ['aud-1'] },
      `Bearer ${token}`,
      cache,
      { fetchImpl: discoveryFetch, warnedAt: new Map() }
    );
    expect(r.allow).toBe(false);
  });

  it('denies a token with the wrong issuer', async () => {
    const f = makeJwtFixture();
    const { discoveryFetch, cache } = setup(f);
    const token = f.sign({}, { iss: 'https://evil.example.com', exp: future(), aud: 'aud-1' });
    const r = await verifyJwtViaDiscovery(
      { discoveryUrl: DISCOVERY, allowedAudience: ['aud-1'] },
      `Bearer ${token}`,
      cache,
      { fetchImpl: discoveryFetch, warnedAt: new Map() }
    );
    expect(r.allow).toBe(false);
  });

  it('denies when no bearer token is supplied', async () => {
    const f = makeJwtFixture();
    const { discoveryFetch, cache } = setup(f);
    const r = await verifyJwtViaDiscovery({ discoveryUrl: DISCOVERY }, undefined, cache, {
      fetchImpl: discoveryFetch,
      warnedAt: new Map(),
    });
    expect(r.allow).toBe(false);
  });

  it('falls back to pass-through accept when the discovery doc is unreachable', async () => {
    const f = makeJwtFixture();
    const { cache } = setup(f);
    const unreachable = vi.fn(async () => ({ ok: false, status: 500, text: async () => 'err' }));
    const token = f.sign({}, { iss: ISSUER, exp: future(), aud: 'aud-1' });
    const r = await verifyJwtViaDiscovery(
      { discoveryUrl: DISCOVERY, allowedAudience: ['aud-1'] },
      `Bearer ${token}`,
      cache,
      { fetchImpl: unreachable, warnedAt: new Map() }
    );
    expect(r.allow).toBe(true);
  });

  it('pass-through accepts a malformed (non-JWT) token when discovery is unreachable', async () => {
    const f = makeJwtFixture();
    const { cache } = setup(f);
    const unreachable = vi.fn(async () => ({ ok: false, status: 500, text: async () => 'err' }));
    const r = await verifyJwtViaDiscovery({ discoveryUrl: DISCOVERY }, 'Bearer not-a-jwt', cache, {
      fetchImpl: unreachable,
      warnedAt: new Map(),
    });
    expect(r.allow).toBe(true);
    expect(r.principalId).toBe('unknown');
  });

  it('pass-through accepts when the discovery doc is missing issuer / jwks_uri', async () => {
    const f = makeJwtFixture();
    const { cache } = setup(f);
    const malformedDoc = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => '{"not":"an-oidc-doc"}',
    }));
    const token = f.sign({}, { iss: ISSUER, exp: future(), aud: 'aud-1' });
    const r = await verifyJwtViaDiscovery(
      { discoveryUrl: DISCOVERY, allowedAudience: ['aud-1'] },
      `Bearer ${token}`,
      cache,
      { fetchImpl: malformedDoc, warnedAt: new Map() }
    );
    expect(r.allow).toBe(true);
  });

  describe('allowedScopes', () => {
    it('allows a token whose space-separated scope claim includes every required scope', async () => {
      const f = makeJwtFixture();
      const { discoveryFetch, cache } = setup(f);
      const token = f.sign(
        {},
        { iss: ISSUER, exp: future(), aud: 'aud-1', scope: 'read write admin' }
      );
      const r = await verifyJwtViaDiscovery(
        { discoveryUrl: DISCOVERY, allowedAudience: ['aud-1'], allowedScopes: ['read', 'write'] },
        `Bearer ${token}`,
        cache,
        { fetchImpl: discoveryFetch, warnedAt: new Map() }
      );
      expect(r.allow).toBe(true);
    });

    it('denies when a required scope is missing from the scope claim', async () => {
      const f = makeJwtFixture();
      const { discoveryFetch, cache } = setup(f);
      const token = f.sign({}, { iss: ISSUER, exp: future(), aud: 'aud-1', scope: 'read' });
      const r = await verifyJwtViaDiscovery(
        { discoveryUrl: DISCOVERY, allowedAudience: ['aud-1'], allowedScopes: ['read', 'write'] },
        `Bearer ${token}`,
        cache,
        { fetchImpl: discoveryFetch, warnedAt: new Map() }
      );
      expect(r.allow).toBe(false);
    });

    it('denies when the scope claim is missing entirely', async () => {
      const f = makeJwtFixture();
      const { discoveryFetch, cache } = setup(f);
      const token = f.sign({}, { iss: ISSUER, exp: future(), aud: 'aud-1' });
      const r = await verifyJwtViaDiscovery(
        { discoveryUrl: DISCOVERY, allowedAudience: ['aud-1'], allowedScopes: ['read'] },
        `Bearer ${token}`,
        cache,
        { fetchImpl: discoveryFetch, warnedAt: new Map() }
      );
      expect(r.allow).toBe(false);
    });

    it('denies when the scope claim is neither a string nor an array (e.g. a number)', async () => {
      const f = makeJwtFixture();
      const { discoveryFetch, cache } = setup(f);
      const token = f.sign({}, { iss: ISSUER, exp: future(), aud: 'aud-1', scope: 42 });
      const r = await verifyJwtViaDiscovery(
        { discoveryUrl: DISCOVERY, allowedAudience: ['aud-1'], allowedScopes: ['read'] },
        `Bearer ${token}`,
        cache,
        { fetchImpl: discoveryFetch, warnedAt: new Map() }
      );
      expect(r.allow).toBe(false);
    });

    it('accepts a scope claim that is an array (not the canonical space-separated string)', async () => {
      const f = makeJwtFixture();
      const { discoveryFetch, cache } = setup(f);
      const token = f.sign(
        {},
        { iss: ISSUER, exp: future(), aud: 'aud-1', scope: ['read', 'write'] }
      );
      const r = await verifyJwtViaDiscovery(
        { discoveryUrl: DISCOVERY, allowedAudience: ['aud-1'], allowedScopes: ['read'] },
        `Bearer ${token}`,
        cache,
        { fetchImpl: discoveryFetch, warnedAt: new Map() }
      );
      expect(r.allow).toBe(true);
    });
  });

  describe('customClaims', () => {
    it('STRING + EQUALS — allows when the claim equals the expected value', async () => {
      const f = makeJwtFixture();
      const { discoveryFetch, cache } = setup(f);
      const token = f.sign({}, { iss: ISSUER, exp: future(), aud: 'aud-1', department: 'eng' });
      const r = await verifyJwtViaDiscovery(
        {
          discoveryUrl: DISCOVERY,
          allowedAudience: ['aud-1'],
          customClaims: [
            { name: 'department', valueType: 'STRING', operator: 'EQUALS', value: 'eng' },
          ],
        },
        `Bearer ${token}`,
        cache,
        { fetchImpl: discoveryFetch, warnedAt: new Map() }
      );
      expect(r.allow).toBe(true);
    });

    it('STRING + EQUALS — denies on mismatch', async () => {
      const f = makeJwtFixture();
      const { discoveryFetch, cache } = setup(f);
      const token = f.sign({}, { iss: ISSUER, exp: future(), aud: 'aud-1', department: 'sales' });
      const r = await verifyJwtViaDiscovery(
        {
          discoveryUrl: DISCOVERY,
          allowedAudience: ['aud-1'],
          customClaims: [
            { name: 'department', valueType: 'STRING', operator: 'EQUALS', value: 'eng' },
          ],
        },
        `Bearer ${token}`,
        cache,
        { fetchImpl: discoveryFetch, warnedAt: new Map() }
      );
      expect(r.allow).toBe(false);
    });

    it('STRING_ARRAY + CONTAINS — denies when the claim array does NOT contain the value', async () => {
      const f = makeJwtFixture();
      const { discoveryFetch, cache } = setup(f);
      const token = f.sign(
        {},
        { iss: ISSUER, exp: future(), aud: 'aud-1', groups: ['users', 'guests'] }
      );
      const r = await verifyJwtViaDiscovery(
        {
          discoveryUrl: DISCOVERY,
          allowedAudience: ['aud-1'],
          customClaims: [
            { name: 'groups', valueType: 'STRING_ARRAY', operator: 'CONTAINS', value: 'admins' },
          ],
        },
        `Bearer ${token}`,
        cache,
        { fetchImpl: discoveryFetch, warnedAt: new Map() }
      );
      expect(r.allow).toBe(false);
    });

    it('STRING_ARRAY rule denies when the token claim is a (wrong-typed) string', async () => {
      const f = makeJwtFixture();
      const { discoveryFetch, cache } = setup(f);
      const token = f.sign({}, { iss: ISSUER, exp: future(), aud: 'aud-1', groups: 'admins' });
      const r = await verifyJwtViaDiscovery(
        {
          discoveryUrl: DISCOVERY,
          allowedAudience: ['aud-1'],
          customClaims: [
            { name: 'groups', valueType: 'STRING_ARRAY', operator: 'CONTAINS', value: 'admins' },
          ],
        },
        `Bearer ${token}`,
        cache,
        { fetchImpl: discoveryFetch, warnedAt: new Map() }
      );
      expect(r.allow).toBe(false);
    });

    it('STRING rule denies when the token claim is a (wrong-typed) array', async () => {
      const f = makeJwtFixture();
      const { discoveryFetch, cache } = setup(f);
      const token = f.sign(
        {},
        { iss: ISSUER, exp: future(), aud: 'aud-1', department: ['eng'] }
      );
      const r = await verifyJwtViaDiscovery(
        {
          discoveryUrl: DISCOVERY,
          allowedAudience: ['aud-1'],
          customClaims: [
            { name: 'department', valueType: 'STRING', operator: 'EQUALS', value: 'eng' },
          ],
        },
        `Bearer ${token}`,
        cache,
        { fetchImpl: discoveryFetch, warnedAt: new Map() }
      );
      expect(r.allow).toBe(false);
    });

    it('STRING_ARRAY + CONTAINS — allows when the claim array contains the value', async () => {
      const f = makeJwtFixture();
      const { discoveryFetch, cache } = setup(f);
      const token = f.sign(
        {},
        { iss: ISSUER, exp: future(), aud: 'aud-1', groups: ['users', 'admins'] }
      );
      const r = await verifyJwtViaDiscovery(
        {
          discoveryUrl: DISCOVERY,
          allowedAudience: ['aud-1'],
          customClaims: [
            { name: 'groups', valueType: 'STRING_ARRAY', operator: 'CONTAINS', value: 'admins' },
          ],
        },
        `Bearer ${token}`,
        cache,
        { fetchImpl: discoveryFetch, warnedAt: new Map() }
      );
      expect(r.allow).toBe(true);
    });

    it('STRING_ARRAY + CONTAINS_ANY — allows when the claim array intersects the allowlist', async () => {
      const f = makeJwtFixture();
      const { discoveryFetch, cache } = setup(f);
      const token = f.sign(
        {},
        { iss: ISSUER, exp: future(), aud: 'aud-1', roles: ['maintainer'] }
      );
      const r = await verifyJwtViaDiscovery(
        {
          discoveryUrl: DISCOVERY,
          allowedAudience: ['aud-1'],
          customClaims: [
            {
              name: 'roles',
              valueType: 'STRING_ARRAY',
              operator: 'CONTAINS_ANY',
              value: ['admin', 'maintainer'],
            },
          ],
        },
        `Bearer ${token}`,
        cache,
        { fetchImpl: discoveryFetch, warnedAt: new Map() }
      );
      expect(r.allow).toBe(true);
    });

    it('STRING_ARRAY + CONTAINS_ANY — denies on empty intersection', async () => {
      const f = makeJwtFixture();
      const { discoveryFetch, cache } = setup(f);
      const token = f.sign({}, { iss: ISSUER, exp: future(), aud: 'aud-1', roles: ['guest'] });
      const r = await verifyJwtViaDiscovery(
        {
          discoveryUrl: DISCOVERY,
          allowedAudience: ['aud-1'],
          customClaims: [
            {
              name: 'roles',
              valueType: 'STRING_ARRAY',
              operator: 'CONTAINS_ANY',
              value: ['admin', 'maintainer'],
            },
          ],
        },
        `Bearer ${token}`,
        cache,
        { fetchImpl: discoveryFetch, warnedAt: new Map() }
      );
      expect(r.allow).toBe(false);
    });

    it('denies when the referenced claim is missing entirely', async () => {
      const f = makeJwtFixture();
      const { discoveryFetch, cache } = setup(f);
      const token = f.sign({}, { iss: ISSUER, exp: future(), aud: 'aud-1' });
      const r = await verifyJwtViaDiscovery(
        {
          discoveryUrl: DISCOVERY,
          allowedAudience: ['aud-1'],
          customClaims: [
            { name: 'department', valueType: 'STRING', operator: 'EQUALS', value: 'eng' },
          ],
        },
        `Bearer ${token}`,
        cache,
        { fetchImpl: discoveryFetch, warnedAt: new Map() }
      );
      expect(r.allow).toBe(false);
    });

    it('denies when ANY rule fails (all must pass)', async () => {
      const f = makeJwtFixture();
      const { discoveryFetch, cache } = setup(f);
      const token = f.sign(
        {},
        {
          iss: ISSUER,
          exp: future(),
          aud: 'aud-1',
          department: 'eng',
          groups: ['users'], // missing 'admins'
        }
      );
      const r = await verifyJwtViaDiscovery(
        {
          discoveryUrl: DISCOVERY,
          allowedAudience: ['aud-1'],
          customClaims: [
            { name: 'department', valueType: 'STRING', operator: 'EQUALS', value: 'eng' },
            { name: 'groups', valueType: 'STRING_ARRAY', operator: 'CONTAINS', value: 'admins' },
          ],
        },
        `Bearer ${token}`,
        cache,
        { fetchImpl: discoveryFetch, warnedAt: new Map() }
      );
      expect(r.allow).toBe(false);
    });
  });
});

describe('shouldWarn — per-time-window dedup helper (#247)', () => {
  it('returns true on the first call for a key and records the timestamp', () => {
    const warnedAt = new Map<string, number>();
    let t = 1_000_000;
    expect(shouldWarn('jwks-url', warnedAt, () => t)).toBe(true);
    expect(warnedAt.get('jwks-url')).toBe(1_000_000);
  });

  it('returns false inside the re-emit window', () => {
    const warnedAt = new Map<string, number>();
    let t = 1_000_000;
    shouldWarn('jwks-url', warnedAt, () => t);
    t = 1_000_000 + WARN_REEMIT_INTERVAL_MS - 1;
    expect(shouldWarn('jwks-url', warnedAt, () => t)).toBe(false);
    // Timestamp NOT bumped on a suppressed call.
    expect(warnedAt.get('jwks-url')).toBe(1_000_000);
  });

  it('returns true once the re-emit window has elapsed and bumps the timestamp', () => {
    const warnedAt = new Map<string, number>();
    let t = 1_000_000;
    shouldWarn('jwks-url', warnedAt, () => t);
    t = 1_000_000 + WARN_REEMIT_INTERVAL_MS;
    expect(shouldWarn('jwks-url', warnedAt, () => t)).toBe(true);
    expect(warnedAt.get('jwks-url')).toBe(t);
  });

  it('tracks each key independently', () => {
    const warnedAt = new Map<string, number>();
    let t = 1_000_000;
    expect(shouldWarn('jwks-A', warnedAt, () => t)).toBe(true);
    // Different URL is independent — its dedup window starts fresh.
    expect(shouldWarn('jwks-B', warnedAt, () => t)).toBe(true);
    // Same URL inside the window is still deduped.
    expect(shouldWarn('jwks-A', warnedAt, () => t)).toBe(false);
    expect(shouldWarn('jwks-B', warnedAt, () => t)).toBe(false);
  });

  it('is a no-op true when no warnedAt map is supplied', () => {
    // Used by call sites that opt out of dedup entirely (e.g. test
    // harnesses). Returns true unconditionally and has no side effect.
    expect(shouldWarn('any-key', undefined, () => 0)).toBe(true);
    expect(shouldWarn('any-key', undefined, () => 1_000_000)).toBe(true);
  });
});

describe('verifyJwtViaDiscovery — warn re-emits per time window (#247)', () => {
  const ISSUER = 'https://idp.example.com';
  const DISCOVERY = `${ISSUER}/.well-known/openid-configuration`;

  it('re-emits the "discovery unreachable" warn after WARN_REEMIT_INTERVAL_MS', async () => {
    // Discovery fetch always rejects; the verifier falls through to
    // pass-through accept. Pre-#247 the warn fired once for the URL and
    // never again for the rest of the session. Post-#247 it re-emits
    // every WARN_REEMIT_INTERVAL_MS.
    const unreachable = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    const cache = createJwksCache();
    const warnedAt = new Map<string, number>();

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      let t = 1_000_000;
      // Call 1: warn fires.
      const r1 = await verifyJwtViaDiscovery(
        { discoveryUrl: DISCOVERY },
        'Bearer t1',
        cache,
        { fetchImpl: unreachable, warnedAt, now: () => t }
      );
      expect(r1.allow).toBe(true);

      // Call 2: 100ms later, well under the window — warn suppressed.
      t = 1_000_000 + 100;
      const r2 = await verifyJwtViaDiscovery(
        { discoveryUrl: DISCOVERY },
        'Bearer t2',
        cache,
        { fetchImpl: unreachable, warnedAt, now: () => t }
      );
      expect(r2.allow).toBe(true);

      // Call 3: window elapsed — warn re-emits.
      t = 1_000_000 + WARN_REEMIT_INTERVAL_MS + 1000;
      const r3 = await verifyJwtViaDiscovery(
        { discoveryUrl: DISCOVERY },
        'Bearer t3',
        cache,
        { fetchImpl: unreachable, warnedAt, now: () => t }
      );
      expect(r3.allow).toBe(true);

      const discoveryWarns = warnSpy.mock.calls.filter((args) =>
        args.map((a) => String(a)).join(' ').includes('OIDC discovery unreachable')
      );
      // Exactly two warn lines: call 1 (initial) + call 3 (re-emit).
      // Call 2 was suppressed by the dedup window.
      expect(discoveryWarns).toHaveLength(2);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('verifyJwtAuthorizer — nbf / iat', () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const fixture = makeJwtFixture();
  const cache = createJwksCache({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ keys: [fixture.jwk] }),
    }),
  });
  const verify = (claims: Record<string, unknown>): ReturnType<typeof verifyJwtAuthorizer> =>
    verifyJwtAuthorizer(
      JWT_AUTH,
      `Bearer ${fixture.sign({}, { iss: JWT_AUTH.issuer, aud: 'test-audience', exp: nowSec + 3600, ...claims })}`,
      cache
    );

  it.each([
    ['nbf and iat in the past', { nbf: nowSec - 60, iat: nowSec - 60 }, true],
    ['neither claim', {}, true],
    ['nbf and iat within the clock-skew leeway', { nbf: nowSec + 30, iat: nowSec + 30 }, true],
    ['nbf in the future', { nbf: nowSec + 600 }, false],
    ['iat in the future', { iat: nowSec + 600 }, false],
    ['a non-numeric nbf', { nbf: 'soon' }, false],
    ['a non-numeric iat', { iat: null }, false],
  ])('%s', async (_name, claims, expected) => {
    expect((await verify(claims)).allow).toBe(expected);
  });
});

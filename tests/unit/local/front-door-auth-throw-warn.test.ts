import { describe, it, expect, vi, afterEach } from 'vite-plus/test';

vi.mock('../../../src/local/cognito-jwt.js', async (importActual) => {
  const actual = await importActual<object>();
  return {
    ...actual,
    verifyJwtAuthorizer: vi.fn(),
  };
});

import * as cognitoJwt from '../../../src/local/cognito-jwt.js';
import { buildAuthCheck } from '../../../src/local/front-door-auth.js';
import { createJwksCache } from '../../../src/local/cognito-jwt.js';
import type { FrontDoorAuthGuard } from '../../../src/local/elb-front-door-resolver.js';
import { ConsoleLogger } from '../../../src/utils/logger.js';

const verifyMock = cognitoJwt.verifyJwtAuthorizer as unknown as ReturnType<typeof vi.fn>;

const COGNITO_GUARD: FrontDoorAuthGuard = {
  kind: 'authenticate-cognito',
  issuer: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_abcDEF',
  audience: 'client-abc',
  region: 'us-east-1',
  userPoolId: 'us-east-1_abcDEF',
  sessionCookieName: 'AWSELBAuthSessionCookie',
  label: 'authenticate-cognito (UserPool=us-east-1_abcDEF)',
};

describe('buildAuthCheck — verifier throw surfaces at warn with actionable reason (issue #246)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    verifyMock.mockReset();
  });

  it('logs the exception class + message at warn (not debug)', async () => {
    class JwksFetchError extends Error {
      constructor(msg: string) {
        super(msg);
        this.name = 'JwksFetchError';
      }
    }
    verifyMock.mockRejectedValue(new JwksFetchError('connect ECONNREFUSED 127.0.0.1:443'));

    // Spy on the prototype: `getLogger().child()` returns a fresh logger per call.
    const warnSpy = vi
      .spyOn(ConsoleLogger.prototype, 'warn')
      .mockImplementation(() => {});
    const debugSpy = vi
      .spyOn(ConsoleLogger.prototype, 'debug')
      .mockImplementation(() => {});

    const check = buildAuthCheck(COGNITO_GUARD, createJwksCache());
    const result = await check.check({ authorization: 'Bearer dummy-jwt' });

    expect(result.allow).toBe(false);
    expect(result.reason).toContain('JwksFetchError');
    expect(result.reason).toContain('ECONNREFUSED');

    const warns = warnSpy.mock.calls.map((c) => String(c[0]));
    const verifierWarn = warns.find((w) => w.includes('Bearer JWT verification threw'));
    expect(verifierWarn).toBeDefined();
    expect(verifierWarn!).toContain('JwksFetchError');
    expect(verifierWarn!).toContain('ECONNREFUSED');

    const debugs = debugSpy.mock.calls.map((c) => String(c[0]));
    expect(debugs.join('\n')).not.toContain('auth check threw');
  });

  it('handles non-Error throws (string thrown) without crashing', async () => {
    verifyMock.mockRejectedValue('plain-string-error');
    const warnSpy = vi
      .spyOn(ConsoleLogger.prototype, 'warn')
      .mockImplementation(() => {});
    const check = buildAuthCheck(COGNITO_GUARD, createJwksCache());
    const result = await check.check({ authorization: 'Bearer dummy-jwt' });
    expect(result.allow).toBe(false);
    expect(result.reason).toContain('plain-string-error');
    const warns = warnSpy.mock.calls.map((c) => String(c[0]));
    const verifierWarn = warns.find((w) => w.includes('Bearer JWT verification threw'));
    expect(verifierWarn).toBeDefined();
    expect(verifierWarn!).toContain('plain-string-error');
  });
});

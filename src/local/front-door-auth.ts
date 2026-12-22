import { verifyJwtAuthorizer, type JwksCache, type WarnedAt } from './cognito-jwt.js';
import type { AuthCheck } from './front-door-server.js';
import type { FrontDoorAuthGuard } from './elb-front-door-resolver.js';
import { getLogger } from '../utils/logger.js';

export function buildAuthCheck(
  guard: FrontDoorAuthGuard,
  jwksCache: JwksCache,
  opts: {
    noVerifyAuth?: boolean;
    bearerToken?: string;
    warnedAt?: WarnedAt;
  } = {}
): AuthCheck {
  const realm = guard.label;

  if (opts.noVerifyAuth === true) {
    return {
      realm,
      check: async () => ({ allow: true }),
    };
  }

  const warnedAt: WarnedAt = opts.warnedAt ?? new Map<string, number>();
  const sessionCookiePrefix = guard.sessionCookieName;
  const injectedBearer = opts.bearerToken;

  return {
    realm,
    check: async (headers) => {
      const cookieHeader = headerValue(headers['cookie']);
      if (cookieHeader && cookieHasSessionPrefix(cookieHeader, sessionCookiePrefix)) {
        return { allow: true };
      }

      let authorization = headerValue(headers['authorization']);
      if ((!authorization || authorization === '') && injectedBearer !== undefined) {
        authorization = `Bearer ${injectedBearer}`;
      }
      if (!authorization || authorization === '') {
        return {
          allow: false,
          reason:
            'No Bearer token presented. Supply Authorization: Bearer <jwt> or pass --bearer-token <jwt>.',
        };
      }
      if (!authorization.toLowerCase().startsWith('bearer ')) {
        return {
          allow: false,
          reason:
            'Authorization scheme is not Bearer; the ALB authenticate-* guard only accepts Bearer JWTs.',
        };
      }

      try {
        const result = await verifyJwtAuthorizer(
          {
            kind: 'jwt',
            logicalId: guard.label,
            declaredAt: 'start-alb authenticate-* action',
            issuer: guard.issuer,
            // An unresolved audience leaves aud unchecked.
            audience: guard.audience !== undefined ? [guard.audience] : [],
            ...(guard.region !== undefined && { region: guard.region }),
            ...(guard.userPoolId !== undefined && { userPoolId: guard.userPoolId }),
          },
          authorization,
          jwksCache,
          { warnedAt }
        );
        if (result.allow) return { allow: true };
        return {
          allow: false,
          reason: 'Bearer token rejected (signature / iss / aud / exp check failed).',
        };
      } catch (err) {
        const errClass = err instanceof Error ? err.constructor.name : typeof err;
        const errMessage = err instanceof Error ? err.message : String(err);
        // Cap the client-visible reason: an upstream error could reflect token-adjacent bytes into
        // the 401 body.
        const REASON_MESSAGE_CAP = 200;
        const clientMessage =
          errMessage.length > REASON_MESSAGE_CAP
            ? `${errMessage.slice(0, REASON_MESSAGE_CAP)}...`
            : errMessage;
        getLogger()
          .child('front-door-auth')
          .warn(
            `Bearer JWT verification threw (${errClass}): ${errMessage}. ` +
              `Returning 401 to client. Check the JWKS URL is reachable and the token is well-formed.`
          );
        return {
          allow: false,
          reason: `Auth check failed: ${errClass} — ${clientMessage}`,
        };
      }
    },
  };
}

function headerValue(raw: string | string[] | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (Array.isArray(raw)) return raw[0];
  return raw;
}

function cookieHasSessionPrefix(cookieHeader: string, sessionCookiePrefix: string): boolean {
  for (const pair of cookieHeader.split(';')) {
    const eq = pair.indexOf('=');
    const name = (eq === -1 ? pair : pair.slice(0, eq)).trim();
    if (name === sessionCookiePrefix || name.startsWith(`${sessionCookiePrefix}-`)) {
      return true;
    }
  }
  return false;
}

import type { IncomingHttpHeaders } from 'node:http';
import {
  createJwksCache,
  verifyJwtViaDiscovery,
  type JwksCache,
  type WarnedAt,
} from './cognito-jwt.js';
import type { AgentCoreJwtAuthorizer, ResolvedAgentCoreRuntime } from './agentcore-resolver.js';

export interface AgentCoreServeAuthResult {
  allow: boolean;
  status?: number;
  message?: string;
  authorization?: string;
}

export type AgentCoreServeAuthCheck = (
  headers: IncomingHttpHeaders
) => Promise<AgentCoreServeAuthResult>;

export interface BuildAgentCoreServeAuthCheckOptions {
  noVerifyAuth?: boolean;
  bearerToken?: string;
  jwksCache?: JwksCache;
  warnedAt?: WarnedAt;
}

export function buildAgentCoreServeAuthCheck(
  authorizer: AgentCoreJwtAuthorizer,
  opts: BuildAgentCoreServeAuthCheckOptions = {}
): AgentCoreServeAuthCheck {
  const injectedBearer = opts.bearerToken ? `Bearer ${opts.bearerToken}` : undefined;

  if (opts.noVerifyAuth === true) {
    return async () => ({
      allow: true,
      ...(injectedBearer && { authorization: injectedBearer }),
    });
  }

  const jwksCache = opts.jwksCache ?? createJwksCache();
  const warnedAt: WarnedAt = opts.warnedAt ?? new Map<string, number>();

  return async (headers) => {
    const inbound = readAuthorizationHeader(headers);
    const header = inbound ?? injectedBearer;
    if (!header) {
      return {
        allow: false,
        status: 401,
        message:
          'Missing Authorization: this runtime declares a customJwtAuthorizer. ' +
          'Send a Bearer JWT, or start the serve with --bearer-token / --no-verify-auth.',
      };
    }
    const result = await verifyJwtViaDiscovery(
      {
        discoveryUrl: authorizer.discoveryUrl,
        ...(authorizer.allowedAudience && { allowedAudience: authorizer.allowedAudience }),
        ...(authorizer.allowedClients && { allowedClients: authorizer.allowedClients }),
        ...(authorizer.allowedScopes && { allowedScopes: authorizer.allowedScopes }),
        ...(authorizer.customClaims && { customClaims: authorizer.customClaims }),
      },
      header,
      jwksCache,
      { warnedAt }
    );
    if (!result.allow) {
      return {
        allow: false,
        status: 403,
        message:
          "Forbidden: the inbound JWT was rejected by the runtime's customJwtAuthorizer " +
          `(signature / issuer / expiry / audience / scope check failed against ${authorizer.discoveryUrl}).`,
      };
    }
    return { allow: true, authorization: header };
  };
}

export interface ServeInboundAuthPlan {
  authCheck?: AgentCoreServeAuthCheck;
  bridgeAuthorization?: string;
  sign: boolean;
}

export function selectServeInboundAuth(
  resolved: Pick<ResolvedAgentCoreRuntime, 'jwtAuthorizer'>,
  options: { bearerToken?: string; verifyAuth?: boolean },
  sigv4Active: boolean,
  buildAuthCheck: typeof buildAgentCoreServeAuthCheck = buildAgentCoreServeAuthCheck
): ServeInboundAuthPlan {
  const bearerHeader = options.bearerToken ? `Bearer ${options.bearerToken}` : undefined;
  if (resolved.jwtAuthorizer) {
    return {
      authCheck: buildAuthCheck(resolved.jwtAuthorizer, {
        ...(options.verifyAuth === false && { noVerifyAuth: true }),
        ...(options.bearerToken && { bearerToken: options.bearerToken }),
      }),
      ...(bearerHeader && { bridgeAuthorization: bearerHeader }),
      sign: false,
    };
  }
  if (sigv4Active) {
    return { sign: true };
  }
  return { ...(bearerHeader && { bridgeAuthorization: bearerHeader }), sign: false };
}

function readAuthorizationHeader(headers: IncomingHttpHeaders): string | undefined {
  const raw = headers['authorization'];
  const v = Array.isArray(raw) ? raw[0] : raw;
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

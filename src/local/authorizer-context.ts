import type { AuthorizerInfo } from './authorizer-resolver.js';
import type { CachedAuthorizerResult } from './authorizer-cache.js';

export function buildAuthorizerContextShape(
  authorizer: AuthorizerInfo,
  result: CachedAuthorizerResult
): Record<string, unknown> {
  if (authorizer.kind === 'lambda-token' || authorizer.kind === 'lambda-request') {
    const ctx: Record<string, unknown> = {};
    if (result.principalId !== undefined) ctx['principalId'] = result.principalId;
    if (result.context) Object.assign(ctx, result.context);
    return ctx;
  }
  if (authorizer.kind === 'iam') {
    const ctx: Record<string, unknown> = {};
    if (result.principalId !== undefined) ctx['principalId'] = result.principalId;
    return ctx;
  }
  if (authorizer.kind === 'cognito') {
    return { claims: { ...(result.context ?? {}) } };
  }
  return {
    jwt: {
      claims: { ...(result.context ?? {}) },
      scopes: [],
    },
  };
}

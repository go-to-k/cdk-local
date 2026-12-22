export interface CachedAuthorizerResult {
  /**
   * For Lambda authorizers, a cache hit must re-evaluate the policy Resource against the current
   * methodArn.
   */
  allow: boolean;
  principalId?: string;
  context?: Record<string, unknown>;
  policy?: unknown;
  /**
   * Set when JWKS pass-through admits an unverified token: claim checks (scopes, token type,
   * validation regex) are skipped.
   */
  passThrough?: true;
}

interface Entry {
  expiresAt: number;
  result: CachedAuthorizerResult;
}

export interface AuthorizerCache {
  get(authorizerLogicalId: string, identityHash: string): CachedAuthorizerResult | undefined;
  set(
    authorizerLogicalId: string,
    identityHash: string,
    ttlSeconds: number,
    result: CachedAuthorizerResult
  ): void;
  clear(): void;
  size(): number;
}

export function createAuthorizerCache(opts: { now?: () => number } = {}): AuthorizerCache {
  const now = opts.now ?? ((): number => Date.now());
  const map = new Map<string, Entry>();

  const buildKey = (auth: string, identity: string): string => `${auth}\u0000${identity}`;

  const sweep = (): void => {
    const t = now();
    for (const [k, v] of map) {
      if (v.expiresAt <= t) map.delete(k);
    }
  };

  return {
    get(authorizerLogicalId, identityHash) {
      const key = buildKey(authorizerLogicalId, identityHash);
      const entry = map.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt <= now()) {
        map.delete(key);
        return undefined;
      }
      return entry.result;
    },

    set(authorizerLogicalId, identityHash, ttlSeconds, result) {
      if (ttlSeconds <= 0) return;
      const key = buildKey(authorizerLogicalId, identityHash);
      map.set(key, { expiresAt: now() + ttlSeconds * 1000, result });
    },

    clear() {
      map.clear();
    },

    size() {
      sweep();
      return map.size;
    },
  };
}

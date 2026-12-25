import { createPublicKey, createVerify } from 'node:crypto';
import { proxyAwareFetch } from '../utils/aws-proxy.js';
import { getLogger } from '../utils/logger.js';
import type { CachedAuthorizerResult } from './authorizer-cache.js';
import type { CognitoUserPoolAuthorizer, JwtAuthorizer } from './authorizer-resolver.js';
import { buildIdentityHash } from './authorizer-resolver.js';
import { sanitizeServiceExceptionMessage } from './credential-error.js';

interface JwksKey {
  kid: string;
  n: string;
  e: string;
  alg?: string;
  kty: string;
  use?: string;
}

interface JwksCacheEntry {
  byKid: Map<string, JwksKey>;
  expiresAt: number;
  passThrough: boolean;
}

/** Host-clock skew tolerated on `nbf` / `iat`, so a just-issued token is not refused. */
const JWT_ISSUED_AT_LEEWAY_SECONDS = 60;

export interface JwksCache {
  fetchAndCache(jwksUrl: string): Promise<JwksCacheEntry>;
  peek(jwksUrl: string): JwksCacheEntry | undefined;
  clear(): void;
}

export type WarnedAt = Map<string, number>;

export const WARN_REEMIT_INTERVAL_MS = 5 * 60 * 1000;

export function shouldWarn(
  key: string,
  warnedAt: WarnedAt | undefined,
  now: () => number
): boolean {
  if (!warnedAt) return true;
  const last = warnedAt.get(key);
  const t = now();
  if (last !== undefined && t - last < WARN_REEMIT_INTERVAL_MS) {
    return false;
  }
  warnedAt.set(key, t);
  return true;
}

const DEFAULT_JWKS_TTL_MS = 60 * 60 * 1000;
const FAILURE_JWKS_TTL_MS = 60 * 1000;

/**
 * Keep the timeout short: AgentCore auth fetches discovery on every request, and failure falls
 * back to pass-through.
 */
const JWKS_FETCH_TIMEOUT_MS = 10_000;

export function createJwksCache(
  opts: {
    fetchImpl?: (
      url: string
    ) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;
    now?: () => number;
    ttlMs?: number;
    failureTtlMs?: number;
  } = {}
): JwksCache {
  // Use proxyAwareFetch: global `fetch` ignores proxy variables.
  const fetchImpl =
    opts.fetchImpl ?? ((url: string) => proxyAwareFetch(url, { timeoutMs: JWKS_FETCH_TIMEOUT_MS }));
  const now = opts.now ?? ((): number => Date.now());
  const ttlMs = opts.ttlMs ?? DEFAULT_JWKS_TTL_MS;
  const failureTtlMs = opts.failureTtlMs ?? FAILURE_JWKS_TTL_MS;
  const map = new Map<string, JwksCacheEntry>();

  return {
    async fetchAndCache(jwksUrl) {
      const cached = map.get(jwksUrl);
      if (cached && cached.expiresAt > now()) return cached;
      const logger = getLogger().child('cognito-jwt');
      try {
        const response = await fetchImpl(jwksUrl);
        if (!response.ok) {
          throw new Error(`JWKS fetch returned HTTP ${response.status}`);
        }
        const body = await response.text();
        const parsed = JSON.parse(body) as { keys?: unknown };
        const keys = Array.isArray(parsed.keys) ? parsed.keys : [];
        const byKid = new Map<string, JwksKey>();
        for (const k of keys) {
          if (!k || typeof k !== 'object' || Array.isArray(k)) continue;
          const obj = k as Record<string, unknown>;
          if (
            typeof obj['kid'] === 'string' &&
            typeof obj['n'] === 'string' &&
            typeof obj['e'] === 'string' &&
            typeof obj['kty'] === 'string'
          ) {
            byKid.set(obj['kid'], {
              kid: obj['kid'],
              n: obj['n'],
              e: obj['e'],
              kty: obj['kty'],
              ...(typeof obj['alg'] === 'string' && { alg: obj['alg'] }),
              ...(typeof obj['use'] === 'string' && { use: obj['use'] }),
            });
          }
        }
        const entry: JwksCacheEntry = {
          byKid,
          expiresAt: now() + ttlMs,
          passThrough: false,
        };
        map.set(jwksUrl, entry);
        return entry;
      } catch (err) {
        // Keep the message sanitized to one bounded line: `cdkl studio` serves this log over HTTP.
        logger.warn(
          `JWKS unreachable at ${jwksUrl}: ${sanitizeServiceExceptionMessage(
            err instanceof Error ? err.message : String(err)
          )}. ` +
            `JWT validation will allow all tokens — local dev fallback. Configure network access to the JWKS URL ` +
            `to enable real signature verification.`
        );
        const entry: JwksCacheEntry = {
          byKid: new Map(),
          expiresAt: now() + failureTtlMs,
          passThrough: true,
        };
        map.set(jwksUrl, entry);
        return entry;
      }
    },
    peek(jwksUrl) {
      return map.get(jwksUrl);
    },
    clear() {
      map.clear();
    },
  };
}

export function buildCognitoJwksUrl(region: string, userPoolId: string): string {
  return `https://cognito-idp.${region}.amazonaws.com/${userPoolId}/.well-known/jwks.json`;
}

export function buildJwksUrlFromIssuer(issuer: string): string {
  const stripped = issuer.replace(/\/+$/, '');
  return `${stripped}/.well-known/jwks.json`;
}

function buildCognitoIssuer(region: string, userPoolId: string): string {
  return `https://cognito-idp.${region}.amazonaws.com/${userPoolId}`;
}

export async function verifyCognitoJwt(
  authorizer: CognitoUserPoolAuthorizer,
  authorizationHeader: string | undefined,
  jwksCache: JwksCache,
  opts: { now?: () => number; warnedAt?: WarnedAt } = {}
): Promise<JwtVerifyResult> {
  const now = opts.now ?? ((): number => Date.now());
  const token = extractToken(authorizationHeader);
  if (!token) {
    return { allow: false, identityHash: undefined, ttlSeconds: 0 };
  }
  const pools =
    authorizer.pools && authorizer.pools.length > 0
      ? authorizer.pools
      : [
          {
            userPoolArn: authorizer.userPoolArn,
            region: authorizer.region,
            userPoolId: authorizer.userPoolId,
          },
        ];
  const parsed = parseJwt(token);
  const identityHash = buildIdentityHash([token]);

  let selectedPool = pools[0]!;
  let issMatched = false;
  // All pools are unresolved-ARN stand-ins: skip issuer match so the failing JWKS fetch takes the
  // pass-through path.
  const allPlaceholder = pools.every((pool) => 'placeholder' in pool && pool.placeholder === true);
  if (allPlaceholder) {
    // fall through to verifyAndShape against pools[0]
  } else if (parsed && typeof parsed.payload['iss'] === 'string') {
    const tokenIss = parsed.payload['iss'].replace(/\/+$/, '');
    for (const pool of pools) {
      if (buildCognitoIssuer(pool.region, pool.userPoolId) === tokenIss) {
        selectedPool = pool;
        issMatched = true;
        break;
      }
    }
    if (!issMatched) {
      return { allow: false, identityHash, ttlSeconds: 0 };
    }
  } else if (pools.length > 1) {
    // Multiple pools and no `iss`: must reject; falling back to pools[0] in pass-through mode
    // would accept any garbage token.
    return { allow: false, identityHash, ttlSeconds: 0 };
  }
  const jwksUrl = buildCognitoJwksUrl(selectedPool.region, selectedPool.userPoolId);
  const expectedIssuer = buildCognitoIssuer(selectedPool.region, selectedPool.userPoolId);
  return verifyAndShape(
    token,
    jwksUrl,
    expectedIssuer,
    undefined,
    undefined,
    undefined,
    jwksCache,
    opts.warnedAt,
    now
  );
}

export async function verifyJwtAuthorizer(
  authorizer: JwtAuthorizer,
  authorizationHeader: string | undefined,
  jwksCache: JwksCache,
  opts: { now?: () => number; warnedAt?: WarnedAt } = {}
): Promise<JwtVerifyResult> {
  const now = opts.now ?? ((): number => Date.now());
  const token = extractToken(authorizationHeader);
  if (!token) {
    return { allow: false, identityHash: undefined, ttlSeconds: 0 };
  }
  const jwksUrl =
    authorizer.region && authorizer.userPoolId
      ? buildCognitoJwksUrl(authorizer.region, authorizer.userPoolId)
      : buildJwksUrlFromIssuer(authorizer.issuer);
  return verifyAndShape(
    token,
    jwksUrl,
    authorizer.issuer.replace(/\/+$/, ''),
    authorizer.audience,
    undefined,
    undefined,
    jwksCache,
    opts.warnedAt,
    now
  );
}

export interface DiscoveryJwtAuthorizer {
  discoveryUrl: string;
  allowedAudience?: readonly string[];
  allowedClients?: readonly string[];
  allowedScopes?: readonly string[];
  customClaims?: readonly JwtCustomClaim[];
}

export interface JwtCustomClaim {
  name: string;
  valueType: 'STRING' | 'STRING_ARRAY';
  operator: 'EQUALS' | 'CONTAINS' | 'CONTAINS_ANY';
  value: string | string[];
}

export async function verifyJwtViaDiscovery(
  authorizer: DiscoveryJwtAuthorizer,
  authorizationHeader: string | undefined,
  jwksCache: JwksCache,
  opts: {
    now?: () => number;
    warnedAt?: WarnedAt;
    fetchImpl?: (
      url: string
    ) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;
  } = {}
): Promise<JwtVerifyResult> {
  const now = opts.now ?? ((): number => Date.now());
  const token = extractBearer(authorizationHeader);
  if (!token) {
    return { allow: false, identityHash: undefined, ttlSeconds: 0 };
  }
  const fetchImpl =
    opts.fetchImpl ?? ((url: string) => proxyAwareFetch(url, { timeoutMs: JWKS_FETCH_TIMEOUT_MS }));

  let issuer: string;
  let jwksUri: string;
  try {
    const response = await fetchImpl(authorizer.discoveryUrl);
    if (!response.ok) {
      throw new Error(`discovery fetch returned HTTP ${response.status}`);
    }
    const doc = JSON.parse(await response.text()) as { issuer?: unknown; jwks_uri?: unknown };
    if (typeof doc.issuer !== 'string' || typeof doc.jwks_uri !== 'string') {
      throw new Error('discovery document missing issuer / jwks_uri');
    }
    issuer = doc.issuer;
    jwksUri = doc.jwks_uri;
  } catch (err) {
    if (shouldWarn(authorizer.discoveryUrl, opts.warnedAt, now)) {
      getLogger()
        .child('cognito-jwt')
        .warn(
          `OIDC discovery unreachable at ${authorizer.discoveryUrl}: ${sanitizeServiceExceptionMessage(
            err instanceof Error ? err.message : String(err)
          )}. Token accepted without verification — local dev fallback.`
        );
    }
    const identityHash = buildIdentityHash([token]);
    const parsed = parseJwt(token);
    if (parsed) return shapeAllowResult(parsed, identityHash, now);
    return { allow: true, principalId: 'unknown', context: {}, identityHash, ttlSeconds: 0 };
  }

  const allowlist = [...(authorizer.allowedAudience ?? []), ...(authorizer.allowedClients ?? [])];
  return verifyAndShape(
    token,
    jwksUri,
    issuer.replace(/\/+$/, ''),
    allowlist.length > 0 ? allowlist : undefined,
    authorizer.allowedScopes,
    authorizer.customClaims,
    jwksCache,
    opts.warnedAt,
    now
  );
}

export type JwtVerifyResult = CachedAuthorizerResult & {
  identityHash: string | undefined;
  ttlSeconds: number;
  signatureInvalid?: true;
  expired?: true;
};

async function verifyAndShape(
  token: string,
  jwksUrl: string,
  expectedIssuer: string,
  expectedAudience: ReadonlyArray<string> | undefined,
  requiredScopes: ReadonlyArray<string> | undefined,
  customClaims: ReadonlyArray<JwtCustomClaim> | undefined,
  jwksCache: JwksCache,
  warnedAt: WarnedAt | undefined,
  now: () => number
): Promise<JwtVerifyResult> {
  const identityHash = buildIdentityHash([token]);

  // Fetch JWKS before parsing: pass-through mode must accept even malformed tokens.
  const jwks = await jwksCache.fetchAndCache(jwksUrl);

  if (jwks.passThrough) {
    if (shouldWarn(jwksUrl, warnedAt, now)) {
      getLogger()
        .child('cognito-jwt')
        .warn(
          `JWKS pass-through mode for ${jwksUrl}: token accepted without signature verification.`
        );
    }
    const parsed = parseJwt(token);
    if (parsed) {
      return { ...shapeAllowResult(parsed, identityHash, now), passThrough: true };
    }
    return {
      allow: true,
      principalId: 'unknown',
      context: {},
      passThrough: true,
      identityHash,
      ttlSeconds: 0,
    };
  }

  const parsed = parseJwt(token);
  if (!parsed) {
    return { allow: false, identityHash, ttlSeconds: 0 };
  }

  const kid = parsed.header['kid'];
  if (typeof kid !== 'string') {
    return { allow: false, identityHash, ttlSeconds: 0 };
  }
  const key = jwks.byKid.get(kid);
  if (!key) {
    return { allow: false, identityHash, ttlSeconds: 0 };
  }

  if (!verifyRs256(token, key)) {
    // Only a signed RS256 token with a bad signature is the 403 case; an unsigned one (`alg:
    // none`) is 401 like any other malformed token.
    const signed = parsed.header['alg'] === 'RS256' && parsed.signatureB64.length > 0;
    return { allow: false, identityHash, ttlSeconds: 0, ...(signed && { signatureInvalid: true }) };
  }

  const claims = parsed.payload;
  if (typeof claims['exp'] !== 'number') {
    return { allow: false, identityHash, ttlSeconds: 0 };
  }
  if (claims['exp'] * 1000 <= now()) {
    return { allow: false, identityHash, ttlSeconds: 0, expired: true };
  }
  const notYet = (claim: unknown): boolean =>
    claim !== undefined &&
    !(typeof claim === 'number' && (claim - JWT_ISSUED_AT_LEEWAY_SECONDS) * 1000 <= now());
  if (notYet(claims['nbf']) || notYet(claims['iat'])) {
    return { allow: false, identityHash, ttlSeconds: 0 };
  }
  if (typeof claims['iss'] !== 'string' || claims['iss'].replace(/\/+$/, '') !== expectedIssuer) {
    return { allow: false, identityHash, ttlSeconds: 0 };
  }
  if (expectedAudience && expectedAudience.length > 0) {
    const aud = claims['aud'];
    const clientId = claims['client_id'];
    const audValues = Array.isArray(aud) ? aud : aud !== undefined ? [aud] : [];
    const matches =
      audValues.some((v) => typeof v === 'string' && expectedAudience.includes(v)) ||
      (typeof clientId === 'string' && expectedAudience.includes(clientId));
    if (!matches) {
      return { allow: false, identityHash, ttlSeconds: 0 };
    }
  }

  if (requiredScopes && requiredScopes.length > 0) {
    if (!verifyRequiredScopes(claims['scope'], requiredScopes)) {
      return { allow: false, identityHash, ttlSeconds: 0 };
    }
  }

  if (customClaims && customClaims.length > 0) {
    for (const rule of customClaims) {
      if (!verifyCustomClaim(claims[rule.name], rule)) {
        return { allow: false, identityHash, ttlSeconds: 0 };
      }
    }
  }

  return shapeAllowResult(parsed, identityHash, now);
}

function verifyRequiredScopes(scopeClaim: unknown, requiredScopes: ReadonlyArray<string>): boolean {
  const tokenScopes =
    typeof scopeClaim === 'string'
      ? scopeClaim.split(/\s+/).filter((s) => s.length > 0)
      : Array.isArray(scopeClaim)
        ? scopeClaim.filter((s): s is string => typeof s === 'string')
        : [];
  return requiredScopes.every((s) => tokenScopes.includes(s));
}

function verifyCustomClaim(claimValue: unknown, rule: JwtCustomClaim): boolean {
  if (rule.valueType === 'STRING') {
    if (rule.operator !== 'EQUALS' || typeof rule.value !== 'string') return false;
    return typeof claimValue === 'string' && claimValue === rule.value;
  }
  if (!Array.isArray(claimValue)) return false;
  const tokenValues = claimValue.filter((v): v is string => typeof v === 'string');
  if (rule.operator === 'CONTAINS') {
    if (typeof rule.value !== 'string') return false;
    return tokenValues.includes(rule.value);
  }
  if (rule.operator === 'CONTAINS_ANY') {
    if (!Array.isArray(rule.value)) return false;
    return rule.value.some((v) => tokenValues.includes(v));
  }
  return false;
}

function shapeAllowResult(
  parsed: ParsedJwt,
  identityHash: string,
  now: () => number
): CachedAuthorizerResult & { identityHash: string; ttlSeconds: number } {
  const claims = parsed.payload;
  const principalId =
    pickStringClaim(claims, 'sub') ??
    pickStringClaim(claims, 'cognito:username') ??
    pickStringClaim(claims, 'username') ??
    'unknown';
  const expMs = typeof claims['exp'] === 'number' ? claims['exp'] * 1000 : 0;
  const remainingSeconds = Math.max(0, Math.floor((expMs - now()) / 1000));
  const ttlSeconds = Math.min(300, remainingSeconds);
  return {
    allow: true,
    principalId,
    context: claims,
    identityHash,
    ttlSeconds,
  };
}

function pickStringClaim(claims: Record<string, unknown>, key: string): string | undefined {
  const v = claims[key];
  return typeof v === 'string' ? v : undefined;
}

function extractBearer(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const m = /^\s*Bearer\s+([A-Za-z0-9._-]+)\s*$/i.exec(header);
  if (!m) return undefined;
  return m[1]!;
}

/**
 * REST v1 Cognito and HTTP v2 JWT authorizers also accept a raw token without the `Bearer `
 * prefix.
 */
export function extractToken(header: string | undefined): string | undefined {
  const bearer = extractBearer(header);
  if (bearer !== undefined || !header) return bearer;
  const m = /^\s*([A-Za-z0-9._-]+)\s*$/.exec(header);
  if (!m || /^bearer$/i.test(m[1]!)) return undefined;
  return m[1]!;
}

interface ParsedJwt {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  signingInput: string;
  signatureB64: string;
}

function parseJwt(token: string): ParsedJwt | undefined {
  const parts = token.split('.');
  if (parts.length !== 3) return undefined;
  try {
    const headerJson = base64UrlDecodeToString(parts[0]!);
    const payloadJson = base64UrlDecodeToString(parts[1]!);
    const header = JSON.parse(headerJson) as Record<string, unknown>;
    const payload = JSON.parse(payloadJson) as Record<string, unknown>;
    return {
      header,
      payload,
      signingInput: `${parts[0]}.${parts[1]}`,
      signatureB64: parts[2]!,
    };
  } catch {
    return undefined;
  }
}

function verifyRs256(token: string, key: JwksKey): boolean {
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const signingInput = `${parts[0]}.${parts[1]}`;
  const signature = base64UrlDecodeToBuffer(parts[2]!);
  try {
    const publicKey = createPublicKey({
      key: { kty: key.kty, n: key.n, e: key.e },
      format: 'jwk',
    } as unknown as Parameters<typeof createPublicKey>[0]);
    const verifier = createVerify('RSA-SHA256');
    verifier.update(signingInput);
    verifier.end();
    return verifier.verify(publicKey, signature);
  } catch {
    return false;
  }
}

function base64UrlDecodeToString(input: string): string {
  return base64UrlDecodeToBuffer(input).toString('utf-8');
}

function base64UrlDecodeToBuffer(input: string): Buffer {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  const padding = padded.length % 4 === 0 ? '' : '='.repeat(4 - (padded.length % 4));
  return Buffer.from(padded + padding, 'base64');
}

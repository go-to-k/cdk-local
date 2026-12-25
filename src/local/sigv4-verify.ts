import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { getLogger } from '../utils/logger.js';
import { workloadClientConfig } from '../utils/workload-identity.js';
import {
  describeCredentialLoadFailure,
  flattenToOneLine,
  stringifyThrown,
} from './credential-error.js';
import { buildIdentityHash } from './authorizer-resolver.js';
import { getEmbedConfig } from './embed-config.js';
import type { CachedAuthorizerResult } from './authorizer-cache.js';

export interface ResolvedCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string | undefined;
}

export type CredentialsLoader = () => Promise<ResolvedCredentials>;

export function defaultCredentialsLoader(): CredentialsLoader {
  let cached: Promise<ResolvedCredentials> | undefined;
  return () => {
    if (cached) return cached;
    cached = (async (): Promise<ResolvedCredentials> => {
      const { STSClient } = await import('@aws-sdk/client-sts');
      // sts-audit: ignore: the SigV4 inbound verifier resolves the host's
      // default credentials for ambient request signing. `--profile`
      // threading into this loader is a separate follow-up — the path is
      // host-side / pre-container and does not affect Lambda env injection.
      const client = new STSClient({ ...workloadClientConfig() });
      const creds = await client.config.credentials();
      client.destroy();
      return {
        accessKeyId: creds.accessKeyId,
        secretAccessKey: creds.secretAccessKey,
        sessionToken: creds.sessionToken,
      };
    })();
    return cached;
  };
}

export interface SigV4VerifyRequest {
  method: string;
  rawUrl: string;
  headers: Record<string, string>;
  body: Buffer;
}

interface ParsedAuthorization {
  algorithm: string;
  credentialAccessKeyId: string;
  credentialDate: string;
  credentialRegion: string;
  credentialService: string;
  credentialTerminator: string;
  signedHeaders: string[];
  signature: string;
}

export interface SigV4VerifyResult extends CachedAuthorizerResult {
  identityHash: string | undefined;
}

export async function verifySigV4(
  req: SigV4VerifyRequest,
  loadCredentials: CredentialsLoader,
  opts: {
    warnedForeignIds?: Set<string>;
    now?: () => Date;
    strict?: boolean;
    /**
     * CloudFront OAC re-signs origin requests, so `strict` does not deny unavailable credentials or
     * a foreign access key id here. A bad signature under the local key is still denied.
     */
    oacFronted?: boolean;
    /** Deny every unverifiable request, for a caller with no warn-and-pass flag to name. */
    alwaysStrict?: boolean;
    /** The credential-scope service the target accepts; any other is denied in every mode. */
    expectedService?: string;
    /** The credential-scope region, when the served region is known; any other is denied. */
    expectedRegion?: string;
  } = {}
): Promise<SigV4VerifyResult> {
  const logger = getLogger();
  const authHeader = pickHeader(req.headers, 'authorization');
  if (!authHeader) {
    return { allow: false, identityHash: undefined };
  }

  let parsed: ParsedAuthorization;
  try {
    parsed = parseAuthorizationHeader(authHeader);
  } catch (err) {
    logger.info(
      `AWS_IAM authorizer: rejecting request — malformed Authorization header ` +
        `(${err instanceof Error ? err.message : String(err)}). Expected shape: ` +
        `'AWS4-HMAC-SHA256 Credential=<AKID>/<YYYYMMDD>/<region>/<service>/aws4_request, ` +
        `SignedHeaders=<h1>;<h2>;..., Signature=<hex>'.`
    );
    return { allow: false, identityHash: undefined };
  }

  if (parsed.algorithm !== 'AWS4-HMAC-SHA256') {
    logger.info(
      `AWS_IAM authorizer: rejecting request — unsupported Authorization algorithm ` +
        `'${redactAuthorizationSegment(parsed.algorithm)}'. Expected 'AWS4-HMAC-SHA256'.`
    );
    return { allow: false, identityHash: undefined };
  }
  if (parsed.credentialTerminator !== 'aws4_request') {
    logger.info(
      `AWS_IAM authorizer: rejecting request — invalid credential-scope terminator ` +
        `'${redactAuthorizationSegment(parsed.credentialTerminator)}'. Expected 'aws4_request' ` +
        `(the last '/' segment of the Credential= value).`
    );
    return { allow: false, identityHash: undefined };
  }

  if (opts.expectedService !== undefined && parsed.credentialService !== opts.expectedService) {
    logger.info(
      `AWS_IAM authorizer: rejecting request — signed for service ` +
        `'${redactAuthorizationSegment(parsed.credentialService)}', not '${opts.expectedService}'. ` +
        `Sign the request for '${opts.expectedService}'.`
    );
    return { allow: false, identityHash: undefined };
  }
  if (opts.expectedRegion !== undefined && parsed.credentialRegion !== opts.expectedRegion) {
    logger.info(
      `AWS_IAM authorizer: rejecting request — signed for region ` +
        `'${redactAuthorizationSegment(parsed.credentialRegion)}', not '${opts.expectedRegion}' ` +
        `(the region this target is served for). Sign the request for '${opts.expectedRegion}'.`
    );
    return { allow: false, identityHash: undefined };
  }

  const amzDate = pickHeader(req.headers, 'x-amz-date') ?? pickHeader(req.headers, 'date');
  if (!amzDate) {
    logger.info(
      'AWS_IAM authorizer: rejecting request — missing x-amz-date / date header. ' +
        "Expected ISO-8601 basic 'YYYYMMDDTHHMMSSZ' in 'x-amz-date' (AWS SDK default) " +
        "or RFC 1123 in 'date' (curl --aws-sigv4)."
    );
    return { allow: false, identityHash: undefined };
  }
  if (!validateAmzDateMatchesCredentialDate(amzDate, parsed.credentialDate)) {
    logger.info(
      `AWS_IAM authorizer: rejecting request — x-amz-date / date ` +
        `'${boundTimestampHeader(amzDate)}' does not match ` +
        `credential-scope date '${parsed.credentialDate}'. The 'YYYYMMDD' prefix of ` +
        `x-amz-date must equal the date segment of Credential=<AKID>/<YYYYMMDD>/...`
    );
    return { allow: false, identityHash: undefined };
  }

  const now = (opts.now ?? ((): Date => new Date()))();
  if (amzDateOutsideSkew(amzDate, now)) {
    logger.info(
      `AWS_IAM authorizer: rejecting request — x-amz-date / date ` +
        `'${boundTimestampHeader(amzDate)}' is outside the ` +
        `15-minute clock-skew window (local now=${now.toISOString()}). Re-sign the ` +
        `request with the current time or sync the local clock.`
    );
    return { allow: false, identityHash: undefined };
  }

  if (signedPayloadHashMismatch(req, parsed.signedHeaders)) {
    logger.info(
      'AWS_IAM authorizer: rejecting request — the signed x-amz-content-sha256 header does not ' +
        'equal the SHA-256 of the request body. Re-sign the request after the body is final.'
    );
    return { allow: false, identityHash: undefined };
  }

  let local: ResolvedCredentials;
  try {
    local = await loadCredentials();
  } catch (err) {
    // A credential-chain error can quote a `credential_process` command line: keep it out of warn;
    // flatten at debug to prevent forged log lines.
    logger.debug(
      `AWS_IAM authorizer: the AWS credential chain's own failure message was: ` +
        `${flattenToOneLine(stringifyThrown(err))}`
    );
    const reason = describeCredentialLoadFailure(err);
    const { sigV4StrictByDefault, sigV4OptFlag: optFlag } = getEmbedConfig();
    if (opts.alwaysStrict) {
      logger.warn(
        `AWS_IAM authorizer: could not resolve local AWS credentials (${reason}), so the ` +
          `request's SigV4 signature cannot be verified; denying it. Configure AWS credentials ` +
          `cdk-local can read, and sign the request with them.`
      );
      return { allow: false, identityHash: undefined };
    }
    if (opts.strict && !opts.oacFronted) {
      logger.warn(
        sigV4StrictByDefault
          ? `AWS_IAM authorizer: could not resolve local AWS credentials (${reason}), so the ` +
              `request's SigV4 signature cannot be verified. cdk-local denies unverifiable IAM ` +
              `requests by default; pass ${optFlag} to warn-and-pass, or configure AWS ` +
              `credentials cdk-local can read.`
          : `AWS_IAM authorizer: could not resolve local AWS credentials (${reason}), so the ` +
              `request's SigV4 signature cannot be verified. ${optFlag} is set, so cdk-local ` +
              `denies unverifiable IAM requests; remove ${optFlag} to warn-and-pass (the ` +
              `default), or configure AWS credentials cdk-local can read.`
      );
      return { allow: false, identityHash: undefined };
    }
    logger.warn(
      opts.oacFronted
        ? `AWS_IAM authorizer: Function URL is fronted by CloudFront OAC (CloudFront re-signs origin requests in production), and local AWS credentials could not be resolved (${reason}). Passing through with unverified principalId 'unverified-no-creds'. Do NOT trust event.requestContext.identity.accessKey in handler code.`
        : sigV4StrictByDefault
          ? `AWS_IAM authorizer: could not resolve local AWS credentials (${reason}), so the request's SigV4 signature cannot be verified locally (SigV4 is an HMAC shared-secret signature; the deployed API Gateway verifies it against AWS's copy of the secret). ${optFlag} is set; passing through with unverified principalId 'unverified-no-creds'. Do NOT trust event.requestContext.identity.accessKey in handler code.`
          : `AWS_IAM authorizer: could not resolve local AWS credentials (${reason}), so the request's SigV4 signature cannot be verified locally (SigV4 is an HMAC shared-secret signature; the deployed API Gateway verifies it against AWS's copy of the secret). Passing through with unverified principalId 'unverified-no-creds' — cdk-local's default for unverifiable IAM requests; pass ${optFlag} to deny instead. Do NOT trust event.requestContext.identity.accessKey in handler code.`
    );
    return {
      allow: true,
      principalId: 'unverified-no-creds',
      identityHash: buildIdentityHash([parsed.signature]),
    };
  }

  // Compare access key ids case-insensitively; a lowercased AKID must not be a bypass.
  if (local.accessKeyId.toLowerCase() !== parsed.credentialAccessKeyId.toLowerCase()) {
    const warned = opts.warnedForeignIds;
    // Lowercase to match the compare, and hash rather than truncate: the caller controls the id's
    // content and length.
    const dedupKey = createHash('sha256')
      .update(parsed.credentialAccessKeyId.toLowerCase())
      .digest('hex');
    const { sigV4StrictByDefault, sigV4OptFlag: optFlag } = getEmbedConfig();
    if (opts.alwaysStrict) {
      if (!warned || !warned.has(dedupKey)) {
        logger.warn(
          `AWS_IAM authorizer: request signed with access-key-id '${redactAuthorizationSegment(parsed.credentialAccessKeyId)}', ` +
            `which differs from the AWS credentials cdk-local resolved locally; SigV4 can only be ` +
            `verified with the signer's own credentials, so the request is denied. Sign it with ` +
            `the credentials cdk-local resolves locally.`
        );
        rememberWarnedForeignId(warned, dedupKey);
      }
      return { allow: false, identityHash: undefined };
    }
    if (opts.strict && !opts.oacFronted) {
      if (!warned || !warned.has(dedupKey)) {
        logger.warn(
          sigV4StrictByDefault
            ? `AWS_IAM authorizer: request signed with access-key-id '${redactAuthorizationSegment(parsed.credentialAccessKeyId)}', ` +
                `which differs from the AWS credentials cdk-local resolved locally — SigV4 (HMAC / ` +
                `shared-secret) can only be verified with the signer's own credentials, never a ` +
                `federated / Cognito Identity Pool / cross-account signer's. cdk-local denies it by ` +
                `default; pass ${optFlag} to warn-and-pass, or sign the request with the same ` +
                `credentials cdk-local resolves locally.`
            : `AWS_IAM authorizer: request signed with access-key-id '${redactAuthorizationSegment(parsed.credentialAccessKeyId)}', ` +
                `which differs from the AWS credentials cdk-local resolved locally — SigV4 (HMAC / ` +
                `shared-secret) can only be verified with the signer's own credentials, never a ` +
                `federated / Cognito Identity Pool / cross-account signer's. ${optFlag} is set, so ` +
                `cdk-local denies it; remove ${optFlag} to warn-and-pass (the default), or sign the ` +
                `request with the same credentials cdk-local resolves locally.`
        );
        rememberWarnedForeignId(warned, dedupKey);
      }
      return { allow: false, identityHash: undefined };
    }
    if (!warned || !warned.has(dedupKey)) {
      logger.warn(
        opts.oacFronted
          ? `AWS_IAM authorizer: Function URL is fronted by CloudFront OAC — in production CloudFront re-signs the origin request, so the local client's signature (access-key-id '${redactAuthorizationSegment(parsed.credentialAccessKeyId)}') cannot be verified. ` +
              `Passing through with unverified principalId 'unverified-foreign-identity'. ` +
              `Do NOT trust event.requestContext.authorizer.principalId in handler code.`
          : sigV4StrictByDefault
            ? `AWS_IAM authorizer: request signed with access-key-id '${redactAuthorizationSegment(parsed.credentialAccessKeyId)}', ` +
              `a federated / Cognito Identity Pool / cross-account signer cdk-local cannot verify ` +
              `locally (SigV4 is an HMAC shared-secret signature; the deployed API Gateway verifies ` +
              `it because AWS holds the secret). ${optFlag} is set; passing through with unverified ` +
              `principalId 'unverified-foreign-identity'. Do NOT trust ` +
              `event.requestContext.authorizer.principalId in handler code.`
            : `AWS_IAM authorizer: request signed with access-key-id '${redactAuthorizationSegment(parsed.credentialAccessKeyId)}', ` +
              `a federated / Cognito Identity Pool / cross-account signer cdk-local cannot verify ` +
              `locally (SigV4 is an HMAC shared-secret signature; the deployed API Gateway verifies ` +
              `it because AWS holds the secret). Passing through with unverified principalId ` +
              `'unverified-foreign-identity' — cdk-local's default for unverifiable IAM requests; ` +
              `pass ${optFlag} to deny instead. Do NOT trust ` +
              `event.requestContext.authorizer.principalId in handler code.`
      );
      rememberWarnedForeignId(warned, dedupKey);
    }
    return {
      allow: true,
      principalId: 'unverified-foreign-identity',
      identityHash: buildIdentityHash([parsed.signature]),
    };
  }

  const recomputed = computeSignature(req, parsed, local.secretAccessKey, amzDate);
  if (!constantTimeEqual(recomputed, parsed.signature)) {
    // Never log the recomputed signature: it would make this server a signing oracle for the
    // developer's credentials.
    logger.info(
      `AWS_IAM authorizer: rejecting request — Signature= mismatch (got ` +
        `'${redactSignature(parsed.signature)}'; the recomputed signature is withheld, ` +
        `because it is a valid signature for this request under your local credentials). ` +
        `The request was signed with the expected access-key-id but the HMAC does not ` +
        `verify — check the SignedHeaders list, request body, and canonical-request ` +
        `normalization on the signer side.`
    );
    return { allow: false, identityHash: undefined };
  }

  return {
    allow: true,
    principalId: parsed.credentialAccessKeyId,
    identityHash: buildIdentityHash([parsed.signature]),
  };
}

/** Must stay below 40 so an AWS secret access key pasted as the key id is withheld. */
const AUTH_SEGMENT_QUOTE_MAX = 32;

export function redactAuthorizationSegment(segment: string): string {
  if (segment.length > AUTH_SEGMENT_QUOTE_MAX || /[\s=]/.test(segment)) {
    return `<withheld: ${segment.length} characters of unparsed header material>`;
  }
  return segment;
}

const TIMESTAMP_HEADER_QUOTE_MAX = 200;

/**
 * Bound by length only: a shape check would withhold valid timestamps that merely disagree with
 * the scope date.
 */
export function boundTimestampHeader(value: string): string {
  if (value.length > TIMESTAMP_HEADER_QUOTE_MAX) {
    return `<withheld: ${value.length} characters, too long to be a timestamp>`;
  }
  return value;
}

export function redactSignature(signature: string): string {
  if (!/^[0-9a-f]{1,64}$/.test(signature)) {
    return `<withheld: ${signature.length} characters that are not a signature>`;
  }
  return signature;
}

/** `docs/local-emulation.md` states this number; change both together. */
const FOREIGN_ID_DEDUP_MAX = 256;

/**
 * Evict oldest-first instead of refusing to warn when full: eviction only repeats a warning, while
 * refusing could silence the real signer.
 */
function rememberWarnedForeignId(warned: Set<string> | undefined, dedupKey: string): void {
  if (!warned) return;
  if (warned.has(dedupKey)) return;
  while (warned.size >= FOREIGN_ID_DEDUP_MAX) {
    const oldest = warned.values().next();
    if (oldest.done === true) break;
    warned.delete(oldest.value);
  }
  warned.add(dedupKey);
}

export function parseAuthorizationHeader(value: string): ParsedAuthorization {
  const spaceIdx = value.indexOf(' ');
  if (spaceIdx < 0) {
    throw new Error('expected algorithm followed by parameters');
  }
  const algorithm = value.slice(0, spaceIdx).trim();
  const rest = value.slice(spaceIdx + 1).trim();

  const parts = rest.split(',').map((s) => s.trim());
  const fields: Record<string, string> = {};
  for (const [i, part] of parts.entries()) {
    const eq = part.indexOf('=');
    // Report position, never content: the part can be a `Basic <base64>` credential.
    if (eq < 0) {
      const detail =
        part.length === 0 ? 'empty, stray comma?' : `${part.length} characters, no '='`;
      throw new Error(`malformed parameter ${i + 1} of ${parts.length} (${detail})`);
    }
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    fields[key] = val;
  }

  const credential = fields['Credential'];
  const signedHeaders = fields['SignedHeaders'];
  const signature = fields['Signature'];
  if (!credential) throw new Error('missing Credential');
  if (!signedHeaders) throw new Error('missing SignedHeaders');
  if (!signature) throw new Error('missing Signature');

  const credParts = credential.split('/');
  if (credParts.length !== 5) {
    // Count, not content: a mis-delimited `Credential=` can absorb the rest of the header,
    // signature included.
    throw new Error(
      `malformed Credential: expected 5 slash-separated segments, got ${credParts.length}`
    );
  }
  const [accessKeyId, date, region, service, terminator] = credParts as [
    string,
    string,
    string,
    string,
    string,
  ];

  if (!/^[0-9]{8}$/.test(date)) {
    throw new Error(
      `malformed credential date '${redactAuthorizationSegment(date)}' (expected YYYYMMDD)`
    );
  }

  return {
    algorithm,
    credentialAccessKeyId: accessKeyId,
    credentialDate: date,
    credentialRegion: region,
    credentialService: service,
    credentialTerminator: terminator,
    signedHeaders: signedHeaders.split(';').map((h) => h.trim().toLowerCase()),
    signature: signature.toLowerCase(),
  };
}

function computeSignature(
  req: SigV4VerifyRequest,
  parsed: ParsedAuthorization,
  secretAccessKey: string,
  amzDate: string
): string {
  const { path, query } = splitRawUrl(req.rawUrl);
  const canonicalUri = canonicalizePath(path);
  const canonicalQuery = canonicalizeQueryString(query);

  const headerLines: string[] = [];
  for (const name of parsed.signedHeaders) {
    const raw = pickHeader(req.headers, name);
    if (raw === undefined) {
      return 'missing-signed-header';
    }
    headerLines.push(`${name}:${normalizeHeaderValue(raw)}\n`);
  }
  const canonicalHeaders = headerLines.join('');
  const signedHeadersStr = parsed.signedHeaders.join(';');

  const payloadHash = resolvePayloadHash(req, parsed) ?? sha256Hex(req.body);

  const canonicalRequest = [
    req.method.toUpperCase(),
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeadersStr,
    payloadHash,
  ].join('\n');

  const credentialScope = `${parsed.credentialDate}/${parsed.credentialRegion}/${parsed.credentialService}/${parsed.credentialTerminator}`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(Buffer.from(canonicalRequest, 'utf8')),
  ].join('\n');

  const kDate = hmac(`AWS4${secretAccessKey}`, parsed.credentialDate);
  const kRegion = hmac(kDate, parsed.credentialRegion);
  const kService = hmac(kRegion, parsed.credentialService);
  const kSigning = hmac(kService, 'aws4_request');
  return hmac(kSigning, stringToSign).toString('hex');
}

/**
 * `x-amz-content-sha256` counts only when it is a signed header: `UNSIGNED-PAYLOAD`, or a hex
 * digest that must equal the body's. `undefined` means hash the body.
 */
function resolvePayloadHash(
  req: SigV4VerifyRequest,
  parsed: ParsedAuthorization
): string | undefined {
  if (!parsed.signedHeaders.includes('x-amz-content-sha256')) return undefined;
  const value = pickHeader(req.headers, 'x-amz-content-sha256');
  if (value === 'UNSIGNED-PAYLOAD') return value;
  if (value !== undefined && /^[0-9a-f]{64}$/i.test(value)) return value.toLowerCase();
  return undefined;
}

export function signedPayloadHashMismatch(
  req: SigV4VerifyRequest,
  signedHeaders: readonly string[]
): boolean {
  if (!signedHeaders.includes('x-amz-content-sha256')) return false;
  const value = pickHeader(req.headers, 'x-amz-content-sha256');
  if (value === undefined || !/^[0-9a-f]{64}$/i.test(value)) return false;
  return value.toLowerCase() !== sha256Hex(req.body);
}

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function splitRawUrl(rawUrl: string): { path: string; query: string } {
  const q = rawUrl.indexOf('?');
  if (q < 0) return { path: rawUrl, query: '' };
  return { path: rawUrl.slice(0, q), query: rawUrl.slice(q + 1) };
}

export function canonicalizePath(path: string): string {
  if (!path || path === '') return '/';
  // The path may already be percent-encoded. The AWS SDK signer single-encodes the decoded path,
  // so decode first and do not double-encode.
  const decoded = path
    .split('/')
    .map((seg) => {
      try {
        return decodeURIComponent(seg);
      } catch {
        return seg;
      }
    })
    .join('/');
  return decoded
    .split('/')
    .map((seg) => sigV4EncodePathSegment(seg))
    .join('/');
}

function sigV4EncodePathSegment(seg: string): string {
  return seg.replace(/[^A-Za-z0-9\-_.~]/g, (ch) => {
    const enc = encodeURIComponent(ch);
    return enc.replace(/%[0-9a-f]{2}/g, (s) => s.toUpperCase());
  });
}

export function canonicalizeQueryString(query: string): string {
  if (!query) return '';
  const pairs: Array<[string, string]> = [];
  for (const raw of query.split('&')) {
    if (!raw) continue;
    const eq = raw.indexOf('=');
    const [k, v] = eq < 0 ? [raw, ''] : [raw.slice(0, eq), raw.slice(eq + 1)];
    let dk: string;
    let dv: string;
    try {
      dk = decodeURIComponent(k.replace(/\+/g, ' '));
    } catch {
      dk = k;
    }
    try {
      dv = decodeURIComponent(v.replace(/\+/g, ' '));
    } catch {
      dv = v;
    }
    pairs.push([sigV4EncodeQuery(dk), sigV4EncodeQuery(dv)]);
  }
  pairs.sort((a, b) => {
    if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
    return a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
  });
  return pairs.map(([k, v]) => `${k}=${v}`).join('&');
}

function sigV4EncodeQuery(s: string): string {
  return s.replace(/[^A-Za-z0-9\-_.~]/g, (ch) => {
    const enc = encodeURIComponent(ch);
    return enc.replace(/%[0-9a-f]{2}/g, (m) => m.toUpperCase());
  });
}

function normalizeHeaderValue(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

function pickHeader(headers: Record<string, string>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  const ab = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  // `Buffer.from(x, 'hex')` silently drops invalid input, hence the length guard.
  if (ab.length !== bb.length || ab.length === 0) return false;
  return timingSafeEqual(ab, bb);
}

export function validateAmzDateMatchesCredentialDate(
  amzDate: string,
  credentialDate: string
): boolean {
  const isoMatch = /^(\d{8})T\d{6}Z$/.exec(amzDate);
  if (isoMatch) {
    return isoMatch[1] === credentialDate;
  }
  try {
    const parsed = new Date(amzDate);
    if (Number.isNaN(parsed.getTime())) return false;
    const yyyy = parsed.getUTCFullYear().toString().padStart(4, '0');
    const mm = (parsed.getUTCMonth() + 1).toString().padStart(2, '0');
    const dd = parsed.getUTCDate().toString().padStart(2, '0');
    return `${yyyy}${mm}${dd}` === credentialDate;
  } catch {
    return false;
  }
}

export function amzDateOutsideSkew(amzDate: string, now: Date): boolean {
  const iso = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(amzDate);
  let ts: Date;
  if (iso) {
    ts = new Date(
      Date.UTC(
        Number(iso[1]),
        Number(iso[2]) - 1,
        Number(iso[3]),
        Number(iso[4]),
        Number(iso[5]),
        Number(iso[6])
      )
    );
  } else {
    ts = new Date(amzDate);
  }
  if (Number.isNaN(ts.getTime())) return true;
  const deltaMs = Math.abs(ts.getTime() - now.getTime());
  return deltaMs > 15 * 60 * 1000;
}

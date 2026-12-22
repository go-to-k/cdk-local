/**
 * Secrecy: a credential-chain error can quote the `credential_process` command line; never show it
 * at warn level or in responses.
 */
import { getLogger } from '../utils/logger.js';

const SERVICE_MESSAGE_MAX = 512;

/**
 * `String()` throws on null-prototype objects or a throwing `toString`; a throw here would escape
 * the caller's `catch`.
 */
export function stringifyThrown(err: unknown): string {
  try {
    return err instanceof Error ? String(err.message) : String(err);
  } catch {
    return '[unstringifiable throw]';
  }
}

/**
 * `err.name` can be wire-derived and forge log lines; validate the whole string, since truncation
 * keeps newlines.
 */
export function clampErrorName(err: unknown): string {
  let rawKind: unknown;
  try {
    rawKind = err instanceof Error ? err.name : 'unknown';
  } catch {
    return 'unknown';
  }
  return typeof rawKind === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(rawKind)
    ? rawKind
    : 'unknown';
}

/** `code` can be copied from a hostile response body, so the clamp is required. */
export function clampErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  let raw: unknown;
  try {
    raw = (err as { code?: unknown }).code;
  } catch {
    return undefined;
  }
  if (typeof raw !== 'string') return undefined;
  return /^[A-Za-z0-9_.-]{1,64}$/.test(raw) ? raw : undefined;
}

/**
 * Structural rather than `instanceof`: avoids loading the SDK at startup and works across
 * duplicate `@smithy/core` copies.
 */
export function isAwsServiceException(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { $fault?: unknown; $metadata?: unknown };
  try {
    return (
      Boolean(candidate.$metadata) &&
      (candidate.$fault === 'client' || candidate.$fault === 'server')
    );
  } catch {
    return false;
  }
}

/**
 * Zl/Zp break lines in HTML and are not in Cc/Cf; Cs catches lone surrogates, which break JSON
 * encoding.
 */
export function flattenToOneLine(message: string): string {
  return message.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/gu, ' ');
}

export function sanitizeServiceExceptionMessage(message: string): string {
  // Cut on code points, not UTF-16 units (surrogate pairs) or `Intl.Segmenter` (locale-dependent).
  // oxlint-disable-next-line typescript/no-misused-spread
  const points = [...flattenToOneLine(message)];
  if (points.length <= SERVICE_MESSAGE_MAX) return points.join('');
  return `${points.slice(0, SERVICE_MESSAGE_MAX).join('')}[... truncated; ${points.length}-character message]`;
}

export function describeCredentialLoadFailure(err: unknown): string {
  return describeWithheld(err, stringifyThrown(err).length, (text) => text);
}

function describeWithheld(
  err: unknown,
  messageLength: number,
  scrub: (text: string) => string
): string {
  const code = clampErrorCode(err);
  const kind = code === undefined ? clampErrorName(err) : `${clampErrorName(err)} ${code}`;
  return `${scrub(kind)}; ${messageLength}-character message withheld, logged at debug level under --verbose`;
}

/**
 * `scrub` must run on the raw message before capping, or truncation can leave part of a withheld
 * value.
 */
export function describeAwsFailureForWarn(
  err: unknown,
  operation: string,
  scrub: (text: string) => string = (text) => text
): string {
  const message = scrub(stringifyThrown(err));
  if (isAwsServiceException(err)) {
    return `${scrub(clampErrorName(err))}: ${sanitizeServiceExceptionMessage(message)}`;
  }
  getLogger().debug(
    `${operation}: the AWS SDK's own failure message was: ${flattenToOneLine(message)}`
  );
  return describeWithheld(err, message.length, scrub);
}

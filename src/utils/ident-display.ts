import { createHash } from 'node:crypto';

export const UNRENDERABLE = '<unrenderable>';

export const IDENT_MAX_CODE_POINTS = 255;

export const STACK_REF_MAX_CODE_POINTS = 128 + 4 * (1 + IDENT_MAX_CODE_POINTS);

const CUT_DIGEST_HEX_CHARS = 32;

/**
 * No space, bracket or quote, so a bare value cannot forge surrounding text; `,` is handled by
 * listMember.
 */
const PLAIN_IDENT = /^[A-Za-z0-9:_@./+=,~-]+$/;

function toDisplayText(value: unknown): string {
  if (value === undefined || value === null) return '';
  try {
    // eslint-disable-next-line typescript/no-base-to-string -- any value may arrive; `[object Object]` is an acceptable rendering of a non-string.
    return String(value);
  } catch {
    try {
      return Object.prototype.toString.call(value);
    } catch {
      return UNRENDERABLE;
    }
  }
}

/**
 * Bare only if sanitizing changed nothing: trimming alone could make a padded value print like the
 * genuine one.
 */
export function displayIdent(
  value: unknown,
  opts?: { maxCodePoints?: number; listMember?: boolean }
): string {
  const raw = toDisplayText(value);
  if (raw === '') return UNRENDERABLE;
  const clean = raw.replace(/[^ -~]/g, ' ').trim();
  if (!clean) return UNRENDERABLE;
  const requested = opts?.maxCodePoints ?? IDENT_MAX_CODE_POINTS;
  const cap = Number.isFinite(requested)
    ? Math.max(1, Math.floor(requested))
    : IDENT_MAX_CODE_POINTS;
  const truncated = clean.length > cap;
  const text = truncated ? clean.slice(0, cap) : clean;
  const altered = clean !== raw;
  const plain = PLAIN_IDENT.test(text) && !(opts?.listMember === true && text.includes(','));
  const shown = !altered && plain ? text : JSON.stringify(text);
  if (!truncated) return shown;
  const tail = clean.slice(cap);
  const digest = createHash('sha256').update(tail).digest('hex').slice(0, CUT_DIGEST_HEX_CHARS);
  return `${shown} [cut: ${tail.length} more characters withheld, tail sha256:${digest}]`;
}

export function displayStackName(value: unknown): string {
  return displayIdent(value, { maxCodePoints: STACK_REF_MAX_CODE_POINTS });
}

const OUTPUT_UNSAFE =
  // eslint-disable-next-line no-control-regex -- the control characters are exactly what is escaped.
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

export function displayToolOutput(text: string): string {
  return text.replace(OUTPUT_UNSAFE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** Redacted argv output is for display only; never pass it to `spawn`. */

const REDACTED_ARGV_VALUE = '***';

const ARGV_VALUE_BEARING_FLAGS: ReadonlySet<string> = new Set([
  '-e',
  '--env',
  '--opt',
  '--label',
  '--build-arg',
]);

const ARGV_PARAM_LIST_FLAGS: ReadonlySet<string> = new Set(['--cache-from', '--cache-to']);

/**
 * Allowlist on purpose: params are joined with unquoted commas, so a secret's tail can look like
 * its own part.
 */
const ARGV_PARAM_LIST_LOCATOR_PARAMS: ReadonlySet<string> = new Set([
  'type',
  'mode',
  'compression',
  'compression-level',
  'force-compression',
  'ignore-error',
  'image-manifest',
  'oci-mediatypes',
  'timeout',
  'ref',
  'dest',
  'src',
  'digest',
  'tag',
  'region',
  'bucket',
  'name',
  'prefix',
  'manifests_prefix',
  'blobs_prefix',
  'use_path_style',
  'upload_parallelism',
  'touch_refresh',
  'account_name',
  'scope',
]);

/**
 * azblob `account_url` can carry a SAS token in its query, so URL params are stripped before
 * display.
 */
const ARGV_PARAM_LIST_URL_PARAMS: ReadonlySet<string> = new Set([
  'account_url',
  'endpoint_url',
  'url',
  'url_v2',
]);

/**
 * Must return a different string whenever it masks (callers compare); unparseable values fail
 * closed.
 */
function redactUrlLocator(value: string): string {
  if (value === '') return value;
  const authority = /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:)?\/\//.exec(value);
  if (authority === null) return REDACTED_ARGV_VALUE;
  const prefix = authority[0];
  let rest = value.slice(prefix.length);

  // Cut at the LAST `@`: userinfo may contain unescaped `/` or `?`.
  const lastAt = rest.lastIndexOf('@');
  if (lastAt >= 0) {
    rest = `${REDACTED_ARGV_VALUE}${rest.slice(lastAt)}`;
  } else {
    const host = rest.split(/[/?#]/)[0]!;
    // Exempt only a real bracketed IPv6 literal from the colon test; other bracketed text may be a
    // secret.
    const ipv6 = /^\[[0-9A-Fa-f:.]+\]/.exec(host);
    const bare = ipv6 ? host.slice(ipv6[0].length) : host;
    if (/:(?!\d{1,5}$)/.test(bare)) return REDACTED_ARGV_VALUE;
  }

  for (const delimiter of ['?', '#']) {
    const at = rest.indexOf(delimiter);
    if (at >= 0) rest = `${rest.slice(0, at)}${delimiter}${REDACTED_ARGV_VALUE}`;
  }
  return `${prefix}${rest}`;
}

function maskArgvFlagValue(flag: string, value: string): string | undefined {
  if (ARGV_VALUE_BEARING_FLAGS.has(flag)) {
    const eqIdx = value.indexOf('=');
    // `>= 0`: an empty key (`=secret`) still carries a value.
    return eqIdx >= 0 ? `${value.substring(0, eqIdx)}=${REDACTED_ARGV_VALUE}` : undefined;
  }
  if (ARGV_PARAM_LIST_FLAGS.has(flag)) {
    let masked = false;
    const rawParts = value.split(',');
    const parts = rawParts.map((part, index) => {
      // Mask everything after the first masked part: the comma split is lossy.
      if (part === '') return part;
      if (masked) return REDACTED_ARGV_VALUE;
      const eqIdx = part.indexOf('=');
      if (eqIdx < 0) {
        if (index === 0) return part;
        masked = true;
        return REDACTED_ARGV_VALUE;
      }
      const name = part.substring(0, eqIdx);
      const normalized = name.trim().toLowerCase();
      if (ARGV_PARAM_LIST_URL_PARAMS.has(normalized)) {
        // A later `@` means the comma split cut this URL's userinfo.
        if (rawParts.slice(index + 1).some((later) => later.includes('@'))) {
          masked = true;
          return `${name}=${REDACTED_ARGV_VALUE}`;
        }
        const rawUrl = part.substring(eqIdx + 1);
        const safeUrl = redactUrlLocator(rawUrl);
        if (safeUrl === rawUrl) return part;
        masked = true;
        return `${name}=${safeUrl}`;
      }
      if (ARGV_PARAM_LIST_LOCATOR_PARAMS.has(normalized)) return part;
      masked = true;
      return `${name}=${REDACTED_ARGV_VALUE}`;
    });
    return masked ? parts.join(',') : undefined;
  }
  return undefined;
}

function maskAttachedShortFlag(arg: string): string | undefined {
  if (arg.startsWith('--') || !arg.startsWith('-')) return undefined;
  // In a cluster, everything after the leftmost value-taking short flag is its value.
  let chosen: { at: number; flag: string } | undefined;
  for (const flag of ARGV_VALUE_BEARING_FLAGS) {
    if (flag.length !== 2 || !flag.startsWith('-') || flag[1] === '-') continue;
    const at = arg.indexOf(flag[1]!, 1);
    if (at < 0 || at === arg.length - 1) continue;
    if (chosen === undefined || at < chosen.at) chosen = { at, flag };
  }
  if (chosen === undefined) return undefined;
  const masked = maskArgvFlagValue(chosen.flag, arg.slice(chosen.at + 1));
  return masked === undefined ? undefined : `${arg.slice(0, chosen.at + 1)}${masked}`;
}

function trailingShortFlagOfCluster(arg: string): string | undefined {
  if (arg.startsWith('--') || !arg.startsWith('-')) return undefined;
  const last = arg[arg.length - 1]!;
  for (const flag of ARGV_VALUE_BEARING_FLAGS) {
    if (flag.length === 2 && flag.startsWith('-') && flag[1] !== '-' && flag[1] === last) {
      return flag;
    }
  }
  return undefined;
}

export function redactDockerArgvValues(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const cur = args[i]!;
    const joinedEq = cur.indexOf('=');
    if (joinedEq > 0) {
      const maskedJoined = maskArgvFlagValue(
        cur.substring(0, joinedEq),
        cur.substring(joinedEq + 1)
      );
      if (maskedJoined !== undefined) {
        out.push(`${cur.substring(0, joinedEq)}=${maskedJoined}`);
        continue;
      }
    }
    const maskedAttached = maskAttachedShortFlag(cur);
    if (maskedAttached !== undefined) {
      out.push(maskedAttached);
      continue;
    }
    const next = args[i + 1];
    if (typeof next === 'string') {
      const pairFlag = ARGV_VALUE_BEARING_FLAGS.has(cur)
        ? cur
        : (trailingShortFlagOfCluster(cur) ?? cur);
      const maskedNext = maskArgvFlagValue(pairFlag, next);
      if (maskedNext !== undefined) {
        out.push(cur, maskedNext);
        i++;
        continue;
      }
    }
    out.push(cur);
  }
  return out;
}

/** execFile's err.message contains the full argv, secrets included. */
export function describeExitWithoutArgv(err: unknown): string {
  const e = err as { code?: unknown; signal?: unknown };
  if (typeof e?.signal === 'string' && e.signal !== '') return `killed by ${e.signal}`;
  if (typeof e?.code === 'number') return `exited with code ${e.code}`;
  if (typeof e?.code === 'string' && e.code !== '') return `failed (${e.code})`;
  return 'failed with no output';
}

function normaliseHostLiteral(hostname: string): string {
  return hostname.trim().replace(/^\[/, '').replace(/\]$/, '').toLowerCase();
}

function isLoopbackLiteral(h: string): boolean {
  if (h === 'localhost') return true;
  if (h === '::1' || h === '0:0:0:0:0:0:0:1') return true;
  // Check the high hextet arithmetically: a `7f` pattern admits a short hextet (`::ffff:7f:1` is
  // 0.127.0.1).
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
  if (mapped) return parseInt(mapped[1]!, 16) >> 8 === 127;
  const dotted = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!dotted) return false;
  const octets = dotted.slice(1).map(Number);
  if (octets.some((o) => o > 255)) return false;
  return octets[0] === 127;
}

function isWildcardLiteral(h: string): boolean {
  return (
    h === '0.0.0.0' ||
    h === '::' ||
    h === '0:0:0:0:0:0:0:0' ||
    h === '::ffff:0.0.0.0' ||
    h === '::ffff:0:0'
  );
}

// studio's bound decides where request bodies are sent: do not widen it to isLoopbackHost's extra
// spellings (`*.localhost`, trailing dot).
export function isLoopbackHostname(hostname: string): boolean {
  return isLoopbackLiteral(normaliseHostLiteral(hostname));
}

export function isWildcardHostname(hostname: string): boolean {
  return isWildcardLiteral(normaliseHostLiteral(hostname));
}

/**
 * A false negative here proxies local JWKS reads and the JWT verifier then accepts every token. Do
 * not extend to private ranges.
 */
export function isLoopbackHost(hostname: string): boolean {
  const h = normaliseHostLiteral(hostname).replace(/\.$/, '');
  return h.endsWith('.localhost') || isLoopbackLiteral(h) || isWildcardLiteral(h);
}

/** A `Host` header naming a loopback address; a missing or malformed one is not. */
export function isLoopbackHostHeader(host: string | undefined): boolean {
  if (host === undefined) return false;
  try {
    return isLoopbackHostname(new URL(`http://${host}`).hostname);
  } catch {
    return false;
  }
}

/**
 * An unbracketed colon host that is not an address (e.g. raw CRLF input) must pass through
 * unbracketed.
 */

const IPV6_LITERAL_CHARS = /^[0-9A-Fa-f:.]+$/;

/** Zone ids are dropped, even inside brackets, because no URL parser accepts them. */
export function formatHostForAuthority(host: string): string {
  const wrapped = host.length > 1 && host.startsWith('[') && host.endsWith(']');
  const inner = wrapped ? host.slice(1, -1) : host;
  if (!inner.includes(':')) return host;
  const zoneAt = inner.indexOf('%');
  const literal = zoneAt === -1 ? inner : inner.slice(0, zoneAt);
  if (!IPV6_LITERAL_CHARS.test(literal)) return host;
  return `[${literal}]`;
}

export function formatAuthority(host: string, port: number | string): string {
  return `${formatHostForAuthority(host)}:${port}`;
}

/**
 * Input is attacker-controlled (Host header): return '' for malformed brackets or ambiguous colons,
 * never a guessed fragment. An unbracketed port is not validated.
 */
export function hostFromAuthority(authority: string): string {
  if (authority.startsWith('[')) {
    const close = authority.indexOf(']');
    if (close === -1) return '';
    const afterBracket = authority.slice(close + 1);
    if (afterBracket !== '' && !/^:\d+$/.test(afterBracket)) return '';
    return authority.slice(1, close);
  }
  const firstColon = authority.indexOf(':');
  if (firstColon === -1) return authority;
  if (authority.includes(':', firstColon + 1)) return '';
  return authority.slice(0, firstColon);
}

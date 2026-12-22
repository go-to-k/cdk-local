export interface AlbHttpHeaderCondition {
  name: string;
  values: readonly string[];
}

export interface AlbQueryStringCondition {
  key?: string;
  value: string;
}

export interface AlbPathRule<T> {
  priority: number;
  pathPatterns: string[];
  hostPatterns?: string[];
  httpHeaderConditions?: readonly AlbHttpHeaderCondition[];
  httpRequestMethods?: readonly string[];
  queryStringConditions?: readonly AlbQueryStringCondition[];
  sourceIpCidrs?: readonly string[];
  target: T;
}

export interface AlbRequestMatch {
  path: string;
  host?: string;
  headers?: NodeJS.Dict<string | string[]>;
  method?: string;
  sourceIp?: string;
}

export function matchAlbPathRule<T>(
  req: AlbRequestMatch | string,
  rules: readonly AlbPathRule<T>[]
): T | undefined {
  const facts: AlbRequestMatch = typeof req === 'string' ? { path: req } : req;
  const requestPath = pathOf(facts.path);
  const requestQuery = queryOf(facts.path);
  const requestHost = facts.host !== undefined ? hostOf(facts.host) : undefined;
  const ordered = [...rules].sort((a, b) => a.priority - b.priority);
  for (const rule of ordered) {
    if (ruleMatches(rule, requestPath, requestQuery, requestHost, facts)) return rule.target;
  }
  return undefined;
}

function ruleMatches<T>(
  rule: AlbPathRule<T>,
  requestPath: string,
  requestQuery: string,
  requestHost: string | undefined,
  facts: AlbRequestMatch
): boolean {
  if (rule.pathPatterns.length > 0) {
    if (!rule.pathPatterns.some((pattern) => globToRegExp(pattern, false).test(requestPath))) {
      return false;
    }
  }
  const hostPatterns = rule.hostPatterns ?? [];
  if (hostPatterns.length > 0) {
    if (requestHost === undefined) return false;
    if (!hostPatterns.some((pattern) => globToRegExp(pattern, true).test(requestHost))) {
      return false;
    }
  }
  const headerConditions = rule.httpHeaderConditions ?? [];
  if (headerConditions.length > 0) {
    if (!headerConditions.every((cond) => httpHeaderConditionMatches(cond, facts.headers))) {
      return false;
    }
  }
  const methods = rule.httpRequestMethods ?? [];
  if (methods.length > 0) {
    if (facts.method === undefined) return false;
    if (!methods.includes(facts.method)) return false;
  }
  const queryConditions = rule.queryStringConditions ?? [];
  if (queryConditions.length > 0) {
    const params = parseQueryParams(requestQuery);
    if (!queryConditions.some((cond) => queryStringConditionMatches(cond, params))) {
      return false;
    }
  }
  const cidrs = rule.sourceIpCidrs ?? [];
  if (cidrs.length > 0) {
    if (facts.sourceIp === undefined) return false;
    const ip = unmapV4MappedV6(facts.sourceIp);
    if (!cidrs.some((cidr) => albCidrMatches(cidr, ip))) return false;
  }
  return true;
}

export function albPathPatternMatches(pattern: string, requestPath: string): boolean {
  return globToRegExp(pattern, false).test(pathOf(requestPath));
}

export function albHostPatternMatches(pattern: string, requestHost: string): boolean {
  return globToRegExp(pattern, true).test(hostOf(requestHost));
}

export function httpHeaderConditionMatches(
  cond: AlbHttpHeaderCondition,
  headers: NodeJS.Dict<string | string[]> | undefined
): boolean {
  if (!headers) return false;
  const targetName = cond.name.toLowerCase();
  const rawValue = headerLookup(headers, targetName);
  if (rawValue === undefined) return false;
  const headerValues = Array.isArray(rawValue) ? rawValue : [rawValue];
  return cond.values.some((glob) => {
    const re = globToRegExp(glob, true);
    return headerValues.some((v) => re.test(v.toLowerCase()));
  });
}

export function queryStringConditionMatches(
  cond: AlbQueryStringCondition,
  params: ReadonlyArray<{ key: string; value: string }>
): boolean {
  const valueRe = globToRegExp(cond.value, true);
  const keyRe = cond.key !== undefined ? globToRegExp(cond.key, true) : undefined;
  return params.some((p) => {
    if (keyRe !== undefined && !keyRe.test(p.key.toLowerCase())) return false;
    return valueRe.test(p.value.toLowerCase());
  });
}

export function albCidrMatches(cidr: string, ip: string): boolean {
  const parsed = parseCidr(cidr);
  if (!parsed) return false;
  const addr = parseIpAddress(ip);
  if (!addr) return false;
  if (parsed.family !== addr.family) return false;
  return matchBitPrefix(parsed.bytes, addr.bytes, parsed.prefixLength);
}

function pathOf(url: string): string {
  let end = url.length;
  const q = url.indexOf('?');
  if (q !== -1) end = q;
  const h = url.indexOf('#');
  if (h !== -1 && h < end) end = h;
  return url.slice(0, end);
}

function queryOf(url: string): string {
  const q = url.indexOf('?');
  if (q === -1) return '';
  const rest = url.slice(q + 1);
  const h = rest.indexOf('#');
  return h === -1 ? rest : rest.slice(0, h);
}

function parseQueryParams(query: string): Array<{ key: string; value: string }> {
  if (!query) return [];
  const out: Array<{ key: string; value: string }> = [];
  for (const pair of query.split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const rawKey = eq === -1 ? pair : pair.slice(0, eq);
    const rawValue = eq === -1 ? '' : pair.slice(eq + 1);
    out.push({ key: decodeQueryPart(rawKey), value: decodeQueryPart(rawValue) });
  }
  return out;
}

function decodeQueryPart(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
}

function hostOf(host: string): string {
  const trimmed = host.trim();
  if (trimmed.startsWith('[')) {
    const close = trimmed.indexOf(']');
    if (close !== -1) return trimmed.slice(0, close + 1).toLowerCase();
    return trimmed.toLowerCase();
  }
  const colon = trimmed.indexOf(':');
  const bare = colon === -1 ? trimmed : trimmed.slice(0, colon);
  return bare.toLowerCase();
}

function headerLookup(
  headers: NodeJS.Dict<string | string[]>,
  lowerCaseName: string
): string | string[] | undefined {
  const direct = headers[lowerCaseName];
  if (direct !== undefined) return direct;
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lowerCaseName) return headers[key];
  }
  return undefined;
}

const REGEXP_META = /[.+^${}()|[\]\\]/;

function globToRegExp(pattern: string, caseInsensitive: boolean): RegExp {
  const source = caseInsensitive ? pattern.toLowerCase() : pattern;
  let body = '';
  for (const ch of source) {
    if (ch === '*') body += '.*';
    else if (ch === '?') body += '.';
    else if (REGEXP_META.test(ch)) body += `\\${ch}`;
    else body += ch;
  }
  return new RegExp(`^${body}$`);
}

interface CidrParsed {
  family: 'v4' | 'v6';
  bytes: Uint8Array;
  prefixLength: number;
}

interface IpParsed {
  family: 'v4' | 'v6';
  bytes: Uint8Array;
}

function parseCidr(cidr: string): CidrParsed | undefined {
  const slash = cidr.indexOf('/');
  if (slash === -1) return undefined;
  const addrPart = cidr.slice(0, slash);
  const prefixPart = cidr.slice(slash + 1);
  if (!/^\d+$/.test(prefixPart)) return undefined;
  const prefixLength = parseInt(prefixPart, 10);
  const addr = parseIpAddress(addrPart);
  if (!addr) return undefined;
  const maxPrefix = addr.family === 'v4' ? 32 : 128;
  if (prefixLength < 0 || prefixLength > maxPrefix) return undefined;
  return { family: addr.family, bytes: addr.bytes, prefixLength };
}

function parseIpAddress(ip: string): IpParsed | undefined {
  if (ip.includes('.') && !ip.includes(':')) {
    return parseIpv4(ip);
  }
  if (ip.includes(':')) {
    return parseIpv6(ip);
  }
  return undefined;
}

function parseIpv4(ip: string): IpParsed | undefined {
  const parts = ip.split('.');
  if (parts.length !== 4) return undefined;
  const bytes = new Uint8Array(4);
  for (let i = 0; i < 4; i++) {
    const part = parts[i]!;
    if (!/^\d+$/.test(part)) return undefined;
    const n = parseInt(part, 10);
    if (n < 0 || n > 255) return undefined;
    bytes[i] = n;
  }
  return { family: 'v4', bytes };
}

function parseIpv6(ip: string): IpParsed | undefined {
  let s = ip;
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);

  let v4Suffix: Uint8Array | undefined;
  const lastColon = s.lastIndexOf(':');
  if (lastColon !== -1 && s.slice(lastColon + 1).includes('.')) {
    const v4Part = s.slice(lastColon + 1);
    const parsed = parseIpv4(v4Part);
    if (!parsed) return undefined;
    v4Suffix = parsed.bytes;
    s = s.slice(0, lastColon) + ':0:0';
  }

  const doubleColon = s.indexOf('::');
  let head: string[];
  let tail: string[];
  if (doubleColon === -1) {
    head = s.split(':');
    tail = [];
  } else {
    head = s.slice(0, doubleColon) === '' ? [] : s.slice(0, doubleColon).split(':');
    tail = s.slice(doubleColon + 2) === '' ? [] : s.slice(doubleColon + 2).split(':');
  }
  if (head.length + tail.length > 8) return undefined;
  if (doubleColon === -1 && head.length !== 8) return undefined;

  const groups: number[] = new Array(8).fill(0);
  for (let i = 0; i < head.length; i++) {
    const g = parseHexGroup(head[i]!);
    if (g === undefined) return undefined;
    groups[i] = g;
  }
  for (let i = 0; i < tail.length; i++) {
    const g = parseHexGroup(tail[tail.length - 1 - i]!);
    if (g === undefined) return undefined;
    groups[7 - i] = g;
  }

  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    bytes[i * 2] = (groups[i]! >> 8) & 0xff;
    bytes[i * 2 + 1] = groups[i]! & 0xff;
  }
  if (v4Suffix) {
    bytes[12] = v4Suffix[0]!;
    bytes[13] = v4Suffix[1]!;
    bytes[14] = v4Suffix[2]!;
    bytes[15] = v4Suffix[3]!;
  }
  return { family: 'v6', bytes };
}

function parseHexGroup(g: string): number | undefined {
  if (g.length === 0 || g.length > 4) return undefined;
  if (!/^[0-9a-fA-F]+$/.test(g)) return undefined;
  return parseInt(g, 16);
}

function unmapV4MappedV6(ip: string): string {
  const m = /^::ffff:(.+)$/i.exec(ip);
  if (!m) return ip;
  const suffix = m[1]!;
  if (suffix.includes('.')) return suffix;
  const parts = suffix.split(':');
  if (parts.length !== 2) return ip;
  const high = parseInt(parts[0]!, 16);
  const low = parseInt(parts[1]!, 16);
  if (!Number.isFinite(high) || !Number.isFinite(low)) return ip;
  return `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`;
}

function matchBitPrefix(a: Uint8Array, b: Uint8Array, prefixLength: number): boolean {
  if (a.length !== b.length) return false;
  const fullBytes = Math.floor(prefixLength / 8);
  for (let i = 0; i < fullBytes; i++) {
    if (a[i] !== b[i]) return false;
  }
  const remainingBits = prefixLength % 8;
  if (remainingBits === 0) return true;
  const mask = 0xff << (8 - remainingBits);
  return (a[fullBytes]! & mask) === (b[fullBytes]! & mask);
}

import { describe, expect, it } from 'vite-plus/test';
import {
  formatAuthority,
  formatHostForAuthority,
  hostFromAuthority,
} from '../../../src/utils/url-authority.js';

interface HostRow {
  readonly host: string;
  readonly expected: string;
  readonly why: string;
  readonly parses?: false;
  readonly parsedAs?: string;
}

const HOSTS: readonly HostRow[] = [
  { host: '::', expected: '[::]', why: 'the IPv6 wildcard — the bug in the issue' },
  { host: '::1', expected: '[::1]', why: 'IPv6 loopback' },
  { host: 'fe80::1', expected: '[fe80::1]', why: 'a link-local literal' },
  { host: '[::1]', expected: '[::1]', why: 'ALREADY bracketed — must not double-bracket' },
  {
    host: 'FE80::1',
    expected: '[FE80::1]',
    parsedAs: '[fe80::1]',
    why: 'uppercase hex is a legal literal; the PARSER lowercases, the helper does not',
  },
  {
    host: '2001:DB8::1',
    expected: '[2001:DB8::1]',
    parsedAs: '[2001:db8::1]',
    why: 'mixed-case documentation prefix',
  },
  {
    host: '[fe80::1%en0]',
    expected: '[fe80::1]',
    why: 'bracketed WITH a zone — the zone must still be dropped',
  },
  {
    host: 'fe80::1%en0',
    expected: '[fe80::1]',
    why: 'a zone id — dropped, since no URL parser accepts one',
  },
  { host: '0.0.0.0', expected: '0.0.0.0', why: 'the IPv4 wildcard — the spelling that already worked' },
  { host: '127.0.0.1', expected: '127.0.0.1', why: 'IPv4 loopback, the default everywhere' },
  { host: 'localhost', expected: 'localhost', why: 'a registered name' },
  { host: 'example.com', expected: 'example.com', why: 'a dotted registered name' },
  { host: '', expected: '', why: 'no host at all — the caller has a bug, not the helper', parses: false },
  {
    host: 'example.test  x-injected: yes',
    expected: 'example.test  x-injected: yes',
    why: 'a colon in something that CANNOT be an address',
    parses: false,
  },
];

const PORT = 8080;

describe('formatHostForAuthority / formatAuthority (issue #599)', () => {
  for (const row of HOSTS) {
    describe(`host '${row.host}' (${row.why})`, () => {
      it(`renders as '${row.expected}'`, () => {
        expect(formatHostForAuthority(row.host)).toBe(row.expected);
        expect(formatAuthority(row.host, PORT)).toBe(`${row.expected}:${PORT}`);
      });

      it('is idempotent', () => {
        const once = formatHostForAuthority(row.host);
        expect(formatHostForAuthority(once)).toBe(once);
      });

      if (row.parses === false) {
        it('does NOT parse as a URL, and that is the documented answer', () => {
          expect(() => new URL(`http://${formatAuthority(row.host, PORT)}`)).toThrow();
        });
      } else {
        it('composes a URL the WHATWG parser accepts, whose hostname round-trips', () => {
          const parsedAs = row.parsedAs ?? row.expected;
          const authority = formatAuthority(row.host, PORT);
          const url = new URL(`http://${authority}`);
          expect(url.port).toBe(String(PORT));
          expect(url.hostname).toBe(parsedAs);
          expect(formatAuthority(url.hostname, url.port)).toBe(`${parsedAs}:${PORT}`);
          expect(new URL(`http://${formatAuthority(url.hostname, url.port)}`).hostname).toBe(
            parsedAs
          );
        });
      }
    });
  }

  it('accepts a string port as well as a number', () => {
    expect(formatAuthority('::1', '8080')).toBe('[::1]:8080');
    expect(formatAuthority('127.0.0.1', '8080')).toBe('127.0.0.1:8080');
  });

  it('survives a hostname the URL parser NORMALISES, without double-bracketing', () => {
    const first = formatAuthority('::ffff:127.0.0.1', PORT);
    const url = new URL(`http://${first}`);
    expect(url.hostname).toBe('[::ffff:7f00:1]');
    expect(formatAuthority(url.hostname, url.port)).toBe(`[::ffff:7f00:1]:${PORT}`);
  });

  it('leaves a `%` that is not a zone id alone, since it is not an IPv6 literal', () => {
    expect(formatHostForAuthority('weird%name')).toBe('weird%name');
  });

  it('brackets only what could BE an address, not merely what contains a colon', () => {
    for (const h of ['::', '::1', 'fe80::1', '::ffff:127.0.0.1', 'a:b:c'])
      expect(formatHostForAuthority(h), h).toBe(`[${h}]`);
    for (const h of ['host:name', 'example.test  x-injected: yes', 'http://x', 'a:b/c'])
      expect(formatHostForAuthority(h), h).toBe(h);
    expect(formatHostForAuthority(':')).toBe('[:]');
  });
});

describe('hostFromAuthority (issue #599)', () => {
  for (const row of HOSTS.filter((r) => r.parses !== false)) {
    const expectedBare = row.expected.startsWith('[')
      ? row.expected.slice(1, -1)
      : row.expected;

    it(`recovers '${expectedBare}' from the authority built for '${row.host}'`, () => {
      expect(hostFromAuthority(formatAuthority(row.host, PORT))).toBe(expectedBare);
    });

    it(`round-trips '${row.host}' back through formatAuthority unchanged`, () => {
      const authority = formatAuthority(row.host, PORT);
      expect(formatAuthority(hostFromAuthority(authority), PORT)).toBe(authority);
    });
  }

  it('reads a bare host with no port', () => {
    expect(hostFromAuthority('example.com')).toBe('example.com');
    expect(hostFromAuthority('[::1]')).toBe('::1');
    expect(hostFromAuthority('')).toBe('');
  });

  it('refuses to guess at a malformed authority, on BOTH arms', () => {
    for (const a of [
      '::1:8080',
      'fe80::1:8080',
      '2001:db8::1',
      'a:b:c:8080',
      'example.test  x-injected: yes:8080',
      '::',
      '[evil.example',
      '[a:b]junk',
      '[x:y',
      '[::1]:80x',
      '[::1]junk:8080',
    ]) {
      expect(hostFromAuthority(a), a).toBe('');
    }
  });

  it('still accepts a WELL-FORMED bracketed authority, with or without a port', () => {
    expect(hostFromAuthority('[::1]')).toBe('::1');
    expect(hostFromAuthority('[::1]:8080')).toBe('::1');
    expect(hostFromAuthority('[fe80::1]:1')).toBe('fe80::1');
    expect(hostFromAuthority('[FE80::1]:65535')).toBe('FE80::1');
  });

  it('still reads the ordinary single-colon and no-colon spellings', () => {
    expect(hostFromAuthority('127.0.0.1:8080')).toBe('127.0.0.1');
    expect(hostFromAuthority('example.com:8080')).toBe('example.com');
    expect(hostFromAuthority('example.com')).toBe('example.com');
  });
});

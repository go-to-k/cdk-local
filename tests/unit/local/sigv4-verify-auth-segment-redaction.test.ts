import { describe, it, expect, vi, afterEach } from 'vite-plus/test';
import {
  verifySigV4,
  redactAuthorizationSegment,
  redactSignature,
  boundTimestampHeader,
  type SigV4VerifyRequest,
  type ResolvedCredentials,
} from '../../../src/local/sigv4-verify.js';
import { getLogger } from '../../../src/utils/logger.js';
import { setEmbedConfig, resetEmbedConfig } from '../../../src/local/embed-config.js';

const NOW = new Date('2026-01-01T00:00:00Z');

const LOCAL_CREDS: ResolvedCredentials = {
  accessKeyId: 'AKIALOCALEXAMPLE',
  secretAccessKey: 'secret',
};

const loadLocal = async (): Promise<ResolvedCredentials> => LOCAL_CREDS;

const SIGNATURE = 'f00dfeed'.repeat(8);

const WITHHELD = /<withheld: \d+ characters of unparsed header material>/;

async function infoOnReject(authorization: string): Promise<string> {
  const spy = vi.spyOn(getLogger(), 'info').mockImplementation(() => {});
  const req: SigV4VerifyRequest = {
    method: 'POST',
    rawUrl: '/',
    headers: {
      host: '127.0.0.1:65483',
      'x-amz-date': '20260101T000000Z',
      authorization,
    },
    body: Buffer.alloc(0),
  };
  const result = await verifySigV4(req, loadLocal, { now: () => NOW });
  expect(result.allow).toBe(false);
  const joined = spy.mock.calls.map((c) => String(c[0])).join('\n');
  spy.mockRestore();
  expect(joined).toContain('AWS_IAM authorizer: rejecting request');
  return joined;
}

async function warnOnForeignId(
  authorization: string,
  opts: { strict?: boolean; oacFronted?: boolean } = {}
): Promise<string> {
  const spy = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
  const req: SigV4VerifyRequest = {
    method: 'POST',
    rawUrl: '/',
    headers: {
      host: '127.0.0.1:65483',
      'x-amz-date': '20260101T000000Z',
      authorization,
    },
    body: Buffer.alloc(0),
  };
  const result = await verifySigV4(req, loadLocal, { now: () => NOW, ...opts });
  expect(result.allow).toBe(!(opts.strict === true && opts.oacFronted !== true));
  const joined = spy.mock.calls.map((c) => String(c[0])).join('\n');
  spy.mockRestore();
  expect(joined).toContain('access-key-id');
  return joined;
}

describe('redactAuthorizationSegment — the quote/withhold boundary (issue #555)', () => {
  it('quotes a short single-token segment verbatim', () => {
    expect(redactAuthorizationSegment('aws3_request')).toBe('aws3_request');
    expect(redactAuthorizationSegment('AWS4-HMAC-SHA512')).toBe('AWS4-HMAC-SHA512');
  });

  it('quotes at exactly 32 characters and withholds at 33', () => {
    expect(redactAuthorizationSegment('a'.repeat(32))).toBe('a'.repeat(32));
    expect(redactAuthorizationSegment('a'.repeat(33))).toBe(
      '<withheld: 33 characters of unparsed header material>'
    );
  });

  it('withholds a segment carrying whitespace (the comma-vs-space sweep-in)', () => {
    const swept = `aws4_request SignedHeaders=host Signature=${SIGNATURE}`;
    const out = redactAuthorizationSegment(swept);
    expect(out).not.toContain(SIGNATURE);
    expect(out).toBe(`<withheld: ${swept.length} characters of unparsed header material>`);
  });

  it("withholds a segment carrying '=' even when it is short", () => {
    expect(redactAuthorizationSegment('Signature=abcd')).toBe(
      '<withheld: 14 characters of unparsed header material>'
    );
  });

  it('withholds on whitespace ALONE — short, and with no \'=\' to fall back on', () => {
    // Short and without '=', so only the whitespace half of /[\s=]/ can withhold it.
    expect(redactAuthorizationSegment('aws4_request foo')).toBe(
      '<withheld: 16 characters of unparsed header material>'
    );
  });
});

describe('boundTimestampHeader — length only, never shape (issue #555)', () => {
  it('quotes every legal timestamp spelling verbatim, spaces and all', () => {
    for (const legal of [
      '20260101T000000Z',
      'Mon, 02 Jan 2006 15:04:05 GMT',
      new Date().toString(),
      'Wednesday, December 31, 2025 00:00:00 GMT+0000 (Coordinated Universal Time)',
    ]) {
      expect(boundTimestampHeader(legal)).toBe(legal);
    }
  });

  it('withholds only a value too long to be any of them', () => {
    expect(boundTimestampHeader('a'.repeat(200))).toBe('a'.repeat(200));
    expect(boundTimestampHeader('a'.repeat(201))).toBe(
      '<withheld: 201 characters, too long to be a timestamp>'
    );
  });
});

describe('redactSignature — the offered Signature= value (issue #555)', () => {
  it('quotes a real 64-character lowercase-hex signature verbatim', () => {
    const real = 'f00dfeed'.repeat(8);
    expect(real).toHaveLength(64);
    expect(redactSignature(real)).toBe(real);
  });

  it('withholds anything past 64 characters, or not lowercase hex, or empty', () => {
    expect(redactSignature('a'.repeat(65))).toBe(
      '<withheld: 65 characters that are not a signature>'
    );
    expect(redactSignature('DEADBEEF')).toBe('<withheld: 8 characters that are not a signature>');
    expect(redactSignature('')).toBe('<withheld: 0 characters that are not a signature>');
  });

  it('withholds the sweep-in shape a trailing parameter produces', () => {
    const swept = `${SIGNATURE} x-anything=foo`;
    const out = redactSignature(swept);
    expect(out).not.toContain(SIGNATURE);
    expect(out).toBe(`<withheld: ${swept.length} characters that are not a signature>`);
  });
});

describe('verifySigV4 — no unparsed Authorization material at info (issue #555)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('withholds the terminator when a space-delimited header sweeps the signature into it', async () => {
    const infos = await infoOnReject(
      `AWS4-HMAC-SHA256 Credential=AKIALOCALEXAMPLE/20260101/us-east-1/execute-api/aws4_request ` +
        `Signature=${SIGNATURE}, SignedHeaders=host, Signature=abcd`
    );
    expect(infos).toContain('invalid credential-scope terminator');
    expect(infos).toMatch(WITHHELD);
    expect(infos).not.toContain(SIGNATURE);
    expect(infos).toContain("Expected 'aws4_request'");
  });

  it('reports the Credential segment COUNT instead of the value', async () => {
    const infos = await infoOnReject(
      `AWS4-HMAC-SHA256 Credential=AKIALOCALEXAMPLE/x Signature=${SIGNATURE}, ` +
        `SignedHeaders=host, Signature=${SIGNATURE}`
    );
    expect(infos).toContain('malformed Authorization header');
    // Keep the count in the needle: the shorter phrase is a substring of the old value-echoing
    // message.
    expect(infos).toContain('expected 5 slash-separated segments, got 2');
    expect(infos).not.toContain(SIGNATURE);
  });

  it('reports the POSITION of a parameter with no \'=\', never its content', async () => {
    const basic = 'dXNlcjpodW50ZXIy';
    const infos = await infoOnReject(
      'AWS4-HMAC-SHA256 Credential=AKIALOCALEXAMPLE/20260101/us-east-1/execute-api/aws4_request, ' +
        `SignedHeaders=host, ${basic}`
    );
    expect(infos).toContain('malformed Authorization header');
    expect(infos).toContain(`malformed parameter 3 of 3 (${basic.length} characters, no '=')`);
    expect(infos).not.toContain(basic);
  });

  it('names a stray trailing comma as an EMPTY parameter, not a missing \'=\'', async () => {
    const infos = await infoOnReject(
      'AWS4-HMAC-SHA256 Credential=AKIALOCALEXAMPLE/20260101/us-east-1/execute-api/aws4_request, ' +
        'SignedHeaders=host, Signature=abcd,'
    );
    expect(infos).toContain('malformed parameter 4 of 4 (empty, stray comma?)');
  });

  it('withholds an algorithm token too long to be a scheme name', async () => {
    const infos = await infoOnReject(
      `${SIGNATURE}xyz Credential=AKIALOCALEXAMPLE/20260101/us-east-1/execute-api/aws4_request, ` +
        'SignedHeaders=host, Signature=abcd'
    );
    expect(infos).toContain('unsupported Authorization algorithm');
    expect(infos).toMatch(WITHHELD);
    expect(infos).not.toContain(SIGNATURE);
  });

  it('withholds a credential-date segment that swallowed the signature', async () => {
    const infos = await infoOnReject(
      `AWS4-HMAC-SHA256 Credential=AKIALOCALEXAMPLE/x Signature=${SIGNATURE}/us-east-1/execute-api/aws4_request, ` +
        'SignedHeaders=host, Signature=abcd'
    );
    expect(infos).toContain('malformed credential date');
    expect(infos).toMatch(WITHHELD);
    expect(infos).not.toContain(SIGNATURE);
    expect(infos).toContain('expected YYYYMMDD');
  });

  it('withholds an over-long x-amz-date rather than flooding the log with it', async () => {
    const flood = `2026-01-01T00:00:00Z ${'x'.repeat(400)}`;
    const spy = vi.spyOn(getLogger(), 'info').mockImplementation(() => {});
    const req: SigV4VerifyRequest = {
      method: 'POST',
      rawUrl: '/',
      headers: {
        host: '127.0.0.1:65483',
        'x-amz-date': flood,
        authorization:
          'AWS4-HMAC-SHA256 Credential=AKIALOCALEXAMPLE/20260101/us-east-1/execute-api/aws4_request, ' +
          'SignedHeaders=host, Signature=abcd',
      },
      body: Buffer.alloc(0),
    };
    const result = await verifySigV4(req, loadLocal, { now: () => NOW });
    expect(result.allow).toBe(false);
    const infos = spy.mock.calls.map((c) => String(c[0])).join('\n');
    spy.mockRestore();
    expect(infos).toContain('does not match');
    expect(infos).toContain('too long to be a timestamp');
    expect(infos).not.toContain('x'.repeat(400));
  });

  it('withholds an access-key-id segment that swallowed the signature (warn level)', async () => {
    const header =
      `AWS4-HMAC-SHA256 Credential=AKIALOCAL Signature=${SIGNATURE}/20260101/us-east-1/execute-api/aws4_request, ` +
      'SignedHeaders=host, Signature=abcd';
    for (const strictByDefault of [false, true]) {
      setEmbedConfig(
        strictByDefault
          ? { sigV4StrictByDefault: true, sigV4OptFlag: '--allow-unverified-sigv4' }
          : {}
      );
      try {
        for (const opts of [{}, { strict: true }, { oacFronted: true, strict: true }]) {
          const warns = await warnOnForeignId(header, opts);
          expect(warns).toMatch(WITHHELD);
          expect(warns).not.toContain(SIGNATURE);
        }
      } finally {
        resetEmbedConfig();
      }
    }
  });

  it('withholds an offered Signature= that swallowed a trailing parameter', async () => {
    const infos = await infoOnReject(
      `AWS4-HMAC-SHA256 Credential=${LOCAL_CREDS.accessKeyId}/20260101/us-east-1/execute-api/aws4_request, ` +
        `SignedHeaders=host;x-amz-date, Signature=${SIGNATURE} X-Anything=foo`
    );
    expect(infos).toContain('Signature= mismatch');
    expect(infos).toContain('characters that are not a signature');
    expect(infos).not.toContain(SIGNATURE);
  });
});

describe('verifySigV4 — the diagnostics issue #246 added are NOT over-redacted', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('still quotes a short terminator and a short algorithm verbatim', async () => {
    const term = await infoOnReject(
      'AWS4-HMAC-SHA256 Credential=AKIALOCALEXAMPLE/20260101/us-east-1/execute-api/aws3_request, ' +
        'SignedHeaders=host, Signature=abcd'
    );
    // Keep the trailing quote and period so appended swept-in text cannot match.
    expect(term).toContain("terminator 'aws3_request'.");

    const alg = await infoOnReject(
      'AWS4-HMAC-SHA512 Credential=AKIALOCALEXAMPLE/20260101/us-east-1/execute-api/aws4_request, ' +
        'SignedHeaders=host, Signature=abcd'
    );
    expect(alg).toContain("algorithm 'AWS4-HMAC-SHA512'.");
  });

  it('still quotes an RFC 1123 x-amz-date in full (length-bounded, never shape-bounded)', async () => {
    const rfcDate = 'Mon, 02 Jan 2006 15:04:05 GMT';
    const spy = vi.spyOn(getLogger(), 'info').mockImplementation(() => {});
    const req: SigV4VerifyRequest = {
      method: 'POST',
      rawUrl: '/',
      headers: {
        host: '127.0.0.1:65483',
        'x-amz-date': rfcDate,
        authorization:
          'AWS4-HMAC-SHA256 Credential=AKIALOCALEXAMPLE/20260101/us-east-1/execute-api/aws4_request, ' +
          'SignedHeaders=host, Signature=abcd',
      },
      body: Buffer.alloc(0),
    };
    const result = await verifySigV4(req, loadLocal, { now: () => NOW });
    expect(result.allow).toBe(false);
    const infos = spy.mock.calls.map((c) => String(c[0])).join('\n');
    spy.mockRestore();
    expect(infos).toContain(`x-amz-date / date '${rfcDate}'`);
    expect(infos).not.toMatch(WITHHELD);
  });

  it('prints the OFFERED signature and withholds the RECOMPUTED one', async () => {
    const offered = '0'.repeat(64);
    const infos = await infoOnReject(
      `AWS4-HMAC-SHA256 Credential=${LOCAL_CREDS.accessKeyId}/20260101/us-east-1/execute-api/aws4_request, ` +
        `SignedHeaders=host;x-amz-date, Signature=${offered}`
    );
    expect(infos).toContain('Signature= mismatch');
    expect(infos).toContain(`got '${offered}'`);
    expect(infos).toContain('the recomputed signature is withheld');
    // The test cannot see the recomputed signature, so require the offered one to be the only
    // 64-hex run.
    const hexRuns = infos.match(/[0-9a-f]{64}/g) ?? [];
    expect(hexRuns).toEqual([offered]);
  });
});

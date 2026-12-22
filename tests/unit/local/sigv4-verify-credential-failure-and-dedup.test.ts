import { describe, it, expect, vi, afterEach } from 'vite-plus/test';
import {
  verifySigV4,
  type SigV4VerifyRequest,
  type ResolvedCredentials,
} from '../../../src/local/sigv4-verify.js';
import { describeCredentialLoadFailure } from '../../../src/local/credential-error.js';
import { createHash } from 'node:crypto';
import { getLogger } from '../../../src/utils/logger.js';
import { setEmbedConfig, resetEmbedConfig } from '../../../src/local/embed-config.js';

const NOW = new Date('2026-01-01T00:00:00Z');

function makeRequest(accessKeyId: string): SigV4VerifyRequest {
  const credential = `${accessKeyId}/20260101/ap-northeast-1/cloudfront/aws4_request`;
  return {
    method: 'POST',
    rawUrl: '/',
    headers: {
      host: '127.0.0.1:65483',
      'x-amz-date': '20260101T000000Z',
      authorization:
        `AWS4-HMAC-SHA256 Credential=${credential}, ` +
        `SignedHeaders=host;x-amz-date, Signature=abcdef0123456789`,
    },
    body: Buffer.alloc(0),
  };
}

const LOCAL_CREDS: ResolvedCredentials = {
  accessKeyId: 'AKIALOCALEXAMPLE',
  secretAccessKey: 'secret',
};
const loadLocal = async (): Promise<ResolvedCredentials> => LOCAL_CREDS;

/**
 * Error built directly: the real node provider chain swallows the process provider's error, so it
 * would carry no secret.
 */
const PASSPHRASE = 'hunter2-do-not-log';
const CHAIN_MESSAGE =
  `Command failed: /opt/bin/get-creds --vault-passphrase ${PASSPHRASE}\n` +
  `  vault: unlocked with passphrase ${PASSPHRASE}`;

const CHAIN_MESSAGE_LENGTH = 125;

class CredentialsProviderError extends Error {
  override name = 'CredentialsProviderError';
}

function namedError(name: string, message: string): Error {
  const e = new Error(message);
  Object.defineProperty(e, 'name', { value: name });
  return e;
}

const loadThrowsChainError = async (): Promise<ResolvedCredentials> => {
  throw new CredentialsProviderError(CHAIN_MESSAGE);
};

function spy(level: 'warn' | 'debug'): { calls: () => string; restore: () => void } {
  const s = vi.spyOn(getLogger(), level).mockImplementation(() => {});
  return {
    calls: () => s.mock.calls.map((c) => String(c[0])).join('\n'),
    restore: () => s.mockRestore(),
  };
}

describe('#564 — the credential chain error text never reaches a warn', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetEmbedConfig();
  });

  // Listed by hand so a branch deleted from the implementation still fails here.
  const branches: Array<{
    name: string;
    strictByDefault: boolean;
    opts: { strict?: boolean; oacFronted?: boolean };
    expectAllow: boolean;
    reached: string;
  }> = [
    {
      name: 'strict deny, cdk-local opt-IN polarity',
      strictByDefault: false,
      opts: { strict: true },
      expectAllow: false,
      reached: '--strict-sigv4 is set, so cdk-local denies unverifiable IAM requests',
    },
    {
      name: 'strict deny, host opt-OUT polarity',
      strictByDefault: true,
      opts: { strict: true },
      expectAllow: false,
      reached: 'cdk-local denies unverifiable IAM requests by default',
    },
    {
      name: 'warn-and-pass, cdk-local opt-IN polarity',
      strictByDefault: false,
      opts: {},
      expectAllow: true,
      reached: "cdk-local's default for unverifiable IAM requests",
    },
    {
      name: 'warn-and-pass, host opt-OUT polarity',
      strictByDefault: true,
      opts: {},
      expectAllow: true,
      reached: '--allow-unverified-sigv4 is set; passing through',
    },
    {
      name: 'warn-and-pass, CloudFront OAC wording',
      strictByDefault: false,
      opts: { strict: true, oacFronted: true },
      expectAllow: true,
      reached: 'Function URL is fronted by CloudFront OAC',
    },
  ];

  for (const branch of branches) {
    it(`withholds the chain message in the ${branch.name} spelling`, async () => {
      if (branch.strictByDefault) {
        setEmbedConfig({ sigV4StrictByDefault: true, sigV4OptFlag: '--allow-unverified-sigv4' });
      }
      const warn = spy('warn');
      const result = await verifySigV4(makeRequest('AKIAFOREIGN'), loadThrowsChainError, {
        ...branch.opts,
        now: () => NOW,
      });
      expect(result.allow).toBe(branch.expectAllow);
      const warns = warn.calls();

      expect(warns).toContain(branch.reached);

      expect(warns).not.toContain(PASSPHRASE);
      expect(warns).not.toContain('Command failed');
      expect(warns).not.toContain('/opt/bin/get-creds');

      // Keep the class name and '; ' before the length in the needle: a bare length also matches
      // as a substring of a larger one.
      expect(warns).toContain(
        `(CredentialsProviderError; ${CHAIN_MESSAGE_LENGTH}-character message withheld, ` +
          `logged at debug level under --verbose)`
      );
      warn.restore();
    });
  }

  it('routes the full chain message to debug, which --verbose is what enables', async () => {
    const debug = spy('debug');
    const warn = spy('warn');
    await verifySigV4(makeRequest('AKIAFOREIGN'), loadThrowsChainError, { now: () => NOW });
    expect(debug.calls()).toContain(CHAIN_MESSAGE.replace('\n', ' '));
    expect(debug.calls()).not.toContain(CHAIN_MESSAGE);
    expect(debug.calls()).toContain(PASSPHRASE);
    expect(debug.calls()).toContain('vault: unlocked with passphrase');
    expect(warn.calls()).not.toContain(PASSPHRASE);
    debug.restore();
    warn.restore();
  });

  it('measures the length it reports, and names the throwing class', () => {
    expect(describeCredentialLoadFailure(new CredentialsProviderError('abcdefghij0123456789'))).toBe(
      'CredentialsProviderError; 20-character message withheld, logged at debug level under --verbose'
    );
    expect(CHAIN_MESSAGE.length).toBe(CHAIN_MESSAGE_LENGTH);
    expect(describeCredentialLoadFailure(new CredentialsProviderError(CHAIN_MESSAGE))).toBe(
      `CredentialsProviderError; ${CHAIN_MESSAGE_LENGTH}-character message withheld, ` +
        `logged at debug level under --verbose`
    );
  });

  it('does not print at default level -- the debug route is really gated', async () => {
    const logger = getLogger();
    const before = logger.getLevel();
    logger.setLevel('info');
    const sinks = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {})
    );
    try {
      await verifySigV4(makeRequest('AKIAFOREIGN'), loadThrowsChainError, { now: () => NOW });
      const printed = sinks
        .flatMap((sp) => sp.mock.calls.map((c) => String(c[0])))
        .join('\n');
      expect(printed).toContain('could not resolve local AWS credentials');
      expect(printed).not.toContain(CHAIN_MESSAGE);
      expect(printed).not.toContain(PASSPHRASE);
    } finally {
      for (const sp of sinks) sp.mockRestore();
      logger.setLevel(before);
    }
  });

  it('clamps a name that is not a bare identifier, rather than quoting it', () => {
    const hostile = new Error('short');
    Object.defineProperty(hostile, 'name', {
      value: `Command failed: /opt/bin/get-creds --vault-passphrase ${PASSPHRASE}`,
    });
    const out = describeCredentialLoadFailure(hostile);
    expect(out).not.toContain(PASSPHRASE);
    expect(out).toBe('unknown; 5-character message withheld, logged at debug level under --verbose');

    expect(describeCredentialLoadFailure(namedError('A'.repeat(64), 'x'))).toContain(
      `${'A'.repeat(64)}; 1-character`
    );
    expect(describeCredentialLoadFailure(namedError('A'.repeat(65), 'x'))).toContain(
      'unknown; 1-character'
    );
    expect(describeCredentialLoadFailure(namedError('CredentialsProviderError', 'x'))).toContain(
      'CredentialsProviderError; 1-character'
    );
  });

  it('survives a throw that cannot be stringified, instead of turning it into a 500', async () => {
    const warn = spy('warn');
    const result = await verifySigV4(
      makeRequest('AKIAFOREIGN'),
      async () => {
        throw Object.create(null);
      },
      { now: () => NOW }
    );
    expect(result.allow).toBe(true);
    expect(result.principalId).toBe('unverified-no-creds');
    expect(warn.calls()).toContain('(unknown; 23-character message withheld,');
    warn.restore();
  });

  it("reports 'unknown' for a non-Error throw rather than guessing a class", () => {
    expect(describeCredentialLoadFailure('plain string throw')).toBe(
      'unknown; 18-character message withheld, logged at debug level under --verbose'
    );
    expect('plain string throw'.length).toBe(18);
  });

  it('withholds a non-Error throw at warn too', async () => {
    const warn = spy('warn');
    await verifySigV4(
      makeRequest('AKIAFOREIGN'),
      async () => {
        throw `boom ${PASSPHRASE}`;
      },
      { now: () => NOW }
    );
    const warns = warn.calls();
    expect(warns).not.toContain(PASSPHRASE);
    expect(warns).toContain('(unknown; 23-character message withheld,');
    warn.restore();
  });
});

describe('#561 — the foreign-access-key-id warn-dedup set is bounded', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetEmbedConfig();
  });

  /** Must match FOREIGN_ID_DEDUP_MAX in the implementation. */
  const CAP = 256;

  async function warnFor(
    id: string,
    warned: Set<string>,
    opts: { strict?: boolean } = {}
  ): Promise<string> {
    const warn = spy('warn');
    await verifySigV4(makeRequest(id), loadLocal, {
      warnedForeignIds: warned,
      now: () => NOW,
      ...opts,
    });
    const out = warn.calls();
    warn.restore();
    return out;
  }

  for (const [label, opts] of [
    ['warn-and-pass site', {}],
    ['strict deny site', { strict: true }],
  ] as Array<[string, { strict?: boolean }]>) {
    it(`caps the set at ${CAP} entries from the ${label}, without going quiet`, async () => {
      const warned = new Set<string>();
      const total = CAP + 44;
      let warnCount = 0;
      for (let i = 0; i < total; i++) {
        if ((await warnFor(`AKIAFOREIGN${i}`, warned, opts)) !== '') warnCount++;
      }
      expect(warned.size).toBe(CAP);
      // Size alone also passes a stop-warning-when-full policy, so require every distinct id to
      // warn.
      expect(warnCount).toBe(total);
    });
  }

  it('still deduplicates a repeated id, and still ignores its case', async () => {
    const warned = new Set<string>();
    expect(await warnFor('AKIAFOREIGN', warned)).toContain('AKIAFOREIGN');
    expect(await warnFor('AKIAFOREIGN', warned)).toBe('');
    expect(await warnFor('akiaforeign', warned)).toBe('');
    expect(warned.size).toBe(1);
  });

  it('stores a fixed-size digest, never the caller-supplied id', async () => {
    const warned = new Set<string>();
    const huge = 'A'.repeat(4000);
    await warnFor(huge, warned);
    await warnFor('AKIAFOREIGN', warned);
    expect(warned.size).toBe(2);
    for (const entry of warned) {
      expect(entry).toMatch(/^[0-9a-f]{64}$/);
    }
    // Needle is lowercase because the id is lowercased before hashing; an uppercase one would be
    // vacuous.
    expect([...warned].join('')).not.toContain('aaaaaaaa');
    expect(warned.has(createHash('sha256').update('akiaforeign').digest('hex'))).toBe(true);
  });

  it('evicts oldest-first, so eviction repeats a warning and never suppresses one', async () => {
    const warned = new Set<string>();
    await warnFor('AKIAFIRST', warned);
    const firstDigest = [...warned][0];

    for (let i = 0; i < CAP; i++) {
      await warnFor(`AKIAFILLER${i}`, warned);
    }
    expect(warned.has(firstDigest as string)).toBe(false);

    expect(await warnFor('AKIAFIRST', warned)).toContain('AKIAFIRST');

    expect(await warnFor('AKIANEVERSEEN', warned)).toContain('AKIANEVERSEEN');
    expect(warned.size).toBe(CAP);
  });

  it('brings an over-cap set handed in from outside back under the cap', async () => {
    const warned = new Set<string>(Array.from({ length: CAP + 10 }, (_, i) => `preexisting-${i}`));
    await warnFor('AKIAFOREIGN', warned);
    expect(warned.size).toBe(CAP);
  });
});

describe('#570 — the two changes the lift made to THIS site', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetEmbedConfig();
  });

  it('names a clamped err.code in the withheld line when the throw carries one', async () => {
    const dns = Object.assign(
      new CredentialsProviderError('getaddrinfo ENOTFOUND sts.us-east-1.amazonaws.com'),
      { code: 'ENOTFOUND' }
    );
    const warn = spy('warn');
    await verifySigV4(makeRequest('AKIAFOREIGN'), async () => {
      throw dns;
    }, { now: () => NOW });
    expect(warn.calls()).toContain(
      'CredentialsProviderError ENOTFOUND; 49-character message withheld, ' +
        'logged at debug level under --verbose'
    );
    warn.restore();
  });

  it('flattens the debug line, because that stream is the studio ring too', async () => {
    const debug = spy('debug');
    await verifySigV4(makeRequest('AKIAFOREIGN'), loadThrowsChainError, { now: () => NOW });
    const lines = debug.calls().split('\n');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(PASSPHRASE);
    expect(lines[0]).toContain('vault: unlocked with passphrase');
    debug.restore();
  });
});

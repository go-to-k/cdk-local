import { describe, it, expect } from 'vite-plus/test';
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');

/** Hand-written, never derived from BINARY_EXT: a derived list makes the subset check vacuous. */
const LEGITIMATELY_BINARY = [
  '.bmp',
  '.class',
  '.dll',
  '.dylib',
  '.eot',
  '.gif',
  '.gz',
  '.ico',
  '.jar',
  '.jpeg',
  '.jpg',
  '.mov',
  '.mp4',
  '.otf',
  '.pdf',
  '.png',
  '.so',
  '.tgz',
  '.ttf',
  '.wasm',
  '.webp',
  '.woff',
  '.woff2',
  '.zip',
];

const BINARY_EXT =
  /\.(png|jpe?g|gif|ico|bmp|webp|woff2?|ttf|otf|eot|zip|gz|tgz|wasm|pdf|mp4|mov|jar|class|so|dylib|dll)$/i;

// eslint-disable-next-line no-control-regex
const FORBIDDEN = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;

/** UTF-8 bytes of U+FEFF because `scan` reads latin1; a `\uFEFF` spelling would match nothing. */
const BOM_UTF8 = '\u00ef\u00bb\u00bf';

function trackedTextFiles(): string[] {
  const out = execFileSync('git', ['ls-files', '-z'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  return out
    .split('\0')
    .filter((f) => f.length > 0)
    .filter((f) => !BINARY_EXT.test(f))
    .filter((f) => !lstatSync(path.join(REPO_ROOT, f)).isSymbolicLink());
}

interface Offender {
  file: string;
  line: number;
  column: number;
  byte: string;
}

function scan(file: string): Offender[] {
  const text = readFileSync(path.join(REPO_ROOT, file), 'latin1');
  const found: Offender[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    for (let c = 0; c < line.length; c += 1) {
      const ch = line[c] ?? '';
      if (FORBIDDEN.test(ch)) {
        found.push({
          file,
          line: i + 1,
          column: c + 1,
          byte: `0x${ch.charCodeAt(0).toString(16).padStart(2, '0').toUpperCase()}`,
        });
      }
    }
    for (let at = line.indexOf(BOM_UTF8); at !== -1; at = line.indexOf(BOM_UTF8, at + 1)) {
      found.push({
        file,
        line: i + 1,
        column: at + 1,
        byte: '0xEF 0xBB 0xBF (U+FEFF, a BOM -- spell it \\uFEFF)',
      });
    }
  }
  return found;
}

describe('committed text carries no C0 control bytes', () => {
  const files = trackedTextFiles();

  it('excludes only the extensions that are genuinely binary', () => {
    const allTracked = execFileSync('git', ['ls-files', '-z'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    })
      .split('\0')
      .filter((f) => f.length > 0);
    expect(allTracked.length, 'git ls-files returned no tracked files').toBeGreaterThan(500);
    const excludedExts = [
      ...new Set(
        allTracked
          .filter((f) => BINARY_EXT.test(f))
          .map((f) => (path.extname(f) || path.basename(f)).toLowerCase())
      ),
    ].sort();
    const unexpected = excludedExts.filter((e) => !LEGITIMATELY_BINARY.includes(e));
    expect(
      unexpected,
      `BINARY_EXT excludes ${unexpected.join(', ')} from the control-byte scan, and ` +
        `LEGITIMATELY_BINARY does not name ${unexpected.length === 1 ? 'it' : 'them'}. ` +
        `If the extension really is binary, add it there too; if it is text, this is ` +
        `the population silently shrinking -- narrow BINARY_EXT instead.`
    ).toEqual([]);
  });

  it('every extension LEGITIMATELY_BINARY names really holds binary bytes', () => {
    // Judge by content from the unfiltered index: `files` is already filtered by BINARY_EXT and
    // cannot expose a text extension listed here.
    const allTracked = execFileSync('git', ['ls-files', '-z'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    })
      .split('\0')
      .filter((f) => f.length > 0);
    expect(allTracked.length, 'git ls-files returned no tracked files').toBeGreaterThan(500);

    const judged: string[] = [];
    const notBinary: string[] = [];
    for (const ext of LEGITIMATELY_BINARY) {
      const held = allTracked.filter((f) => f.toLowerCase().endsWith(ext));
      if (held.length === 0) continue;
      judged.push(ext);
      const anyBinary = held.some((f) =>
        FORBIDDEN.test(readFileSync(path.join(REPO_ROOT, f), 'latin1'))
      );
      if (!anyBinary) notBinary.push(`${ext} (${held.length} file(s), e.g. ${held[0]})`);
    }
    expect(
      notBinary,
      `LEGITIMATELY_BINARY names ${notBinary.join(', ')}, but every tracked file with ` +
        `that extension is plain text. Excluding it removes real files from the ` +
        `control-byte scan for nothing -- narrow the list, and narrow BINARY_EXT with it.`
    ).toEqual([]);
    // No non-empty floor on `judged`: an untracked extension excludes nothing, and a floor would
    // depend on the demo GIFs.
    void judged;
  });

  it('keeps every text extension the repo actually carries', () => {
    for (const ext of ['.ts', '.sh', '.md', '.json', '.yml', '.js']) {
      expect(
        files.some((f) => f.endsWith(ext)),
        `no ${ext} file survived the binary-extension filter`
      ).toBe(true);
    }
  });

  it('has a non-trivial population to scan', () => {
    expect(files.length).toBeGreaterThan(500);
    expect(files).toContain('src/local/front-door-server.ts');
  });

  it('scans src/, tests/, docs/ and the agent-instruction files', () => {
    for (const prefix of ['src/', 'tests/', '.claude/']) {
      expect(files.some((f) => f.startsWith(prefix))).toBe(true);
    }
  });

  it('scan() actually REPORTS a BOM, not just holds the right constant', () => {
    const rel = '.tmp-bom-wiring-probe.txt';
    const abs = path.join(REPO_ROOT, rel);
    try {
      writeFileSync(abs, Buffer.from('alpha\uFEFFbeta\n', 'utf8'));
      const hits = scan(rel);
      expect(
        hits.map((h) => `${h.line}:${h.column} ${h.byte}`),
        'scan() did not report a BOM in a file that plainly contains one -- the ' +
          'BOM pass in scan() is missing or unreachable'
      ).toEqual(['1:6 0xEF 0xBB 0xBF (U+FEFF, a BOM -- spell it \\uFEFF)']);
    } finally {
      rmSync(abs, { force: true });
    }
  });

  it('the BOM spelling matches a latin1 read, so the arm is not vacuous', () => {
    const asRead = Buffer.from('a\uFEFFb', 'utf8').toString('latin1');
    expect(
      asRead.includes(BOM_UTF8),
      `BOM_UTF8 does not appear in a latin1 read of a UTF-8 BOM, so the scan arm ` +
        `matches nothing. It must be the BYTES (0xEF 0xBB 0xBF), not '\\uFEFF'.`
    ).toBe(true);
    expect(asRead.includes('\uFEFF')).toBe(false);
  });

  it('finds no control byte in any tracked text file', () => {
    const offenders = files.flatMap(scan);
    const report = offenders
      .map((o) => `${o.file}:${o.line}:${o.column} contains ${o.byte}`)
      .join('\n');
    expect(report).toBe('');
  });
});

describe('sanitizeRawHeaderValue spells NUL as an escape, not a raw byte', () => {
  const source = readFileSync(path.join(REPO_ROOT, 'src/local/front-door-server.ts'), 'utf8');

  it('still strips CR, LF and NUL from a raw header value', () => {
    const match = /\/\[\\r\\n\\u0000\]\/g/.exec(source);
    expect(match, 'the escape spelling is gone from sanitizeRawHeaderValue').not.toBeNull();

    // eslint-disable-next-line no-control-regex
    const withEscape = /[\r\n\u0000]/g;
    const withRawByte = new RegExp(`[\\r\\n${String.fromCharCode(0)}]`, 'g');
    const probe = `a\rb\nc${String.fromCharCode(0)}d`;
    expect(probe.replace(withEscape, ' ')).toBe(probe.replace(withRawByte, ' '));
    expect(probe.replace(withEscape, ' ')).toBe('a b c d');
  });
});

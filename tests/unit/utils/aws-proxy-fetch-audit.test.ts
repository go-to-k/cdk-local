import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vite-plus/test';
import {
  blankLiterals,
  collectTsFiles,
  hasOptOutMarker,
} from '../../helpers/client-construction-scan.js';

/**
 * `// proxy-audit: ignore: <reason>` comment directly above it. Same marker
 * as the client audit: a site is either proxy-aware or it says in one line
 * why it must not be.
 */

const here = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = join(here, '..', '..', '..');
const SCAN_ROOTS = [join(repoRoot, 'src')];

const BARE_FETCH_CALL = /(?<![.\w$])fetch\s*\(/g;
const GLOBAL_THIS_FETCH = /globalThis\s*\.\s*fetch\b/g;
const TYPEOF_BEFORE = /\btypeof\s+$/;

function findOffenders(filePath: string): { line: number; text: string }[] {
  const raw = readFileSync(filePath, 'utf-8');
  const code = blankLiterals(raw);
  const lines = raw.split('\n');
  const lineOf = (index: number): number => raw.slice(0, index).split('\n').length;
  const offenders: { line: number; text: string }[] = [];
  const seen = new Set<number>();
  for (const pattern of [BARE_FETCH_CALL, GLOBAL_THIS_FETCH]) {
    pattern.lastIndex = 0;
    for (const m of code.matchAll(pattern)) {
      const index = m.index!;
      if (TYPEOF_BEFORE.test(code.slice(Math.max(0, index - 16), index))) continue;
      const lineNo = lineOf(index);
      if (seen.has(lineNo)) continue;
      if (hasOptOutMarker(lines, lineNo, 'proxy-audit: ignore')) continue;
      seen.add(lineNo);
      offenders.push({ line: lineNo, text: (lines[lineNo - 1] ?? '').trim() });
    }
  }
  return offenders.sort((a, b) => a.line - b.line);
}

describe('global-fetch proxy audit (issue #647)', () => {
  it('every global-fetch use under src/** is proxy-aware or reasoned away', () => {
    const allOffenders: { file: string; line: number; text: string }[] = [];
    for (const root of SCAN_ROOTS) {
      for (const file of collectTsFiles(root)) {
        for (const off of findOffenders(file)) {
          allOffenders.push({ file: file.slice(repoRoot.length + 1), ...off });
        }
      }
    }
    if (allOffenders.length > 0) {
      const msg = allOffenders.map((o) => `  ${o.file}:${o.line}  ${o.text}`).join('\n');
      throw new Error(
        `Found ${allOffenders.length} use(s) of the global fetch that do not thread the proxy environment:\n${msg}\n\n` +
          'Fix: call `proxyAwareFetch(url)` from `src/utils/aws-proxy.ts` instead — it IS ' +
          '`globalThis.fetch` when no proxy variable is set, and routes through the same ' +
          '`NO_PROXY`-aware agent the AWS SDK clients use when one is. If the target is a ' +
          'loopback container / serve, or the emulated data path rather than cdk-local\'s own ' +
          'egress, add a single-line `// proxy-audit: ignore: <reason>` directly above it.'
      );
    }
  });

  it('flags the pre-fix spellings and passes the repaired ones (self-check)', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'proxy-fetch-audit-'));
    try {
      const bare = join(dir, 'bare.ts');
      writeFileSync(bare, `const response = await fetch(presignedUrl);\n`);
      expect(findOffenders(bare)).toHaveLength(1);

      const viaGlobalThis = join(dir, 'global-this.ts');
      writeFileSync(
        viaGlobalThis,
        `const fetchImpl = opts.fetchImpl ?? (async (url) => globalThis.fetch(url));\n`
      );
      expect(findOffenders(viaGlobalThis)).toHaveLength(1);

      const reference = join(dir, 'reference.ts');
      writeFileSync(reference, `const impl = deps.fetch ?? globalThis.fetch;\n`);
      expect(findOffenders(reference)).toHaveLength(1);

      const repaired = join(dir, 'repaired.ts');
      writeFileSync(
        repaired,
        `import { proxyAwareFetch } from '../utils/aws-proxy.js';\n` +
          `const response = await proxyAwareFetch(presignedUrl);\n`
      );
      expect(findOffenders(repaired)).toHaveLength(0);

      const optedOut = join(dir, 'opted-out.ts');
      writeFileSync(
        optedOut,
        `// proxy-audit: ignore: loopback container, must never be proxied\n` +
          `const response = await fetch(containerUrl);\n`
      );
      expect(findOffenders(optedOut)).toHaveLength(0);

      const notSites = join(dir, 'not-sites.ts');
      writeFileSync(
        notSites,
        `const result = await source.fetch(key);\n` +
          `type Impl = typeof globalThis.fetch;\n` +
          `type Impl2 = typeof fetch;\n` +
          `// a comment mentioning fetch(url) is prose, not a call\n` +
          `const fetch: S3ObjectFetcher = async (key) => undefined;\n`
      );
      expect(findOffenders(notSites)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vite-plus/test';
import {
  argumentText,
  blankLiterals,
  collectTsFiles,
  constructionAt,
  hasOptOutMarker,
} from '../../helpers/client-construction-scan.js';

/**
 *   - is explicitly opt-out (an `// sts-audit: ignore` line directly
 *     above the construction names the reason — e.g. host-side
 *     resolvers that don't accept a profile yet).
 */

const here = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = join(here, '..', '..', '..');

// Scan all of `src*`: a hand-kept directory list misses STS call sites.
const SCAN_ROOTS = [join(repoRoot, 'src')];


function stsBindings(source: string): string[] {
  const names = new Set<string>();
  const isStsModule = (spec: string) => spec.includes('@aws-sdk/client-sts');
  for (const m of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g)) {
    if (!isStsModule(m[2]!)) continue;
    for (const clause of m[1]!.split(',')) {
      const [imported, local] = clause.split(/\s+as\s+/).map((x) => x.trim());
      if (imported === 'STSClient') names.add(local || imported);
    }
  }
  for (const m of source.matchAll(
    /\{([^}]*)\}\s*=\s*(?:await\s+import|require)\(\s*['"]([^'"]+)['"]/g
  )) {
    if (!isStsModule(m[2]!)) continue;
    for (const clause of m[1]!.split(',')) {
      const [imported, local] = clause.split(':').map((x) => x.trim());
      if (imported === 'STSClient') names.add(local || imported);
    }
  }
  for (const m of source.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*[\w$.]*\.STSClient\b/g)) {
    names.add(m[1]!);
  }
  // Always included: a file may construct the client without any import visible here.
  names.add('STSClient');
  return [...names];
}




/**     `sts-audit: ignore` — explicit, reasoned opt-out. */
function findOffenders(filePath: string): { line: number; text: string }[] {
  const raw = readFileSync(filePath, 'utf-8');
  const code = blankLiterals(raw);
  const lines = raw.split('\n');
  const lineOf = (index: number) => raw.slice(0, index).split('\n').length;
  const offenders: { line: number; text: string }[] = [];
  const bindings = new Set(stsBindings(raw));
  for (const m of code.matchAll(/\bnew\b/g)) {
    const construction = constructionAt(code, m.index!);
    if (!construction || !bindings.has(construction.name)) continue;
    const lineNo = lineOf(m.index!);
    const trimmed = (lines[lineNo - 1] ?? '').trim();
    const args = argumentText(code, construction.argOpen);
    if (args === null) {
      offenders.push({ line: lineNo, text: trimmed });
      continue;
    }
    // The workload and deploy-account helpers also forward `profile` (the latter drops it only in
    // caller mode).
    if (
      args.includes('buildStsClientConfig(') ||
      args.includes('workloadStsClientConfig(') ||
      args.includes('deployAccountStsClientConfig(') ||
      args.includes('accountLookupStsClientConfig(')
    ) {
      continue;
    }
    if (/^\s*\{\s*profile\s*,?\s*\}\s*$/s.test(args)) continue;
    if (hasOptOutMarker(lines, lineNo, 'sts-audit: ignore')) continue;
    offenders.push({ line: lineNo, text: trimmed });
  }
  return offenders;
}

describe('STSClient `--profile` audit (issue #245)', () => {
  it('every STS client construction under src/** routes through the shared profile helper', () => {
    const allOffenders: { file: string; line: number; text: string }[] = [];
    for (const root of SCAN_ROOTS) {
      for (const file of collectTsFiles(root)) {
        for (const off of findOffenders(file)) {
          allOffenders.push({ file: file.slice(repoRoot.length + 1), ...off });
        }
      }
    }
    if (allOffenders.length > 0) {
      const msg = allOffenders
        .map((o) => `  ${o.file}:${o.line}  ${o.text}`)
        .join('\n');
      throw new Error(
        `Found ${allOffenders.length} STSClient construction(s) that do not thread --profile via buildStsClientConfig:\n${msg}\n\n` +
          'Fix: replace `new STSClient({ ...(region && { region }) })` with ' +
          '`new STSClient(buildStsClientConfig({ region, profile }))` (import from `src/utils/profile-resolver.ts`). ' +
          'If the call site genuinely has no profile to plumb, add a single-line `// sts-audit: ignore: <reason>` directly above the construction.'
      );
    }
  });
});

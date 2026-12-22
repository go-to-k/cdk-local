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
 *    `// proxy-audit: ignore: <reason>` comment directly above.
 * A `// proxy-audit: ignore: <reason>` marker exempts a construction from
 * ALL THREE policies, not only from policy 1. The marker's meaning is "this
 * is not an AWS SDK client construction that reaches the network", and a
 * thing outside the population has no profile to thread and no order to
 * keep. No client construction is exempted by one today — the markers that
 * DO exist in `src/**` belong to the sibling `aws-proxy-fetch-audit.test.ts`,
 * which deliberately shares the string through `hasOptOutMarker`. They are
 * inert here only because none of their files references `@aws-sdk/client-`;
 * a marker written for the fetch audit in a file that also constructs an SDK
 * client would silently exempt that construction from all three policies.
 */

const here = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = join(here, '..', '..', '..');
const SCAN_ROOTS = [join(repoRoot, 'src')];

const CLIENT_NAME = /^[A-Z][A-Za-z0-9_$]*Client$/;

// Every builder counted as a seam must spread the proxy fragment internally.
const PROXY_SEAMS = [
  'buildProxyClientConfig(',
  'workloadClientConfig(',
  'deployArtifactClientConfig(',
] as const;
const STS_SEAMS = [
  'buildStsClientConfig(',
  'workloadStsClientConfig(',
  'deployAccountStsClientConfig(',
  'accountLookupStsClientConfig(',
] as const;
const ALL_SEAMS = [...PROXY_SEAMS, ...STS_SEAMS];
const hasSeam = (text: string): boolean => ALL_SEAMS.some((seam) => text.includes(seam));

const PROFILE_TOKEN = /\bprofile\b/;

interface Construction {
  readonly line: number;
  readonly text: string;
  readonly args: string | null;
  readonly optedOut: boolean;
}

/**
 * Membership reads raw source (imports are string literals); constructions are matched on the
 * literal-blanked copy.
 */
function constructions(filePath: string): Construction[] {
  const raw = readFileSync(filePath, 'utf-8');
  if (!raw.includes('@aws-sdk/client-')) return [];
  const code = blankLiterals(raw);
  const lines = raw.split('\n');
  const lineOf = (index: number) => raw.slice(0, index).split('\n').length;
  const found: Construction[] = [];
  for (const m of code.matchAll(/\bnew\b/g)) {
    const construction = constructionAt(code, m.index!);
    if (!construction || !CLIENT_NAME.test(construction.name)) continue;
    const line = lineOf(m.index!);
    found.push({
      line,
      text: (lines[line - 1] ?? '').trim(),
      args: argumentText(code, construction.argOpen),
      optedOut: hasOptOutMarker(lines, line, 'proxy-audit: ignore'),
    });
  }
  return found;
}

function findOffenders(filePath: string): { line: number; text: string }[] {
  const offenders: { line: number; text: string }[] = [];
  for (const c of constructions(filePath)) {
    if (c.args === null) {
      offenders.push({ line: c.line, text: c.text });
      continue;
    }
    if (hasSeam(c.args)) continue;
    if (c.optedOut) continue;
    offenders.push({ line: c.line, text: c.text });
  }
  return offenders;
}

function splitAtSeam(args: string): { fragment: string; rest: string } | null {
  let best: { at: number; seam: string } | undefined;
  for (const seam of ALL_SEAMS) {
    const at = args.indexOf(seam);
    if (at >= 0 && (best === undefined || at < best.at)) best = { at, seam };
  }
  if (best === undefined) return null;
  const open = best.at + best.seam.length - 1;
  const fragment = argumentText(args, open);
  if (fragment === null) return null;
  return {
    fragment,
    rest: args.slice(0, open) + args.slice(open + fragment.length + 2),
  };
}

function findProfileOffenders(filePath: string): { line: number; text: string }[] {
  const offenders: { line: number; text: string }[] = [];
  for (const c of constructions(filePath)) {
    if (c.args === null || c.optedOut) continue;
    const split = splitAtSeam(c.args);
    if (split === null) continue;
    if (!PROFILE_TOKEN.test(split.rest)) continue;
    if (PROFILE_TOKEN.test(split.fragment)) continue;
    offenders.push({ line: c.line, text: c.text });
  }
  return offenders;
}

function findOrderOffenders(filePath: string): { line: number; text: string }[] {
  const offenders: { line: number; text: string }[] = [];
  for (const c of constructions(filePath)) {
    if (c.args === null || c.optedOut) continue;
    const seamIndexes = ALL_SEAMS.map((seam) => c.args!.indexOf(seam)).filter(
      (i) => i >= 0
    );
    if (seamIndexes.length === 0) continue;
    const credentialsAt = c.args.indexOf('credentials');
    if (credentialsAt === -1) continue;
    if (Math.min(...seamIndexes) < credentialsAt) continue;
    offenders.push({ line: c.line, text: c.text });
  }
  return offenders;
}

function scanAll(
  find: (filePath: string) => { line: number; text: string }[]
): { file: string; line: number; text: string }[] {
  const all: { file: string; line: number; text: string }[] = [];
  for (const root of SCAN_ROOTS) {
    for (const file of collectTsFiles(root)) {
      for (const off of find(file)) {
        all.push({ file: file.slice(repoRoot.length + 1), ...off });
      }
    }
  }
  return all;
}

const render = (offenders: { file: string; line: number; text: string }[]) =>
  offenders.map((o) => `${o.file}:${o.line}  ${o.text}`);

describe('AWS SDK client proxy-config audit (issue #634)', () => {
  it('every AWS SDK client construction under src/** spreads the proxy-aware config', () => {
    expect(
      render(scanAll(findOffenders)),
      'Fix: spread `...buildProxyClientConfig({ profile? })` FIRST in the constructor config ' +
        '(import from `src/utils/aws-proxy.ts`), or route an STS site through ' +
        '`buildStsClientConfig(...)`. If the construction genuinely never reaches the network ' +
        '(or is not an AWS SDK client), add a single-line `// proxy-audit: ignore: <reason>` ' +
        'directly above it.'
    ).toEqual([]);
  });

  it('every construction that knows a profile threads it INTO the proxy seam (issue #648)', () => {
    expect(
      render(scanAll(findProfileOffenders)),
      'A construction passes a `profile` alongside the proxy seam but not INTO it. Under a ' +
        'proxy the fragment supplies a `credentials` provider, and explicit credentials beat a ' +
        '`profile` key in the AWS SDK — so this site resolves the DEFAULT account under ' +
        '`HTTPS_PROXY` while looking correct without one. Fix: ' +
        '`...buildProxyClientConfig({ profile: <the same profile> })`, or for an STS site ' +
        '`buildStsClientConfig({ region, profile })`. If the construction is not an AWS SDK ' +
        'client that reaches the network, a `// proxy-audit: ignore: <reason>` comment above it ' +
        'exempts it from all three policies.'
    ).toEqual([]);
  });

  it('spreads the proxy fragment BEFORE any credentials the site resolves itself (issue #648)', () => {
    expect(
      render(scanAll(findOrderOffenders)),
      'A construction spreads the proxy fragment AFTER its own `credentials`, so the fragment’s ' +
        'default-chain provider silently replaces them whenever a proxy variable is set (and only ' +
        'then, which is why no site test sees it). Fix: move `...buildProxyClientConfig(...)` — ' +
        'or `...buildStsClientConfig(...)` — to the FIRST position in the config object. If the ' +
        'construction is not an AWS SDK client that reaches the network, a ' +
        '`// proxy-audit: ignore: <reason>` comment above it exempts it from all three policies.'
    ).toEqual([]);
  });

  it('flags the pre-fix spelling and passes the repaired one (self-check)', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'proxy-audit-'));
    try {
      const broken = join(dir, 'broken.ts');
      writeFileSync(
        broken,
        `import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';\n` +
          `export const c = new SecretsManagerClient({\n` +
          `  ...(region && { region }),\n` +
          `});\n`
      );
      expect(findOffenders(broken)).toHaveLength(1);

      const memberForm = join(dir, 'member.ts');
      writeFileSync(
        memberForm,
        `const mod = await import('@aws-sdk/client-sqs');\n` +
          `export const c = new mod.SQSClient({ region: 'us-east-1' });\n`
      );
      expect(findOffenders(memberForm)).toHaveLength(1);

      const fixed = join(dir, 'fixed.ts');
      writeFileSync(
        fixed,
        `import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';\n` +
          `import { buildProxyClientConfig } from '../utils/aws-proxy.js';\n` +
          `export const c = new SecretsManagerClient({\n` +
          `  ...buildProxyClientConfig(),\n` +
          `});\n`
      );
      expect(findOffenders(fixed)).toHaveLength(0);

      const optedOut = join(dir, 'opted-out.ts');
      writeFileSync(
        optedOut,
        `import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';\n` +
          `// proxy-audit: ignore: constructed only to read config defaults, never sends\n` +
          `export const c = new SecretsManagerClient({});\n`
      );
      expect(findOffenders(optedOut)).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('flags a profile passed alongside the fragment rather than into it (self-check)', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'proxy-audit-profile-'));
    try {
      const header =
        `import { S3Client } from '@aws-sdk/client-s3';\n` +
        `import { buildProxyClientConfig } from '../utils/aws-proxy.js';\n`;

      const halfWired = join(dir, 'half-wired.ts');
      writeFileSync(
        halfWired,
        `${header}export const c = new S3Client({\n` +
          `  ...buildProxyClientConfig(),\n` +
          `  ...(options.profile && { profile: options.profile }),\n` +
          `});\n`
      );
      expect(findProfileOffenders(halfWired)).toEqual([
        { line: 3, text: 'export const c = new S3Client({' },
      ]);

      const threaded = join(dir, 'threaded.ts');
      writeFileSync(
        threaded,
        `${header}export const c = new S3Client({\n` +
          `  ...buildProxyClientConfig({ profile: options.profile }),\n` +
          `  ...(options.profile && { profile: options.profile }),\n` +
          `});\n`
      );
      expect(findProfileOffenders(threaded)).toHaveLength(0);

      const noProfile = join(dir, 'no-profile.ts');
      writeFileSync(
        noProfile,
        `${header}export const c = new S3Client({ ...buildProxyClientConfig(), region });\n`
      );
      expect(findProfileOffenders(noProfile)).toHaveLength(0);

      const stsHeader =
        `import { STSClient } from '@aws-sdk/client-sts';\n` +
        `import { buildStsClientConfig } from '../utils/profile-resolver.js';\n`;
      const viaSts = join(dir, 'via-sts.ts');
      writeFileSync(
        viaSts,
        `${stsHeader}export const c = new STSClient(buildStsClientConfig({ region, profile }));\n`
      );
      expect(findProfileOffenders(viaSts)).toHaveLength(0);

      const stsHalfWired = join(dir, 'sts-half-wired.ts');
      writeFileSync(
        stsHalfWired,
        `${stsHeader}export const c = new STSClient({\n` +
          `  ...buildStsClientConfig({ region }),\n` +
          `  profile: options.profile,\n` +
          `});\n`
      );
      expect(findProfileOffenders(stsHalfWired)).toEqual([
        { line: 3, text: 'export const c = new STSClient({' },
      ]);

      const bothSeams = join(dir, 'both-seams.ts');
      writeFileSync(
        bothSeams,
        `import { STSClient } from '@aws-sdk/client-sts';\n` +
          `import { buildProxyClientConfig } from '../utils/aws-proxy.js';\n` +
          `import { buildStsClientConfig } from '../utils/profile-resolver.js';\n` +
          `export const c = new STSClient({\n` +
          `  ...buildProxyClientConfig({ profile: options.profile }),\n` +
          `  ...buildStsClientConfig({ region }),\n` +
          `  profile: options.profile,\n` +
          `});\n`
      );
      expect(findProfileOffenders(bothSeams)).toHaveLength(0);

      const optedOut = join(dir, 'opted-out.ts');
      writeFileSync(
        optedOut,
        `${header}// proxy-audit: ignore: a stub, never reaches the network\n` +
          `export const c = new S3Client({\n` +
          `  ...buildProxyClientConfig(),\n` +
          `  ...(options.profile && { profile: options.profile }),\n` +
          `});\n`
      );
      expect(findProfileOffenders(optedOut)).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('flags a proxy fragment spread AFTER the site’s own credentials (self-check)', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'proxy-audit-order-'));
    try {
      const header =
        `import { ECRClient } from '@aws-sdk/client-ecr';\n` +
        `import { buildProxyClientConfig } from '../utils/aws-proxy.js';\n`;

      const spreadLast = join(dir, 'spread-last.ts');
      writeFileSync(
        spreadLast,
        `${header}export const c = new ECRClient({\n` +
          `  region: parsed.region,\n` +
          `  ...(assumed ? { credentials: assumed } : {}),\n` +
          `  ...buildProxyClientConfig({ profile: options.profile }),\n` +
          `});\n`
      );
      expect(findOrderOffenders(spreadLast)).toEqual([
        { line: 3, text: 'export const c = new ECRClient({' },
      ]);

      const spreadFirst = join(dir, 'spread-first.ts');
      writeFileSync(
        spreadFirst,
        `${header}export const c = new ECRClient({\n` +
          `  ...buildProxyClientConfig({ profile: options.profile }),\n` +
          `  region: parsed.region,\n` +
          `  ...(assumed ? { credentials: assumed } : {}),\n` +
          `});\n`
      );
      expect(findOrderOffenders(spreadFirst)).toHaveLength(0);

      const noCredentials = join(dir, 'no-credentials.ts');
      writeFileSync(
        noCredentials,
        `${header}export const c = new ECRClient({ region, ...buildProxyClientConfig() });\n`
      );
      expect(findOrderOffenders(noCredentials)).toHaveLength(0);

      const stsHeader =
        `import { STSClient } from '@aws-sdk/client-sts';\n` +
        `import { buildStsClientConfig } from '../utils/profile-resolver.js';\n`;
      const stsSpreadLast = join(dir, 'sts-spread-last.ts');
      writeFileSync(
        stsSpreadLast,
        `${stsHeader}export const c = new STSClient({\n` +
          `  ...(assumed && { credentials: assumed }),\n` +
          `  ...buildStsClientConfig({ region, profile }),\n` +
          `});\n`
      );
      expect(findOrderOffenders(stsSpreadLast)).toEqual([
        { line: 3, text: 'export const c = new STSClient({' },
      ]);

      const stsSpreadFirst = join(dir, 'sts-spread-first.ts');
      writeFileSync(
        stsSpreadFirst,
        `${stsHeader}export const c = new STSClient({\n` +
          `  ...buildStsClientConfig({ region, profile }),\n` +
          `  ...(assumed && { credentials: assumed }),\n` +
          `});\n`
      );
      expect(findOrderOffenders(stsSpreadFirst)).toHaveLength(0);

      const optedOut = join(dir, 'order-opted-out.ts');
      writeFileSync(
        optedOut,
        `${header}// proxy-audit: ignore: a stub, never reaches the network\n` +
          `export const c = new ECRClient({\n` +
          `  ...(assumed ? { credentials: assumed } : {}),\n` +
          `  ...buildProxyClientConfig(),\n` +
          `});\n`
      );
      expect(findOrderOffenders(optedOut)).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

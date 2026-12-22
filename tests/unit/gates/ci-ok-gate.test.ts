import { readFileSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CI_YML = join(repoRoot, '.github', 'workflows', 'ci.yml');
const RELEASE_YML = join(repoRoot, '.github', 'workflows', 'release.yml');

function ci(): string {
  return readFileSync(CI_YML, 'utf8');
}

function stepSlice(stepName: string): string {
  const yml = ci();
  const start = yml.indexOf(`- name: ${stepName}`);
  expect(
    start,
    `the step \`- name: ${stepName}\` is gone from .github/workflows/ci.yml. If it was ` +
      `renamed, update this extractor; if it was REMOVED, restore it — this suite then ` +
      `attests to nothing.`
  ).toBeGreaterThan(-1);
  const next = yml.indexOf('\n      - ', start);
  return yml.slice(start, next === -1 ? undefined : next);
}

function runBody(stepName: string): string {
  const lines = stepSlice(stepName).split('\n');
  const runIdx = lines.findIndex((l) => /^\s*run: \|\s*$/.test(l));
  expect(runIdx, `the \`${stepName}\` step has no \`run: |\` body`).toBeGreaterThan(-1);
  const first = lines[runIdx + 1] ?? '';
  const indent = (/^\s*/.exec(first)?.[0] ?? '').length;
  expect(indent, `the \`${stepName}\` step's run body is empty`).toBeGreaterThan(0);
  const body: string[] = [];
  for (const line of lines.slice(runIdx + 1)) {
    if (line.trim() === '') {
      body.push('');
      continue;
    }
    if ((/^\s*/.exec(line)?.[0] ?? '').length < indent) break;
    body.push(line.slice(indent));
  }
  return body.join('\n');
}

/**
 * Exact allow-list on purpose: predicate exemptions let a job skip its real work and still report
 * success.
 */
const ALLOWED_STEP_CONDITIONS: { job: string; step: string; if: string }[] = [
  {
    job: 'check-build-test',
    step: 'Dump Node diagnostic reports (on failure)',
    if: 'failure()',
  },
];

function stepNameAt(jobSlice: string, offset: number): string | undefined {
  const before = jobSlice.slice(0, offset);
  const opener = before.lastIndexOf('\n      - ');
  if (opener === -1) return undefined;
  const line = jobSlice.slice(opener + 1, jobSlice.indexOf('\n', opener + 1));
  const named = /^ {6}- name: (.+)$/.exec(line);
  return named?.[1]?.trim();
}

function isAllowedStepCondition(job: string, step: string | undefined, cond: string): boolean {
  return ALLOWED_STEP_CONDITIONS.some(
    (a) => a.job === job && a.step === step && a.if === cond.trim()
  );
}

function jobNames(): string[] {
  const yml = ci();
  const jobsAt = yml.indexOf('\njobs:\n');
  expect(jobsAt, 'no `jobs:` block in .github/workflows/ci.yml').toBeGreaterThan(-1);
  return [...yml.slice(jobsAt).matchAll(/^ {2}([a-zA-Z0-9_-]+):$/gm)].map((m) => m[1] as string);
}

function ciOkNeeds(): string[] {
  const m = /^ {4}needs: \[([^\]]*)\]$/m.exec(stepSliceForJob('ci-ok'));
  expect(m, 'ci-ok has no inline `needs: [...]` list').not.toBeNull();
  return (m as RegExpExecArray)[1]!.split(',').map((s) => s.trim());
}

function stepSliceForJob(jobId: string): string {
  const yml = ci();
  const header = `\n  ${jobId}:\n`;
  const start = yml.indexOf(header);
  expect(start, `job \`${jobId}\` is gone from .github/workflows/ci.yml`).toBeGreaterThan(-1);
  const bodyAt = start + header.length;
  const next = yml.slice(bodyAt).search(/^ {2}[a-zA-Z0-9_-]+:$/m);
  const slice = next === -1 ? yml.slice(start) : yml.slice(start, bodyAt + next);
  expect(slice.length, `the extracted slice for job \`${jobId}\` is empty`).toBeGreaterThan(
    header.length
  );
  return slice;
}

function bashStatus(script: string, env: Record<string, string>, cwd?: string): {
  status: number;
  output: string;
} {
  try {
    const output = execFileSync('bash', ['-c', script], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, ...env },
      stdio: 'pipe',
    });
    return { status: 0, output };
  } catch (error) {
    const e = error as { status?: number; stdout?: string; stderr?: string };
    return { status: e.status ?? 1, output: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
}

describe('ci-ok — the single required status check', () => {
  it('gates every other job in the workflow', () => {
    const names = jobNames();
    expect(
      names.length,
      'ci.yml has fewer jobs than when this fence was written — re-read it before lowering this floor.'
    ).toBeGreaterThanOrEqual(4);

    const gated = new Set(ciOkNeeds());
    const ungated = names.filter((n) => n !== 'ci-ok' && !gated.has(n));
    expect(
      ungated,
      `these ci.yml jobs are not in ci-ok's \`needs:\`, so they are outside the merge gate ` +
        `and can be red while the required check is green: ${ungated.join(', ')}. Add them ` +
        `to \`needs:\` and bump EXPECTED_UPSTREAM.`
    ).toEqual([]);

    const phantom = [...gated].filter((n) => !names.includes(n));
    expect(phantom, `ci-ok \`needs:\` names jobs that do not exist: ${phantom.join(', ')}`).toEqual(
      []
    );
  });

  it('runs even when an upstream job failed', () => {
    expect(stepSliceForJob('ci-ok')).toContain('if: always()');
  });

  it('declares the upstream count its shell checks against', () => {
    const m = /^ {6}EXPECTED_UPSTREAM: '(\d+)'$/m.exec(stepSliceForJob('ci-ok'));
    expect(m, 'ci-ok has no EXPECTED_UPSTREAM env entry').not.toBeNull();
    expect((m as RegExpExecArray)[1]).toBe(String(ciOkNeeds().length));
  });

  it('takes the results through env, not as inlined expression text', () => {
    expect(runBody('every upstream job succeeded or was skipped')).not.toContain('${{');
    expect(stepSliceForJob('ci-ok')).toContain('join(needs.*.result');
  });

  it('lets the shell exit status decide the job', () => {
    for (const jobId of ['ci-ok', 'release-pr-not-stale']) {
      const slice = stepSliceForJob(jobId);
      expect(slice, `${jobId} job`).not.toMatch(/^ {4}continue-on-error:[ \t]*true$/m);
      expect(slice, `${jobId} step`).not.toMatch(/^ {8}continue-on-error:[ \t]*true$/m);
    }
    expect(stepSlice('every upstream job succeeded or was skipped')).not.toMatch(/^ {8}if:/m);
  });

  it('keeps every gated job unconditional and failing', () => {
    const ALLOWED_CONDITIONAL = new Set(['ci-ok', 'release-pr-not-stale']);
    const offenders: string[] = [];
    for (const name of jobNames()) {
      const slice = stepSliceForJob(name);
      if (!ALLOWED_CONDITIONAL.has(name) && /^ {4}if:/m.test(slice)) {
        offenders.push(`${name} (job if:)`);
      }
      if (/^ {4}continue-on-error:[ \t]*true$/m.test(slice)) {
        offenders.push(`${name} (job continue-on-error)`);
      }
      if (!ALLOWED_CONDITIONAL.has(name)) {
        for (const m of slice.matchAll(/^ {8}if:[ \t]*(.+)$/gm)) {
          const cond = m[1] as string;
          const stepName = stepNameAt(slice, m.index ?? 0);
          if (!isAllowedStepCondition(name, stepName, cond)) {
            offenders.push(`${name} > ${stepName ?? '<step>'} (step if: ${cond.trim()})`);
          }
        }
      }
      if (/^ {8}continue-on-error:[ \t]*true$/m.test(slice)) {
        offenders.push(`${name} (step continue-on-error)`);
      }
    }
    expect(
      offenders,
      `these ci.yml jobs can report a verdict ci-ok counts without earning it: ` +
        `${offenders.join(', ')}. ci-ok accepts a SKIPPED upstream and cannot tell a ` +
        `continue-on-error success from a real one, so any of these makes the gate green ` +
        `over a CI that ran nothing.`
    ).toEqual([]);
  });

  it('carries no stale step-condition exemption', () => {
    const stale = ALLOWED_STEP_CONDITIONS.filter((a) => {
      const jobSlice = stepSliceForJob(a.job);
      if (!jobSlice.includes(`- name: ${a.step}`)) return true;
      // Compare literally: in a RegExp the `()` of a condition is an empty group.
      const stepLines = stepSlice(a.step).split('\n');
      return !stepLines.includes(`        if: ${a.if}`);
    }).map((a) => `${a.job} > ${a.step}`);
    expect(
      stale,
      `these step-condition exemptions no longer match anything in ci.yml: ${stale.join(', ')}. ` +
        'Remove the entry — an exemption for a step that is gone reads as permission for the shape.'
    ).toEqual([]);
  });

  it('pins the least privilege each new job was given', () => {
    expect(stepSliceForJob('ci-ok')).toMatch(/^ {4}permissions: \{\}$/m);
    expect(stepSliceForJob('release-pr-not-stale')).toMatch(/^ {6}contents: read$/m);
  });

  it('runs on every PR, so ci-ok can be a required check at all', () => {
    const header = ci().slice(0, ci().indexOf('\njobs:\n'));
    const prBlock = /^ {2}pull_request:\n((?: {4}.*\n|\n)*)/m.exec(header);
    expect(prBlock, 'ci.yml no longer triggers on `pull_request`').not.toBeNull();
    const body = (prBlock as RegExpExecArray)[1] as string;
    expect(body).not.toMatch(/^ {4}paths(-ignore)?:/m);
    expect(body).not.toMatch(/^ {4}types:/m);
    expect(body).toMatch(/^ {4}branches: \[main\]$/m);
  });

  describe('the extracted step', () => {
    const script = () => runBody('every upstream job succeeded or was skipped');
    const run = (results: string) =>
      bashStatus(script(), { RESULTS: results, EXPECTED_UPSTREAM: '3' }).status;

    it('passes when every upstream job succeeded', () => {
      expect(run('success success success')).toBe(0);
    });

    it('passes when an upstream job was skipped', () => {
      expect(run('success skipped success')).toBe(0);
    });

    it('fails on a failed upstream job', () => {
      expect(run('success failure success')).not.toBe(0);
    });

    it('fails on a cancelled upstream job', () => {
      expect(run('success cancelled success')).not.toBe(0);
    });

    it('fails when the results render empty', () => {
      expect(run('')).not.toBe(0);
    });

    it('fails when fewer results arrive than the needs list declares', () => {
      expect(run('success success')).not.toBe(0);
    });
  });
});

describe('release-pr-not-stale', () => {
  const CHANGELOG = 'CHANGELOG.md';
  const MANIFEST = '.release-please-manifest.json';
  const STEP = 'release-please-owned files on main must be ancestors of this branch';

  interface Fixture {
    remote: string;
    tip: string;
    base: string;
  }

  let scratch: string;
  let cloneSeq = 0;
  let changelogFixture: Fixture;
  let manifestFixture: Fixture;
  let noManifestFixture: Fixture;

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@example.invalid',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@example.invalid',
      },
    }).trim();
  }

  function commit(repo: string, file: string, body: string, subject: string): string {
    writeFileSync(join(repo, file), body);
    git(repo, 'add', file);
    git(repo, 'commit', '-q', '-m', subject);
    return git(repo, 'rev-parse', 'HEAD');
  }

  function makeRemote(name: string, lastFile: string, seedManifest = true): Fixture {
    const origin = join(scratch, `${name}-origin`);
    mkdirSync(origin);
    git(origin, 'init', '-q', '-b', 'main');
    writeFileSync(join(origin, CHANGELOG), '# Changelog\n\n## 0.1.0\n');
    if (seedManifest) writeFileSync(join(origin, MANIFEST), '{ ".": "0.1.0" }\n');
    git(origin, 'add', '.');
    git(origin, 'commit', '-q', '-m', 'chore(release): 0.1.0');
    const base = commit(origin, 'src.txt', 'work\n', 'feat: something');
    const tip =
      lastFile === CHANGELOG
        ? commit(origin, CHANGELOG, '# Changelog\n\n## 0.1.0 (normalized)\n', 'chore(docs): normalize')
        : commit(origin, MANIFEST, '{ ".": "0.1.0-edited" }\n', 'chore: hand-edit the manifest');

    const remote = join(scratch, `${name}-remote.git`);
    execFileSync('git', ['clone', '-q', '--bare', origin, remote], {
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
    });
    return { remote, tip, base };
  }

  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), 'cdklocal-release-stale-'));
    changelogFixture = makeRemote('changelog', CHANGELOG);
    manifestFixture = makeRemote('manifest', MANIFEST);
    noManifestFixture = makeRemote('nomanifest', CHANGELOG, false);
  });

  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  function releaseBranchAt(fixture: Fixture, at: string): string {
    const wt = join(scratch, `wt-${cloneSeq++}`);
    execFileSync('git', ['clone', '-q', fixture.remote, wt], {
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
    });
    git(wt, 'checkout', '-q', '-b', 'release-please--branches--main', at);
    commit(wt, 'RELEASE_NOTE.txt', 'release-please commit\n', 'chore(release): 0.1.1');
    return wt;
  }

  const guard = (cwd: string) =>
    bashStatus(runBody(STEP), { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }, cwd);

  describe('the checkout the guard depends on', () => {
    it('takes the PR HEAD, not the default merge ref', () => {
      expect(stepSliceForJob('release-pr-not-stale')).toContain(
        'ref: ${{ github.event.pull_request.head.sha }}'
      );
    });

    it('fetches the full history the ancestry test needs', () => {
      expect(stepSliceForJob('release-pr-not-stale')).toContain('fetch-depth: 0');
    });
  });

  describe('each owned file separately', () => {
    it('passes on a release branch cut from current main', () => {
      const { status, output } = guard(releaseBranchAt(changelogFixture, 'origin/main'));
      expect(status).toBe(0);
      expect(output).not.toContain('::error::');
    });

    it('fails when main moved CHANGELOG.md after the branch was cut', () => {
      const { status, output } = guard(releaseBranchAt(changelogFixture, changelogFixture.base));
      expect(status).not.toBe(0);
      expect(output).toContain(CHANGELOG);
      expect(output).toContain(changelogFixture.tip);
      expect(output).toContain('re-run release.yml');
      expect(output).not.toContain(`${MANIFEST} was last changed`);
    });

    it('fails when main moved the manifest after the branch was cut', () => {
      const { status, output } = guard(releaseBranchAt(manifestFixture, manifestFixture.base));
      expect(status).not.toBe(0);
      expect(output).toContain(MANIFEST);
      expect(output).toContain(manifestFixture.tip);
      expect(output).not.toContain(`${CHANGELOG} was last changed`);
    });

    it('fails closed when an owned file has no history on main', () => {
      const { status, output } = guard(releaseBranchAt(noManifestFixture, 'origin/main'));
      expect(status).not.toBe(0);
      expect(output).toContain('cannot evaluate staleness');
      expect(output).toContain(MANIFEST);
      expect(output).not.toContain(`${CHANGELOG} has no commit history`);
    });
  });

  describe('the job stays wired to the thing it guards', () => {
    it('checks exactly the files release-please owns', () => {
      const m = /^for f in (.+); do$/m.exec(runBody(STEP));
      expect(m, "the guard's `for f in ...; do` loop is gone").not.toBeNull();
      expect((m as RegExpExecArray)[1]!.trim().split(/\s+/).sort()).toEqual(
        [CHANGELOG, MANIFEST].sort()
      );
    });

    it('is guarded by the branch prefix release-please actually produces', () => {
      expect(stepSliceForJob('release-pr-not-stale')).toContain(
        "if: startsWith(github.head_ref, 'release-please--')"
      );
      // A release-please major can move the release branch prefix ci.yml matches; patch bumps need
      // no re-check.
      const pin = /googleapis\/release-please-action@[0-9a-f]{40} # v(\d+)/.exec(
        readFileSync(RELEASE_YML, 'utf8')
      );
      expect(pin, 'release.yml no longer SHA-pins googleapis/release-please-action').not.toBeNull();
      expect(
        (pin as RegExpExecArray)[1],
        'release-please was bumped to a new MAJOR. Its release branch prefix is a property ' +
          `of that major — re-verify that a release PR's head still starts with ` +
          "'release-please--' before updating this expectation."
      ).toBe('5');
    });
  });
});

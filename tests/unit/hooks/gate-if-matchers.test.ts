import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vite-plus/test';

const here = fileURLToPath(new URL('.', import.meta.url));
const SETTINGS = join(here, '..', '..', '..', '.claude', 'settings.json');

const REQUIRED: Record<string, string[]> = {
  'post-merge-orphan-push-gate.sh': ['Bash(*git*push*)'],
  'integ-gate.sh': ['Bash(*gh*pr*merge*)', 'Bash(*git*merge*)'],
};

interface GateHook {
  name: string;
  condition: string;
}

function gateHooks(): GateHook[] {
  const settings = JSON.parse(readFileSync(SETTINGS, 'utf8')) as {
    hooks?: {
      PreToolUse?: { matcher?: string; if?: string; hooks?: { command?: string; if?: string }[] }[];
    };
  };
  const out: GateHook[] = [];
  for (const matcher of settings.hooks?.PreToolUse ?? []) {
    for (const hook of matcher.hooks ?? []) {
      const command = hook.command ?? '';
      if (!command.includes('.claude/hooks/')) continue;
      out.push({
        name: basename(command.split(/\s+/)[0] ?? command),
        condition: hook.if ?? matcher.if ?? '',
      });
    }
  }
  return out;
}

describe('PreToolUse gate matchers (go-to-k/cdk-real-drift#1801)', () => {
  const hooks = gateHooks();
  const patternsOf = (gate: string) =>
    hooks.filter((h) => h.name === gate && h.condition).map((h) => h.condition);

  it('finds the gate hooks', () => {
    const names = new Set(hooks.map((h) => h.name));
    for (const gate of Object.keys(REQUIRED)) expect(names.has(gate)).toBe(true);
    const declared = Object.values(REQUIRED).reduce((n, ps) => n + ps.length, 0);
    expect(hooks.length).toBeGreaterThanOrEqual(declared);
  });

  it('no `if` joins patterns with `or` — that matches nothing and disables the hook', () => {
    const joined = hooks
      .filter((h) => / or /.test(h.condition))
      .map((h) => `${h.name}: ${h.condition}`);
    expect(
      joined,
      'an `if` takes ONE pattern; give the gate another ENTRY instead of joining'
    ).toEqual([]);
  });

  it('every `if` holds a single well-formed Bash(...) pattern', () => {
    const malformed = hooks
      .filter((h) => h.condition)
      .filter((h) => !/^Bash\([^()]*\)$/.test(h.condition))
      .map((h) => `${h.name}: ${h.condition}`);
    expect(malformed).toEqual([]);
  });

  it('every gate in settings.json is accounted for in the required table', () => {
    const undeclared = [...new Set(hooks.map((h) => h.name))].filter((n) => !(n in REQUIRED));
    expect(undeclared, 'a new gate must declare which commands select it').toEqual([]);
    const missing = Object.keys(REQUIRED).filter((n) => patternsOf(n).length === 0);
    expect(missing, 'REQUIRED names a gate settings.json no longer wires').toEqual([]);
  });

  for (const [gate, patterns] of Object.entries(REQUIRED)) {
    it(`${gate} is selected for every command it guards`, () => {
      const present = patternsOf(gate);
      const gaps = patterns.filter((p) => !present.includes(p));
      expect(gaps, `${gate} is missing an entry for ${gaps.join(', ')}`).toEqual([]);
    });
  }

  it('a flag between the command and its verb still selects the gate', () => {
    const globToRe = (pattern: string) =>
      new RegExp(
        `^${pattern
          .replace(/^Bash\(/, '')
          .replace(/\)$/, '')
          .split('*')
          .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
          .join('.*')}$`
      );
    const selects = (gate: string, spelling: string) =>
      hooks.filter((h) => h.name === gate).some((h) => globToRe(h.condition).test(spelling));
    // Use `git push`: no gate is selected on a commit, so a commit spelling asserts nothing.
    for (const spelling of [
      'git push origin HEAD',
      'git -C /w/t push origin HEAD',
      'git -c user.name=t push origin HEAD',
      'git fetch origin && git push origin HEAD',
    ]) {
      expect(
        selects('post-merge-orphan-push-gate.sh', spelling),
        `post-merge-orphan-push-gate misses: ${spelling}`
      ).toBe(true);
    }
    for (const spelling of ['gh pr merge 1 --squash', 'gh -R go-to-k/x pr merge 1 --squash']) {
      expect(selects('integ-gate.sh', spelling), `integ-gate misses: ${spelling}`).toBe(true);
    }
  });

  it('the patterns are unanchored, so a compound command still selects the gate', () => {
    const anchored = hooks
      .filter((h) => /^Bash\((git|gh)\b/.test(h.condition))
      .map((h) => `${h.name}: ${h.condition}`);
    expect(
      anchored,
      'write Bash(*git commit*), not Bash(git commit*) — the latter misses ' +
        '`git add -A && git commit` and `cd <wt> && git commit`'
    ).toEqual([]);
  });
});

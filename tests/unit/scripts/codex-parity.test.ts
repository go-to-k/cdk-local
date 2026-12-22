import { describe, it, expect } from 'vite-plus/test';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { codexAgentDrift, renderCodexAgent } from '../../../scripts/gen-codex-agents.js';

const REPO_ROOT = join(import.meta.dirname, '../../..');
const read = (rel: string): string => readFileSync(join(REPO_ROOT, rel), 'utf8');

const CLAUDE_ONLY: Record<string, string> = {};
const CODEX_ONLY: Record<string, string> = {
  'rules-preload-gate.sh': 'Claude Code loads .claude/rules/*.md itself',
};

interface Hook {
  command?: string;
}
interface Entry {
  matcher?: string;
  hooks?: Hook[];
}
type HookFile = { hooks?: Record<string, Entry[]> };

const SCRIPT = /\.claude\/hooks\/([A-Za-z0-9._-]+\.sh)\b/;

function registrations(file: HookFile): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [event, entries] of Object.entries(file.hooks ?? {})) {
    for (const e of entries) {
      for (const h of e.hooks ?? []) {
        const key = SCRIPT.exec(h.command ?? '')?.[1] ?? `${event}:inline`;
        out.set(key, [...(out.get(key) ?? []), `${event}:${e.matcher ?? ''}`]);
      }
    }
  }
  return out;
}

const claude = registrations(JSON.parse(read('.claude/settings.json')) as HookFile);
const codex = registrations(JSON.parse(read('.codex/hooks.json')) as HookFile);

describe('Claude Code / Codex parity', () => {
  it('Claude Code loads AGENTS.md through CLAUDE.md', () => {
    // Claude Code loads no project instructions without a CLAUDE.md; an `@` import is how it
    // includes AGENTS.md.
    expect(read('CLAUDE.md').trim()).toBe('@AGENTS.md');
    expect(existsSync(join(REPO_ROOT, 'AGENTS.md'))).toBe(true);
  });

  it('.claude/skills is a relative symlink to the canonical .agents/skills', () => {
    const link = join(REPO_ROOT, '.claude', 'skills');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe('../.agents/skills');
    const skills = readdirSync(join(REPO_ROOT, '.agents', 'skills'));
    expect(skills.length).toBeGreaterThan(0);
    for (const s of skills) {
      const front = /^---\n([\s\S]*?)\n---\n/.exec(read(`.agents/skills/${s}/SKILL.md`))?.[1] ?? '';
      expect(front, `${s}: name must equal the directory`).toMatch(new RegExp(`^name: ${s}$`, 'm'));
      expect(front, `${s}: no description`).toMatch(/^description: \S/m);
    }
  });

  it('every .claude/agents reviewer has an up-to-date .codex/agents TOML', () => {
    expect(codexAgentDrift(), 'run `vp run gen:codex-agents`').toEqual([]);
  });

  it('the generator refuses frontmatter it would copy raw', () => {
    const md = (desc: string, body = 'body'): string => `---\nname: x\ndescription: ${desc}\n---\n${body}\n`;
    expect(renderCodexAgent(md('plain text')).toml).toContain('description = "plain text"');
    for (const bad of ['"quoted"', "'quoted'", '>', '|']) expect(() => renderCodexAgent(md(bad)), bad).toThrow();
    expect(() => renderCodexAgent(md('ok', `a ${"'".repeat(3)} b`))).toThrow();
    expect(() => renderCodexAgent(md('text # comment'))).toThrow();
  });

  it('every Claude Code hook is registered for Codex, or listed as Claude-only', () => {
    expect(claude.size).toBeGreaterThanOrEqual(2);
    const missing = [...claude.keys()].filter((k) => !codex.has(k) && !(k in CLAUDE_ONLY));
    expect(missing, 'add to .codex/hooks.json or CLAUDE_ONLY with a reason').toEqual([]);
    const extra = [...codex.keys()].filter((k) => !claude.has(k) && !(k in CODEX_ONLY));
    expect(extra, 'add to .claude/settings.json or CODEX_ONLY with a reason').toEqual([]);
    for (const k of Object.keys(CLAUDE_ONLY)) expect(claude.has(k) && !codex.has(k), k).toBe(true);
    for (const k of Object.keys(CODEX_ONLY)) expect(codex.has(k) && !claude.has(k), k).toBe(true);
  });

  it('every Codex hook command roots at the git toplevel, never CLAUDE_PROJECT_DIR', () => {
    // Codex has no CLAUDE_PROJECT_DIR and runs the call when a hook errors, so a wrong path
    // silently disables the gate.
    const file = JSON.parse(read('.codex/hooks.json')) as HookFile;
    const commands = Object.values(file.hooks ?? {}).flatMap((es) =>
      es.flatMap((e) => (e.hooks ?? []).map((h) => h.command ?? ''))
    );
    expect(commands.length).toBeGreaterThan(0);
    for (const c of commands) {
      expect(c).not.toContain('CLAUDE_PROJECT_DIR');
      expect(c).toMatch(/^"\$\(git rev-parse --show-toplevel 2>\/dev\/null \|\| echo \.\)"\/\.claude\/hooks\/[A-Za-z0-9._-]+\.sh$/);
    }
  });

  it('the same event and tool class selects each shared hook in both clients', () => {
    // Codex edits only through `apply_patch`; its shell tool is `Bash`.
    const toolClass = (reg: string): string => {
      const [event, matcher = ''] = reg.split(/:(.*)/s);
      const alts = matcher.split('|');
      const cls = alts.includes('Bash') ? 'shell' : alts.some((a) => /^(apply_patch|Edit|Write)$/.test(a)) ? 'edit' : matcher;
      return `${event}:${cls}`;
    };
    for (const [script, regs] of claude) {
      if (!codex.has(script)) continue;
      // Deduplicated: Claude Code may register one script under several `if:` entries; Codex has
      // no `if:`.
      const classes = (rs: string[]): string[] => [...new Set(rs.map(toolClass))].sort();
      expect(classes(codex.get(script)!), script).toEqual(classes(regs));
      if (regs.some((r) => toolClass(r).endsWith(':edit'))) {
        expect(codex.get(script)!.some((r) => r.split('|').some((a) => a.endsWith('apply_patch'))), script).toBe(true);
      }
    }
  });

  it('every registered script exists, is mode 100755 in the index, and never answers "ask"', () => {
    const scripts = [...new Set([...claude.keys(), ...codex.keys()])].filter((k) => k.endsWith('.sh'));
    for (const s of scripts) {
      const rel = `.claude/hooks/${s}`;
      const staged = spawnSync('git', ['-C', REPO_ROOT, 'ls-files', '--stage', '--', rel], { encoding: 'utf8' });
      expect(staged.stdout.split(/\s/)[0], `${rel} is not 100755 in the index`).toBe('100755');
      // Codex does not support `permissionDecision: "ask"` (it runs the call), so a shared gate
      // must deny with exit 2.
      expect(read(rel), rel).not.toMatch(/permissionDecision["']?\s*:\s*["']ask/);
    }
  });
});

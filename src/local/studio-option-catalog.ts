import { createLocalInvokeCommand } from '../cli/commands/local-invoke.js';
import { createLocalInvokeAgentCoreCommand } from '../cli/commands/local-invoke-agentcore.js';
import { createLocalStartApiCommand } from '../cli/commands/local-start-api.js';
import { createLocalStartAlbCommand } from '../cli/commands/local-start-alb.js';
import { createLocalStartServiceCommand } from '../cli/commands/local-start-service.js';
import { createLocalStartCloudFrontCommand } from '../cli/commands/local-start-cloudfront.js';
import { createLocalStartAgentCoreCommand } from '../cli/commands/local-start-agentcore.js';
import { createLocalRunTaskCommand } from '../cli/commands/local-run-task.js';
import { getEmbedConfig, setEmbedConfig, type CdkLocalEmbedConfig } from './embed-config.js';
import { OPTION_SPECS } from './studio-option-specs.js';
import type { StudioTargetKind } from './studio-events.js';
import type { Command } from 'commander';

export interface FlagInfo {
  flags: string;
  description: string;
  long: string;
  takesValue: boolean;
  negate: boolean;
  variadic: boolean;
  placeholder?: string;
  choices?: string[];
  renderable: boolean;
}

export interface KindFlagCatalog {
  command: string;
  flags: FlagInfo[];
}

export const CATALOG_EXCLUDED_FLAGS: ReadonlySet<string> = new Set([
  '--app',
  '--profile',
  '--region',
  '--context',
  '--from-cfn-stack',
  '--assume-role',
  '--aws-emulator',
  '--ca-bundle',
  '--help',
  '--version',
]);

/**
 * Flags studio sets itself per run. `--image-build-*` / `--image-target` are left out so they get
 * UI controls.
 */
export const CATALOG_MANAGED_FLAGS: ReadonlySet<string> = new Set([
  '--event',
  '--response-file',
  '--host',
  '--port',
  '--watch',
  '--image-override',
  '--no-interactive-overrides',
  '--strict-overrides',
]);

type FlagCommandFactory = (opts?: { embedConfig?: CdkLocalEmbedConfig }) => Command;

/** Must stay in sync with INVOKE_VERBS (studio-dispatch) and SERVE_SPECS (studio-serve-manager). */
const KIND_FACTORIES: Record<StudioTargetKind, { command: string; factory: FlagCommandFactory }> = {
  lambda: { command: 'invoke', factory: createLocalInvokeCommand },
  agentcore: { command: 'invoke-agentcore', factory: createLocalInvokeAgentCoreCommand },
  api: { command: 'start-api', factory: createLocalStartApiCommand },
  alb: { command: 'start-alb', factory: createLocalStartAlbCommand },
  ecs: { command: 'start-service', factory: createLocalStartServiceCommand },
  'ecs-task': { command: 'run-task', factory: createLocalRunTaskCommand },
  cloudfront: { command: 'start-cloudfront', factory: createLocalStartCloudFrontCommand },
  'agentcore-ws': { command: 'start-agentcore', factory: createLocalStartAgentCoreCommand },
};

let cached: Partial<Record<StudioTargetKind, KindFlagCatalog>> | undefined;

export function parseFlagPlaceholder(flags: string): string | undefined {
  const m = /[<[]([^>\]]+)[>\]]/.exec(flags);
  if (!m || m[1] === undefined) return undefined;
  return m[1].replace(/\.\.\.$/, '').trim() || undefined;
}

/**
 * Each factory calls setEmbedConfig: pass the active config, or host branding is reset to
 * defaults.
 */
export function buildFlagCatalog(): Partial<Record<StudioTargetKind, KindFlagCatalog>> {
  if (cached) return cached;
  const savedEmbedConfig = getEmbedConfig();
  try {
    const out: Partial<Record<StudioTargetKind, KindFlagCatalog>> = {};
    for (const kind of Object.keys(KIND_FACTORIES) as StudioTargetKind[]) {
      const { command, factory } = KIND_FACTORIES[kind];
      const cmd = factory({ embedConfig: savedEmbedConfig });
      const curated = new Set((OPTION_SPECS[kind] ?? []).map((s) => s.flag));
      const flags: FlagInfo[] = [];
      for (const opt of cmd.options) {
        if (opt.hidden) continue;
        if (opt.long && CATALOG_EXCLUDED_FLAGS.has(opt.long)) continue;
        const long = opt.long ?? '';
        const takesValue = Boolean(opt.required || opt.optional);
        const negate = Boolean(opt.negate);
        const variadic = Boolean(opt.variadic);
        const choices = Array.isArray(opt.argChoices) ? [...opt.argChoices] : undefined;
        const placeholder = parseFlagPlaceholder(opt.flags);
        const renderable = long !== '' && !curated.has(long) && !CATALOG_MANAGED_FLAGS.has(long);
        const info: FlagInfo = {
          flags: opt.flags,
          description: opt.description ?? '',
          long,
          takesValue,
          negate,
          variadic,
          renderable,
        };
        if (placeholder !== undefined) info.placeholder = placeholder;
        if (choices) info.choices = choices;
        flags.push(info);
      }
      out[kind] = { command, flags };
    }
    cached = out;
    return out;
  } finally {
    setEmbedConfig(savedEmbedConfig);
  }
}

export function __resetFlagCatalogCacheForTest(): void {
  cached = undefined;
}

export function tokenizeRawArgs(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  const tokens: string[] = [];
  let current = '';
  let inToken = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < raw.length) {
        current += raw[++i];
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === '\\' && i + 1 < raw.length) {
      current += raw[++i];
      inToken = true;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (quote) {
    throw new Error(`Raw extra args have an unterminated ${quote} quote.`);
  }
  if (inToken) tokens.push(current);
  return tokens;
}

export type CatalogValues = Record<string, boolean | string>;

export function buildCatalogArgs(
  kind: StudioTargetKind,
  values: CatalogValues | undefined
): string[] {
  if (values === undefined) return [];
  const catalog = buildFlagCatalog()[kind];
  const byFlag = new Map(
    (catalog?.flags ?? []).filter((f) => f.renderable).map((f) => [f.long, f])
  );

  const args: string[] = [];
  for (const [flag, value] of Object.entries(values)) {
    const info = byFlag.get(flag);
    if (!info) {
      throw new Error(`Unknown / non-overridable option '${flag}' for target kind '${kind}'.`);
    }
    if (info.takesValue) {
      if (typeof value !== 'string') {
        throw new Error(`Option '${flag}' must be a string value.`);
      }
      const trimmed = value.trim();
      if (trimmed !== '') args.push(flag, trimmed);
    } else {
      if (typeof value !== 'boolean') {
        throw new Error(`Option '${flag}' must be a boolean.`);
      }
      if (value) args.push(flag);
    }
  }
  return args;
}

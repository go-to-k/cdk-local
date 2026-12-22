import { MultiSelectPrompt } from '@clack/core';
import {
  confirm,
  isCancel,
  select,
  S_BAR,
  S_BAR_END,
  S_BAR_START,
  S_CHECKBOX_ACTIVE,
  S_CHECKBOX_INACTIVE,
  S_CHECKBOX_SELECTED,
} from '@clack/prompts';
import {
  CdkLocalError,
  InteractiveTtyRequiredError,
  TargetSelectionCancelledError,
} from '../utils/error-handler.js';
import { getEmbedConfig } from './embed-config.js';
import type { TargetEntry } from './target-lister.js';

const ANSI = {
  cyan: (s: string): string => `\x1b[36m${s}\x1b[0m`,
  green: (s: string): string => `\x1b[32m${s}\x1b[0m`,
};

type PickerOption = { value: string; label: string; hint?: string };

export function isInteractive(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

function toOption(entry: TargetEntry): { value: string; label: string; hint?: string } {
  const value = entry.displayPath ?? entry.qualifiedId;
  const option: { value: string; label: string; hint?: string } = { value, label: value };
  if (entry.kind) option.hint = entry.kind;
  return option;
}

export async function pickOneTarget(message: string, entries: TargetEntry[]): Promise<string> {
  const chosen = await select({
    message: `${message} (up/down to move, enter to select)`,
    options: entries.map(toOption),
  });
  if (isCancel(chosen)) throw new TargetSelectionCancelledError();
  return chosen as string;
}

export function bulkSelectValues(options: PickerOption[], action: 'all' | 'none'): string[] {
  return action === 'all' ? options.map((o) => o.value) : [];
}

function kindTags(opts: PickerOption[]): string[] {
  const raw = opts.map((o) => (o.hint ? `[${o.hint}] ` : ''));
  const width = Math.max(0, ...raw.map((t) => t.length));
  return raw.map((t) => t.padEnd(width));
}

export async function pickManyTargets(message: string, entries: TargetEntry[]): Promise<string[]> {
  const opts: PickerOption[] = entries.map(toOption);
  const tags = kindTags(opts);
  const displayByValue = new Map(
    opts.map((o) => [o.value, o.hint ? `[${o.hint}] ${o.label}` : o.label])
  );

  let initialValues: string[] = [];
  for (;;) {
    const prompt = new MultiSelectPrompt<PickerOption>({
      options: opts,
      required: false,
      ...(initialValues.length > 0 ? { initialValues } : {}),
      render() {
        if (this.state === 'submit' || this.state === 'cancel') {
          return `${S_BAR_START}  ${message}\n${S_BAR}  ${(this.value ?? []).length} selected`;
        }
        const header = `${S_BAR_START}  ${message} (toggle: space | all: → | none: ← | confirm: enter)`;
        const selected = new Set(this.value ?? []);
        const rows = this.options.map((opt, i) => {
          const isActive = i === this.cursor;
          const isSelected = selected.has(opt.value);
          const box = isSelected
            ? ANSI.green(S_CHECKBOX_SELECTED)
            : isActive
              ? ANSI.cyan(S_CHECKBOX_ACTIVE)
              : S_CHECKBOX_INACTIVE;
          const text = `${tags[i]}${opt.label}`;
          const coloured = isActive ? ANSI.cyan(text) : isSelected ? ANSI.green(text) : text;
          return `${S_BAR}  ${box} ${coloured}`;
        });
        return `${header}\n${rows.join('\n')}\n${S_BAR_END}`;
      },
    });

    // MultiSelectPrompt also maps Left/Right to cursor moves, firing before this handler; hence
    // the cursor reset.
    prompt.on('key', (_char, info) => {
      if (info?.name !== 'right' && info?.name !== 'left') return;
      prompt.value = bulkSelectValues(opts, info.name === 'right' ? 'all' : 'none');
      prompt.cursor = 0;
    });

    const picked = await prompt.prompt();
    if (isCancel(picked)) throw new TargetSelectionCancelledError();
    const values = (picked as string[] | undefined) ?? [];

    if (values.length === 0) {
      const exit = await confirm({ message: 'Nothing selected. Exit without running anything?' });
      if (isCancel(exit)) throw new TargetSelectionCancelledError();
      if (exit === true) throw new TargetSelectionCancelledError();
      initialValues = [];
      continue;
    }

    const bullets = values.map((v) => `  • ${displayByValue.get(v) ?? v}`).join('\n');
    const noun = values.length === 1 ? 'this target' : `these ${values.length} targets`;
    const ok = await confirm({ message: `Run ${noun}?\n${bullets}` });
    if (isCancel(ok)) throw new TargetSelectionCancelledError();
    if (ok === true) return values;
    initialValues = values;
  }
}

interface ResolveParams {
  entries: TargetEntry[];
  message: string;
  noun: string;
  onMissing: () => CdkLocalError;
}

function ensureCanPrompt(onMissing: () => CdkLocalError): void {
  if (isInteractive()) return;
  throw onMissing();
}

function ensureHasCandidates(count: number, noun: string): void {
  if (count > 0) return;
  throw new InteractiveTtyRequiredError(
    `No ${noun} found in this CDK app to choose from. Run \`${getEmbedConfig().cliName} list\` to see what is available.`
  );
}

export async function resolveSingleTarget(
  provided: string | undefined,
  params: ResolveParams
): Promise<string> {
  if (provided) return provided;
  ensureCanPrompt(params.onMissing);
  ensureHasCandidates(params.entries.length, params.noun);
  return pickOneTarget(params.message, params.entries);
}

export async function resolveMultiTarget(
  provided: string[],
  params: ResolveParams
): Promise<string[]> {
  if (provided.length > 0) return provided;
  ensureCanPrompt(params.onMissing);
  ensureHasCandidates(params.entries.length, params.noun);
  return pickManyTargets(params.message, params.entries);
}

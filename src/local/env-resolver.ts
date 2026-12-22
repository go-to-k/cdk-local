import { readFileSync, statSync } from 'node:fs';
import * as path from 'node:path';
import { displayIdent } from '../utils/ident-display.js';
import { defineOwnKey } from '../utils/own-keys.js';

const pipeTexts = new Map<string, string>();

/**
 * Pipes (FIFO, /dev/stdin, process substitution) can be read only once, so their text is cached;
 * regular files are re-read for --watch.
 */
export function readEnvVarsFileText(filePath: string): string {
  return expandEnvVarsReferences(readRawEnvVarsFileText(filePath));
}

function readRawEnvVarsFileText(filePath: string): string {
  // Descriptor paths are read once even for a regular file: reopening shares the offset, so a
  // second read is empty.
  let regular = !/^\/(?:dev|proc)\//.test(path.resolve(filePath));
  try {
    regular &&= statSync(filePath).isFile();
  } catch {
    // `readFileSync` below reports the missing / unreadable path.
  }
  if (regular) return readFileSync(filePath, 'utf-8');
  const kept = pipeTexts.get(filePath);
  if (kept !== undefined) return kept;
  const text = readFileSync(filePath, 'utf-8');
  pipeTexts.set(filePath, text);
  return text;
}

/**
 * These values are usually credentials; the docker runner must keep these keys off the `docker
 * run` argv.
 */
const expandedKeys = new Set<string>();

export function envVarsExpandedKeys(): ReadonlySet<string> {
  return expandedKeys;
}

const ENV_REFERENCE = /\$(\$?)\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** Errors must never include a value: values are often credentials and the message reaches CI logs. */
export function expandEnvVarsReferences(text: string): string {
  if (!text.includes('${')) return text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  if (!isPlainObject(parsed)) return text;
  let changed = false;
  for (const [entryKey, entry] of Object.entries(parsed)) {
    if (!isPlainObject(entry)) continue;
    for (const [varName, value] of Object.entries(entry)) {
      if (typeof value !== 'string') continue;
      let referenced = false;
      const expanded = value.replace(ENV_REFERENCE, (_match, escape: string, name: string) => {
        if (escape) return `\${${name}}`;
        referenced = true;
        // hasOwnProperty: inherited members such as process.env.toString are not variables.
        const resolved = Object.prototype.hasOwnProperty.call(process.env, name)
          ? process.env[name]
          : undefined;
        if (resolved === undefined) {
          throw new Error(
            `${displayIdent(entryKey)}.${displayIdent(varName)} references the environment ` +
              `variable ${name}, which is not set. Set ${name} in the environment, or write ` +
              `$\${${name}} for the literal text \${${name}}.`
          );
        }
        return resolved;
      });
      if (referenced) expandedKeys.add(varName);
      if (expanded !== value) {
        defineOwnKey(entry, varName, expanded);
        changed = true;
      }
    }
  }
  return changed ? JSON.stringify(parsed) : text;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function resetEnvVarsFileTextsForTest(): void {
  pipeTexts.clear();
  expandedKeys.clear();
}

export interface EnvResolutionResult {
  resolved: Record<string, string>;
  unresolved: string[];
}

export interface EnvOverrideFile {
  Parameters?: Record<string, string | null>;
  [logicalIdOrDisplayPath: string]: Record<string, string | null> | undefined;
}

export function resolveEnvVars(
  logicalId: string,
  displayPath: string | undefined,
  templateEnv: Record<string, unknown> | undefined,
  overrides?: EnvOverrideFile
): EnvResolutionResult {
  const resolved: Record<string, string> = {};
  const unresolved: string[] = [];

  if (templateEnv) {
    for (const [key, value] of Object.entries(templateEnv)) {
      if (isLiteralEnvValue(value)) {
        // Own-key write: a variable named __proto__ would otherwise hit the prototype setter and
        // vanish.
        defineOwnKey(resolved, key, String(value));
      } else {
        unresolved.push(key);
      }
    }
  }

  if (overrides) {
    applyEnvOverrideMap(resolved, overrides.Parameters);
    // Later keys win (SAM). The path prefix match must stay in sync with
    // resolveCdkPathToLogicalIds.
    for (const [key, val] of Object.entries(overrides)) {
      if (key === 'Parameters') continue;
      if (!val || typeof val !== 'object') continue;
      if (key === logicalId) {
        applyEnvOverrideMap(resolved, val);
        continue;
      }
      if (displayPath && (displayPath === key || displayPath.startsWith(`${key}/`))) {
        applyEnvOverrideMap(resolved, val);
      }
    }
  }

  return { resolved, unresolved };
}

export function applyEnvOverrideMap(
  acc: Record<string, string>,
  map: Record<string, string | null> | undefined
): void {
  if (!map) return;
  for (const [key, value] of Object.entries(map)) {
    if (value === null) {
      delete acc[key];
    } else if (
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'boolean'
    ) {
      defineOwnKey(acc, key, String(value));
    }
  }
}

function isLiteralEnvValue(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

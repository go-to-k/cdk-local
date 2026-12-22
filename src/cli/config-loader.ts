import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { getLogger } from '../utils/logger.js';
import { getEmbedConfig } from '../local/embed-config.js';

interface CdkJson {
  app?: string;
  watch?: { include?: string | string[]; exclude?: string | string[] };
}

function loadCdkJson(): CdkJson | null {
  const filePath = resolve(process.cwd(), 'cdk.json');
  if (!existsSync(filePath)) {
    return null;
  }

  try {
    const content = readFileSync(filePath, 'utf-8');
    return JSON.parse(content) as CdkJson;
  } catch (error) {
    getLogger().warn(
      `Failed to parse ${filePath}: ${error instanceof Error ? error.message : String(error)}`
    );
    return null;
  }
}

function normalizeGlobList(value: string | string[] | undefined): string[] {
  const arr = typeof value === 'string' ? [value] : Array.isArray(value) ? value : [];
  return arr.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0);
}

/** toolkit-lib's Toolkit.fromCdkApp does not read cdk.json's `app`, so resolve it here. */
export function resolveApp(cliApp?: string): string | undefined {
  if (cliApp) return cliApp;

  const envApp = process.env[`${getEmbedConfig().envPrefix}_APP`];
  if (envApp) return envApp;

  return loadCdkJson()?.app ?? undefined;
}

export interface CdkWatchConfig {
  include: string[];
  exclude: string[];
}

export function resolveWatchConfig(): CdkWatchConfig {
  const watch = loadCdkJson()?.watch;
  const include = normalizeGlobList(watch?.include);
  return {
    // An empty `include` would match nothing and never reload, so fall back to `**`.
    include: include.length > 0 ? include : ['**'],
    exclude: normalizeGlobList(watch?.exclude),
  };
}

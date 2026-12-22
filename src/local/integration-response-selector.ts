import { displayIdent } from '../utils/ident-display.js';
import { VtlEvaluationError } from './vtl-engine.js';
import { getEmbedConfig } from './embed-config.js';

export interface IntegrationResponseEntry {
  StatusCode: string;
  SelectionPattern?: string;
  ResponseParameters?: Record<string, string>;
  ResponseTemplates?: Record<string, string>;
  ContentHandling?: string;
}

export interface SelectedIntegrationResponse {
  entry: IntegrationResponseEntry | null;
  statusCode: number;
}

export function selectIntegrationResponse(
  entries: IntegrationResponseEntry[] | undefined,
  matchTarget: string,
  fallbackStatusCode = 200
): SelectedIntegrationResponse {
  if (!entries || entries.length === 0) {
    return { entry: null, statusCode: fallbackStatusCode };
  }
  const defaultEntry = entries.find(
    (e) => e.SelectionPattern === undefined || e.SelectionPattern === ''
  );

  // AWS anchors SelectionPattern as ^...$ and matches it on success as well as error.
  for (const entry of entries) {
    if (entry.SelectionPattern === undefined || entry.SelectionPattern === '') continue;
    try {
      const re = new RegExp(`^${entry.SelectionPattern}$`);
      if (re.test(matchTarget)) {
        return { entry, statusCode: parseStatus(entry.StatusCode, fallbackStatusCode) };
      }
    } catch {
      // Skip an entry with an invalid regex instead of throwing, so a template typo does not make
      // the whole route unusable.
    }
  }

  const entry = defaultEntry ?? null;
  return {
    entry,
    statusCode:
      entry !== null ? parseStatus(entry.StatusCode, fallbackStatusCode) : fallbackStatusCode,
  };
}

export function tryParseStatus(raw: unknown): number | undefined {
  if (typeof raw === 'number') {
    if (Number.isInteger(raw) && raw >= 100 && raw < 600) return raw;
    return undefined;
  }
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed)) return undefined;
  if (parsed < 100 || parsed >= 600) return undefined;
  return parsed;
}

function parseStatus(raw: unknown, fallback: number): number {
  return tryParseStatus(raw) ?? fallback;
}

/**
 * Header names are lowercased so overlays replace the dispatcher's lowercase defaults instead of
 * duplicating them.
 */
export function evaluateResponseParameters(
  responseParameters: Record<string, string> | undefined,
  opts: { onUnsupported?: (key: string, value: string, reason: string) => void } = {}
): Record<string, string> {
  if (!responseParameters) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(responseParameters)) {
    const headerMatch = /^method\.response\.header\.(.+)$/.exec(key);
    if (!headerMatch) {
      opts.onUnsupported?.(
        key,
        value,
        `Only method.response.header.<name> keys are supported on REST v1 ResponseParameters; ${getEmbedConfig().productName} cannot map ${key}.`
      );
      continue;
    }
    const headerName = headerMatch[1]!.toLowerCase();
    if (typeof value !== 'string') {
      opts.onUnsupported?.(key, String(value), `non-string ResponseParameter value`);
      continue;
    }
    if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
      out[headerName] = value.slice(1, -1);
      continue;
    }
    opts.onUnsupported?.(
      key,
      value,
      `ResponseParameter value ${displayIdent(value)} is a mapping expression (integration.response.* / context.*) which ${getEmbedConfig().cliName} start-api does not emulate. Only single-quoted literals are honored.`
    );
  }
  return out;
}

export function pickResponseTemplate(
  responseTemplates: Record<string, string> | undefined,
  accept: string | undefined
): { template: string; contentType: string } | undefined {
  if (!responseTemplates) return undefined;
  const entries = Object.entries(responseTemplates);
  if (entries.length === 0) return undefined;

  if (accept) {
    const acceptTypes = accept
      .split(',')
      .map((s) => s.split(';')[0]!.trim())
      .filter(Boolean);
    for (const acceptType of acceptTypes) {
      for (const [ct, template] of entries) {
        if (ct === acceptType) return { template, contentType: ct };
      }
    }
  }

  const jsonEntry = responseTemplates['application/json'];
  if (jsonEntry !== undefined) return { template: jsonEntry, contentType: 'application/json' };
  const first = entries[0]!;
  return { template: first[1], contentType: first[0] };
}

export { VtlEvaluationError };

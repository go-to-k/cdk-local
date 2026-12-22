import { stringifyValue } from '../utils/stringify.js';

export interface RequestParameterContext {
  headers: Readonly<Record<string, string>>;
  queryString: Readonly<Record<string, string>>;
  pathParameters: Readonly<Record<string, string>>;
  requestPath: string;
  body: string;
  context: Readonly<Record<string, string>>;
  stageVariables: Readonly<Record<string, string>>;
  authorizer?: Readonly<Record<string, unknown>>;
}

export type ResolveParametersOutcome =
  | { kind: 'ok'; resolved: Record<string, string> }
  | { kind: 'error'; reason: string };

export function resolveServiceIntegrationParameters(
  parameters: Readonly<Record<string, unknown>>,
  ctx: RequestParameterContext
): ResolveParametersOutcome {
  const resolved: Record<string, string> = {};
  for (const [key, rawValue] of Object.entries(parameters)) {
    if (typeof rawValue !== 'string') {
      return {
        kind: 'error',
        reason: `RequestParameters[${JSON.stringify(key)}] must be a string (got ${typeof rawValue}: ${stringifyValue(
          rawValue
        )}).`,
      };
    }
    try {
      resolved[key] = resolveSelectionExpression(rawValue, ctx);
    } catch (err) {
      return {
        kind: 'error',
        reason: `RequestParameters[${JSON.stringify(key)}]: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  return { kind: 'ok', resolved };
}

export function resolveSelectionExpression(input: string, ctx: RequestParameterContext): string {
  if (input.startsWith('$') && !input.includes('${')) {
    const resolved = resolveSingleReference(input, ctx);
    if (resolved !== undefined) return resolved;
    return input;
  }

  if (input.includes('${')) {
    return interpolate(input, ctx);
  }

  return input;
}

function interpolate(input: string, ctx: RequestParameterContext): string {
  let out = '';
  let i = 0;
  while (i < input.length) {
    const next = input.indexOf('${', i);
    if (next === -1) {
      out += input.slice(i);
      break;
    }
    out += input.slice(i, next);
    const end = input.indexOf('}', next + 2);
    if (end === -1) {
      throw new Error(`unclosed '\${...}' interpolation in selection expression`);
    }
    const inner = input.slice(next + 2, end);
    const resolved = resolveSingleReference('$' + inner, ctx);
    out += resolved ?? '';
    i = end + 1;
  }
  return out;
}

/**
 * undefined: unrecognized form (caller keeps the literal). "": recognized but absent, as API
 * Gateway does.
 */
function resolveSingleReference(ref: string, ctx: RequestParameterContext): string | undefined {
  if (ref === '$request.body') return ctx.body;
  if (ref === '$request.path') return ctx.requestPath;

  if (ref.startsWith('$request.body.')) {
    const path = ref.substring('$request.body.'.length);
    return resolveBodyJsonPath(ctx.body, path);
  }
  if (ref.startsWith('$request.header.')) {
    const name = ref.substring('$request.header.'.length).toLowerCase();
    return ctx.headers[name] ?? '';
  }
  if (ref.startsWith('$request.querystring.')) {
    const key = ref.substring('$request.querystring.'.length);
    return ctx.queryString[key] ?? '';
  }
  if (ref.startsWith('$request.path.')) {
    const key = ref.substring('$request.path.'.length);
    return ctx.pathParameters[key] ?? '';
  }
  if (ref.startsWith('$context.')) {
    const key = ref.substring('$context.'.length);
    if (key === 'authorizer' || key.startsWith('authorizer.')) {
      if (!ctx.authorizer) return '';
      if (key === 'authorizer') {
        return JSON.stringify(ctx.authorizer);
      }
      return resolveAuthorizerPath(ctx.authorizer, key.substring('authorizer.'.length));
    }
    return ctx.context[key] ?? '';
  }
  if (ref.startsWith('$stageVariables.')) {
    const key = ref.substring('$stageVariables.'.length);
    return ctx.stageVariables[key] ?? '';
  }
  return undefined;
}

function resolveBodyJsonPath(body: string, path: string): string {
  // A leading dot means `..`: the caller's prefix strip consumed the first one.
  if (path.startsWith('.') || path.includes('..') || path.includes('?(')) return '';
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return '';
  }
  const segments = path.split(/\.|\[(\d+)\]/).filter((s) => s !== undefined && s !== '');
  let cursor: unknown = parsed;
  for (const seg of segments) {
    if (cursor === null || cursor === undefined) return '';
    if (typeof cursor !== 'object') return '';
    if (Array.isArray(cursor)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx)) return '';
      cursor = cursor[idx];
    } else {
      cursor = (cursor as Record<string, unknown>)[seg];
    }
  }
  if (cursor === undefined || cursor === null) return '';
  if (typeof cursor === 'string') return cursor;
  return JSON.stringify(cursor);
}

function resolveAuthorizerPath(
  authorizer: Readonly<Record<string, unknown>>,
  path: string
): string {
  if (path === '') return '';
  const segments = path.split(/\.|\[(\d+)\]/).filter((s) => s !== undefined && s !== '');
  let cursor: unknown = authorizer;
  for (const seg of segments) {
    if (cursor === null || cursor === undefined) return '';
    if (typeof cursor !== 'object') return '';
    if (Array.isArray(cursor)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx)) return '';
      cursor = cursor[idx];
    } else {
      cursor = (cursor as Record<string, unknown>)[seg];
    }
  }
  if (cursor === undefined || cursor === null) return '';
  if (typeof cursor === 'string') return cursor;
  return JSON.stringify(cursor);
}

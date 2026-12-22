import { displayUntrustedValue } from '../utils/assembly-path.js';
import { getEmbedConfig } from './embed-config.js';

export interface VtlContext {
  input: VtlInput;
  context: VtlRequestContext;
  util: VtlUtil;
  inputRoot?: unknown;
}

export interface VtlInput {
  body: string;
  jsonBody: unknown;
  headers: Record<string, string>;
  querystring: Record<string, string>;
  path: Record<string, string>;
}

export interface VtlRequestContext {
  requestId: string;
  httpMethod: string;
  resourcePath: string;
  stage: string;
  identity: {
    sourceIp: string;
    userAgent: string;
  };
}

export interface VtlUtil {
  escapeJavaScript(input: unknown): string;
  base64Encode(input: unknown): string;
  base64Decode(input: unknown): string;
  urlEncode(input: unknown): string;
  urlDecode(input: unknown): string;
  parseJson(input: unknown): unknown;
}

export class VtlEvaluationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VtlEvaluationError';
    Object.setPrototypeOf(this, VtlEvaluationError.prototype);
  }
}

export function buildDefaultUtil(): VtlUtil {
  const coerce = (v: unknown): string => {
    if (v == null) return '';
    if (typeof v === 'string') return v;
    if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') {
      return String(v);
    }
    try {
      // `?? ''` is required: JSON.stringify returns undefined, without throwing, for functions and
      // symbols.
      return JSON.stringify(v) ?? '';
    } catch {
      return '';
    }
  };
  return {
    escapeJavaScript(input) {
      // API Gateway does not escape forward slash here.
      return coerce(input)
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/'/g, "\\'")
        .replace(/\n/g, '\\n')
        .replace(/\r/g, '\\r')
        .replace(/\t/g, '\\t');
    },
    base64Encode(input) {
      return Buffer.from(coerce(input), 'utf-8').toString('base64');
    },
    base64Decode(input) {
      return Buffer.from(coerce(input), 'base64').toString('utf-8');
    },
    urlEncode(input) {
      return encodeURIComponent(coerce(input));
    },
    urlDecode(input) {
      try {
        return decodeURIComponent(coerce(input));
      } catch {
        return coerce(input);
      }
    },
    parseJson(input) {
      const s = coerce(input);
      try {
        return JSON.parse(s);
      } catch (err) {
        // Never include the parser's message: V8 quotes the input (often a request body with
        // passwords), and it reaches the 502 response.
        const kind = err instanceof Error ? err.name : 'unknown';
        throw new VtlEvaluationError(
          `$util.parseJson: the argument is not valid JSON (${kind}; argument length ${s.length}). ` +
            'The parser detail is withheld because it would echo a prefix of the parsed input, ' +
            'which for a start-api request template can be the incoming HTTP request body.'
        );
      }
    },
  };
}

export function evaluateVtl(template: string | undefined, ctx: VtlContext): string {
  if (template === undefined || template.length === 0) return '';
  const evaluator = new VtlEvaluator(ctx);
  return evaluator.evaluate(template);
}

class VtlEvaluator {
  private readonly ctx: VtlContext;
  private readonly scopes: Array<Map<string, unknown>>;
  private readonly output: string[] = [];

  constructor(ctx: VtlContext) {
    this.ctx = ctx;
    this.scopes = [new Map()];
  }

  evaluate(template: string): string {
    this.renderBlock(template);
    return this.output.join('');
  }

  private renderBlock(block: string): void {
    let i = 0;
    while (i < block.length) {
      const ch = block[i];
      if (ch === '#' && this.isDirectiveStart(block, i)) {
        i = this.handleDirective(block, i);
        continue;
      }
      if (ch === '$') {
        const consumed = this.handleVariable(block, i);
        if (consumed > 0) {
          i += consumed;
          continue;
        }
      }
      if (ch === '\\' && i + 1 < block.length && block[i + 1] === '$') {
        this.output.push('$');
        i += 2;
        continue;
      }
      this.output.push(ch ?? '');
      i++;
    }
  }

  private isDirectiveStart(block: string, i: number): boolean {
    if (i + 1 >= block.length) return false;
    const next = block[i + 1];
    if (next === '#') return true;
    return next !== undefined && /[a-zA-Z]/.test(next);
  }

  private handleDirective(block: string, start: number): number {
    if (block[start + 1] === '#') {
      const eol = block.indexOf('\n', start);
      return eol === -1 ? block.length : eol + 1;
    }

    const directiveMatch = /^#([a-zA-Z]+)/.exec(block.slice(start));
    if (!directiveMatch) {
      this.output.push('#');
      return start + 1;
    }
    const name = directiveMatch[1]!;
    const afterDirective = start + 1 + name.length;

    switch (name) {
      case 'set':
        return this.handleSetDirective(block, afterDirective);
      case 'if':
        return this.handleIfDirective(block, afterDirective);
      case 'foreach':
        return this.handleForeachDirective(block, afterDirective);
      case 'else':
      case 'elseif':
      case 'end':
        throw new VtlEvaluationError(`Unexpected #${name} outside of a #if / #foreach block`);
      default:
        throw new VtlEvaluationError(
          `Unsupported VTL directive #${name} (${getEmbedConfig().cliName} start-api supports #set / #if / #elseif / #else / #foreach / #end / ##)`
        );
    }
  }

  private handleSetDirective(block: string, after: number): number {
    const { args, end } = this.readParenArgs(block, after);
    const eq = args.indexOf('=');
    if (eq === -1) {
      throw new VtlEvaluationError(`#set requires '=': got #set(${displayUntrustedValue(args)})`);
    }
    const left = args.slice(0, eq).trim();
    const right = args.slice(eq + 1).trim();
    if (!left.startsWith('$')) {
      throw new VtlEvaluationError(
        `#set left side must be a $var reference (got ${displayUntrustedValue(left)})`
      );
    }
    const varName = left.slice(1).replace(/^\{/, '').replace(/\}$/, '');
    const value = this.evaluateExpression(right);
    this.scopes[this.scopes.length - 1]!.set(varName, value);
    return this.skipDirectiveTrailingNewline(block, end);
  }

  private handleIfDirective(block: string, after: number): number {
    const { args: condExpr, end } = this.readParenArgs(block, after);
    let rendered = false;
    let renderedAny = false;

    const branches: Array<{ condition: string | null; bodyStart: number; bodyEnd: number }> = [
      {
        condition: condExpr,
        bodyStart: this.skipDirectiveTrailingNewline(block, end),
        bodyEnd: -1,
      },
    ];
    let cursor = branches[0]!.bodyStart;
    let depth = 1;
    while (cursor < block.length && depth > 0) {
      if (block[cursor] !== '#') {
        cursor++;
        continue;
      }
      const m = /^#([a-zA-Z]+)/.exec(block.slice(cursor));
      if (!m) {
        cursor++;
        continue;
      }
      const tag = m[1]!;
      const tagAfter = cursor + 1 + tag.length;
      if (tag === 'if' || tag === 'foreach') {
        depth++;
        cursor = tagAfter;
        continue;
      }
      if (tag === 'end') {
        depth--;
        if (depth === 0) {
          branches[branches.length - 1]!.bodyEnd = cursor;
          const endIdx = this.skipDirectiveTrailingNewline(block, tagAfter);
          for (const branch of branches) {
            if (rendered) break;
            const truthy: boolean =
              branch.condition === null ? !renderedAny : this.evaluateCondition(branch.condition);
            if (truthy) {
              this.renderBlock(block.slice(branch.bodyStart, branch.bodyEnd));
              rendered = true;
            }
            renderedAny = renderedAny || truthy;
          }
          return endIdx;
        }
        cursor = tagAfter;
        continue;
      }
      if (depth === 1 && (tag === 'elseif' || tag === 'else')) {
        branches[branches.length - 1]!.bodyEnd = cursor;
        if (tag === 'elseif') {
          const { args, end: elseifEnd } = this.readParenArgs(block, tagAfter);
          branches.push({
            condition: args,
            bodyStart: this.skipDirectiveTrailingNewline(block, elseifEnd),
            bodyEnd: -1,
          });
          cursor = branches[branches.length - 1]!.bodyStart;
        } else {
          branches.push({
            condition: null,
            bodyStart: this.skipDirectiveTrailingNewline(block, tagAfter),
            bodyEnd: -1,
          });
          cursor = branches[branches.length - 1]!.bodyStart;
        }
        continue;
      }
      cursor = tagAfter;
    }
    throw new VtlEvaluationError('#if without matching #end');
  }

  private handleForeachDirective(block: string, after: number): number {
    const { args, end } = this.readParenArgs(block, after);
    const m = /^\s*\$([a-zA-Z_][a-zA-Z_0-9]*)\s+in\s+(.+)$/.exec(args);
    if (!m) {
      throw new VtlEvaluationError(`Invalid #foreach syntax: ${args}`);
    }
    const varName = m[1]!;
    const listExpr = m[2]!;
    const listValue = this.evaluateExpression(listExpr);

    let depth = 1;
    let cursor = this.skipDirectiveTrailingNewline(block, end);
    const bodyStart = cursor;
    while (cursor < block.length && depth > 0) {
      if (block[cursor] !== '#') {
        cursor++;
        continue;
      }
      const tm = /^#([a-zA-Z]+)/.exec(block.slice(cursor));
      if (!tm) {
        cursor++;
        continue;
      }
      const tag = tm[1]!;
      if (tag === 'if' || tag === 'foreach') {
        depth++;
        cursor += 1 + tag.length;
        continue;
      }
      if (tag === 'end') {
        depth--;
        if (depth === 0) {
          const bodyEnd = cursor;
          const endIdx = this.skipDirectiveTrailingNewline(block, cursor + 1 + tag.length);

          const items = this.coerceToIterable(listValue);
          for (const item of items) {
            this.scopes.push(new Map([[varName, item]]));
            try {
              this.renderBlock(block.slice(bodyStart, bodyEnd));
            } finally {
              this.scopes.pop();
            }
          }
          return endIdx;
        }
      }
      cursor += 1 + tag.length;
    }
    throw new VtlEvaluationError('#foreach without matching #end');
  }

  private coerceToIterable(value: unknown): unknown[] {
    if (Array.isArray(value)) return value;
    if (value && typeof value === 'object') return Object.values(value as Record<string, unknown>);
    if (value == null) return [];
    return [value];
  }

  private skipDirectiveTrailingNewline(block: string, after: number): number {
    let i = after;
    while (i < block.length && (block[i] === ' ' || block[i] === '\t')) i++;
    if (block[i] === '\r') i++;
    if (block[i] === '\n') i++;
    return i;
  }

  private readParenArgs(block: string, after: number): { args: string; end: number } {
    let i = after;
    while (i < block.length && (block[i] === ' ' || block[i] === '\t')) i++;
    if (block[i] !== '(') {
      throw new VtlEvaluationError(`Expected '(' after directive at offset ${after}`);
    }
    i++;
    let depth = 1;
    const start = i;
    let inString: '"' | "'" | null = null;
    while (i < block.length && depth > 0) {
      const c = block[i];
      if (inString) {
        if (c === '\\' && i + 1 < block.length) {
          i += 2;
          continue;
        }
        if (c === inString) inString = null;
        i++;
        continue;
      }
      if (c === '"' || c === "'") {
        inString = c;
        i++;
        continue;
      }
      if (c === '(') depth++;
      else if (c === ')') depth--;
      if (depth === 0) break;
      i++;
    }
    if (depth !== 0) {
      throw new VtlEvaluationError(`Unterminated parenthesised argument at offset ${after}`);
    }
    return { args: block.slice(start, i), end: i + 1 };
  }

  private handleVariable(block: string, start: number): number {
    const m = /^\$(\{[^}]+\}|[a-zA-Z_][a-zA-Z_0-9]*(?:\.[a-zA-Z_][a-zA-Z_0-9]*)*)/.exec(
      block.slice(start)
    );
    if (!m) return 0;
    const ref = m[1]!;
    const refStr = ref.startsWith('{') ? ref.slice(1, -1) : ref;
    let consumed = m[0].length;

    let value = this.resolveReference(refStr);
    let pos = start + consumed;
    while (pos < block.length) {
      if (block[pos] === '(') {
        const { args, end } = this.readParenArgs(block, pos);
        value = this.callValueAsMethod(value, args, refStr);
        consumed = end - start;
        pos = end;
        if (pos < block.length && block[pos] === '.') {
          const tailMatch = /^\.([a-zA-Z_][a-zA-Z_0-9]*)/.exec(block.slice(pos));
          if (tailMatch) {
            const field = tailMatch[1]!;
            value = lookupField(value, field);
            consumed += tailMatch[0].length;
            pos += tailMatch[0].length;
            continue;
          }
        }
        break;
      }
      break;
    }

    this.output.push(this.stringifyForOutput(value));
    return consumed;
  }

  private resolveReference(path: string): unknown {
    const parts = path.split('.');
    const first = parts[0]!;
    const rest = parts.slice(1);
    let base: unknown;
    if (first === 'input') base = this.ctx.input;
    else if (first === 'context') base = this.ctx.context;
    else if (first === 'util') base = this.ctx.util;
    else if (first === 'inputRoot') base = this.ctx.inputRoot;
    else {
      let found = false;
      for (let i = this.scopes.length - 1; i >= 0; i--) {
        const scope = this.scopes[i]!;
        if (scope.has(first)) {
          base = scope.get(first);
          found = true;
          break;
        }
      }
      if (!found) {
        return null;
      }
    }
    return rest.reduce<unknown>((acc, seg) => lookupField(acc, seg), base);
  }

  private callValueAsMethod(value: unknown, argsRaw: string, refPath: string): unknown {
    if (typeof value !== 'function') {
      throw new VtlEvaluationError(
        `Reference '$${refPath}' is not callable (got ${typeof value}). ${getEmbedConfig().productName} supports calling $input / $util / $context method-style references only.`
      );
    }
    const args = this.parseArgList(argsRaw);
    const fn = value as (...a: unknown[]) => unknown;
    return fn(...args);
  }

  private parseArgList(raw: string): unknown[] {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return [];
    const parts: string[] = [];
    let depth = 0;
    let inString: '"' | "'" | null = null;
    let start = 0;
    for (let i = 0; i < trimmed.length; i++) {
      const c = trimmed[i]!;
      if (inString) {
        if (c === '\\' && i + 1 < trimmed.length) {
          i++;
          continue;
        }
        if (c === inString) inString = null;
        continue;
      }
      if (c === '"' || c === "'") {
        inString = c;
        continue;
      }
      if (c === '(' || c === '[') depth++;
      else if (c === ')' || c === ']') depth--;
      else if (c === ',' && depth === 0) {
        parts.push(trimmed.slice(start, i));
        start = i + 1;
      }
    }
    parts.push(trimmed.slice(start));
    return parts.map((p) => this.evaluateExpression(p.trim()));
  }

  private evaluateExpression(expr: string): unknown {
    const trimmed = expr.trim();
    if (trimmed.length === 0) return null;

    if (trimmed === 'true') return true;
    if (trimmed === 'false') return false;
    if (trimmed === 'null') return null;

    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ) {
      return this.unescapeStringLiteral(trimmed.slice(1, -1));
    }

    if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
      return Number(trimmed);
    }

    if (trimmed.startsWith('$')) {
      const refMatch = /^\$(\{[^}]+\}|[a-zA-Z_][a-zA-Z_0-9]*(?:\.[a-zA-Z_][a-zA-Z_0-9]*)*)$/.exec(
        trimmed
      );
      if (refMatch) {
        const refStr = refMatch[1]!;
        const refPath = refStr.startsWith('{') ? refStr.slice(1, -1) : refStr;
        return this.resolveReference(refPath);
      }
      const callMatch = /^\$([a-zA-Z_][a-zA-Z_0-9]*(?:\.[a-zA-Z_][a-zA-Z_0-9]*)*)\((.*)\)$/.exec(
        trimmed
      );
      if (callMatch) {
        const refPath = callMatch[1]!;
        const argsRaw = callMatch[2]!;
        const value = this.resolveReference(refPath);
        return this.callValueAsMethod(value, argsRaw, refPath);
      }
    }
    throw new VtlEvaluationError(
      `Could not evaluate VTL sub-expression: ${displayUntrustedValue(trimmed)}`
    );
  }

  private unescapeStringLiteral(s: string): string {
    return s
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t')
      .replace(/\\\\/g, '\\')
      .replace(/\\"/g, '"')
      .replace(/\\'/g, "'");
  }

  private evaluateCondition(expr: string): boolean {
    const trimmed = expr.trim();
    const orParts = splitTopLevel(trimmed, '||');
    if (orParts.length > 1) {
      return orParts.some((p) => this.evaluateCondition(p));
    }
    const andParts = splitTopLevel(trimmed, '&&');
    if (andParts.length > 1) {
      return andParts.every((p) => this.evaluateCondition(p));
    }
    if (trimmed.startsWith('!')) {
      return !this.evaluateCondition(trimmed.slice(1).trim());
    }
    if (trimmed.startsWith('(') && trimmed.endsWith(')')) {
      return this.evaluateCondition(trimmed.slice(1, -1));
    }
    for (const op of ['==', '!=', '<=', '>=', '<', '>'] as const) {
      const parts = splitTopLevel(trimmed, op);
      if (parts.length === 2) {
        const lhs = this.evaluateExpression(parts[0]!);
        const rhs = this.evaluateExpression(parts[1]!);
        return compareValues(lhs, rhs, op);
      }
    }
    const value = this.evaluateExpression(trimmed);
    return isTruthy(value);
  }

  private stringifyForOutput(value: unknown): string {
    if (value === null || value === undefined) return '';
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    return JSON.stringify(value);
  }
}

function lookupField(obj: unknown, field: string): unknown {
  if (obj == null) return null;
  if (typeof obj === 'object') {
    const rec = obj as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(rec, field)) return rec[field];
    return null;
  }
  return null;
}

function splitTopLevel(s: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let inString: '"' | "'" | null = null;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (inString) {
      if (c === '\\' && i + 1 < s.length) {
        i++;
        continue;
      }
      if (c === inString) inString = null;
      continue;
    }
    if (c === '"' || c === "'") {
      inString = c;
      continue;
    }
    if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth--;
    else if (depth === 0 && s.startsWith(sep, i)) {
      out.push(s.slice(start, i));
      start = i + sep.length;
      i += sep.length - 1;
    }
  }
  out.push(s.slice(start));
  return out;
}

function compareValues(
  lhs: unknown,
  rhs: unknown,
  op: '==' | '!=' | '<' | '<=' | '>' | '>='
): boolean {
  if (op === '==') return looseEqual(lhs, rhs);
  if (op === '!=') return !looseEqual(lhs, rhs);
  const a = typeof lhs === 'number' ? lhs : Number(lhs);
  const b = typeof rhs === 'number' ? rhs : Number(rhs);
  if (Number.isFinite(a) && Number.isFinite(b)) {
    switch (op) {
      case '<':
        return a < b;
      case '<=':
        return a <= b;
      case '>':
        return a > b;
      case '>=':
        return a >= b;
    }
  }
  const sa = String(lhs);
  const sb = String(rhs);
  switch (op) {
    case '<':
      return sa < sb;
    case '<=':
      return sa <= sb;
    case '>':
      return sa > sb;
    case '>=':
      return sa >= sb;
  }
}

/** Velocity equality, not JS `==`: null equals undefined; cross-type pairs compare as strings. */
function looseEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null || b == null) return a == null && b == null;
  if (typeof a === typeof b) {
    if (typeof a === 'object') return JSON.stringify(a) === JSON.stringify(b);
    return false;
  }
  return safeStringify(a) === safeStringify(b);
}

function safeStringify(v: unknown): string {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  try {
    return JSON.stringify(v) ?? '';
  } catch {
    return '';
  }
}

function isTruthy(v: unknown): boolean {
  if (v == null) return false;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') return v.length > 0;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === 'object') return Object.keys(v as object).length > 0;
  return true;
}

export function buildVtlInput(
  body: string,
  headers: Record<string, string>,
  querystring: Record<string, string>,
  pathParams: Record<string, string>
): VtlInput {
  let jsonBodyCache: unknown;
  let jsonBodyParsed = false;
  let jsonBodyParseError = false;
  function lazyJson(opts?: { throwOnParseError?: boolean }): unknown {
    if (!jsonBodyParsed) {
      jsonBodyParsed = true;
      if (body.length === 0) {
        jsonBodyCache = null;
      } else {
        try {
          jsonBodyCache = JSON.parse(body);
        } catch {
          jsonBodyCache = null;
          jsonBodyParseError = true;
        }
      }
    }
    if (jsonBodyParseError && opts?.throwOnParseError) {
      // Only $input.json throws on a non-JSON body; $input.path deliberately yields null.
      throw new VtlEvaluationError(
        '$input.json(...) cannot be evaluated: request body is not valid JSON. ' +
          'On AWS API Gateway this surface returns HTTP 400 with {"message":"Invalid JSON request body"}; ' +
          'use $input.body or $input.path(...) when the upstream may emit non-JSON content.'
      );
    }
    return jsonBodyCache;
  }
  function jsonFn(...args: unknown[]): string {
    const expr = args.length > 0 ? String(args[0]) : '$';
    const val = applyJsonPath(lazyJson({ throwOnParseError: true }), expr);
    return JSON.stringify(val ?? null);
  }
  function pathFn(...args: unknown[]): unknown {
    const expr = args.length > 0 ? String(args[0]) : '$';
    return applyJsonPath(lazyJson(), expr);
  }
  function paramsFn(...args: unknown[]): unknown {
    if (args.length === 0) {
      return { header: headers, querystring, path: pathParams };
    }
    const arg = String(args[0]);
    if (arg === 'header') return headers;
    if (arg === 'querystring') return querystring;
    if (arg === 'path') return pathParams;
    if (Object.prototype.hasOwnProperty.call(pathParams, arg)) return pathParams[arg];
    if (Object.prototype.hasOwnProperty.call(querystring, arg)) return querystring[arg];
    if (Object.prototype.hasOwnProperty.call(headers, arg)) return headers[arg];
    const lowerArg = arg.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === lowerArg) return v;
    }
    return null;
  }
  return {
    body,
    get jsonBody() {
      return lazyJson();
    },
    headers,
    querystring,
    path: pathParams,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ...({ json: jsonFn, path: pathFn, params: paramsFn } as any),
  } as VtlInput;
}

/**
 * Errors quoting `expr` in the 502 body is deliberate: it is one path expression, returned to the
 * caller.
 */
export function applyJsonPath(root: unknown, expr: string): unknown {
  const trimmed = expr.trim();
  if (trimmed === '$' || trimmed.length === 0) return root;
  if (!trimmed.startsWith('$')) {
    throw new VtlEvaluationError(
      `JSONPath must start with '$': got ${displayUntrustedValue(trimmed)}`
    );
  }
  let cursor: unknown = root;
  let i = 1;
  while (i < trimmed.length) {
    const c = trimmed[i]!;
    if (c === '.') {
      i++;
      const m = /^[a-zA-Z_][a-zA-Z_0-9]*/.exec(trimmed.slice(i));
      if (!m) {
        throw new VtlEvaluationError(
          `Unsupported JSONPath syntax at position ${i}: ${displayUntrustedValue(trimmed)} (${getEmbedConfig().productName} supports $, $.field, $.field.sub, $.array[index] only).`
        );
      }
      cursor = lookupField(cursor, m[0]);
      i += m[0].length;
      continue;
    }
    if (c === '[') {
      const close = trimmed.indexOf(']', i);
      if (close === -1) {
        throw new VtlEvaluationError(
          `Unterminated [ in JSONPath: ${displayUntrustedValue(trimmed)}`
        );
      }
      const inside = trimmed.slice(i + 1, close).trim();
      if (/^-?\d+$/.test(inside)) {
        const idx = Number(inside);
        if (Array.isArray(cursor)) {
          cursor = (cursor as unknown[])[idx];
        } else {
          cursor = null;
        }
      } else if (
        (inside.startsWith('"') && inside.endsWith('"')) ||
        (inside.startsWith("'") && inside.endsWith("'"))
      ) {
        cursor = lookupField(cursor, inside.slice(1, -1));
      } else {
        throw new VtlEvaluationError(
          `Unsupported JSONPath bracket expression: ${displayUntrustedValue(inside)} (${getEmbedConfig().productName} supports integer indices and quoted string keys only).`
        );
      }
      i = close + 1;
      continue;
    }
    throw new VtlEvaluationError(
      `Unexpected character in JSONPath at position ${i}: ${displayUntrustedValue(trimmed)}`
    );
  }
  return cursor;
}

export function buildVtlRequestContext(args: {
  requestId: string;
  httpMethod: string;
  resourcePath: string;
  stage: string;
  sourceIp: string;
  userAgent: string;
}): VtlRequestContext {
  return {
    requestId: args.requestId,
    httpMethod: args.httpMethod,
    resourcePath: args.resourcePath,
    stage: args.stage,
    identity: {
      sourceIp: args.sourceIp,
      userAgent: args.userAgent,
    },
  };
}

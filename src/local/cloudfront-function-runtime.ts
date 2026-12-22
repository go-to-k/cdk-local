import * as nodeBuffer from 'node:buffer';
import * as nodeCrypto from 'node:crypto';
import * as nodeQuerystring from 'node:querystring';
import * as vm from 'node:vm';
import { createUnboundCloudFrontModule, type CloudFrontModule } from './cloudfront-kvs.js';
import { displayIdent } from '../utils/ident-display.js';

function cloudFrontRuntimeRequire(name: string): unknown {
  if (name === 'crypto') return nodeCrypto;
  if (name === 'querystring') return nodeQuerystring;
  if (name === 'buffer') return nodeBuffer;
  throw new Error(
    `Cannot find module '${name}'. CloudFront Functions only provides the 'crypto', ` +
      "'querystring', and 'buffer' built-in modules."
  );
}

function cloudFrontRuntimeGlobals(): Record<string, unknown> {
  return {
    Buffer,
    atob,
    btoa,
    TextEncoder,
    TextDecoder,
    require: cloudFrontRuntimeRequire,
  };
}

const FUNCTION_TIMEOUT_MS = 5000;

/**
 * The vm context is for runtime fidelity, not a security boundary: host objects are reachable from
 * it.
 */

export interface CfValue {
  value: string;
  multiValue?: Array<{ value: string }>;
}

export interface CfRequest {
  method: string;
  uri: string;
  querystring: Record<string, CfValue>;
  headers: Record<string, CfValue>;
  cookies: Record<string, CfValue>;
}

export interface CfResponse {
  statusCode: number;
  statusDescription?: string;
  headers: Record<string, CfValue>;
  cookies?: Record<string, CfValue>;
  body?: string | { encoding?: 'text' | 'base64'; data?: string };
}

export interface CfViewerRequestEvent {
  version: '1.0';
  context: {
    distributionDomainName: string;
    distributionId: string;
    eventType: string;
    requestId: string;
  };
  viewer: { ip: string };
  request: CfRequest;
}

export interface CfViewerResponseEvent extends CfViewerRequestEvent {
  response: CfResponse;
}

export interface CloudFrontKvsAssociation {
  arnValue: unknown;
  kvsLogicalId?: string;
}

export interface CompiledCloudFrontFunction {
  logicalId: string;
  runtime: string;
  script: vm.Script;
  cloudfrontBindingName?: string;
  kvsAssociations?: CloudFrontKvsAssociation[];
  cloudfrontModule?: CloudFrontModule;
}

const EVENT_GLOBAL = '__cfEvent';

const CLOUDFRONT_IMPORT_RE = /^[ \t]*import\s+(\w+)\s+from\s+['"]cloudfront['"]\s*;?[ \t]*$/m;

/**
 * Blank the matched import line rather than delete it, so error line numbers still match the
 * source.
 */
export function stripCloudFrontImport(code: string): { code: string; bindingName?: string } {
  const match = CLOUDFRONT_IMPORT_RE.exec(code);
  if (!match) return { code };
  return { code: code.replace(CLOUDFRONT_IMPORT_RE, ''), bindingName: match[1]! };
}

export function compileCloudFrontFunction(
  logicalId: string,
  code: string,
  runtime: string
): CompiledCloudFrontFunction {
  const { code: source, bindingName } = stripCloudFrontImport(code);
  let script: vm.Script;
  try {
    // Call handler inside the script so runInContext's timeout covers its synchronous run, not
    // just its definition.
    script = new vm.Script(`${source}\n;handler(${EVENT_GLOBAL})`, {
      filename: `cloudfront-function-${logicalId}.js`,
    });
  } catch (err) {
    throw new Error(
      `CloudFront Function ${displayIdent(logicalId)} failed to compile: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  let hasHandler: unknown;
  try {
    const probeGlobals: Record<string, unknown> = { console, ...cloudFrontRuntimeGlobals() };
    if (bindingName) probeGlobals[bindingName] = createUnboundCloudFrontModule(logicalId);
    const probeContext = vm.createContext(probeGlobals);
    hasHandler = new vm.Script(`${source}\n;typeof handler === 'function'`).runInContext(
      probeContext,
      { timeout: FUNCTION_TIMEOUT_MS }
    );
  } catch (err) {
    throw new Error(
      `CloudFront Function ${displayIdent(logicalId)} failed to compile: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (hasHandler !== true) {
    throw new Error(
      `CloudFront Function ${displayIdent(logicalId)} does not declare a 'handler' function. ` +
        'A CloudFront Function must export `function handler(event) { ... }`.'
    );
  }
  return {
    logicalId,
    runtime,
    script,
    ...(bindingName !== undefined && { cloudfrontBindingName: bindingName }),
  };
}

export async function invokeCloudFrontFunction(
  fn: CompiledCloudFrontFunction,
  event: CfViewerRequestEvent | CfViewerResponseEvent
): Promise<unknown> {
  const sandbox: Record<string, unknown> = {
    console,
    ...cloudFrontRuntimeGlobals(),
    [EVENT_GLOBAL]: event,
  };
  if (fn.cloudfrontBindingName) {
    sandbox[fn.cloudfrontBindingName] =
      fn.cloudfrontModule ?? createUnboundCloudFrontModule(fn.logicalId);
  }
  const context = vm.createContext(sandbox);
  let result: unknown;
  try {
    result = fn.script.runInContext(context, { timeout: FUNCTION_TIMEOUT_MS });
  } catch (err) {
    throw new Error(
      `CloudFront Function ${displayIdent(fn.logicalId)} threw at request time: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  try {
    return result instanceof Promise ? await result : result;
  } catch (err) {
    throw new Error(
      `CloudFront Function ${displayIdent(fn.logicalId)} threw at request time: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

export type ViewerRequestOutcome =
  | { kind: 'continue'; request: CfRequest }
  | { kind: 'response'; response: CfResponse };

export async function runViewerRequest(
  fn: CompiledCloudFrontFunction,
  event: CfViewerRequestEvent
): Promise<ViewerRequestOutcome> {
  const result = await invokeCloudFrontFunction(fn, event);
  if (result && typeof result === 'object') {
    const obj = result as Record<string, unknown>;
    if ('statusCode' in obj) {
      return { kind: 'response', response: coerceResponse(obj) };
    }
    return { kind: 'continue', request: coerceRequest(obj, event.request) };
  }
  return { kind: 'continue', request: event.request };
}

export async function runViewerResponse(
  fn: CompiledCloudFrontFunction,
  event: CfViewerResponseEvent
): Promise<CfResponse> {
  const result = await invokeCloudFrontFunction(fn, event);
  if (result && typeof result === 'object') {
    return coerceResponse(result as Record<string, unknown>, event.response);
  }
  return event.response;
}

function coerceRequest(obj: Record<string, unknown>, fallback: CfRequest): CfRequest {
  return {
    method: typeof obj['method'] === 'string' ? (obj['method'] as string) : fallback.method,
    uri: typeof obj['uri'] === 'string' ? (obj['uri'] as string) : fallback.uri,
    querystring: coerceValueMap(obj['querystring']) ?? fallback.querystring,
    headers: coerceValueMap(obj['headers']) ?? fallback.headers,
    cookies: coerceValueMap(obj['cookies']) ?? fallback.cookies,
  };
}

function coerceResponse(obj: Record<string, unknown>, fallback?: CfResponse): CfResponse {
  const statusCode =
    typeof obj['statusCode'] === 'number'
      ? (obj['statusCode'] as number)
      : (fallback?.statusCode ?? 200);
  const res: CfResponse = {
    statusCode,
    headers: coerceValueMap(obj['headers']) ?? fallback?.headers ?? {},
  };
  const desc = obj['statusDescription'] ?? fallback?.statusDescription;
  if (typeof desc === 'string') res.statusDescription = desc;
  const cookies = coerceValueMap(obj['cookies']);
  if (cookies) res.cookies = cookies;
  const body = obj['body'];
  if (typeof body === 'string' || (body && typeof body === 'object')) {
    res.body = body as NonNullable<CfResponse['body']>;
  } else if (fallback?.body !== undefined) {
    res.body = fallback.body;
  }
  return res;
}

function coerceValueMap(value: unknown): Record<string, CfValue> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, CfValue> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v && typeof v === 'object' && 'value' in (v as Record<string, unknown>)) {
      const cv = v as { value: unknown; multiValue?: unknown };
      const entry: CfValue = { value: scalarToString(cv.value) };
      if (Array.isArray(cv.multiValue)) {
        entry.multiValue = cv.multiValue
          .filter((m): m is { value: unknown } => Boolean(m) && typeof m === 'object')
          .map((m) => ({ value: scalarToString((m as { value: unknown }).value) }));
      }
      out[k] = entry;
    } else if (typeof v === 'string') {
      out[k] = { value: v };
    }
  }
  return out;
}

function scalarToString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

export function buildViewerRequestEvent(input: {
  method: string;
  uri: string;
  querystring: string;
  headers: NodeJS.Dict<string | string[]>;
  ip: string;
  distributionId: string;
  domainName: string;
  requestId: string;
}): CfViewerRequestEvent {
  return {
    version: '1.0',
    context: {
      distributionDomainName: input.domainName,
      distributionId: input.distributionId,
      eventType: 'viewer-request',
      requestId: input.requestId,
    },
    viewer: { ip: input.ip },
    request: {
      method: input.method.toUpperCase(),
      uri: input.uri,
      querystring: parseQueryStringToCf(input.querystring),
      headers: headersToCf(input.headers),
      cookies: cookiesFromHeaders(input.headers),
    },
  };
}

export function buildViewerResponseEvent(
  requestEvent: CfViewerRequestEvent,
  response: {
    statusCode: number;
    statusDescription?: string;
    headers: NodeJS.Dict<string | string[]>;
  }
): CfViewerResponseEvent {
  return {
    ...requestEvent,
    context: { ...requestEvent.context, eventType: 'viewer-response' },
    response: {
      statusCode: response.statusCode,
      ...(response.statusDescription !== undefined && {
        statusDescription: response.statusDescription,
      }),
      headers: headersToCf(response.headers),
    },
  };
}

export function serializeCfQueryString(qs: Record<string, CfValue>): string {
  const parts: string[] = [];
  for (const [key, val] of Object.entries(qs)) {
    const values =
      val.multiValue && val.multiValue.length > 0 ? val.multiValue : [{ value: val.value }];
    for (const v of values) {
      parts.push(
        v.value === ''
          ? encodeURIComponent(key)
          : `${encodeURIComponent(key)}=${encodeURIComponent(v.value)}`
      );
    }
  }
  return parts.join('&');
}

function parseQueryStringToCf(raw: string): Record<string, CfValue> {
  const out: Record<string, CfValue> = {};
  if (!raw) return out;
  for (const pair of raw.split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const key = decodePart(eq === -1 ? pair : pair.slice(0, eq));
    const value = eq === -1 ? '' : decodePart(pair.slice(eq + 1));
    addCfValue(out, key, value);
  }
  return out;
}

function headersToCf(headers: NodeJS.Dict<string | string[]>): Record<string, CfValue> {
  const out: Record<string, CfValue> = {};
  for (const [name, raw] of Object.entries(headers)) {
    if (raw === undefined) continue;
    const lower = name.toLowerCase();
    if (Array.isArray(raw)) {
      for (const v of raw) addCfValue(out, lower, v);
    } else {
      addCfValue(out, lower, raw);
    }
  }
  return out;
}

function cookiesFromHeaders(headers: NodeJS.Dict<string | string[]>): Record<string, CfValue> {
  const out: Record<string, CfValue> = {};
  const raw = headers['cookie'] ?? headers['Cookie'];
  const list = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
  for (const header of list) {
    for (const pair of header.split(';')) {
      const trimmed = pair.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const name = trimmed.slice(0, eq).trim();
      const value = trimmed.slice(eq + 1).trim();
      addCfValue(out, name, value);
    }
  }
  return out;
}

function addCfValue(map: Record<string, CfValue>, key: string, value: string): void {
  const existing = map[key];
  if (existing === undefined) {
    map[key] = { value };
    return;
  }
  if (!existing.multiValue) existing.multiValue = [{ value: existing.value }];
  existing.multiValue.push({ value });
}

function decodePart(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
}

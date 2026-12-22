import type { ContainerPool } from './container-pool.js';
import { invokeRie } from './rie-client.js';
import {
  evaluateResponseParameters,
  pickResponseTemplate,
  selectIntegrationResponse,
  tryParseStatus,
  type IntegrationResponseEntry,
} from './integration-response-selector.js';
import {
  buildDefaultUtil,
  buildVtlInput,
  buildVtlRequestContext,
  evaluateVtl,
  VtlEvaluationError,
  type VtlContext,
} from './vtl-engine.js';
import { displayIdent } from '../utils/ident-display.js';
import { getLogger } from '../utils/logger.js';
import { getEmbedConfig } from './embed-config.js';

export interface RestV1IntegrationRequest {
  method: string;
  matchedPath: string;
  pathParameters: Record<string, string>;
  querystring: Record<string, string>;
  headers: Record<string, string>;
  body: Buffer;
  sourceIp: string;
  userAgent: string;
  stage: string;
  resourcePath: string;
  requestId: string;
}

export interface RestV1IntegrationOutcome {
  statusCode: number;
  headers: Record<string, string>;
  body: string | Buffer;
}

export interface RestV1DispatcherDeps {
  pool: Pick<ContainerPool, 'acquire' | 'release'>;
  rieTimeoutMs: number;
  fetch?: typeof globalThis.fetch;
}

export interface MockIntegrationConfig {
  kind: 'mock';
  requestTemplate: string | undefined;
  responses: IntegrationResponseEntry[];
}

export function dispatchMockIntegration(
  config: MockIntegrationConfig,
  req: RestV1IntegrationRequest
): RestV1IntegrationOutcome {
  const logger = getLogger().child('start-api');

  const ctx = buildVtlContextFromRequest(req, '');
  let pickedStatus: number | undefined;
  if (config.requestTemplate !== undefined && config.requestTemplate.trim().length > 0) {
    try {
      const rendered = evaluateVtl(config.requestTemplate, ctx);
      pickedStatus = extractStatusCodeFromRendered(rendered);
    } catch (err) {
      return vtlFailure('request', err, config.requestTemplate);
    }
  }

  let entry: IntegrationResponseEntry | null = null;
  if (pickedStatus !== undefined) {
    entry =
      config.responses.find((e) => tryParseStatus(e.StatusCode) === pickedStatus) ??
      defaultResponseEntry(config.responses);
  } else {
    entry = defaultResponseEntry(config.responses);
  }
  if (!entry) {
    return {
      statusCode: pickedStatus ?? 200,
      headers: { 'content-type': 'application/json' },
      body: '',
    };
  }

  const accept = req.headers['accept'];
  const picked = pickResponseTemplate(entry.ResponseTemplates, accept);
  const respCtx = buildVtlContextFromRequest(req, '', null);
  let body = '';
  let contentType = 'application/json';
  if (picked) {
    try {
      body = evaluateVtl(picked.template, respCtx);
    } catch (err) {
      return vtlFailure('response', err, picked.template);
    }
    contentType = picked.contentType;
  }

  const headers: Record<string, string> = { 'content-type': contentType };
  Object.assign(
    headers,
    evaluateResponseParameters(entry.ResponseParameters, {
      onUnsupported: (_k, _v, reason) => logger.warn(`MOCK response: ${reason}`),
    })
  );
  // AWS omits Content-Type on empty MOCK responses; one set explicitly by ResponseParameters must
  // survive.
  if (body === '' && headers['content-type'] === contentType) {
    delete headers['content-type'];
  }

  return {
    statusCode: tryParseStatus(entry.StatusCode) ?? 200,
    headers,
    body,
  };
}

export interface HttpProxyIntegrationConfig {
  kind: 'http-proxy';
  uri: string;
  integrationHttpMethod?: string;
  requestParameters?: Record<string, string>;
  responses: IntegrationResponseEntry[];
}

export async function dispatchHttpProxyIntegration(
  config: HttpProxyIntegrationConfig,
  req: RestV1IntegrationRequest,
  deps: RestV1DispatcherDeps
): Promise<RestV1IntegrationOutcome> {
  const url = substituteUriPlaceholders(config.uri, req);
  const method = config.integrationHttpMethod ?? req.method;

  const outHeaders: Record<string, string> = { ...req.headers };
  for (const drop of ['host', 'connection', 'content-length', 'transfer-encoding']) {
    delete outHeaders[drop];
  }
  applyRequestParameters(config.requestParameters, req, { headers: outHeaders });

  // proxy-audit: ignore: the EMULATED data path, not cdk-local's own AWS
  // egress — this stands in for API Gateway calling the user's backend, which
  // in the cloud never traverses the developer's forward proxy, and which
  // `warnSsrfRiskyUri` shows is commonly a private / loopback address here.
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const fetchInit: RequestInit = { method, headers: outHeaders };
  // Forward any body regardless of method: IntegrationHttpMethod can override the method, and AWS
  // forwards it.
  if (req.body.length > 0) {
    fetchInit.body = new Uint8Array(req.body);
  }
  let upstream: Response;
  try {
    upstream = await fetchImpl(url, fetchInit);
  } catch (err) {
    return {
      statusCode: 502,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        message: 'HTTP_PROXY upstream unreachable',
        url,
        reason: err instanceof Error ? err.message : String(err),
      }),
    };
  }

  const upstreamBody = Buffer.from(await upstream.arrayBuffer());
  const selected = selectIntegrationResponse(
    config.responses,
    String(upstream.status),
    upstream.status
  );

  const headers: Record<string, string> = {};
  upstream.headers.forEach((value, name) => {
    headers[name.toLowerCase()] = value;
  });
  // fetch already decoded the body, so the upstream content-encoding and content-length are wrong.
  delete headers['content-encoding'];
  delete headers['content-length'];
  const logger = getLogger().child('start-api');
  Object.assign(
    headers,
    evaluateResponseParameters(selected.entry?.ResponseParameters, {
      onUnsupported: (_k, _v, reason) => logger.warn(`HTTP_PROXY response: ${reason}`),
    })
  );

  return {
    statusCode: selected.entry ? selected.statusCode : upstream.status,
    headers,
    body: upstreamBody,
  };
}

export interface HttpIntegrationConfig {
  kind: 'http';
  uri: string;
  integrationHttpMethod?: string;
  requestParameters?: Record<string, string>;
  requestTemplates?: Record<string, string>;
  responses: IntegrationResponseEntry[];
}

export async function dispatchHttpIntegration(
  config: HttpIntegrationConfig,
  req: RestV1IntegrationRequest,
  deps: RestV1DispatcherDeps
): Promise<RestV1IntegrationOutcome> {
  const logger = getLogger().child('start-api');
  const url = substituteUriPlaceholders(config.uri, req);
  const method = config.integrationHttpMethod ?? req.method;

  const ctx = buildVtlContextFromRequest(req, req.body.toString('utf-8'));
  const reqTemplate = pickRequestTemplate(config.requestTemplates, req.headers['content-type']);
  let outBody: string | undefined;
  let outContentType = req.headers['content-type'] ?? 'application/json';
  if (reqTemplate) {
    try {
      outBody = evaluateVtl(reqTemplate.template, ctx);
    } catch (err) {
      return vtlFailure('request', err, reqTemplate.template);
    }
    outContentType = reqTemplate.contentType;
  } else {
    outBody = req.body.toString('utf-8');
  }

  const outHeaders: Record<string, string> = { ...req.headers, 'content-type': outContentType };
  for (const drop of ['host', 'connection', 'content-length', 'transfer-encoding']) {
    delete outHeaders[drop];
  }
  applyRequestParameters(config.requestParameters, req, { headers: outHeaders });

  // proxy-audit: ignore: the EMULATED data path, not cdk-local's own AWS
  // egress — this stands in for API Gateway calling the user's backend, which
  // in the cloud never traverses the developer's forward proxy, and which
  // `warnSsrfRiskyUri` shows is commonly a private / loopback address here.
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const fetchInit: RequestInit = { method, headers: outHeaders };
  if (outBody !== undefined && outBody.length > 0) {
    fetchInit.body = outBody;
  }
  let upstream: Response;
  try {
    upstream = await fetchImpl(url, fetchInit);
  } catch (err) {
    return {
      statusCode: 502,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        message: 'HTTP upstream unreachable',
        url,
        reason: err instanceof Error ? err.message : String(err),
      }),
    };
  }

  const upstreamContentType = upstream.headers.get('content-type') ?? 'application/octet-stream';
  const isUpstreamTextLike = isTextLikeContentType(upstreamContentType);
  let upstreamText: string | undefined;
  let upstreamBinary: Buffer | undefined;
  if (isUpstreamTextLike) {
    upstreamText = await upstream.text();
  } else {
    upstreamBinary = Buffer.from(await upstream.arrayBuffer());
  }

  const selected = selectIntegrationResponse(
    config.responses,
    String(upstream.status),
    upstream.status
  );

  let body: string | Buffer;
  let contentType = upstreamContentType;
  if (selected.entry) {
    const picked = pickResponseTemplate(selected.entry.ResponseTemplates, req.headers['accept']);
    if (picked) {
      if (upstreamText === undefined) {
        logger.warn(
          `HTTP response: ResponseTemplates set but upstream Content-Type ` +
            `'${upstreamContentType}' is binary; passing body through unchanged.`
        );
        body = upstreamBinary!;
      } else {
        const respCtx = buildVtlContextFromRequest(req, upstreamText, safeJsonParse(upstreamText));
        try {
          body = evaluateVtl(picked.template, respCtx);
        } catch (err) {
          return vtlFailure('response', err, picked.template);
        }
        contentType = picked.contentType;
      }
    } else {
      body = upstreamText ?? upstreamBinary!;
    }
  } else {
    body = upstreamText ?? upstreamBinary!;
  }

  const headers: Record<string, string> = { 'content-type': contentType };
  Object.assign(
    headers,
    evaluateResponseParameters(selected.entry?.ResponseParameters, {
      onUnsupported: (_k, _v, reason) => logger.warn(`HTTP response: ${reason}`),
    })
  );

  return {
    statusCode: selected.statusCode,
    headers,
    body,
  };
}

export interface AwsLambdaIntegrationConfig {
  kind: 'aws-lambda';
  lambdaLogicalId: string;
  requestTemplates?: Record<string, string>;
  responses: IntegrationResponseEntry[];
}

export async function dispatchAwsLambdaIntegration(
  config: AwsLambdaIntegrationConfig,
  req: RestV1IntegrationRequest,
  deps: RestV1DispatcherDeps
): Promise<RestV1IntegrationOutcome> {
  const logger = getLogger().child('start-api');

  const ctx = buildVtlContextFromRequest(req, req.body.toString('utf-8'));
  const template = pickRequestTemplate(config.requestTemplates, req.headers['content-type']);
  let eventPayload: unknown;
  if (template) {
    let rendered: string;
    try {
      rendered = evaluateVtl(template.template, ctx);
    } catch (err) {
      return vtlFailure('request', err, template.template);
    }
    try {
      eventPayload = JSON.parse(rendered);
    } catch {
      eventPayload = rendered;
    }
  } else {
    eventPayload = safeJsonParse(req.body.toString('utf-8')) ?? req.body.toString('utf-8');
  }

  let handle;
  try {
    handle = await deps.pool.acquire(config.lambdaLogicalId);
  } catch (err) {
    return {
      statusCode: 502,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        message: 'Failed to acquire RIE container for AWS Lambda non-proxy integration',
        reason: err instanceof Error ? err.message : String(err),
      }),
    };
  }

  try {
    let invokeOutcome;
    try {
      invokeOutcome = await invokeRie(
        handle.containerHost,
        handle.hostPort,
        eventPayload,
        deps.rieTimeoutMs
      );
    } catch (err) {
      return {
        statusCode: 502,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          message: 'AWS Lambda non-proxy invocation failed',
          reason: err instanceof Error ? err.message : String(err),
        }),
      };
    }

    const payload = invokeOutcome.payload;
    const isError =
      payload !== null &&
      typeof payload === 'object' &&
      'errorMessage' in (payload as Record<string, unknown>);
    const matchTarget = isError
      ? String((payload as Record<string, unknown>)['errorMessage'])
      : 'success';

    // 'success' is a sentinel unlikely to match any SelectionPattern, so success picks the default
    // entry.
    const selected = selectIntegrationResponse(config.responses, matchTarget, isError ? 500 : 200);

    const respCtx = buildVtlContextFromRequest(req, JSON.stringify(payload ?? null), payload);

    let body = '';
    let contentType = 'application/json';
    if (selected.entry) {
      const picked = pickResponseTemplate(selected.entry.ResponseTemplates, req.headers['accept']);
      if (picked) {
        try {
          body = evaluateVtl(picked.template, respCtx);
        } catch (err) {
          return vtlFailure('response', err, picked.template);
        }
        contentType = picked.contentType;
      } else {
        body = JSON.stringify(payload ?? null);
      }
    } else {
      body = JSON.stringify(payload ?? null);
    }

    const headers: Record<string, string> = { 'content-type': contentType };
    Object.assign(
      headers,
      evaluateResponseParameters(selected.entry?.ResponseParameters, {
        onUnsupported: (_k, _v, reason) => logger.warn(`AWS Lambda non-proxy response: ${reason}`),
      })
    );

    return {
      statusCode: selected.statusCode,
      headers,
      body,
    };
  } finally {
    deps.pool.release(handle);
  }
}

function buildVtlContextFromRequest(
  req: RestV1IntegrationRequest,
  body: string,
  inputRoot?: unknown
): VtlContext {
  const input = buildVtlInput(body, req.headers, req.querystring, req.pathParameters);
  const context = buildVtlRequestContext({
    requestId: req.requestId,
    httpMethod: req.method,
    resourcePath: req.resourcePath,
    stage: req.stage,
    sourceIp: req.sourceIp,
    userAgent: req.userAgent,
  });
  return {
    input,
    context,
    util: buildDefaultUtil(),
    ...(inputRoot !== undefined && { inputRoot }),
  };
}

function pickRequestTemplate(
  requestTemplates: Record<string, string> | undefined,
  contentType: string | undefined
): { template: string; contentType: string } | undefined {
  if (!requestTemplates) return undefined;
  const entries = Object.entries(requestTemplates);
  if (entries.length === 0) return undefined;
  if (contentType) {
    const primary = contentType.split(';')[0]!.trim();
    if (requestTemplates[primary] !== undefined) {
      return { template: requestTemplates[primary], contentType: primary };
    }
  }
  if (requestTemplates['application/json'] !== undefined) {
    return { template: requestTemplates['application/json'], contentType: 'application/json' };
  }
  const first = entries[0]!;
  return { template: first[1], contentType: first[0] };
}

function extractStatusCodeFromRendered(rendered: string): number | undefined {
  const logFallback = (reason: string): undefined => {
    // Logging the rendered request data at debug is deliberate: it is the diagnostic and holds no
    // resolved secrets.
    const truncated = rendered.length > 200 ? rendered.slice(0, 200) + '...' : rendered;
    getLogger()
      .child('start-api')
      .debug(
        `MOCK request template did not yield a statusCode selection driver (${reason}); falling back to the default IntegrationResponses[] entry. Rendered output: ${truncated}`
      );
    return undefined;
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(rendered);
  } catch {
    return logFallback('rendered output is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || !('statusCode' in parsed)) {
    return logFallback('rendered output has no statusCode field');
  }
  const val = (parsed as Record<string, unknown>)['statusCode'];
  if (typeof val === 'number') {
    if (Number.isInteger(val) && val >= 100 && val < 600) return val;
    return logFallback(`statusCode ${val} is out of HTTP range [100, 600)`);
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (trimmed === '') return logFallback('statusCode is empty / whitespace');
    const n = Number(trimmed);
    if (!Number.isInteger(n)) return logFallback(`statusCode '${val}' is not a valid integer`);
    if (n < 100 || n >= 600) return logFallback(`statusCode ${n} is out of HTTP range [100, 600)`);
    return n;
  }
  return logFallback(`statusCode has unexpected type '${typeof val}'`);
}

function defaultResponseEntry(
  entries: IntegrationResponseEntry[]
): IntegrationResponseEntry | null {
  return entries.find((e) => e.SelectionPattern === undefined || e.SelectionPattern === '') ?? null;
}

export function isTextLikeContentType(contentType: string): boolean {
  const primary = contentType.split(';')[0]!.trim().toLowerCase();
  if (primary.startsWith('text/')) return true;
  if (
    primary === 'application/json' ||
    primary === 'application/xml' ||
    primary === 'application/x-www-form-urlencoded' ||
    primary === 'application/javascript' ||
    primary === 'application/ld+json'
  ) {
    return true;
  }
  if (
    primary.startsWith('application/') &&
    (primary.endsWith('+json') || primary.endsWith('+xml'))
  ) {
    return true;
  }
  return false;
}

export function classifyInternalHost(host: string): string | undefined {
  const h = host.replace(/^\[|\]$/g, '');
  if (h === '169.254.169.254' || h === '[fd00:ec2::254]' || h === 'fd00:ec2::254') {
    return 'AWS IMDS (169.254.169.254) — credentials exfiltration risk';
  }
  if (/^127\.\d+\.\d+\.\d+$/.test(h)) return 'IPv4 loopback (127.0.0.0/8)';
  if (h === '::1') return 'IPv6 loopback (::1)';
  if (/^169\.254\.\d+\.\d+$/.test(h)) return 'IPv4 link-local (169.254.0.0/16)';
  if (/^fe[89ab][0-9a-f]?:/i.test(h)) return 'IPv6 link-local (fe80::/10)';
  if (/^10\.\d+\.\d+\.\d+$/.test(h)) return 'RFC1918 private (10.0.0.0/8)';
  if (/^192\.168\.\d+\.\d+$/.test(h)) return 'RFC1918 private (192.168.0.0/16)';
  const m = /^172\.(\d+)\.\d+\.\d+$/.exec(h);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) {
    return 'RFC1918 private (172.16.0.0/12)';
  }
  return undefined;
}

export function warnSsrfRiskyUri(
  uri: string,
  routeLabel: string,
  warn: (msg: string) => void
): void {
  let host: string;
  try {
    const sanitized = uri.replace(/\{[^/{}]+\}/g, 'x');
    host = new URL(sanitized).hostname;
  } catch {
    return;
  }
  const classification = classifyInternalHost(host);
  if (classification !== undefined) {
    warn(
      `Integration URI for ${routeLabel} points at ${host} — ${classification}. ` +
        `${getEmbedConfig().productName} does NOT block this; ensure the upstream is intentional.`
    );
  }
}

function safeJsonParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

function applyRequestParameters(
  requestParameters: Record<string, string> | undefined,
  req: RestV1IntegrationRequest,
  out: { headers: Record<string, string> }
): void {
  if (!requestParameters) return;
  const logger = getLogger().child('start-api');
  for (const [key, value] of Object.entries(requestParameters)) {
    const resolved = resolveRequestParameterValue(value, req);
    if (resolved === undefined) {
      logger.warn(
        `RequestParameter ${displayIdent(key)} value ${displayIdent(value)} is not a recognized mapping; skipping.`
      );
      continue;
    }
    const headerMatch = /^integration\.request\.header\.(.+)$/.exec(key);
    const queryMatch = /^integration\.request\.querystring\.(.+)$/.exec(key);
    const pathMatch = /^integration\.request\.path\.(.+)$/.exec(key);
    if (headerMatch) {
      out.headers[headerMatch[1]!.toLowerCase()] = resolved;
    } else if (queryMatch) {
      logger.warn(
        `RequestParameter ${displayIdent(key)} (querystring rewrite) is recognized but ${getEmbedConfig().productName} applies querystring rewrites only via URI placeholder substitution; ignoring.`
      );
    } else if (pathMatch) {
      logger.warn(
        `RequestParameter ${displayIdent(key)} (path rewrite) is recognized but ${getEmbedConfig().productName} substitutes path placeholders via {param} in the URI; ignoring.`
      );
    } else {
      logger.warn(`Unsupported RequestParameter key ${displayIdent(key)}; skipping.`);
    }
  }
}

/**
 * Headers are case-insensitive, query and path params case-sensitive (as AWS); keep in sync with
 * vtl-engine `$input.params`.
 */
function resolveRequestParameterValue(
  raw: string,
  req: RestV1IntegrationRequest
): string | undefined {
  if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) {
    return raw.slice(1, -1);
  }
  const headerMatch = /^method\.request\.header\.(.+)$/.exec(raw);
  if (headerMatch) return req.headers[headerMatch[1]!.toLowerCase()];
  const queryMatch = /^method\.request\.querystring\.(.+)$/.exec(raw);
  if (queryMatch) return req.querystring[queryMatch[1]!];
  const pathMatch = /^method\.request\.path\.(.+)$/.exec(raw);
  if (pathMatch) return req.pathParameters[pathMatch[1]!];
  return undefined;
}

export function substituteUriPlaceholders(uri: string, req: RestV1IntegrationRequest): string {
  return uri.replace(/\{([^/{}]+)\}/g, (_, name) => {
    const val = req.pathParameters[name];
    return val !== undefined ? encodeURIComponent(val) : '';
  });
}

function vtlFailure(
  direction: 'request' | 'response',
  err: unknown,
  template: string
): RestV1IntegrationOutcome {
  const reason =
    err instanceof VtlEvaluationError
      ? err.message
      : err instanceof Error
        ? err.message
        : String(err);
  const body = JSON.stringify({
    message: `VTL ${direction}-template evaluation failed`,
    reason,
    template: template.length > 200 ? template.slice(0, 200) + '...' : template,
  });
  return {
    statusCode: 502,
    headers: { 'content-type': 'application/json' },
    body,
  };
}

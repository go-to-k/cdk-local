import type { ServerResponse } from 'node:http';
import type { CloudFormationTemplate } from '../types/resource.js';

/** Explicit OPTIONS routes get no preflight interception: the user's Lambda owns them. */

export interface CorsConfig {
  AllowOrigins: string[];
  AllowMethods: string[];
  AllowHeaders: string[];
  ExposeHeaders: string[];
  MaxAge?: number;
  AllowCredentials?: boolean;
}

export function buildCorsConfigByApiId(template: CloudFormationTemplate): Map<string, CorsConfig> {
  const out = new Map<string, CorsConfig>();
  const resources = template.Resources ?? {};
  for (const [logicalId, resource] of Object.entries(resources)) {
    let raw: unknown;
    if (resource.Type === 'AWS::ApiGatewayV2::Api') {
      raw = (resource.Properties ?? {})['CorsConfiguration'];
    } else if (resource.Type === 'AWS::Lambda::Url') {
      raw = (resource.Properties ?? {})['Cors'];
    } else {
      continue;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const parsed = parseCorsConfiguration(raw as Record<string, unknown>);
    if (parsed) out.set(logicalId, parsed);
  }
  return out;
}

function parseCorsConfiguration(raw: Record<string, unknown>): CorsConfig | undefined {
  const allowOrigins = pickStringArray(raw['AllowOrigins']);
  const allowMethods = pickStringArray(raw['AllowMethods']);
  const allowHeaders = pickStringArray(raw['AllowHeaders']);
  const exposeHeaders = pickStringArray(raw['ExposeHeaders']);
  const maxAgeRaw = raw['MaxAge'];
  const allowCreds = raw['AllowCredentials'];

  if (
    allowOrigins.length === 0 &&
    allowMethods.length === 0 &&
    allowHeaders.length === 0 &&
    exposeHeaders.length === 0 &&
    maxAgeRaw === undefined &&
    allowCreds === undefined
  ) {
    return undefined;
  }

  const config: CorsConfig = {
    AllowOrigins: allowOrigins,
    AllowMethods: allowMethods,
    AllowHeaders: allowHeaders,
    ExposeHeaders: exposeHeaders,
  };
  if (typeof maxAgeRaw === 'number' && Number.isFinite(maxAgeRaw)) {
    config.MaxAge = Math.trunc(maxAgeRaw);
  }
  if (typeof allowCreds === 'boolean') {
    config.AllowCredentials = allowCreds;
  }
  return config;
}

function pickStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const v of value) if (typeof v === 'string') out.push(v);
  return out;
}

export function buildCorsConfigFromCloudFrontChain(
  template: CloudFormationTemplate
): Map<string, CorsConfig> {
  const out = new Map<string, CorsConfig>();
  const resources = template.Resources ?? {};
  for (const [, resource] of Object.entries(resources)) {
    if (resource.Type !== 'AWS::CloudFront::Distribution') continue;
    const distConfig = (resource.Properties ?? {})['DistributionConfig'];
    if (!distConfig || typeof distConfig !== 'object') continue;
    const dc = distConfig as Record<string, unknown>;

    const origins = Array.isArray(dc['Origins']) ? (dc['Origins'] as unknown[]) : [];
    for (const origin of origins) {
      if (!origin || typeof origin !== 'object') continue;
      const fnUrlLogicalId = pickFnUrlLogicalIdFromOriginDomainName(
        (origin as Record<string, unknown>)['DomainName']
      );
      if (!fnUrlLogicalId) continue;

      const cacheBehaviors: unknown[] = [
        dc['DefaultCacheBehavior'],
        ...(Array.isArray(dc['CacheBehaviors']) ? (dc['CacheBehaviors'] as unknown[]) : []),
      ];
      for (const behavior of cacheBehaviors) {
        if (!behavior || typeof behavior !== 'object') continue;
        const rhpId = pickRhpRefLogicalId(
          (behavior as Record<string, unknown>)['ResponseHeadersPolicyId']
        );
        if (!rhpId) continue;
        const rhpResource = resources[rhpId];
        if (!rhpResource || rhpResource.Type !== 'AWS::CloudFront::ResponseHeadersPolicy') continue;
        const rhpConfig = (rhpResource.Properties ?? {})['ResponseHeadersPolicyConfig'];
        if (!rhpConfig || typeof rhpConfig !== 'object') continue;
        const corsConfig = (rhpConfig as Record<string, unknown>)['CorsConfig'];
        if (!corsConfig || typeof corsConfig !== 'object' || Array.isArray(corsConfig)) continue;
        const parsed = parseCloudFrontCorsConfig(corsConfig as Record<string, unknown>);
        if (parsed) out.set(fnUrlLogicalId, parsed);
      }
    }
  }
  return out;
}

export function resolveResponseHeadersPolicyCors(
  template: CloudFormationTemplate,
  responseHeadersPolicyId: unknown
): CorsConfig | undefined {
  const rhpId = pickRhpRefLogicalId(responseHeadersPolicyId);
  if (!rhpId) return undefined;
  const rhpResource = (template.Resources ?? {})[rhpId];
  if (!rhpResource || rhpResource.Type !== 'AWS::CloudFront::ResponseHeadersPolicy') {
    return undefined;
  }
  const rhpConfig = (rhpResource.Properties ?? {})['ResponseHeadersPolicyConfig'];
  if (!rhpConfig || typeof rhpConfig !== 'object') return undefined;
  const corsConfig = (rhpConfig as Record<string, unknown>)['CorsConfig'];
  if (!corsConfig || typeof corsConfig !== 'object' || Array.isArray(corsConfig)) return undefined;
  return parseCloudFrontCorsConfig(corsConfig as Record<string, unknown>);
}

/**
 * OAC-fronted Function URLs are signed by CloudFront, not the client; OAC `SigningBehavior: never`
 * does not sign.
 */
export function isFunctionUrlOacFronted(
  template: CloudFormationTemplate,
  fnUrlLogicalId: string
): boolean {
  const resources = template.Resources ?? {};
  for (const [, resource] of Object.entries(resources)) {
    if (resource.Type !== 'AWS::CloudFront::Distribution') continue;
    const distConfig = (resource.Properties ?? {})['DistributionConfig'];
    if (!distConfig || typeof distConfig !== 'object') continue;
    const origins = Array.isArray((distConfig as Record<string, unknown>)['Origins'])
      ? ((distConfig as Record<string, unknown>)['Origins'] as unknown[])
      : [];
    for (const origin of origins) {
      if (!origin || typeof origin !== 'object') continue;
      const o = origin as Record<string, unknown>;
      if (pickFnUrlLogicalIdFromOriginDomainName(o['DomainName']) !== fnUrlLogicalId) continue;
      const oacRef = o['OriginAccessControlId'];
      if (oacRef === undefined || oacRef === '') continue;
      const oacLogicalId = pickOacRefLogicalId(oacRef);
      // An unresolvable OAC reference (imported literal id) still counts as fronted.
      if (!oacLogicalId) return true;
      const oac = resources[oacLogicalId];
      if (!oac || oac.Type !== 'AWS::CloudFront::OriginAccessControl') return true;
      const oacConfig = (oac.Properties ?? {})['OriginAccessControlConfig'];
      const signingBehavior =
        oacConfig && typeof oacConfig === 'object'
          ? (oacConfig as Record<string, unknown>)['SigningBehavior']
          : undefined;
      if (signingBehavior === 'never') continue;
      return true;
    }
  }
  return false;
}

function pickOacRefLogicalId(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const obj = value as Record<string, unknown>;
  const ref = obj['Ref'];
  if (typeof ref === 'string' && ref.length > 0) return ref;
  const getAtt = obj['Fn::GetAtt'];
  if (Array.isArray(getAtt) && getAtt.length === 2 && typeof getAtt[0] === 'string') {
    return getAtt[0];
  }
  return undefined;
}

function pickFnUrlLogicalIdFromOriginDomainName(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const outer = value as Record<string, unknown>;
  const sel = outer['Fn::Select'];
  if (!Array.isArray(sel) || sel.length !== 2 || sel[0] !== 2) return undefined;
  const split = sel[1];
  if (!split || typeof split !== 'object') return undefined;
  const splitArgs = (split as Record<string, unknown>)['Fn::Split'];
  if (!Array.isArray(splitArgs) || splitArgs.length !== 2 || splitArgs[0] !== '/') return undefined;
  const getAtt = splitArgs[1];
  if (!getAtt || typeof getAtt !== 'object') return undefined;
  const ga = (getAtt as Record<string, unknown>)['Fn::GetAtt'];
  if (
    !Array.isArray(ga) ||
    ga.length !== 2 ||
    typeof ga[0] !== 'string' ||
    ga[1] !== 'FunctionUrl'
  ) {
    return undefined;
  }
  return ga[0];
}

export function pickRhpRefLogicalId(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const ref = (value as Record<string, unknown>)['Ref'];
  if (typeof ref !== 'string' || ref.length === 0) return undefined;
  return ref;
}

export function parseCloudFrontCorsConfig(raw: Record<string, unknown>): CorsConfig | undefined {
  const allowOrigins = pickItemsStringArray(raw['AccessControlAllowOrigins']);
  const allowMethods = pickItemsStringArray(raw['AccessControlAllowMethods']);
  const allowHeaders = pickItemsStringArray(raw['AccessControlAllowHeaders']);
  const exposeHeaders = pickItemsStringArray(raw['AccessControlExposeHeaders']);
  const maxAgeRaw = raw['AccessControlMaxAgeSec'];
  const allowCreds = raw['AccessControlAllowCredentials'];

  if (
    allowOrigins.length === 0 &&
    allowMethods.length === 0 &&
    allowHeaders.length === 0 &&
    exposeHeaders.length === 0 &&
    maxAgeRaw === undefined &&
    allowCreds === undefined
  ) {
    return undefined;
  }

  const config: CorsConfig = {
    AllowOrigins: allowOrigins,
    AllowMethods: allowMethods,
    AllowHeaders: allowHeaders,
    ExposeHeaders: exposeHeaders,
  };
  if (typeof maxAgeRaw === 'number' && Number.isFinite(maxAgeRaw)) {
    config.MaxAge = Math.trunc(maxAgeRaw);
  }
  if (typeof allowCreds === 'boolean') {
    config.AllowCredentials = allowCreds;
  }
  return config;
}

function pickItemsStringArray(value: unknown): string[] {
  if (!value || typeof value !== 'object') return [];
  const items = (value as Record<string, unknown>)['Items'];
  return pickStringArray(items);
}

export interface PreflightResponse {
  statusCode: number;
  headers: Record<string, string>;
}

export function matchPreflight(
  req: { method: string; headers: Record<string, string[]> },
  config: CorsConfig
): PreflightResponse | null {
  if (req.method.toUpperCase() !== 'OPTIONS') return null;

  const headersLower: Record<string, string> = {};
  for (const [name, values] of Object.entries(req.headers)) {
    if (values.length === 0) continue;
    headersLower[name.toLowerCase()] = values.join(',');
  }

  const origin = headersLower['origin'];
  const requestedMethod = headersLower['access-control-request-method'];
  if (!origin || !requestedMethod) {
    return null;
  }

  const originMatch = matchOrigin(origin, config.AllowOrigins);
  if (!originMatch) return null;

  const methodMatch = matchToken(requestedMethod, config.AllowMethods);
  if (!methodMatch) return null;

  const requestedHeaders = headersLower['access-control-request-headers'] ?? '';
  if (!matchHeaderList(requestedHeaders, config.AllowHeaders)) return null;

  const responseHeaders: Record<string, string> = {
    'access-control-allow-origin': originMatch === '*' ? '*' : origin,
    'access-control-allow-methods': methodMatch === '*' ? requestedMethod : methodMatch,
  };
  if (requestedHeaders.length > 0) {
    responseHeaders['access-control-allow-headers'] = requestedHeaders;
  } else if (config.AllowHeaders.length > 0 && !config.AllowHeaders.includes('*')) {
    responseHeaders['access-control-allow-headers'] = config.AllowHeaders.join(',');
  }
  if (config.ExposeHeaders.length > 0) {
    responseHeaders['access-control-expose-headers'] = config.ExposeHeaders.join(',');
  }
  if (config.MaxAge !== undefined) {
    responseHeaders['access-control-max-age'] = String(config.MaxAge);
  }
  if (config.AllowCredentials === true) {
    // Browsers reject `Allow-Origin: *` with credentials, so echo the request Origin.
    responseHeaders['access-control-allow-origin'] = origin;
    responseHeaders['access-control-allow-credentials'] = 'true';
  }

  responseHeaders['vary'] = 'Origin';

  return { statusCode: 204, headers: responseHeaders };
}

export function applyCorsResponseHeaders(
  res: ServerResponse,
  apiLogicalId: string | undefined,
  corsConfigByApiId: Map<string, CorsConfig>,
  requestOrigin: string | undefined
): void {
  if (!apiLogicalId) return;
  const cors = corsConfigByApiId.get(apiLogicalId);
  if (!cors) return;
  applyCorsResponseHeadersFromConfig(res, cors, requestOrigin);
}

export function applyCorsResponseHeadersFromConfig(
  res: ServerResponse,
  cors: CorsConfig,
  requestOrigin: string | undefined
): void {
  if (!requestOrigin) return;
  const originMatch = matchOrigin(requestOrigin, cors.AllowOrigins);
  if (!originMatch) return;

  // `Allow-Origin: *` is invalid with `Allow-Credentials: true`, so echo the request Origin.
  const allowOrigin = originMatch === '*' && cors.AllowCredentials !== true ? '*' : requestOrigin;
  res.setHeader('Access-Control-Allow-Origin', allowOrigin);

  if (allowOrigin !== '*') {
    const existing = res.getHeader('Vary');
    const existingStr = Array.isArray(existing)
      ? existing.join(', ')
      : typeof existing === 'string'
        ? existing
        : '';
    if (existingStr.length > 0) {
      const tokens = existingStr.split(',').map((t) => t.trim());
      if (!tokens.some((t) => t.toLowerCase() === 'origin')) {
        res.setHeader('Vary', `${existingStr}, Origin`);
      }
    } else {
      res.setHeader('Vary', 'Origin');
    }
  }

  if (cors.AllowCredentials === true) {
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }
  if (cors.ExposeHeaders.length > 0) {
    res.setHeader('Access-Control-Expose-Headers', cors.ExposeHeaders.join(','));
  }
}

function matchOrigin(requestOrigin: string, allowOrigins: string[]): string | null {
  if (allowOrigins.length === 0) return null;
  if (allowOrigins.includes('*')) return '*';
  for (const allowed of allowOrigins) {
    if (allowed === requestOrigin) return allowed;
  }
  return null;
}

function matchToken(token: string, allowed: string[]): string | null {
  if (allowed.length === 0) return null;
  if (allowed.includes('*')) return '*';
  const lower = token.toLowerCase();
  for (const a of allowed) {
    if (a.toLowerCase() === lower) return a;
  }
  return null;
}

/** Empty entries in a non-empty list are rejected, matching AWS, unless `*` is allowed. */
function matchHeaderList(headerList: string, allowed: string[]): boolean {
  const trimmed = headerList.trim();
  if (trimmed.length === 0) return true;
  if (allowed.includes('*')) return true;
  if (allowed.length === 0) return false;
  const allowedLower = new Set(allowed.map((s) => s.toLowerCase()));
  for (const entry of trimmed.split(',')) {
    const e = entry.trim().toLowerCase();
    if (e.length === 0) return false;
    if (!allowedLower.has(e)) return false;
  }
  return true;
}

import type { CloudFormationTemplate } from '../types/resource.js';
import { pickRhpRefLogicalId } from './cors-handler.js';

export interface PolicyHeader {
  name: string;
  value: string;
  override: boolean;
}

export interface ResponseHeadersPolicyHeaders {
  /** Removal runs before `set`, so a header both removed and added is still sent. */
  remove: string[];
  set: PolicyHeader[];
  skipped: string[];
}

export interface HeaderWritable {
  hasHeader(name: string): boolean;
  setHeader(name: string, value: string): unknown;
  removeHeader(name: string): void;
}

export function resolveResponseHeadersPolicyHeaders(
  template: CloudFormationTemplate,
  responseHeadersPolicyId: unknown
): ResponseHeadersPolicyHeaders | undefined {
  const rhpId = pickRhpRefLogicalId(responseHeadersPolicyId);
  if (!rhpId) return undefined;
  const rhpResource = (template.Resources ?? {})[rhpId];
  if (!rhpResource || rhpResource.Type !== 'AWS::CloudFront::ResponseHeadersPolicy') {
    return undefined;
  }
  const rhpConfig = asRecord((rhpResource.Properties ?? {})['ResponseHeadersPolicyConfig']);
  if (!rhpConfig) return undefined;

  const skipped: string[] = [];
  const set = [
    ...parseSecurityHeaders(asRecord(rhpConfig['SecurityHeadersConfig']), skipped),
    ...parseCustomHeaders(asRecord(rhpConfig['CustomHeadersConfig']), skipped),
  ];
  const remove = parseRemoveHeaders(asRecord(rhpConfig['RemoveHeadersConfig']), skipped);
  if (set.length === 0 && remove.length === 0 && skipped.length === 0) return undefined;
  return { remove, set, skipped };
}

export function applyResponseHeadersPolicyHeaders(
  res: HeaderWritable,
  policy: ResponseHeadersPolicyHeaders,
  onInvalid?: (name: string, err: unknown) => void
): void {
  for (const name of policy.remove) res.removeHeader(name);
  for (const header of policy.set) {
    if (!header.override && res.hasHeader(header.name)) continue;
    try {
      res.setHeader(header.name, header.value);
    } catch (err) {
      onInvalid?.(header.name, err);
    }
  }
}

function parseSecurityHeaders(
  config: Record<string, unknown> | undefined,
  skipped: string[]
): PolicyHeader[] {
  if (!config) return [];
  const out: PolicyHeader[] = [];

  const hsts = asRecord(config['StrictTransportSecurity']);
  const maxAge = hsts ? toNumber(hsts['AccessControlMaxAgeSec']) : undefined;
  if (hsts && maxAge !== undefined) {
    let value = `max-age=${maxAge}`;
    if (toBool(hsts['IncludeSubdomains'])) value += '; includeSubDomains';
    if (toBool(hsts['Preload'])) value += '; preload';
    out.push({ name: 'strict-transport-security', value, override: toBool(hsts['Override']) });
  } else if (hsts) {
    skipped.push('strict-transport-security');
  }

  const csp = asRecord(config['ContentSecurityPolicy']);
  if (csp && typeof csp['ContentSecurityPolicy'] === 'string') {
    out.push({
      name: 'content-security-policy',
      value: csp['ContentSecurityPolicy'],
      override: toBool(csp['Override']),
    });
  } else if (csp) {
    skipped.push('content-security-policy');
  }

  const cto = asRecord(config['ContentTypeOptions']);
  if (cto) {
    out.push({
      name: 'x-content-type-options',
      value: 'nosniff',
      override: toBool(cto['Override']),
    });
  }

  const frame = asRecord(config['FrameOptions']);
  if (frame && typeof frame['FrameOption'] === 'string') {
    out.push({
      name: 'x-frame-options',
      value: frame['FrameOption'],
      override: toBool(frame['Override']),
    });
  } else if (frame) {
    skipped.push('x-frame-options');
  }

  const referrer = asRecord(config['ReferrerPolicy']);
  if (referrer && typeof referrer['ReferrerPolicy'] === 'string') {
    out.push({
      name: 'referrer-policy',
      value: referrer['ReferrerPolicy'],
      override: toBool(referrer['Override']),
    });
  } else if (referrer) {
    skipped.push('referrer-policy');
  }

  const xss = asRecord(config['XSSProtection']);
  const reportUri = xss?.['ReportUri'];
  if (xss && reportUri !== undefined && typeof reportUri !== 'string') {
    skipped.push('x-xss-protection');
  } else if (xss && xss['Protection'] !== undefined) {
    let value = toBool(xss['Protection']) ? '1' : '0';
    if (value === '1') {
      if (toBool(xss['ModeBlock'])) value += '; mode=block';
      else if (typeof xss['ReportUri'] === 'string' && xss['ReportUri'] !== '') {
        value += `; report=${xss['ReportUri']}`;
      }
    }
    out.push({ name: 'x-xss-protection', value, override: toBool(xss['Override']) });
  }

  return out;
}

function parseCustomHeaders(
  config: Record<string, unknown> | undefined,
  skipped: string[]
): PolicyHeader[] {
  const items = config?.['Items'];
  if (!Array.isArray(items)) return [];
  const out: PolicyHeader[] = [];
  for (const item of items) {
    const h = asRecord(item);
    if (!h || typeof h['Header'] !== 'string' || h['Header'] === '') {
      if (h && h['Header'] !== undefined) skipped.push('(unresolved custom header name)');
      continue;
    }
    // An absent Value is a valueless header; a non-literal one cannot be resolved.
    if (h['Value'] !== undefined && typeof h['Value'] !== 'string') {
      skipped.push(h['Header'].toLowerCase());
      continue;
    }
    out.push({
      name: h['Header'].toLowerCase(),
      value: typeof h['Value'] === 'string' ? h['Value'] : '',
      override: toBool(h['Override']),
    });
  }
  return out;
}

function parseRemoveHeaders(
  config: Record<string, unknown> | undefined,
  skipped: string[]
): string[] {
  const items = config?.['Items'];
  if (!Array.isArray(items)) return [];
  const out: string[] = [];
  for (const item of items) {
    const h = asRecord(item);
    if (h && typeof h['Header'] === 'string' && h['Header'] !== '') {
      out.push(h['Header'].toLowerCase());
    } else if (h && h['Header'] !== undefined) {
      skipped.push('(unresolved remove header name)');
    }
  }
  return out;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** CloudFormation booleans may arrive as `true` or `"true"`. */
function toBool(value: unknown): boolean {
  return value === true || value === 'true';
}

function toNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value);
  return undefined;
}

import type { ClientRequest, IncomingMessage } from 'node:http';
import { Agent as HttpAgent, request as httpRequest } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { rootCertificates } from 'node:tls';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import type { AwsCredentialIdentityProvider } from '@smithy/types';
import { Agent } from 'agent-base';
import type { AgentConnectOpts } from 'agent-base';
import { HttpProxyAgent } from 'http-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { getProxyForUrl } from 'proxy-from-env';
import { getLogger } from './logger.js';
import { formatAuthority } from './url-authority.js';
import { isLoopbackHost } from './loopback-host.js';
import { realAwsServicesForWorkload } from '../local/aws-emulator-mixed-mode.js';

export { isLoopbackHost };

/**
 * AWS SDK v3 and global fetch read no proxy env vars; every SDK client and AWS-bound fetch must go
 * through this module.
 */

const AGENT_OPTS = { keepAlive: true, maxSockets: 50 };

export function isProxyEnvConfigured(): boolean {
  return PROXY_ENV_VARIABLES.some((key) => Boolean(process.env[key]));
}

const PROXY_ENV_VARIABLES = [
  'https_proxy',
  'HTTPS_PROXY',
  'http_proxy',
  'HTTP_PROXY',
  'all_proxy',
  'ALL_PROXY',
] as const;

/**
 * getProxyForUrl prefixes the request scheme to values without `://`, so those are always
 * speakable.
 */
function isSpeakableProxyEnvValue(value: string): boolean {
  return !value.includes('://') || isSpeakableProxy(value.trim());
}

const AWS_ENDPOINT_PROBES = ['https://sts.amazonaws.com', 'http://sts.amazonaws.com'] as const;

function everySetProxyEnvValueIsUnspeakable(): boolean {
  const set = PROXY_ENV_VARIABLES.map((key) => process.env[key] ?? '').filter((v) => v !== '');
  return set.length > 0 && !set.some(isSpeakableProxyEnvValue);
}

const warnedProxySchemes = new Set<string>();

export function resetProxySchemeWarnings(): void {
  warnedProxySchemes.clear();
}

/**
 * Require `://`: matching a bare `x:` could log a proxy username. Length bound keeps the warning
 * small.
 */
function proxySchemeOf(proxyUrl: string): string {
  const match = /^([a-z][a-z0-9+.-]{0,31}):\/\//i.exec(proxyUrl);
  return match ? match[1]!.toLowerCase() : '(unrecognized)';
}

function isSpeakableProxy(proxyUrl: string): boolean {
  return /^https?:\/\//i.test(proxyUrl);
}

/**
 * Never log the proxy URL, only its scheme: it can carry user:password and `cdkl studio` serves
 * this output over HTTP.
 */
function warnUnspeakableProxy(proxyUrl: string): void {
  const scheme = proxySchemeOf(proxyUrl);
  if (warnedProxySchemes.has(scheme)) return;
  // A throwing logger must not break routing; record the scheme only after a successful emit.
  try {
    getLogger()
      .child('aws-proxy')
      .warn(
        `Unsupported proxy scheme "${scheme}" — cdk-local speaks HTTP CONNECT proxies ` +
          'only, so requests it would carry go DIRECT instead of through the proxy. Set ' +
          'HTTPS_PROXY / HTTP_PROXY / ALL_PROXY to an http:// or https:// proxy URL. ' +
          '(The proxy URL is withheld here: it can carry credentials.)'
      );
  } catch {
    return;
  }
  warnedProxySchemes.add(scheme);
}

/**
 * Fall back to DIRECT on a non-http(s) proxy, never throw: a failed JWKS read makes the verifier
 * accept every token.
 */
function resolveProxyForTarget(targetHref: string): string {
  // Trim first: getProxyForUrl returns `://` values verbatim, and isSpeakableProxy is anchored.
  const proxyUrl = getProxyForUrl(targetHref).trim();
  if (proxyUrl === '') return '';
  if (isSpeakableProxy(proxyUrl)) return proxyUrl;
  warnUnspeakableProxy(proxyUrl);
  return '';
}

/** NO_PROXY must be decided in connect(): https-proxy-agent ignores it. */
export class EnvRoutingProxyAgent extends Agent {
  private readonly proxyAgents = new Map<
    string,
    HttpProxyAgent<string> | HttpsProxyAgent<string>
  >();
  private readonly directHttpAgent = new HttpAgent(AGENT_OPTS);
  private readonly directHttpsAgent = new HttpsAgent(AGENT_OPTS);

  constructor() {
    super(AGENT_OPTS);
  }

  override connect(_req: ClientRequest, options: AgentConnectOpts): HttpAgent {
    const secure = options.secureEndpoint;
    const host = options.host ?? 'localhost';
    const port = options.port || (secure ? 443 : 80);
    const proxyUrl = resolveProxyForTarget(
      `${secure ? 'https' : 'http'}://${formatAuthority(host, port)}`
    );
    if (!proxyUrl) {
      return secure ? this.directHttpsAgent : this.directHttpAgent;
    }
    const key = `${secure ? 'https' : 'http'}|${proxyUrl}`;
    let agent = this.proxyAgents.get(key);
    if (!agent) {
      agent = secure
        ? new HttpsProxyAgent(proxyUrl, AGENT_OPTS)
        : new HttpProxyAgent(proxyUrl, AGENT_OPTS);
      this.proxyAgents.set(key, agent);
    }
    return agent;
  }

  override destroy(): void {
    for (const agent of this.proxyAgents.values()) agent.destroy();
    this.proxyAgents.clear();
    this.directHttpAgent.destroy();
    this.directHttpsAgent.destroy();
    super.destroy();
  }
}

/**
 * Spread first in client config. Never override `credentials` when this supplies `endpoint`: real
 * keys must not reach the emulator.
 */
export interface AwsProxyClientConfig {
  requestHandler?: NodeHttpHandler;
  credentials?: AwsCredentialIdentityProvider;
  endpoint?: string;
}

export interface AwsEndpointOverride {
  endpoint: string;
  caPem?: string;
  credentials?: { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
}

let endpointOverride: AwsEndpointOverride | undefined;

export function setAwsEndpointOverride(o: AwsEndpointOverride | undefined): void {
  endpointOverride = o;
}

export function getAwsEndpointOverride(): AwsEndpointOverride | undefined {
  return endpointOverride;
}

export interface AwsEmulatorServiceRouting {
  realServices: readonly string[];
  override: AwsEndpointOverride;
  envOverrides?: Readonly<Record<string, unknown>> | undefined;
}

export interface AwsEmulatorWorkload {
  logicalId?: string | undefined;
  cdkPath?: string | undefined;
  containerName?: string | undefined;
}

let serviceRouting:
  | {
      realServices: ReadonlySet<string>;
      override: AwsEndpointOverride;
      envOverrides: Readonly<Record<string, unknown>> | undefined;
    }
  | undefined;

export function normalizeAwsEndpointServiceId(serviceId: string): string {
  return serviceId.trim().replace(/ /g, '_').toUpperCase();
}

export function setAwsEmulatorServiceRouting(r: AwsEmulatorServiceRouting | undefined): void {
  serviceRouting = r
    ? {
        realServices: new Set(r.realServices.map(normalizeAwsEndpointServiceId)),
        override: r.override,
        envOverrides: r.envOverrides,
      }
    : undefined;
}

export function getAwsEmulatorServiceRouting(): AwsEmulatorServiceRouting | undefined {
  return serviceRouting
    ? {
        realServices: [...serviceRouting.realServices].sort(),
        override: serviceRouting.override,
        ...(serviceRouting.envOverrides && { envOverrides: serviceRouting.envOverrides }),
      }
    : undefined;
}

export function awsEmulatorRealServices(workload?: AwsEmulatorWorkload): string[] | undefined {
  if (!serviceRouting) return undefined;
  if (serviceRouting.envOverrides === undefined) return [...serviceRouting.realServices].sort();
  return realAwsServicesForWorkload(serviceRouting.envOverrides, workload ?? {});
}

function mixedModeRoutes(serviceId: string, workload: AwsEmulatorWorkload | undefined): boolean {
  const real = awsEmulatorRealServices(workload);
  return real !== undefined && !real.includes(normalizeAwsEndpointServiceId(serviceId));
}

export function isAwsServiceRoutedToEmulator(
  serviceId: string,
  workload?: AwsEmulatorWorkload
): boolean {
  if (endpointOverride) return true;
  return mixedModeRoutes(serviceId, workload);
}

export function awsClientConfigForService(
  serviceId: string,
  opts: { profile?: string | undefined; workload?: AwsEmulatorWorkload | undefined } = {}
): AwsProxyClientConfig {
  return buildProxyClientConfig({ ...opts, service: serviceId });
}

export function awsEndpointOverrideClientConfig(o: AwsEndpointOverride): AwsProxyClientConfig {
  return endpointOverrideClientConfig(o);
}

export function deployArtifactsReadEmulator(
  service: string,
  workload?: AwsEmulatorWorkload
): boolean {
  return isAwsServiceRoutedToEmulator(service, workload);
}

export function deployArtifactClientConfig(opts: {
  service: string;
  profile?: string | undefined;
  workload?: AwsEmulatorWorkload | undefined;
}): AwsProxyClientConfig {
  return buildProxyClientConfig(opts);
}

function endpointOverrideClientConfig(o: AwsEndpointOverride): AwsProxyClientConfig {
  // Fresh agent per client: a client's destroy() destroys its agents.
  const httpsAgent = new HttpsAgent({
    keepAlive: true,
    ...(o.caPem ? { ca: [...rootCertificates, o.caPem] } : {}),
  });
  const creds = o.credentials;
  return {
    endpoint: o.endpoint,
    requestHandler: new NodeHttpHandler({ httpsAgent }),
    ...(creds
      ? {
          credentials: async () => ({
            accessKeyId: creds.accessKeyId,
            secretAccessKey: creds.secretAccessKey,
            ...(creds.sessionToken ? { sessionToken: creds.sessionToken } : {}),
          }),
        }
      : {}),
  };
}

/** Never share a handler across clients: NodeHttpHandler.destroy() destroys even external agents. */
export function buildProxyRequestHandler(): NodeHttpHandler {
  const agent = new EnvRoutingProxyAgent();
  return new NodeHttpHandler({
    httpAgent: agent,
    httpsAgent: agent as unknown as HttpsAgent,
  });
}

/**
 * The default chain's SSO/SSOOIDC clients don't inherit the handler; clientConfig carries only it
 * (a `region` would override SSO's).
 */
export function buildProxyClientConfig(
  opts: {
    profile?: string | undefined;
    service?: string | undefined;
    workload?: AwsEmulatorWorkload | undefined;
  } = {}
): AwsProxyClientConfig {
  if (endpointOverride) return endpointOverrideClientConfig(endpointOverride);
  if (
    serviceRouting &&
    opts.service !== undefined &&
    mixedModeRoutes(opts.service, opts.workload)
  ) {
    return endpointOverrideClientConfig(serviceRouting.override);
  }
  if (!isProxyEnvConfigured()) return {};
  if (everySetProxyEnvValueIsUnspeakable()) {
    for (const probe of AWS_ENDPOINT_PROBES) resolveProxyForTarget(probe);
    return {};
  }
  const profile = opts.profile;
  // Memoize the promise, not the provider, so overlapping calls don't build two handlers.
  let chain: Promise<AwsCredentialIdentityProvider> | undefined;
  const credentials: AwsCredentialIdentityProvider = async (identityProperties) => {
    chain ??= (async () => {
      const { defaultProvider } = await import('@aws-sdk/credential-provider-node');
      return defaultProvider({
        ...(profile ? { profile } : {}),
        clientConfig: { requestHandler: buildProxyRequestHandler() },
      });
    })().catch((err: unknown) => {
      // Don't memoize a rejection.
      chain = undefined;
      throw err;
    });
    return (await chain)(identityProperties);
  };
  return {
    requestHandler: buildProxyRequestHandler(),
    credentials,
  };
}

const MAX_FETCH_REDIRECTS = 20;

const NULL_BODY_STATUSES = new Set([204, 205, 304]);

/**
 * Inactivity timeout, not total: node:http has none by default, and large layer ZIPs are slow
 * through proxies.
 */
const REQUEST_STALL_TIMEOUT_MS = 300_000;

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

interface RawHttpResponse {
  status: number;
  statusText: string;
  headers: IncomingMessage['headers'];
  body: Buffer;
}

/** Never put the URL in errors: presigned URLs carry X-Amz-Signature. */
function parseHttpUrl(href: string): URL {
  const parsed = new URL(href);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TypeError(`Unsupported protocol for a proxied request: "${parsed.protocol}"`);
  }
  return parsed;
}

function getThroughAgent(
  url: URL,
  agent: HttpAgent,
  timeoutMs = REQUEST_STALL_TIMEOUT_MS
): Promise<RawHttpResponse> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let rearm: () => void = () => undefined;
    const succeed = (value: RawHttpResponse): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(err);
    };

    const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = send(
      url,
      {
        agent: agent as unknown as HttpsAgent,
        headers: { accept: '*/*', 'accept-encoding': 'identity' },
      },
      (res) => {
        rearm();
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          rearm();
          chunks.push(chunk);
        });
        res.on('error', fail);
        res.on('end', () => {
          if (res.statusCode === undefined) {
            fail(new Error('Malformed HTTP response: no status code'));
            return;
          }
          succeed({
            status: res.statusCode,
            statusText: res.statusMessage ?? '',
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      }
    );
    req.on('error', fail);
    // Own timer, rejecting directly: req.setTimeout and destroy(err) don't fire while the CONNECT
    // tunnel is pending.
    rearm = () => {
      if (settled) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        req.destroy();
        fail(new Error(`Proxied request stalled for ${timeoutMs} ms with no progress`));
      }, timeoutMs);
      timer.unref?.();
    };
    rearm();
    req.end();
  });
}

/** S3 replays a stored Content-Encoding, and node:http does not decode it. */
function decodeContentEncoding(raw: RawHttpResponse): { body: Buffer; decoded: boolean } {
  const header = raw.headers['content-encoding'];
  const encoding = (Array.isArray(header) ? header.join(',') : (header ?? '')).trim().toLowerCase();
  if (encoding === '' || encoding === 'identity') return { body: raw.body, decoded: false };
  try {
    if (encoding === 'gzip' || encoding === 'x-gzip') {
      return { body: gunzipSync(raw.body), decoded: true };
    }
    if (encoding === 'deflate' || encoding === 'x-deflate') {
      return { body: inflateSync(raw.body), decoded: true };
    }
    if (encoding === 'br') return { body: brotliDecompressSync(raw.body), decoded: true };
  } catch {
    return { body: raw.body, decoded: false };
  }
  return { body: raw.body, decoded: false };
}

function toWebResponse(raw: RawHttpResponse): Response {
  // Response accepts only 200-599 and throws a bare RangeError otherwise, so refuse other statuses
  // here with an error that names the status.
  if (raw.status < 200 || raw.status > 599) {
    throw new Error(`Unsupported HTTP status in response: ${raw.status}`);
  }
  const { body, decoded } = decodeContentEncoding(raw);
  const headers = new Headers();
  for (const [name, value] of Object.entries(raw.headers)) {
    if (value === undefined) continue;
    if (decoded && (name === 'content-encoding' || name === 'content-length')) continue;
    if (Array.isArray(value)) for (const one of value) headers.append(name, one);
    else headers.append(name, value);
  }
  return new Response(NULL_BODY_STATUSES.has(raw.status) ? null : body, {
    status: raw.status,
    // Response throws on bytes outside the reason-phrase grammar.
    statusText: raw.statusText.replace(/[^\t\x20-\x7e\x80-\xff]/g, ''),
    headers,
  });
}

export async function proxyAwareFetch(
  url: string,
  opts: { timeoutMs?: number } = {}
): Promise<Response> {
  // proxy-audit: ignore: the unproxied branch is this seam's own no-proxy
  // contract — with no proxy variable set, nothing should change at all.
  if (!isProxyEnvConfigured()) return globalThis.fetch(url);
  let target = parseHttpUrl(url);
  for (let hop = 0; ; hop++) {
    if (isLoopbackHost(target.hostname) || resolveProxyForTarget(target.href) === '') {
      // proxy-audit: ignore: the NOT-proxied branch of this seam; routing it
      // through the agent would be a no-op with worse timeout behavior.
      return globalThis.fetch(target.href);
    }
    // Fresh agent per hop: a reused keep-alive socket skips connect(), so the request goes to the
    // proxy in origin form.
    const agent = new EnvRoutingProxyAgent();
    let raw: RawHttpResponse;
    try {
      raw = await getThroughAgent(target, agent, opts.timeoutMs);
    } finally {
      agent.destroy();
    }
    const location = raw.headers['location'];
    if (!isRedirectStatus(raw.status) || typeof location !== 'string' || location === '') {
      return toWebResponse(raw);
    }
    if (hop >= MAX_FETCH_REDIRECTS) {
      throw new Error(`Too many redirects (more than ${MAX_FETCH_REDIRECTS})`);
    }
    target = parseHttpUrl(new URL(location, target).href);
  }
}

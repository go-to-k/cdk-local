import {
  mkdtempSync,
  readFileSync,
  lstatSync,
  readdirSync,
  rmSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import * as path from 'node:path';
import { rootCertificates } from 'node:tls';
import { get as httpGet, request as httpRequest } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { get as httpsGet, request as httpsRequest } from 'node:https';
import { Sha256 } from '@aws-crypto/sha256-js';
import { SignatureV4 } from '@smithy/signature-v4';
import { isLoopbackHostname } from '../utils/loopback-host.js';
import { getLogger } from '../utils/logger.js';
import { displayUntrustedValue } from '../utils/assembly-path.js';
import { describeCredentialLoadFailure } from './credential-error.js';
import {
  awsEmulatorRealServices,
  getAwsEndpointOverride,
  isAwsServiceRoutedToEmulator,
  setAwsEmulatorServiceRouting,
  setAwsEndpointOverride,
} from '../utils/aws-proxy.js';
import type { AwsEmulatorWorkload } from '../utils/aws-proxy.js';
import { assumedRoleRecorded } from '../utils/workload-identity.js';
import type { CallerCredentials } from '../utils/workload-identity.js';
import type { AwsCredentialIdentityProvider } from '@smithy/types';
import { getEmbedConfig } from './embed-config.js';
import { KEPT_TEMP_DIR_MARKER } from './workload-temp-dirs.js';
import type { AwsEndpointOverride } from '../utils/aws-proxy.js';
import {
  MIXED_MODE_RESIGN_PORT,
  REAL_AWS_SENTINEL,
  describeRealAwsExceptions,
  isLegacyAwsEmulatorSentinel,
  isRealAwsSentinel,
  legacyAwsEmulatorSentinelMessage,
  readAwsEmulatorEnvVarsFile,
  realAwsEndpointFor,
  realAwsServicesOf,
  validateAwsEmulatorEnvVars,
} from './aws-emulator-mixed-mode.js';
import type { RealAwsException } from './aws-emulator-mixed-mode.js';
import { buildJavaTrustStore, createMixedModeTlsMaterials } from './mixed-mode-tls.js';
import {
  isRealAwsHost,
  realSqsHostnames,
  rewriteSqsQueueUrlsInEnv,
  sqsBlockedRegionsFor,
  sqsEmulatorOriginOf,
} from './aws-emulator-sqs-routing.js';
import {
  MIXED_MODE_RESIGN_BODY_CAP_BYTES,
  type ResignSidecarConfig,
} from './emulator-resign-sidecar.js';

export const CA_TRUST_ENV_KEYS = [
  'AWS_CA_BUNDLE',
  'NODE_EXTRA_CA_CERTS',
  'REQUESTS_CA_BUNDLE',
  'SSL_CERT_FILE',
] as const;

export const HOST_CA_TRUST_ENV_KEYS = ['AWS_CA_BUNDLE', 'NODE_EXTRA_CA_CERTS'] as const;

export const EMULATOR_SCRUBBED_ENV_KEYS = [
  'AWS_PROFILE',
  'AWS_DEFAULT_PROFILE',
  'AWS_SHARED_CREDENTIALS_FILE',
  'AWS_CONFIG_FILE',
  'AWS_WEB_IDENTITY_TOKEN_FILE',
  'AWS_ROLE_ARN',
  'AWS_ROLE_SESSION_NAME',
  'AWS_CONTAINER_CREDENTIALS_FULL_URI',
  'AWS_CONTAINER_AUTHORIZATION_TOKEN',
] as const;

const CREDENTIAL_KEYS = [
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
] as const;

export interface ParsedAwsEndpoint {
  url: string;
  hostname: string;
  port: number;
  loopback: boolean;
}

/** Mask to the last `@` without URL parsing, so unparseable values cannot leak credentials. */
export function displayEndpointValue(value: string): string {
  const scheme = /^\s*https?:[/\\]*/i.exec(value)?.[0] ?? '';
  let rest = value.slice(scheme.length);
  const at = rest.lastIndexOf('@');
  if (at >= 0) rest = `***${rest.slice(at)}`;
  const tail = rest.search(/[?#]/);
  if (tail >= 0) rest = `${rest.slice(0, tail + 1)}***`;
  return displayUntrustedValue(`${scheme}${rest}`);
}

export function parseAwsEndpoint(value: string, label = '--aws-emulator'): ParsedAwsEndpoint {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new Error(
      `${label} ${displayEndpointValue(value)} is not a URL (expected e.g. https://127.0.0.1:9297).`
    );
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new Error(`${label} must be an http(s) URL, got ${displayEndpointValue(value)}.`);
  }
  if (u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) {
    throw new Error(
      `${label} must be a bare scheme://host:port URL (no credentials, path or query), got ${displayEndpointValue(value)}.`
    );
  }
  const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
  const hostname = u.hostname.replace(/^\[|\]$/g, '');
  return {
    url: `${u.protocol}//${u.host}`,
    hostname,
    port,
    loopback: isLoopbackHostname(u.hostname),
  };
}

export function parseIniSections(text: string): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  let current: Record<string, string> | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue;
    const sec = /^\[\s*(.+?)\s*\]$/.exec(line);
    if (sec) {
      current = Object.create(null) as Record<string, string>;
      Object.defineProperty(out, sec[1]!, {
        value: current,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      continue;
    }
    const eq = line.indexOf('=');
    if (current && eq > 0) {
      const k = line.slice(0, eq).trim();
      Object.defineProperty(current, k, {
        value: line.slice(eq + 1).trim(),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }
  return out;
}

export interface EmulatorRunFiles {
  dir: string;
  present: boolean;
  credentials?: CallerCredentials;
  caPath?: string;
  truststorePath?: string;
}

export function readEmulatorRunFiles(port: number, homeDir: string = homedir()): EmulatorRunFiles {
  const dir = path.join(homeDir, '.aws', 'emulator', String(port));
  const present = existsSync(dir);
  const result: EmulatorRunFiles = { dir, present };
  if (!present) return result;
  try {
    const sections = parseIniSections(readFileSync(path.join(dir, 'emulator_credentials'), 'utf8'));
    const def = sections['default'] ?? Object.values(sections)[0];
    if (def?.['aws_access_key_id'] && def['aws_secret_access_key']) {
      result.credentials = {
        accessKeyId: def['aws_access_key_id'],
        secretAccessKey: def['aws_secret_access_key'],
        ...(def['aws_session_token'] ? { sessionToken: def['aws_session_token'] } : {}),
      };
    }
  } catch {
    // `--auth off`, or the file vanished: no credentials.
  }
  const ca = path.join(dir, 'ca.pem');
  if (existsSync(ca)) result.caPath = ca;
  const truststore = path.join(dir, 'truststore.p12');
  if (existsSync(truststore)) result.truststorePath = truststore;
  return result;
}

export const AUTH_OFF_PLACEHOLDER_CREDENTIALS: CallerCredentials = Object.freeze({
  accessKeyId: 'EMULATORAUTHOFF00000',
  secretAccessKey: '0000000000000000000000000000000000000000',
});

function profileName(env: NodeJS.ProcessEnv, profile: string | undefined): string {
  return profile || env['AWS_PROFILE'] || env['AWS_DEFAULT_PROFILE'] || 'default';
}

export function readProfileEndpointSettings(
  env: NodeJS.ProcessEnv,
  profile: string | undefined,
  homeDir: string = homedir()
): { endpointUrl?: string; caBundle?: string; ignoreConfiguredEndpointUrls?: boolean } {
  const file = env['AWS_CONFIG_FILE'] || path.join(homeDir, '.aws', 'config');
  let sections: Record<string, Record<string, string>>;
  try {
    sections = parseIniSections(readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
  const name = profileName(env, profile);
  const sec =
    name === 'default'
      ? (sections['default'] ?? sections['profile default'])
      : sections[`profile ${name}`];
  if (!sec) return {};
  return {
    ...(sec['endpoint_url'] ? { endpointUrl: sec['endpoint_url'] } : {}),
    ...(sec['ca_bundle'] ? { caBundle: sec['ca_bundle'] } : {}),
    ...(sec['ignore_configured_endpoint_urls']
      ? {
          ignoreConfiguredEndpointUrls:
            sec['ignore_configured_endpoint_urls'].toLowerCase() === 'true',
        }
      : {}),
  };
}

function ignoresConfiguredEndpointUrls(
  env: NodeJS.ProcessEnv,
  profile: string | undefined,
  homeDir: string | undefined
): boolean {
  const fromEnv = (env['AWS_IGNORE_CONFIGURED_ENDPOINT_URLS'] ?? '').trim();
  if (fromEnv !== '') return fromEnv.toLowerCase() === 'true';
  return readProfileEndpointSettings(env, profile, homeDir).ignoreConfiguredEndpointUrls === true;
}

export function collectHostEndpointOverrides(
  env: NodeJS.ProcessEnv,
  opts: { profile?: string | undefined; homeDir?: string } = {}
): Record<string, string> {
  if (ignoresConfiguredEndpointUrls(env, opts.profile, opts.homeDir)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || v === '') continue;
    if (k === 'AWS_ENDPOINT_URL' || /^AWS_ENDPOINT_URL_[A-Z0-9_]+$/.test(k)) {
      out[k] = v;
    }
  }
  if (out['AWS_ENDPOINT_URL'] === undefined) {
    const fromProfile = readProfileEndpointSettings(env, opts.profile, opts.homeDir).endpointUrl;
    if (fromProfile) out['AWS_ENDPOINT_URL'] = fromProfile;
  }
  for (const [k, v] of Object.entries(out)) {
    try {
      parseAwsEndpoint(v, k);
    } catch {
      getLogger().warn(`${k} is not an http(s) URL; it is not forwarded to workload containers.`);
      delete out[k];
    }
  }
  return out;
}

export interface WorkloadMount {
  hostPath: string;
  containerPath: string;
}

export interface MixedModeWiring {
  realServices: string[];
  emulatorEndpoint: ParsedAwsEndpoint;
  resignPort: number;
  resignEndpoint: string;
  emulatorCredentials: CallerCredentials;
  region?: string;
  resignConfigHostPath: string;
  emulatorClientOverride: AwsEndpointOverride;
}

export interface AwsEmulatorSidecarWiring {
  port: number;
  endpoint: string;
  upstream: ParsedAwsEndpoint;
  configHostPath: string;
  passthrough: boolean;
}

export interface WorkloadAwsWiring {
  mode: 'forward' | 'emulator';
  mixed?: MixedModeWiring;
  sidecar?: AwsEmulatorSidecarWiring;
  emulatorEndpoint?: ParsedAwsEndpoint;
  env: Record<string, string>;
  scrubEnvKeys: readonly string[];
  mounts: WorkloadMount[];
  loopbackPorts: number[];
  probeHealth: boolean;
  caHostPath?: string;
  skipPull?: boolean;
  emulatorCredentials?: CallerCredentials;
  dispose: () => void;
  keepTempFiles?: () => string[];
}

export interface ResolveWorkloadAwsWiringOptions {
  awsEmulator?: string | true | undefined;
  caBundle?: string | undefined;
  profile?: string | undefined;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  probeHealth?: (url: string, caPath: string | undefined) => Promise<string | undefined>;
  probeQueueUrls?: (
    url: string,
    caPath: string | undefined,
    credentials: CallerCredentials,
    region: string
  ) => Promise<'local' | 'real' | undefined>;
  skipPull?: boolean | undefined;
  realAwsExceptions?: readonly RealAwsException[] | undefined;
}

export function getContainerJavaTruststorePath(): string {
  return `${getEmbedConfig().awsBindMountPath}/truststore.p12`;
}

export function javaTruststoreToolOptions(containerPath: string): string {
  return `-Djavax.net.ssl.trustStore=${containerPath} -Djavax.net.ssl.trustStoreType=PKCS12`;
}

export function mergeJavaToolOptions(existing: string | undefined, wiring: string): string {
  const own = (existing ?? '').trim();
  if (own === '') return wiring;
  if (/-Djavax\.net\.ssl\.trustStore=/.test(own)) return own;
  return `${own} ${wiring}`;
}

/** Mode 0644 because the container user may differ; copied as-is since it holds no private key. */
function copyTruststoreFile(source: string): TempDirFile {
  const bytes = readFileSync(source);
  const dir = mkdtempSync(path.join(tmpdir(), `${getEmbedConfig().productName}-truststore-`));
  const hostPath = path.join(dir, 'truststore.p12');
  writeFileSync(hostPath, bytes, { mode: 0o644 });
  return { hostPath, dir };
}

interface TempDirFile {
  hostPath: string;
  dir: string;
}

export function getContainerCaBundlePath(): string {
  return `${getEmbedConfig().awsBindMountPath}/ca-bundle.pem`;
}

function expandHome(p: string, homeDir: string): string {
  return p === '~' ? homeDir : p.startsWith('~/') ? path.join(homeDir, p.slice(2)) : p;
}

/** Public roots are appended because some trust variables replace the whole trust store. */
export function writeCaBundleFile(
  source: string | undefined,
  extraCertsPem: readonly string[] = []
): { hostPath: string; dir: string; dispose: () => void } {
  const certs: string[] = [];
  if (source !== undefined) {
    let pem: string;
    try {
      pem = readFileSync(source, 'utf8');
    } catch (err) {
      throw new Error(
        `CA bundle ${displayUntrustedValue(source)} cannot be read (${(err as NodeJS.ErrnoException).code ?? 'error'}).`
      );
    }
    // Certificates only: a PEM's private key must not reach a world-readable file mounted into
    // containers.
    const found = pemCertificates(pem);
    if (found.length === 0) {
      throw new Error(`CA bundle ${displayUntrustedValue(source)} contains no PEM certificate.`);
    }
    certs.push(...found);
  }
  for (const extra of extraCertsPem) certs.push(...pemCertificates(extra));
  const dir = mkdtempSync(path.join(tmpdir(), `${getEmbedConfig().productName}-ca-`));
  const hostPath = path.join(dir, 'ca-bundle.pem');
  writeFileSync(hostPath, `${certs.join('\n')}\n${rootCertificates.join('\n')}\n`, {
    mode: 0o644,
  });
  return { hostPath, dir, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}

function pemCertificates(pem: string): string[] {
  return pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
}

export const DEFAULT_AWS_EMULATOR_URL = 'https://127.0.0.1:9297';

export function probeAwsEmulatorHealth(
  url: string,
  caPath: string | undefined
): Promise<string | undefined> {
  return new Promise((resolve) => {
    let ca: string[] | undefined;
    try {
      ca = caPath ? [...rootCertificates, readFileSync(caPath, 'utf8')] : undefined;
    } catch {
      ca = undefined;
    }
    const target = `${url}/__admin/health`;
    const onResponse = (res: IncomingMessage): void => {
      res.resume();
      resolve(res.statusCode === 200 ? undefined : `HTTP_${res.statusCode ?? 0}`);
    };
    const req = target.startsWith('https:')
      ? httpsGet(target, { timeout: 3000, ...(ca ? { ca } : {}) }, onResponse)
      : httpGet(target, { timeout: 3000 }, onResponse);
    req.on('timeout', () => {
      req.destroy();
      resolve('ETIMEDOUT');
    });
    req.on('error', (e: NodeJS.ErrnoException) => resolve(e.code ?? 'ERROR'));
  });
}

export async function probeAwsEmulatorQueueUrls(
  url: string,
  caPath: string | undefined,
  credentials: CallerCredentials,
  region: string,
  timeoutMs = 3000
): Promise<'local' | 'real' | undefined> {
  try {
    const target = new URL(url);
    const body = JSON.stringify({ MaxResults: 1 });
    const signed = await new SignatureV4({
      credentials,
      region,
      service: 'sqs',
      sha256: Sha256,
    }).sign({
      method: 'POST',
      protocol: target.protocol,
      hostname: target.hostname,
      ...(target.port ? { port: Number(target.port) } : {}),
      path: '/',
      headers: {
        host: target.host,
        'content-type': 'application/x-amz-json-1.0',
        'x-amz-target': 'AmazonSQS.ListQueues',
        'content-length': String(Buffer.byteLength(body)),
      },
      body,
    });
    let ca: string[] | undefined;
    if (caPath) ca = [...rootCertificates, readFileSync(caPath, 'utf8')];
    const text = await new Promise<string | undefined>((resolve) => {
      const opts = { method: 'POST', headers: signed.headers };
      // One overall deadline: a socket timeout re-arms on every chunk.
      let settled = false;
      const settle = (v: string | undefined): void => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        if (v === undefined) req.destroy();
        resolve(v);
      };
      const onResponse = (res: IncomingMessage): void => {
        if (res.statusCode !== 200) {
          res.resume();
          settle(undefined);
          return;
        }
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => {
          data += c;
          if (data.length > 65536) settle(undefined);
        });
        res.on('end', () => settle(data));
        res.on('error', () => settle(undefined));
      };
      const req =
        target.protocol === 'https:'
          ? httpsRequest(target, { ...opts, ...(ca ? { ca } : {}) }, onResponse)
          : httpRequest(target, opts, onResponse);
      const deadline = setTimeout(() => settle(undefined), timeoutMs);
      req.on('error', () => settle(undefined));
      req.end(body);
    });
    if (text === undefined) return undefined;
    const first = (JSON.parse(text) as { QueueUrls?: unknown }).QueueUrls;
    if (!Array.isArray(first) || typeof first[0] !== 'string') return undefined;
    return isRealAwsHost(new URL(first[0]).hostname) ? 'real' : 'local';
  } catch {
    return undefined;
  }
}

function describeEmulatorUnreachable(ep: ParsedAwsEndpoint, reason: string): string {
  return (
    `--aws-emulator ${ep.url}: no AWS Emulator answers its health check at ${ep.url}/__admin/health ` +
    `(${reason}). Check that it is running on port ${ep.port} (\`aws-emulator -p ${ep.port}\`, or its ` +
    `Docker image published with \`-p 127.0.0.1:${ep.port}:${ep.port}\`), that the URL's port matches, and ` +
    `that it listens on an address this machine reaches (\`-b\`).`
  );
}

export const STALE_RESIGN_DIR_AGE_MS = 3 * 60 * 60 * 1000;

/** Remove only this user's stale resign dirs whose owner pid is dead; never throw. */
export function sweepStaleResignDirs(now: number = Date.now(), dir: string = tmpdir()): string[] {
  const removed: string[] = [];
  const prefix = `${getEmbedConfig().productName}-resign-`;
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return removed;
  }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const full = path.join(dir, name);
    try {
      // lstat so a planted symlink is never followed.
      const st = lstatSync(full);
      if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) continue;
      if (now - st.mtimeMs < STALE_RESIGN_DIR_AGE_MS) continue;
      if (existsSync(path.join(full, KEPT_TEMP_DIR_MARKER))) continue;
      const pid = Number(readFileSync(path.join(full, 'owner.pid'), 'utf8').trim());
      if (!Number.isInteger(pid) || pid <= 0 || processAlive(pid)) continue;
      rmSync(full, { recursive: true, force: true });
      removed.push(full);
    } catch {
      // Unreadable, no owner.pid, or gone meanwhile: leave it.
    }
  }
  return removed;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function writeSidecarConfig(config: ResignSidecarConfig, tempDirs: string[]): string {
  sweepStaleResignDirs();
  const dir = mkdtempSync(path.join(tmpdir(), `${getEmbedConfig().productName}-resign-`));
  tempDirs.push(dir);
  writeFileSync(path.join(dir, 'owner.pid'), String(process.pid), { mode: 0o600 });
  const configPath = path.join(dir, 'resign.json');
  writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  return configPath;
}

function readPemCertificates(sources: readonly string[]): string[] {
  const out: string[] = [];
  for (const source of new Set(sources)) {
    try {
      out.push(...pemCertificates(readFileSync(source, 'utf8')));
    } catch (err) {
      throw new Error(
        `--aws-emulator: the CA bundle ${displayUntrustedValue(source)} cannot be read ` +
          `(${(err as NodeJS.ErrnoException).code ?? 'error'}).`
      );
    }
  }
  return out;
}

function writeJavaTrustStoreFile(pems: readonly string[]): TempDirFile {
  const dir = mkdtempSync(path.join(tmpdir(), `${getEmbedConfig().productName}-truststore-`));
  const hostPath = path.join(dir, 'truststore.p12');
  writeFileSync(hostPath, buildJavaTrustStore(pems), { mode: 0o644 });
  return { hostPath, dir };
}

/**
 * Host endpoint overrides are not forwarded: they would bypass the emulator with the real
 * identity.
 */
function resolveMixedModeWiring(args: {
  ep: ParsedAwsEndpoint;
  services: string[];
  credentials: CallerCredentials;
  caSources: string[];
  tempDirs: string[];
  dispose: () => void;
  keepTempFiles: () => string[];
  skipPull: boolean | undefined;
  region: string | undefined;
}): WorkloadAwsWiring {
  const { ep, services, credentials, caSources, tempDirs } = args;
  const resignEndpoint = `https://127.0.0.1:${MIXED_MODE_RESIGN_PORT}`;
  // Keep every CA: a proxy `--ca-bundle` must not drop trust in the emulator's CA.
  const caPems = readPemCertificates(caSources);
  const upstreamCaPem = caPems.length > 0 ? caPems.join('\n') : undefined;
  const tls = createMixedModeTlsMaterials();
  const bundle = writeCaBundleFile(undefined, [...caPems, tls.caCertPem]);
  tempDirs.push(bundle.dir);
  const config: ResignSidecarConfig & { credentials: CallerCredentials } = {
    port: MIXED_MODE_RESIGN_PORT,
    upstream: ep.url,
    ...(upstreamCaPem ? { upstreamCaPem } : {}),
    certPem: tls.certPem,
    keyPem: tls.keyPem,
    credentials: {
      accessKeyId: credentials.accessKeyId,
      secretAccessKey: credentials.secretAccessKey,
      ...(credentials.sessionToken ? { sessionToken: credentials.sessionToken } : {}),
    },
    capBytes: MIXED_MODE_RESIGN_BODY_CAP_BYTES,
    ...(args.region ? { region: args.region } : {}),
  };
  const resignConfigHostPath = writeSidecarConfig(config, tempDirs);
  const containerPath = getContainerCaBundlePath();
  const trust: Record<string, string> = {};
  for (const k of CA_TRUST_ENV_KEYS) trust[k] = containerPath;
  return {
    mode: 'forward',
    sidecar: {
      port: MIXED_MODE_RESIGN_PORT,
      endpoint: resignEndpoint,
      upstream: ep,
      configHostPath: resignConfigHostPath,
      passthrough: false,
    },
    mixed: {
      realServices: services,
      emulatorEndpoint: ep,
      resignPort: MIXED_MODE_RESIGN_PORT,
      resignEndpoint,
      emulatorCredentials: config.credentials,
      ...(args.region ? { region: args.region } : {}),
      resignConfigHostPath,
      emulatorClientOverride: {
        endpoint: ep.url,
        ...(upstreamCaPem ? { caPem: upstreamCaPem } : {}),
        credentials: config.credentials,
      },
    },
    env: {
      AWS_ENDPOINT_URL: resignEndpoint,
      AWS_EC2_METADATA_DISABLED: 'true',
      AWS_DISABLE_HOST_PREFIX_INJECTION: 'true',
      ...trust,
    },
    scrubEnvKeys: [],
    mounts: [{ hostPath: bundle.hostPath, containerPath }],
    loopbackPorts: ep.loopback ? [ep.port, MIXED_MODE_RESIGN_PORT] : [MIXED_MODE_RESIGN_PORT],
    probeHealth: true,
    caHostPath: bundle.hostPath,
    ...(args.skipPull ? { skipPull: true } : {}),
    dispose: args.dispose,
    keepTempFiles: args.keepTempFiles,
  };
}

export async function resolveWorkloadAwsWiring(
  opts: ResolveWorkloadAwsWiringOptions
): Promise<WorkloadAwsWiring> {
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? homedir();
  const tempDirs: string[] = [];
  const dispose = (): void => {
    for (const dir of tempDirs.splice(0)) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /** best effort */
      }
    }
  };
  const keepTempFiles = (): string[] => {
    // Each step alone protects the dir from the sweep; never remove it on failure, a container may
    // mount it.
    for (const dir of tempDirs) {
      for (const [what, step] of [
        ['mark', () => writeFileSync(path.join(dir, KEPT_TEMP_DIR_MARKER), '', { mode: 0o600 })],
        ['release the owner pid of', () => rmSync(path.join(dir, 'owner.pid'), { force: true })],
      ] as const) {
        try {
          step();
        } catch (err) {
          getLogger().debug(`Could not ${what} ${dir} as kept: ${(err as Error).message}`);
        }
      }
    }
    return tempDirs.splice(0);
  };
  const caMount = (
    source: string,
    keys: readonly string[] = CA_TRUST_ENV_KEYS,
    extraCertsPem: readonly string[] = []
  ): { hostPath: string; mounts: WorkloadMount[]; env: Record<string, string> } => {
    const file = writeCaBundleFile(expandHome(source, homeDir), extraCertsPem);
    tempDirs.push(file.dir);
    const containerPath = getContainerCaBundlePath();
    const caEnv: Record<string, string> = {};
    for (const k of keys) caEnv[k] = containerPath;
    return {
      hostPath: file.hostPath,
      mounts: [{ hostPath: file.hostPath, containerPath }],
      env: caEnv,
    };
  };

  try {
    if (opts.awsEmulator) {
      const ep = parseAwsEndpoint(
        opts.awsEmulator === true ? DEFAULT_AWS_EMULATOR_URL : opts.awsEmulator,
        '--aws-emulator'
      );
      // Keep an IP: with `localhost` the JS / Java / Go SDKs address S3 virtual-hosted style.
      if (ep.hostname === 'localhost') {
        ep.hostname = '127.0.0.1';
        ep.url = ep.url.replace('//localhost', '//127.0.0.1');
      }
      const run = readEmulatorRunFiles(ep.port, homeDir);
      const caSource = opts.caBundle || run.caPath || env['AWS_CA_BUNDLE'];
      const mixedServices = realAwsServicesOf(opts.realAwsExceptions ?? []);
      const probeCa = mixedServices.length > 0 ? run.caPath || caSource : caSource;
      const failure = await (opts.probeHealth ?? probeAwsEmulatorHealth)(
        ep.url,
        probeCa ? expandHome(probeCa, homeDir) : undefined
      );
      if (failure) throw new Error(describeEmulatorUnreachable(ep, failure));
      let credentials: CallerCredentials;
      if (run.credentials) credentials = run.credentials;
      else {
        credentials = AUTH_OFF_PLACEHOLDER_CREDENTIALS;
        getLogger().info(
          `--aws-emulator: ${path.join(run.dir, 'emulator_credentials')} not found but the emulator is healthy, ` +
            (mixedServices.length > 0
              ? 'so it runs with --auth off; the re-signing sidecar signs with placeholder credentials.'
              : 'so it runs with --auth off; workload containers get placeholder credentials.')
        );
      }
      if (mixedServices.length > 0) {
        return resolveMixedModeWiring({
          ep,
          services: mixedServices,
          credentials,
          caSources: [
            ...new Set(
              [
                ep.url.startsWith('https:') ? run.caPath : undefined,
                opts.caBundle,
                env['AWS_CA_BUNDLE'],
              ]
                .filter((c): c is string => typeof c === 'string' && c !== '')
                .map((c) => expandHome(c, homeDir))
            ),
          ],
          tempDirs,
          dispose,
          keepTempFiles,
          skipPull: opts.skipPull,
          region: env['AWS_REGION'] || env['AWS_DEFAULT_REGION'] || undefined,
        });
      }
      const https = ep.url.startsWith('https:');
      const probeRegion = env['AWS_REGION'] || env['AWS_DEFAULT_REGION'] || 'us-east-1';
      const queueUrls =
        https && run.caPath && getEmbedConfig().awsEmulatorSqsSidecar
          ? await (opts.probeQueueUrls ?? probeAwsEmulatorQueueUrls)(
              ep.url,
              expandHome(run.caPath, homeDir),
              credentials,
              probeRegion
            )
          : undefined;
      if (queueUrls === 'local') {
        getLogger().debug(
          '--aws-emulator: the emulator returns local SQS queue URLs; no SQS sidecar.'
        );
      } else if (https && run.caPath && getEmbedConfig().awsEmulatorSqsSidecar) {
        getLogger().debug(
          queueUrls === 'real'
            ? '--aws-emulator: the emulator returns real-shaped SQS queue URLs; the SQS sidecar rewrites them.'
            : `--aws-emulator: no SQS queue in ${probeRegion} (or no answer) to read the emulator's queue URL shape from; the SQS sidecar stays.`
        );
      }
      const sidecarTls =
        https && run.caPath && getEmbedConfig().awsEmulatorSqsSidecar && queueUrls !== 'local'
          ? createMixedModeTlsMaterials()
          : undefined;
      const ca =
        caSource && https
          ? caMount(caSource, CA_TRUST_ENV_KEYS, sidecarTls ? [sidecarTls.caCertPem] : [])
          : undefined;
      let sidecar: AwsEmulatorSidecarWiring | undefined;
      if (sidecarTls && run.caPath) {
        const upstreamPems = readPemCertificates(
          [run.caPath, ...(caSource ? [caSource] : [])].map((c) => expandHome(c, homeDir))
        );
        sidecar = {
          port: MIXED_MODE_RESIGN_PORT,
          endpoint: `https://127.0.0.1:${MIXED_MODE_RESIGN_PORT}`,
          upstream: ep,
          passthrough: true,
          configHostPath: writeSidecarConfig(
            {
              port: MIXED_MODE_RESIGN_PORT,
              upstream: ep.url,
              ...(upstreamPems.length > 0 ? { upstreamCaPem: upstreamPems.join('\n') } : {}),
              certPem: sidecarTls.certPem,
              keyPem: sidecarTls.keyPem,
              capBytes: MIXED_MODE_RESIGN_BODY_CAP_BYTES,
              passthrough: true,
            },
            tempDirs
          ),
        };
      }
      let java: { mount: WorkloadMount; env: Record<string, string> } | undefined;
      if (run.truststorePath && https) {
        let file: TempDirFile | undefined;
        const source = sidecarTls && run.caPath ? run.caPath : run.truststorePath;
        try {
          file =
            sidecarTls && run.caPath
              ? writeJavaTrustStoreFile([readFileSync(run.caPath, 'utf8'), sidecarTls.caCertPem])
              : copyTruststoreFile(run.truststorePath);
        } catch (err) {
          getLogger().warn(
            `--aws-emulator: ${source} cannot be read (${(err as NodeJS.ErrnoException).code ?? 'error'}); ` +
              'Java workloads get no JAVA_TOOL_OPTIONS trust store.'
          );
        }
        if (file) {
          tempDirs.push(file.dir);
          const containerPath = getContainerJavaTruststorePath();
          java = {
            mount: { hostPath: file.hostPath, containerPath },
            env: { JAVA_TOOL_OPTIONS: javaTruststoreToolOptions(containerPath) },
          };
        }
      }
      return {
        mode: 'emulator',
        emulatorEndpoint: ep,
        ...(sidecar ? { sidecar } : {}),
        env: {
          AWS_ENDPOINT_URL: ep.url,
          ...(sidecar ? { AWS_ENDPOINT_URL_SQS: sidecar.endpoint } : {}),
          AWS_EC2_METADATA_DISABLED: 'true',
          AWS_DISABLE_HOST_PREFIX_INJECTION: 'true',
          // Forced: an image-baked setting must not make the SDK skip the endpoint.
          AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: 'false',
          ...(ca?.env ?? {}),
          ...(java?.env ?? {}),
        },
        scrubEnvKeys: EMULATOR_SCRUBBED_ENV_KEYS,
        mounts: [...(ca?.mounts ?? []), ...(java ? [java.mount] : [])],
        loopbackPorts: [...(ep.loopback ? [ep.port] : []), ...(sidecar ? [sidecar.port] : [])],
        probeHealth: ca !== undefined,
        ...(ca ? { caHostPath: ca.hostPath } : {}),
        emulatorCredentials: credentials,
        ...(opts.skipPull ? { skipPull: true } : {}),
        dispose,
        keepTempFiles,
      };
    }

    const endpoints = collectHostEndpointOverrides(env, { profile: opts.profile, homeDir });
    let ca: ReturnType<typeof caMount> | undefined;
    if (opts.caBundle) ca = caMount(opts.caBundle);
    else {
      // For a host-configured bundle, set only additive variables: `SSL_CERT_FILE` /
      // `REQUESTS_CA_BUNDLE` would replace the handler's whole trust store.
      const hostCa =
        env['AWS_CA_BUNDLE'] || readProfileEndpointSettings(env, opts.profile, homeDir).caBundle;
      if (hostCa) {
        try {
          ca = caMount(hostCa, HOST_CA_TRUST_ENV_KEYS);
        } catch (err) {
          getLogger().warn(`${(err as Error).message} It is not mounted into workload containers.`);
        }
      }
    }
    const ports = new Set<number>();
    for (const v of Object.values(endpoints)) {
      const ep = parseAwsEndpoint(v);
      if (ep.loopback) ports.add(ep.port);
    }
    return {
      mode: 'forward',
      env: { ...endpoints, ...(ca?.env ?? {}) },
      scrubEnvKeys: [],
      mounts: ca?.mounts ?? [],
      loopbackPorts: [...ports].sort((a, b) => a - b),
      probeHealth: false,
      ...(ca ? { caHostPath: ca.hostPath } : {}),
      ...(opts.skipPull ? { skipPull: true } : {}),
      dispose,
      keepTempFiles,
    };
  } catch (err) {
    dispose();
    throw err;
  }
}

function sidecarOf(wiring: WorkloadAwsWiring): AwsEmulatorSidecarWiring | undefined {
  if (wiring.sidecar) return wiring.sidecar;
  const mixed = wiring.mixed;
  if (!mixed) return undefined;
  return {
    port: mixed.resignPort,
    endpoint: mixed.resignEndpoint,
    upstream: mixed.emulatorEndpoint,
    configHostPath: mixed.resignConfigHostPath,
    passthrough: false,
  };
}

export function effectiveLoopbackPorts(
  env: Readonly<Record<string, string>>,
  wiring: WorkloadAwsWiring
): number[] {
  const used = new Set<number>();
  for (const [k, v] of Object.entries(env)) {
    if (k !== 'AWS_ENDPOINT_URL' && !k.startsWith('AWS_ENDPOINT_URL_')) continue;
    try {
      const ep = parseAwsEndpoint(v, k);
      if (ep.loopback) used.add(ep.port);
    } catch {
      /** not a URL: nothing to forward */
    }
  }
  const sidecar = sidecarOf(wiring);
  if (sidecar && used.has(sidecar.port) && sidecar.upstream.loopback) {
    used.add(sidecar.upstream.port);
  }
  return wiring.loopbackPorts.filter((p) => used.has(p));
}

export function loopbackForwarderPlan(
  wiring: WorkloadAwsWiring,
  ports: readonly number[]
): { ports: number[]; resignConfigHostPath?: string } {
  const sidecar = sidecarOf(wiring);
  if (!sidecar || !ports.includes(sidecar.port)) return { ports: [...ports] };
  return {
    ports: ports.filter((p) => p !== sidecar.port),
    resignConfigHostPath: sidecar.configHostPath,
  };
}

export function isEmptyWorkloadAwsWiring(w: WorkloadAwsWiring): boolean {
  return w.mode === 'forward' && Object.keys(w.env).length === 0 && w.mounts.length === 0;
}

export function applyWorkloadAwsWiringToEnv(
  env: Readonly<Record<string, string>>,
  wiring: WorkloadAwsWiring,
  defaultCredentials?: CallerCredentials
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    Object.defineProperty(out, k, {
      value: v,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  let keepsException = false;
  for (const [k, v] of Object.entries(out)) {
    if (isLegacyAwsEmulatorSentinel(k, v)) {
      throw new Error(
        legacyAwsEmulatorSentinelMessage({ section: 'the container env', key: k, service: '' })
      );
    }
    if (!isRealAwsSentinel(k, v)) continue;
    if (wiring.mode === 'forward' && !wiring.mixed) {
      getLogger().debug(`${k}="${REAL_AWS_SENTINEL}" without --aws-emulator: dropped (a no-op).`);
      delete out[k];
      continue;
    }
    if (!wiring.mixed || k === 'AWS_ENDPOINT_URL') {
      throw new Error(
        `${k}="${REAL_AWS_SENTINEL}" reached a workload container under --aws-emulator without mixed-mode ` +
          'wiring. Mark exceptions in the --env-vars file, on an AWS_ENDPOINT_URL_<SERVICE> variable.'
      );
    }
    const region = out['AWS_REGION'] || out['AWS_DEFAULT_REGION'] || wiring.mixed.region;
    if (!region) {
      throw new Error(
        `${k}="${REAL_AWS_SENTINEL}" needs the workload's region to name the real endpoint, and none is set. ` +
          'Pass --region, or set AWS_REGION.'
      );
    }
    out[k] = realAwsEndpointFor(k.slice('AWS_ENDPOINT_URL_'.length), region);
    keepsException = true;
  }
  const setCreds = (c: CallerCredentials | undefined): void => {
    for (const k of CREDENTIAL_KEYS) delete out[k];
    if (!c) return;
    out['AWS_ACCESS_KEY_ID'] = c.accessKeyId;
    out['AWS_SECRET_ACCESS_KEY'] = c.secretAccessKey;
    if (c.sessionToken) out['AWS_SESSION_TOKEN'] = c.sessionToken;
  };
  if (wiring.mode === 'emulator') {
    const ownJavaToolOptions = out['JAVA_TOOL_OPTIONS'];
    const ownSqsEndpoint = out['AWS_ENDPOINT_URL_SQS'];
    for (const k of wiring.scrubEnvKeys) delete out[k];
    Object.assign(out, wiring.env);
    if (ownSqsEndpoint !== undefined) out['AWS_ENDPOINT_URL_SQS'] = ownSqsEndpoint;
    const javaToolOptions = wiring.env['JAVA_TOOL_OPTIONS'];
    if (javaToolOptions !== undefined) {
      out['JAVA_TOOL_OPTIONS'] = mergeJavaToolOptions(ownJavaToolOptions, javaToolOptions);
    }
    // Only emulator-STS triples cdk-local recorded may replace the emulator keys; never real
    // credentials.
    setCreds(emulatorIssuedCredentialsIn(env) ?? wiring.emulatorCredentials);
  } else if (wiring.mixed && !keepsException) {
    for (const k of EMULATOR_SCRUBBED_ENV_KEYS) delete out[k];
    delete out['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'];
    // `false`, not removed: an image ENV or config file could otherwise make the SDK skip the
    // endpoint.
    out['AWS_IGNORE_CONFIGURED_ENDPOINT_URLS'] = 'false';
    for (const [k, v] of Object.entries(wiring.env)) {
      if (out[k] === undefined) out[k] = v;
    }
    setCreds(wiring.mixed.emulatorCredentials);
  } else {
    // `false`, not removed: ignoring endpoint variables would send real credentials' calls to real
    // AWS.
    if (wiring.mixed) out['AWS_IGNORE_CONFIGURED_ENDPOINT_URLS'] = 'false';
    for (const [k, v] of Object.entries(wiring.env)) {
      if (out[k] === undefined) out[k] = v;
    }
    if (defaultCredentials && !out['AWS_ACCESS_KEY_ID']) setCreds(defaultCredentials);
  }
  // boto3 reads only AWS_DEFAULT_REGION, not AWS_REGION.
  if (out['AWS_REGION'] && !out['AWS_DEFAULT_REGION'])
    out['AWS_DEFAULT_REGION'] = out['AWS_REGION'];
  const sqsOrigin = awsEmulatorSqsOriginFor(out, wiring);
  if (sqsOrigin !== undefined) {
    const keys = rewriteSqsQueueUrlsInEnv(out, sqsOrigin);
    if (keys.length > 0) {
      getLogger().debug(
        `--aws-emulator: SQS queue URLs in ${keys.join(', ')} now point at ${sqsOrigin} (SQS is on AWS Emulator).`
      );
    }
  }
  return out;
}

function awsEmulatorSqsOriginFor(
  env: Readonly<Record<string, string>>,
  wiring: WorkloadAwsWiring
): string | undefined {
  if (wiring.mode !== 'emulator' && !wiring.mixed) return undefined;
  return sqsEmulatorOriginOf(env);
}

export function awsEmulatorSqsHostBlocks(
  finalEnv: Readonly<Record<string, string>>,
  wiring: WorkloadAwsWiring | undefined
): { host: string; ip: string }[] {
  if (!wiring || awsEmulatorSqsOriginFor(finalEnv, wiring) === undefined) return [];
  return realSqsHostnames(sqsBlockedRegionsFor(finalEnv)).map((host) => ({
    host,
    ip: '127.0.0.1',
  }));
}

export function envKeepsRealAwsException(
  env: Readonly<Record<string, string | undefined>>
): boolean {
  return Object.entries(env).some(([k, v]) => k !== 'AWS_ENDPOINT_URL' && isRealAwsSentinel(k, v));
}

export function workloadGetsEmulatorKeysOnly(
  env: Readonly<Record<string, string | undefined>>,
  wiring: WorkloadAwsWiring | undefined
): boolean {
  if (!wiring) return false;
  return (
    wiring.mode === 'emulator' || (wiring.mixed !== undefined && !envKeepsRealAwsException(env))
  );
}

export async function resolveHostDefaultCredentials(
  opts: { profile?: string | undefined } = {}
): Promise<CallerCredentials | undefined> {
  const name = assumedRoleRecorded() ? profileName(process.env, opts.profile) : opts.profile;
  const key = `${assumedRoleRecorded() ? 'noenv' : 'chain'}:${name ?? ''}`;
  const miss = chainMisses.get(key);
  if (miss !== undefined && Date.now() - miss < CHAIN_MISS_TTL_MS) return undefined;
  let provider = chainProviders.get(key);
  if (!provider) {
    const { defaultProvider } = await import('@aws-sdk/credential-provider-node');
    // `ignoreCache` makes a retry see profiles or keys written since the SDK cached the files.
    provider = defaultProvider({ ...(name ? { profile: name } : {}), ignoreCache: true });
    chainProviders.set(key, provider);
  }
  try {
    const c = await provider();
    chainMisses.delete(key);
    return {
      accessKeyId: c.accessKeyId,
      secretAccessKey: c.secretAccessKey,
      ...(c.sessionToken ? { sessionToken: c.sessionToken } : {}),
    };
  } catch (err) {
    chainMisses.set(key, Date.now());
    getLogger().debug(
      `No credentials from the host default chain for workload containers: ${describeCredentialLoadFailure(err)}`
    );
    return undefined;
  }
}

export const HOST_DEFAULT_CREDENTIALS_MISS_TTL_MS = 60_000;
const CHAIN_MISS_TTL_MS = HOST_DEFAULT_CREDENTIALS_MISS_TTL_MS;
const chainProviders = new Map<string, AwsCredentialIdentityProvider>();
const chainMisses = new Map<string, number>();
let active: WorkloadAwsWiring | undefined;
let exitHookInstalled = false;

export function getActiveWorkloadAwsWiring(): WorkloadAwsWiring | undefined {
  return active;
}

export function setActiveWorkloadAwsWiring(wiring: WorkloadAwsWiring | undefined): void {
  if (active && active !== wiring) active.dispose();
  active = wiring;
  if (wiring && !exitHookInstalled) {
    exitHookInstalled = true;
    process.once('exit', () => active?.dispose());
  }
}

interface RoleSessionCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
}

const emulatorIssued = new Map<string, RoleSessionCredentials>();

export function roleHopsGoToAwsEmulator(): boolean {
  return active?.mode === 'emulator' && getAwsEndpointOverride() !== undefined;
}

export function keepEmulatorIssuedCredentials<T extends RoleSessionCredentials>(creds: T): T {
  if (roleHopsGoToAwsEmulator()) {
    emulatorIssued.set(creds.accessKeyId, {
      accessKeyId: creds.accessKeyId,
      secretAccessKey: creds.secretAccessKey,
      sessionToken: creds.sessionToken,
    });
  }
  return creds;
}

export function emulatorIssuedCredentials(
  creds: { accessKeyId?: string; secretAccessKey?: string; sessionToken?: string } | undefined
): RoleSessionCredentials | undefined {
  const id = creds?.accessKeyId;
  const recorded = id === undefined ? undefined : emulatorIssued.get(id);
  return recorded &&
    recorded.secretAccessKey === creds?.secretAccessKey &&
    recorded.sessionToken === creds.sessionToken
    ? recorded
    : undefined;
}

function emulatorIssuedCredentialsIn(
  env: Readonly<Record<string, string | undefined>>
): RoleSessionCredentials | undefined {
  const accessKeyId = env['AWS_ACCESS_KEY_ID'];
  if (accessKeyId === undefined) return undefined;
  return emulatorIssuedCredentials({
    accessKeyId,
    secretAccessKey: env['AWS_SECRET_ACCESS_KEY'] ?? '',
    sessionToken: env['AWS_SESSION_TOKEN'] ?? '',
  });
}

export function stateRoleRecordIsEmulatorSide(realSideUnread = false): boolean {
  return active?.mixed !== undefined && (realSideUnread || isAwsServiceRoutedToEmulator('IAM'));
}

export function stateProvenanceKnown(
  record: { realSideLogicalIds?: readonly string[] | undefined } | undefined
): boolean {
  return active?.mixed !== undefined && record?.realSideLogicalIds !== undefined;
}

export function stateRecordIsEmulatorCopy(
  record: { realSideLogicalIds?: readonly string[] | undefined } | undefined,
  logicalId: string
): boolean {
  if (active?.mixed === undefined || record?.realSideLogicalIds === undefined) return false;
  return !record.realSideLogicalIds.includes(logicalId);
}

export function resetWorkloadAwsWiringForTest(): void {
  emulatorIssued.clear();
  active?.dispose();
  active = undefined;
  chainProviders.clear();
  chainMisses.clear();
  setAwsEndpointOverride(undefined);
  setAwsEmulatorServiceRouting(undefined);
}

export interface WorkloadAwsWiringCommandOptions {
  awsEmulator?: string | boolean | undefined;
  caBundle?: string | undefined;
  profile?: string | undefined;
  pull?: boolean | undefined;
  envVars?: string | undefined;
  singleWorkload?: boolean | undefined;
}

export function awsEmulatorEnvName(): string {
  const { envPrefix } = getEmbedConfig();
  return envPrefix === 'CDKL' ? 'CDK_LOCAL_AWS_EMULATOR' : `${envPrefix}_AWS_EMULATOR`;
}

export function resolveAwsEmulatorOption(
  flag: string | boolean | undefined,
  env: NodeJS.ProcessEnv = process.env
): string | true | undefined {
  if (typeof flag === 'string' && flag !== '') return flag;
  if (flag === true) return true;
  const raw = (env[awsEmulatorEnvName()] ?? '').trim();
  if (raw === '' || /^(0|false)$/i.test(raw)) return undefined;
  return /^(1|true)$/i.test(raw) ? true : raw;
}

/** Call before any AWS client is built. */
export async function activateWorkloadAwsWiring(
  options: WorkloadAwsWiringCommandOptions
): Promise<WorkloadAwsWiring> {
  const awsEmulator = resolveAwsEmulatorOption(options.awsEmulator);
  const scan = readAwsEmulatorEnvVarsFile(options.envVars);
  validateAwsEmulatorEnvVars(scan, awsEmulator !== undefined);
  const { overrides } = scan;
  const wiring = await resolveWorkloadAwsWiring({
    awsEmulator,
    caBundle: options.caBundle,
    profile: options.profile,
    skipPull: options.pull === false,
    ...(awsEmulator !== undefined && { realAwsExceptions: scan.exceptions }),
  });
  setActiveWorkloadAwsWiring(wiring);
  if (wiring.mixed) {
    setAwsEndpointOverride(undefined);
    setAwsEmulatorServiceRouting({
      realServices: wiring.mixed.realServices,
      override: wiring.mixed.emulatorClientOverride,
      envOverrides: overrides,
    });
    if (!options.singleWorkload)
      getLogger().info(
        `Mixed mode: every AWS call goes to AWS Emulator at ${wiring.mixed.emulatorEndpoint.url} (signed with ` +
          `its keys), except the services --env-vars marks "${REAL_AWS_SENTINEL}" for a workload, which go to real ` +
          `AWS with your real credentials, for that workload and for ${getEmbedConfig().productName}'s own calls ` +
          `for it: ${describeRealAwsExceptions(scan.exceptions)}. A workload with no exception gets AWS ` +
          "Emulator's keys only."
      );
  } else if (wiring.mode === 'emulator' && wiring.emulatorEndpoint) {
    setAwsEmulatorServiceRouting(undefined);
    setAwsEndpointOverride({
      endpoint: wiring.emulatorEndpoint.url,
      ...(wiring.caHostPath ? { caPem: readFileSync(wiring.caHostPath, 'utf8') } : {}),
      ...(wiring.emulatorCredentials ? { credentials: wiring.emulatorCredentials } : {}),
    });
    getLogger().info(
      `Using AWS Emulator at ${wiring.emulatorEndpoint.url} for ${getEmbedConfig().productName}'s AWS calls and every workload container.`
    );
  } else {
    setAwsEndpointOverride(undefined);
    setAwsEmulatorServiceRouting(undefined);
  }
  return wiring;
}

export function logMixedModeForWorkload(workload: AwsEmulatorWorkload, label: string): void {
  const mixed = active?.mixed;
  if (!mixed) return;
  const services = awsEmulatorRealServices(workload) ?? [];
  const at = `AWS Emulator at ${mixed.emulatorEndpoint.url}`;
  if (services.length === 0) {
    getLogger().info(
      `Mixed mode: ${label} keeps no "${REAL_AWS_SENTINEL}" exception in --env-vars, so every AWS call it makes ` +
        `goes to ${at}, with its keys only.`
    );
    return;
  }
  getLogger().info(
    `Mixed mode: every AWS call of ${label} goes to ${at} (signed with its keys) except ` +
      `${services.join(', ')}, which go to real AWS with your real credentials, for the workload and for ` +
      `${getEmbedConfig().productName}'s own calls for it.`
  );
}

let stateSourceHintShown = false;

export function takeAwsEmulatorStateSourceHint(): string | undefined {
  const wiring = active;
  if (stateSourceHintShown || !wiring || (wiring.mode !== 'emulator' && !wiring.mixed)) {
    return undefined;
  }
  stateSourceHintShown = true;
  const { cliName, productName, deployCommand } = getEmbedConfig();
  const fromState =
    deployCommand !== undefined
      ? `--from-state (the stack deployed into AWS Emulator with \`${deployCommand} --aws-emulator\`)`
      : cliName === 'cdkl'
        ? "a host CLI's --from-state (the stack deployed into AWS Emulator with that host's own deploy)"
        : `--from-state (the stack deployed into AWS Emulator with ${productName}'s own deploy and --aws-emulator)`;
  return (
    'Under --aws-emulator, the environment variables above that reference a resource need deployed names: ' +
    `pass ${fromState}, or --from-cfn-stack (the stack deployed into AWS Emulator with \`cdk deploy\`), ` +
    'or set the values with --env-vars.'
  );
}

export function resetAwsEmulatorStateSourceHintForTest(): void {
  stateSourceHintShown = false;
}

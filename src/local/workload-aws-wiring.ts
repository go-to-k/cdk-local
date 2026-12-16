// AWS endpoint / trust / credential wiring for workload containers.
//
// One process-wide object decides, per command run, what every workload
// container (Lambda, ECS, web function, MicroVM, AgentCore) receives on top of
// what its own command assembled:
//
//   - the host's endpoint override (`AWS_ENDPOINT_URL`,
//     `AWS_ENDPOINT_URL_<SERVICE>`, the profile's `endpoint_url`), forwarded
//     by default. A loopback endpoint keeps its URL; a loopback-forwarding
//     sidecar (`loopback-forwarder.ts`) makes it reachable inside the
//     container.
//   - a CA bundle (`--ca-bundle`, the host's `AWS_CA_BUNDLE`, or the profile's
//     `ca_bundle`), bind-mounted read-only with every runtime's trust variable
//     pointed at it.
//   - credentials from the host's default chain when the command's own flags
//     gave the container none.
//   - under `--aws-emulator`: the endpoint, ITS credentials only (the
//     host's real ones are scrubbed), its CA, and the emulator hygiene
//     variables. cdk-local's own AWS clients are pointed at the endpoint too.
//     Java gets the run's `truststore.p12` through `JAVA_TOOL_OPTIONS`, since
//     the JVM reads none of the PEM trust variables.
//   - under `--aws-emulator` with a `"real-aws"` exception in `--env-vars`
//     (mixed mode, `aws-emulator-mixed-mode.ts`): the global endpoint is the
//     re-signing sidecar, so every service still reaches the emulator; each
//     excepted service gets its real regional endpoint in its own
//     `AWS_ENDPOINT_URL_<SERVICE>`; a workload whose env keeps an exception
//     holds the developer's real identity, any other one the emulator's keys
//     only; and a CA bundle trusts the sidecar's per-run CA, the emulator's
//     and the public roots. cdk-local's own clients route per service too.
//
// The docker-run layer applies it (`runDetached`, the ECS task runner), so
// each command only activates it; a host CLI that embeds cdk-local calls the
// same exported functions.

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

/** Variables a container's runtimes read for a custom CA bundle. */
export const CA_TRUST_ENV_KEYS = [
  'AWS_CA_BUNDLE',
  'NODE_EXTRA_CA_CERTS',
  'REQUESTS_CA_BUNDLE',
  'SSL_CERT_FILE',
] as const;

/**
 * The subset of {@link CA_TRUST_ENV_KEYS} set for a CA bundle that only the
 * host's AWS configuration names (`AWS_CA_BUNDLE`, a profile's `ca_bundle`):
 * the variables that ADD to a runtime's trust instead of replacing it.
 */
export const HOST_CA_TRUST_ENV_KEYS = ['AWS_CA_BUNDLE', 'NODE_EXTRA_CA_CERTS'] as const;

/**
 * Variables removed from a container's env under `--aws-emulator`: each
 * can point an SDK at real credentials (a host profile name, a host
 * credentials / config file, a web-identity role).
 */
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

/** A parsed endpoint URL. */
export interface ParsedAwsEndpoint {
  /** The URL as given, trailing slash removed. */
  url: string;
  hostname: string;
  port: number;
  /** True for `localhost` / `127.0.0.0/8` / `::1`. */
  loopback: boolean;
}

/**
 * An endpoint value as it may appear in a message: everything up to the LAST
 * `@` (userinfo) becomes `***`, and so does everything after the first `?` or
 * `#` that follows. Anchoring on the last `@` needs no URL parse, so a value
 * the parser rejects (no scheme, a stray `\`, a `/` or `?` inside the
 * password) cannot carry its credentials past it; a `@` in a path or query
 * over-masks the host, the safe direction. Only an `http(s):` prefix is kept
 * ahead of the mask: in `AKIA:secret@host` the `AKIA:` is userinfo, not a
 * scheme. Quoted / escaped for display.
 */
export function displayEndpointValue(value: string): string {
  const scheme = /^\s*https?:[/\\]*/i.exec(value)?.[0] ?? '';
  let rest = value.slice(scheme.length);
  const at = rest.lastIndexOf('@');
  if (at >= 0) rest = `***${rest.slice(at)}`;
  const tail = rest.search(/[?#]/);
  if (tail >= 0) rest = `${rest.slice(0, tail + 1)}***`;
  return displayUntrustedValue(`${scheme}${rest}`);
}

/**
 * Parse and validate an endpoint URL (`https://127.0.0.1:9297`). Throws a
 * user-facing error for anything that is not an `http(s)` URL without
 * credentials, path or query. The error never echoes the value's userinfo or
 * query ({@link displayEndpointValue}).
 */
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

/** The INI sections of an AWS config / credentials file. Minimal parser. */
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

/** What a local AWS Emulator run wrote for one port. */
export interface EmulatorRunFiles {
  /** `~/.aws/emulator/<port>` */
  dir: string;
  /** True when the run directory exists (an AWS Emulator owns the port). */
  present: boolean;
  /** The run's keys (absent when the emulator runs with `--auth off`). */
  credentials?: CallerCredentials;
  /** Host path of the run's `ca.pem`, when present. */
  caPath?: string;
  /** Host path of the run's `truststore.p12` (the same CA, for Java), when present. */
  truststorePath?: string;
}

/**
 * Read `~/.aws/emulator/<port>/{emulator_credentials, ca.pem, truststore.p12}` — the files an
 * AWS Emulator run writes for its port. Never throws: missing or unreadable
 * files leave the field undefined.
 *
 * Host-side use case: a host CLI's own `--aws-emulator` handling reads the
 * same credentials for its own clients.
 */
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

/** Placeholder keys for an endpoint that serves unsigned requests (`--auth off`). */
export const AUTH_OFF_PLACEHOLDER_CREDENTIALS: CallerCredentials = Object.freeze({
  accessKeyId: 'EMULATORAUTHOFF00000',
  secretAccessKey: '0000000000000000000000000000000000000000',
});

function profileName(env: NodeJS.ProcessEnv, profile: string | undefined): string {
  return profile || env['AWS_PROFILE'] || env['AWS_DEFAULT_PROFILE'] || 'default';
}

/**
 * The active profile's `endpoint_url` / `ca_bundle` /
 * `ignore_configured_endpoint_urls` from the shared config file
 * (`AWS_CONFIG_FILE`, else `~/.aws/config`). Never throws.
 */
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

/**
 * Whether the host SDK ignores every configured endpoint: the env
 * `AWS_IGNORE_CONFIGURED_ENDPOINT_URLS` when set, else the active profile's
 * `ignore_configured_endpoint_urls` (the SDKs' own precedence).
 */
function ignoresConfiguredEndpointUrls(
  env: NodeJS.ProcessEnv,
  profile: string | undefined,
  homeDir: string | undefined
): boolean {
  const fromEnv = (env['AWS_IGNORE_CONFIGURED_ENDPOINT_URLS'] ?? '').trim();
  if (fromEnv !== '') return fromEnv.toLowerCase() === 'true';
  return readProfileEndpointSettings(env, profile, homeDir).ignoreConfiguredEndpointUrls === true;
}

/**
 * The endpoint overrides the host carries, as container env entries:
 * `AWS_ENDPOINT_URL` and every `AWS_ENDPOINT_URL_<SERVICE>` from `env`, plus
 * the active profile's `endpoint_url` as `AWS_ENDPOINT_URL` when the env sets
 * none. Empty when the host SDK ignores configured endpoints
 * (`AWS_IGNORE_CONFIGURED_ENDPOINT_URLS=true`, else the profile's
 * `ignore_configured_endpoint_urls = true`). Values that are not http(s) URLs
 * are skipped with a warning.
 */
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

/** A bind mount the wiring adds to every workload container (always read-only). */
export interface WorkloadMount {
  hostPath: string;
  containerPath: string;
}

/**
 * Mixed mode (`--aws-emulator` plus at least one `"real-aws"` exception in
 * `--env-vars`). The wiring's `mode` is `forward`: every service still
 * reaches the emulator, through the re-signing sidecar on the global
 * `AWS_ENDPOINT_URL`, except the excepted ones, which get their real endpoint.
 */
export interface MixedModeWiring {
  /** Every endpoint service id an exception names, in any section, sorted: `['SECRETS_MANAGER']`. */
  realServices: string[];
  /** The AWS Emulator `--aws-emulator` names. */
  emulatorEndpoint: ParsedAwsEndpoint;
  /** The port the re-signing sidecar listens on inside each workload. */
  resignPort: number;
  /** A workload's global `AWS_ENDPOINT_URL`: `https://127.0.0.1:<resignPort>`. */
  resignEndpoint: string;
  /**
   * The ONLY credentials a workload whose final env keeps no exception
   * receives (its real ones are removed), as under `--aws-emulator` alone.
   */
  emulatorCredentials: CallerCredentials;
  /** The host's region: the real endpoints' region for a workload env that names none. */
  region?: string;
  /**
   * Host path of the sidecar's config (JSON, mode 0600, in a 0700 temp dir):
   * its TLS key, the emulator's keys. Mounted read-only into the forwarder
   * container; removed by `dispose`.
   */
  resignConfigHostPath: string;
  /**
   * For host-side clients that read the emulator (per-service name
   * resolution, and every own client of a service that is not excepted): its
   * endpoint, CA and keys. Never installed process-wide;
   * `activateWorkloadAwsWiring` installs it per service
   * (`setAwsEmulatorServiceRouting`).
   */
  emulatorClientOverride: AwsEndpointOverride;
}

/**
 * The AWS Emulator sidecar inside each workload's network namespace
 * (`emulator-resign-sidecar.ts`), in both `--aws-emulator` modes. Mixed mode:
 * the global `AWS_ENDPOINT_URL`, re-signing every request. Full emulator mode:
 * `AWS_ENDPOINT_URL_SQS` only, a passthrough that rewrites the SQS queue URLs
 * in the emulator's responses to itself (go-to-k/cdk-local#910).
 */
export interface AwsEmulatorSidecarWiring {
  /** The port it listens on, inside the workload's namespace. */
  port: number;
  /** `https://127.0.0.1:<port>`: what a workload env points at. */
  endpoint: string;
  /** The emulator it forwards to. */
  upstream: ParsedAwsEndpoint;
  /** Host path of its config (JSON, mode 0600, in a 0700 temp dir); removed by `dispose`. */
  configHostPath: string;
  /** True in full emulator mode: requests go upstream unchanged, never re-signed. */
  passthrough: boolean;
}

/** The resolved wiring. Treat as immutable. */
export interface WorkloadAwsWiring {
  /** `emulator` under `--aws-emulator` alone, else `forward` (mixed mode included). */
  mode: 'forward' | 'emulator';
  /** Set in mixed mode ({@link MixedModeWiring}). */
  mixed?: MixedModeWiring;
  /**
   * The AWS Emulator sidecar ({@link AwsEmulatorSidecarWiring}): always in
   * mixed mode, and in full emulator mode with an https AWS Emulator whose run
   * wrote its `ca.pem`.
   */
  sidecar?: AwsEmulatorSidecarWiring;
  /** The endpoint under `emulator` mode. */
  emulatorEndpoint?: ParsedAwsEndpoint;
  /**
   * Env entries for every container. Under `forward` they are defaults (a key
   * the command already set wins); under `emulator` they are forced.
   */
  env: Record<string, string>;
  /** Keys removed from the container env (emulator mode). */
  scrubEnvKeys: readonly string[];
  /** Read-only bind mounts (the CA bundle). */
  mounts: WorkloadMount[];
  /** Loopback ports the forwarder must serve inside each container. */
  loopbackPorts: number[];
  /** Probe the endpoint's `/__admin/health` from the container network. */
  probeHealth: boolean;
  /** Host path of the CA bundle file (mounted, and used by the probe). */
  caHostPath?: string;
  /** `--no-pull`: the loopback forwarder image is not pulled. */
  skipPull?: boolean;
  /**
   * Under `emulator` mode: the ONLY credentials a container receives
   * (undefined → the container gets none). Unused under `forward`.
   */
  emulatorCredentials?: CallerCredentials;
  /** Remove temp files. Idempotent. */
  dispose: () => void;
  /**
   * Hand the temp directories (CA bundle, Java trust store, sidecar config)
   * to the caller: `dispose` and the exit hook no longer remove them, and a
   * later run's stale-dir sweep skips them. For containers that outlive the
   * process (`run-task --detach`); the caller removes each returned absolute
   * path with `removeKeptWorkloadTempDir` once nothing mounts it. A second
   * call returns `[]`. Always set by {@link resolveWorkloadAwsWiring}; absent
   * only on a hand-built wiring, which owns no temp dir.
   */
  keepTempFiles?: () => string[];
}

/** Inputs to {@link resolveWorkloadAwsWiring}. */
export interface ResolveWorkloadAwsWiringOptions {
  /**
   * `--aws-emulator [url]`: `true` selects {@link DEFAULT_AWS_EMULATOR_URL}; a
   * URL's port selects the run directory `~/.aws/emulator/<port>/`.
   */
  awsEmulator?: string | true | undefined;
  /** `--ca-bundle <file>`. */
  caBundle?: string | undefined;
  /** `--profile`. */
  profile?: string | undefined;
  /** Environment to read (default `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Home directory (default `os.homedir()`). */
  homeDir?: string;
  /**
   * Host-side health probe of the emulator (default {@link probeAwsEmulatorHealth}).
   * Resolves `undefined` when healthy, else a short reason.
   */
  probeHealth?: (url: string, caPath: string | undefined) => Promise<string | undefined>;
  /**
   * Host-side probe of the emulator's SQS queue URLs (default
   * {@link probeAwsEmulatorQueueUrls}). `'local'` skips the full-mode SQS
   * sidecar.
   */
  probeQueueUrls?: (
    url: string,
    caPath: string | undefined,
    credentials: CallerCredentials,
    region: string
  ) => Promise<'local' | 'real' | undefined>;
  /** `--no-pull`: never pull the loopback forwarder image. */
  skipPull?: boolean | undefined;
  /**
   * The `"real-aws"` exceptions of the run's `--env-vars` file
   * (`readAwsEmulatorEnvVarsFile`). With `awsEmulator` and at least one the
   * wiring is mixed mode; validate them first with `validateAwsEmulatorEnvVars`.
   */
  realAwsExceptions?: readonly RealAwsException[] | undefined;
}

/**
 * Path of the AWS Emulator's Java trust store inside workload containers.
 *
 * Host-side use case: a host CLI that assembles its own container mounts
 * names the same path.
 */
export function getContainerJavaTruststorePath(): string {
  return `${getEmbedConfig().awsBindMountPath}/truststore.p12`;
}

/**
 * The `JAVA_TOOL_OPTIONS` that point a JVM at a password-less PKCS12 trust
 * store. The JVM reads none of the PEM variables in {@link CA_TRUST_ENV_KEYS},
 * so the AWS SDK for Java needs this to trust AWS Emulator's certificate.
 *
 * Host-side use case: a host CLI's own `--aws-emulator` env for a JVM it starts.
 */
export function javaTruststoreToolOptions(containerPath: string): string {
  return `-Djavax.net.ssl.trustStore=${containerPath} -Djavax.net.ssl.trustStoreType=PKCS12`;
}

/**
 * Combine a container's own `JAVA_TOOL_OPTIONS` with the wiring's. A value
 * that already names a trust store wins as-is (the user chose one); any other
 * value keeps its options and gets the wiring's appended.
 *
 * Host-side use case: a host CLI that sets `JAVA_TOOL_OPTIONS` on a container
 * env it assembles itself, without dropping the function's own JVM options.
 */
export function mergeJavaToolOptions(existing: string | undefined, wiring: string): string {
  const own = (existing ?? '').trim();
  if (own === '') return wiring;
  if (/-Djavax\.net\.ssl\.trustStore=/.test(own)) return own;
  return `${own} ${wiring}`;
}

/**
 * Copy the emulator's `truststore.p12` into a fresh temp file, mode 0644: the
 * run directory is private to the host user, and the container user may be
 * another one. Unlike {@link writeCaBundleFile} it copies the file as-is (it is
 * binary PKCS12): AWS Emulator's `truststore.p12` holds the run's CA
 * certificate only, no private key.
 */
function copyTruststoreFile(source: string): TempDirFile {
  const bytes = readFileSync(source);
  const dir = mkdtempSync(path.join(tmpdir(), `${getEmbedConfig().productName}-truststore-`));
  const hostPath = path.join(dir, 'truststore.p12');
  writeFileSync(hostPath, bytes, { mode: 0o644 });
  return { hostPath, dir };
}

/** A file alone in its own temp dir; removing the dir disposes it. */
interface TempDirFile {
  hostPath: string;
  dir: string;
}

/** Path of the CA bundle inside workload containers. */
export function getContainerCaBundlePath(): string {
  return `${getEmbedConfig().awsBindMountPath}/ca-bundle.pem`;
}

function expandHome(p: string, homeDir: string): string {
  return p === '~' ? homeDir : p.startsWith('~/') ? path.join(homeDir, p.slice(2)) : p;
}

/**
 * Write `source`'s PEM followed by the public root CAs Node.js ships into a
 * fresh temp file, mode 0644 (a CA bundle is public, and the container user
 * may not be the host user). Appending the public roots keeps the variables
 * that REPLACE a runtime's trust store (`SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`,
 * `AWS_CA_BUNDLE`) from cutting the workload off from every other HTTPS host.
 * `extraCertsPem` adds more certificates (mixed mode: the re-signing
 * sidecar's per-run CA); with no `source` the bundle holds only those.
 */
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
    // Certificates only: a "fullchain + key" PEM must not put its PRIVATE KEY
    // into a world-readable file mounted into every container.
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

/** The URL `--aws-emulator` uses when given no value: AWS Emulator's default. */
export const DEFAULT_AWS_EMULATOR_URL = 'https://127.0.0.1:9297';

/**
 * `GET <url>/__admin/health` from the host, trusting `caPath` (the run's
 * `ca.pem`) on top of the public roots. Resolves `undefined` on HTTP 200, else
 * a short reason (`ECONNREFUSED`, `HTTP_503`, a TLS error code). Never throws.
 *
 * Host-side use case: a host CLI's own `--aws-emulator` pre-flight.
 */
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

/**
 * What an AWS Emulator's SQS queue URLs name, read from one `ListQueues`
 * (`MaxResults: 1`, read-only) signed with the emulator's keys: `'local'`
 * when the URL's host is not a real AWS host (aws/aws-emulator#25 fixed, from
 * 1.0.580: the URL names the endpoint the request reached), `'real'` for a
 * real-shaped `sqs.<region>.amazonaws.com` URL. `undefined` when no queue
 * exists in `region` or the request fails: nothing to judge by. Never throws.
 *
 * Host-side use case: a host CLI deciding, as {@link resolveWorkloadAwsWiring}
 * does, whether its workloads need the SQS queue URL sidecar.
 */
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
      // One deadline for the whole exchange: a socket timer re-arms on every
      // chunk, so a slowly dribbling answer would never end.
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

/** The error for an emulator the host cannot reach. */
function describeEmulatorUnreachable(ep: ParsedAwsEndpoint, reason: string): string {
  return (
    `--aws-emulator ${ep.url}: no AWS Emulator answers its health check at ${ep.url}/__admin/health ` +
    `(${reason}). Check that it is running on port ${ep.port} (\`aws-emulator -p ${ep.port}\`, or its ` +
    `Docker image published with \`-p 127.0.0.1:${ep.port}:${ep.port}\`), that the URL's port matches, and ` +
    `that it listens on an address this machine reaches (\`-b\`).`
  );
}

/** How old an orphaned re-signing config dir must be before a later run removes it. */
export const STALE_RESIGN_DIR_AGE_MS = 3 * 60 * 60 * 1000;

/**
 * Remove re-signing config dirs (emulator keys + the sidecar's TLS key) that a
 * killed run left behind: `<tmpdir>/<product>-resign-*` owned by this user,
 * older than {@link STALE_RESIGN_DIR_AGE_MS}, whose owning process (its
 * `owner.pid`) is gone. A running sidecar already holds its config in memory,
 * so removing the file cannot break one. Best effort: never throws, never
 * touches another user's dir or one without a readable dead owner.
 */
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
      // lstat: a symlink planted under the prefix is skipped, never followed.
      const st = lstatSync(full);
      if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) continue;
      if (now - st.mtimeMs < STALE_RESIGN_DIR_AGE_MS) continue;
      // Handed over to a detached task (keepTempFiles): its owner removes it.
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

/**
 * Write the sidecar's config (its TLS key, and in mixed mode the emulator's
 * keys): a 0700 directory holding one 0600 file, mounted read-only, removed by
 * `dispose`. Returns the file's path. A SIGKILLed run cannot dispose: this
 * first cleans up what such runs left behind.
 */
function writeSidecarConfig(config: ResignSidecarConfig, tempDirs: string[]): string {
  sweepStaleResignDirs();
  const dir = mkdtempSync(path.join(tmpdir(), `${getEmbedConfig().productName}-resign-`));
  tempDirs.push(dir);
  writeFileSync(path.join(dir, 'owner.pid'), String(process.pid), { mode: 0o600 });
  const configPath = path.join(dir, 'resign.json');
  writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  return configPath;
}

/** The PEM certificates of each readable file in `sources`, deduplicated by path. */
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

/**
 * Write a Java trust store (PKCS#12, no password, mode 0644: certificates
 * only) holding `pems` into a fresh temp dir.
 */
function writeJavaTrustStoreFile(pems: readonly string[]): TempDirFile {
  const dir = mkdtempSync(path.join(tmpdir(), `${getEmbedConfig().productName}-truststore-`));
  const hostPath = path.join(dir, 'truststore.p12');
  writeFileSync(hostPath, buildJavaTrustStore(pems), { mode: 0o644 });
  return { hostPath, dir };
}

/**
 * The mixed-mode branch of {@link resolveWorkloadAwsWiring}: per-run TLS
 * material for the re-signing sidecar, its 0600 config, a CA bundle that
 * trusts the sidecar's CA and the emulator's (plus the public roots, so the
 * excepted services' real endpoints stay reachable), and the sidecar as every
 * workload's global `AWS_ENDPOINT_URL`. Host endpoint overrides are NOT
 * forwarded: a host `AWS_ENDPOINT_URL_<SERVICE>` would otherwise take that
 * service around the emulator, with the real identity's signature.
 */
function resolveMixedModeWiring(args: {
  ep: ParsedAwsEndpoint;
  services: string[];
  credentials: CallerCredentials;
  /** Every CA the emulator's certificate may chain to: the run's `ca.pem`, `--ca-bundle`, `AWS_CA_BUNDLE`. */
  caSources: string[];
  tempDirs: string[];
  dispose: () => void;
  keepTempFiles: () => string[];
  skipPull: boolean | undefined;
  /** The host's region, for a SigV4a request that names none (`*`). */
  region: string | undefined;
}): WorkloadAwsWiring {
  const { ep, services, credentials, caSources, tempDirs } = args;
  const resignEndpoint = `https://127.0.0.1:${MIXED_MODE_RESIGN_PORT}`;
  // Kept together, never one instead of another: a `--ca-bundle` for a
  // corporate proxy must not drop the trust in the emulator's own CA.
  const caPems = readPemCertificates(caSources);
  const upstreamCaPem = caPems.length > 0 ? caPems.join('\n') : undefined;
  // The CA's private key never leaves createMixedModeTlsMaterials.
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
    // The global endpoint carries every service without an exception to the
    // sidecar; the hygiene variables match `--aws-emulator` alone.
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

/**
 * Resolve the wiring for one command run. Pure apart from reading the
 * emulator run files / CA source and writing the CA temp file.
 *
 * Host-side use case: a host CLI computes the same wiring for the containers
 * it starts itself, then applies it with {@link applyWorkloadAwsWiringToEnv}
 * and {@link startLoopbackForwarder}.
 */
export async function resolveWorkloadAwsWiring(
  opts: ResolveWorkloadAwsWiringOptions
): Promise<WorkloadAwsWiring> {
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? homedir();
  // Every temp file lives alone in its own dir: removing the dir disposes it.
  const tempDirs: string[] = [];
  const dispose = (): void => {
    for (const dir of tempDirs.splice(0)) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
  };
  const keepTempFiles = (): string[] => {
    // Either step alone keeps sweepStaleResignDirs off the dir: it skips one
    // with the marker, and one without an owner.pid. A dir is handed over even
    // if both fail, never removed under a container; removing it is then the
    // user's (the caller prints the path).
    for (const dir of tempDirs) {
      for (const [what, step] of [
        // The marker removeKeptWorkloadTempDir requires.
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
      // AWS Emulator's own guidance: keep the IP. A host NAME (`localhost`)
      // makes the JS / Java / Go SDKs address S3 virtual-hosted style.
      if (ep.hostname === 'localhost') {
        ep.hostname = '127.0.0.1';
        ep.url = ep.url.replace('//localhost', '//127.0.0.1');
      }
      const run = readEmulatorRunFiles(ep.port, homeDir);
      const caSource = opts.caBundle || run.caPath || env['AWS_CA_BUNDLE'];
      const mixedServices = realAwsServicesOf(opts.realAwsExceptions ?? []);
      // Mixed mode keeps every CA (a `--ca-bundle` may be a corporate proxy's),
      // so the probe trusts the run's own CA first.
      const probeCa = mixedServices.length > 0 ? run.caPath || caSource : caSource;
      const failure = await (opts.probeHealth ?? probeAwsEmulatorHealth)(
        ep.url,
        probeCa ? expandHome(probeCa, homeDir) : undefined
      );
      if (failure) throw new Error(describeEmulatorUnreachable(ep, failure));
      let credentials: CallerCredentials;
      if (run.credentials) credentials = run.credentials;
      else {
        // Healthy but no keys file: the emulator runs with `--auth off` and
        // accepts any signature. Fixed placeholder keys, never real ones.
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
          // The run's CA only matters for an https emulator; the host's CAs
          // also serve real AWS (a TLS-inspecting proxy), so they stay either way.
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
      // The SQS sidecar (go-to-k/cdk-local#910): AWS Emulator's queue URLs name
      // real SQS, and the JavaScript SDK follows them. Only for an https AWS
      // Emulator whose run wrote its CA (the sidecar verifies it upstream), and
      // for a host only once it opted in (`awsEmulatorSqsSidecar`). An
      // emulator whose queue URLs are already local (aws/aws-emulator#25,
      // 1.0.580 and later) needs none (go-to-k/cdk-local#935); with no queue
      // to judge by, or an answer that fails, the sidecar stays.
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
      // Java reads none of the PEM variables: mount a PKCS12 trust store of the
      // same CA (the run's own `truststore.p12`, or with the SQS sidecar one
      // that also holds the sidecar's CA) and point the JVM at it. AWS
      // Emulator's `truststore.p12` holds exactly the certificate in its
      // `ca.pem`, so the rebuilt store trusts what the copy did, plus the
      // sidecar's CA.
      let java: { mount: WorkloadMount; env: Record<string, string> } | undefined;
      if (run.truststorePath && https) {
        // Optional: an unreadable trust store skips only the Java wiring.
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
          // SQS goes through the sidecar; every other service straight to the emulator.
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
      // A host-configured bundle that cannot be used is skipped with a warning
      // rather than failing every command (the JS SDK never read it). On the
      // host it governs AWS traffic only, so only the ADDITIVE variables are
      // set: `SSL_CERT_FILE` / `REQUESTS_CA_BUNDLE` would REPLACE a handler's
      // trust store for every other HTTPS host too.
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

/**
 * The wiring's AWS Emulator sidecar. A mixed-mode wiring built without the
 * `sidecar` field (by a host, before it existed) still names one in `mixed`.
 */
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

/**
 * The wiring's loopback ports that a container's FINAL env still points at
 * (`AWS_ENDPOINT_URL*`): when the template or `--env-vars` replaced the
 * forwarded endpoint, its port needs no forwarder. Under `--aws-emulator` the
 * sidecar's port is among them when the env uses it, together with the
 * emulator's loopback port (the sidecar's upstream).
 */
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
      /* not a URL: nothing to forward */
    }
  }
  const sidecar = sidecarOf(wiring);
  if (sidecar && used.has(sidecar.port) && sidecar.upstream.loopback) {
    used.add(sidecar.upstream.port);
  }
  return wiring.loopbackPorts.filter((p) => used.has(p));
}

/**
 * Split a container's forwarder ports ({@link effectiveLoopbackPorts}) into
 * the TCP ports the forwarder serves and, under `--aws-emulator`, the
 * sidecar's config when the container uses it. Pass the result to
 * `startLoopbackForwarder` / `buildNamespaceOwnerForwarderDockerArgs`
 * (`ports`, `resignConfigHostPath`).
 *
 * Host-side use case: a host CLI that starts its own forwarder for a mixed
 * mode workload.
 */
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

/** True when the wiring adds nothing to a container. */
export function isEmptyWorkloadAwsWiring(w: WorkloadAwsWiring): boolean {
  return w.mode === 'forward' && Object.keys(w.env).length === 0 && w.mounts.length === 0;
}

/**
 * Apply the wiring to one container env. Returns a NEW env.
 *
 * - `forward`: wiring entries fill only keys the env does not set; when the env
 *   has no `AWS_ACCESS_KEY_ID` and `defaultCredentials` is given, those fill
 *   the triple (the command's `--assume-role` / `--profile` result, already in
 *   the env, keeps precedence).
 * - `emulator`: scrubbed keys are removed, wiring entries are forced, and the
 *   credential triple is REPLACED by the emulator's (removed when it has none),
 *   so no real credential reaches the container.
 * - mixed mode (`forward` with `mixed`): the global `AWS_ENDPOINT_URL` is the
 *   re-signing sidecar, and every `AWS_ENDPOINT_URL_<SERVICE>` set to
 *   `"real-aws"` becomes that service's real endpoint in the env's region
 *   (`realAwsEndpointFor`). When the env keeps at least one such exception
 *   the container gets the real identity, as under `forward`; when it keeps
 *   none, it gets the emulator's keys only, as under `emulator`.
 * - `"real-aws"` outside `--aws-emulator` is a no-op: the variable is removed,
 *   so the service uses its normal real endpoint. Under `--aws-emulator` with
 *   no exception wiring (a host that skipped the scan) it throws.
 * - A literal URL on any endpoint variable is passed through as-is and never
 *   re-signed: it is signed with whatever identity the container holds, the
 *   REAL one when the container keeps an exception.
 * - The pre-inversion `"aws-emulator"` sentinel throws, in every mode.
 * - Under `--aws-emulator`, when the container's SQS calls go to the emulator,
 *   an env value that is exactly a real SQS queue URL is rewritten to the
 *   same queue on the container's SQS endpoint (go-to-k/cdk-local#947): the
 *   AWS SDK for JavaScript v3 sends SQS calls to the queue URL's host. Pair
 *   with {@link awsEmulatorSqsHostBlocks} for the queue URLs the env does not
 *   carry.
 *
 * Host-side use case: a host CLI's own container env assembly.
 */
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
      // No `--aws-emulator`: everything is real AWS already.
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
    // A container's own literal SQS endpoint is kept, as every other
    // service's; the SQS sidecar only replaces the global endpoint for SQS.
    if (ownSqsEndpoint !== undefined) out['AWS_ENDPOINT_URL_SQS'] = ownSqsEndpoint;
    // Forced like the rest, except that a container's own JVM options are
    // kept: the trust store options are appended to them.
    const javaToolOptions = wiring.env['JAVA_TOOL_OPTIONS'];
    if (javaToolOptions !== undefined) {
      out['JAVA_TOOL_OPTIONS'] = mergeJavaToolOptions(ownJavaToolOptions, javaToolOptions);
    }
    // A role's credentials the EMULATOR's STS issued (`--assume-role`,
    // go-to-k/cdk-local#951) take the emulator keys' place, so the workload
    // runs as the role and the emulator enforces its policies. Only a triple
    // cdk-local itself recorded qualifies; every other credential is replaced.
    setCreds(emulatorIssuedCredentialsIn(env) ?? wiring.emulatorCredentials);
  } else if (wiring.mixed && !keepsException) {
    // Mixed run, but this workload reaches nothing real: the emulator's keys
    // only, never the real identity (nor an ECS task-role URI to it).
    for (const k of EMULATOR_SCRUBBED_ENV_KEYS) delete out[k];
    delete out['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'];
    // `false`, not removed: an image-baked ENV or an in-image config file
    // could otherwise make the SDK skip the endpoint variables.
    out['AWS_IGNORE_CONFIGURED_ENDPOINT_URLS'] = 'false';
    for (const [k, v] of Object.entries(wiring.env)) {
      if (out[k] === undefined) out[k] = v;
    }
    setCreds(wiring.mixed.emulatorCredentials);
  } else {
    // A mixed-mode container holds the real identity: an SDK told to ignore
    // the endpoint variables would send every service to real AWS with it.
    // `false`, not removed: an image-baked `ENV` or an in-image config file
    // (`ignore_configured_endpoint_urls`) would otherwise stay in force; the
    // env variable outranks the config file in every SDK.
    if (wiring.mixed) out['AWS_IGNORE_CONFIGURED_ENDPOINT_URLS'] = 'false';
    for (const [k, v] of Object.entries(wiring.env)) {
      if (out[k] === undefined) out[k] = v;
    }
    if (defaultCredentials && !out['AWS_ACCESS_KEY_ID']) setCreds(defaultCredentials);
  }
  // Lambda and ECS both set AWS_DEFAULT_REGION next to AWS_REGION; boto3 reads
  // only the former, so without it a Python handler fails with NoRegionError.
  if (out['AWS_REGION'] && !out['AWS_DEFAULT_REGION'])
    out['AWS_DEFAULT_REGION'] = out['AWS_REGION'];
  // A real-shaped queue URL in the env would take an SQS call out of the
  // emulator (go-to-k/cdk-local#947): point it at the endpoint the workload's
  // SQS calls already use.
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

/**
 * The origin a container's SQS calls go to when they go to AWS Emulator
 * (`--aws-emulator`, SQS not excepted to real AWS in `env`, the container's
 * env as {@link applyWorkloadAwsWiringToEnv} returns it); `undefined`
 * otherwise, including every run without `--aws-emulator`.
 */
function awsEmulatorSqsOriginFor(
  env: Readonly<Record<string, string>>,
  wiring: WorkloadAwsWiring
): string | undefined {
  if (wiring.mode !== 'emulator' && !wiring.mixed) return undefined;
  return sqsEmulatorOriginOf(env);
}

/**
 * The `/etc/hosts` entries (`--add-host <host>:127.0.0.1`) that make a
 * container's real SQS hosts unreachable when its SQS calls go to AWS Emulator
 * (go-to-k/cdk-local#947). `finalEnv` is the env
 * {@link applyWorkloadAwsWiringToEnv} returned. A queue URL the workload
 * reads at runtime (SSM, Secrets Manager, a file) is not in its env and keeps
 * its real host; the AWS SDK for JavaScript v3 would send the SQS call there,
 * signed with whatever identity the container holds. With these entries the
 * connection is refused inside the container instead: it fails closed. Empty
 * without `--aws-emulator`, and for a container whose SQS is excepted to
 * real AWS.
 *
 * Host-side use case: a host CLI's own `docker run` assembly for a workload
 * container (on the container itself, or on the namespace owner it joins).
 */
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

/**
 * Whether a container env keeps a `"real-aws"` exception on an
 * `AWS_ENDPOINT_URL_<SERVICE>` variable (before {@link applyWorkloadAwsWiringToEnv}).
 */
export function envKeepsRealAwsException(
  env: Readonly<Record<string, string | undefined>>
): boolean {
  return Object.entries(env).some(([k, v]) => k !== 'AWS_ENDPOINT_URL' && isRealAwsSentinel(k, v));
}

/**
 * Whether a container whose env (before {@link applyWorkloadAwsWiringToEnv})
 * is `env` gets the emulator's keys only, so no host credential file or
 * credential endpoint may reach it either: always under `--aws-emulator`
 * alone, and in mixed mode when the env keeps no exception.
 *
 * Host-side use case: a host that mounts a credentials file into a container
 * it starts itself.
 */
export function workloadGetsEmulatorKeysOnly(
  env: Readonly<Record<string, string | undefined>>,
  wiring: WorkloadAwsWiring | undefined
): boolean {
  if (!wiring) return false;
  return (
    wiring.mode === 'emulator' || (wiring.mixed !== undefined && !envKeepsRealAwsException(env))
  );
}

/**
 * The host's default credential chain, for a container whose command flags
 * gave it no credentials (go-to-k/cdkd#6129): `AWS_PROFILE`, the shared
 * credentials / config files, SSO. Precedence stays `--assume-role` >
 * `--profile` > this chain, because it only fills an env with no
 * `AWS_ACCESS_KEY_ID`. After a `--role-arn` assume, the environment holds the
 * role, so the chain is read without its environment link. Memoized per
 * process; resolves `undefined` (debug-logged) when the chain finds nothing,
 * and answers `undefined` again without a walk for
 * {@link HOST_DEFAULT_CREDENTIALS_MISS_TTL_MS} after a miss.
 *
 * Host-side use case: the no-flag credential source for a host's own
 * container commands.
 */
export async function resolveHostDefaultCredentials(
  opts: { profile?: string | undefined } = {}
): Promise<CallerCredentials | undefined> {
  // Without env link after an assume (the env holds the role), else the full chain.
  const name = assumedRoleRecorded() ? profileName(process.env, opts.profile) : opts.profile;
  const key = `${assumedRoleRecorded() ? 'noenv' : 'chain'}:${name ?? ''}`;
  const miss = chainMisses.get(key);
  if (miss !== undefined && Date.now() - miss < CHAIN_MISS_TTL_MS) return undefined;
  let provider = chainProviders.get(key);
  if (!provider) {
    const { defaultProvider } = await import('@aws-sdk/credential-provider-node');
    // The SDK provider memoizes and refreshes expiring credentials itself, so
    // a long-running serve keeps handing new containers live keys.
    // `ignoreCache`: re-read the shared config / credentials files rather than
    // the SDK's process-wide copy, so a retry after a miss sees a profile or
    // keys written since (an SSO token file is read fresh either way).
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
    // Remember the miss briefly: a machine with no credentials would otherwise
    // pay the chain's metadata-service timeout on every container start.
    chainMisses.set(key, Date.now());
    getLogger().debug(
      `No credentials from the host default chain for workload containers: ${describeCredentialLoadFailure(err)}`
    );
    return undefined;
  }
}

/**
 * How long {@link resolveHostDefaultCredentials} remembers a miss: within it,
 * a call resolves `undefined` without walking the chain; after it, the chain
 * is walked again, so a credential source that appears later (an SSO login
 * during a long `--watch` session) is picked up.
 *
 * Host-side use case: a host calls `resolveHostDefaultCredentials` per
 * container and relies on this bound instead of caching misses itself.
 */
export const HOST_DEFAULT_CREDENTIALS_MISS_TTL_MS = 60_000;
const CHAIN_MISS_TTL_MS = HOST_DEFAULT_CREDENTIALS_MISS_TTL_MS;
const chainProviders = new Map<string, AwsCredentialIdentityProvider>();
const chainMisses = new Map<string, number>();
let active: WorkloadAwsWiring | undefined;
let exitHookInstalled = false;

/** The wiring the docker-run layer applies, if any. */
export function getActiveWorkloadAwsWiring(): WorkloadAwsWiring | undefined {
  return active;
}

/**
 * Install (or clear, with `undefined`) the wiring the docker-run layer applies
 * to every workload container this process starts. The previous wiring is
 * disposed.
 */
export function setActiveWorkloadAwsWiring(wiring: WorkloadAwsWiring | undefined): void {
  if (active && active !== wiring) active.dispose();
  active = wiring;
  if (wiring && !exitHookInstalled) {
    exitHookInstalled = true;
    process.once('exit', () => active?.dispose());
  }
}

/** A role session's credential triple. */
interface RoleSessionCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
}

/** Credentials AWS Emulator's STS issued for a role flag, by access key id. */
const emulatorIssued = new Map<string, RoleSessionCredentials>();

/**
 * Whether cdk-local's role hops (`AssumeRole` for `--assume-role` /
 * `--assume-task-role`, and the role-permission emulation) go to AWS Emulator:
 * full emulator mode, where every one of cdk-local's own clients talks to the
 * emulator. In mixed mode those hops stay on real AWS.
 */
export function roleHopsGoToAwsEmulator(): boolean {
  return active?.mode === 'emulator' && getAwsEndpointOverride() !== undefined;
}

/**
 * Record `creds` as issued by AWS Emulator's STS for a role flag
 * (go-to-k/cdk-local#951), so {@link applyWorkloadAwsWiringToEnv} lets them
 * replace the emulator's own keys in the container: the workload then runs as
 * the role there, and the emulator enforces the role's policies. A no-op
 * unless {@link roleHopsGoToAwsEmulator}: in mixed mode the role is assumed in
 * real AWS, and without `--aws-emulator` nothing replaces the credentials.
 * Returns `creds`.
 */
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

/**
 * The recorded emulator-issued triple ({@link keepEmulatorIssuedCredentials})
 * that `creds` equals in full, if any. Only COMPARED: nothing else qualifies.
 */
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

/** {@link emulatorIssuedCredentials} for the triple a container env carries. */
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

/**
 * Whether the state record's IAM roles are the WRONG side for a role flag that
 * reads its role from the record (go-to-k/cdkd#6223, go-to-k/cdk-local#951):
 * in AWS Emulator mixed mode the role is assumed in real AWS, while the
 * record's IAM resources are the emulator's unless `Parameters` marks IAM as a
 * `"real-aws"` exception. The record would then name an emulator role
 * (account 000000000000) to real STS. Pass the record's `realSideUnread`.
 */
export function stateRoleRecordIsEmulatorSide(realSideUnread = false): boolean {
  // Real AWS unread (`LocalStateRecord.realSideUnread`): even an IAM marked
  // "real-aws" kept its emulator record.
  return active?.mixed !== undefined && (realSideUnread || isAwsServiceRoutedToEmulator('IAM'));
}

/**
 * Whether `logicalId`'s record in `record` is PROVABLY the AWS Emulator copy's
 * (go-to-k/cdk-local#1054): mixed mode, and the record carries provenance
 * (`LocalStateRecord.realSideLogicalIds`) that does not name it. A role read
 * off such a record would send an emulator ARN to real STS. Unknown provenance
 * (no mixed mode, a host's own merge) is never "emulator": callers keep their
 * earlier behaviour there.
 */
/** Mixed mode, and `record` carries provenance (`realSideLogicalIds`). */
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

/** Test hook. */
export function resetWorkloadAwsWiringForTest(): void {
  emulatorIssued.clear();
  active?.dispose();
  active = undefined;
  chainProviders.clear();
  chainMisses.clear();
  setAwsEndpointOverride(undefined);
  setAwsEmulatorServiceRouting(undefined);
}

/** Options a container command passes to {@link activateWorkloadAwsWiring}. */
export interface WorkloadAwsWiringCommandOptions {
  /** `--aws-emulator [url]` as commander parses it: `true` for the bare flag. */
  awsEmulator?: string | boolean | undefined;
  caBundle?: string | undefined;
  profile?: string | undefined;
  /** Commander's `--no-pull` (`false` when given): the forwarder image is not pulled either. */
  pull?: boolean | undefined;
  /**
   * `--env-vars <file>`: scanned for `"real-aws"` exceptions, which select
   * mixed mode under `--aws-emulator` (and are a no-op without it).
   */
  envVars?: string | undefined;
  /**
   * The command runs ONE workload, named once its target is resolved: the
   * mixed-mode startup line is then left to {@link logMixedModeForWorkload},
   * which names that workload's exceptions only (go-to-k/cdk-local#949).
   */
  singleWorkload?: boolean | undefined;
}

/**
 * The env var that turns `--aws-emulator` on when the flag is absent:
 * `CDK_LOCAL_AWS_EMULATOR` for standalone cdk-local, `<envPrefix>_AWS_EMULATOR`
 * under a host's embed config (cdkd: `CDKD_AWS_EMULATOR`). A value of `1` /
 * `true` selects the default URL; any other non-empty value is the URL.
 */
export function awsEmulatorEnvName(): string {
  const { envPrefix } = getEmbedConfig();
  return envPrefix === 'CDKL' ? 'CDK_LOCAL_AWS_EMULATOR' : `${envPrefix}_AWS_EMULATOR`;
}

/** The `--aws-emulator` value from the flag, else the env var; `undefined` when off. */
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

/**
 * Resolve the wiring from a command's options, install it for the docker-run
 * layer, and — under `--aws-emulator` — point cdk-local's own AWS clients
 * (including the CloudFormation client behind `--from-cfn-stack`) at the
 * emulator with its credentials and CA. Call once at the start of a command,
 * before any AWS client is built. `envVars` (the command's `--env-vars` file)
 * is scanned for `"real-aws"` exceptions (and the refused `"aws-emulator"`
 * sentinel): under `--aws-emulator` they select mixed mode, where cdk-local's
 * own clients route per service like the workload's calls: a client of an
 * excepted service stays on real AWS with the real identity, every other one
 * talks to the emulator directly from the host (its keys and CA,
 * `awsClientConfigForService`). A call made for one workload (`{{resolve}}`,
 * ECS `Secrets`, `--from-cfn-stack` names of a single function) routes by that
 * workload's own exceptions; a call with no workload context by the
 * `Parameters` ones. Without `--aws-emulator` an exception is a no-op.
 * A pipe-backed `--env-vars` is read once and kept for the command's own read.
 *
 * Host-side use case: a host CLI's container commands call this with their
 * own options; the env var follows the embed config's `envPrefix`.
 */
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
    // Mixed mode: cdk-local's own clients route per service, like the
    // workload's: an excepted service stays on real AWS, every other one reads
    // the emulator directly (no sidecar on the host).
    setAwsEndpointOverride(undefined);
    // Per workload: a call made for one workload follows that workload's own
    // exceptions (`Parameters` plus its own sections), as its runtime calls do.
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

/**
 * The mixed-mode line for the one workload a command runs
 * (`singleWorkload`, go-to-k/cdk-local#949): the services ITS `--env-vars`
 * exceptions send to real AWS (`Parameters` plus its own sections), never
 * another workload's. No-op outside mixed mode.
 *
 * Host-side use case: a host's single-workload command that activated the
 * wiring with `singleWorkload`.
 */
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

/**
 * The one hint printed under `--aws-emulator` when a template env var was
 * dropped because it references a resource and no state source was given: it
 * names the flags that would resolve it. `undefined` outside `--aws-emulator`,
 * and after the first call that returned it (one hint per process, printed
 * after the per-variable warnings).
 *
 * `--from-state` is a host CLI's state source: under a host's embed config the
 * hint names the host's own deploy — `<deployCommand> --aws-emulator` when the
 * host supplies the embed config's `deployCommand`, else the host's
 * deploy generically; standalone it names a host CLI's flag generically.
 *
 * Host-side use case: a host's own container commands print the same hint.
 */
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

/** Test hook: let {@link takeAwsEmulatorStateSourceHint} answer again. */
export function resetAwsEmulatorStateSourceHintForTest(): void {
  stateSourceHintShown = false;
}

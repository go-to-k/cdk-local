import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { spinner as createSpinner } from '@clack/prompts';
import { displayUntrustedValue } from './assembly-path.js';
import { getLogger } from './logger.js';
import { getEmbedConfig } from '../local/embed-config.js';
import { dockerRegistryEnv } from './docker-registry-config.js';

export function getDockerCmd(): string {
  const override = process.env['CDK_DOCKER'];
  return override && override.length > 0 ? override : 'docker';
}

/**
 * On macOS/Windows finch re-emits `-e KEY` as `-e KEY=<value>` (and AWS credentials) on the
 * limactl argv.
 */
export function isFinchVmClient(
  cmd: string = getDockerCmd(),
  platform: NodeJS.Platform = process.platform
): boolean {
  if (platform !== 'darwin' && platform !== 'win32') return false;
  const base = (cmd.split(/[\\/]/).pop() ?? '').toLowerCase();
  return base === 'finch' || base === 'finch.exe';
}

export function allowSecretsOnArgvEnvName(): string {
  return `${getEmbedConfig().envPrefix}_ALLOW_SECRETS_ON_ARGV`;
}

function secretsOnArgvAllowed(): boolean {
  const v = process.env[allowSecretsOnArgvEnvName()];
  return v !== undefined && ['1', 'true'].includes(v.trim().toLowerCase());
}

export function finchSecretArgvRefusal(
  secretNames: readonly string[],
  subject: { label: string; name: string }
): string | undefined {
  if (secretNames.length === 0 || !isFinchVmClient() || secretsOnArgvAllowed()) return undefined;
  const names = [...new Set(secretNames)];
  return (
    `${subject.label} ${displayUntrustedValue(subject.name)}: refusing to forward secret(s) ` +
    `${names.map(displayUntrustedValue).join(', ')} ` +
    `under CDK_DOCKER=finch on macOS / Windows. finch turns each value-less '-e KEY' into ` +
    `'-e KEY=<value>' on the command line of the limactl process it starts, where other local ` +
    `processes can read the plaintext. Use a container client that keeps the value off the command ` +
    `line (for example the default 'docker', by unsetting CDK_DOCKER), or set ` +
    `${allowSecretsOnArgvEnvName()}=1 to accept that exposure while it stays set.`
  );
}

const finchArgvWarned = new Set<string>();

export function resetFinchArgvWarningsForTest(): void {
  finchArgvWarned.clear();
}

export function warnFinchArgvExposure(keys: readonly string[]): void {
  if (keys.length === 0 || !isFinchVmClient()) return;
  const names = [...new Set(keys)].sort();
  const latch = JSON.stringify(names);
  if (finchArgvWarned.has(latch)) return;
  finchArgvWarned.add(latch);
  getLogger().warn(
    `CDK_DOCKER=finch on macOS / Windows puts the values of ${names.map(displayUntrustedValue).join(', ')} ` +
      `on the command line of the limactl process it starts (finch turns a value-less '-e KEY' into ` +
      `'-e KEY=<value>'), where other local processes can read them. The default 'docker' client ` +
      `keeps them off the command line.`
  );
}

export interface SpawnResult {
  stdout: string;
  stderr: string;
}

export interface SpawnError extends Error {
  stderr: string;
  stdout: string;
  exitCode: number | null;
}

export interface RunDockerOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  input?: string;
  streamLive?: boolean;
  /** Concurrent spinners on one stdout corrupt each other; callers must serialize labelled spawns. */
  progressLabel?: string;
}

export async function runDockerStreaming(
  args: string[],
  options: RunDockerOptions = {}
): Promise<SpawnResult> {
  return spawnStreaming(getDockerCmd(), args, withRegistryEnv(options));
}

function withRegistryEnv<T extends { env?: Record<string, string | undefined> }>(options: T): T {
  const registry = dockerRegistryEnv();
  if (
    registry['DOCKER_CONFIG'] === process.env['DOCKER_CONFIG'] &&
    registry['DOCKER_AUTH_CONFIG'] === process.env['DOCKER_AUTH_CONFIG'] &&
    registry['REGISTRY_AUTH_FILE'] === process.env['REGISTRY_AUTH_FILE']
  ) {
    return options;
  }
  return { ...options, env: { ...registry, ...options.env } };
}

/** Node reports a missing cwd as ENOENT, same as a missing binary, so check cwd first. */
export function describeSpawnEnoent(cmd: string, cwd: string | undefined): string {
  if (cwd !== undefined && !existsSync(cwd)) {
    return (
      `Failed to execute ${displayUntrustedValue(cmd)}: its working directory ` +
      `${displayUntrustedValue(cwd)} does not exist.`
    );
  }
  const usingOverride = process.env['CDK_DOCKER'] === cmd && cmd !== 'docker';
  const shownCmd = displayUntrustedValue(cmd);
  return usingOverride
    ? `Failed to find and execute ${shownCmd} (resolved via CDK_DOCKER). ` +
        `Install ${shownCmd} or unset CDK_DOCKER to fall back to 'docker'.`
    : `Failed to find and execute ${shownCmd}. Install Docker (or set the ` +
        `'CDK_DOCKER' environment variable to a compatible binary such as podman / finch).`;
}

export async function spawnStreaming(
  cmd: string,
  args: string[],
  options: RunDockerOptions = {}
): Promise<SpawnResult> {
  const streamLive = options.streamLive ?? getLogger().getLevel() === 'debug';
  const env = options.env ? mergeEnv(options.env) : undefined;
  const spin = startProgressSpinner(options.progressLabel, streamLive);

  return new Promise<SpawnResult>((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, {
        cwd: options.cwd,
        env,
        stdio: [options.input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      stopProgressSpinner(spin, options.progressLabel);
      reject(err as Error);
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    child.stdout!.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk);
      // Stream child output to stderr: stdout is reserved for the command's payload.
      if (streamLive) process.stderr.write(chunk);
    });
    child.stderr!.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk);
      if (streamLive) process.stderr.write(chunk);
    });

    child.once('error', (err: NodeJS.ErrnoException) => {
      stopProgressSpinner(spin, options.progressLabel);
      if (err.code === 'ENOENT') {
        reject(new Error(describeSpawnEnoent(cmd, options.cwd)));
      } else {
        // No `cause`: it would print the raw, possibly assembly-chosen command.
        const wrapped = new Error(
          `Failed to execute ${displayUntrustedValue(cmd)} (${err.code ?? 'spawn error'})`
        ) as NodeJS.ErrnoException;
        if (err.code !== undefined) wrapped.code = err.code;
        reject(wrapped);
      }
    });

    child.once('close', (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf-8');
      const stderr = Buffer.concat(stderrChunks).toString('utf-8');
      if (code === 0) {
        stopProgressSpinner(spin, options.progressLabel);
        resolve({ stdout, stderr });
      } else {
        stopProgressSpinner(spin, options.progressLabel);
        // Keep arguments out of the message: they may hold secrets.
        const message =
          stderr.trim() ||
          stdout.trim() ||
          `${displayUntrustedValue(cmd)} exited with code ${code}`;
        const err = new Error(message) as SpawnError;
        err.stderr = stderr;
        err.stdout = stdout;
        err.exitCode = code;
        reject(err);
      }
    });

    if (options.input !== undefined) {
      child.stdin!.on('error', () => {
        /** surfaced via the outer error/close handlers above */
      });
      child.stdin!.write(options.input);
      child.stdin!.end();
    }
  });
}

type ClackSpinner = ReturnType<typeof createSpinner>;

function startProgressSpinner(
  label: string | undefined,
  streamLive: boolean
): ClackSpinner | undefined {
  if (label === undefined || streamLive || process.stdout.isTTY !== true) return undefined;
  const spin = createSpinner();
  spin.start(label);
  return spin;
}

function stopProgressSpinner(spin: ClackSpinner | undefined, label: string | undefined): void {
  if (spin === undefined) return;
  spin.stop(label ?? '');
}

export async function runDockerForeground(
  args: string[],
  options: ForegroundOptions = {}
): Promise<void> {
  return spawnForeground(getDockerCmd(), args, withRegistryEnv(options));
}

export interface ForegroundOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
}

export async function spawnForeground(
  cmd: string,
  args: string[],
  options: ForegroundOptions = {}
): Promise<void> {
  const env = options.env ? mergeEnv(options.env) : undefined;
  return new Promise<void>((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: options.cwd,
      env,
      // Child stdout goes to stderr (fd 2): stdout is reserved for the payload.
      stdio: ['inherit', 2, 'inherit'],
    });
    child.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') {
        reject(new Error(describeSpawnEnoent(cmd, options.cwd)));
      } else {
        reject(new Error(`${displayUntrustedValue(cmd)} failed: ${err.code ?? 'spawn error'}`));
      }
    });
    child.once('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${cmd} exited with code ${code}`));
      }
    });
  });
}

export function formatDockerLoginError(stderr: string, endpoint: string): string {
  const trimmed = stderr.trim();
  const isCredentialHelperFailure =
    trimmed.includes('already exists in the keychain') ||
    trimmed.includes('Error saving credentials');
  if (isCredentialHelperFailure) {
    return (
      `docker's credential helper (osxkeychain on macOS / wincred on Windows / pass / secretservice on Linux) ` +
      `failed to persist the ECR auth token. The "already exists in the keychain" / "Error saving credentials" ` +
      `output is a known docker-credential-helpers issue — unrelated to ${getEmbedConfig().productName}, AWS credentials, or IAM perms. ` +
      `Quick fix: run \`docker logout ${endpoint}\` to clear the stale entry, then retry the ${getEmbedConfig().productName} command. ` +
      `Permanent fix: edit ~/.docker/config.json and remove (or empty) the platform-specific "credsStore" entry ` +
      `(e.g. "osxkeychain" → "" or "desktop" on macOS Docker Desktop). ` +
      `Original docker stderr: ${trimmed}`
    );
  }
  return trimmed;
}

function mergeEnv(overrides: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...process.env };
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) {
      delete merged[k];
    } else {
      merged[k] = v;
    }
  }
  return merged;
}

/**
 * Vars the container CLI or its helpers use to load code, trust or connect; a secret must not
 * override them. Keep in sync with cdkd.
 */
export const DOCKER_CLIENT_ENV_KEYS: ReadonlySet<string> = new Set([
  'PATH',
  'PATHEXT',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'DOCKER_HOST',
  'DOCKER_CONTEXT',
  'DOCKER_CONFIG',
  'DOCKER_CERT_PATH',
  'DOCKER_TLS',
  'DOCKER_TLS_VERIFY',
  'DOCKER_API_VERSION',
  'DOCKER_AUTH_CONFIG',
  'DOCKER_DEFAULT_PLATFORM',
  'DOCKER_CUSTOM_HEADERS',
  'DOCKER_CONTENT_TRUST',
  'DOCKER_CONTENT_TRUST_SERVER',
  'DOCKER_HIDE_LEGACY_COMMANDS',
  'BUILDKIT_PROGRESS',
  'GLIBC_TUNABLES',
  'GCONV_PATH',
  'BASH_ENV',
  'SHELLOPTS',
  'PS4',
  'PYTHONPATH',
  'PYTHONHOME',
  'PYTHONUSERBASE',
  'PYTHONPYCACHEPREFIX',
  'PYTHONPLATLIBDIR',
  'PYTHONWARNINGS',
  'BROWSER',
  'REQUESTS_CA_BUNDLE',
  'CURL_CA_BUNDLE',
  'HTTPLIB2_CA_CERTS',
  'SSLKEYLOGFILE',
  'GCE_METADATA_HOST',
  'GCE_METADATA_ROOT',
  'GCE_METADATA_IP',
  'NODE_OPTIONS',
  'NODE_PATH',
  'NODE_COMPILE_CACHE',
  'NODE_EXTRA_CA_CERTS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'RUBYOPT',
  'RUBYLIB',
  'GEM_PATH',
  'GEM_HOME',
  'RUBYGEMS_GEMDEPS',
  'PERL5OPT',
  'PERL5LIB',
  'PERLLIB',
  'PERL5DB',
  'OPENSSL_CONF',
  'OPENSSL_MODULES',
  'OPENSSL_ENGINES',
  'SSH_AUTH_SOCK',
  'SSH_ASKPASS',
  'SSH_ASKPASS_REQUIRE',
  'SSH_SK_HELPER',
  'SSH_SK_PROVIDER',
  'SSH_PKCS11_HELPER',
  'SSH_AGENT_PID',
  'AWS_ENDPOINT_URL',
  'AWS_CA_BUNDLE',
  'AWS_PROFILE',
  'AWS_CONFIG_FILE',
  'AWS_SHARED_CREDENTIALS_FILE',
  'AWS_WEB_IDENTITY_TOKEN_FILE',
  'AWS_CONTAINER_CREDENTIALS_FULL_URI',
  'AWS_ROLE_ARN',
  'AWS_EC2_METADATA_SERVICE_ENDPOINT',
  'AWS_ECR_CACHE_DIR',
  'CONTAINER_HOST',
  'CONTAINER_CONNECTION',
  'CONTAINER_SSHKEY',
  'PODMAN_CONNECTIONS_CONF',
  'CONTAINER_PROXY',
  'CONTAINERS_SSH_CONF',
  'CONTAINERS_CONF',
  'CONTAINERS_CONF_OVERRIDE',
  'CONTAINERS_REGISTRIES_CONF',
  'CONTAINERS_REGISTRIES_CONF_OVERRIDE',
  'REGISTRIES_CONFIG_PATH',
  'CONTAINERS_STORAGE_CONF',
  'CONTAINERS_STORAGE_CONF_OVERRIDE',
  'CONTAINERS_POLICY_JSON',
  'STORAGE_OPTS',
  'CONTAINERS_HELPER_BINARY_DIR',
  'REGISTRY_AUTH_FILE',
  'DBUS_SESSION_BUS_ADDRESS',
  'NOTIFY_SOCKET',
  'XDG_CONFIG_HOME',
  'XDG_RUNTIME_DIR',
  'APPDATA',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'LOCALAPPDATA',
  'SSH',
  'CONTAINERD_ADDRESS',
  'CONTAINERD_NAMESPACE',
  'NERDCTL_TOML',
  'CNI_PATH',
  'NETCONFPATH',
  'ROOTLESSKIT_STATE_DIR',
  'NERDCTL_LOG_FILE',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'GODEBUG',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'FTP_PROXY',
  'ALL_PROXY',
]);

const DOCKER_CLIENT_ENV_KEYS_UPPER: ReadonlySet<string> = new Set(
  [...DOCKER_CLIENT_ENV_KEYS].map((k) => k.toUpperCase())
);

/**
 * Keep exact `SSH_*` names rather than an `SSH_` prefix, which would drop real secrets like
 * SSH_PRIVATE_KEY.
 */
export const DOCKER_CLIENT_ENV_PREFIXES: readonly string[] = [
  'LD_',
  'DYLD_',
  'AWS_ENDPOINT_URL_',
  'CLOUDSDK_',
  'BASH_FUNC_',
];

/**
 * Exemptions must be harmless to the helper and never an exact DOCKER_CLIENT_ENV_KEYS member;
 * stored upper-case.
 */
export const DOCKER_CLIENT_ENV_PREFIX_EXEMPTIONS: ReadonlySet<string> = new Set([
  'CLOUDSDK_AUTH_ACCESS_TOKEN',
]);

export function isDockerClientEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (DOCKER_CLIENT_ENV_KEYS_UPPER.has(upper)) return true;
  if (DOCKER_CLIENT_ENV_PREFIX_EXEMPTIONS.has(upper)) return false;
  return DOCKER_CLIENT_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

// eslint-disable-next-line no-control-regex -- NUL is exactly the character refused.
const WELL_FORMED_ENV_KEY = /^[^=\u0000]+$/;

export function isMalformedEnvKey(key: string): boolean {
  return !WELL_FORMED_ENV_KEY.test(key);
}

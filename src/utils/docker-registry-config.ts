import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { isAwsServiceRoutedToEmulator, type AwsEmulatorWorkload } from './aws-proxy.js';
import { getEmbedConfig } from '../local/embed-config.js';

/**
 * Under --aws-emulator, ECR hosts are REAL AWS: docker spawns must get no ECR credential unless a
 * "real-aws" exception names ECR.
 */

const ECR_SERVICE_ID = 'ECR';

/**
 * contexts: without it docker loses the daemon socket (Docker Desktop). Never link entries that
 * hold registry credentials.
 */
const LINKED_ENTRIES = ['contexts', 'cli-plugins', 'buildx'] as const;

/**
 * Deliberately looser than parseEcrRegistryHost (a false positive only withholds a credential);
 * never use it to decide where to log in.
 */
export function isEcrRegistryConfigKey(key: string): boolean {
  const host = key
    .trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
    .split('/')[0]!
    .toLowerCase();
  return (
    /(^|\.)dkr[.-]ecr(-fips)?\./.test(host) ||
    host === 'public.ecr.aws' ||
    host.startsWith('public.ecr.aws:')
  );
}

/**
 * credsStore applies to every host and may hold an ECR token: drop it, and move other logins
 * (auths without inline auth) to credHelpers.
 */
export function stripEcrCredentials(config: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...config };
  const credsStore =
    typeof config['credsStore'] === 'string' && config['credsStore'] !== ''
      ? config['credsStore']
      : undefined;
  delete out['credsStore'];

  const auths: Record<string, unknown> = {};
  const helpers: Record<string, unknown> = {};
  const hostAuths = asRecord(config['auths']);
  for (const [key, value] of Object.entries(hostAuths)) {
    if (isEcrRegistryConfigKey(key)) continue;
    auths[key] = value;
    const inline = asRecord(value);
    if (credsStore !== undefined && typeof inline['auth'] !== 'string') {
      helpers[key] = credsStore;
    }
  }
  for (const [key, value] of Object.entries(asRecord(config['credHelpers']))) {
    if (isEcrRegistryConfigKey(key)) continue;
    helpers[key] = value;
  }
  if ('auths' in config) out['auths'] = auths;
  if (Object.keys(helpers).length > 0) out['credHelpers'] = helpers;
  else delete out['credHelpers'];
  return out;
}

function asRecord(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

/**
 * The daemon must never pull a private ECR image on its own with the host's credentials.
 * `public.ecr.aws` is excepted: its anonymous pulls stay allowed.
 */
export function noImplicitEcrPullArgs(image: string): string[] {
  const slash = image.indexOf('/');
  if (slash <= 0) return [];
  const host = image.slice(0, slash);
  return /(^|\.)dkr[.-]ecr(-fips)?\./i.test(host) ? ['--pull', 'never'] : [];
}

export function hostDockerConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const own = env['DOCKER_CONFIG'];
  // Must be absolute, or the relative link targets below dangle.
  return own !== undefined && own !== '' ? path.resolve(own) : path.join(homedir(), '.docker');
}

let strippedDir: string | undefined;

export const STALE_DOCKER_CONFIG_DIR_AGE_MS = 3 * 60 * 60 * 1000;

function dockerConfigDirPrefix(): string {
  return `${getEmbedConfig().resourceNamePrefix}-docker-config-`;
}

export function sweepStaleDockerConfigDirs(
  now: number = Date.now(),
  dir: string = tmpdir()
): string[] {
  const removed: string[] = [];
  const prefix = dockerConfigDirPrefix();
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
      const st = lstatSync(full);
      if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) continue;
      if (now - st.mtimeMs < STALE_DOCKER_CONFIG_DIR_AGE_MS) continue;
      const pid = Number(readFileSync(path.join(full, 'owner.pid'), 'utf8').trim());
      if (!Number.isInteger(pid) || pid <= 0 || processAlive(pid)) continue;
      rmSync(full, { recursive: true, force: true });
      removed.push(full);
    } catch {
      // Unreadable, no owner.pid, or already gone: leave it.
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
let exitHookInstalled = false;

function ensureStrippedConfigDir(): string {
  if (strippedDir !== undefined && existsSync(strippedDir)) return strippedDir;
  sweepStaleDockerConfigDirs();
  const hostDir = hostDockerConfigDir();
  let hostConfig: Record<string, unknown> = {};
  try {
    hostConfig = asRecord(JSON.parse(readFileSync(path.join(hostDir, 'config.json'), 'utf-8')));
  } catch {
    hostConfig = {};
  }
  const dir = mkdtempSync(path.join(tmpdir(), dockerConfigDirPrefix()));
  const stripped = stripEcrCredentials(hostConfig);
  for (const entry of LINKED_ENTRIES) {
    const target = path.join(hostDir, entry);
    if (!existsSync(target)) continue;
    try {
      symlinkSync(target, path.join(dir, entry), process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      if (entry === 'contexts') delete stripped['currentContext'];
    }
  }
  writeFileSync(path.join(dir, 'config.json'), `${JSON.stringify(stripped, null, 2)}\n`, {
    mode: 0o600,
  });
  writeFileSync(path.join(dir, 'owner.pid'), `${process.pid}\n`, { mode: 0o600 });
  strippedDir = dir;
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once('exit', () => {
      if (strippedDir !== undefined) rmSync(strippedDir, { recursive: true, force: true });
    });
  }
  return dir;
}

export function dockerRegistryEnv(
  workload?: AwsEmulatorWorkload
): Record<string, string | undefined> {
  if (!isAwsServiceRoutedToEmulator(ECR_SERVICE_ID, workload)) {
    // Return every key even when undefined, so the host's values fully replace the stripped
    // defaults that runDocker* puts underneath.
    return {
      DOCKER_CONFIG: process.env['DOCKER_CONFIG'],
      DOCKER_AUTH_CONFIG: process.env['DOCKER_AUTH_CONFIG'],
      REGISTRY_AUTH_FILE: process.env['REGISTRY_AUTH_FILE'],
    };
  }
  const dir = ensureStrippedConfigDir();
  return {
    DOCKER_CONFIG: dir,
    // podman reads REGISTRY_AUTH_FILE, not DOCKER_CONFIG.
    REGISTRY_AUTH_FILE: path.join(dir, 'config.json'),
    ...strippedAuthConfigEnv(process.env['DOCKER_AUTH_CONFIG']),
  };
}

function strippedAuthConfigEnv(value: string | undefined): Record<string, string | undefined> {
  if (value === undefined) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { DOCKER_AUTH_CONFIG: undefined };
    }
    return {
      DOCKER_AUTH_CONFIG: JSON.stringify(stripEcrCredentials(parsed as Record<string, unknown>)),
    };
  } catch {
    return { DOCKER_AUTH_CONFIG: undefined };
  }
}

export function resetDockerRegistryConfigForTest(): void {
  if (strippedDir !== undefined) rmSync(strippedDir, { recursive: true, force: true });
  strippedDir = undefined;
}

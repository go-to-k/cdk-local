import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as nodePath from 'node:path';
import { basename, dirname, join } from 'node:path';

import { displayUntrustedValue } from '../utils/assembly-path.js';
import { userCacheHome } from '../utils/cache-home.js';
import { runDockerStreaming } from '../utils/docker-cmd.js';
import { DockerImageReferenceError, dockerImageOperand } from '../utils/docker-image-operand.js';
import { displayToolOutput } from '../utils/ident-display.js';
import { getLogger } from '../utils/logger.js';
import { getEmbedConfig } from './embed-config.js';

export const RIE_CONTAINER_PATH = '/var/rapid/aws-lambda-rie';

export const RIE_SOURCE_IMAGE = 'public.ecr.aws/lambda/provided:al2023';

export const RIE_SOURCE_PATH = '/usr/local/bin/aws-lambda-rie';

const RIE_BASENAME = 'aws-lambda-rie';

const ELF_MACHINE_BY_PLATFORM: Readonly<Record<string, number>> = {
  'linux/amd64': 62,
  'linux/arm64': 183,
};

export interface RieMount {
  hostPath: string;
  containerPath: string;
  readOnly: true;
}

export interface RieWrap {
  mount: RieMount;
  entryPoint: string[];
  cmd: string[];
}

export interface RieWrapInput {
  image: string;
  platform: string;
  entryPoint?: readonly string[] | undefined;
  command?: readonly string[] | undefined;
  skipPull?: boolean;
}

export function rieCacheDirectory(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const root = userCacheHome(env);
  return root === undefined ? undefined : join(root, 'lambda-rie');
}

const inFlight = new Map<string, Promise<string>>();
const warnedNoBinary = new Set<string>();

export async function resolveRieWrap(input: RieWrapInput): Promise<RieWrap | undefined> {
  const logger = getLogger().child('rie');
  let program: string[];
  try {
    const own =
      nonEmpty(input.entryPoint) && nonEmpty(input.command)
        ? { entrypoint: [], cmd: [] }
        : await inspectImageEntrypointCmd(input.image);
    const entryPoint = nonEmpty(input.entryPoint) ? [...input.entryPoint] : own.entrypoint;
    const cmd = nonEmpty(input.command) ? [...input.command] : own.cmd;
    program = [...entryPoint, ...cmd];
  } catch (err) {
    if (err instanceof DockerImageReferenceError) throw err;
    logger.warn(
      `Could not read the ENTRYPOINT / CMD of image ${displayUntrustedValue(input.image)} ` +
        `(${messageOf(err)}), so no Lambda Runtime Interface Emulator is mounted into it; it runs as built.`
    );
    return undefined;
  }
  // Check every word: an init wrapper such as tini can start the image's own RIE from the CMD.
  const ownRie = program.find(isRieExecutable);
  if (ownRie !== undefined) {
    logger.debug(
      `Image ${displayUntrustedValue(input.image)} already runs ${displayUntrustedValue(ownRie)}; not mounting another RIE`
    );
    return undefined;
  }
  let hostPath: string;
  try {
    hostPath = await ensureRieBinary(input.platform, input.skipPull === true);
  } catch (err) {
    if (!warnedNoBinary.has(input.platform)) {
      warnedNoBinary.add(input.platform);
      logger.warn(
        `Could not mount the Lambda Runtime Interface Emulator into ${displayUntrustedValue(input.platform)} container-image functions (${messageOf(err)}). ` +
          'They run as built, so only images that ship their own emulator (the AWS Lambda base images do) can be invoked.'
      );
    } else {
      logger.debug(
        `RIE mount skipped for ${displayUntrustedValue(input.image)}: ${messageOf(err)}`
      );
    }
    return undefined;
  }
  return {
    mount: { hostPath, containerPath: RIE_CONTAINER_PATH, readOnly: true },
    entryPoint: [RIE_CONTAINER_PATH],
    cmd: program,
  };
}

function isRieExecutable(path: string): boolean {
  return basename(path).startsWith(RIE_BASENAME);
}

function messageOf(err: unknown): string {
  return displayToolOutput(err instanceof Error ? err.message : String(err));
}

function nonEmpty(v: readonly string[] | undefined): v is readonly string[] {
  return v !== undefined && v.length > 0;
}

/** `docker run --entrypoint` drops the image's default CMD, so both must be passed explicitly. */
export async function inspectImageEntrypointCmd(
  image: string
): Promise<{ entrypoint: string[]; cmd: string[] }> {
  const args = ['image', 'inspect', '--format', '{{json .Config}}', dockerImageOperand(image)];
  let stdout: string;
  try {
    ({ stdout } = await runDockerStreaming(args, { streamLive: false }));
  } catch (err) {
    throw new Error(`docker image inspect failed: ${messageOf(err)}`);
  }
  const config = JSON.parse(stdout.trim()) as { Entrypoint?: unknown; Cmd?: unknown } | null;
  return {
    entrypoint: stringArray(config?.Entrypoint),
    cmd: stringArray(config?.Cmd),
  };
}

function stringArray(v: unknown): string[] {
  return Array.isArray(v) && v.every((s) => typeof s === 'string') ? (v as string[]) : [];
}

/** Write to a private temp name and rename: other processes must never see a partial binary. */
export async function ensureRieBinary(platform: string, skipPull: boolean): Promise<string> {
  const machine = ELF_MACHINE_BY_PLATFORM[platform];
  if (machine === undefined) throw new Error(`unsupported platform '${platform}'`);
  const root = rieCacheDirectory();
  if (root === undefined) throw new Error('no cache directory (HOME is not set)');
  const target = join(root, platform.replace('/', '-'), RIE_BASENAME);
  if (!isMountableHostPath(target))
    throw new Error(`the cache path ${displayUntrustedValue(target)} contains ':'`);
  let run = inFlight.get(target);
  if (run === undefined) {
    run = (async (): Promise<string> => {
      if ((await isRegularFile(target)) && (await isElfFor(target, machine))) return target;
      await extractRie(platform, target, machine, skipPull);
      return target;
    })();
    inFlight.set(target, run);
    run.catch(() => inFlight.delete(target));
  }
  return run;
}

/** `docker run -v` splits on `:`, so only a Windows drive-root colon is allowed. */
export function isMountableHostPath(
  path: string,
  pathApi: Pick<typeof nodePath, 'parse'> = nodePath
): boolean {
  return !path.slice(pathApi.parse(path).root.length).includes(':');
}

async function isRegularFile(path: string): Promise<boolean> {
  try {
    return (await fs.lstat(path)).isFile();
  } catch {
    return false;
  }
}

async function isElfFor(path: string, machine: number): Promise<boolean> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(path, 'r');
    const header = Buffer.alloc(20);
    const { bytesRead } = await handle.read(header, 0, 20, 0);
    return (
      bytesRead === 20 &&
      header.readUInt32BE(0) === 0x7f454c46 &&
      header.readUInt16LE(18) === machine
    );
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function extractRie(
  platform: string,
  target: string,
  machine: number,
  skipPull: boolean
): Promise<void> {
  const logger = getLogger().child('rie');
  logger.info(
    skipPull
      ? `Copying the Lambda Runtime Interface Emulator for ${platform} out of the local ${RIE_SOURCE_IMAGE} image (one time)...`
      : `Fetching the Lambda Runtime Interface Emulator for ${platform} from ${RIE_SOURCE_IMAGE} (one time)...`
  );
  const dir = dirname(target);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if (!skipPull) {
    try {
      await runDockerStreaming(
        ['pull', '--platform', platform, dockerImageOperand(RIE_SOURCE_IMAGE)],
        {
          streamLive: false,
        }
      );
    } catch (err) {
      throw new Error(`docker pull failed: ${messageOf(err)}`);
    }
  }
  // `docker create` pulls missing images unless told not to; the name prefix lets the orphan sweep
  // find leftovers.
  const name = `${getEmbedConfig().resourceNamePrefix}-rie-extract-${process.pid}-${randomBytes(4).toString('hex')}`;
  const createArgs = [
    'create',
    '--name',
    name,
    ...(skipPull ? ['--pull', 'never'] : []),
    '--platform',
    platform,
    dockerImageOperand(RIE_SOURCE_IMAGE),
  ];
  let containerId: string;
  try {
    containerId = (await runDockerStreaming(createArgs, { streamLive: false })).stdout.trim();
  } catch (err) {
    throw new Error(
      `docker create failed: ${messageOf(err)}` +
        (skipPull
          ? ` (--no-pull: pull ${RIE_SOURCE_IMAGE} once, or run ${getEmbedConfig().binaryName} without --no-pull)`
          : '')
    );
  }
  const tmp = join(dir, `.${RIE_BASENAME}.${process.pid}.${randomBytes(4).toString('hex')}`);
  try {
    try {
      await runDockerStreaming(['cp', `${containerId}:${RIE_SOURCE_PATH}`, tmp], {
        streamLive: false,
      });
    } catch (err) {
      throw new Error(`docker cp failed: ${messageOf(err)}`);
    }
    // `docker cp` keeps symlinks as symlinks: never follow one into a host file.
    if (!(await isRegularFile(tmp)) || !(await isElfFor(tmp, machine))) {
      throw new Error(`the copied ${RIE_SOURCE_PATH} is not a ${platform} executable`);
    }
    await fs.chmod(tmp, 0o755);
    await fs.rename(tmp, target);
  } finally {
    await fs.rm(tmp, { force: true, recursive: true }).catch(() => undefined);
    await runDockerStreaming(['rm', '-f', containerId], { streamLive: false }).catch(
      () => undefined
    );
  }
}

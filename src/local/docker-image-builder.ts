import { createHash } from 'node:crypto';
import { buildDockerImage } from '../assets/docker-build.js';
import type { DockerImageAssetSource } from '../types/assets.js';
import type { AwsEmulatorWorkload } from '../utils/aws-proxy.js';
import { runDockerStreaming } from '../utils/docker-cmd.js';
import { dockerImageOperand } from '../utils/docker-image-operand.js';
import { LocalInvokeBuildError } from '../utils/error-handler.js';
import { displayUntrustedValue } from '../utils/assembly-path.js';
import { displayIdent, displayToolOutput } from '../utils/ident-display.js';
import { getLogger, type Logger } from '../utils/logger.js';
import { isImageInLocalCache } from './ecr-puller.js';
import { getEmbedConfig } from './embed-config.js';

export interface BuildContainerImageOptions {
  architecture: 'x86_64' | 'arm64';
  noBuild?: boolean;
  /**
   * If absent, containment narrows to `cdkOutDir`, which refuses a `cdk.Stage` asset's
   * `../asset.<hash>`.
   */
  assetOutdir?: string;
  workload?: AwsEmulatorWorkload;
  platform?: string;
}

export async function buildContainerImage(
  asset: { source: DockerImageAssetSource },
  cdkOutDir: string,
  options: BuildContainerImageOptions
): Promise<string> {
  const platform = options.platform ?? architectureToPlatform(options.architecture);
  const tag = computeLocalTag(asset.source, platformTagKey(platform));
  const logger = getLogger().child('local-invoke-build');

  if (options.noBuild === true) {
    logger.info(`Skipping docker build (--no-build). Verifying ${tag} is in local registry...`);
    if (!(await isImageInLocalCache(tag))) {
      throw new LocalInvokeBuildError(
        `image ${displayIdent(tag)} not in local registry and --no-build is set; ` +
          'remove --no-build or run `docker build` manually first.'
      );
    }
    logger.debug(`Local tag ${tag} is cached; skipping build.`);
    return tag;
  }

  logger.info(`Building container image (platform=${platform})...`);
  logger.debug(`Local tag: ${tag}`);

  // `executable` sources return their own tag; re-tag to the deterministic one so `--no-build`
  // finds it.
  const actualTag = await buildDockerImage(asset, cdkOutDir, {
    tag,
    platform,
    wrapError: (stderr) =>
      new LocalInvokeBuildError(
        `docker build failed for container Lambda asset ` +
          `(${displayUntrustedValue(asset.source.directory ?? asset.source.executable?.[0] ?? '')}): ${stderr}`
      ),
    progressLabel: `Building container image (platform=${platform})`,
    ...(options.assetOutdir !== undefined && { assetOutdir: options.assetOutdir }),
    ...(options.workload !== undefined && { workload: options.workload }),
  });
  if (actualTag !== tag) {
    logger.debug(
      `Re-tagging executable-built image ${displayIdent(actualTag)} → ${displayIdent(tag)}`
    );
    const tagArgs = ['tag', dockerImageOperand(actualTag), dockerImageOperand(tag)];
    try {
      await runDockerStreaming(tagArgs);
    } catch (err) {
      const e = err as { stderr?: string; message?: string };
      throw new LocalInvokeBuildError(
        `docker tag failed re-tagging ${displayIdent(actualTag)} → ${displayIdent(tag)}: ${displayToolOutput(e.stderr?.trim() || e.message || String(err))}`
      );
    }
  }

  return tag;
}

export function architectureToPlatform(architecture: 'x86_64' | 'arm64'): string {
  return architecture === 'arm64' ? 'linux/arm64' : 'linux/amd64';
}

function platformTagKey(platform: string): string {
  if (platform === 'linux/amd64') return 'x86_64';
  if (platform === 'linux/arm64') return 'arm64';
  return platform;
}

export function platformTagSuffix(platform: string | undefined): string {
  if (!platform) return '';
  const arch = platform
    .toLowerCase()
    .replace(/^linux\//, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return arch ? `-${arch}` : '';
}

function hostPlatform(): string {
  return process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64';
}

const warnedEmulatedPlatforms = new Set<string>();

export function warnIfEmulatedPlatform(
  platform: string | undefined,
  opts: { label?: string; logger?: Logger } = {}
): void {
  if (!platform) return;
  const host = hostPlatform();
  if (platform === host) return;
  if (warnedEmulatedPlatforms.has(platform)) return;
  warnedEmulatedPlatforms.add(platform);
  const logger = opts.logger ?? getLogger();
  const what = opts.label ? `${displayIdent(opts.label)} ` : '';
  logger.warn(
    `Running ${what}under ${platform} emulation on a ${host} host ` +
      '(the declared architecture differs from the host). Emulation is slower ' +
      'and some compiled binaries can fail under it. If the container does not ' +
      'run correctly, enable Rosetta for x86/amd64 emulation in your Docker ' +
      `engine settings, or build the function for ${host}.`
  );
}

export function resetEmulationWarningsForTesting(): void {
  warnedEmulatedPlatforms.clear();
}

export function computeLocalTag(source: DockerImageAssetSource, architecture?: string): string {
  const hash = createHash('sha256');
  pushField(hash, 'directory', source.directory ?? '');
  pushField(hash, 'executable', (source.executable ?? []).join(' '));
  pushField(hash, 'dockerFile', source.dockerFile ?? '');
  pushField(hash, 'dockerBuildTarget', source.dockerBuildTarget ?? '');
  pushField(hash, 'networkMode', source.networkMode ?? '');
  pushField(hash, 'platform', source.platform ?? '');
  pushField(hash, 'dockerBuildSsh', source.dockerBuildSsh ?? '');
  pushField(hash, 'cacheDisabled', source.cacheDisabled ? '1' : '0');
  pushMap(hash, 'dockerBuildArgs', source.dockerBuildArgs);
  pushMap(hash, 'dockerBuildContexts', source.dockerBuildContexts);
  pushMap(hash, 'dockerBuildSecrets', source.dockerBuildSecrets);
  pushField(hash, 'dockerOutputs', (source.dockerOutputs ?? []).join('\x1f'));
  pushField(hash, 'cacheFrom', (source.cacheFrom ?? []).map((o) => JSON.stringify(o)).join('\x1f'));
  pushField(hash, 'cacheTo', source.cacheTo ? JSON.stringify(source.cacheTo) : '');
  // Append last and only when given, so the digest of an arch-less call stays unchanged.
  if (architecture !== undefined) pushField(hash, 'architecture', architecture);
  return `${getEmbedConfig().resourceNamePrefix}-invoke-${hash.digest('hex').slice(0, 16)}`;
}

function pushField(hash: ReturnType<typeof createHash>, name: string, value: string): void {
  hash.update(name);
  hash.update('=');
  hash.update(value);
  hash.update('\0');
}

function pushMap(
  hash: ReturnType<typeof createHash>,
  name: string,
  value: Record<string, string> | undefined
): void {
  hash.update(name);
  hash.update('={');
  if (value) {
    for (const [k, v] of Object.entries(value)) {
      hash.update(k);
      hash.update('=');
      hash.update(v);
      hash.update(';');
    }
  }
  hash.update('}\0');
}

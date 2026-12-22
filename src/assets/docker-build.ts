import { redactDockerArgvValues } from '../utils/docker-argv-redaction.js';
import type { DockerImageAssetSource } from '../types/assets.js';
import { getDockerCmd, runDockerStreaming, spawnStreaming } from '../utils/docker-cmd.js';
import { dockerRegistryEnv } from '../utils/docker-registry-config.js';
import type { AwsEmulatorWorkload } from '../utils/aws-proxy.js';
import { getEmbedConfig } from '../local/embed-config.js';
import { displayUntrustedValue } from '../utils/assembly-path.js';
import { displayToolOutput } from '../utils/ident-display.js';
import { LocalInvokeBuildError } from '../utils/error-handler.js';
import { getLogger } from '../utils/logger.js';
import { resolveAssetSourcePath } from './asset-source-path.js';
import { warnEscapingBuildKitPaths } from './buildkit-passthrough-warnings.js';
import { cacheOptionToFlag } from './docker-cache-option.js';

export interface BuildDockerImageOptions {
  tag?: string;
  platform?: string;
  /** `stderr` must arrive already through displayToolOutput: Dockerfile RUN output is untrusted. */
  wrapError: (stderr: string) => Error;
  progressLabel?: string;
  workload?: AwsEmulatorWorkload;
  /**
   * Absent `assetOutdir` falls back to the manifest dir, which refuses cdk.Stage assets
   * (`../asset.<hash>`).
   */
  assetOutdir?: string;
}

/**
 * Warn with executable[0] and arg count only: the full argv can carry tokens, so it stays at
 * debug. Dedupe the line, never the spawn.
 */
const warnedExecutables = new Set<string>();

export function resetManifestExecutableWarnings(): void {
  warnedExecutables.clear();
}

function warnManifestExecutable(cmd: string, executable: readonly string[], cwd: string): void {
  const logger = getLogger().child('docker-build');
  // `cwd` is part of the key: the same argv in another asset directory is a different script.
  const key = JSON.stringify([cwd, executable]);
  if (warnedExecutables.has(key)) {
    logger.debug(
      `source.executable already announced this process: ` +
        `${displayUntrustedValue(cmd)} (cwd=${displayUntrustedValue(cwd)})`
    );
    return;
  }
  warnedExecutables.add(key);
  const argCount = executable.length - 1;
  logger.warn(
    `Docker asset source.executable runs a command this asset manifest chose, on ` +
      `this machine: ${displayUntrustedValue(cmd)}` +
      (argCount > 0 ? ` (with ${argCount} argument(s); --verbose shows them)` : '') +
      `. ${getEmbedConfig().productName} runs it, matching the CDK CLI — a pre-synthesized assembly is ` +
      `trusted input. Note that this means running a local command against a ` +
      `pre-synthesized assembly DOES execute code from it, which the ` +
      `CloudFormation template does not show.`
  );
}

export async function buildDockerImage(
  asset: { source: DockerImageAssetSource },
  cdkOutDir: string,
  options: BuildDockerImageOptions
): Promise<string> {
  const source = asset.source;
  const logger = getLogger().child('docker-build');

  const assetOutdir = options.assetOutdir ?? cdkOutDir;
  const contextDirectory = (directory: string, sink: string): string =>
    resolveAssetSourcePath({
      manifestDir: cdkOutDir,
      value: directory,
      assetOutdir,
      absolute: 'fold',
      field: 'source.directory',
      subject: 'Docker image asset',
      action: 'build it',
      sink,
      // Not options.wrapError: callers prefix "docker build failed", and nothing was built.
      wrapError: (message) => new LocalInvokeBuildError(message),
    });

  // No BUILDX_NO_DEFAULT_ATTESTATIONS for executables: the script owns it (CDK CLI parity).
  if (source.executable && source.executable.length > 0) {
    const [cmd, ...args] = source.executable;
    if (!cmd) {
      throw options.wrapError('asset source.executable[] is empty');
    }
    const cwd = source.directory
      ? contextDirectory(
          source.directory,
          "run this asset's source.executable with that directory as its working directory"
        )
      : cdkOutDir;

    logger.debug(
      `Building Docker image via executable: ${displayUntrustedValue(redactDockerArgvValues(source.executable).join(' '))} ` +
        `(cwd=${displayUntrustedValue(cwd)})`
    );
    warnManifestExecutable(cmd, source.executable, cwd);

    let result;
    try {
      result = await spawnStreaming(cmd, args, { cwd, env: dockerRegistryEnv(options.workload) });
    } catch (err) {
      const e = err as { stderr?: string; message?: string };
      throw options.wrapError(displayToolOutput(e.stderr || e.message || String(err)));
    }
    const tag = result.stdout.trim();
    if (!tag) {
      throw options.wrapError(
        `docker build executable produced no output (expected the local image tag on stdout): ${displayUntrustedValue(cmd)}`
      );
    }
    return tag;
  }

  if (!source.directory) {
    throw options.wrapError(
      // Field names only: the values carry build args and cache credentials.
      `DockerImageAssetSource must set either 'directory' or 'executable' (fields present: ${displayUntrustedValue(Object.keys(source).join(', ') || 'none')})`
    );
  }
  if (!options.tag) {
    throw options.wrapError('buildDockerImage(directory mode) requires options.tag');
  }

  const buildArgs = buildDockerBuildCommand(source, options.tag, options.platform);
  // Context must be `.` with cwd = asset dir: BuildKit resolves relative --secret src /
  // --build-context paths against cwd.
  const contextDir = contextDirectory(
    source.directory,
    `send that directory to docker build as the context of an image ` +
      `${getEmbedConfig().productName} then runs locally`
  );
  buildArgs.push('.');

  warnEscapingBuildKitPaths(source, contextDir, assetOutdir);

  logger.debug(
    `${getDockerCmd()} ${redactDockerArgvValues(buildArgs)
      .map((a) => displayUntrustedValue(a))
      .join(' ')} (cwd=${displayUntrustedValue(contextDir)})`
  );

  try {
    await runDockerStreaming(buildArgs, {
      cwd: contextDir,
      // Without BUILDX_NO_DEFAULT_ATTESTATIONS=1, provenance manifests break ECR's single-arch
      // pull.
      env: { ...dockerRegistryEnv(options.workload), BUILDX_NO_DEFAULT_ATTESTATIONS: '1' },
      ...(options.progressLabel !== undefined && { progressLabel: options.progressLabel }),
    });
  } catch (err) {
    const e = err as { stderr?: string; message?: string };
    throw options.wrapError(displayToolOutput(e.stderr || e.message || String(err)));
  }

  return options.tag;
}

export function buildDockerBuildCommand(
  source: DockerImageAssetSource,
  tag: string,
  platformOverride?: string
): string[] {
  const args: string[] = ['build', '--tag', tag];

  if (source.dockerBuildArgs) {
    for (const [k, v] of Object.entries(source.dockerBuildArgs)) {
      args.push('--build-arg', `${k}=${v}`);
    }
  }

  if (source.dockerBuildContexts) {
    for (const [k, v] of Object.entries(source.dockerBuildContexts)) {
      args.push('--build-context', `${k}=${v}`);
    }
  }

  if (source.dockerBuildSecrets) {
    for (const [k, v] of Object.entries(source.dockerBuildSecrets)) {
      args.push('--secret', `id=${k},${v}`);
    }
  }

  if (source.dockerBuildSsh) {
    args.push('--ssh', source.dockerBuildSsh);
  }

  if (source.dockerBuildTarget) {
    args.push('--target', source.dockerBuildTarget);
  }

  if (source.dockerFile) {
    args.push('--file', source.dockerFile);
  }

  if (source.networkMode) {
    args.push('--network', source.networkMode);
  }

  const platform = platformOverride ?? source.platform;
  if (platform) {
    args.push('--platform', platform);
  }

  if (source.dockerOutputs) {
    for (const output of source.dockerOutputs) {
      args.push(`--output=${output}`);
    }
  }

  if (source.cacheFrom) {
    for (const c of source.cacheFrom) {
      args.push('--cache-from', cacheOptionToFlag(c));
    }
  }
  if (source.cacheTo) {
    args.push('--cache-to', cacheOptionToFlag(source.cacheTo));
  }
  if (source.cacheDisabled) {
    args.push('--no-cache');
  }

  return args;
}

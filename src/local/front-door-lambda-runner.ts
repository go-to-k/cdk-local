import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { getLogger } from '../utils/logger.js';
import {
  pickFreePort,
  pullImage,
  removeContainer,
  runDetached,
  streamLogs,
} from './docker-runner.js';
import { architectureToPlatform, buildContainerImage } from './docker-image-builder.js';
import { pullEcrImage, parseEcrUri } from './ecr-puller.js';
import { invokeRie, waitForRieReady } from './rie-client.js';
import { resolveRieWrap } from './rie-mount.js';
import {
  resolveRuntimeCodeMountPath,
  resolveRuntimeFileExtension,
  resolveRuntimeImage,
} from './runtime-image.js';
import {
  AssetManifestLoader,
  getDockerImageBySourceHash,
} from '../assets/asset-manifest-loader.js';
import { assetPathDirs, materializeAssetCodeDir } from './lambda-resolver.js';
import type { ResolvedImageLambda, ResolvedLambda, ResolvedZipLambda } from './lambda-resolver.js';
import { getEmbedConfig } from './embed-config.js';
import { createContainerStartGuard } from './container-start-guard.js';
import { readCdkPathOrUndefined } from '../cli/cdk-path.js';
import { displayIdent } from '../utils/ident-display.js';
import { displayUntrustedValue } from '../utils/assembly-path.js';
import {
  applyWorkloadEnvCredentials,
  warnWorkloadCredentialsStripped,
} from '../utils/workload-identity.js';

export interface FrontDoorLambdaRunnerOptions {
  containerHost: string;
  skipPull?: boolean;
  platformOverride?: string;
  ecrRoleArn?: string;
  region?: string;
  streamLogs?: boolean;
  containerEnv?: Record<string, string>;
  /** Decrypted SecureString keys; keep them off the `docker run` argv. */
  sensitiveEnvKeys?: Set<string>;
}

interface ImagePlan {
  image: string;
  mounts: { hostPath: string; containerPath: string; readOnly?: boolean }[];
  cmd: string[];
  platform?: string;
  entryPoint?: string[];
  workingDir?: string;
  inlineTmpDir?: string;
  assetTmpDir?: string;
}

function forwardAwsEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  const passThrough = [
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_SESSION_TOKEN',
    'AWS_REGION',
    'AWS_DEFAULT_REGION',
  ] as const;
  for (const key of passThrough) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  // No credential overlay follows this fallback env, so warn here if stripping leaves it empty.
  if (applyWorkloadEnvCredentials(env) === 'stripped' && !env['AWS_ACCESS_KEY_ID']) {
    warnWorkloadCredentialsStripped();
  }
  return env;
}

function materializeInlineCode(handler: string, source: string, fileExtension: string): string {
  const lastDot = handler.lastIndexOf('.');
  if (lastDot <= 0) {
    throw new Error(
      `Handler ${displayIdent(handler)} is malformed: expected '<modulePath>.<exportName>'.`
    );
  }
  const modulePath = handler.substring(0, lastDot);
  const dir = mkdtempSync(
    path.join(tmpdir(), `${getEmbedConfig().resourceNamePrefix}-alb-lambda-`)
  );
  const filePath = path.join(dir, `${modulePath}${fileExtension}`);
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, source, 'utf-8');
  return dir;
}

async function resolveZipImagePlan(
  lambda: ResolvedZipLambda,
  opts: FrontDoorLambdaRunnerOptions
): Promise<ImagePlan> {
  let inlineTmpDir: string | undefined;
  let assetTmpDir: string | undefined;
  let codeDir = lambda.codePath;
  if (codeDir === null) {
    inlineTmpDir = materializeInlineCode(
      lambda.handler,
      lambda.inlineCode ?? '',
      resolveRuntimeFileExtension(lambda.runtime)
    );
    codeDir = inlineTmpDir;
  } else {
    const materialized = materializeAssetCodeDir(codeDir);
    codeDir = materialized.dir;
    assetTmpDir = materialized.tmpDir;
  }
  const image = resolveRuntimeImage(lambda.runtime);
  const platform = opts.platformOverride ?? architectureToPlatform(lambda.architecture);
  await pullImage(image, opts.skipPull === true, platform);
  const containerCodePath = resolveRuntimeCodeMountPath(lambda.runtime);
  return {
    image,
    platform,
    mounts: [{ hostPath: codeDir, containerPath: containerCodePath, readOnly: true }],
    cmd: [lambda.handler],
    ...(inlineTmpDir !== undefined && { inlineTmpDir }),
    ...(assetTmpDir !== undefined && { assetTmpDir }),
  };
}

async function resolveContainerImagePlan(
  lambda: ResolvedImageLambda,
  opts: FrontDoorLambdaRunnerOptions
): Promise<ImagePlan> {
  const logger = getLogger().child('front-door-lambda');
  const platform = opts.platformOverride ?? architectureToPlatform(lambda.architecture);

  const manifestPath = lambda.stack.assetManifestPath;
  let imageRef: string;
  let localBuilt = false;
  if (manifestPath) {
    const cdkOutDir = path.dirname(manifestPath);
    const loader = new AssetManifestLoader();
    const manifest = await loader.loadStackManifest(lambda.stack, cdkOutDir);
    const entry = manifest ? getDockerImageBySourceHash(manifest, lambda.imageUri) : undefined;
    if (entry) {
      imageRef = await buildContainerImage(entry.asset, cdkOutDir, {
        architecture: lambda.architecture,
        // Must be the same platform `docker run --platform` uses.
        platform,
        assetOutdir: assetPathDirs(lambda.stack).assetOutdir,
        workload: { logicalId: lambda.logicalId, cdkPath: readCdkPathOrUndefined(lambda.resource) },
      });
      localBuilt = true;
    }
  }
  if (!localBuilt) {
    if (!parseEcrUri(lambda.imageUri)) {
      throw new Error(
        `Container Lambda ${displayIdent(lambda.logicalId)} has no matching asset in cdk.out, and Code.ImageUri ` +
          `${displayUntrustedValue(lambda.imageUri)} is not an ECR URI ${getEmbedConfig().binaryName} can authenticate against. ` +
          'Re-synthesize the CDK app or deploy the image to ECR first.'
      );
    }
    logger.info(
      `No matching cdk.out asset for ${displayUntrustedValue(lambda.imageUri)}; falling back to ECR pull...`
    );
    imageRef = await pullEcrImage(lambda.imageUri, {
      skipPull: opts.skipPull === true,
      // Must be the same platform `docker run --platform` uses.
      platform,
      workload: { logicalId: lambda.logicalId, cdkPath: readCdkPathOrUndefined(lambda.resource) },
      ...(opts.region !== undefined && { region: opts.region }),
      ...(opts.ecrRoleArn !== undefined && { ecrRoleArn: opts.ecrRoleArn }),
    });
  }

  const rie = await resolveRieWrap({
    image: imageRef!,
    platform,
    entryPoint: lambda.imageConfig.entryPoint,
    command: lambda.imageConfig.command,
    skipPull: opts.skipPull === true,
  });

  return {
    image: imageRef!,
    mounts: rie ? [rie.mount] : [],
    cmd: rie ? rie.cmd : (lambda.imageConfig.command ?? []),
    platform,
    ...(rie && { entryPoint: rie.entryPoint }),
    ...(!rie &&
      lambda.imageConfig.entryPoint &&
      lambda.imageConfig.entryPoint.length > 0 && {
        entryPoint: lambda.imageConfig.entryPoint,
      }),
    ...(lambda.imageConfig.workingDirectory !== undefined && {
      workingDir: lambda.imageConfig.workingDirectory,
    }),
  };
}

export interface FrontDoorLambdaRunner {
  readonly logicalId: string;
  start(): Promise<void>;
  invoke(event: unknown, timeoutMs?: number): Promise<unknown>;
  stop(): Promise<void>;
}

export function createFrontDoorLambdaRunner(
  lambda: ResolvedLambda,
  opts: FrontDoorLambdaRunnerOptions
): FrontDoorLambdaRunner {
  const logger = getLogger().child('front-door-lambda');
  const defaultTimeoutMs = Math.max(30_000, lambda.timeoutSec * 2 * 1000);

  let plan: ImagePlan | undefined;
  let containerId: string | undefined;
  let hostPort: number | undefined;
  let stopLogStream: (() => void) | undefined;
  let starting: Promise<void> | undefined;
  let stopped = false;
  // A signal can call stop() while start() is still booting; the guard handles the in-flight
  // `docker run`.
  const startGuard = createContainerStartGuard({ cancelledCode: 'FRONT_DOOR_LAMBDA_STOPPED' });

  function removePlanTmpDirs(p: ImagePlan | undefined): void {
    if (p?.inlineTmpDir) {
      try {
        rmSync(p.inlineTmpDir, { recursive: true, force: true });
      } catch (err) {
        logger.debug(
          `Failed to remove inline-code tmpdir ${p.inlineTmpDir}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    if (p?.assetTmpDir) {
      try {
        rmSync(p.assetTmpDir, { recursive: true, force: true });
      } catch (err) {
        logger.debug(
          `Failed to remove zip-asset tmpdir ${p.assetTmpDir}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }

  async function doStart(): Promise<void> {
    const resolved =
      lambda.kind === 'zip'
        ? await resolveZipImagePlan(lambda, opts)
        : await resolveContainerImagePlan(lambda, opts);
    if (stopped) {
      removePlanTmpDirs(resolved);
      throw new Error('FrontDoorLambdaRunner stopped while starting');
    }
    plan = resolved;
    const port = await pickFreePort();
    hostPort = port;
    const name = `${getEmbedConfig().resourceNamePrefix}-alblambda-${lambda.logicalId}-${process.pid}-${Math.floor(
      Math.random() * 1_000_000
    )}`;
    const env: Record<string, string> = opts.containerEnv
      ? { ...opts.containerEnv }
      : {
          AWS_LAMBDA_FUNCTION_NAME: lambda.logicalId,
          AWS_LAMBDA_FUNCTION_MEMORY_SIZE: String(lambda.memoryMb),
          AWS_LAMBDA_FUNCTION_TIMEOUT: String(lambda.timeoutSec),
          AWS_LAMBDA_FUNCTION_VERSION: '$LATEST',
          AWS_LAMBDA_LOG_GROUP_NAME: `/aws/lambda/${lambda.logicalId}`,
          AWS_LAMBDA_LOG_STREAM_NAME: 'local',
          ...forwardAwsEnv(),
        };
    logger.info(
      `Starting Lambda target container for ${lambda.logicalId} (image=${resolved.image}, port=${port})...`
    );
    const id = await startGuard.run(
      () =>
        runDetached({
          image: resolved.image,
          mounts: resolved.mounts,
          env,
          ...(opts.sensitiveEnvKeys &&
            opts.sensitiveEnvKeys.size > 0 && { sensitiveEnvKeys: opts.sensitiveEnvKeys }),
          cmd: resolved.cmd,
          hostPort: port,
          host: opts.containerHost,
          name,
          ...(resolved.platform !== undefined && { platform: resolved.platform }),
          ...(resolved.entryPoint !== undefined && { entryPoint: resolved.entryPoint }),
          ...(resolved.workingDir !== undefined && { workingDir: resolved.workingDir }),
        }),
      name
    );
    containerId = id;
    stopLogStream = opts.streamLogs === false ? undefined : streamLogs(id);
    try {
      await waitForRieReady(opts.containerHost, port, 30_000);
    } catch (err) {
      try {
        stopLogStream?.();
      } catch {
        /** swallow */
      }
      await removeContainer(id).catch(() => undefined);
      containerId = undefined;
      throw err;
    }
  }

  return {
    logicalId: lambda.logicalId,
    async start(): Promise<void> {
      if (stopped) throw new Error('FrontDoorLambdaRunner.start called after stop');
      if (containerId) return;
      if (!starting) starting = doStart();
      await starting;
    },
    async invoke(event: unknown, timeoutMs?: number): Promise<unknown> {
      if (!containerId || hostPort === undefined) {
        throw new Error(
          `FrontDoorLambdaRunner(${displayIdent(lambda.logicalId)}).invoke called before start() completed.`
        );
      }
      const result = await invokeRie(
        opts.containerHost,
        hostPort,
        event,
        timeoutMs ?? defaultTimeoutMs
      );
      return result.payload;
    },
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      // Must precede the first await so no `docker run` can begin after this check.
      const pendingContainer = startGuard.stop();
      try {
        stopLogStream?.();
      } catch (err) {
        logger.debug(
          `stopLogStream(${displayIdent(lambda.logicalId)}) failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      // Read containerId only after the await: start() may set it meanwhile.
      const pendingId = await pendingContainer;
      containerId ??= pendingId;
      if (containerId) {
        try {
          await removeContainer(containerId);
        } catch (err) {
          logger.warn(
            `Failed to remove Lambda target container for ${lambda.logicalId}: ${err instanceof Error ? err.message : String(err)}. Continuing cleanup.`
          );
        }
        containerId = undefined;
      }
      removePlanTmpDirs(plan);
    },
  };
}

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
import {
  architectureToPlatform,
  buildContainerImage,
  platformToArchitecture,
} from './docker-image-builder.js';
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

/**
 * Issue #123 (Lambda-target slice) — boot a single Lambda function in a
 * long-lived RIE container behind a local ALB front-door, and invoke it per
 * request. This is the Lambda counterpart of the ECS `FrontDoorEndpointPool`:
 * where an ECS forward target round-robins live replica ports, a Lambda forward
 * target keeps ONE warm RIE container and invokes it via the same machinery
 * `cdkl invoke` / `start-api` use (`runDetached` -> `waitForRieReady` ->
 * `invokeRie`).
 *
 * Lifecycle:
 *   - `start()` resolves the image plan (ZIP base image + bind mount, or a
 *     built/pulled container image), `docker run`s it detached, and waits for
 *     RIE to come up. Idempotent — a second `start()` is a no-op.
 *   - `invoke(event)` POSTs the event to RIE and returns the parsed payload.
 *     The container serializes invokes on its own (one warm container, like a
 *     concurrency-1 Lambda locally); the front-door's per-request handling is
 *     what concurrency the dev loop needs.
 *   - `stop()` tears the container down + removes any materialized tmpdirs.
 *     Idempotent.
 *
 * Scope: the common ZIP (asset / inline) and IMAGE (local-build / ECR-pull)
 * cases. Lambda Layers are intentionally NOT mounted here in v1 (the front-door
 * Lambda-target path targets simple request handlers; layered functions remain
 * reachable via `cdkl invoke` / `start-api`). Env-var / state substitution and
 * `--assume-role` credential injection are also out of scope for the v1
 * front-door Lambda target — the handler runs with the dev shell's forwarded
 * AWS env (same default as `cdkl invoke` without `--assume-role`).
 */

export interface FrontDoorLambdaRunnerOptions {
  /** Host interface to bind the RIE port to (the `--container-host` value). */
  containerHost: string;
  /** Skip `docker pull` for the base image (the `--no-pull` flag). */
  skipPull?: boolean;
  /** Force `docker run --platform` for the IMAGE path. */
  platformOverride?: string;
  /** Role ARN to assume before authenticating against ECR (IMAGE ECR-pull path). */
  ecrRoleArn?: string;
  /** Region passed to the ECR-pull fallback. */
  region?: string;
  /** Whether to attach `docker logs -f`. Default true. */
  streamLogs?: boolean;
  /**
   * Pre-resolved container environment (issue #380). The caller resolves the
   * function's declared env vars + `--from-cfn-stack` state substitution +
   * `--assume-role` / shell creds via the shared `resolveLambdaContainerEnv`,
   * so a CDN-/ALB-fronted Lambda reaches the same deployed resources as a
   * direct `cdkl invoke`. When present, this REPLACES the runner's env base
   * entirely — `resolveLambdaContainerEnv` already emits the six
   * `AWS_LAMBDA_FUNCTION_*` identity vars (from the same `ResolvedLambda`), so
   * the caller owns the full env. When absent, the runner builds the
   * `AWS_LAMBDA_*` base itself and forwards only the dev shell's AWS env (the
   * pre-#380 behavior).
   */
  containerEnv?: Record<string, string>;
  /** Env keys carrying decrypted SecureStrings — kept off the `docker run` argv. */
  sensitiveEnvKeys?: Set<string>;
}

interface ImagePlan {
  image: string;
  mounts: { hostPath: string; containerPath: string; readOnly?: boolean }[];
  cmd: string[];
  platform?: string;
  entryPoint?: string[];
  workingDir?: string;
  /** Temp dir to remove on stop (materialized inline ZIP code). */
  inlineTmpDir?: string;
  /** Temp dir to remove on stop (extracted `.zip`-packaged asset). */
  assetTmpDir?: string;
}

/** Forward the dev shell's AWS credential / region env into the Lambda container. */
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
  // Caller mode (go-to-k/cdk-local#783): the copied triple is the --role-arn role; hand the
  // container the caller's instead. Before any --profile / --assume-role injection, which still wins.
  // This env is final (no overlay follows), so a strip that left it empty is warned here.
  if (applyWorkloadEnvCredentials(env) === 'stripped' && !env['AWS_ACCESS_KEY_ID']) {
    warnWorkloadCredentialsStripped();
  }
  return env;
}

/**
 * Materialize an inline (`Code.ZipFile`) ZIP Lambda's source into a temp dir at
 * the path implied by `handler`, returning the dir to bind-mount. Mirrors
 * `local-invoke.ts:materializeInlineCode`.
 */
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
    // A `.zip`-packaged asset is extracted to a temp dir for the bind-mount;
    // an already-unzipped asset dir passes through (no tmpDir to clean up).
    const materialized = materializeAssetCodeDir(codeDir);
    codeDir = materialized.dir;
    assetTmpDir = materialized.tmpDir;
  }
  const image = resolveRuntimeImage(lambda.runtime);
  // Run the base image at the Lambda's declared architecture (emulated when the
  // host arch differs) so a `provided.*` `bootstrap` does not hit an "exec
  // format error". Mirrors the IMAGE path's `platformOverride ?? <arch>`.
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
        // The architecture `docker run --platform` below uses, override
        // included, so the build and the run cannot diverge (#1038).
        architecture: platformToArchitecture(platform),
        // The containment bound for `source.directory` (go-to-k/cdk-local#745).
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
      // The variant `docker run --platform` below runs (#1038).
      platform,
      workload: { logicalId: lambda.logicalId, cdkPath: readCdkPathOrUndefined(lambda.resource) },
      ...(opts.region !== undefined && { region: opts.region }),
      ...(opts.ecrRoleArn !== undefined && { ecrRoleArn: opts.ecrRoleArn }),
    });
  }

  // Issue #867: run the image under a mounted Lambda RIE so an image on a
  // non-AWS base (no emulator of its own) still answers the invoke endpoint.
  // `undefined` keeps the image's own shape (already an RIE, or no binary).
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

/**
 * A booted, invokable Lambda behind the front-door. Reuses the same RIE
 * container machinery as `cdkl invoke`. Construct via {@link createFrontDoorLambdaRunner}.
 */
export interface FrontDoorLambdaRunner {
  /** Logical id of the backing `AWS::Lambda::Function` (diagnostics). */
  readonly logicalId: string;
  /** Boot the RIE container (idempotent). Throws if the container never becomes ready. */
  start(): Promise<void>;
  /** Invoke the warm container with the ALB event; returns the parsed RIE payload. */
  invoke(event: unknown, timeoutMs?: number): Promise<unknown>;
  /** Tear the container down + remove any materialized tmpdirs (idempotent). */
  stop(): Promise<void>;
}

/**
 * Build a {@link FrontDoorLambdaRunner} for a resolved Lambda. Construction is
 * pure (no docker work); `start()` does the boot. The invoke timeout defaults
 * to `max(30s, timeoutSec * 2 * 1000)` — same formula as `cdkl invoke`.
 */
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
  // go-to-k/cdk-local#973: `stop()` from a signal's cleanup can land while
  // `start()` is still booting (start-alb / start-cloudfront boot their
  // targets before serving). The guard hands `stop()` the id of a
  // `docker run` in flight (or removes it by name when the run fails) and
  // refuses a run that would begin after it.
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
    // `stop()` ran while the plan resolved: it saw no plan, so the tmpdirs
    // this plan materialized are removed here.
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
    // When the caller pre-resolved the container env (issue #380 — declared
    // env vars + `--from-cfn-stack` state substitution + `--assume-role` /
    // shell creds, via `resolveLambdaContainerEnv`), it already carries the
    // `AWS_LAMBDA_*` identity vars + resolved env + credentials, so use it
    // directly. Otherwise fall back to the pre-#380 behavior: `AWS_LAMBDA_*`
    // + only the dev shell's forwarded AWS env.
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
      // RIE never came up — clean up before propagating so we don't leak.
      try {
        stopLogStream?.();
      } catch {
        /* swallow */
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
      // Before the first await: no `docker run` may begin once this has looked.
      const pendingContainer = startGuard.stop();
      try {
        stopLogStream?.();
      } catch (err) {
        logger.debug(
          `stopLogStream(${displayIdent(lambda.logicalId)}) failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      // Read `containerId` only after the await: `start()` may set it meanwhile.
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

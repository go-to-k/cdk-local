import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import {
  addAwsEndpointOptions,
  emulateRoleViaOption,
  warnIfEmulateRoleViaUnused,
} from '../options.js';
import {
  activateWorkloadAwsWiring,
  logMixedModeForWorkload,
  roleHopsGoToAwsEmulator,
  stateRoleRecordIsEmulatorSide,
  stateRecordIsEmulatorCopy,
  takeAwsEmulatorStateSourceHint,
} from '../../local/workload-aws-wiring.js';
import { tmpdir } from 'node:os';
import { dirname } from 'node:path';
import * as path from 'node:path';
import { Command, Option } from 'commander';
import {
  appOptions,
  commonOptions,
  contextOptions,
  regionOption,
  parseContextOptions,
} from '../options.js';
import { resolveProfileCredentials } from '../../utils/profile-resolver.js';
import {
  accountLookupStsClientConfig,
  applyWorkloadEnvCredentials,
  warnWorkloadCredentialsStripped,
} from '../../utils/workload-identity.js';
import { resolveContainerRegion, setContainerRegion } from '../../utils/profile-region.js';
import { getLogger } from '../../utils/logger.js';
import { createShutdownSignalHandler } from '../../utils/shutdown-signal.js';
import { describeAwsFailureForWarn, flattenToOneLine } from '../../local/credential-error.js';
import {
  applyRoleArnIfSet,
  assumeRoleCredentials,
  AssumeRoleFailure,
  describeRejectedRoleArn,
  isIamRoleArn,
} from '../../utils/role-arn.js';
import { CdkLocalError, withErrorHandling } from '../../utils/error-handler.js';
import { listTargets } from '../../local/target-lister.js';
import { copyLayerTreeLastWins } from '../../local/layer-tree-copy.js';
import { resolveSingleTarget } from '../../local/target-picker.js';
import { Synthesizer, type SynthesisOptions } from '../../synthesis/synthesizer.js';
import { withNestedStacks } from '../../synthesis/nested-stacks.js';
import { resolveApp } from '../config-loader.js';
import { readCdkPathOrUndefined } from '../cdk-path.js';
import {
  createLocalStateProvider,
  deployedStackNamePseudo,
  resolveCfnFallbackRegion,
  type ExtraStateProviders,
  type LocalStateSourceOptions,
  isCfnFlagPresent,
} from './local-state-source.js';
import type { LocalStateProvider } from '../../local/local-state-provider.js';
import {
  getEmbedConfig,
  setEmbedConfig,
  type CdkLocalEmbedConfig,
} from '../../local/embed-config.js';
import {
  assetPathDirs,
  resolveLambdaTarget,
  materializeAssetCodeDir,
  type ResolvedImageLambda,
  type ResolvedLambda,
  type ResolvedLambdaLayer,
  type ResolvedZipLambda,
} from '../../local/lambda-resolver.js';
import { materializeLayerFromArn } from '../../local/layer-arn-materializer.js';
import type { AwsEmulatorWorkload } from '../../utils/aws-proxy.js';
import {
  readEnvVarsFileText,
  resolveEnvVars,
  type EnvOverrideFile,
} from '../../local/env-resolver.js';
import { prefetchStateAttributes } from '../../local/state-attribute-readback.js';
import {
  applyDeployedEnvFallback,
  containsCrossStackIntrinsic,
  substituteEnvVarsFromStateAsync,
  type PseudoParameters,
  type StateEnvSubstitutionAudit,
  type SubstitutionContext,
} from '../../local/state-resolver.js';
import {
  DynamicReferenceResolver,
  deployedFillMayBeSecret,
  firstUsableRegion,
  keysNotFromTemplate,
  keysOverriddenBy,
  resolveDynamicReferencesInEnv,
  withoutKeys,
} from '../../local/dynamic-reference-resolver.js';
import { derivePartitionAndUrlSuffix } from '../../local/ecs-task-resolver.js';
import {
  resolveRuntimeCodeMountPath,
  resolveRuntimeFileExtension,
  resolveRuntimeImage,
} from '../../local/runtime-image.js';
import {
  ensureDockerAvailable,
  pickFreePort,
  pullImage,
  removeContainer,
  runDetached,
  streamLogs,
} from '../../local/docker-runner.js';
import { createContainerStartGuard } from '../../local/container-start-guard.js';
import {
  applyDebuggerEnv,
  debugTimeoutNotice,
  rieInvokeTimeoutMs,
} from '../../local/debug-timeout.js';
import { resolveHostGatewayExtraHosts } from '../../local/docker-version.js';
import { architectureToPlatform, buildContainerImage } from '../../local/docker-image-builder.js';
import { pullEcrImage, parseEcrUri } from '../../local/ecr-puller.js';
import { invokeRie, waitForRieReady } from '../../local/rie-client.js';
import { resolveRieWrap } from '../../local/rie-mount.js';
import {
  AssetManifestLoader,
  getDockerImageBySourceHash,
} from '../../assets/asset-manifest-loader.js';
import { singleFlight } from '../../utils/single-flight.js';
import { displayIdent, displayStackName } from '../../utils/ident-display.js';
import { displayUntrustedValue } from '../../utils/assembly-path.js';
import { namedEnvAwsRegion, regionOrAmbientDefault } from '../../utils/ambient-default-region.js';
import {
  writeProfileCredentialsFile,
  type ProfileCredentialsFile,
} from './local-profile-credentials-file.js';
import type { StackState } from '../../types/state.js';
type RoleHintState = StackState & {
  realSideUnread?: boolean;
  realSideLogicalIds?: readonly string[];
};

interface LocalInvokeOptions {
  app?: string;
  output: string;
  verbose: boolean;
  region?: string;
  profile?: string;
  roleArn?: string;
  context?: string[];
  event?: string;
  eventStdin?: boolean;
  envVars?: string;
  pull: boolean;
  build: boolean;
  debugPort?: string;
  containerHost: string;
  assumeRole?: string | boolean;
  emulateRoleVia?: string;
  layerRoleArn?: string;
  ecrRoleArn?: string;
  fromCfnStack?: string | boolean;
  stackRegion?: string;
  responseFile?: string;
  [key: string]: unknown;
}

export interface CreateLocalInvokeCommandOptions {
  extraStateProviders?: ExtraStateProviders;
  embedConfig?: CdkLocalEmbedConfig;
}

async function localInvokeCommand(
  target: string | undefined,
  options: LocalInvokeOptions,
  extraStateProviders: ExtraStateProviders | undefined
): Promise<void> {
  const logger = getLogger();
  if (options.verbose) {
    logger.setLevel('debug');
  }

  let imagePlan: ImagePlan | undefined;
  let containerId: string | undefined;
  let stopLogs: (() => void) | undefined;
  let sigintHandler: (() => void) | undefined;
  let sigtermHandler: (() => void) | undefined;
  let profileCredsFile: ProfileCredentialsFile | undefined;

  const startGuard = createContainerStartGuard({ cancelledCode: 'LOCAL_INVOKE_CANCELLED' });

  const cleanup = singleFlight(
    async (): Promise<void> => {
      const pendingContainer = startGuard.stop();
      if (stopLogs) {
        try {
          stopLogs();
        } catch (err) {
          getLogger().debug(
            `streamLogs stop failed: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
      containerId ??= await pendingContainer;
      if (containerId) {
        try {
          await removeContainer(containerId);
        } catch (err) {
          getLogger().debug(
            `removeContainer(${containerId}) failed: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
      if (imagePlan?.inlineTmpDir) {
        try {
          rmSync(imagePlan.inlineTmpDir, { recursive: true, force: true });
        } catch (err) {
          getLogger().debug(
            `Failed to remove inline-code tmpdir ${imagePlan.inlineTmpDir}: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        }
      }
      if (imagePlan?.assetTmpDir) {
        try {
          rmSync(imagePlan.assetTmpDir, { recursive: true, force: true });
        } catch (err) {
          getLogger().debug(
            `Failed to remove zip-asset tmpdir ${imagePlan.assetTmpDir}: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        }
      }
      if (imagePlan?.layersTmpDir) {
        try {
          rmSync(imagePlan.layersTmpDir, { recursive: true, force: true });
        } catch (err) {
          getLogger().debug(
            `Failed to remove merged-layers tmpdir ${imagePlan.layersTmpDir}: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        }
      }
      if (imagePlan?.layerArnTmpDirs) {
        for (const dir of imagePlan.layerArnTmpDirs) {
          try {
            rmSync(dir, { recursive: true, force: true });
          } catch (err) {
            getLogger().debug(
              `Failed to remove ARN-layer tmpdir ${dir}: ${
                err instanceof Error ? err.message : String(err)
              }`
            );
          }
        }
      }
      if (profileCredsFile) {
        try {
          await profileCredsFile.dispose();
        } catch (err) {
          getLogger().debug(
            `Failed to remove profile credentials tmpdir ${profileCredsFile.hostPath}: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        }
      }
    },
    (err) => {
      getLogger().debug(`cleanup failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  );

  const onSignal = createShutdownSignalHandler({
    cleanup,
    stoppingMessage: (signal) => `Received ${signal}, removing the Lambda container...`,
    forceExitHint: `Run 'docker ps -a --filter name=${getEmbedConfig().resourceNamePrefix}-' to find what is left.`,
    info: (m) => logger.info(m),
    warn: (m) => logger.warn(m),
  });
  sigintHandler = (): void => onSignal('SIGINT');
  sigtermHandler = (): void => onSignal('SIGTERM');
  process.on('SIGINT', sigintHandler);
  process.on('SIGTERM', sigtermHandler);

  try {
    await activateWorkloadAwsWiring({ ...options, singleWorkload: true });
    warnIfEmulateRoleViaUnused(options.emulateRoleVia, {
      roleFlag: '--assume-role',
      roleRequested: options.assumeRole !== undefined && options.assumeRole !== false,
    });
    await applyRoleArnIfSet({
      roleArn: options.roleArn,
      region: options.region,
      profile: options.profile,
    });

    await ensureDockerAvailable();

    const profileCredentials = options.profile
      ? await resolveProfileCredentials(options.profile)
      : undefined;

    if (options.profile && profileCredentials) {
      profileCredsFile = await writeProfileCredentialsFile(options.profile, profileCredentials);
    }

    const appCmd = resolveApp(options.app);
    if (!appCmd) {
      throw new Error(
        `No CDK app specified. Pass --app, set ${getEmbedConfig().envPrefix}_APP, or add "app" to cdk.json.`
      );
    }

    logger.info('Synthesizing CDK app...');
    const synthesizer = withNestedStacks(new Synthesizer());
    const context = parseContextOptions(options.context);
    const synthOpts: SynthesisOptions = {
      app: appCmd,
      output: options.output,
      ...(options.region && { region: options.region }),
      ...(options.profile && { profile: options.profile }),
      ...(Object.keys(context).length > 0 && { context }),
    };
    const { stacks } = await synthesizer.synthesize(synthOpts);

    const resolvedTarget = await resolveSingleTarget(target, {
      entries: listTargets(stacks).lambdas,
      message: 'Select a Lambda function to invoke',
      noun: 'Lambda functions',
      onMissing: () =>
        new CdkLocalError(
          `${getEmbedConfig().cliName} invoke requires a <target> (a Lambda display path or logical ID). ` +
            `Run \`${getEmbedConfig().cliName} list\` to see them, or run it in a TTY to pick interactively.`,
          'LOCAL_INVOKE_TARGET_REQUIRED'
        ),
    });

    const lambda = resolveLambdaTarget(resolvedTarget, stacks);
    const targetLabel = lambda.kind === 'zip' ? lambda.runtime : 'container image';
    logger.info(
      `Target: ${displayStackName(`${lambda.stack.stackName}/${lambda.logicalId}`)} (${targetLabel})`
    );
    logMixedModeForWorkload(
      lambdaWorkload(lambda),
      `Lambda ${displayStackName(`${lambda.stack.stackName}/${lambda.logicalId}`)}`
    );

    imagePlan = await resolveImagePlan(lambda, options);

    const containerEnv = await resolveLambdaContainerEnv(
      lambda,
      options,
      profileCredentials,
      extraStateProviders
    );
    const dockerEnv = containerEnv.env;
    if (
      options.assumeRole === undefined &&
      containerEnv.stateForRoleHint &&
      !stateRoleRecordIsEmulatorSide(containerEnv.stateForRoleHint.realSideUnread)
    ) {
      suggestAssumeRoleFromState(containerEnv.stateForRoleHint, lambda.logicalId);
    }
    if (!containerEnv.assumeRoleApplied && profileCredsFile) {
      dockerEnv['AWS_SHARED_CREDENTIALS_FILE'] = profileCredsFile.containerPath;
      dockerEnv['AWS_PROFILE'] = profileCredsFile.profileName;
    }

    const event = await readEvent(options);

    let debugPort: number | undefined;
    if (options.debugPort) {
      debugPort = Number(options.debugPort);
      if (!Number.isInteger(debugPort) || debugPort <= 0 || debugPort > 65535) {
        throw new Error(`--debug-port must be an integer in 1..65535, got '${options.debugPort}'`);
      }
      applyDebuggerEnv(dockerEnv, debugPort);
      logger.info(debugTimeoutNotice('--debug-port'));
      if (lambda.kind === 'image') {
        logger.warn(
          '--debug-port sets NODE_OPTIONS unconditionally on container Lambdas. ' +
            "If the image's runtime is not Node.js, this flag is a no-op."
        );
      }
    }

    const hostPort = await pickFreePort();
    const containerHost = options.containerHost;

    if (lambda.layers.length > 0) {
      logger.info(
        `Mounting ${lambda.layers.length} Lambda layer${lambda.layers.length === 1 ? '' : 's'} at /opt`
      );
    }
    logger.info(`Starting container (image=${imagePlan.image}, port=${hostPort})...`);
    // Mount read-only, so a compromised handler cannot tamper with the host credentials file.
    const extraMountsWithProfile = profileCredsFile
      ? [
          ...(imagePlan.extraMounts ?? []),
          {
            hostPath: profileCredsFile.hostPath,
            containerPath: profileCredsFile.containerPath,
            readOnly: true,
          },
        ]
      : imagePlan.extraMounts;
    const hostGatewayExtraHosts = await resolveHostGatewayExtraHosts();
    // Keep the resource-name prefix: force-exit cleanup and signal shutdown find the container by
    // name.
    const containerName = `${getEmbedConfig().resourceNamePrefix}-invoke-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    const runPlan = imagePlan;
    containerId = await startGuard.run(
      () =>
        runDetached({
          name: containerName,
          image: runPlan.image,
          mounts: runPlan.mounts,
          extraMounts: extraMountsWithProfile,
          env: dockerEnv,
          ...(containerEnv.sensitiveEnvKeys.length > 0 && {
            sensitiveEnvKeys: new Set(containerEnv.sensitiveEnvKeys),
          }),
          ...(hostGatewayExtraHosts.length > 0 && { extraHosts: hostGatewayExtraHosts }),
          cmd: runPlan.cmd,
          hostPort,
          host: containerHost,
          ...(debugPort !== undefined && { debugPort }),
          ...(runPlan.platform !== undefined && { platform: runPlan.platform }),
          ...(runPlan.entryPoint !== undefined && { entryPoint: runPlan.entryPoint }),
          ...(runPlan.workingDir !== undefined && { workingDir: runPlan.workingDir }),
          ...(runPlan.tmpfs !== undefined && { tmpfs: runPlan.tmpfs }),
        }),
      containerName
    );

    stopLogs = streamLogs(containerId);

    await waitForRieReady(containerHost, hostPort, 5000);

    const invokeTimeoutMs = rieInvokeTimeoutMs(lambda.timeoutSec, debugPort !== undefined);
    const result = await invokeRie(containerHost, hostPort, event, invokeTimeoutMs);

    await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
    process.stdout.write(`${result.raw}\n`);
    if (options.responseFile) {
      writeFileSync(options.responseFile, result.raw);
    }
  } finally {
    await cleanup();
    if (sigintHandler) process.off('SIGINT', sigintHandler);
    if (sigtermHandler) process.off('SIGTERM', sigtermHandler);
  }
}

interface ImagePlan {
  image: string;
  mounts: { hostPath: string; containerPath: string; readOnly?: boolean }[];
  extraMounts: { hostPath: string; containerPath: string; readOnly?: boolean }[];
  cmd: string[];
  platform?: string;
  entryPoint?: string[];
  workingDir?: string;
  inlineTmpDir?: string;
  assetTmpDir?: string;
  layersTmpDir?: string;
  layerArnTmpDirs?: string[];
  tmpfs?: { target: string; sizeMb: number };
}

async function resolveImagePlan(
  lambda: ResolvedLambda,
  options: LocalInvokeOptions
): Promise<ImagePlan> {
  if (lambda.kind === 'zip') {
    return resolveZipImagePlan(lambda, options);
  }
  return resolveContainerImagePlan(lambda, options);
}

async function resolveZipImagePlan(
  lambda: ResolvedZipLambda,
  options: LocalInvokeOptions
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

  const platform = architectureToPlatform(lambda.architecture);

  await pullImage(image, options.pull === false, platform);

  const layerPlan = await materializeLambdaLayersIncludingArns(
    lambda.layers,
    options,
    lambdaWorkload(lambda)
  );

  const containerCodePath = resolveRuntimeCodeMountPath(lambda.runtime);

  const tmpfs = resolveTmpfsForLambda(lambda);

  return {
    image,
    platform,
    mounts: [{ hostPath: codeDir, containerPath: containerCodePath, readOnly: true }],
    extraMounts: layerPlan.mount ? [layerPlan.mount] : [],
    cmd: [lambda.handler],
    ...(inlineTmpDir !== undefined && { inlineTmpDir }),
    ...(assetTmpDir !== undefined && { assetTmpDir }),
    ...(layerPlan.tmpDir !== undefined && { layersTmpDir: layerPlan.tmpDir }),
    ...(layerPlan.extraTmpDirs.length > 0 && { layerArnTmpDirs: layerPlan.extraTmpDirs }),
    ...(tmpfs !== undefined && { tmpfs }),
  };
}

/**
 * Do not re-render AssumeRoleFailure.detail (it would be withheld); the STS relay source fence
 * needs this body short and warn-free.
 */
export function assumeRoleDetail(err: unknown, op: string): string {
  return err instanceof AssumeRoleFailure ? err.detail : describeAwsFailureForWarn(err, op);
}

export async function materializeLambdaLayersIncludingArns(
  layers: ResolvedLambdaLayer[],
  options: LocalInvokeOptions,
  workload?: AwsEmulatorWorkload
): Promise<{
  mount?: { hostPath: string; containerPath: string; readOnly: boolean };
  tmpDir?: string;
  extraTmpDirs: string[];
}> {
  const extraTmpDirs: string[] = [];
  const flat: { logicalId: string; assetPath: string }[] = [];
  for (const layer of layers) {
    if (layer.kind === 'asset') {
      flat.push({ logicalId: layer.logicalId, assetPath: layer.assetPath });
      continue;
    }
    const dir = await materializeLayerFromArn(layer, {
      ...(options.layerRoleArn !== undefined && { roleArn: options.layerRoleArn }),
      ...(workload !== undefined && { workload }),
    });
    extraTmpDirs.push(dir);
    flat.push({ logicalId: layer.arn, assetPath: dir });
  }
  const plan = materializeLambdaLayers(flat);
  return { ...plan, extraTmpDirs };
}

export function resolveTmpfsForLambda(
  lambda: ResolvedLambda
): { target: string; sizeMb: number } | undefined {
  if (lambda.ephemeralStorageMb === undefined) return undefined;
  const logger = getLogger();
  if (lambda.kind === 'image') {
    logger.info(
      `Lambda ${lambda.logicalId}: capping /tmp at ${lambda.ephemeralStorageMb} MiB via --tmpfs (overlays any base-image /tmp content)`
    );
  } else {
    logger.debug(
      `Lambda ${lambda.logicalId}: applying EphemeralStorage cap via --tmpfs /tmp:size=${lambda.ephemeralStorageMb}m`
    );
  }
  return { target: '/tmp', sizeMb: lambda.ephemeralStorageMb };
}

export function materializeLambdaLayers(layers: { logicalId: string; assetPath: string }[]): {
  mount?: { hostPath: string; containerPath: string; readOnly: boolean };
  tmpDir?: string;
} {
  if (layers.length === 0) return {};
  if (layers.length === 1) {
    return {
      mount: { hostPath: layers[0]!.assetPath, containerPath: '/opt', readOnly: true },
    };
  }
  const tmpDir = mkdtempSync(
    path.join(tmpdir(), `${getEmbedConfig().resourceNamePrefix}-invoke-layers-`)
  );
  try {
    for (const layer of layers) {
      copyLayerTreeLastWins(layer.assetPath, tmpDir);
    }
  } catch (error) {
    rmSync(tmpDir, { recursive: true, force: true });
    throw error;
  }
  return {
    mount: { hostPath: tmpDir, containerPath: '/opt', readOnly: true },
    tmpDir,
  };
}

export async function resolveContainerImagePlan(
  lambda: ResolvedImageLambda,
  options: LocalInvokeOptions
): Promise<ImagePlan> {
  const logger = getLogger();
  const platform = architectureToPlatform(lambda.architecture);

  const localBuild = await resolveLocalBuildPlan(lambda);
  let imageRef: string;
  if (localBuild) {
    imageRef = await buildContainerImage(localBuild.asset, localBuild.cdkOutDir, {
      architecture: lambda.architecture,
      noBuild: options.build === false,
      assetOutdir: localBuild.assetOutdir,
      workload: lambdaWorkload(lambda),
    });
  } else {
    if (!parseEcrUri(lambda.imageUri)) {
      throw new Error(
        `Container Lambda ${displayIdent(lambda.logicalId)} has no matching asset in cdk.out, and Code.ImageUri ` +
          `${displayUntrustedValue(String(lambda.imageUri))} is not an ECR URI ${getEmbedConfig().binaryName} can authenticate against. ` +
          'Re-synthesize the CDK app (so cdk.out includes the build context) or deploy the image to ECR first.'
      );
    }
    logger.info(
      `No matching cdk.out asset for ${lambda.imageUri}; falling back to ECR pull (same-acct/region only)...`
    );
    imageRef = await pullEcrImage(lambda.imageUri, {
      skipPull: options.pull === false,
      platform,
      ...(options.region !== undefined && { region: options.region }),
      ...(options.ecrRoleArn !== undefined && { ecrRoleArn: options.ecrRoleArn }),
      ...(options.profile !== undefined && { profile: options.profile }),
      workload: lambdaWorkload(lambda),
    });
  }

  const tmpfs = resolveTmpfsForLambda(lambda);

  const rie = await resolveRieWrap({
    image: imageRef,
    platform,
    entryPoint: lambda.imageConfig.entryPoint,
    command: lambda.imageConfig.command,
    skipPull: options.pull === false,
  });

  return {
    image: imageRef,
    mounts: [],
    extraMounts: rie ? [rie.mount] : [],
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
    ...(tmpfs !== undefined && { tmpfs }),
  };
}

async function resolveLocalBuildPlan(lambda: ResolvedImageLambda): Promise<
  | {
      asset: { source: import('../../types/assets.js').DockerImageAssetSource };
      cdkOutDir: string;
      assetOutdir: string;
    }
  | undefined
> {
  const manifestPath = lambda.stack.assetManifestPath;
  if (!manifestPath) return undefined;
  const cdkOutDir = dirname(manifestPath);

  const loader = new AssetManifestLoader();
  const manifest = await loader.loadStackManifest(lambda.stack, cdkOutDir);
  if (!manifest) return undefined;

  const entry = getDockerImageBySourceHash(manifest, lambda.imageUri);
  if (!entry) return undefined;
  return { asset: entry.asset, cdkOutDir, assetOutdir: assetPathDirs(lambda.stack).assetOutdir };
}

export function envHasIntrinsicValue(templateEnv: Record<string, unknown> | undefined): boolean {
  if (!templateEnv) return false;
  for (const v of Object.values(templateEnv)) {
    if (v === undefined || v === null) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') continue;
    return true;
  }
  return false;
}

export function envHasCrossStackIntrinsic(
  templateEnv: Record<string, unknown> | undefined
): boolean {
  if (!templateEnv) return false;
  return Object.values(templateEnv).some(containsCrossStackIntrinsic);
}

export async function resolvePseudoParametersForInvoke(
  stackRegion: string | undefined,
  options: { region?: string; profile?: string; fromCfnStack?: string | boolean },
  stackName?: string,
  forRole = false
): Promise<PseudoParameters | undefined> {
  const logger = getLogger();
  const region =
    options.region ??
    namedEnvAwsRegion() ??
    process.env['AWS_DEFAULT_REGION'] ??
    regionOrAmbientDefault(stackRegion);
  if (!region) {
    logger.warn(
      `Resolver references \${AWS::Region} but ${getEmbedConfig().binaryName} could not determine the target region. ` +
        'Pass --region, set AWS_REGION, or declare env.region on the CDK stack.'
    );
  }
  let accountId: string | undefined;
  try {
    const { STSClient, GetCallerIdentityCommand } = await import('@aws-sdk/client-sts');
    const sts = new STSClient(
      accountLookupStsClientConfig({
        region,
        profile: options.profile,
        readFromCfnStack: isCfnFlagPresent(options),
        forRole,
      })
    );
    try {
      const identity = await sts.send(new GetCallerIdentityCommand({}));
      accountId = identity.Account;
    } finally {
      sts.destroy();
    }
  } catch (err) {
    logger.warn(
      `Resolver needs \${AWS::AccountId} but STS GetCallerIdentity failed: ${describeAwsFailureForWarn(err, 'STS GetCallerIdentity')}. ` +
        'Substitution will be skipped; affected env entries will be dropped with per-key warnings.'
    );
  }
  const partitionAndSuffix = region ? derivePartitionAndUrlSuffix(region) : undefined;
  const bag: PseudoParameters = {
    ...(accountId !== undefined && { accountId }),
    ...(region !== undefined && { region }),
    ...(partitionAndSuffix && {
      partition: partitionAndSuffix.partition,
      urlSuffix: partitionAndSuffix.urlSuffix,
    }),
    ...(stackName !== undefined && deployedStackNamePseudo(options, stackName)),
  };
  return Object.keys(bag).length === 0 ? undefined : bag;
}

function getTemplateEnv(resource: {
  Properties?: Record<string, unknown>;
}): Record<string, unknown> | undefined {
  const props = resource.Properties ?? {};
  const env = props['Environment'];
  if (!env || typeof env !== 'object') return undefined;
  const vars = (env as Record<string, unknown>)['Variables'];
  if (!vars || typeof vars !== 'object') return undefined;
  return vars as Record<string, unknown>;
}

function lambdaWorkload(lambda: ResolvedLambda): AwsEmulatorWorkload {
  return { logicalId: lambda.logicalId, cdkPath: readCdkPathOrUndefined(lambda.resource) };
}

function readEnvOverridesFile(filePath: string | undefined): EnvOverrideFile | undefined {
  if (!filePath) return undefined;
  let raw: string;
  try {
    raw = readEnvVarsFileText(filePath);
  } catch (err) {
    throw new Error(
      `Failed to read --env-vars file '${filePath}': ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Failed to parse --env-vars file '${filePath}' as JSON: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`--env-vars file '${filePath}' must contain a JSON object at the top level.`);
  }
  return parsed as EnvOverrideFile;
}

async function readEvent(options: LocalInvokeOptions): Promise<unknown> {
  if (options.event && options.eventStdin) {
    throw new Error('--event and --event-stdin are mutually exclusive.');
  }
  if (options.eventStdin) {
    const raw = await readStdin();
    return parseEvent(raw, '<stdin>');
  }
  if (options.event) {
    const raw = readFileSync(options.event, 'utf-8');
    return parseEvent(raw, options.event);
  }
  return {};
}

function parseEvent(raw: string, source: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Failed to parse event payload from ${source} as JSON: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin as AsyncIterable<Buffer | string>) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf-8');
}

function forwardAwsEnv(
  env: Record<string, string>
): ReturnType<typeof applyWorkloadEnvCredentials> {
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
  return applyWorkloadEnvCredentials(env);
}

export function applyProfileCredentialsOverlay(
  env: Record<string, string>,
  profileCreds: { accessKeyId: string; secretAccessKey: string; sessionToken?: string } | undefined,
  assumeRoleActive: boolean
): void {
  if (!profileCreds) return;
  if (assumeRoleActive) return;
  env['AWS_ACCESS_KEY_ID'] = profileCreds.accessKeyId;
  env['AWS_SECRET_ACCESS_KEY'] = profileCreds.secretAccessKey;
  if (profileCreds.sessionToken) {
    env['AWS_SESSION_TOKEN'] = profileCreds.sessionToken;
  } else {
    delete env['AWS_SESSION_TOKEN'];
  }
}

export interface ResolvedProfileCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  region?: string;
}

export interface LambdaContainerEnvOptions extends LocalStateSourceOptions {
  assumeRole?: string | boolean;
  emulateRoleVia?: string;
  envVars?: string;
  /**
   * `false` skips the GetFunctionConfiguration fallbacks, for resources that are not
   * AWS::Lambda::Function. Default true.
   */
  deployedFunctionLookups?: boolean;
}

export interface LambdaContainerEnvResult {
  env: Record<string, string>;
  sensitiveEnvKeys: string[];
  stateForRoleHint?: RoleHintState;
  assumeRoleApplied: boolean;
}

export async function resolveLambdaContainerEnv(
  lambda: ResolvedLambda,
  options: LambdaContainerEnvOptions,
  profileCredentials: ResolvedProfileCredentials | undefined,
  extraStateProviders?: ExtraStateProviders
): Promise<LambdaContainerEnvResult> {
  const dynamicRefs = new DynamicReferenceResolver({
    ...(options.profile !== undefined && { profile: options.profile }),
    workload: lambdaWorkload(lambda),
  });
  try {
    return await resolveLambdaContainerEnvWith(
      lambda,
      options,
      profileCredentials,
      extraStateProviders,
      dynamicRefs
    );
  } finally {
    dynamicRefs.dispose();
  }
}

async function resolveLambdaContainerEnvWith(
  lambda: ResolvedLambda,
  options: LambdaContainerEnvOptions,
  profileCredentials: ResolvedProfileCredentials | undefined,
  extraStateProviders: ExtraStateProviders | undefined,
  dynamicRefs: DynamicReferenceResolver
): Promise<LambdaContainerEnvResult> {
  const logger = getLogger();
  let stateAudit: StateEnvSubstitutionAudit | undefined;
  let ownerRegion: string | undefined;
  const plaintextKeys = new Set<string>();
  const deployedSecretKeys: string[] = [];
  const declaredEnv = getTemplateEnv(lambda.resource);
  const overrides = readEnvOverridesFile(options.envVars);
  const lambdaCdkPath = readCdkPathOrUndefined(lambda.resource);
  const overriddenKeys = keysOverriddenBy(
    declaredEnv,
    (env) => resolveEnvVars(lambda.logicalId, lambdaCdkPath, env, overrides).resolved
  );
  let templateEnv = declaredEnv && withoutKeys(declaredEnv, overriddenKeys);
  let stateForRoleHint: RoleHintState | undefined;
  const stateProvider = createLocalStateProvider(
    options,
    lambda.stack.stackName,
    await resolveCfnFallbackRegion(options, lambda.stack.region),
    extraStateProviders,
    { workload: lambdaWorkload(lambda) }
  );
  if (stateProvider) {
    try {
      const loaded = await stateProvider.load(lambda.stack.stackName, lambda.stack.region);
      if (loaded) {
        ownerRegion = loaded.region;
        stateForRoleHint = {
          version: 1,
          stackName: lambda.stack.stackName,
          resources: loaded.resources,
          outputs: loaded.outputs,
          lastModified: 0,
          ...(loaded.realSideUnread === true && { realSideUnread: true }),
          ...(loaded.realSideLogicalIds !== undefined && {
            realSideLogicalIds: loaded.realSideLogicalIds,
          }),
        };
        const subContext: SubstitutionContext = {
          resources: loaded.resources,
          consumerRegion: loaded.region,
          resolveDynamicReferences: (value, producerRegion) =>
            dynamicRefs.resolveString(value, {
              region: producerRegion,
              consumer: `Lambda ${lambda.logicalId} cross-stack env value`,
            }),
        };
        if (envHasIntrinsicValue(templateEnv)) {
          const pseudo = await resolvePseudoParametersForInvoke(
            lambda.stack.region,
            options,
            lambda.stack.stackName
          );
          if (pseudo) subContext.pseudoParameters = pseudo;
        }
        if (envHasIntrinsicValue(templateEnv) && stateProvider.resolveTemplateSsmParameters) {
          const ssmParams = await stateProvider.resolveTemplateSsmParameters(lambda.stack.template);
          if (Object.keys(ssmParams.values).length > 0) subContext.parameters = ssmParams.values;
          if (ssmParams.secureStringLogicalIds.length > 0) {
            subContext.sensitiveParameters = new Set(ssmParams.secureStringLogicalIds);
          }
        }
        if (envHasCrossStackIntrinsic(templateEnv)) {
          const resolver = await stateProvider.buildCrossStackResolver(loaded.region);
          if (resolver) subContext.crossStackResolver = resolver;
        }
        if (templateEnv) {
          subContext.resources = await prefetchStateAttributes(
            stateProvider,
            loaded.resources,
            Object.values(templateEnv)
          );
        }
        const { env, audit } = await substituteEnvVarsFromStateAsync(templateEnv, subContext);
        templateEnv = env;
        const label = stateProvider.label;
        for (const key of audit.resolvedKeys) {
          logger.debug(`${label}: substituted env var ${key}`);
        }
        let unresolved = audit.unresolved;
        const resolvedKeys = [...audit.resolvedKeys];
        if (
          unresolved.length > 0 &&
          options.deployedFunctionLookups !== false &&
          stateProvider.resolveDeployedFunctionEnv
        ) {
          const physicalId = loaded.resources[lambda.logicalId]?.physicalId;
          if (physicalId) {
            const deployedEnv = await stateProvider.resolveDeployedFunctionEnv(physicalId);
            const fb = applyDeployedEnvFallback(templateEnv, unresolved, deployedEnv);
            templateEnv = fb.env;
            unresolved = fb.stillUnresolved;
            for (const key of fb.filled) {
              resolvedKeys.push(key);
              // Deploy-time-resolved values are plaintext; never re-scan them for dynamic
              // references.
              plaintextKeys.add(key);
              if (deployedFillMayBeSecret(declaredEnv?.[key], lambda.stack.template)) {
                deployedSecretKeys.push(key);
              }
              logger.debug(`${label}: filled env var ${key} from deployed function config`);
            }
          }
        }
        stateAudit = {
          resolvedKeys,
          unresolved,
          sensitiveKeys: [...audit.sensitiveKeys, ...deployedSecretKeys],
        };
        for (const { key, reason } of unresolved) {
          logger.warn(
            `${label}: could not substitute env var ${key} (${reason}). ` +
              `Override it via --env-vars or it will be dropped.`
          );
        }
      }
    } catch (err) {
      stateProvider.dispose();
      throw err;
    }
  }

  const envResult = resolveEnvVars(lambda.logicalId, lambdaCdkPath, templateEnv, overrides);
  for (const key of envResult.unresolved) {
    if (stateAudit && stateAudit.unresolved.some((u) => u.key === key)) continue;
    const overrideKeyExample = lambdaCdkPath?.replace(/\/Resource$/, '') ?? lambda.logicalId;
    logger.warn(
      `Environment variable ${key} contains a CloudFormation intrinsic and was dropped. ` +
        `Override it with --env-vars (e.g. {"${overrideKeyExample}":{"${key}":"<literal>"}}), or pass a state-source flag (e.g. --from-cfn-stack or a host-provided extension) to recover deployed values.`
    );
  }
  if (envResult.unresolved.length > 0 && !stateProvider) {
    const hint = takeAwsEmulatorStateSourceHint();
    if (hint) logger.warn(hint);
  }

  for (const key of stateAudit?.sensitiveKeys ?? []) plaintextKeys.add(key);
  for (const key of keysNotFromTemplate(templateEnv, envResult.resolved)) plaintextKeys.add(key);
  const dynamic = await resolveDynamicReferencesInEnv(envResult.resolved, {
    region: firstUsableRegion(
      ownerRegion,
      options.stackRegion,
      lambda.stack.region,
      options.region,
      profileCredentials?.region
    ),
    label: `Lambda ${displayIdent(lambda.logicalId)}`,
    skipKeys: plaintextKeys,
    resolver: dynamicRefs,
  });

  let resolvedAssumeRoleArn: string | undefined;
  try {
    const fromTemplate =
      options.assumeRole === true &&
      options.deployedFunctionLookups === false &&
      stateForRoleHint &&
      !stateRoleRecordIsEmulatorSide(stateForRoleHint.realSideUnread)
        ? await resolveTemplateRoleArnFromState(
            lambda.resource.Properties?.['Role'],
            stateForRoleHint,
            lambda.stack.template,
            () => resolvePseudoParametersForInvoke(lambda.stack.region, options, undefined, true)
          )
        : undefined;
    if (fromTemplate !== undefined) {
      logger.info(
        `--assume-role: auto-resolved execution role from state: ${flattenToOneLine(fromTemplate)}`
      );
    }
    resolvedAssumeRoleArn =
      fromTemplate ??
      (await resolveAssumeRoleArnForLambda(
        options.assumeRole,
        stateForRoleHint,
        options.deployedFunctionLookups === false ? undefined : stateProvider,
        lambda.logicalId
      ));
  } finally {
    stateProvider?.dispose();
  }

  const dockerEnv: Record<string, string> = {
    AWS_LAMBDA_FUNCTION_NAME: lambda.logicalId,
    AWS_LAMBDA_FUNCTION_MEMORY_SIZE: String(lambda.memoryMb),
    AWS_LAMBDA_FUNCTION_TIMEOUT: String(lambda.timeoutSec),
    AWS_LAMBDA_FUNCTION_VERSION: '$LATEST',
    AWS_LAMBDA_LOG_GROUP_NAME: `/aws/lambda/${lambda.logicalId}`,
    AWS_LAMBDA_LOG_STREAM_NAME: 'local',
    ...dynamic.env,
  };
  const containerRegion = await resolveContainerRegion({
    region: options.region,
    stackRegion: options.stackRegion ?? lambda.stack.region,
    stateRegion: ownerRegion,
    profile: options.profile,
  });
  let assumeSucceeded = false;
  if (resolvedAssumeRoleArn) {
    const stsRegion = containerRegion;
    try {
      const creds = await assumeRoleCredentials({
        roleArn: resolvedAssumeRoleArn,
        region: stsRegion,
        profile: options.profile,
        sessionNameSuffix: 'invoke',
        emulateRoleVia: options.emulateRoleVia,
      });
      dockerEnv['AWS_ACCESS_KEY_ID'] = creds.accessKeyId;
      dockerEnv['AWS_SECRET_ACCESS_KEY'] = creds.secretAccessKey;
      dockerEnv['AWS_SESSION_TOKEN'] = creds.sessionToken;
      assumeSucceeded = true;
    } catch (err) {
      // The ARN must stay in this warning (local-studio integ test greps it); flatten it, as it
      // can be wire-derived.
      const reason = assumeRoleDetail(err, 'STS AssumeRole');
      logger.warn(
        `--assume-role: STS AssumeRole(${flattenToOneLine(resolvedAssumeRoleArn)}) failed: ${reason}. ` +
          (roleHopsGoToAwsEmulator()
            ? "The function runs with the emulator's own keys."
            : "Falling back to the developer's shell credentials.")
      );
    }
  }
  if (!assumeSucceeded) {
    const forwarded = forwardAwsEnv(dockerEnv);
    applyProfileCredentialsOverlay(dockerEnv, profileCredentials, false);
    if (forwarded === 'stripped' && !dockerEnv['AWS_ACCESS_KEY_ID']) {
      warnWorkloadCredentialsStripped();
    }
  }
  // Must run after host variables are forwarded, so `--region` outranks a shell AWS_REGION.
  setContainerRegion(dockerEnv, containerRegion);

  return {
    env: dockerEnv,
    sensitiveEnvKeys: [...new Set([...(stateAudit?.sensitiveKeys ?? []), ...dynamic.resolvedKeys])],
    ...(stateForRoleHint !== undefined && { stateForRoleHint }),
    assumeRoleApplied: assumeSucceeded,
  };
}

function materializeInlineCode(handler: string, source: string, fileExtension: string): string {
  const lastDot = handler.lastIndexOf('.');
  if (lastDot <= 0) {
    throw new Error(
      `Handler ${displayUntrustedValue(handler)} is malformed: expected '<modulePath>.<exportName>'.`
    );
  }
  const modulePath = handler.substring(0, lastDot);
  const dir = mkdtempSync(path.join(tmpdir(), `${getEmbedConfig().resourceNamePrefix}-invoke-`));
  const filePath = path.join(dir, `${modulePath}${fileExtension}`);
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, source, 'utf-8');
  return dir;
}

export function suggestAssumeRoleFromState(state: StackState, logicalId: string): void {
  const logger = getLogger();
  const roleArn = resolveExecutionRoleArnFromState(state, logicalId);
  if (roleArn) {
    logger.info(
      `Hint: the deployed function uses execution role ${flattenToOneLine(roleArn)}. ` +
        `Re-run with --assume-role to invoke under the deployed function's narrow permissions.`
    );
  }
}

export function mixedModeEmulatorRoleWarning(pin: string): string {
  return (
    '--assume-role: in AWS Emulator mixed mode the execution role is assumed in real AWS, but the ' +
    "state record's IAM roles are the emulator's, so the role is not read from it. Mark IAM " +
    'as a "real-aws" exception under Parameters (AWS_ENDPOINT_URL_IAM), or pass the ARN explicitly: ' +
    `${pin}. Falling back to the developer's shell credentials.`
  );
}

export async function resolveAssumeRoleArnForLambda(
  assumeRole: string | boolean | undefined,
  stateForRoleHint: RoleHintState | undefined,
  stateProvider: Pick<LocalStateProvider, 'resolveLambdaExecutionRoleArn'> | undefined,
  lambdaLogicalId: string
): Promise<string | undefined> {
  const logger = getLogger();
  if (typeof assumeRole === 'string') {
    return assumeRole;
  }
  if (assumeRole !== true) {
    return undefined;
  }
  if (!stateForRoleHint) {
    logger.warn(
      '--assume-role passed without an ARN, but no state was loaded. ' +
        'Pair it with a state-source flag, or pass the ARN explicitly: --assume-role <arn>. ' +
        "Falling back to the developer's shell credentials."
    );
    return undefined;
  }
  // Mixed mode: the state record's roles are the emulator's and must not be assumed in real AWS.
  const recordIsEmulatorSide = stateRoleRecordIsEmulatorSide(stateForRoleHint.realSideUnread);
  const fromState = recordIsEmulatorSide
    ? undefined
    : resolveExecutionRoleArnFromState(stateForRoleHint, lambdaLogicalId);
  if (fromState) {
    logger.info(
      `--assume-role: auto-resolved execution role from state: ${flattenToOneLine(fromState)}`
    );
    return fromState;
  }
  const fnPhysicalId = stateForRoleHint.resources[lambdaLogicalId]?.physicalId;
  if (stateProvider?.resolveLambdaExecutionRoleArn && fnPhysicalId) {
    const liveArn = await stateProvider.resolveLambdaExecutionRoleArn(fnPhysicalId);
    // Shape-check here too: stateProvider may be a host CLI's own implementation.
    if (liveArn !== undefined && !isIamRoleArn(liveArn)) {
      logger.warn(
        `--assume-role: GetFunctionConfiguration for ${displayIdent(lambdaLogicalId)} produced a value that is not a well-formed IAM role ARN: ${describeRejectedRoleArn(liveArn)}. Ignoring it.`
      );
    } else if (liveArn) {
      // Flatten: the ARN is wire-derived and info logs are mirrored into studio's HTTP-served log.
      logger.info(
        `--assume-role: auto-resolved execution role from GetFunctionConfiguration: ${flattenToOneLine(liveArn)}`
      );
      return liveArn;
    }
  }
  if (recordIsEmulatorSide) {
    logger.warn(mixedModeEmulatorRoleWarning('--assume-role <arn>'));
    return undefined;
  }
  logger.warn(
    `--assume-role: could not resolve the execution role ARN for ${displayIdent(lambdaLogicalId)}. ` +
      "Pass the ARN explicitly: --assume-role <arn>. Falling back to the developer's shell credentials."
  );
  return undefined;
}

/** Warnings here omit an `--assume-role:` prefix: this also runs when that flag was not passed. */
export function resolveExecutionRoleArnFromState(
  state: Pick<StackState, 'resources'> & { realSideLogicalIds?: readonly string[] | undefined },
  logicalId: string,
  roleProperty = 'Role'
): string | undefined {
  const lambda = state.resources[logicalId];
  if (!lambda) return undefined;

  const logger = getLogger();
  const roleRef = lambda.properties?.[roleProperty] ?? lambda.observedProperties?.[roleProperty];
  if (typeof roleRef === 'string') {
    if (stateRecordIsEmulatorCopy(state, logicalId)) return undefined;
    if (isIamRoleArn(roleRef)) {
      return roleRef;
    }
    logger.warn(
      `Deployed state for ${displayIdent(logicalId)} carries a ${displayIdent(roleProperty)} that is not a well-formed IAM role ARN: ${describeRejectedRoleArn(roleRef)}. Ignoring it.`
    );
    return undefined;
  }
  if (typeof roleRef === 'object' && roleRef !== null) {
    const refLogicalId = pickReferencedLogicalId(roleRef as Record<string, unknown>);
    if (refLogicalId) {
      if (stateRecordIsEmulatorCopy(state, refLogicalId)) return undefined;
      const roleResource = state.resources[refLogicalId];
      const cached = roleResource?.attributes?.['Arn'];
      if (isIamRoleArn(cached)) {
        return cached;
      }
      // An empty cached Arn is normal for sibling-stack roles (the live lookup resolves it), so do
      // not warn.
      if (typeof cached === 'string' && cached.length > 0) {
        logger.warn(
          `The cached Arn attribute of ${displayIdent(refLogicalId)} is not a well-formed IAM role ARN: ${describeRejectedRoleArn(cached)}. Ignoring it.`
        );
      }
    }
  }
  return undefined;
}

export async function resolveTemplateRoleArnFromState(
  templateRole: unknown,
  state: Pick<StackState, 'resources'> & { realSideLogicalIds?: readonly string[] | undefined },
  template: { Resources?: Record<string, { Type: string; Properties?: Record<string, unknown> }> },
  pseudo: () => Promise<{ accountId?: string; partition?: string } | undefined>
): Promise<string | undefined> {
  if (isIamRoleArn(templateRole)) return templateRole;
  if (!templateRole || typeof templateRole !== 'object' || Array.isArray(templateRole)) {
    return undefined;
  }
  const ref = pickReferencedLogicalId(templateRole as Record<string, unknown>);
  if (ref === undefined) return undefined;
  const roleResource = template.Resources?.[ref];
  if (roleResource?.Type !== 'AWS::IAM::Role') return undefined;
  if (stateRecordIsEmulatorCopy(state, ref)) return undefined;
  const deployed = state.resources[ref];
  if (!deployed) return undefined;
  const cached = deployed.attributes?.['Arn'];
  if (isIamRoleArn(cached)) return cached;
  const physicalId = deployed.physicalId;
  if (isIamRoleArn(physicalId)) return physicalId;
  if (typeof physicalId !== 'string' || !/^[\w+=,.@-]{1,64}$/.test(physicalId)) return undefined;
  const rawPath = roleResource.Properties?.['Path'];
  if (rawPath !== undefined && typeof rawPath !== 'string') return undefined;
  const rolePath = rawPath ?? '/';
  const bag = await pseudo();
  if (!bag?.accountId) return undefined;
  const arn = `arn:${bag.partition ?? 'aws'}:iam::${bag.accountId}:role${rolePath}${physicalId}`;
  return isIamRoleArn(arn) ? arn : undefined;
}

function pickReferencedLogicalId(intrinsic: Record<string, unknown>): string | undefined {
  if ('Ref' in intrinsic && typeof intrinsic['Ref'] === 'string') return intrinsic['Ref'];
  if ('Fn::GetAtt' in intrinsic) {
    const arg = intrinsic['Fn::GetAtt'];
    if (Array.isArray(arg) && typeof arg[0] === 'string') return arg[0];
    if (typeof arg === 'string') return arg.split('.')[0];
  }
  return undefined;
}

export function createLocalInvokeCommand(opts: CreateLocalInvokeCommandOptions = {}): Command {
  setEmbedConfig(opts.embedConfig);
  const invoke = new Command('invoke')
    .description(
      'Run a Lambda function locally in a Docker container (RIE-backed). ' +
        'Target accepts a CDK display path (MyStack/MyApi/Handler) or stack-qualified logical ID ' +
        '(MyStack:MyApiHandler1234ABCD). Single-stack apps may omit the stack prefix. ' +
        'Omit <target> in an interactive terminal to pick the Lambda from a list.'
    )
    .argument(
      '[target]',
      'CDK display path or stack-qualified logical ID of the Lambda to invoke (omit to pick interactively in a TTY)'
    )
    .action(
      withErrorHandling(async (target: string | undefined, options: LocalInvokeOptions) => {
        await localInvokeCommand(target, options, opts.extraStateProviders);
      })
    );

  addInvokeSpecificOptions(invoke);
  [...commonOptions(), ...appOptions(), ...contextOptions].forEach((option) =>
    invoke.addOption(option)
  );
  invoke.addOption(regionOption);

  return invoke;
}

export function addInvokeSpecificOptions(cmd: Command): Command {
  addAwsEndpointOptions(cmd);
  return cmd
    .addOption(new Option('-e, --event <file>', 'JSON event payload file (default: {})'))
    .addOption(new Option('--event-stdin', 'Read event JSON from stdin').default(false))
    .addOption(
      new Option(
        '--env-vars <file>',
        'JSON env-var overrides (SAM-compatible: {"LogicalId":{"KEY":"VALUE"}, "Parameters": {...}})'
      )
    )
    .addOption(
      new Option(
        '--no-pull',
        'Skip docker pull. Semantics differ by code path: ZIP Lambdas skip pulling the public ' +
          'Lambda base image; Container Lambdas on the local-build path are a no-op (docker build ' +
          'does not refresh the FROM cache by default); Container Lambdas on the ECR-pull fallback ' +
          'skip docker pull AND error if the image is not in the local cache (re-run without ' +
          '--no-pull or pre-pull manually).'
      )
    )
    .addOption(
      new Option(
        '--no-build',
        'Skip docker build on the IMAGE local-build path (use the previously-built tag). ' +
          'Requires the deterministic tag to already be in the local registry; errors with ' +
          'an actionable message when missing. No-op for ZIP Lambdas and the IMAGE ECR-pull path. ' +
          'Compatible with --no-pull.'
      )
    )
    .addOption(new Option('--debug-port <port>', 'Node --inspect-brk port (default: off)'))
    .addOption(
      new Option(
        '--container-host <host>',
        'Host IP the host uses to bind the RIE port to. Must be a numeric IP (Docker rejects hostnames here). Defaults to 127.0.0.1.'
      ).default('127.0.0.1')
    )
    .addOption(
      new Option(
        '--assume-role [arn]',
        "Assume the Lambda's deployed execution role and forward STS-issued temp credentials " +
          "to the container so the handler runs with the deployed function's narrow permissions. " +
          'Three forms: ' +
          '(1) `--assume-role <arn>` assumes the explicit ARN; ' +
          "(2) `--assume-role` (bare) auto-resolves the function's execution role ARN from state " +
          '(requires an active state source); ' +
          '(3) `--no-assume-role` explicitly opts out. ' +
          "Off by default — when omitted, the developer's shell credentials are forwarded " +
          'unchanged (SAM-compatible default). STS failures degrade to a warn + dev-creds fallback.'
      )
    )
    .addOption(emulateRoleViaOption('--assume-role'))
    .addOption(
      new Option(
        '--layer-role-arn <arn>',
        'Role to sts:AssumeRole before calling lambda:GetLayerVersion on every literal-ARN ' +
          'entry in Properties.Layers. Use only when the dev credentials cannot ' +
          'read the layer — typically cross-account layers. AWS-published public layers (e.g. ' +
          'Lambda Powertools) are readable from every account and need no role.'
      )
    )
    .addOption(
      new Option(
        '--ecr-role-arn <arn>',
        'Role ARN to assume before authenticating against ECR for cross-account / centralized ' +
          'registries. Issues sts:AssumeRole via the default credential chain and uses the ' +
          'temporary credentials for ecr:GetAuthorizationToken + docker pull. Required when the ' +
          'caller does not have direct cross-account access to the target repository. ' +
          'Same-account / same-region pulls do not need this flag.'
      )
    )
    .addOption(
      new Option(
        '--from-cfn-stack [cfn-stack-name]',
        'Read a deployed CloudFormation stack via ListStackResources and substitute Ref / Fn::ImportValue ' +
          'in env vars with the deployed physical IDs / exports. Use for CDK apps deployed via the upstream ' +
          'CDK CLI (`cdk deploy`). Bare form uses the resolved stack name; pass an explicit value when CFn stack name differs. ' +
          'Fn::GetAtt is read from the deployed resource through Cloud Control (cloudformation:GetResource + DescribeType, ' +
          'plus the service read permission), else from the deployed function env (lambda:GetFunctionConfiguration); ' +
          'one neither answers is warn-and-dropped with the cause.'
      )
    )
    .addOption(
      new Option(
        '--stack-region <region>',
        'Region of the state record to read. Used with --from-cfn-stack as the CFn client region.'
      )
    )
    .addOption(
      new Option(
        '--response-file <path>',
        'Also write the raw Lambda response payload to this file. Lets a programmatic ' +
          'caller recover the response without parsing it out of stdout (where it interleaves ' +
          'with synth progress + streamed container logs). stdout output is unchanged.'
      )
    );
}

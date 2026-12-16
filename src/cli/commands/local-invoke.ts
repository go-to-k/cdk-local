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
/** The loaded record as a role hint: real AWS unread carries the emulator's roles. */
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
  /**
   * Commander maps `--no-pull` to `pull: boolean` (default `true`). When
   * the user passes `--no-pull` the value flips to `false` and we skip
   * `docker pull`.
   */
  pull: boolean;
  /**
   * Commander maps `--no-build` to `build: boolean` (default `true`).
   * When the user passes `--no-build` the value flips to `false` and we
   * skip `docker build` on the IMAGE local-build path.
   */
  build: boolean;
  debugPort?: string;
  containerHost: string;
  /**
   * Optional Lambda execution role to assume before invoking. Commander's
   * `[arn]` syntax maps to `string | boolean` here:
   *   - flag absent → `undefined` (pass dev creds through; SAM-compatible default)
   *   - `--assume-role` (bare) → `true` (auto-resolve from state if a host extension is active)
   *   - `--assume-role <arn>` → `'<arn>'` (explicit ARN; precedence wins)
   *   - `--no-assume-role` → `false` (explicit opt-out)
   */
  assumeRole?: string | boolean;
  /**
   * `--emulate-role-via <arn>`: when the role flag's AssumeRole is refused with
   * AccessDenied, emulate the role's permissions by assuming THIS role with the
   * execution role's policies as session policies (go-to-k/cdk-local#929).
   */
  emulateRoleVia?: string;
  /**
   * Issue #448: explicit role to `sts:AssumeRole` into before calling
   * `lambda:GetLayerVersion` for every literal-ARN entry in a Lambda's
   * `Properties.Layers`.
   */
  layerRoleArn?: string;
  /**
   * Optional role ARN passed to `pullEcrImage` when the IMAGE ECR-pull
   * path fires.
   */
  ecrRoleArn?: string;
  /**
   * Issue #606: alternative state source for CDK apps deployed via the
   * upstream CDK CLI (`cdk deploy` → CloudFormation). Reads the named
   * CFn stack via `ListStackResources` to populate physical IDs.
   * Commander maps:
   *   - flag absent → `undefined`
   *   - `--from-cfn-stack` (bare) → `true` (use the resolved stack name)
   *   - `--from-cfn-stack <name>` → `'<name>'`
   */
  fromCfnStack?: string | boolean;
  /**
   * Region of the state record to read. Drives the CFn client's region
   * when `--from-cfn-stack` is set.
   */
  stackRegion?: string;
  /**
   * Issue #291: machine-readable response channel. When set, the raw RIE
   * response payload is written to this file (in addition to stdout) so a
   * programmatic caller (e.g. `cdkl studio`'s dispatcher) recovers the
   * response from the file instead of parsing it out of stdout, where it
   * interleaves with synth progress + streamed container logs.
   */
  responseFile?: string;
  /** Host-injected extra state-source flag fields. */
  [key: string]: unknown;
}

/**
 * Factory options for {@link createLocalInvokeCommand}.
 */
export interface CreateLocalInvokeCommandOptions {
  extraStateProviders?: ExtraStateProviders;
  /** Embed-time branding overrides for a host wrapping this factory. */
  embedConfig?: CdkLocalEmbedConfig;
}

/**
 * `cdkl invoke <target>` — run a Lambda function locally inside a
 * Docker container that bundles the AWS Lambda Runtime Interface
 * Emulator (RIE). Modeled on `sam local invoke` but reusing cdk-local's
 * synthesis / asset / construct-path plumbing.
 */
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
  // Synthesized AWS shared credentials file (one INI section) bind-mounted
  // into the container so handlers using `fromIni({ profile })` explicitly
  // resolve to the same creds. Disposed in the shared `cleanup` single-flight.
  let profileCredsFile: ProfileCredentialsFile | undefined;

  /**
   * Unified cleanup for both the success / failure unwind path AND the
   * SIGINT / SIGTERM handler.
   */
  // #972: the `docker run` in flight when a signal lands (its id is not
  // known yet) and a refusal of any run after the shutdown began.
  const startGuard = createContainerStartGuard({ cancelledCode: 'LOCAL_INVOKE_CANCELLED' });

  const cleanup = singleFlight(
    async (): Promise<void> => {
      // Before the first await: no run may start once this has looked.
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

  // #972: armed BEFORE synth / build / `docker run`, so a signal anywhere
  // removes whatever this run already started (a signal before any container
  // exists still exits 130 / 143). #970: SIGTERM (`kill`, `timeout`, an IDE
  // stop, a CI cancel) runs the same cleanup as SIGINT. A second signal waits
  // for the cleanup, a third force-exits.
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

    // When `--profile <p>` is set, resolve the profile to a concrete
    // credential set ONCE up-front so it can be overlaid onto the Lambda
    // container's env after `forwardAwsEnv`.
    const profileCredentials = options.profile
      ? await resolveProfileCredentials(options.profile)
      : undefined;

    // Synthesize an AWS shared credentials file with the resolved creds
    // under `[<options.profile>]` so handler code that uses
    // `fromIni({ profile: '<options.profile>' })` explicitly (instead of
    // the default credential chain) resolves to the same creds locally.
    // Mounted read-only into the container at the path pointed to by
    // `AWS_SHARED_CREDENTIALS_FILE` (set below). The default-chain path
    // (most handlers) keeps working through the existing env-var
    // injection; this file is the additive layer for the explicit-
    // profile case. Disposed in the shared `cleanup` single-flight above.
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

    // Resolve the container env (declared env vars + `--from-cfn-stack` state
    // substitution + `--assume-role` / shell creds + region) via the shared
    // helper that `start-cloudfront` / `start-alb`'s Lambda paths also use
    // (issue #380), so a direct invoke and a CDN-/ALB-fronted invoke agree.
    const containerEnv = await resolveLambdaContainerEnv(
      lambda,
      options,
      profileCredentials,
      extraStateProviders
    );
    const dockerEnv = containerEnv.env;
    // Not in AWS Emulator mixed mode with the emulator's IAM record: the bare
    // flag cannot use the role the hint would name (go-to-k/cdk-local#951).
    if (
      options.assumeRole === undefined &&
      containerEnv.stateForRoleHint &&
      !stateRoleRecordIsEmulatorSide(containerEnv.stateForRoleHint.realSideUnread)
    ) {
      // Legacy hint path: surface the deployed role ARN so they can re-run
      // with `--assume-role`.
      suggestAssumeRoleFromState(containerEnv.stateForRoleHint, lambda.logicalId);
    }
    // Point the container's SDK chain at the bind-mounted profile credentials
    // file (invoke-specific) so `fromIni({ profile })` inside the handler
    // resolves to the same creds. Only when no assume-role creds were applied.
    if (!containerEnv.assumeRoleApplied && profileCredsFile) {
      dockerEnv['AWS_SHARED_CREDENTIALS_FILE'] = profileCredsFile.containerPath;
      dockerEnv['AWS_PROFILE'] = profileCredsFile.profileName;
    }

    // Read the event payload. Default to {} (matches SAM).
    const event = await readEvent(options);

    let debugPort: number | undefined;
    if (options.debugPort) {
      debugPort = Number(options.debugPort);
      if (!Number.isInteger(debugPort) || debugPort <= 0 || debugPort > 65535) {
        throw new Error(`--debug-port must be an integer in 1..65535, got '${options.debugPort}'`);
      }
      // `--inspect-brk` + the lifted function timeout, so the RIE does not
      // reset the runtime before a debugger attaches (go-to-k/cdk-local#948).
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
    // Append the profile credentials file bind-mount to the existing
    // extraMounts (which
    // already carry the /opt layer mount when present). Read-only — the
    // container has no business writing to its credentials file; a
    // writable mount would let a compromised handler tamper with the
    // host-side temp file.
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
    // Let the Lambda container reach a server on the host (an
    // `AWS_ENDPOINT_URL_*` local endpoint / tunneled VPC resource) via
    // `host.docker.internal`.
    const hostGatewayExtraHosts = await resolveHostGatewayExtraHosts();
    // `cdkl-`-prefixed so a container left by a force-exit is found by the
    // `docker ps --filter name=cdkl-` the force-exit line names, and so a
    // shutdown whose `docker run` child died can still remove it (#972).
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

    // Settle a few hundred ms so logs fully flush before we tear down.
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
    process.stdout.write(`${result.raw}\n`);
    // Issue #291: also write the raw response to the machine-readable channel
    // so a programmatic caller reads it from the file instead of guessing the
    // last JSON-parseable stdout line (where a handler's own trailing
    // `console.log(JSON)` could be mistaken for the response).
    if (options.responseFile) {
      writeFileSync(options.responseFile, result.raw);
    }
  } finally {
    // Keep the handlers installed until the cleanup has finished, so a signal
    // during a non-signal exit's cleanup joins it instead of hitting the
    // default handler mid-teardown.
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
    // A `.zip`-packaged asset is extracted to a temp dir for the bind-mount;
    // an already-unzipped asset dir passes through (no tmpDir to clean up).
    const materialized = materializeAssetCodeDir(codeDir);
    codeDir = materialized.dir;
    assetTmpDir = materialized.tmpDir;
  }

  const image = resolveRuntimeImage(lambda.runtime);

  // Run the base image at the Lambda's declared architecture (emulated when the
  // host arch differs). A `provided.*` `bootstrap` compiled for one arch fails
  // to exec on the other ("exec format error"); even managed runtimes can carry
  // arch-specific native deps. The IMAGE path already pins the platform — the
  // ZIP path must too.
  const platform = architectureToPlatform(lambda.architecture);

  await pullImage(image, options.pull === false, platform);

  const layerPlan = await materializeLambdaLayersIncludingArns(
    lambda.layers,
    options,
    lambdaWorkload(lambda)
  );

  // provided.al2 / provided.al2023 require the deployment package at
  // /var/runtime; every other runtime expects /var/task.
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
 * Render an STS AssumeRole failure into the one line a warn may print.
 *
 * The single home for the policy that used to be copy-pasted as a ternary at
 * four relay sites (one here, three in `local-invoke-agentcore.ts`). Both
 * branches matter and neither is the obvious one:
 *
 * - `AssumeRoleFailure` carries a detail `assumeRoleCredentials` ALREADY
 *   rendered through the policy, so it is taken verbatim. Re-rendering it here
 *   would hand `describeAwsFailureForWarn` a plain `Error` -- cdk-local's own,
 *   so no `$fault` -- and WITHHOLD text that was already sanitized, which is
 *   how `ExpiredTokenException: ...` briefly became
 *   `Error; 138-character message withheld` (issue #579 review round 4).
 * - Anything else is a raw SDK error and goes through
 *   `describeAwsFailureForWarn`, which keeps a modeled service exception's
 *   message and withholds everything else -- credential-chain failures above
 *   all, which can carry a `credential_process` command line.
 *
 * `op` is the label `describeAwsFailureForWarn` puts on the `debug` line it
 * emits when it withholds a message -- NOT on the returned string, which is the
 * clamped class plus a character count and carries no operation. Callers pass
 * `'STS AssumeRole'` or a qualified variant such as
 * `'STS AssumeRole (--sigv4 signing)'`, and that qualification is the whole
 * reason the label is a parameter rather than a constant in here.
 *
 * This is deliberately a ONE-EXPRESSION function, and that is a hard
 * constraint rather than a style preference:
 * `tests/unit/cli/sts-error-relay-source-fence.test.ts` only accepts a NAMED
 * RENDERER whose body carries the full policy shape, does not `warn` itself,
 * and closes within `RENDERER_BODY_MAX_LINES`. A longer body, or one that
 * warned, would stop being collected and every site delegating to it would be
 * reported as an unguarded relay. Before issue #644 the fence could not model
 * indirection at all, so these four sites had to stay inline; it can now, and
 * this is the refactor that was waiting on it.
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
      // Merged in template order with AWS's "last layer wins" semantic, mode
      // bits (`+x`) preserved and symlinks kept VERBATIM — the contract, and
      // the ways a bare `cpSync` breaks it, are written once on
      // `copyLayerTreeLastWins` (issue #727); `local-start-api.ts`'s merge
      // is the same call.
      copyLayerTreeLastWins(layer.assetPath, tmpDir);
    }
  } catch (error) {
    // A merge that throws mid-loop has nobody to hand the tmpdir to — the
    // caller never sees it, so it would sit in the OS tmp root forever.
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
      // The variant `docker run --platform` runs (#1038).
      platform,
      ...(options.region !== undefined && { region: options.region }),
      ...(options.ecrRoleArn !== undefined && { ecrRoleArn: options.ecrRoleArn }),
      ...(options.profile !== undefined && { profile: options.profile }),
      workload: lambdaWorkload(lambda),
    });
  }

  const tmpfs = resolveTmpfsForLambda(lambda);

  // Issue #867: run the image under a mounted Lambda RIE so an image on a
  // non-AWS base (no emulator of its own) still answers the invoke endpoint.
  // `undefined` keeps the image's own shape (already an RIE, or no binary).
  // Container Lambdas take no layers, so this is the only extra mount.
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
      /** The containment bound for `source.directory` (go-to-k/cdk-local#745). */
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
  // At any depth: a cross-stack token embedded in a longer string synthesizes
  // as `Fn::Join` over an `Fn::ImportValue` (issue #962).
  return Object.values(templateEnv).some(containsCrossStackIntrinsic);
}

/**
 * Build the AWS pseudo-parameter bag (`${AWS::AccountId}` / `${AWS::Region}` /
 * partition / URL suffix) that `cdkl invoke`'s env-var substitution consumes.
 *
 * Exported so the issue #570 site-level test can drive the STS failure branch
 * with a mocked STS client -- the same reason `resolveLambdaContainerEnv`
 * below is exported. A helper being correct says nothing about whether a
 * given site actually routes through it.
 */
export async function resolvePseudoParametersForInvoke(
  stackRegion: string | undefined,
  options: { region?: string; profile?: string; fromCfnStack?: string | boolean },
  /** The owning stack's physical name; fills `AWS::StackName` (issue #979). */
  stackName?: string,
  /** The account fills a role ARN assumed in real AWS (#1054): the real caller's. */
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
    // Thread `--profile` so the resolved account is the profile's account,
    // not whatever the default credential chain points at (issue #245).
    // Under `workloadIdentity: 'caller'` the lookup runs as the `--role-arn`
    // role, except under `--from-cfn-stack` (read as the caller, so the stack's
    // account is the caller's).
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
    // Issue #570: never interpolate the SDK error's `message` into this
    // default-level line -- see `describeAwsFailureForWarn` in
    // `src/local/credential-error.ts` for which half of it prints here and
    // which is withheld to `debug`.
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

/** The {@link AwsEmulatorWorkload} of a Lambda function: its logical ID and `aws:cdk:path`. */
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
  // Caller mode (go-to-k/cdk-local#783): the copied triple is the --role-arn role; hand the
  // container the caller's instead. Before any --profile / --assume-role injection, which still wins.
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

/** The `--profile`-resolved static credentials, as {@link resolveProfileCredentials} returns. */
export interface ResolvedProfileCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  region?: string;
}

/** Options for {@link resolveLambdaContainerEnv} — the state-source + assume-role + env-vars surface. */
export interface LambdaContainerEnvOptions extends LocalStateSourceOptions {
  /** `--assume-role` form (true=bare, string=ARN, undefined=off). */
  assumeRole?: string | boolean;
  /**
   * `--emulate-role-via <arn>`: when the role flag's AssumeRole is refused with
   * AccessDenied, emulate the role's permissions by assuming THIS role with the
   * execution role's policies as session policies (go-to-k/cdk-local#929).
   */
  emulateRoleVia?: string;
  /** `--env-vars` SAM-shape override file path. */
  envVars?: string;
  /**
   * `false` skips the two `lambda:GetFunctionConfiguration` fallbacks — the
   * deployed-env fill for an unresolved env var and the bare
   * `--assume-role` execution-role lookup. For a caller whose resource is
   * NOT an `AWS::Lambda::Function` (`start-web-function`'s revision), whose
   * physical id that API cannot answer for. Default `true`.
   */
  deployedFunctionLookups?: boolean;
}

/** The fully resolved container environment for a Lambda. */
export interface LambdaContainerEnvResult {
  /**
   * The container env map: `AWS_LAMBDA_*` runtime vars + the function's
   * resolved declared env vars + AWS credentials + a fallback `AWS_REGION`.
   * Does NOT include the `AWS_SHARED_CREDENTIALS_FILE` / `AWS_PROFILE` pointer
   * to a bind-mounted profile credentials file — that mount is the caller's
   * (only `cdkl invoke` materializes it today).
   */
  env: Record<string, string>;
  /**
   * Env keys whose values are decrypted SecureStrings — the caller passes
   * these to `runDetached`'s `sensitiveEnvKeys` so they stay off the
   * `docker run` argv.
   */
  sensitiveEnvKeys: string[];
  /**
   * The loaded deployed state (a synthetic {@link StackState}) when a
   * state-source flag resolved one — so the caller can surface the
   * assume-role suggestion hint. `undefined` when no state was loaded.
   */
  stateForRoleHint?: RoleHintState;
  /** Whether an `--assume-role` STS assume succeeded (creds are in `env`). */
  assumeRoleApplied: boolean;
}

/**
 * Resolve the full container environment for a Lambda: its declared env vars
 * (literal + `--env-vars` overrides + intrinsic values substituted against a
 * `--from-cfn-stack` deployed stack — SSM / cross-stack / deployed-env
 * fallback included), the `AWS_LAMBDA_*` runtime vars, and AWS credentials
 * (an `--assume-role` STS assume, else the dev shell's forwarded creds + a
 * `--profile` overlay), plus a fallback `AWS_REGION`.
 *
 * This is the single source of truth shared by `cdkl invoke` AND the
 * front-door Lambda boot path (`start-cloudfront`'s Function URL origin,
 * `start-alb`'s Lambda targets — issue #380), so a CDN- / ALB-fronted Lambda
 * reaches the same deployed resources as a direct `cdkl invoke`. The caller
 * layers any command-specific concerns (a `--profile` credentials-file
 * bind-mount, `--debug-port`) on top of `env`.
 */
export async function resolveLambdaContainerEnv(
  lambda: ResolvedLambda,
  options: LambdaContainerEnvOptions,
  profileCredentials: ResolvedProfileCredentials | undefined,
  extraStateProviders?: ExtraStateProviders
): Promise<LambdaContainerEnvResult> {
  // One resolver per container env, shared by the cross-stack boundary and
  // the final env pass so each (reference, region) is fetched once (#784).
  // Mixed mode: this function's own exceptions route its `{{resolve:...}}`
  // fetches, as they route its runtime calls.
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
  // Keys an `--env-vars` override replaces never reach state substitution, so
  // an override also skips a cross-stack dynamic-reference lookup (#784).
  const overriddenKeys = keysOverriddenBy(
    declaredEnv,
    (env) => resolveEnvVars(lambda.logicalId, lambdaCdkPath, env, overrides).resolved
  );
  let templateEnv = declaredEnv && withoutKeys(declaredEnv, overriddenKeys);
  let stateForRoleHint: RoleHintState | undefined;
  // Pick the right LocalStateProvider for the supplied flags. Returns
  // `undefined` when no state-source flag is set.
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
        // `Fn::GetAtt`s the record did not capture, read back from the
        // deployed resources (go-to-k/cdk-local#1063) before the deployed-env
        // fallback below: the template's expression, not the deployed copy.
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
              // Deploy-time-resolved: already plaintext, never re-scanned.
              plaintextKeys.add(key);
              // CloudFormation resolved this value at deploy time; keep it off
              // the `docker run` argv when the template says it may be a
              // secret (#784, `deployedFillMayBeSecret`).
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

  // CloudFormation dynamic references (`{{resolve:...}}`), resolved against
  // the region of the stack that owns the env (issue #784). Keys already
  // holding plaintext (a decrypted SecureString, a deployed-env fill) and
  // keys a `--env-vars` override replaced are left as they are.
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
    // A resource the GetFunctionConfiguration fallback cannot answer for (a web
    // function revision) resolves a bare --assume-role from its TEMPLATE role
    // reference against the loaded state instead.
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
  // The region the container runs in, which is also the `--assume-role` STS
  // hop's region: `--region`, the host variables, `--stack-region` or the
  // stack's own region, the loaded state record's, then the profile's (the
  // default profile without `--profile`), as on ECS (go-to-k/cdk-local#926).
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
      // Issue #570: not on the issue's list of six, but the same class --
      // `assumeRoleCredentials` resolves the credential chain and then calls
      // STS, so both populations land here. See `describeAwsFailureForWarn`
      // in `src/local/credential-error.ts`.
      //
      // `resolvedAssumeRoleArn` KEEPS printing. It is the developer's own
      // `--assume-role` value or an ARN read from their own deployed stack
      // state, and an ARN is a public identifier -- the same call issue #555
      // made for the access-key-id it left quoted. It is also load-bearing
      // for `tests/integration/local-studio/verify.sh`, which proves
      // `--assume-role` threaded from the CLI to the spawned child by
      // finding the ARN in the studio log ring.
      //
      // It is FLATTENED all the same. The bare `--assume-role` form resolves
      // the ARN from a live `GetFunctionConfiguration` response, so under this
      // file's own hijacked-endpoint model it is wire-derived text sitting on
      // the very line the helper beside it just made forge-proof. On a real
      // ARN the call is a no-op, so the integ grep is unaffected.
      //
      // The pre-rendered / raw split, and why re-rendering a pre-rendered
      // detail is wrong, now live once in `assumeRoleDetail` above.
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
  // On both credential arms, after the forwarded host variables: `--region`
  // outranks a shell `AWS_REGION` (go-to-k/cdk-local#926).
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

/**
 * Suggest `--assume-role` when the deployed function's execution role is
 * known and the user did not ask for it.
 *
 * Exported for the issue #570 ARN-flatten test. This is the MOST reachable of
 * the sites that print a wire-derived ARN: its caller is guarded on
 * `options.assumeRole === undefined`, so it fires on a plain
 * `cdkl invoke --from-cfn-stack <fn>` with no role flag at all. The ARN comes
 * from the same `resolveExecutionRoleArnFromState` whose other readers are
 * flattened, `info` is a default level, and `cdkl studio` splits an invoke
 * child's stdout on `\n` and emits every line as its own ring entry -- so an
 * unflattened newline here is two entries, the second entirely attacker-chosen.
 */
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

/**
 * The warning a bare `--assume-role` prints instead of reading the execution
 * role from the state record in AWS Emulator mixed mode when IAM is not a
 * `"real-aws"` exception (go-to-k/cdk-local#951): the role is assumed in real
 * AWS there, and the record's roles are the emulator's. `pin` is the flag form
 * that names the ARN explicitly. Mirrors the ECS commands' warning.
 */
export function mixedModeEmulatorRoleWarning(pin: string): string {
  return (
    '--assume-role: in AWS Emulator mixed mode the execution role is assumed in real AWS, but the ' +
    "state record's IAM roles are the emulator's, so the role is not read from it. Mark IAM " +
    'as a "real-aws" exception under Parameters (AWS_ENDPOINT_URL_IAM), or pass the ARN explicitly: ' +
    `${pin}. Falling back to the developer's shell credentials.`
  );
}

/**
 * Resolve the role ARN to assume for a Lambda invoke, honoring the three
 * `--assume-role` forms:
 *
 *   - `--assume-role <arn>` (explicit) → return `<arn>`.
 *   - `--assume-role` (bare, no value) → resolve from CFn state first;
 *     if that misses, fall back to
 *     `stateProvider.resolveLambdaExecutionRoleArn(<physicalId>)`
 *     (a `lambda:GetFunctionConfiguration` call) so a sibling-stack
 *     execution role still resolves (issue #181 — `ListStackResources`
 *     returns the role's name, not its ARN, so `attributes.Arn` is
 *     empty on the CFn state map and the state-only lookup misses).
 *   - `--assume-role` absent → return undefined (no assume).
 *
 * Logs the resolution path (info on success, warn on miss) so the user
 * can tell why the container did or did not get assumed-role creds.
 *
 * Exported for unit testing.
 */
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
  // Bare --assume-role from here on.
  if (!stateForRoleHint) {
    logger.warn(
      '--assume-role passed without an ARN, but no state was loaded. ' +
        'Pair it with a state-source flag, or pass the ARN explicitly: --assume-role <arn>. ' +
        "Falling back to the developer's shell credentials."
    );
    return undefined;
  }
  // Mixed mode: the record's roles are the emulator's, and the role is
  // assumed in real AWS (go-to-k/cdk-local#951), so the record is not read;
  // the real-AWS lookup below still runs.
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
    // Issue #181 fallback: state-only lookup misses for sibling-stack
    // exec roles because `ListStackResources` returns the role's name,
    // not its ARN. The function's deploy-time `Configuration.Role`
    // carries the full ARN.
    const liveArn = await stateProvider.resolveLambdaExecutionRoleArn(fnPhysicalId);
    // Issue #607: shape-checked HERE and not only inside cdk-local's own
    // provider, because `LocalStateProvider` is an INTERFACE a host CLI may
    // implement — `stateProvider` is whatever the caller passed, so the
    // check inside `CfnLocalStateProvider` covers only cdk-local's own
    // implementation. The send is bounded at the choke point regardless; this
    // is what keeps a host provider's bad value off the `info` line below and
    // names where it came from.
    if (liveArn !== undefined && !isIamRoleArn(liveArn)) {
      logger.warn(
        `--assume-role: GetFunctionConfiguration for ${displayIdent(lambdaLogicalId)} produced a value that is not a well-formed IAM role ARN: ${describeRejectedRoleArn(liveArn)}. Ignoring it.`
      );
    } else if (liveArn) {
      // Issue #570: FLATTENED, and this site is the reason the failure warns
      // below are not enough on their own. `liveArn` is the deployed
      // `Configuration.Role` straight off a `GetFunctionConfiguration`
      // response, and `info` is a DEFAULT level that `cdkl studio` mirrors
      // into an HTTP-served log ring. This fires on SUCCESS, so it is strictly
      // more reachable than the failure path.
      //
      // Issue #607 CLOSED the other half. `liveArn` is no longer merely
      // `startsWith('arn:')`: `resolveLambdaExecutionRoleArn` now shape- and
      // length-checks it with `isIamRoleArn` at the resolution point, which is
      // where the bound had to go — the same value is SENT as
      // `AssumeRoleCommand.RoleArn`, so a cap at this log line would have
      // bounded only what gets printed. The flatten here is now
      // belt-and-braces rather than the only thing standing between a hostile
      // endpoint and this line.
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

/**
 * Pull a resource's execution-role ARN out of deployed stack state.
 *
 * Both reads below are WIRE-derived — `properties` / `observedProperties` and
 * the referenced role's cached `Arn` attribute all come from a
 * CloudFormation-backed state record — and the value is handed to
 * `AssumeRoleCommand.RoleArn`, so each is shape-checked with
 * {@link isIamRoleArn} rather than the `startsWith('arn:')` it used to carry
 * (issue #607).
 *
 * A value that is PRESENT and rejected warns, because a caller that gets
 * `undefined` cannot distinguish "state names no role" from "state names
 * something that is not a role ARN", and the second is a real misconfiguration
 * a user needs to see. Rejection still returns `undefined`, so the existing
 * fallback order (state -> live `GetFunctionConfiguration` -> shell
 * credentials) is unchanged.
 *
 * The warns are worded WITHOUT a `--assume-role:` prefix on purpose. An
 * earlier revision carried one, on the belief that every caller ends in that
 * flag's "could not resolve the execution role ARN" line. It does not:
 * {@link suggestAssumeRoleFromState} calls this function on a plain
 * `cdkl invoke --from-cfn-stack` with NO role flag at all (its caller is
 * guarded on `options.assumeRole === undefined`) and is silent on a miss — so
 * the prefix named a flag the user had not passed, on the one path where the
 * whole point is to SUGGEST it.
 */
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
    // AWS Emulator mixed mode: the role is assumed in real AWS, so a literal
    // on a record PROVABLY read from the emulator copy names the emulator's
    // role. Left to the provider's real-AWS lookup (go-to-k/cdk-local#1054).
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
      // The role's record kept from the emulator copy (the real stack lacks it,
      // or IAM is not excepted) names the emulator's role.
      if (stateRecordIsEmulatorCopy(state, refLogicalId)) return undefined;
      const roleResource = state.resources[refLogicalId];
      const cached = roleResource?.attributes?.['Arn'];
      if (isIamRoleArn(cached)) {
        return cached;
      }
      // An EMPTY `Arn` is not a misconfiguration — it is the documented
      // sibling-stack shape (see issue #181 in this function's caller's
      // JSDoc: `ListStackResources` returns the role's NAME, so the state map
      // carries an empty `Arn` and the live `GetFunctionConfiguration`
      // fallback is what resolves it). Warning on it would put a line on the
      // normal success path. `cached !== undefined` did exactly that, because
      // `''` passes it.
      if (typeof cached === 'string' && cached.length > 0) {
        logger.warn(
          `The cached Arn attribute of ${displayIdent(refLogicalId)} is not a well-formed IAM role ARN: ${describeRejectedRoleArn(cached)}. Ignoring it.`
        );
      }
    }
  }
  return undefined;
}

/**
 * Resolve an execution role from the TEMPLATE's role value against deployed
 * state, without a Lambda API call: a literal role ARN as written; a `Ref` /
 * `Fn::GetAtt` to a same-stack `AWS::IAM::Role` through the state's cached
 * `Arn` attribute, or a physical id that already is an ARN, or — the
 * `--from-cfn-stack` shape, where `ListStackResources` gives the role NAME —
 * `arn:<partition>:iam::<account>:role<Path><name>` with the role's literal
 * `Path` (default `/`) and the caller's account. Every result is shape-checked
 * with {@link isIamRoleArn}; anything else is `undefined`.
 */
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
  // A role record kept from the emulator copy names the emulator's role (#1054).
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

/**
 * Register the option block that `cdkl invoke` adds on top of the shared
 * common / app / context option helpers. Shared between `cdkl invoke` and
 * any host CLI (e.g. cdkd's `local invoke`) that wraps the single-shot
 * RIE-backed Lambda runner, so adding or renaming an `invoke`-only flag
 * here propagates to every embedder without duplicate `.addOption(...)`
 * blocks.
 *
 * Calling order only affects `--help` presentation (Commander parses
 * insertion-order-independent). The host-CLI convention is host-specific
 * options first, then this helper, then the shared common / app / context
 * options — host flags / invoke flags / common flags grouped in three
 * `--help` clusters. Chainable: returns `cmd`.
 */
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

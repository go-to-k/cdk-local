import { readEnvVarsFileText } from '../../local/env-resolver.js';
import { resolveEcsTaskPlatform } from '../../local/ecs-task-platform.js';
import path from 'node:path';
import {
  addAwsEndpointOptions,
  collectRepeated,
  isRoleFlagRequested,
  warnIfEmulateRoleViaUnused,
} from '../options.js';
import { Command, Option } from 'commander';
import {
  appOptions,
  commonOptions,
  contextOptions,
  regionOption,
  parseContextOptions,
} from '../options.js';
import { getLogger } from '../../utils/logger.js';
import { createShutdownSignalHandler } from '../../utils/shutdown-signal.js';
import { describeAwsFailureForWarn } from '../../local/credential-error.js';
import { displayUntrustedValue } from '../../utils/assembly-path.js';
import { applyRoleArnIfSet, assumeRoleCredentials } from '../../utils/role-arn.js';
import { CdkLocalError, withErrorHandling } from '../../utils/error-handler.js';
import { listTargets } from '../../local/target-lister.js';
import { resolveSingleTarget } from '../../local/target-picker.js';
import { Synthesizer, type SynthesisOptions } from '../../synthesis/synthesizer.js';
import { withNestedStacks } from '../../synthesis/nested-stacks.js';
import { resolveApp } from '../config-loader.js';
import { ensureDockerAvailable } from '../../local/docker-runner.js';
import { resolveHostGatewayExtraHosts } from '../../local/docker-version.js';
import { resolveProfileCredentials } from './local-start-api.js';
import {
  activateWorkloadAwsWiring,
  emulatorIssuedCredentials,
  getActiveWorkloadAwsWiring,
  resolveHostDefaultCredentials,
} from '../../local/workload-aws-wiring.js';
import { accountLookupStsClientConfig } from '../../utils/workload-identity.js';
import {
  writeProfileCredentialsFile,
  type ProfileCredentialsFile,
} from './local-profile-credentials-file.js';
import {
  applyCrossStackValuesToTask,
  assertEcsTaskCommandsResolved,
  assertEcsTaskImagesResolvable,
  derivePartitionAndUrlSuffix,
  detectEcsImageResolutionNeeds,
  parseEcsTarget,
  fillTaskRolePlaceholders,
  hasTaskRolePlaceholder,
  resolveEcsTaskTarget,
  type EcsImageResolutionContext,
  type ResolvedEcsTask,
  ecsTargetTaskDefinitions,
  prefetchEcsStateAttributes,
} from '../../local/ecs-task-resolver.js';
import type { StackInfo } from '../../synthesis/assembly-reader.js';
import {
  cleanupEcsRun,
  createEcsRunState,
  parseHostPortOverrides,
  runEcsTask,
  type EcsRunState,
  type RunEcsTaskOptions,
} from '../../local/ecs-task-runner.js';
import { candidateTargetStack } from '../stack-matcher.js';
import {
  addEcsAssumeRoleOptions,
  addImageOverrideOptions,
  ecsClusterOption,
  emulatorCopyTaskRoleMessage,
  isBareAssumeRole,
  resolveEcsAssumeRoleOption,
  loadMixedModeContainerStates,
  sharedEcsPrefetchScope,
  taskRoleRecordIsEmulatorSide,
  warnIfTaskRoleIsLogicalId,
  type StateProviderForWorkload,
} from './ecs-service-emulator.js';
import {
  parseImageOverrideFlags,
  canonicalizeImageOverrideKeys,
  resolveImageOverrides,
  enforceImageOverrideOrphans,
  runImageOverrideBuilds,
} from '../../local/image-override-engine.js';
import {
  createLocalStateProvider,
  resolveCfnFallbackRegion,
  UNNAMED_WORKLOAD,
  type ExtraStateProviders,
  isCfnFlagPresent,
  deployedStackNamePseudo,
} from './local-state-source.js';
import {
  getEmbedConfig,
  setEmbedConfig,
  type CdkLocalEmbedConfig,
} from '../../local/embed-config.js';
import type { LocalStateProvider } from '../../local/local-state-provider.js';
import { deriveServiceDisplayName } from '../../local/ecs-service-resolver.js';
import { displayIdent, displayStackName } from '../../utils/ident-display.js';
import { namedEnvAwsRegion, regionOrAmbientDefault } from '../../utils/ambient-default-region.js';

interface LocalRunTaskOptions {
  app?: string;
  output: string;
  verbose: boolean;
  region?: string;
  profile?: string;
  roleArn?: string;
  context?: string[];
  cluster: string;
  envVars?: string;
  containerHost: string;
  /**
   * Commander's `[<arg>]` syntax maps to `string | boolean` here:
   *   - flag absent → `undefined`
   *   - `--assume-task-role` (bare) → `true`
   *   - `--assume-task-role <arn>` → `'<arn>'`
   * The runner branches on `typeof options.assumeTaskRole`. DEPRECATED
   * alias of {@link assumeRole}; both forms accepted, but `--assume-role`
   * is the cross-command name.
   */
  assumeTaskRole?: string | boolean;
  /**
   * Issue #249 / C6 — non-breaking cross-command alias of
   * {@link assumeTaskRole}. Same three-state grammar. When BOTH are
   * passed `--assume-role` wins. {@link resolveEcsAssumeRoleOption}
   * collapses the two into a single effective value and fires a
   * one-time deprecation warn when only the legacy form is set.
   */
  assumeRole?: string | boolean;
  /**
   * `--emulate-role-via <arn>`: when the role flag's AssumeRole is refused with
   * AccessDenied, emulate the role's permissions by assuming THIS role with the
   * execution role's policies as session policies (go-to-k/cdk-local#929).
   */
  emulateRoleVia?: string;
  pull: boolean;
  /**
   * Issue #249 / C8 — `--no-build` parity with `cdkl invoke`. Commander
   * maps `--no-build` to `build: boolean` (default `true`). When the
   * user passes `--no-build` the value flips to `false` and the runner
   * skips `docker build` on every CDK-asset container's local-build
   * path, requiring the deterministic tag to already be in the local
   * docker registry.
   */
  build: boolean;
  /**
   * Optional role ARN passed to `pullEcrImage` for cross-account /
   * centralized registry pulls. Issues `sts:AssumeRole` via the
   * default credential chain and uses the resulting temp credentials to
   * authenticate against the target ECR repository.
   */
  ecrRoleArn?: string;
  /** `--host-port <containerPort=hostPort>` overrides (repeatable, one value per flag). */
  hostPort?: string[];
  platform?: string;
  keepRunning: boolean;
  detach: boolean;
  /**
   * Issue #606: alternative state source. Reads physical IDs from a
   * deployed CloudFormation stack via `ListStackResources`.
   */
  fromCfnStack?: string | boolean;
  /**
   * Region of the state record to read. Used as the CFn client region
   * for `--from-cfn-stack`.
   */
  stackRegion?: string;
  /**
   * Issue #388 — the `--image-override` flag family (shared with
   * `start-service` / `start-alb`). When the task definition's
   * representative container image is a deployed-registry pin (ECR /
   * public), rebuild it locally from a supplied Dockerfile and thread the
   * resulting tag into the run. `imageOverride` is `<dockerfile>` (picker /
   * boot-prompt form, single task) or `<target>=<dockerfile>` (explicit);
   * `imageBuildArg` / `imageBuildSecret` / `imageTarget` are build-input
   * pass-throughs; `interactiveOverrides` is `false` under
   * `--no-interactive-overrides`; `strictOverrides` fails fast when the
   * pinned image stays uncovered.
   */
  imageOverride?: string[];
  imageBuildArg?: string[];
  imageBuildSecret?: string[];
  imageTarget?: string | string[];
  /** Issue #847 — `--image-context <dir>` / `<target>=<dir>` build context. */
  imageContext?: string | string[];
  interactiveOverrides?: boolean;
  strictOverrides?: boolean;
  /** Host-injected extra state-source flag fields. */
  [key: string]: unknown;
}

/**
 * Factory options for {@link createLocalRunTaskCommand}. Hosts embedding
 * cdk-local can supply additional state-source factories via
 * `extraStateProviders` (forwarded to every `createLocalStateProvider`
 * call inside the command).
 */
export interface CreateLocalRunTaskCommandOptions {
  extraStateProviders?: ExtraStateProviders;
  /** Embed-time branding overrides for a host wrapping this factory. */
  embedConfig?: CdkLocalEmbedConfig;
}

/**
 * `cdkl run-task <target>` — Phase 1 of the ECS local-execution
 * trilogy. Synthesizes the CDK app, locates the target
 * `AWS::ECS::TaskDefinition`, stands up a per-task docker network with
 * the AWS-published `amazon-ecs-local-container-endpoints` sidecar, and
 * starts every container in `dependsOn` order. The essential
 * container's exit code drives the CLI's exit.
 */
async function localRunTaskCommand(
  target: string | undefined,
  options: LocalRunTaskOptions,
  extraStateProviders: ExtraStateProviders | undefined
): Promise<void> {
  const logger = getLogger();
  if (options.verbose) logger.setLevel('debug');

  const state: EcsRunState = createEcsRunState();
  let sigintHandler: (() => void) | undefined;
  let sigtermHandler: (() => void) | undefined;
  // The active state provider (--from-cfn-stack or a host-injected
  // extra). Hoisted so the outer `finally` can dispose it even if the
  // body throws between provider creation and the normal exit path.
  let stateProvider: LocalStateProvider | undefined;
  // ECS analogue of the Lambda-container credential fix: synthesized AWS
  // shared credentials file (one INI section) bind-mounted into every
  // user container so
  // handlers using `fromIni({ profile })` resolve to the same creds.
  // Disposed in the cleanup chain below.
  let profileCredsFile: ProfileCredentialsFile | undefined;
  // `--detach` keeps the file for the containers only once they started.
  let detachedTaskStarted = false;

  // Single-flight cleanup: the SIGINT handler AND the outer `finally` both
  // call this, so we await the first invocation's promise on every later
  // call rather than running concurrently against the shared mutable
  // `state` arrays (which would otherwise double-`docker rm -f` containers
  // and corrupt the entries map mid-iteration).
  let cleanupPromise: Promise<void> | undefined;
  const cleanup = async (): Promise<void> => {
    if (!cleanupPromise) {
      cleanupPromise = (async () => {
        try {
          await cleanupEcsRun(state, { keepRunning: options.keepRunning });
        } catch (err) {
          getLogger().debug(`cleanup failed: ${err instanceof Error ? err.message : String(err)}`);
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
      })();
    }
    await cleanupPromise;
  };

  try {
    await activateWorkloadAwsWiring(options);
    warnIfEmulateRoleViaUnused(options.emulateRoleVia, {
      roleFlag: '--assume-role',
      roleRequested: isRoleFlagRequested(options.assumeRole ?? options.assumeTaskRole),
    });
    await applyRoleArnIfSet({
      roleArn: options.roleArn,
      region: options.region,
      profile: options.profile,
    });
    await ensureDockerAvailable();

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
      entries: listTargets(stacks).ecsTaskDefinitions,
      message: 'Select an ECS task definition to run',
      noun: 'ECS task definitions',
      onMissing: () =>
        new CdkLocalError(
          `${getEmbedConfig().cliName} run-task requires a <target> (an ECS task definition display path or logical ID). ` +
            `Run \`${getEmbedConfig().cliName} list\` to see them, or run it in a TTY to pick interactively.`,
          'LOCAL_RUN_TASK_TARGET_REQUIRED'
        ),
    });

    // Pick a LocalStateProvider for whichever flag the user passed
    // (--from-cfn-stack OR a host-injected extra). Constructed BEFORE the
    // candidate-stack picker so the same provider drives both the
    // image-context state-load AND the post-pass cross-stack resolver.
    const candidate = pickCandidateStack(resolvedTarget, stacks);
    const stateRegion = await resolveCfnFallbackRegion(options, candidate?.region);
    // AWS Emulator mixed mode: the shared names are the `Parameters`-only
    // ones; a container whose own section routes other services reads its
    // own (#905).
    const stateProviderFor: StateProviderForWorkload = (workload) =>
      createLocalStateProvider(
        options,
        candidate?.stackName ?? '',
        stateRegion,
        extraStateProviders,
        { workload }
      );
    stateProvider = stateProviderFor(UNNAMED_WORKLOAD);

    // Build the optional substitution context BEFORE resolving the
    // target, so `Fn::Sub`-shaped ECR image URIs (pseudo parameters +
    // same-stack ECR Repository refs) get rewritten in-place during
    // `parseContainerImage`. STS / state-load are lazy — we only fire
    // them when at least one stack's template references the
    // placeholders.
    const imageContext = await buildEcsImageResolutionContext(
      candidate,
      stateProvider,
      options,
      stateProviderFor,
      resolvedTarget
    );
    const task = resolveEcsTaskTarget(resolvedTarget, stacks, imageContext);
    // Issue #388 / go-to-k/cdkd#8418 — decide the `--image-override`
    // mappings (boot prompt included) right after resolving the task: which
    // container an override replaces decides whether an image cdk-local cannot
    // resolve refuses, and that refusal (with its own message) comes before
    // the cross-stack reads, any credential, the task network or any
    // container. The build itself runs later, after the credential checks.
    const imageOverrideSelection = await selectRunTaskImageOverride({
      task,
      target: resolvedTarget,
      options,
      cwd: process.cwd(),
    });
    logger.info(
      `Target: ${displayStackName(`${task.stack.stackName}/${task.taskDefinitionLogicalId}`)} (family=${displayIdent(task.family)}, containers=${task.containers.length})`
    );

    // Cross-stack `Fn::ImportValue` / `Fn::GetStackOutput` resolution in
    // env vars / secrets. The sync `parseContainerDefinition` pass
    // dropped these with a warn-and-drop entry; the async post-pass
    // re-attempts them via the active state provider when the template
    // actually references a cross-stack output.
    const taskStack = stacks.find((s) => s.stackName === task.stack.stackName) ?? task.stack;
    const taskNeeds = detectEcsImageResolutionNeeds(taskStack);
    if (stateProvider && taskNeeds.needsCrossStackResolver) {
      const consumerRegion =
        options.region ??
        namedEnvAwsRegion() ??
        process.env['AWS_DEFAULT_REGION'] ??
        regionOrAmbientDefault(task.stack.region) ??
        'us-east-1';
      const resolver = await stateProvider.buildCrossStackResolver(consumerRegion);
      if (resolver) {
        await applyCrossStackValuesToTask(task, resolver, {
          imageContext,
          consumerRegion,
          profile: options.profile,
        });
      }
    } else if (!stateProvider && taskNeeds.needsCrossStackResolver) {
      logger.warn(
        'Container Environment / Secrets / Command entries contain Fn::ImportValue / Fn::GetStackOutput intrinsics. ' +
          'Pass a state-source flag (e.g. --from-cfn-stack or a host-provided extension) to substitute them against deployed state.'
      );
    }
    // Issue #961 — a Command / EntryPoint / HealthCheck.Command element that
    // did not resolve would run a different command: refuse before any
    // credential, network or container work.
    assertEcsTaskCommandsResolved(task);

    // Tear the task containers + network down on SIGINT (Ctrl-C) AND SIGTERM
    // (issue #366 — studio's serve-manager SIGTERMs a task-def Run to stop it;
    // without a SIGTERM handler the process would die WITHOUT cleanup, orphaning
    // the containers + network). A second stop signal keeps the cleanup
    // running (#882 — a terminal ^C followed by studio's SIGTERM used to
    // force-exit and leave them behind); a third force-exits.
    const onSignal = createShutdownSignalHandler({
      cleanup,
      stoppingMessage: () => 'Stopping task...',
      forceExitHint:
        `Run 'docker ps -a --filter name=${getEmbedConfig().resourceNamePrefix}-' and ` +
        `'docker network ls --filter name=${getEmbedConfig().resourceNamePrefix}-' to find what is left.`,
      info: (m) => logger.info(m),
      warn: (m) => logger.warn(m),
    });
    sigintHandler = (): void => onSignal('SIGINT');
    sigtermHandler = (): void => onSignal('SIGTERM');
    process.on('SIGINT', sigintHandler);
    process.on('SIGTERM', sigtermHandler);

    // `--assume-task-role` branches: bare flag (boolean `true`) uses the
    // task definition's resolved `TaskRoleArn`; otherwise the
    // user-supplied ARN is used. When TaskRoleArn references an inline
    // same-stack IAM Role the resolver emits the state record's deployed ARN
    // under a state source (go-to-k/cdkd#6223), else a synth-time placeholder
    // ARN (`arn:${AWS::Partition}:iam::${AWS::AccountId}:role/<LogicalId>`); we
    // fill in the partition and account lazily via STS only when bare
    // `--assume-task-role` is set, so the STS round-trip does not fire
    // on the common pass-through path.
    // Issue #249 / C6 — collapse `--assume-task-role` (legacy) and
    // `--assume-role` (cross-command alias) into a single effective
    // value. `--assume-role` wins when both are passed; the legacy form
    // also emits a one-time deprecation warn.
    const effectiveAssumeRole = resolveEcsAssumeRoleOption(options);
    let assumedCredentials: RunEcsTaskOptions['taskCredentials'];
    let resolvedRoleArn: string | undefined;
    if (effectiveAssumeRole === true) {
      if (!task.taskRoleArn && task.taskRoleUnresolved?.reason === 'emulator-copy') {
        throw new Error(emulatorCopyTaskRoleMessage(task.taskRoleUnresolved.logicalId));
      }
      if (!task.taskRoleArn) {
        throw new Error(
          `--assume-role passed without an ARN but the task definition has no resolvable TaskRoleArn. ` +
            `Either the task definition does not set TaskRoleArn, or it points at a resource ${getEmbedConfig().binaryName} cannot resolve to an IAM Role at synth time. ` +
            `Pass the ARN explicitly: --assume-role <arn>`
        );
      }
      warnIfTaskRoleIsLogicalId(task, stateProvider, imageContext);
      resolvedRoleArn = await resolveTaskRoleArnForOptions(task.taskRoleArn, options);
      assumedCredentials = await assumeTaskRole(
        resolvedRoleArn,
        options.region,
        options.profile,
        options.emulateRoleVia,
        options.assumeRole !== undefined ? '--assume-role' : '--assume-task-role'
      );
    } else if (typeof effectiveAssumeRole === 'string') {
      resolvedRoleArn = effectiveAssumeRole;
      assumedCredentials = await assumeTaskRole(
        resolvedRoleArn,
        options.region,
        options.profile,
        options.emulateRoleVia,
        options.assumeRole !== undefined ? '--assume-role' : '--assume-task-role'
      );
    }

    // When `--assume-task-role` is NOT effective but `--profile <p>` IS
    // set, resolve the profile via the SDK's default
    // credential provider chain (SSO / IAM Identity Center / fromIni /
    // role-assumption) and forward the resulting `{AKID, SAK,
    // sessionToken?}` to the metadata-endpoints sidecar. Without this,
    // the sidecar starts inside a fresh container with no SSO config and
    // no `~/.aws/credentials`, so every user container that reads the
    // sidecar's credentials route gets a credential-provider failure.
    // Same gap class as the equivalent forward for `cdkl start-api`'s
    // Lambda container path.
    const sidecarCredentials = await resolveSidecarCredentials(options, assumedCredentials);

    // Without a task role, how containers reach these credentials: the
    // `--profile` file, or the default chain in their env (see
    // `containerCredentialDelivery`). The file is written just before the
    // run, so a refused run never puts credentials on disk.
    const credsDelivery = containerCredentialDelivery(
      options,
      sidecarCredentials,
      assumedCredentials
    );

    const envOverrides = readEnvOverridesFile(options.envVars);

    const runOpts: RunEcsTaskOptions = {
      cluster: options.cluster,
      containerHost: options.containerHost,
      skipPull: options.pull === false,
      skipBuild: options.build === false,
      keepRunning: options.keepRunning,
      detach: options.detach,
    };
    if (envOverrides) runOpts.envOverrides = envOverrides;
    // Mixed mode: the metadata sidecar (169.254.170.2, reachable by every
    // container) serves the emulator's keys; a task role's real credentials go
    // only to the containers that keep a "real-aws" exception.
    const mixed = getActiveWorkloadAwsWiring()?.mixed;
    if (mixed) {
      runOpts.taskCredentials = mixed.emulatorCredentials;
      if (assumedCredentials) runOpts.mixedModeRoleCredentials = assumedCredentials;
    } else if (sidecarCredentials) runOpts.taskCredentials = sidecarCredentials;
    if (resolvedRoleArn) runOpts.taskRoleArn = resolvedRoleArn;
    if (options.platform) runOpts.platformOverride = options.platform;
    if (options.region) runOpts.region = options.region;
    if (options.stackRegion) runOpts.stackRegion = options.stackRegion;
    if (imageContext?.stateRegion) runOpts.stateRecordRegion = imageContext.stateRegion;
    if (options.ecrRoleArn) runOpts.ecrRoleArn = options.ecrRoleArn;
    if (options.profile) runOpts.profile = options.profile;
    const hostPortOverrides = parseHostPortOverrides(options.hostPort);
    if (Object.keys(hostPortOverrides).length > 0) runOpts.hostPortOverrides = hostPortOverrides;
    if (credsDelivery === 'env' && sidecarCredentials) {
      runOpts.defaultCredentials = sidecarCredentials;
    }

    // Issue #388 — `--image-override`: rebuild a pinned (deployed-registry)
    // task-def container image from a local Dockerfile and thread the built tag
    // into the run. A pinned-but-uncovered image WARNs (local edits won't take
    // effect); a local CDK asset already rebuilds locally, so this is a no-op.
    const imageOverrideResult = await buildRunTaskImageOverride(imageOverrideSelection);
    if (imageOverrideResult.imageOverrideByContainer) {
      runOpts.imageOverrideByContainer = imageOverrideResult.imageOverrideByContainer;
    }
    // Issue #847 — an image no override covered has no URI to pull: refuse it
    // before the task network or any container exists (and before the "local
    // edits will not take effect" WARN, which would mislead). The selection
    // above already refused every case it could decide.
    assertEcsTaskImagesResolvable(task, runOpts.imageOverrideByContainer);
    if (!imageOverrideResult.imageOverrideByContainer && imageOverrideResult.pinnedUncovered) {
      logger.warn(
        'Task definition image is pinned to a deployed registry; local source edits will not take ' +
          'effect. Pass --image-override <dockerfile> to rebuild it from local source.'
      );
    }

    // Issue #366 — a stable "running" banner after every container is up. The
    // studio serve-manager keys on it to flip a task-def Run to `running`
    // (a streaming run has no other ready line). Non-detach only.
    if (!options.detach) {
      runOpts.onReady = (): void => {
        logger.info(
          `Task running (family=${task.family}); streaming container logs. Stop with Ctrl-C.`
        );
      };
    }

    // Let task containers reach a server on the host (an `AWS_ENDPOINT_URL_*`
    // local endpoint / tunneled VPC resource) via `host.docker.internal`.
    const hostGatewayExtraHosts = await resolveHostGatewayExtraHosts();
    if (hostGatewayExtraHosts.length > 0) runOpts.hostGatewayExtraHosts = hostGatewayExtraHosts;

    if (credsDelivery === 'profile-file' && options.profile && sidecarCredentials) {
      profileCredsFile = await writeProfileCredentialsFile(options.profile, sidecarCredentials);
      runOpts.profileCredentialsFile = {
        hostPath: profileCredsFile.hostPath,
        containerPath: profileCredsFile.containerPath,
        profileName: profileCredsFile.profileName,
      };
    }

    const result = await runEcsTask(task, runOpts, state);
    detachedTaskStarted = options.detach;

    if (options.detach) {
      // The containers mount the wiring's CA bundle / trust store / sidecar
      // config, which the exit hook would otherwise remove under them. Taken
      // first: nothing between here and the exit may leave them to the hook.
      const keptDirs = getActiveWorkloadAwsWiring()?.keepTempFiles?.() ?? [];
      logger.info(
        `Task containers started in detached mode; ${getEmbedConfig().binaryName} is exiting.`
      );
      logger.info(
        `Use 'docker ps --filter network=${result.state.network?.networkName ?? '<network>'}' to inspect; ` +
          `tear down with 'docker rm -f' and 'docker network rm'.`
      );
      // A container in a loopback forwarder's namespace has no endpoint of
      // its own, so that network filter lists only the forwarders (#878).
      const joinedForwarders = result.state.forwarders.filter((f) => f.joined);
      if (joinedForwarders.length > 0) {
        const joinedNames = new Set(joinedForwarders.map((f) => f.containerName));
        const containers = result.state.startedContainers
          .filter((c) => joinedNames.has(c.name))
          .map((c) => c.id.slice(0, 12))
          .join(', ');
        logger.info(
          `Under the loopback AWS endpoint, task containers share the network of a forwarder ` +
            `container, so that filter does not list them. Task container ids: ${containers}. ` +
            `Remove them before the forwarders (${joinedForwarders.map((f) => f.name).join(', ')}).`
        );
      }
      if (profileCredsFile) {
        logger.info(
          `The task containers read the --profile credentials from ${path.dirname(profileCredsFile.hostPath)}; ` +
            `remove that directory after removing them.`
        );
      }
      if (keptDirs.length > 0) {
        logger.info(
          `The task containers mount files from ${keptDirs.join(', ')}; ` +
            `remove ${keptDirs.length === 1 ? 'that directory' : 'those directories'} after removing them.`
        );
      }
      // Detach mode skips cleanup — the caller manages container lifecycle
      // (the `finally` below removes the signal handlers).
      return;
    }

    if (result.essentialContainerName) {
      logger.info(
        `Essential container ${displayIdent(result.essentialContainerName)} exited with code ${result.exitCode}.`
      );
    }
    if (result.exitCode !== 0) {
      process.exitCode = result.exitCode;
    }
  } finally {
    if (stateProvider) stateProvider.dispose();
    // #882: keep the signal handlers installed until the cleanup has finished,
    // so a ^C during a non-signal exit's cleanup joins it (single-flight)
    // instead of killing the process with the default handler mid-teardown.
    // A `--detach` run that failed while starting tears down what it started
    // too: no caller manages those containers, and the exit hook removes the
    // files they mount.
    if (!options.detach || !detachedTaskStarted) {
      await cleanup();
    }
    if (sigintHandler) process.off('SIGINT', sigintHandler);
    if (sigtermHandler) process.off('SIGTERM', sigtermHandler);
  }
}

/**
 * cdk-local's own rejection from {@link resolvePlaceholderAccount}, so the
 * relay below can tell it apart from a wire-derived SDK failure and re-raise it
 * intact (issue #579).
 */
class PlaceholderAccountError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlaceholderAccountError';
    Object.setPrototypeOf(this, PlaceholderAccountError.prototype);
  }
}

/**
 * If `arn` contains the `${AWS::AccountId}` placeholder emitted by the
 * resolver for inline same-stack IAM Roles, substitute the live caller
 * account via STS `GetCallerIdentity`. Otherwise pass through unchanged.
 */
async function resolvePlaceholderAccount(
  arn: string,
  region: string | undefined,
  profile: string | undefined,
  readFromCfnStack: boolean
): Promise<string> {
  if (!hasTaskRolePlaceholder(arn)) return arn;
  const { STSClient, GetCallerIdentityCommand } = await import('@aws-sdk/client-sts');
  // Under `workloadIdentity: 'caller'` the account follows where the stack was
  // read: the caller under `--from-cfn-stack`, else the `--role-arn` role (the
  // deploy account); otherwise `--profile` is threaded (issue #245).
  // The account fills a role assumed in real AWS (#1054).
  const sts = new STSClient(
    accountLookupStsClientConfig({ region, profile, readFromCfnStack, forRole: true })
  );
  try {
    const identity = await sts.send(new GetCallerIdentityCommand({}));
    const account = identity.Account;
    if (!account) {
      throw new PlaceholderAccountError(
        `--assume-task-role: GetCallerIdentity returned no Account; cannot resolve placeholder ARN ${displayUntrustedValue(arn)}. ` +
          `Pass the ARN explicitly: --assume-task-role <arn>`
      );
    }
    return fillTaskRolePlaceholders(arn, account, identity.Arn);
  } catch (err) {
    // Issue #579 review round 3 — the third instance of the `try { send }
    // finally { destroy }` with no `catch`. Its caller does not catch either,
    // so a `CredentialsProviderError` reached `formatError`'s
    // `${error.name}: ${error.message}` at DEFAULT level, unflattened and
    // unclamped. `--assume-task-role` is not required to reach it: the
    // placeholder is emitted by the resolver for an inline same-stack IAM
    // role, so a plain `--from-cfn-stack` run on the default credential chain
    // gets here.
    //
    // cdk-local's own no-Account throw is identifiable so it is re-raised
    // intact — it carries the remedy, and the policy would otherwise withhold
    // text this file wrote itself.
    if (err instanceof PlaceholderAccountError) throw err;
    // Hoisted into a `const` rather than rendered inline, the same shape
    // `local-invoke.ts`'s `--assume-role` site uses. That is not cosmetic:
    // `sts-error-relay-source-fence.test.ts` reads a window of two lines before
    // and one after the line announcing an STS failure, and an inline render
    // wrapped across three lines put the helper call outside it — the fence
    // reported this site as unguarded, correctly by its own rule.
    const shownArn = displayUntrustedValue(arn);
    const detail = describeAwsFailureForWarn(err, 'STS GetCallerIdentity (task-role placeholder)');
    throw new PlaceholderAccountError(
      `--assume-task-role: STS GetCallerIdentity failed while resolving placeholder ARN ${shownArn}: ${detail}. ` +
        `Pass the ARN explicitly: --assume-task-role <arn>`
    );
  } finally {
    sts.destroy();
  }
}

/**
 * Test-only seam (issue #579). `resolvePlaceholderAccount` is module-private
 * and reached only through `runTask`'s full flow, which needs Docker; the unit
 * suite drives it directly to fence the STS relay this round added. NOT part of
 * the library surface — it is not re-exported from `index.ts` / `internal.ts`.
 */
export { resolvePlaceholderAccount as resolvePlaceholderAccountForTest };

/**
 * Fill the account segment of a placeholder task-role ARN for `options`. The
 * account follows where the stack was read, so `--from-cfn-stack` is threaded
 * from the options bag here rather than at each call site.
 */
async function resolveTaskRoleArnForOptions(
  arn: string,
  options: {
    region?: string | undefined;
    profile?: string | undefined;
    fromCfnStack?: string | boolean;
  }
): Promise<string> {
  return resolvePlaceholderAccount(arn, options.region, options.profile, isCfnFlagPresent(options));
}
export { resolveTaskRoleArnForOptions as resolveTaskRoleArnForOptionsForTest };

/**
 * Assume `roleArn` and return temp credentials.
 */
async function assumeTaskRole(
  roleArn: string,
  region: string | undefined,
  profile: string | undefined,
  emulateRoleVia: string | undefined,
  roleFlag = '--assume-role'
): Promise<{ accessKeyId: string; secretAccessKey: string; sessionToken: string }> {
  return assumeRoleCredentials({
    roleArn,
    region,
    profile,
    sessionNameSuffix: 'run-task',
    emulateRoleVia,
    roleFlag,
  });
}
/** @internal — test-only: the task-role assume a refused AssumeRole falls back from. */
export { assumeTaskRole as assumeTaskRoleForTest };

/**
 * Build the substitution context the ECS task resolver consumes.
 * Returns `undefined` when no container's `Image` field needs
 * substitution — the resolver behaves as before in that case.
 */
export async function buildEcsImageResolutionContext(
  candidate: StackInfo | undefined,
  stateProvider: LocalStateProvider | undefined,
  options: LocalRunTaskOptions,
  /**
   * AWS Emulator mixed mode: the provider for one workload, so a container
   * whose own `--env-vars` section routes other services reads its own names
   * (#905). Omitted, every container reads `stateProvider`'s.
   */
  stateProviderFor?: StateProviderForWorkload,
  /** The command's target: only its task definition's attributes are read back (#1063). */
  target?: string
): Promise<EcsImageResolutionContext | undefined> {
  const logger = getLogger();
  if (!candidate) return undefined;

  const needs = detectEcsImageResolutionNeeds(candidate);
  // The bare `--assume-role` reads the task role's deployed ARN from the
  // state record (go-to-k/cdkd#6223); no other path reads the task role.
  const roleRecordUsable = !taskRoleRecordIsEmulatorSide();
  const wantsStateForTaskRole =
    !!stateProvider && needs.needsTaskRoleState && isBareAssumeRole(options) && roleRecordUsable;
  if (
    !needs.needsPseudoParameters &&
    !needs.needsStateResources &&
    !needs.needsEnvOrSecretSubstitution &&
    !wantsStateForTaskRole
  ) {
    return undefined;
  }

  const ctx: EcsImageResolutionContext = {};
  if (!roleRecordUsable) ctx.ignoreStateForRoles = true;

  const wantsPseudoForEnvOrSecret = !!stateProvider && needs.needsEnvOrSecretSubstitution;
  if (needs.needsPseudoParameters || wantsPseudoForEnvOrSecret) {
    const region =
      options.region ??
      namedEnvAwsRegion() ??
      process.env['AWS_DEFAULT_REGION'] ??
      regionOrAmbientDefault(candidate.region);
    if (!region) {
      logger.warn(
        `Resolver references \${AWS::Region} but ${getEmbedConfig().binaryName} could not determine the target region. ` +
          'Pass --region, set AWS_REGION, or declare env.region on the CDK stack.'
      );
    }
    let accountId: string | undefined;
    try {
      accountId = await resolveCallerAccountId(region, options.profile, isCfnFlagPresent(options));
    } catch (err) {
      // Issue #570: never interpolate the SDK error's `message` into this
      // default-level line -- see `describeAwsFailureForWarn` in
      // `src/local/credential-error.ts` for which half of it prints here and
      // which is withheld to `debug`.
      logger.warn(
        `Resolver needs \${AWS::AccountId} but STS GetCallerIdentity failed: ${describeAwsFailureForWarn(err, 'STS GetCallerIdentity')}. ` +
          'Substitution will be skipped; affected env / secret entries will be dropped with per-key warnings.'
      );
    }
    const partitionAndSuffix = region ? derivePartitionAndUrlSuffix(region) : undefined;
    ctx.pseudoParameters = {
      ...(accountId !== undefined && { accountId }),
      ...(region !== undefined && { region }),
      ...(partitionAndSuffix && {
        partition: partitionAndSuffix.partition,
        urlSuffix: partitionAndSuffix.urlSuffix,
      }),
      // The owning stack's deployed name (issue #979).
      ...deployedStackNamePseudo(options, candidate.stackName),
    };
  }

  const wantsState =
    needs.needsStateResources || needs.needsEnvOrSecretSubstitution || wantsStateForTaskRole;
  if (stateProvider && wantsState) {
    const loaded = await stateProvider.load(candidate.stackName, candidate.region);
    if (loaded) {
      // `Fn::GetAtt`s the record did not capture, read back for the values the
      // containers substitute (go-to-k/cdk-local#1063).
      ctx.stateResources = needs.needsEnvOrSecretSubstitution
        ? await prefetchEcsStateAttributes(
            stateProvider,
            loaded.resources,
            candidate,
            sharedEcsPrefetchScope(candidate, target)
          )
        : loaded.resources;
      ctx.stateRegion = loaded.region;
      if (loaded.realSideLogicalIds !== undefined) {
        ctx.stateRealSideLogicalIds = loaded.realSideLogicalIds;
      }
      // Mixed mode with real AWS unread: the record's "real-aws" roles are the
      // emulator's, never to be assumed in real AWS (go-to-k/cdkd#6223).
      if (loaded.realSideUnread) {
        ctx.ignoreStateForRoles = true;
        ctx.roleRecordRealSideUnread = true;
      }
    } else {
      // load() returned undefined — capture the provider's failure
      // detail so the resolver's "needs deployed state" error reports
      // what AWS actually said instead of telling the user to re-pass
      // a flag they already passed.
      const loadError = stateProvider.getLastLoadError?.();
      if (loadError) ctx.stateLoadFailureMessage = loadError;
    }
    // Resolve SSM-backed template parameters
    // (`AWS::SSM::Parameter::Value<String>`) so a `Ref` to such a
    // parameter in a container Environment / Secrets entry resolves to
    // its SSM value instead of being warn-and-dropped (issue #94). Only
    // the CFn provider implements this; gated on env/secret substitution
    // being needed so image-only resolutions skip the SSM round-trip.
    if (needs.needsEnvOrSecretSubstitution && stateProvider.resolveTemplateSsmParameters) {
      const ssmParameters = await stateProvider.resolveTemplateSsmParameters(candidate.template);
      if (Object.keys(ssmParameters.values).length > 0) ctx.stateParameters = ssmParameters.values;
      // Flag decrypted SecureString parameters so the consuming container
      // env keys are kept off the `docker run` argv (issue #99).
      if (ssmParameters.secureStringLogicalIds.length > 0) {
        ctx.stateSensitiveParameters = ssmParameters.secureStringLogicalIds;
      }
    }
    if (needs.needsEnvOrSecretSubstitution && stateProviderFor) {
      await loadMixedModeContainerStates(
        ctx,
        candidate,
        stateProviderFor,
        ecsTargetTaskDefinitions(target, candidate)
      );
    }
  } else if (!stateProvider && needs.needsStateResources) {
    // Issue #847 — `--image-override` can replace a same-stack ECR image, so
    // the WARN is noise when one is passed; an uncovered image still fails
    // with the full remedy (`assertEcsTaskImagesResolvable`).
    if (!options.imageOverride?.length) {
      logger.warn(
        'Container Image references a same-stack AWS::ECR::Repository. Pass a state-source flag ' +
          '(e.g. --from-cfn-stack or a host-provided extension) to substitute the deployed repository URI, ' +
          'or --image-override to build it from a local Dockerfile. ' +
          'Otherwise the resolver will surface its existing error.'
      );
    }
  } else if (!stateProvider && needs.needsEnvOrSecretSubstitution) {
    logger.warn(
      'Container Environment / Secrets / Command entries contain CloudFormation intrinsics (Ref / Fn::GetAtt / Fn::Sub / Fn::Join). ' +
        'Pass a state-source flag (e.g. --from-cfn-stack or a host-provided extension) to substitute them against deployed state. ' +
        'Without a state source the Environment / Secrets entries are dropped (per-key warnings will follow), ' +
        'and an intrinsic Command / EntryPoint / HealthCheck.Command element refuses the run.'
    );
  }

  return ctx;
}

/**
 * The stack whose state feeds the state source, chosen by the SAME rule
 * `resolveEcsTaskTarget` resolves the task with (`candidateTargetStack`), so a
 * Stage stack's target never names the Stage id here while the resolver finds
 * the task — that ran the task with no state source, silently.
 */
function pickCandidateStack(target: string, stacks: StackInfo[]): StackInfo | undefined {
  // Parsed HERE, from the one target string: a `parsed` that disagreed with
  // `target` would silently drop to the first-segment match.
  return candidateTargetStack(parseEcsTarget(target), target, stacks);
}

async function resolveCallerAccountId(
  region: string | undefined,
  profile: string | undefined,
  readFromCfnStack: boolean
): Promise<string | undefined> {
  const { STSClient, GetCallerIdentityCommand } = await import('@aws-sdk/client-sts');
  // Thread `--profile` so the resolved account is the profile's account
  // (e.g. the deployed account behind `--from-cfn-stack`), not whatever
  // the default credential chain points at. Under `workloadIdentity: 'caller'`
  // with a `--role-arn`, the account follows where the stack was read: the
  // caller under `--from-cfn-stack`, else the role (the DEPLOY account). Without this, the
  // `${AWS::AccountId}` substitution that builds same-stack ECR image
  // URIs picks the wrong account and the subsequent `docker pull` 404s.
  const sts = new STSClient(accountLookupStsClientConfig({ region, profile, readFromCfnStack }));
  try {
    const identity = await sts.send(new GetCallerIdentityCommand({}));
    return identity.Account;
  } finally {
    sts.destroy();
  }
}

/**
 * Read the `--env-vars` JSON file using the same SAM-style shape as
 * `cdkl invoke --env-vars`: top-level keys are container names, with
 * `Parameters` reserved for global entries.
 */
function readEnvOverridesFile(
  filePath: string | undefined
): Record<string, Record<string, string | null> | undefined> | undefined {
  if (!filePath) return undefined;
  let raw: string;
  try {
    raw = readEnvVarsFileText(filePath);
  } catch (err) {
    throw new Error(
      `Failed to read --env-vars file '${filePath}': ${err instanceof Error ? err.message : String(err)}`
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Failed to parse --env-vars file '${filePath}' as JSON: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`--env-vars file '${filePath}' must contain a JSON object at the top level.`);
  }
  return parsed as Record<string, Record<string, string | null> | undefined>;
}

/**
 * Pick the credentials forwarded to the AWS-published
 * `amazon-ecs-local-container-endpoints` sidecar. Precedence:
 *   1. `--assume-task-role <arn>` (or bare `--assume-task-role` against
 *      a resolvable `TaskRoleArn`) → STS-assumed temp creds. Highest
 *      priority — when the user opted in to IAM emulation, those creds
 *      drive the sidecar regardless of `--profile`.
 *   2. `--profile <p>` → resolved via {@link resolveProfileCredentials}
 *      (the SDK's default credential provider chain — SSO / IAM
 *      Identity Center / fromIni / role-assumption). NEW in this PR.
 *   3. Neither set → the host's default credential chain
 *      (`AWS_PROFILE`, the shared files, SSO — go-to-k/cdkd#6129);
 *      `undefined` when it finds nothing, and the user containers then
 *      get no credentials.
 *
 * Without a task role the containers get 2 and 3 from a mounted file or
 * their env, not the sidecar ({@link containerCredentialDelivery}).
 *
 * Under `--aws-emulator` the endpoint's credentials replace all three, except
 * that a task role the emulator's STS issued is served as it is
 * (go-to-k/cdk-local#951).
 *
 * Extracted as an exported helper so a unit test can exercise every
 * branch without having to mock the full Synth + Docker + AWS pipeline
 * (the strategy used for the Lambda container path).
 */
export async function resolveSidecarCredentials(
  options: { profile?: string },
  assumedCredentials:
    | { accessKeyId: string; secretAccessKey: string; sessionToken?: string }
    | undefined
): Promise<{ accessKeyId: string; secretAccessKey: string; sessionToken?: string } | undefined> {
  const wiring = getActiveWorkloadAwsWiring();
  // `--assume-task-role` under `--aws-emulator` (go-to-k/cdk-local#951): a
  // task role the emulator's STS issued is served in place of its keys, so
  // the containers run as the role there. Any other credential is not.
  if (wiring?.mode === 'emulator') {
    return emulatorIssuedCredentials(assumedCredentials) ?? wiring.emulatorCredentials;
  }
  if (assumedCredentials) return assumedCredentials;
  if (options.profile) return resolveProfileCredentials(options.profile);
  return resolveHostDefaultCredentials();
}

/**
 * How the credentials {@link resolveSidecarCredentials} picked reach the task
 * containers when no task role is assumed, or `undefined` for not at all.
 * Only a task role is advertised through the sidecar
 * (`AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`, which SDKs resolve against the
 * fixed 169.254.170.2), and a run without one leaves 169.254.170.0/24 to role
 * runs (issue #850). So:
 *
 * - `'profile-file'` — `--profile <p>`: a mounted shared credentials file
 *   under `[<p>]`, so handler code calling `fromIni({ profile })` resolves too.
 * - `'env'` — no flag: the host's default chain as `AWS_*` env (issue #883),
 *   as for a Lambda container. Nothing is written to disk, so a `--detach`
 *   run leaves no credentials behind.
 *
 * `undefined` when a role was assumed (its credentials reach the containers
 * through the sidecar; a file or env keys would win over them in the SDK
 * chain), under `--aws-emulator` full mode (the emulator's credentials ride
 * the container env), or when nothing was resolved.
 */
export function containerCredentialDelivery(
  options: { profile?: string },
  sidecarCredentials: { accessKeyId: string } | undefined,
  assumedCredentials: { accessKeyId: string } | undefined
): 'profile-file' | 'env' | undefined {
  if (!sidecarCredentials || assumedCredentials) return undefined;
  if (getActiveWorkloadAwsWiring()?.mode === 'emulator') return undefined;
  return options.profile ? 'profile-file' : 'env';
}

export function createLocalRunTaskCommand(opts: CreateLocalRunTaskCommandOptions = {}): Command {
  setEmbedConfig(opts.embedConfig);
  const cmd = new Command('run-task')
    .description(
      'Run an AWS::ECS::TaskDefinition locally — pulls/builds images, sets up a per-task docker network ' +
        'with the AWS-published metadata-endpoints sidecar, and starts every container in dependsOn order. ' +
        'Target accepts a CDK display path (MyStack/MyService/TaskDef) or stack-qualified logical ID ' +
        '(MyStack:MyServiceTaskDefXYZ1234). Single-stack apps may omit the stack prefix. ' +
        'Omit <target> in an interactive terminal to pick the task definition from a list.'
    )
    .argument(
      '[target]',
      'CDK display path or stack-qualified logical ID of the AWS::ECS::TaskDefinition to run (omit to pick interactively in a TTY)'
    )
    .action(
      withErrorHandling(async (target: string | undefined, options: LocalRunTaskOptions) => {
        await localRunTaskCommand(target, options, opts.extraStateProviders);
      })
    );

  addRunTaskSpecificOptions(cmd);
  [...commonOptions(), ...appOptions(), ...contextOptions].forEach((opt) => cmd.addOption(opt));
  cmd.addOption(regionOption);
  return cmd;
}

/**
 * Register the option block that `cdkl run-task` adds on top of the shared
 * common / app / context option helpers. Shared between `cdkl run-task` and
 * any host CLI (e.g. cdkd's `local run-task`) that wraps the single-task
 * ECS local runner, so adding or renaming a `run-task`-only flag here
 * propagates to every embedder without duplicate `.addOption(...)` blocks.
 *
 * Calling order only affects `--help` presentation (Commander parses
 * insertion-order-independent). The host-CLI convention is host-specific
 * options first, then this helper, then the shared common / app / context
 * options — host flags / run-task flags / common flags grouped in three
 * `--help` clusters. Chainable: returns `cmd`.
 *
 * NOTE: `run-task` does NOT compose with {@link addCommonEcsServiceOptions}
 * even though many flags overlap. The two ECS surfaces (single-task vs
 * multi-replica service) have intentionally divergent defaults
 * (`run-task` has no `--max-tasks` / `--restart-policy`; `start-service`
 * / `start-alb` have no `--host-port` / `--keep-running` / `--detach`),
 * and folding `run-task` into the service common block would mutate the
 * surface non-trivially. Each command keeps its own helper.
 */
/** The outcome of {@link resolveRunTaskImageOverride}. */
export interface RunTaskImageOverrideResult {
  /**
   * The per-container override map to thread into `runEcsTask` as
   * `imageOverrideByContainer` — present only when an override image was
   * built. Keyed by the representative (essential) container's name.
   */
  imageOverrideByContainer?: Map<string, string>;
  /**
   * True when the representative image is a deployed-registry pin that NO
   * override covered, so the caller WARNs that local source edits will not
   * take effect (the run pulls the pinned image as before).
   */
  pinnedUncovered?: boolean;
}

/**
 * Issue #659 — the names `cdkl run-task --image-override <key>=<dockerfile>`
 * accepts for the task besides the target string itself: the task
 * definition's logical id, its stack-qualified `Stack:LogicalId`, and its
 * construct id (the last meaningful `aws:cdk:path` segment).
 */
function runTaskOverrideKeyAliases(task: ResolvedEcsTask): string[] {
  const id = task.taskDefinitionLogicalId;
  const out = new Set<string>([
    id,
    `${task.stack.stackName}:${id}`,
    deriveServiceDisplayName(
      undefined,
      id,
      task.resource.Metadata as Record<string, unknown> | undefined
    ),
  ]);
  out.delete('');
  return [...out];
}

/**
 * Resolve + build a `--image-override` for `cdkl run-task` (issue #388).
 *
 * A pinned (deployed-registry) task-def container image does not pick up local
 * source edits; this rebuilds it from a supplied Dockerfile and returns the
 * per-container override map threaded into `runEcsTask`. Mirrors the
 * `start-service` / `start-alb` override path — the engine primitives
 * (`parseImageOverrideFlags` / `resolveImageOverrides` /
 * `enforceImageOverrideOrphans` / `runImageOverrideBuilds`) are shared — but
 * resolves against the already-resolved task instead of a service: a task
 * definition has exactly ONE override target (its representative container),
 * so the picker / boot-prompt forms map to that single target.
 *
 * The representative container is the first essential one (or the first
 * container when none is marked essential). It is pinned when its image kind is
 * not `cdk-asset`. A short-circuit returns early when nothing is pinned AND no
 * override flag was passed, so the common local-asset run pays nothing. Throws
 * (clean user error) when `--strict-overrides` is set and the pinned image
 * stays uncovered, or when a per-service build-input flag is orphaned
 * (`enforceImageOverrideOrphans`). Exported for unit testing.
 */
export async function resolveRunTaskImageOverride(
  args: RunTaskImageOverrideArgs
): Promise<RunTaskImageOverrideResult> {
  return buildRunTaskImageOverride(await selectRunTaskImageOverride(args));
}

/** The arguments of {@link resolveRunTaskImageOverride}. */
export interface RunTaskImageOverrideArgs {
  task: ResolvedEcsTask;
  target: string;
  options: Pick<
    LocalRunTaskOptions,
    | 'imageOverride'
    | 'imageBuildArg'
    | 'imageBuildSecret'
    | 'imageTarget'
    | 'imageContext'
    | 'interactiveOverrides'
    | 'strictOverrides'
    | 'platform'
  >;
  cwd?: string;
}

/**
 * The override decisions {@link selectRunTaskImageOverride} made, before any
 * build: either a final result, or the mappings
 * {@link buildRunTaskImageOverride} builds.
 */
export type RunTaskImageOverrideSelection =
  | { result: RunTaskImageOverrideResult }
  | {
      args: RunTaskImageOverrideArgs;
      overrides: Awaited<ReturnType<typeof resolveImageOverrides>>;
      pinned: boolean;
      uncovered: string[];
    };

/**
 * The selection half of {@link resolveRunTaskImageOverride}: flag parsing, the
 * boot prompt, the orphan check, the image refusal and `--strict-overrides`.
 * It builds nothing and needs no credential, so the command runs it right
 * after resolving the task (go-to-k/cdkd#8418) and builds later.
 */
export async function selectRunTaskImageOverride(
  args: RunTaskImageOverrideArgs
): Promise<RunTaskImageOverrideSelection> {
  const { task, target, options, cwd } = args;
  const essential = task.containers.find((c) => c.essential) ?? task.containers[0];
  const pinned = essential !== undefined && essential.image.kind !== 'cdk-asset';
  const pinnedTargets = pinned ? [target] : [];
  const pinnedLabels = new Map<string, string>();
  if (pinned) pinnedLabels.set(target, `${task.stack.stackName}/${task.taskDefinitionLogicalId}`);

  // Issue #659 — the explicit `<key>=<dockerfile>` form also accepts the task
  // definition's logical id (bare or stack-qualified) and its construct id, not
  // only the exact target string typed on the command line.
  const pinnedAliases = new Map<string, string[]>();
  if (pinned) pinnedAliases.set(target, runTaskOverrideKeyAliases(task));
  const rawFlags = canonicalizeImageOverrideKeys(
    parseImageOverrideFlags({
      ...(options.imageOverride && { imageOverride: options.imageOverride }),
      ...(options.imageBuildArg && { imageBuildArg: options.imageBuildArg }),
      ...(options.imageBuildSecret && { imageBuildSecret: options.imageBuildSecret }),
      ...(options.imageTarget && { imageTarget: options.imageTarget }),
      ...(options.imageContext && { imageContext: options.imageContext }),
    }),
    pinnedAliases,
    [target]
  );

  // Nothing pinned to prompt about AND no override flag => no-op. Per-service
  // build-input flags are NOT eligible for short-circuit so the orphan
  // validator still surfaces a typo'd / forgotten `--image-override`.
  if (
    pinnedTargets.length === 0 &&
    rawFlags.explicit.size === 0 &&
    rawFlags.pickerPaths.length === 0 &&
    rawFlags.perService.size === 0
  ) {
    // go-to-k/cdkd#8418 — nothing can cover any image.
    assertEcsTaskImagesResolvable(task);
    return { result: {} };
  }

  const overrides = await resolveImageOverrides({
    rawFlags,
    pinnedTargets,
    pinnedLabels,
    interactiveBootPrompt: true,
    noInteractive: options.interactiveOverrides === false,
    ...(cwd !== undefined ? { cwd } : {}),
  });
  enforceImageOverrideOrphans(rawFlags, overrides);

  // go-to-k/cdkd#8418 — an image that cannot be resolved and that no
  // override replaces refuses with its own message here, before
  // `--strict-overrides` would replace it with the generic one and before any
  // build runs.
  assertEcsTaskImagesResolvable(
    task,
    new Set(overrides.has(target) && essential !== undefined ? [essential.name] : [])
  );

  const uncovered = pinnedTargets.filter((t) => !overrides.has(t));
  if (options.strictOverrides === true && uncovered.length > 0) {
    throw new Error(
      '--strict-overrides set, but the task definition image is pinned to a deployed registry and ' +
        'no --image-override covered it. Pass --image-override <dockerfile> to rebuild it from local ' +
        'source, or drop --strict-overrides / --from-cfn-stack to run the pinned image as-is.'
    );
  }

  if (overrides.size === 0) return { result: { pinnedUncovered: pinned } };
  return { args, overrides, pinned, uncovered };
}

/** The build half of {@link resolveRunTaskImageOverride}. */
export async function buildRunTaskImageOverride(
  selection: RunTaskImageOverrideSelection
): Promise<RunTaskImageOverrideResult> {
  if ('result' in selection) return selection.result;
  const { args, overrides, pinned, uncovered } = selection;
  const { task, target, options } = args;
  const essential = task.containers.find((c) => c.essential) ?? task.containers[0];
  // #1038 — build for the platform the task runs as.
  const tags = await runImageOverrideBuilds(
    overrides,
    new Map([[target, resolveEcsTaskPlatform(task, options.platform)]])
  );
  const tag = tags.get(target);
  if (tag !== undefined && essential !== undefined) {
    return { imageOverrideByContainer: new Map([[essential.name, tag]]) };
  }
  // Defensive: overrides built but none covered THIS target — reachable only
  // when every resolved override is for a different (mistyped) explicit key, so
  // the actual target stays uncovered. Report it as such so the caller WARNs.
  return { pinnedUncovered: pinned && uncovered.length > 0 };
}

export function addRunTaskSpecificOptions(cmd: Command): Command {
  addAwsEndpointOptions(cmd);
  cmd
    // Issue #249 / C12 — `--cluster` default sourced from the shared
    // helper so the embed-prefix default is defined exactly once.
    .addOption(ecsClusterOption())
    .addOption(
      new Option(
        '--env-vars <file>',
        'JSON env-var overrides (SAM-compatible: {"ContainerName":{"KEY":"VALUE"}, "Parameters":{}})'
      )
    )
    .addOption(
      new Option(
        '--container-host <ip>',
        'Host IP to bind published container ports to. Must be a numeric IP (Docker rejects hostnames here)'
      ).default('127.0.0.1')
    )
    .addOption(
      new Option(
        '--host-port <containerPort=hostPort>',
        'Publish a container port on a specific host port (e.g. 80=8080); repeatable. ' +
          'Default: host port == container port. Use this on macOS to map a privileged ' +
          'container port (< 1024) to a non-privileged host port and avoid the Docker ' +
          'Desktop admin-password prompt.'
      ).argParser(collectRepeated)
    );
  // Issue #249 / C6 — `--assume-task-role` plus its `--assume-role`
  // cross-command alias, both routed through `resolveEcsAssumeRoleOption`.
  addEcsAssumeRoleOptions(cmd);
  cmd
    .addOption(
      new Option('--no-pull', 'Skip docker pull for every container image and the metadata sidecar')
    )
    .addOption(
      new Option(
        '--no-build',
        'Skip docker build on every CDK-asset container (use the previously-built tag). ' +
          'Requires the deterministic tag to already be in the local registry; errors with an ' +
          'actionable message when missing. No-op for ECR-pull / public-registry containers. ' +
          'Compatible with --no-pull.'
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
        '--platform <platform>',
        'Force docker --platform (linux/amd64 or linux/arm64). Default: inferred from task RuntimePlatform.CpuArchitecture'
      )
    )
    .addOption(
      new Option(
        '--keep-running',
        "Don't docker rm -f the user containers on task exit (network + sidecar are still torn down). " +
          'Use when you want to docker exec into a stopped container for post-mortems.'
      ).default(false)
    )
    .addOption(
      new Option(
        '--detach',
        'Start the containers in the background and exit (skip log streaming + auto teardown). ' +
          'Useful in CI smoke tests; caller manages container lifecycle.'
      ).default(false)
    )
    .addOption(
      new Option(
        '--from-cfn-stack [cfn-stack-name]',
        'Read a deployed CloudFormation stack via ListStackResources and substitute Ref / Fn::ImportValue ' +
          'in container env vars / secrets / image URIs with the deployed physical IDs / exports. ' +
          'Use for CDK apps deployed via the upstream CDK CLI (`cdk deploy`). ' +
          `Bare form uses the ${getEmbedConfig().binaryName} stack name; pass an explicit value when the CFn stack name differs. ` +
          'Fn::GetAtt in container env vars / secrets / Command elements is read from the deployed resource through Cloud Control ' +
          '(cloudformation:GetResource + DescribeType, plus the service read permission); one that cannot be read is warn-and-dropped with the cause.'
      )
    )
    .addOption(
      new Option(
        '--stack-region <region>',
        'Region of the state record to read. Used with --from-cfn-stack as the CFn client region.'
      )
    );
  // Issue #388 — the `--image-override` flag family (shared with
  // `start-service` / `start-alb`). Lets a pinned (deployed-registry) task-def
  // container image be rebuilt from a local Dockerfile while `--from-cfn-stack`
  // still reaches real AWS state for env / secrets.
  addImageOverrideOptions(cmd);
  return cmd;
}

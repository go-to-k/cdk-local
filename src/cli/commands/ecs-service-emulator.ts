import { readEnvVarsFileText } from '../../local/env-resolver.js';
import { AmbiguousEmulatorStateError } from '../../local/emulator-state-source.js';
import { resolveEcsTaskPlatform } from '../../local/ecs-task-platform.js';
import {
  addAwsEndpointOptions,
  collectRepeated,
  emulateRoleViaOption,
  isRoleFlagRequested,
  warnIfEmulateRoleViaUnused,
} from '../options.js';
import { Command, InvalidArgumentError, Option } from 'commander';
import {
  appOptions,
  commonOptions,
  contextOptions,
  regionOption,
  parseContextOptions,
} from '../options.js';
import { getLogger } from '../../utils/logger.js';
import { describeAwsFailureForWarn, flattenToOneLine } from '../../local/credential-error.js';
import { displayUntrustedValue } from '../../utils/assembly-path.js';
import {
  STACK_REF_MAX_CODE_POINTS,
  displayIdent,
  displayStackName,
} from '../../utils/ident-display.js';
import { applyRoleArnIfSet, assumeRoleCredentials } from '../../utils/role-arn.js';
import { CdkLocalError, LocalStartServiceError } from '../../utils/error-handler.js';
import { resolveMultiTarget } from '../../local/target-picker.js';
import type { TargetEntry } from '../../local/target-lister.js';
import { singleFlight } from '../../utils/single-flight.js';
import { createShutdownSignalHandler } from '../../utils/shutdown-signal.js';
import {
  Synthesizer,
  type CdkAppSynthesizer,
  type SynthesisOptions,
} from '../../synthesis/synthesizer.js';
import { withNestedStacks } from '../../synthesis/nested-stacks.js';
import { resolveApp, resolveWatchConfig } from '../config-loader.js';
import { ensureDockerAvailable } from '../../local/docker-runner.js';
import { resolveHostGatewayExtraHosts } from '../../local/docker-version.js';
import { createFileWatcher, type FileWatcher } from '../../local/file-watcher.js';
import { createReloadQueue, stopWatchReloads, type ReloadQueue } from '../../local/reload-queue.js';
import { resolveProfileCredentials, createWatchPredicates } from './local-start-api.js';
import {
  activateWorkloadAwsWiring,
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
  fillTaskRolePlaceholders,
  hasTaskRolePlaceholder,
  parseEcsTarget,
  type EcsImageResolutionContext,
  type ResolvedEcsTask,
  ecsTargetTaskDefinitions,
  prefetchEcsStateAttributes,
  type EcsPrefetchScope,
} from '../../local/ecs-task-resolver.js';
import { resolveEcsServiceTarget } from '../../local/ecs-service-resolver.js';
import {
  createServiceRunState,
  DEFAULT_SHADOW_READY_TIMEOUT_MS,
  rollServiceReplica,
  setShadowReadyTimeoutMs,
  softReloadReplica,
  startEcsService,
  type ServiceController,
  type ServiceDiscoveryContext,
  type ServiceRunnerOptions,
  type ServiceRunState,
} from '../../local/ecs-service-runner.js';
import type { ResolvedEcsService } from '../../local/ecs-service-resolver.js';
import {
  classifySourceChange,
  promoteSoftReloadOnPlatformChange,
  type ReloadAssetContext,
  type ReloadVerdict,
} from '../../local/source-change-classifier.js';
import { AssetManifestLoader } from '../../assets/asset-manifest-loader.js';
import path from 'node:path';
import type { StackInfo } from '../../synthesis/assembly-reader.js';
import {
  cleanupEcsRun,
  parseHostPortOverrides,
  type RunEcsTaskOptions,
} from '../../local/ecs-task-runner.js';
import { candidateTargetStack } from '../stack-matcher.js';
import {
  createLocalStateProvider,
  groupWorkloadsRoutedApart,
  hostStateSourceFields,
  rejectExplicitCfnStackWithMultipleStacks,
  resolveCfnFallbackRegion,
  UNNAMED_WORKLOAD,
  type ExtraStateProviders,
  isCfnFlagPresent,
  isStateSourceActive,
  deployedStackNamePseudo,
} from './local-state-source.js';
import { isAwsServiceRoutedToEmulator, type AwsEmulatorWorkload } from '../../utils/aws-proxy.js';
import {
  derivePseudoParametersFromRegion,
  type ContainerStateContext,
} from '../../local/intrinsic-image.js';
import { getEmbedConfig } from '../../local/embed-config.js';
import type { LocalStateProvider } from '../../local/local-state-provider.js';
import { CloudMapRegistry } from '../../local/cloud-map-registry.js';
import { buildCloudMapIndex, type CloudMapIndex } from '../../local/cloud-map-resolver.js';
import {
  createSharedSvcNetwork,
  destroyTaskNetwork,
  serveTaskRoleFromSharedSidecar,
  type TaskNetwork,
} from '../../local/ecs-network.js';
import { FrontDoorEndpointPool } from '../../local/front-door-pool.js';
import {
  startFrontDoorServer,
  type FrontDoorDispatchTarget,
  type FrontDoorRuleConditionSummary,
  type FrontDoorRuleSummary,
  type StartedFrontDoorServer,
  type RouteAction,
  type WeightedForwardTarget,
} from '../../local/front-door-server.js';
import {
  matchAlbPathRule,
  type AlbHttpHeaderCondition,
  type AlbPathRule,
  type AlbQueryStringCondition,
  type AlbRequestMatch,
} from '../../local/alb-path-matcher.js';
import {
  resolveFrontDoorTlsMaterials,
  type FrontDoorTlsMaterials,
} from '../../local/front-door-tls.js';
import {
  outputAssetBound,
  watchManifestDir,
  type ResolvedLambda,
} from '../../local/lambda-resolver.js';
import { resolveAssetSourcePath } from '../../assets/asset-source-path.js';
import {
  createFrontDoorLambdaRunner,
  type FrontDoorLambdaRunner,
} from '../../local/front-door-lambda-runner.js';
import {
  resolveLambdaContainerEnv,
  type LambdaContainerEnvOptions,
  type LambdaContainerEnvResult,
} from './local-invoke.js';
import {
  pendingAuthGuardStackNames,
  resolveFrontDoorAuthGuardIntrinsics,
  describeUnvalidatedSessionCookieGuards,
  type AuthGuardStateContext,
  type FrontDoorAuthGuard,
} from '../../local/elb-front-door-resolver.js';
import { buildAuthCheck } from '../../local/front-door-auth.js';
import { pathAuthVariants } from '../../utils/path-variants.js';
import { createJwksCache, type WarnedAt } from '../../local/cognito-jwt.js';
import { isLocalCdkAssetImage, listPinnedTargets } from '../../local/image-pin-detector.js';
import { formatAuthority } from '../../utils/url-authority.js';
import { namedEnvAwsRegion, regionOrAmbientDefault } from '../../utils/ambient-default-region.js';
import {
  enforceImageOverrideOrphans,
  parseImageOverrideFlags,
  canonicalizeImageOverrideKeys,
  resolveImageOverrides,
  runImageOverrideBuilds,
  type ImageOverrideMap,
} from '../../local/image-override-engine.js';

export interface EcsServiceEmulatorOptions {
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
  assumeTaskRole?: string | boolean;
  assumeRole?: string | boolean;
  emulateRoleVia?: string;
  pull: boolean;
  build: boolean;
  ecrRoleArn?: string;
  hostPort?: string[];
  lbPort?: string[];
  assumeHost?: string[];
  tls?: boolean;
  tlsCert?: string;
  tlsKey?: string;
  verifyAuth?: boolean;
  bearerToken?: string;
  platform?: string;
  maxTasks: number;
  restartPolicy: 'on-failure' | 'always' | 'none';
  fromCfnStack?: string | boolean;
  stackRegion?: string;
  watch?: boolean;
  logs?: boolean;
  imageOverride?: string[];
  imageBuildArg?: string[];
  imageBuildSecret?: string[];
  imageTarget?: string[];
  imageContext?: string[];
  interactiveOverrides?: boolean;
  strictOverrides?: boolean;
  shadowReadyTimeout?: number;
  [key: string]: unknown;
}

export interface ServiceBoot {
  target: string;
}

export type PlannedForwardTarget = PlannedEcsForwardTarget | PlannedLambdaForwardTarget;

export interface PlannedEcsForwardTarget {
  kind: 'ecs';
  serviceTarget: string;
  targetContainerName: string;
  targetContainerPort: number;
  weight: number;
}

export interface PlannedLambdaForwardTarget {
  kind: 'lambda';
  lambda: ResolvedLambda;
  targetGroupArn: string;
  multiValueHeaders: boolean;
  weight: number;
}

export interface PlannedForwardAction {
  kind: 'forward';
  targets: PlannedForwardTarget[];
}

export interface PlannedRedirectAction {
  kind: 'redirect';
  statusCode: 301 | 302;
  protocol?: string;
  host?: string;
  port?: string;
  path?: string;
  query?: string;
}

export interface PlannedFixedResponseAction {
  kind: 'fixed-response';
  statusCode: number;
  contentType?: string;
  messageBody?: string;
}

export type PlannedAction =
  | PlannedForwardAction
  | PlannedRedirectAction
  | PlannedFixedResponseAction;

export interface PlannedFrontDoorListener {
  listenerPort: number;
  hostPort: number;
  protocol: 'HTTP' | 'HTTPS';
  defaultAction?: PlannedAction;
  defaultAuthGuard?: FrontDoorAuthGuard;
  assumeHost?: string;
  rules: Array<{
    priority: number;
    pathPatterns: string[];
    hostPatterns: string[];
    httpHeaderConditions: AlbHttpHeaderCondition[];
    httpRequestMethods: string[];
    queryStringConditions: AlbQueryStringCondition[];
    sourceIpCidrs: string[];
    action: PlannedAction;
    authGuard?: FrontDoorAuthGuard;
  }>;
}

export interface FrontDoorPlan {
  listeners: PlannedFrontDoorListener[];
}

type FrontDoorServicePools = Array<{
  pool: FrontDoorEndpointPool;
  targetContainerName: string;
  targetContainerPort: number;
}>;

export interface EmulatorStrategy {
  pickEntries(stacks: StackInfo[]): TargetEntry[];
  pickerMessage: string;
  pickerNoun: string;
  onMissing(): CdkLocalError;
  resolveBoots(
    stacks: StackInfo[],
    chosenTargets: string[]
  ): { boots: ServiceBoot[]; frontDoor?: FrontDoorPlan; warnings: string[] };
  lbPortOverrides: Record<number, number>;
  suppressLoadBalancerWarning?: boolean;
  supportsWatch?: boolean;
}

export async function runEcsServiceEmulator(
  targets: string[],
  options: EcsServiceEmulatorOptions,
  strategy: EmulatorStrategy,
  extraStateProviders: ExtraStateProviders | undefined,
  hostSynthesizer?: CdkAppSynthesizer
): Promise<void> {
  const logger = getLogger();
  if (options.verbose) logger.setLevel('debug');

  const skipPull = options.pull === false;

  const resolvedShadowReadyTimeoutMs = resolveShadowReadyTimeoutMs(
    options,
    getEmbedConfig().envPrefix
  );
  setShadowReadyTimeoutMs(resolvedShadowReadyTimeoutMs);

  type PerTarget = {
    boot: ServiceBoot;
    runState: ServiceRunState;
    controller?: ServiceController;
  };
  let perTarget: PerTarget[] = [];

  let sigintHandler: (() => void) | undefined;
  let sigtermHandler: (() => void) | undefined;
  let sharedNetwork: TaskNetwork | undefined;
  let profileCredsFile: ProfileCredentialsFile | undefined;
  let frontDoorServers: StartedFrontDoorServer[] = [];
  let frontDoorByService = new Map<string, FrontDoorServicePools>();
  let frontDoorLambdaRunners: FrontDoorLambdaRunner[] = [];
  let watcher: FileWatcher | undefined;
  let reloadQueue: ReloadQueue | undefined;
  let sharedNetworkPending: Promise<TaskNetwork | undefined> | undefined;
  let signalled = false;
  // Set synchronously when cleanup begins; check it before any boot step that starts something.
  let stopping = false;
  const throwIfStopping = (): void => {
    if (stopping) throw new LocalStartServiceError('Shutting down: the boot is not continued.');
  };

  const cleanup = singleFlight(
    async (): Promise<void> => {
      stopping = true;
      // Order: close the watcher, cancel the pending reload, await the in-flight one, then tear
      // down services.
      await stopWatchReloads({
        watcher,
        queue: reloadQueue,
        onWatcherCloseError: (err) =>
          getLogger().warn(
            `watcher.close() failed: ${err instanceof Error ? err.message : String(err)}`
          ),
      });
      watcher = undefined;
      await Promise.allSettled(
        perTarget.map(async (pt) => {
          if (pt.controller) {
            await pt.controller.shutdown();
          } else {
            await Promise.allSettled(
              pt.runState.replicas
                .map((r) => r.inFlightBoot)
                .filter((p): p is Promise<void> => p !== undefined)
            );
            await Promise.allSettled(
              pt.runState.replicas.map((r) =>
                cleanupEcsRun(r.state, { keepRunning: false }).catch(() => undefined)
              )
            );
          }
        })
      );
      // Close front-door servers only after every replica is down.
      await Promise.allSettled(
        frontDoorServers.map((s) =>
          s
            .close()
            .catch((err) =>
              getLogger().warn(
                `front-door server teardown failed: ${err instanceof Error ? err.message : String(err)}`
              )
            )
        )
      );
      frontDoorServers = [];
      // Stop Lambda containers only after the front-door servers are closed.
      await Promise.allSettled(
        frontDoorLambdaRunners.map((r) =>
          r
            .stop()
            .catch((err) =>
              getLogger().warn(
                `front-door Lambda target teardown failed: ${err instanceof Error ? err.message : String(err)}`
              )
            )
        )
      );
      frontDoorLambdaRunners = [];
      // Read `sharedNetwork` only after the await: the boot may set it meanwhile.
      const pendingNetwork = await sharedNetworkPending;
      sharedNetwork ??= pendingNetwork;
      sharedNetworkPending = undefined;
      if (profileCredsFile) {
        try {
          await profileCredsFile.dispose();
        } catch (err) {
          getLogger().warn(
            `Failed to remove profile credentials tmpdir ${profileCredsFile.hostPath}: ${err instanceof Error ? err.message : String(err)}`
          );
        }
        profileCredsFile = undefined;
      }
      if (sharedNetwork) {
        try {
          await destroyTaskNetwork(sharedNetwork);
        } catch (err) {
          getLogger().warn(
            `shared service network teardown failed: ${err instanceof Error ? err.message : String(err)}`
          );
        }
        sharedNetwork = undefined;
      }
    },
    (err) =>
      getLogger().warn(
        `service cleanup failed: ${err instanceof Error ? err.message : String(err)}`
      )
  );

  try {
    // Arm before synth and the first container, so a signal at any point of the boot cleans up.
    const onSignal = createShutdownSignalHandler({
      cleanup: async () => {
        signalled = true;
        await cleanup();
      },
      stoppingMessage: () => 'Stopping service(s)...',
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
    const synthesizer: CdkAppSynthesizer = withNestedStacks(hostSynthesizer ?? new Synthesizer());
    const context = parseContextOptions(options.context);
    const synthOpts: SynthesisOptions = {
      app: appCmd,
      output: options.output,
      ...(options.region && { region: options.region }),
      ...(options.profile && { profile: options.profile }),
      ...(Object.keys(context).length > 0 && { context }),
    };
    const { stacks, checkSelectedStacks } = await synthesizer.synthesize(synthOpts);

    const resolvedTargets = await resolveMultiTarget(targets, {
      entries: strategy.pickEntries(stacks),
      message: strategy.pickerMessage,
      noun: strategy.pickerNoun,
      onMissing: () => strategy.onMissing(),
    });

    const { boots, frontDoor, warnings } = strategy.resolveBoots(stacks, resolvedTargets);
    for (const w of warnings) logger.warn(w);
    checkSelectedStacks?.(servedStackNames(stacks, resolvedTargets, boots));
    const hasFrontDoorListeners = !!frontDoor && frontDoor.listeners.length > 0;
    if (boots.length === 0 && !hasFrontDoorListeners) {
      throw new LocalStartServiceError(
        `No runnable target resolved from ${resolvedTargets.join(', ')}.`
      );
    }

    rejectExplicitCfnStackWithMultipleStacks(options, boots.length);
    const resolvedFrontDoor =
      frontDoor && options.verifyAuth !== false
        ? await resolveFrontDoorPlanAuthGuards(frontDoor, stacks, options, extraStateProviders)
        : frontDoor;
    if (resolvedFrontDoor && options.verifyAuth !== false) {
      for (const w of describeUnvalidatedSessionCookieGuards(resolvedFrontDoor.listeners)) {
        logger.warn(w);
      }
    }
    perTarget = boots.map((boot) => ({ boot, runState: createServiceRunState() }));

    // Select overrides before creating the sidecar, network or front-door, so a refused run
    // creates nothing.
    const imageOverrideSelection = await selectImageOverrides({
      perTarget: perTarget.map((pt) => pt.boot.target),
      stacks,
      options,
      extraStateProviders,
      logger,
    });
    throwIfStopping();

    const cloudMapIndexByStack = new Map<string, CloudMapIndex>();
    for (const stack of stacks) {
      const index = buildCloudMapIndex(stack);
      cloudMapIndexByStack.set(stack.stackName, index);
      for (const w of index.warnings) logger.warn(w);
    }

    const registry = new CloudMapRegistry();
    // Under a task role the sidecar must start with no credentials, not even `--profile`'s.
    const taskRoleMode = isTaskRoleInEffect(options);
    const sidecarCredentials = taskRoleMode
      ? undefined
      : await resolveSharedSidecarCredentials(options);
    try {
      const creating = createSharedSvcNetwork({
        prefix: options.cluster,
        skipPull,
        cluster: options.cluster,
        ...(taskRoleMode && { taskRole: true }),
        ...(sidecarCredentials !== undefined && { credentials: sidecarCredentials }),
      });
      sharedNetworkPending = creating.catch(() => undefined);
      sharedNetwork = await creating;
      sharedNetworkPending = undefined;
    } catch (err) {
      throw new LocalStartServiceError(
        `Failed to create shared service network: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    throwIfStopping();
    if (options.profile && sidecarCredentials) {
      profileCredsFile = await writeProfileCredentialsFile(options.profile, sidecarCredentials);
    }
    const discovery: ServiceDiscoveryContext = {
      registry,
      cloudMapIndexByStack,
      sharedNetwork,
    };

    if (resolvedFrontDoor && resolvedFrontDoor.listeners.length > 0) {
      const built = await buildFrontDoor(
        resolvedFrontDoor,
        options,
        logger,
        extraStateProviders,
        (r) => {
          frontDoorLambdaRunners.push(r);
          // Cleanup may be past its runner step: stop now, so the runner refuses its `start()`.
          if (stopping) void r.stop().catch(() => undefined);
        }
      );
      frontDoorServers = built.servers;
      frontDoorByService = built.frontDoorByService;
    }

    throwIfStopping();
    const { tags: imageOverrideTags, overrides: imageOverrideMap } =
      await buildImageOverrides(imageOverrideSelection);
    throwIfStopping();

    for (const pt of perTarget) {
      throwIfStopping();
      pt.controller = await bootOneTarget(
        pt.boot,
        pt.runState,
        stacks,
        options,
        discovery,
        skipPull,
        extraStateProviders,
        profileCredsFile,
        frontDoorByService.get(pt.boot.target),
        strategy.suppressLoadBalancerWarning === true,
        imageOverrideTags.get(pt.boot.target)
      );
    }

    if (perTarget.length > 0) {
      const summary = perTarget
        .map(
          (pt) =>
            `${pt.controller!.service.serviceName} (${pt.controller!.activeReplicaCount()} replica(s))`
        )
        .join(', ');
      logger.info(`Service(s) running: ${summary}.`);
    } else {
      logger.info(
        `Service(s) running: ${frontDoorLambdaRunners.length} Lambda target(s) behind the ALB front-door.`
      );
    }
    const uncoveredPinnedTargets: string[] = [];
    const pinnedEntries = listPinnedTargets(
      perTarget
        .filter((pt) => pt.controller?.service)
        .map((pt) => ({ target: pt.boot.target, service: pt.controller!.service }))
    );
    for (const entry of pinnedEntries) {
      if (imageOverrideTags.has(entry.target)) continue;
      const uriDisplay = entry.label ? displayUntrustedValue(entry.label) : 'a deployed registry';
      logger.warn(
        `${displayStackName(entry.target)}: running image is pinned to a deployed registry ` +
          `(${uriDisplay}). To iterate on local source, either pass ` +
          '`--image-override <dockerfile>` (or `<service>=<dockerfile>`) to substitute ' +
          'a local build, or drop `--from-cfn-stack` and switch the CDK app to ' +
          '`ContainerImage.fromAsset(...)`.'
      );
      uncoveredPinnedTargets.push(entry.target);
    }

    enforceStrictOverrides(options.strictOverrides === true, uncoveredPinnedTargets);

    logEndpointsBanner(perTarget, frontDoorServers, logger);
    logger.info('Press ^C to shut down.');

    const watchActive = options.watch === true && strategy.supportsWatch === true;
    if (watchActive) {
      const watchRoot = process.cwd();
      const { ignored, shouldTrigger, excludePatterns } = createWatchPredicates({
        watchRoot,
        output: options.output,
        watchConfig: resolveWatchConfig(),
      });
      reloadQueue = createReloadQueue({
        run: (changedPaths, signal) =>
          reloadAllServices({
            perTarget,
            synthesizer,
            synthOpts,
            strategy,
            resolvedTargets,
            cloudMapIndexByStack,
            options,
            discovery,
            skipPull,
            extraStateProviders,
            profileCredsFile,
            frontDoorByService,
            changedPaths,
            imageOverrideTags,
            imageOverrideMap,
            logger,
            signal,
          }),
        onError: (err) =>
          logger.error(
            `reloadAllServices threw: ${err instanceof Error ? err.message : String(err)}`
          ),
        onCoalesced: (n) =>
          logger.debug(`Reload in progress; ${n} changed path(s) queued for one follow-up reload.`),
      });
      const queue = reloadQueue;
      watcher = createFileWatcher({
        paths: [watchRoot],
        ignored,
        shouldTrigger,
        onChange: (changedPaths) => {
          logger.info(
            `Detected source change (${changedPaths.length} path(s)); reloading service(s)...`
          );
          queue.schedule(changedPaths);
        },
      });
      logger.info(
        `Watching ${watchRoot} for source changes (excluding ${excludePatterns.join(', ')}).`
      );
    }

    // Never await controllers' `waitForShutdown`: a `--watch` roll shuts old controllers down
    // mid-run.
    await new Promise<void>(() => {
      /** resolved only by the SIGINT/SIGTERM handler's process.exit */
    });
  } finally {
    // Keep signal handlers until cleanup finishes, so a ^C mid-teardown joins it instead of
    // killing the process.
    await cleanup();
    // After a signal, never settle: a boot error must not replace the signal's exit 130 / 143.
    if (signalled) await new Promise<never>(() => undefined);
    if (sigintHandler) process.off('SIGINT', sigintHandler);
    if (sigtermHandler) process.off('SIGTERM', sigtermHandler);
  }
}

/**
 * Phase 2 + Phase 4 of issue #214 — multi-replica reload cycle for
 * `cdkl start-service --watch` (Phase 2) and `cdkl start-alb --watch`
 * (Phase 3 wires the same loop). Mirrors start-api's `reloadAllServers`
 * shape but per-ECS-service. Per-target verdict from
 * {@link classifySourceChange} (Phase 4) picks the per-replica action:
 *
 *   - `'soft-reload'` → {@link softReloadReplica} runs `docker cp`
 *     + `docker stop` / `docker start` against the live replica. No
 *     `docker build`, no shadow boot, no Cloud Map / front-door pool
 *     swap — the replica's registrations are drained and re-published
 *     under the same owner key once its TCP-ready probe passes.
 *   - `'rebuild'` → {@link rollServiceReplica}, the Phase 1-3 path,
 *     replacing Phase 1's "tear single replica down, boot fresh"
 *     sequence with a per-replica rolling loop so the service stays
 *     available end-to-end:
 *
 *   1. Re-runs `synthesizer.synthesize(synthOpts)` once (failure → warn
 *      + keep every replica serving).
 *   2. Re-runs `strategy.resolveBoots(stacks, resolvedTargets)` so a
 *      target that disappears from the CDK code is detected (warn +
 *      keep previous).
 *   3. Refreshes `cloudMapIndexByStack` from the new stacks so a peer
 *      service's namespace / discovery-name rename is picked up by the
 *      next shadow replica's Cloud Map publish.
 *   4. Per-target:
 *      a. Resolves the new (service, runnerOpts) pair against the new
 *         stacks (cross-stack env / assume-task-role / `--env-vars`
 *         all re-resolved fresh).
 *      b. For each existing replica `i` in 0..min(old, new) - 1:
 *         {@link rollServiceReplica} boots a shadow replica with the
 *         new image under a bumped generation suffix, atomically swaps
 *         Cloud Map / front-door registrations, then stops + cleans up
 *         the old replica. Sequential — only one replica is mid-swap
 *         at a time, so peer services + the front-door pool always
 *         have at least N-1 live endpoints during a roll.
 *
 * Phase 2 trade-off: when the effective replica count changes mid-roll
 * (the user bumped `DesiredCount` or `--max-tasks` flips a clamp),
 * the rolling pathway keeps the existing replicas on the new image
 * but does not scale up / down to match the new count. A warn surfaces
 * so the user can `^C` + re-launch to scale; a richer "scale + roll"
 * mode is left to a follow-up under #214.
 *
 * Per-replica boot failure during the roll: the OLD replica stays
 * live (the shadow was torn down by `rollServiceReplica`), the
 * remaining replicas are still rolled, and the failure is surfaced
 * via the logger so the user can fix the source + save again.
 *
 * @internal — exported for the #882 cancellation unit rows only; not part of
 * the semver-covered surface.
 */
export async function reloadAllServices(args: {
  perTarget: Array<{
    boot: ServiceBoot;
    runState: ServiceRunState;
    controller?: ServiceController;
  }>;
  synthesizer: CdkAppSynthesizer;
  synthOpts: SynthesisOptions;
  strategy: EmulatorStrategy;
  resolvedTargets: string[];
  cloudMapIndexByStack: Map<string, CloudMapIndex>;
  options: EcsServiceEmulatorOptions;
  discovery: ServiceDiscoveryContext;
  skipPull: boolean;
  extraStateProviders: ExtraStateProviders | undefined;
  profileCredsFile: ProfileCredentialsFile | undefined;
  frontDoorByService: Map<string, FrontDoorServicePools>;
  changedPaths: readonly string[];
  imageOverrideTags: ReadonlyMap<string, string>;
  imageOverrideMap: ImageOverrideMap;
  logger: ReturnType<typeof getLogger>;
  signal?: AbortSignal;
}): Promise<void> {
  const {
    signal,
    perTarget,
    synthesizer,
    synthOpts,
    strategy,
    resolvedTargets,
    cloudMapIndexByStack,
    options,
    discovery,
    skipPull,
    extraStateProviders,
    profileCredsFile,
    frontDoorByService,
    changedPaths,
    imageOverrideTags: boottimeImageOverrideTags,
    imageOverrideMap,
    logger,
  } = args;

  let stacks: StackInfo[];
  try {
    let checkSelectedStacks: ((stackNames: readonly string[]) => void) | undefined;
    ({ stacks, checkSelectedStacks } = await synthesizer.synthesize(synthOpts));
    checkSelectedStacks?.(
      servedStackNames(
        stacks,
        resolvedTargets,
        perTarget.map((pt) => pt.boot)
      )
    );
  } catch (err) {
    logger.warn(
      `cdk synth failed during reload; keeping previous version. (${err instanceof Error ? err.message : String(err)})`
    );
    return;
  }
  if (reloadCancelled(signal, logger)) return;

  const imageOverrideTags = new Map<string, string>(boottimeImageOverrideTags);
  const refusedOnReload = new Set<string>();
  for (const [target, entry] of imageOverrideMap.entries()) {
    if (reloadCancelled(signal, logger)) return;
    const preflight = await reloadImageRefusal({
      target,
      stacks,
      options,
      extraStateProviders,
      logger,
      overridden: true,
    });
    if (preflight.refusal !== undefined) {
      warnReloadRefused(logger, target, preflight.refusal);
      refusedOnReload.add(target);
      continue;
    }
    // Keep slow work out from between this cancel check and the build.
    if (reloadCancelled(signal, logger)) return;
    try {
      const oneTagMap = await runImageOverrideBuilds(
        new Map([[target, entry]]),
        new Map([
          [
            target,
            await reloadPlatformFor({
              target,
              stacks,
              options,
              extraStateProviders,
              logger,
              livePlatform: livePlatformForTarget(perTarget, target, options.platform),
              peek: async () => preflight.service,
            }),
          ],
        ])
      );
      const newTag = oneTagMap.get(target);
      if (newTag !== undefined) imageOverrideTags.set(target, newTag);
    } catch (err) {
      logger.warn(
        `Reload of ${displayStackName(target)}: --image-override rebuild failed; keeping the previous local image. ` +
          `(${err instanceof Error ? err.message : String(err)})`
      );
    }
  }

  const { boots: newBoots, warnings } = strategy.resolveBoots(stacks, resolvedTargets);
  for (const w of warnings) logger.warn(w);
  const newBootByTarget = new Map(newBoots.map((b) => [b.target, b] as const));

  // Refresh in place: the discovery object holds this same map reference.
  cloudMapIndexByStack.clear();
  for (const stack of stacks) {
    const index = buildCloudMapIndex(stack);
    cloudMapIndexByStack.set(stack.stackName, index);
    for (const w of index.warnings) logger.warn(w);
  }

  const cdkOutDir = options.output;
  const assetLoader = new AssetManifestLoader();

  for (const pt of perTarget) {
    if (reloadCancelled(signal, logger)) return;
    const newBoot = newBootByTarget.get(pt.boot.target);
    if (!newBoot) {
      logger.warn(
        `Reload: target ${displayStackName(pt.boot.target)} no longer resolves to a service in the synthesized ` +
          'app; keeping the previous replica(s) serving.'
      );
      continue;
    }
    const controller = pt.controller;
    if (!controller) {
      logger.warn(
        `Reload: target ${displayStackName(pt.boot.target)} has no live controller (previous boot likely ` +
          'failed); skipping roll. `^C` and re-run start-service to recover.'
      );
      continue;
    }
    if (refusedOnReload.has(newBoot.target)) continue;
    let verdict: ReloadVerdict = { kind: 'rebuild', reason: 'classifier not consulted' };
    try {
      const assetCtx = await loadAssetContextForTarget({
        target: newBoot.target,
        controller,
        stacks,
        cdkOutDir,
        assetLoader,
        logger,
      });
      verdict = classifySourceChange(changedPaths, assetCtx);
      logger.info(
        `Reload of ${displayStackName(newBoot.target)}: verdict=${verdict.kind} (${verdict.reason}).`
      );
    } catch (err) {
      logger.warn(
        `Reload of ${displayStackName(newBoot.target)}: classifier context unavailable ` +
          `(${err instanceof Error ? err.message : String(err)}); falling back to rebuild.`
      );
      verdict = {
        kind: 'rebuild',
        reason: 'classifier context unavailable; falling back to rebuild',
      };
    }
    // Skip only a really pinned running image; `--image-override` targets run local builds despite
    // a pinned `controller.service`.
    if (
      verdict.kind === 'rebuild' &&
      verdict.reason === 'target image is not a CDK docker-image asset' &&
      !isLocalCdkAssetImage(controller.service) &&
      !imageOverrideTags.has(newBoot.target)
    ) {
      const { refusal } = await reloadImageRefusal({
        target: newBoot.target,
        stacks,
        options,
        extraStateProviders,
        logger,
        overridden: false,
      });
      if (refusal !== undefined) {
        warnReloadRefused(logger, newBoot.target, refusal);
        continue;
      }
      logger.info(
        `Reload skipped for ${displayStackName(newBoot.target)} (no-op): image pinned to deployed ` +
          'registry; no local rebuild possible.'
      );
      continue;
    }
    await rollOneTarget({
      controller,
      newBoot,
      stacks,
      options,
      discovery,
      skipPull,
      extraStateProviders,
      profileCredsFile,
      frontDoorPools: frontDoorByService.get(newBoot.target),
      suppressLoadBalancerWarning: strategy.suppressLoadBalancerWarning === true,
      verdict,
      ...(imageOverrideTags.get(newBoot.target) !== undefined && {
        imageOverrideTag: imageOverrideTags.get(newBoot.target) as string,
      }),
      logger,
      ...(signal && { signal }),
    });
  }
  if (reloadCancelled(signal, logger)) return;

  logger.info('Reload complete.');
}

function reloadCancelled(
  signal: AbortSignal | undefined,
  logger: ReturnType<typeof getLogger>
): boolean {
  if (!signal?.aborted) return false;
  logger.info('Reload cancelled: shutting down.');
  return true;
}

/**
 * @internal — exported for unit tests of the fall-through branches
 * (the 6 `return undefined` paths + the catch arm on
 * `resolveEcsServiceTarget` throw). Not part of the semver-covered
 * public surface; the only legitimate caller is `reloadAllServices`
 * inside this file.
 */
export async function loadAssetContextForTarget(args: {
  target: string;
  controller: ServiceController;
  stacks: StackInfo[];
  cdkOutDir: string;
  assetLoader: AssetManifestLoader;
  logger: ReturnType<typeof getLogger>;
}): Promise<ReloadAssetContext | undefined> {
  const { target, controller, stacks, cdkOutDir, assetLoader, logger } = args;
  const parsed = parseEcsTarget(target);
  const candidate = pickCandidateStack(target, stacks);
  if (!candidate) {
    logger.debug(
      `loadAssetContext: stack pattern '${parsed.stackPattern}' from target ${displayStackName(target)} ` +
        `not in the assembly. Classifier will see no asset context (rebuild).`
    );
    return undefined;
  }
  let newService: ResolvedEcsService;
  try {
    newService = resolveEcsServiceTarget(target, stacks, undefined, {
      suppressLoadBalancerWarning: true,
    });
  } catch (err) {
    logger.debug(
      `loadAssetContext: resolveEcsServiceTarget threw for target ${displayStackName(target)} against ` +
        `the new stacks: ${err instanceof Error ? err.message : String(err)}. ` +
        'Classifier will see no asset context (rebuild).'
    );
    return undefined;
  }
  const essential =
    newService.task.containers.find((c) => c.essential) ?? newService.task.containers[0];
  if (!essential) {
    logger.debug(
      `loadAssetContext: task definition for target ${displayStackName(target)} has no containers. ` +
        'Classifier will see no asset context (rebuild).'
    );
    return undefined;
  }
  if (essential.image.kind !== 'cdk-asset' || !essential.image.assetHash) {
    const assetHashStr =
      essential.image.kind === 'cdk-asset' ? (essential.image.assetHash ?? 'undefined') : 'n/a';
    logger.debug(
      `loadAssetContext: target ${displayStackName(target)} essential image is not a CDK asset ` +
        `(kind='${essential.image.kind}', assetHash=${assetHashStr}). ` +
        'Classifier will see no asset context (rebuild).'
    );
    return undefined;
  }
  const newAssetHash = essential.image.assetHash;
  const manifest = await assetLoader.loadStackManifest(candidate, cdkOutDir);
  if (!manifest) {
    logger.debug(
      `loadAssetContext: asset manifest missing for stack ${displayStackName(candidate.stackName)} under ` +
        `${displayUntrustedValue(cdkOutDir)}. Classifier will see no asset context (rebuild).`
    );
    return undefined;
  }
  const newDockerImage = manifest.dockerImages?.[newAssetHash];
  if (!newDockerImage) {
    logger.debug(
      `loadAssetContext: asset hash ${displayIdent(newAssetHash)} not present in stack ` +
        `${displayStackName(candidate.stackName)} dockerImages. Classifier will see no asset context (rebuild).`
    );
    return undefined;
  }
  if (!newDockerImage.source.directory) {
    logger.debug(
      `loadAssetContext: docker asset ${displayIdent(newAssetHash)} for stack ${displayStackName(candidate.stackName)} ` +
        `is executable-mode (no source.directory). Classifier will see no asset context (rebuild).`
    );
    return undefined;
  }
  // A soft reload `docker cp`s this dir into replicas: absolute or relative escapes of the outdir
  // must stay refused.
  const newAssetSourceDir = resolveAssetSourcePath({
    manifestDir: watchManifestDir(candidate, cdkOutDir),
    value: newDockerImage.source.directory,
    assetOutdir: outputAssetBound(candidate, cdkOutDir),
    absolute: 'honour',
    field: 'source.directory',
    subject:
      `Docker image asset ${displayUntrustedValue(newAssetHash)} of stack ` +
      `${displayUntrustedValue(candidate.stackName)}`,
    action: 'copy from it',
    sink: 'copy that directory into the running replicas on a soft reload',
    wrapError: (message) => new Error(message),
  });
  // Read the old hash from a live replica: `controller.service` never updates across rolling
  // reloads.
  let oldAssetHash: string | undefined;
  const liveReplica = controller.runState.replicas.find((r) => !r.shuttingDown);
  if (liveReplica?.lastDeployedAssetHash !== undefined) {
    oldAssetHash = liveReplica.lastDeployedAssetHash;
  } else {
    const oldEssential =
      controller.service.task.containers.find((c) => c.essential) ??
      controller.service.task.containers[0];
    if (oldEssential?.image.kind === 'cdk-asset') {
      oldAssetHash = oldEssential.image.assetHash;
    }
  }
  return {
    ...(oldAssetHash !== undefined && { oldAssetHash }),
    newAssetHash,
    newAssetSourceDir,
    // Basename, because the classifier compares basenames; `source.dockerFile` may include a
    // relative path.
    dockerFile: path.basename(newDockerImage.source.dockerFile ?? 'Dockerfile'),
  };
}

async function rollOneTarget(args: {
  controller: ServiceController;
  newBoot: ServiceBoot;
  stacks: StackInfo[];
  options: EcsServiceEmulatorOptions;
  discovery: ServiceDiscoveryContext;
  skipPull: boolean;
  extraStateProviders: ExtraStateProviders | undefined;
  profileCredsFile: ProfileCredentialsFile | undefined;
  frontDoorPools: FrontDoorServicePools | undefined;
  suppressLoadBalancerWarning: boolean;
  verdict: ReloadVerdict;
  imageOverrideTag?: string;
  logger: ReturnType<typeof getLogger>;
  signal?: AbortSignal;
}): Promise<void> {
  const {
    signal,
    controller,
    newBoot,
    stacks,
    options,
    discovery,
    skipPull,
    extraStateProviders,
    profileCredsFile,
    frontDoorPools,
    suppressLoadBalancerWarning,
    imageOverrideTag,
    logger,
  } = args;
  let { verdict } = args;

  const { stateProvider, stateProviderFor } = await createTargetStateProviders(
    newBoot.target,
    stacks,
    options,
    extraStateProviders
  );

  try {
    let resolved: { service: ResolvedEcsService; runnerOpts: ServiceRunnerOptions };
    try {
      resolved = await resolveServiceAndRunnerOpts(
        newBoot,
        stacks,
        options,
        discovery,
        skipPull,
        stateProvider,
        profileCredsFile,
        frontDoorPools,
        suppressLoadBalancerWarning,
        {
          quiet: true,
          stateProviderFor,
          ...(imageOverrideTag !== undefined && { imageOverrideTag }),
        }
      );
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      logger.error(
        `Reload of ${displayStackName(newBoot.target)} was rejected: ${reason}. Existing replica(s) keep serving.`
      );
      return;
    }
    const { service: newService, runnerOpts: newRunnerOpts } = resolved;
    verdict = promoteSoftReloadOnPlatformChange(
      verdict,
      resolveEcsTaskPlatform(newService.task, options.platform),
      liveReplicaPlatform(controller, options.platform)
    );

    const oldReplicas = controller.runState.replicas.filter((r) => !r.shuttingDown);
    if (oldReplicas.length === 0) {
      logger.warn(
        `Reload of ${displayStackName(newBoot.target)}: no live replicas to roll (all shutting down). ` +
          '`^C` and re-run start-service to recover.'
      );
      return;
    }

    // Compare with the live replica count: `controller.service.desiredCount` never updates across
    // rolls.
    if (newService.desiredCount !== oldReplicas.length) {
      logger.warn(
        `Reload of ${displayStackName(newBoot.target)}: service DesiredCount=${newService.desiredCount} ` +
          `does not match the ${oldReplicas.length} live replica(s); rolling existing replicas ` +
          'only — scale changes during --watch are not yet supported. `^C` and re-run ' +
          'start-service to apply the new replica count.'
      );
    }

    if (verdict.kind === 'soft-reload') {
      logger.info(
        `Reload of ${displayStackName(newBoot.target)}: soft-reloading ${oldReplicas.length} replica(s) ` +
          'one at a time (docker cp source → restart → TCP-ready probe; no rebuild).'
      );
    } else {
      logger.info(
        `Reload of ${displayStackName(newBoot.target)}: rolling ${oldReplicas.length} replica(s) ` +
          'one at a time (start new shadow → swap registrations → stop old).'
      );
    }

    for (const oldInstance of oldReplicas) {
      if (signal?.aborted) return;
      const idx = controller.runState.replicas.indexOf(oldInstance);
      if (idx === -1) {
        logger.warn(
          `Reload of ${displayStackName(newBoot.target)}: replica r${oldInstance.index} ` +
            `(gen ${oldInstance.generation}) vanished before its roll; skipping.`
        );
        continue;
      }
      try {
        if (verdict.kind === 'soft-reload') {
          await softReloadReplica({
            controller,
            oldReplicaIndex: idx,
            newService,
            sourceDirToCopy: verdict.newAssetSourceDir,
          });
        } else {
          await rollServiceReplica({
            controller,
            oldReplicaIndex: idx,
            newService,
            newOptions: newRunnerOpts,
          });
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        logger.error(
          `Reload of ${displayStackName(newBoot.target)} replica r${oldInstance.index}: ` +
            `${reason}. The old replica keeps serving; remaining replicas will still be rolled.`
        );
      }
    }
  } finally {
    if (stateProvider) stateProvider.dispose();
  }
}

async function bootOneTarget(
  boot: ServiceBoot,
  runState: ServiceRunState,
  stacks: StackInfo[],
  options: EcsServiceEmulatorOptions,
  discovery: ServiceDiscoveryContext,
  skipPull: boolean,
  extraStateProviders: ExtraStateProviders | undefined,
  profileCredsFile: ProfileCredentialsFile | undefined,
  frontDoorPools: FrontDoorServicePools | undefined,
  suppressLoadBalancerWarning: boolean,
  imageOverrideTag: string | undefined
): Promise<ServiceController> {
  const { stateProvider, stateProviderFor } = await createTargetStateProviders(
    boot.target,
    stacks,
    options,
    extraStateProviders
  );

  try {
    return await runOneTarget(
      boot,
      runState,
      stacks,
      options,
      discovery,
      skipPull,
      stateProvider,
      stateProviderFor,
      profileCredsFile,
      frontDoorPools,
      suppressLoadBalancerWarning,
      imageOverrideTag
    );
  } finally {
    if (stateProvider) stateProvider.dispose();
  }
}

async function runOneTarget(
  boot: ServiceBoot,
  runState: ServiceRunState,
  stacks: StackInfo[],
  options: EcsServiceEmulatorOptions,
  discovery: ServiceDiscoveryContext,
  skipPull: boolean,
  stateProvider: LocalStateProvider | undefined,
  stateProviderFor: StateProviderForWorkload,
  profileCredsFile: ProfileCredentialsFile | undefined,
  frontDoorPools: FrontDoorServicePools | undefined,
  suppressLoadBalancerWarning: boolean,
  imageOverrideTag: string | undefined
): Promise<ServiceController> {
  const { service, runnerOpts } = await resolveServiceAndRunnerOpts(
    boot,
    stacks,
    options,
    discovery,
    skipPull,
    stateProvider,
    profileCredsFile,
    frontDoorPools,
    suppressLoadBalancerWarning,
    { stateProviderFor, ...(imageOverrideTag !== undefined && { imageOverrideTag }) }
  );
  return startEcsService(service, runnerOpts, runState);
}

async function resolveServiceAndRunnerOpts(
  boot: ServiceBoot,
  stacks: StackInfo[],
  options: EcsServiceEmulatorOptions,
  discovery: ServiceDiscoveryContext,
  skipPull: boolean,
  stateProvider: LocalStateProvider | undefined,
  profileCredsFile: ProfileCredentialsFile | undefined,
  frontDoorPools: FrontDoorServicePools | undefined,
  suppressLoadBalancerWarning: boolean,
  opts: {
    quiet?: boolean;
    imageOverrideTag?: string;
    stateProviderFor?: StateProviderForWorkload;
  } = {}
): Promise<{ service: ResolvedEcsService; runnerOpts: ServiceRunnerOptions }> {
  const logger = getLogger();
  const target = boot.target;
  const quiet = opts.quiet === true;

  const imageContext = await buildEcsImageResolutionContext(
    target,
    stacks,
    options,
    stateProvider,
    {
      ...(opts.imageOverrideTag !== undefined && { imageOverridden: true }),
      ...(opts.stateProviderFor && { stateProviderFor: opts.stateProviderFor }),
    }
  );
  const service = resolveEcsServiceTarget(target, stacks, imageContext, {
    suppressLoadBalancerWarning,
  });
  // An override covers only the representative container: first essential, else first.
  const representative =
    service.task.containers.find((c) => c.essential) ?? service.task.containers[0];
  assertEcsTaskImagesResolvable(
    service.task,
    new Set(opts.imageOverrideTag !== undefined && representative ? [representative.name] : [])
  );
  if (!quiet) {
    logger.info(
      `Target: ${displayStackName(`${service.stack.stackName}/${service.serviceLogicalId}`)} ` +
        `(service=${displayIdent(service.serviceName)}, desiredCount=${service.desiredCount}, ` +
        `task=${displayIdent(service.task.taskDefinitionLogicalId)})`
    );
  }
  if (!quiet && service.serviceConnect) {
    logger.info(
      `Service Connect: namespace=${displayIdent(service.serviceConnect.namespaceName)}, ` +
        `${service.serviceConnect.services.length} service(s) registered for peer discovery.`
    );
  }
  if (!quiet && service.serviceRegistries.length > 0) {
    logger.info(`Cloud Map: ${service.serviceRegistries.length} ServiceRegistry binding(s).`);
  }

  const taskStack = stacks.find((s) => s.stackName === service.stack.stackName) ?? service.stack;
  const taskNeeds = detectEcsImageResolutionNeeds(taskStack);
  if (stateProvider && taskNeeds.needsCrossStackResolver) {
    const consumerRegion =
      options.region ??
      namedEnvAwsRegion() ??
      process.env['AWS_DEFAULT_REGION'] ??
      regionOrAmbientDefault(service.stack.region) ??
      'us-east-1';
    const resolver = await stateProvider.buildCrossStackResolver(consumerRegion);
    if (resolver) {
      await applyCrossStackValuesToTask(service.task, resolver, {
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
  assertEcsTaskCommandsResolved(service.task);

  const effectiveAssumeRole = resolveEcsAssumeRoleOption(options);
  let assumedCredentials: RunEcsTaskOptions['taskCredentials'];
  let resolvedRoleArn: string | undefined;
  if (effectiveAssumeRole === true) {
    if (!service.task.taskRoleArn && service.task.taskRoleUnresolved?.reason === 'emulator-copy') {
      throw new LocalStartServiceError(
        emulatorCopyTaskRoleMessage(service.task.taskRoleUnresolved.logicalId)
      );
    }
    if (!service.task.taskRoleArn) {
      throw new LocalStartServiceError(
        `--assume-role passed without an ARN but service ${displayIdent(service.serviceLogicalId)} ` +
          `has no resolvable TaskRoleArn. Pass the ARN explicitly: --assume-role <arn>`
      );
    }
    warnIfTaskRoleIsLogicalId(service.task, stateProvider, imageContext);
    resolvedRoleArn = await resolveTaskRoleArnForOptions(service.task.taskRoleArn, options);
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
  // `runEcsTask` ignores `taskCredentials` for an existing network: hand them to the sidecar, but
  // not in mixed mode, where it must serve no real identity.
  const mixedWiring = getActiveWorkloadAwsWiring()?.mixed;
  if (
    !mixedWiring &&
    discovery.sharedNetwork &&
    resolvedRoleArn !== undefined &&
    assumedCredentials
  ) {
    try {
      await serveTaskRoleFromSharedSidecar(discovery.sharedNetwork, {
        roleArn: resolvedRoleArn,
        credentials: assumedCredentials,
        ...(options.cluster !== undefined && { cluster: options.cluster }),
      });
    } catch (err) {
      throw new LocalStartServiceError(err instanceof Error ? err.message : String(err));
    }
  }

  const envOverrides = readEnvOverridesFile(options.envVars);

  const taskOpts: RunEcsTaskOptions = {
    cluster: options.cluster,
    containerHost: options.containerHost,
    skipPull,
    skipBuild: options.build === false,
    keepRunning: false,
    detach: true,
  };
  if (envOverrides) taskOpts.envOverrides = envOverrides;
  if (options.stackRegion) taskOpts.stackRegion = options.stackRegion;
  if (imageContext?.stateRegion) taskOpts.stateRecordRegion = imageContext.stateRegion;
  if (assumedCredentials && mixedWiring) {
    taskOpts.taskCredentials = mixedWiring.emulatorCredentials;
    taskOpts.mixedModeRoleCredentials = assumedCredentials;
  } else if (assumedCredentials) taskOpts.taskCredentials = assumedCredentials;
  if (resolvedRoleArn) taskOpts.taskRoleArn = resolvedRoleArn;
  if (options.platform) taskOpts.platformOverride = options.platform;
  if (options.region) taskOpts.region = options.region;
  if (options.ecrRoleArn) taskOpts.ecrRoleArn = options.ecrRoleArn;
  if (options.profile) taskOpts.profile = options.profile;
  const hostPortOverrides = parseHostPortOverrides(options.hostPort);
  if (Object.keys(hostPortOverrides).length > 0) taskOpts.hostPortOverrides = hostPortOverrides;
  if (profileCredsFile && !assumedCredentials) {
    taskOpts.profileCredentialsFile = {
      hostPath: profileCredsFile.hostPath,
      containerPath: profileCredsFile.containerPath,
      profileName: profileCredsFile.profileName,
    };
  }
  const defaultCredentials = await resolveServiceDefaultCredentials(options, assumedCredentials);
  if (defaultCredentials) taskOpts.defaultCredentials = defaultCredentials;
  const hostGatewayExtraHosts = await resolveHostGatewayExtraHosts();
  if (hostGatewayExtraHosts.length > 0) taskOpts.hostGatewayExtraHosts = hostGatewayExtraHosts;

  if (opts.imageOverrideTag !== undefined) {
    const essential =
      service.task.containers.find((c) => c.essential) ?? service.task.containers[0];
    if (essential) {
      taskOpts.imageOverrideByContainer = new Map([[essential.name, opts.imageOverrideTag]]);
    }
  }

  const runnerOpts: ServiceRunnerOptions = {
    maxTasks: options.maxTasks,
    restartPolicy: options.restartPolicy,
    taskOptions: taskOpts,
    discovery,
    ...(frontDoorPools && frontDoorPools.length > 0
      ? { frontDoor: { pools: frontDoorPools } }
      : {}),
    streamLogs: options.logs !== false,
  };

  return { service, runnerOpts };
}

function collectAlbLambdaTargets(plan: FrontDoorPlan): Map<string, ResolvedLambda> {
  const out = new Map<string, ResolvedLambda>();
  const fromAction = (action: PlannedAction | undefined): void => {
    if (!action || action.kind !== 'forward') return;
    for (const t of action.targets) {
      if (t.kind === 'lambda' && !out.has(t.lambda.logicalId)) {
        out.set(t.lambda.logicalId, t.lambda);
      }
    }
  };
  for (const listener of plan.listeners) {
    fromAction(listener.defaultAction);
    for (const rule of listener.rules) fromAction(rule.action);
  }
  return out;
}

async function resolveAlbLambdaTargetEnv(
  plan: FrontDoorPlan,
  options: EcsServiceEmulatorOptions,
  extraStateProviders: ExtraStateProviders | undefined
): Promise<Map<string, LambdaContainerEnvResult>> {
  const lambdas = collectAlbLambdaTargets(plan);
  const out = new Map<string, LambdaContainerEnvResult>();
  if (lambdas.size === 0) return out;

  const effectiveAssumeRole = resolveEcsAssumeRoleOption(options);
  // Spread host state-source fields first, so cdk-local's own keys below win.
  const envOptions: LambdaContainerEnvOptions = {
    ...hostStateSourceFields(options, extraStateProviders),
    ...(options.fromCfnStack !== undefined && { fromCfnStack: options.fromCfnStack }),
    ...(effectiveAssumeRole !== undefined && { assumeRole: effectiveAssumeRole }),
    ...(options.region !== undefined && { region: options.region }),
    ...(options.profile !== undefined && { profile: options.profile }),
    ...(options.stackRegion !== undefined && { stackRegion: options.stackRegion }),
    ...(options.envVars !== undefined && { envVars: options.envVars }),
    ...(options.emulateRoleVia !== undefined && { emulateRoleVia: options.emulateRoleVia }),
  };
  const profileCredentials = options.profile
    ? await resolveProfileCredentials(options.profile)
    : undefined;

  for (const [logicalId, lambda] of lambdas) {
    out.set(
      logicalId,
      await resolveLambdaContainerEnv(lambda, envOptions, profileCredentials, extraStateProviders)
    );
  }
  return out;
}

export async function buildFrontDoor(
  plan: FrontDoorPlan,
  options: EcsServiceEmulatorOptions,
  logger: ReturnType<typeof getLogger>,
  extraStateProviders?: ExtraStateProviders,
  onLambdaRunner?: (runner: FrontDoorLambdaRunner) => void
): Promise<{
  servers: StartedFrontDoorServer[];
  frontDoorByService: Map<string, FrontDoorServicePools>;
  lambdaRunners: FrontDoorLambdaRunner[];
}> {
  const containerHost = options.containerHost;
  const servers: StartedFrontDoorServer[] = [];
  const poolRegistry = new Map<
    string,
    { pool: FrontDoorEndpointPool; target: PlannedEcsForwardTarget }
  >();
  const lambdaRegistry = new Map<string, FrontDoorLambdaRunner>();

  const lambdaEnvByLogicalId = await resolveAlbLambdaTargetEnv(plan, options, extraStateProviders);

  const dispatchFor = (t: PlannedForwardTarget): FrontDoorDispatchTarget => {
    if (t.kind === 'lambda') {
      let runner = lambdaRegistry.get(t.lambda.logicalId);
      if (!runner) {
        const containerEnv = lambdaEnvByLogicalId.get(t.lambda.logicalId);
        runner = createFrontDoorLambdaRunner(t.lambda, {
          containerHost,
          skipPull: options.pull === false,
          ...(options.platform !== undefined && { platformOverride: options.platform }),
          ...(options.ecrRoleArn !== undefined && { ecrRoleArn: options.ecrRoleArn }),
          ...(options.region !== undefined && { region: options.region }),
          ...(containerEnv !== undefined && { containerEnv: containerEnv.env }),
          ...(containerEnv !== undefined &&
            containerEnv.sensitiveEnvKeys.length > 0 && {
              sensitiveEnvKeys: new Set(containerEnv.sensitiveEnvKeys),
            }),
        });
        lambdaRegistry.set(t.lambda.logicalId, runner);
        onLambdaRunner?.(runner);
      }
      const boundRunner = runner;
      return {
        kind: 'lambda',
        lambda: {
          targetGroupArn: t.targetGroupArn,
          multiValueHeaders: t.multiValueHeaders,
          label: t.lambda.logicalId,
          invoke: (event) => boundRunner.invoke(event),
        },
      };
    }
    const key = `${t.serviceTarget} ${t.targetContainerName} ${t.targetContainerPort}`;
    let entry = poolRegistry.get(key);
    if (!entry) {
      entry = { pool: new FrontDoorEndpointPool(), target: t };
      poolRegistry.set(key, entry);
    }
    return { kind: 'pool', pool: entry.pool };
  };
  const weightedTargetFor = (t: PlannedForwardTarget): WeightedForwardTarget => {
    const dispatch = dispatchFor(t);
    return dispatch.kind === 'lambda'
      ? { lambda: dispatch.lambda, weight: t.weight }
      : { pool: dispatch.pool, weight: t.weight };
  };
  const toRouteAction = (action: PlannedAction): RouteAction => {
    if (action.kind === 'forward') {
      const pools: WeightedForwardTarget[] = action.targets.map(weightedTargetFor);
      return { kind: 'forward', pools };
    }
    if (action.kind === 'redirect') {
      return {
        kind: 'redirect',
        statusCode: action.statusCode,
        ...(action.protocol !== undefined && { protocol: action.protocol }),
        ...(action.host !== undefined && { host: action.host }),
        ...(action.port !== undefined && { port: action.port }),
        ...(action.path !== undefined && { path: action.path }),
        ...(action.query !== undefined && { query: action.query }),
      };
    }
    return {
      kind: 'fixed-response',
      statusCode: action.statusCode,
      ...(action.contentType !== undefined && { contentType: action.contentType }),
      ...(action.messageBody !== undefined && { messageBody: action.messageBody }),
    };
  };

  const hasHttpsListener = plan.listeners.some((l) => l.protocol === 'HTTPS');
  const wantTls =
    options.tls === true || options.tlsCert !== undefined || options.tlsKey !== undefined;
  const needsTlsMaterials = hasHttpsListener && wantTls;
  // Resolve outside the try below, so TLS errors are not re-wrapped as port-bind errors.
  const tlsMaterials: FrontDoorTlsMaterials | undefined = needsTlsMaterials
    ? await resolveFrontDoorTlsMaterials({
        certPath: options.tlsCert,
        keyPath: options.tlsKey,
      })
    : undefined;

  const jwksCache = createJwksCache();
  const sharedWarnedAt: WarnedAt = new Map<string, number>();
  const authForGuard = (guard: FrontDoorAuthGuard): ReturnType<typeof buildAuthCheck> =>
    buildAuthCheck(guard, jwksCache, {
      ...(options.verifyAuth === false && { noVerifyAuth: true }),
      ...(options.bearerToken !== undefined && { bearerToken: options.bearerToken }),
      warnedAt: sharedWarnedAt,
    });
  const attachAuth = (action: RouteAction, guard: FrontDoorAuthGuard | undefined): RouteAction =>
    guard ? { ...action, auth: authForGuard(guard) } : action;

  let bootingLambda: string | undefined;
  try {
    for (const listener of plan.listeners) {
      const defaultRoute = listener.defaultAction
        ? attachAuth(toRouteAction(listener.defaultAction), listener.defaultAuthGuard)
        : undefined;
      const ruleRoutes: AlbPathRule<RouteAction>[] = listener.rules.map((r) => ({
        priority: r.priority,
        pathPatterns: r.pathPatterns,
        hostPatterns: r.hostPatterns,
        httpHeaderConditions: r.httpHeaderConditions,
        httpRequestMethods: r.httpRequestMethods,
        queryStringConditions: r.queryStringConditions,
        sourceIpCidrs: r.sourceIpCidrs,
        target: attachAuth(toRouteAction(r.action), r.authGuard),
      }));
      const route = (req: {
        path: string;
        host?: string;
        headers?: NodeJS.Dict<string | string[]>;
        method?: string;
        sourceIp?: string;
      }): RouteAction | undefined => routeWithVariantGuards(req, ruleRoutes, defaultRoute);

      const tls = listener.protocol === 'HTTPS' && wantTls ? tlsMaterials : undefined;
      const forwardedProto: 'http' | 'https' = listener.protocol === 'HTTPS' ? 'https' : 'http';
      const degradedHttps = listener.protocol === 'HTTPS' && !wantTls;
      const rulesSummary: FrontDoorRuleSummary[] = listener.rules.map(buildRuleSummary);
      const fdBase = {
        route,
        host: containerHost,
        listenerPort: listener.listenerPort,
        label: `listener port ${listener.listenerPort}`,
        forwardedProto,
        rulesSummary,
        ...(tls ? { tls } : {}),
        ...(listener.assumeHost !== undefined && { assumeHost: listener.assumeHost }),
      };
      let server: StartedFrontDoorServer;
      try {
        server = await startFrontDoorServer({ ...fdBase, port: listener.hostPort });
      } catch (bindErr) {
        const code =
          bindErr && typeof bindErr === 'object' && 'code' in bindErr
            ? (bindErr as { code?: unknown }).code
            : undefined;
        if (code === 'EACCES' && listener.hostPort < 1024) {
          server = await startFrontDoorServer({ ...fdBase, port: 0 });
          logger.warn(
            `listener port ${listener.listenerPort} is privileged (< 1024) and cannot be ` +
              `bound without root; serving it on host port ${server.port} instead. Pass ` +
              `--lb-port ${listener.listenerPort}=<hostPort> to pin a fixed port.`
          );
        } else {
          throw bindErr;
        }
      }
      servers.push(server);

      logger.info(
        `ALB front-door: ${server.scheme}://${formatAuthority(server.host, server.port)} (listener port ${listener.listenerPort})`
      );
      if (listener.assumeHost !== undefined) {
        logger.info(
          `  assumed host: ${displayUntrustedValue(listener.assumeHost)} (--assume-host; ` +
            'host-header rules see it and the target receives it as Host)'
        );
      }
      if (degradedHttps) {
        logger.warn(
          `listener port ${listener.listenerPort} is HTTPS in the cloud but serving HTTP ` +
            'locally (X-Forwarded-Proto: https preserved). Pass --tls to terminate TLS locally ' +
            'with a self-signed or user-supplied cert.'
        );
      }
      if (listener.defaultAction) {
        logger.info(`  default -> ${describeAction(listener.defaultAction)}`);
      }
      for (const r of [...listener.rules].sort((a, b) => a.priority - b.priority)) {
        logger.info(
          `  ${describeConditions(r)} (priority ${r.priority}) -> ${describeAction(r.action)}`
        );
      }
      if (!listener.defaultAction) {
        logger.info('  (no default action: unmatched requests return 404)');
      }
    }

    for (const runner of lambdaRegistry.values()) {
      bootingLambda = flattenToOneLine(runner.logicalId);
      logger.info(
        `Booting Lambda target ${displayIdent(bootingLambda)} behind the ALB front-door...`
      );
      await runner.start();
    }
    bootingLambda = undefined;
  } catch (err) {
    await Promise.allSettled(servers.map((s) => s.close()));
    await Promise.allSettled([...lambdaRegistry.values()].map((r) => r.stop()));
    if (bootingLambda !== undefined) {
      throw new LocalStartServiceError(
        `Failed to boot ALB Lambda target ${displayIdent(bootingLambda)}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    throw new LocalStartServiceError(
      `Failed to start ALB front-door: ${err instanceof Error ? err.message : String(err)}. If a ` +
        'listener port is privileged (< 1024), remap it to a non-privileged host port with ' +
        '--lb-port <listenerPort>=<hostPort> (e.g. --lb-port 80=8080).'
    );
  }

  const frontDoorByService = new Map<string, FrontDoorServicePools>();
  for (const { pool, target } of poolRegistry.values()) {
    const list = frontDoorByService.get(target.serviceTarget) ?? [];
    list.push({
      pool,
      targetContainerName: target.targetContainerName,
      targetContainerPort: target.targetContainerPort,
    });
    frontDoorByService.set(target.serviceTarget, list);
  }
  return { servers, frontDoorByService, lambdaRunners: [...lambdaRegistry.values()] };
}

function describeConditions(rule: {
  pathPatterns: string[];
  hostPatterns: string[];
  httpHeaderConditions: AlbHttpHeaderCondition[];
  httpRequestMethods: string[];
  queryStringConditions: AlbQueryStringCondition[];
  sourceIpCidrs: string[];
}): string {
  const parts: string[] = [];
  if (rule.pathPatterns.length > 0) parts.push(`path ${rule.pathPatterns.join(', ')}`);
  if (rule.hostPatterns.length > 0) parts.push(`host ${rule.hostPatterns.join(', ')}`);
  for (const h of rule.httpHeaderConditions) {
    parts.push(`header ${h.name}: ${h.values.join(', ')}`);
  }
  if (rule.httpRequestMethods.length > 0) {
    parts.push(`method ${rule.httpRequestMethods.join(', ')}`);
  }
  if (rule.queryStringConditions.length > 0) {
    parts.push(`query ${rule.queryStringConditions.map(describeQueryStringCondition).join(', ')}`);
  }
  if (rule.sourceIpCidrs.length > 0) parts.push(`source-ip ${rule.sourceIpCidrs.join(', ')}`);
  return parts.join(' AND ') || '(no condition)';
}

function describeQueryStringCondition(c: AlbQueryStringCondition): string {
  return c.key !== undefined ? `${c.key}=${c.value}` : c.value;
}

function describeAction(action: PlannedAction): string {
  if (action.kind === 'redirect') {
    return `redirect ${action.statusCode}`;
  }
  if (action.kind === 'fixed-response') {
    return `fixed-response ${action.statusCode}`;
  }
  if (action.targets.length === 1) {
    return describeTarget(action.targets[0]!);
  }
  const weights = action.targets.map((t) => `${describeTargetShort(t)}@${t.weight}`).join(', ');
  return `weighted forward [${weights}]`;
}

function describeTarget(t: PlannedForwardTarget): string {
  if (t.kind === 'lambda') {
    return `Lambda ${displayIdent(t.lambda.logicalId)} (invoke)`;
  }
  return `${displayStackName(t.serviceTarget)} (container ${displayIdent(t.targetContainerName)}:${t.targetContainerPort}) (round-robin)`;
}

function describeTargetShort(t: PlannedForwardTarget): string {
  return t.kind === 'lambda'
    ? `Lambda ${displayIdent(t.lambda.logicalId, { listMember: true })}`
    : displayIdent(t.serviceTarget, { listMember: true, maxCodePoints: STACK_REF_MAX_CODE_POINTS });
}

function buildRuleSummary(rule: {
  priority: number;
  pathPatterns: string[];
  hostPatterns: string[];
  httpHeaderConditions: AlbHttpHeaderCondition[];
  httpRequestMethods: string[];
  queryStringConditions: AlbQueryStringCondition[];
  sourceIpCidrs: string[];
  action: PlannedAction;
}): FrontDoorRuleSummary {
  const conditions: FrontDoorRuleConditionSummary[] = [];
  if (rule.pathPatterns.length > 0) {
    conditions.push({ field: 'path-pattern', values: rule.pathPatterns });
  }
  if (rule.hostPatterns.length > 0) {
    conditions.push({ field: 'host-header', values: rule.hostPatterns });
  }
  for (const h of rule.httpHeaderConditions) {
    conditions.push({ field: 'http-header', values: [`${h.name}: ${h.values.join(', ')}`] });
  }
  if (rule.httpRequestMethods.length > 0) {
    conditions.push({ field: 'http-request-method', values: rule.httpRequestMethods });
  }
  if (rule.queryStringConditions.length > 0) {
    conditions.push({
      field: 'query-string',
      values: rule.queryStringConditions.map(describeQueryStringCondition),
    });
  }
  if (rule.sourceIpCidrs.length > 0) {
    conditions.push({ field: 'source-ip', values: rule.sourceIpCidrs });
  }
  return {
    priority: rule.priority,
    conditions,
    action: describeRuleActionForSummary(rule.action),
  };
}

function describeRuleActionForSummary(action: PlannedAction): string {
  if (action.kind === 'redirect') return `redirect ${action.statusCode}`;
  if (action.kind === 'fixed-response') return `fixed-response ${action.statusCode}`;
  if (action.targets.length === 1) {
    return `forward to ${describeForwardTargetForSummary(action.targets[0]!)}`;
  }
  const weights = action.targets
    .map((t) => `${describeForwardTargetForSummary(t)}@${t.weight}`)
    .join(', ');
  return `forward weighted [${weights}]`;
}

function describeForwardTargetForSummary(t: PlannedForwardTarget): string {
  return t.kind === 'lambda'
    ? `<Lambda: ${displayIdent(t.lambda.logicalId)}>`
    : `<ECS: ${displayStackName(t.serviceTarget)}>`;
}

async function resolvePlaceholderAccount(
  arn: string,
  region: string | undefined,
  profile: string | undefined,
  readFromCfnStack: boolean
): Promise<string> {
  if (!hasTaskRolePlaceholder(arn)) return arn;
  const { STSClient, GetCallerIdentityCommand } = await import('@aws-sdk/client-sts');
  const sts = new STSClient(
    accountLookupStsClientConfig({ region, profile, readFromCfnStack, forRole: true })
  );
  try {
    const identity = await sts.send(new GetCallerIdentityCommand({}));
    const account = identity.Account;
    if (!account) {
      throw new LocalStartServiceError(
        `--assume-role: GetCallerIdentity returned no Account; cannot resolve placeholder ARN ${displayUntrustedValue(arn)}.`
      );
    }
    return fillTaskRolePlaceholders(arn, account, identity.Arn);
  } catch (err) {
    if (err instanceof LocalStartServiceError) throw err;
    const shownArn = displayUntrustedValue(arn);
    const detail = describeAwsFailureForWarn(err, 'STS GetCallerIdentity (task-role placeholder)');
    throw new LocalStartServiceError(
      `--assume-role: STS GetCallerIdentity failed while resolving placeholder ARN ${shownArn}: ${detail}. ` +
        `Pass the ARN explicitly: --assume-role <arn>`
    );
  } finally {
    sts.destroy();
  }
}

export { resolvePlaceholderAccount as resolvePlaceholderAccountForTest };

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
    sessionNameSuffix: 'start-service',
    makeError: (message) => new LocalStartServiceError(message),
    emulateRoleVia,
    roleFlag,
  });
}
/** @internal — test-only: the task-role assume a refused AssumeRole falls back from. */
export { assumeTaskRole as assumeTaskRoleForTest };

export async function resolveFrontDoorPlanAuthGuards(
  plan: FrontDoorPlan,
  stacks: StackInfo[],
  options: EcsServiceEmulatorOptions,
  extraStateProviders: ExtraStateProviders | undefined
): Promise<FrontDoorPlan> {
  const stackNames = pendingAuthGuardStackNames(plan.listeners);
  if (stackNames.length === 0) return plan;
  // No `contexts` entry means no state source; a `loadError` entry means one is active but did not
  // load.
  const contexts = new Map<string, AuthGuardStateContext>();
  if (isStateSourceActive(options, extraStateProviders)) {
    for (const stackName of stackNames) {
      const stack = stacks.find((s) => s.stackName === stackName);
      const region = await resolveCfnFallbackRegion(options, stack?.region);
      const provider = createLocalStateProvider(options, stackName, region, extraStateProviders);
      if (!provider) {
        contexts.set(stackName, { loadError: 'no state provider is available for the stack' });
        continue;
      }
      try {
        const loaded = await provider.load(stackName, stack?.region);
        if (!loaded) {
          const detail = provider.getLastLoadError?.();
          contexts.set(stackName, {
            // `||`, not `??`: an empty last-load error carries no cause.
            loadError: detail || 'the state source returned no state for the stack',
          });
          continue;
        }
        const pseudoParameters = {
          ...derivePseudoParametersFromRegion(loaded.region),
          ...deployedStackNamePseudo(options, stackName),
        };
        contexts.set(stackName, {
          resources: loaded.resources,
          ...(Object.keys(pseudoParameters).length > 0 && { pseudoParameters }),
        });
      } catch (err) {
        // Must rethrow: a guard built without this state would accept any token.
        if (err instanceof AmbiguousEmulatorStateError) throw err;
        contexts.set(stackName, {
          loadError: err instanceof Error ? err.message : String(err),
        });
      } finally {
        provider.dispose();
      }
    }
  }
  return {
    ...plan,
    listeners: resolveFrontDoorAuthGuardIntrinsics(plan.listeners, (name) => contexts.get(name)),
  };
}

export async function createTargetStateProviders(
  target: string,
  stacks: StackInfo[],
  options: EcsServiceEmulatorOptions,
  extraStateProviders: ExtraStateProviders | undefined
): Promise<{
  stateProvider: LocalStateProvider | undefined;
  stateProviderFor: StateProviderForWorkload;
}> {
  const candidate = pickCandidateStack(target, stacks);
  const region = await resolveCfnFallbackRegion(options, candidate?.region);
  const stateProviderFor: StateProviderForWorkload = (workload) =>
    createLocalStateProvider(options, candidate?.stackName ?? '', region, extraStateProviders, {
      workload,
    });
  return { stateProvider: stateProviderFor(UNNAMED_WORKLOAD), stateProviderFor };
}

export type StateProviderForWorkload = (
  workload: AwsEmulatorWorkload
) => LocalStateProvider | undefined;

function ecsContainerNamesOf(stack: StackInfo): string[] {
  const names = new Set<string>();
  for (const resource of Object.values(stack.template.Resources ?? {})) {
    if (resource?.Type !== 'AWS::ECS::TaskDefinition') continue;
    const defs = resource.Properties?.['ContainerDefinitions'];
    if (!Array.isArray(defs)) continue;
    for (const def of defs as unknown[]) {
      const name = (def as Record<string, unknown> | null)?.['Name'];
      if (typeof name === 'string' && name !== '') names.add(name);
    }
  }
  return [...names];
}

export async function loadMixedModeContainerStates(
  ctx: EcsImageResolutionContext,
  stack: StackInfo,
  stateProviderFor: StateProviderForWorkload,
  taskDefinitions?: ReadonlySet<string>
): Promise<void> {
  const groups = mixedModeContainerGroups(stack);
  if (groups.length === 0) return;
  const containerStates: Record<string, ContainerStateContext> = {};
  for (const group of groups) {
    const provider = stateProviderFor(group.workload);
    if (!provider) continue;
    try {
      const state: ContainerStateContext = {};
      const loaded = await provider.load(stack.stackName, stack.region);
      if (loaded) {
        const own = new Set(group.items);
        state.stateResources = await prefetchEcsStateAttributes(provider, loaded.resources, stack, {
          taskDefinitions,
          container: (name) => own.has(name),
        });
      } else {
        const loadError = provider.getLastLoadError?.();
        if (loadError) state.stateLoadFailureMessage = loadError;
      }
      if (provider.resolveTemplateSsmParameters) {
        const ssm = await provider.resolveTemplateSsmParameters(stack.template);
        if (Object.keys(ssm.values).length > 0) state.stateParameters = ssm.values;
        if (ssm.secureStringLogicalIds.length > 0) {
          state.stateSensitiveParameters = ssm.secureStringLogicalIds;
        }
      }
      for (const name of group.items) defineOwnState(containerStates, name, state);
    } finally {
      provider.dispose();
    }
  }
  ctx.containerStates = containerStates;
}

function mixedModeContainerGroups(stack: StackInfo): Array<{
  workload: AwsEmulatorWorkload;
  items: string[];
}> {
  return groupWorkloadsRoutedApart(ecsContainerNamesOf(stack), (containerName) => ({
    containerName,
  }));
}

export function sharedEcsPrefetchScope(
  stack: StackInfo,
  target: string | undefined
): EcsPrefetchScope {
  const grouped = new Set(mixedModeContainerGroups(stack).flatMap((g) => g.items));
  return {
    taskDefinitions: ecsTargetTaskDefinitions(target, stack),
    ...(grouped.size > 0 && { container: (name: string) => !grouped.has(name) }),
  };
}

/** Must be an own data property, even for `__proto__`. */
function defineOwnState(
  map: Record<string, ContainerStateContext>,
  key: string,
  value: ContainerStateContext
): void {
  Object.defineProperty(map, key, { value, enumerable: true, writable: true, configurable: true });
}

export async function buildEcsImageResolutionContext(
  target: string,
  stacks: StackInfo[],
  options: EcsServiceEmulatorOptions,
  stateProvider: LocalStateProvider | undefined,
  opts: {
    suppressStateWarning?: boolean;
    imageOverridden?: boolean;
    stateProviderFor?: StateProviderForWorkload;
  } = {}
): Promise<EcsImageResolutionContext | undefined> {
  const logger = getLogger();
  const candidate = pickCandidateStack(target, stacks);
  if (!candidate) return undefined;

  const needs = detectEcsImageResolutionNeeds(candidate);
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
      // Never log the SDK error's raw `message` at default level.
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
      ...deployedStackNamePseudo(options, candidate.stackName),
    };
  }

  const wantsState =
    needs.needsStateResources || needs.needsEnvOrSecretSubstitution || wantsStateForTaskRole;
  if (stateProvider && wantsState) {
    const loaded = await stateProvider.load(candidate.stackName, candidate.region);
    if (loaded) {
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
      // When the real side is unread, the record's "real-aws" roles are the emulator's: never
      // assume them in real AWS.
      if (loaded.realSideUnread) {
        ctx.ignoreStateForRoles = true;
        ctx.roleRecordRealSideUnread = true;
      }
    } else {
      const loadError = stateProvider.getLastLoadError?.();
      if (loadError) ctx.stateLoadFailureMessage = loadError;
    }
    if (needs.needsEnvOrSecretSubstitution && stateProvider.resolveTemplateSsmParameters) {
      const ssmParameters = await stateProvider.resolveTemplateSsmParameters(candidate.template);
      if (Object.keys(ssmParameters.values).length > 0) ctx.stateParameters = ssmParameters.values;
      if (ssmParameters.secureStringLogicalIds.length > 0) {
        ctx.stateSensitiveParameters = ssmParameters.secureStringLogicalIds;
      }
    }
    if (needs.needsEnvOrSecretSubstitution && opts.stateProviderFor) {
      await loadMixedModeContainerStates(
        ctx,
        candidate,
        opts.stateProviderFor,
        ecsTargetTaskDefinitions(target, candidate)
      );
    }
  } else if (!stateProvider && needs.needsStateResources) {
    if (!opts.suppressStateWarning && !opts.imageOverridden) {
      logger.warn(
        'Container Image references a same-stack AWS::ECR::Repository. Pass a state-source flag ' +
          '(e.g. --from-cfn-stack or a host-provided extension) to substitute the deployed repository URI, ' +
          'or --image-override to build it from a local Dockerfile.'
      );
    }
  } else if (!stateProvider && needs.needsEnvOrSecretSubstitution) {
    if (!opts.suppressStateWarning) {
      logger.warn(
        'Container Environment / Secrets / Command entries contain CloudFormation intrinsics. ' +
          'Pass a state-source flag (e.g. --from-cfn-stack or a host-provided extension) to substitute them against the deployed state; ' +
          'without one an intrinsic Command / EntryPoint / HealthCheck.Command element refuses the run.'
      );
    }
  }

  return ctx;
}

function pickCandidateStack(target: string, stacks: StackInfo[]): StackInfo | undefined {
  return candidateTargetStack(parseEcsTarget(target), target, stacks);
}

function servedStackNames(
  stacks: StackInfo[],
  chosenTargets: readonly string[],
  boots: readonly ServiceBoot[]
): string[] {
  const names = new Set<string>();
  for (const target of [...chosenTargets, ...boots.map((boot) => boot.target)]) {
    const stack = pickCandidateStack(target, stacks);
    if (stack) names.add(stack.stackName);
  }
  return [...names];
}

async function resolveCallerAccountId(
  region: string | undefined,
  profile: string | undefined,
  readFromCfnStack: boolean
): Promise<string | undefined> {
  const { STSClient, GetCallerIdentityCommand } = await import('@aws-sdk/client-sts');
  const sts = new STSClient(accountLookupStsClientConfig({ region, profile, readFromCfnStack }));
  try {
    const identity = await sts.send(new GetCallerIdentityCommand({}));
    return identity.Account;
  } finally {
    sts.destroy();
  }
}

function readEnvOverridesFile(
  filePath: string | undefined
): Record<string, Record<string, string | null> | undefined> | undefined {
  if (!filePath) return undefined;
  let raw: string;
  try {
    raw = readEnvVarsFileText(filePath);
  } catch (err) {
    throw new LocalStartServiceError(
      `Failed to read --env-vars file '${filePath}': ${err instanceof Error ? err.message : String(err)}`
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new LocalStartServiceError(
      `Failed to parse --env-vars file '${filePath}' as JSON: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new LocalStartServiceError(
      `--env-vars file '${filePath}' must contain a JSON object at the top level.`
    );
  }
  return parsed as Record<string, Record<string, string | null> | undefined>;
}

export function logEndpointsBanner(
  perTarget: ReadonlyArray<{ controller?: ServiceController }>,
  frontDoorServers: ReadonlyArray<StartedFrontDoorServer>,
  logger: ReturnType<typeof getLogger>
): void {
  const lines: string[] = [];
  for (const pt of perTarget) {
    const controller = pt.controller;
    if (!controller) continue;
    const activeReplica = controller.runState.replicas.find((r) => !r.shuttingDown);
    const endpoints = activeReplica?.state.publishedEndpoints ?? [];
    if (endpoints.length === 0) continue;
    lines.push(`  ${controller.service.serviceName}`);
    for (const ep of endpoints) {
      const scheme = ep.protocol.toLowerCase() === 'udp' ? 'udp' : 'http';
      const override = ep.overridden ? '  (--host-port override)' : '';
      lines.push(
        `    ${ep.containerName} container port ${ep.containerPort}/${ep.protocol} -> ${scheme}://${formatAuthority(ep.host, ep.hostPort)}${override}`
      );
    }
  }
  if (frontDoorServers.length > 0) {
    lines.push('  ALB front-door');
    for (const s of frontDoorServers) {
      lines.push(`    ${s.scheme}://${formatAuthority(s.host, s.port)}`);
    }
  }
  if (lines.length === 0) return;
  logger.info('Service endpoints:');
  for (const l of lines) logger.info(l);
}

function parsePositiveInt(raw: string, flagName: string): number {
  // `Number`, not `parseInt`, which silently truncates '1.5', '1e6' and '45000abc'.
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new InvalidArgumentError(`${flagName} must be a positive integer (got '${raw}').`);
  }
  return parsed;
}

/** Must match the per-replica subnet allocator, `pickSubnetOctet` in `ecs-service-runner.ts`. */
export const MAX_TASKS_SUBNET_RANGE_CAP = 83;

export function parseMaxTasks(raw: string): number {
  const parsed = parsePositiveInt(raw, '--max-tasks');
  if (parsed > MAX_TASKS_SUBNET_RANGE_CAP) {
    throw new InvalidArgumentError(
      `--max-tasks ${parsed} exceeds the per-replica link-local /24 subnet allocator's range ` +
        `(${MAX_TASKS_SUBNET_RANGE_CAP}). Lower --max-tasks to <= ${MAX_TASKS_SUBNET_RANGE_CAP}.`
    );
  }
  return parsed;
}

export function parseRestartPolicy(raw: string): 'on-failure' | 'always' | 'none' {
  if (raw === 'on-failure' || raw === 'always' || raw === 'none') return raw;
  throw new InvalidArgumentError(
    `--restart-policy must be one of 'on-failure', 'always', or 'none' (got '${raw}').`
  );
}

export function parseShadowReadyTimeout(raw: string): number {
  return parsePositiveInt(raw, '--shadow-ready-timeout');
}

export function resolveShadowReadyTimeoutMs(
  options: { shadowReadyTimeout?: number },
  envPrefix: string,
  env: NodeJS.ProcessEnv = process.env
): number {
  if (typeof options.shadowReadyTimeout === 'number') {
    return options.shadowReadyTimeout;
  }
  const envKey = `${envPrefix}_SHADOW_READY_TIMEOUT_MS`;
  const raw = env[envKey];
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed > 0) {
      return parsed;
    }
    getLogger().warn(
      `${envKey}='${raw}' is not a positive integer; ignoring and using the ` +
        `default ${DEFAULT_SHADOW_READY_TIMEOUT_MS}ms shadow-ready timeout.`
    );
  }
  return DEFAULT_SHADOW_READY_TIMEOUT_MS;
}

/** Passed as container env because only a task role points containers at the shared sidecar. */
export async function resolveServiceDefaultCredentials(
  options: { profile?: string },
  assumedCredentials: { accessKeyId: string } | undefined
): Promise<{ accessKeyId: string; secretAccessKey: string; sessionToken?: string } | undefined> {
  if (assumedCredentials || options.profile) return undefined;
  if (getActiveWorkloadAwsWiring()?.mode === 'emulator') return undefined;
  return resolveHostDefaultCredentials();
}

export async function resolveSharedSidecarCredentials(options: {
  profile?: string;
}): Promise<{ accessKeyId: string; secretAccessKey: string; sessionToken?: string } | undefined> {
  const wiring = getActiveWorkloadAwsWiring();
  if (wiring?.mode === 'emulator') return wiring.emulatorCredentials;
  // Mixed mode: every container can reach the shared sidecar, so it serves only the emulator's
  // keys.
  if (wiring?.mixed) return wiring.mixed.emulatorCredentials;
  if (options.profile) return resolveProfileCredentials(options.profile);
  return resolveHostDefaultCredentials();
}

export function liveReplicaPlatform(
  controller: {
    service: ResolvedEcsService;
    runState: {
      replicas: ReadonlyArray<{ shuttingDown?: boolean; deployedPlatform?: string | undefined }>;
    };
  },
  platformFlag: string | undefined
): string | undefined {
  const live = controller.runState.replicas.find((r) => !r.shuttingDown);
  if (live && 'deployedPlatform' in live) return live.deployedPlatform;
  return resolveEcsTaskPlatform(controller.service.task, platformFlag);
}

function livePlatformForTarget(
  perTarget: ReadonlyArray<{ boot: { target: string }; controller?: ServiceController }>,
  target: string,
  platformFlag: string | undefined
): string | undefined {
  const controller = perTarget.find((pt) => pt.boot.target === target)?.controller;
  return controller ? liveReplicaPlatform(controller, platformFlag) : platformFlag;
}

async function peekServiceForTarget(
  target: string,
  stacks: StackInfo[],
  options: EcsServiceEmulatorOptions,
  extraStateProviders: ExtraStateProviders | undefined,
  logger: ReturnType<typeof getLogger>
): Promise<ResolvedEcsService | undefined> {
  const outcome = await peekServiceOutcome(target, stacks, options, extraStateProviders, logger, {
    rethrowSetupErrors: true,
  });
  return 'service' in outcome ? outcome.service : undefined;
}

class PeekSetupError {
  readonly cause: unknown;
  constructor(cause: unknown) {
    this.cause = cause;
  }
}

async function peekServiceOutcome(
  target: string,
  stacks: StackInfo[],
  options: EcsServiceEmulatorOptions,
  extraStateProviders: ExtraStateProviders | undefined,
  logger: ReturnType<typeof getLogger>,
  opts: { rethrowSetupErrors?: boolean } = {}
): Promise<{ service: ResolvedEcsService } | { error: string }> {
  let stateProvider: ReturnType<typeof createLocalStateProvider> | undefined;
  try {
    try {
      const candidate = pickCandidateStack(target, stacks);
      stateProvider = createLocalStateProvider(
        options,
        candidate?.stackName ?? '',
        await resolveCfnFallbackRegion(options, candidate?.region),
        extraStateProviders,
        { workload: UNNAMED_WORKLOAD }
      );
    } catch (err) {
      if (opts.rethrowSetupErrors) throw new PeekSetupError(err);
      throw err;
    }
    const imageContext: EcsImageResolutionContext | undefined =
      await buildEcsImageResolutionContext(target, stacks, options, stateProvider, {
        suppressStateWarning: true,
      });
    return {
      service: resolveEcsServiceTarget(target, stacks, imageContext, {
        suppressLoadBalancerWarning: true,
      }),
    };
  } catch (err) {
    if (err instanceof PeekSetupError) throw err.cause;
    const error = err instanceof Error ? err.message : String(err);
    logger.debug(`Service peek failed for ${displayStackName(target)}: ${error}.`);
    return { error };
  } finally {
    if (stateProvider) stateProvider.dispose();
  }
}

/**
 * go-to-k/cdk-local#1065 — the reason a reload must not rebuild or roll
 * `target` (`refusal`, absent when it may), plus the peeked `service` so the
 * caller reuses the one peek (for the rebuild platform). It refuses when the
 * re-synthesized service (resolved with its own state, as the roll would)
 * cannot be resolved at all, or has an image that cannot be resolved and that
 * the target's `--image-override` (`overridden`) does not replace. An
 * override covers the representative container only.
 *
 * @internal — exported for unit tests; `peek` is the test seam.
 */
export async function reloadImageRefusal(args: {
  target: string;
  stacks: StackInfo[];
  options: EcsServiceEmulatorOptions;
  extraStateProviders: ExtraStateProviders | undefined;
  logger: ReturnType<typeof getLogger>;
  overridden: boolean;
  peek?: typeof peekServiceOutcome;
}): Promise<{ refusal?: string; service?: ResolvedEcsService }> {
  const peek = args.peek ?? peekServiceOutcome;
  const outcome = await peek(
    args.target,
    args.stacks,
    args.options,
    args.extraStateProviders,
    args.logger
  );
  if ('error' in outcome) {
    return { refusal: `The re-synthesized service could not be resolved: ${outcome.error}` };
  }
  const { service } = outcome;
  const representative =
    service.task.containers.find((c) => c.essential) ?? service.task.containers[0];
  try {
    assertEcsTaskImagesResolvable(
      service.task,
      new Set(args.overridden && representative ? [representative.name] : [])
    );
    return { service };
  } catch (err) {
    return { refusal: err instanceof Error ? err.message : String(err), service };
  }
}

function warnReloadRefused(
  logger: ReturnType<typeof getLogger>,
  target: string,
  reason: string
): void {
  logger.warn(
    `Reload of ${displayStackName(target)} refused; keeping the previous replica(s) serving. ${reason}`
  );
}

export async function reloadPlatformFor(args: {
  target: string;
  stacks: StackInfo[];
  options: EcsServiceEmulatorOptions;
  extraStateProviders: ExtraStateProviders | undefined;
  logger: ReturnType<typeof getLogger>;
  livePlatform: string | undefined;
  peek?: typeof peekServiceForTarget;
}): Promise<string | undefined> {
  if (args.options.platform) return args.options.platform;
  const peek = args.peek ?? peekServiceForTarget;
  const service = await peek(
    args.target,
    args.stacks,
    args.options,
    args.extraStateProviders,
    args.logger
  );
  return service ? resolveEcsTaskPlatform(service.task, undefined) : args.livePlatform;
}

/**
 * Issue #238 — boot-time `--image-override` resolution + build pass.
 * Walks every booted service target's representative container image
 * to identify the pinned set (ECR / public-registry pin — the same
 * anchor `isLocalCdkAssetImage` uses), feeds the pinned set + raw
 * `--image-override` / `--image-build-arg` / `--image-build-secret` /
 * `--image-target` / `--no-interactive-overrides` flag values into
 * the engine ({@link resolveImageOverrides}), then `docker build`s
 * every covered Dockerfile via {@link runImageOverrideBuilds} and
 * returns the per-target local-tag map the boot path threads into
 * each runner.
 *
 * Sequential by design — most overrides share a base image, and the
 * engine's deterministic tag plus BuildKit's layer cache make
 * sequential builds nearly as fast as a parallel fan-out while
 * keeping the build log readable. Throws on a parser / picker /
 * build failure; the outer try/finally tears down what was set up.
 *
 * The boot prompt is fired only when STDIN+STDOUT are TTYs AND
 * `--no-interactive-overrides` is unset; non-TTY contexts silently
 * skip the prompt and rely on whatever the explicit flags resolved.
 *
 * @internal — exported for the go-to-k/cdkd#8418 unit rows only; not part of
 * the host surface.
 */
export async function resolveAndBuildImageOverrides(
  args: ImageOverrideSelectArgs
): Promise<{ tags: Map<string, string>; overrides: ImageOverrideMap }> {
  return buildImageOverrides(await selectImageOverrides(args));
}

export interface ImageOverrideSelectArgs {
  perTarget: string[];
  stacks: StackInfo[];
  options: EcsServiceEmulatorOptions;
  extraStateProviders: ExtraStateProviders | undefined;
  logger: ReturnType<typeof getLogger>;
}

export interface ImageOverrideSelection {
  overrides: ImageOverrideMap;
  platformByTarget: Map<string, string | undefined>;
}

/**
 * The selection half of {@link resolveAndBuildImageOverrides}: the peek, flag
 * parsing, the boot prompt, the orphan check, the image refusal and
 * `--strict-overrides`. It builds nothing and needs no credential, network or
 * front-door, so the boot runs it before any of those (go-to-k/cdk-local#1065)
 * and builds later.
 *
 * @internal
 */
export async function selectImageOverrides(
  args: ImageOverrideSelectArgs
): Promise<ImageOverrideSelection> {
  const { perTarget, stacks, options, extraStateProviders, logger } = args;

  const resolvedForPeek: Array<{ target: string; service: ResolvedEcsService }> = [];
  for (const target of perTarget) {
    const service = await peekServiceForTarget(
      target,
      stacks,
      options,
      extraStateProviders,
      logger
    );
    if (service) resolvedForPeek.push({ target, service });
  }
  const pinnedEntries = listPinnedTargets(resolvedForPeek);
  const pinnedTargets: string[] = pinnedEntries.map((e) => e.target);
  const pinnedLabels = new Map<string, string>();
  const pinnedAliases = new Map<string, string[]>();
  for (const entry of pinnedEntries) {
    if (entry.label !== undefined) pinnedLabels.set(entry.target, entry.label);
    pinnedAliases.set(entry.target, entry.aliases);
  }

  const rawFlags = canonicalizeImageOverrideKeys(
    parseImageOverrideFlags({
      ...(options.imageOverride && { imageOverride: options.imageOverride }),
      ...(options.imageBuildArg && { imageBuildArg: options.imageBuildArg }),
      ...(options.imageBuildSecret && { imageBuildSecret: options.imageBuildSecret }),
      ...(options.imageTarget && { imageTarget: options.imageTarget }),
      ...(options.imageContext && { imageContext: options.imageContext }),
    }),
    pinnedAliases,
    perTarget
  );

  // Per-service build flags must not short-circuit: the orphan validator has to reject unmatched
  // ones.
  if (
    pinnedTargets.length === 0 &&
    rawFlags.explicit.size === 0 &&
    rawFlags.pickerPaths.length === 0 &&
    rawFlags.perService.size === 0
  ) {
    for (const { service } of resolvedForPeek) assertEcsTaskImagesResolvable(service.task);
    return { overrides: new Map(), platformByTarget: new Map() };
  }

  const noInteractive = options.interactiveOverrides === false;
  const overrides = await resolveImageOverrides({
    rawFlags,
    pinnedTargets,
    pinnedLabels,
    interactiveBootPrompt: true,
    noInteractive,
  });

  enforceImageOverrideOrphans(rawFlags, overrides);

  for (const { target, service } of resolvedForPeek) {
    const representative =
      service.task.containers.find((c) => c.essential) ?? service.task.containers[0];
    assertEcsTaskImagesResolvable(
      service.task,
      new Set(overrides.has(target) && representative ? [representative.name] : [])
    );
  }

  // Must run before any boot: the post-boot check is too late to stop an uncovered pin being
  // pulled.
  enforceStrictOverrides(
    options.strictOverrides === true,
    pinnedTargets.filter((t) => !overrides.has(t))
  );

  if (overrides.size === 0) return { overrides: new Map(), platformByTarget: new Map() };

  const platformByTarget = new Map(
    resolvedForPeek.map(({ target, service }) => [
      target,
      resolveEcsTaskPlatform(service.task, options.platform),
    ])
  );
  return { overrides, platformByTarget };
}

/**
 * The build half of {@link resolveAndBuildImageOverrides}: `docker build`s
 * every covered Dockerfile and returns the per-target local tags.
 *
 * @internal
 */
export async function buildImageOverrides(
  selection: ImageOverrideSelection
): Promise<{ tags: Map<string, string>; overrides: ImageOverrideMap }> {
  const { overrides, platformByTarget } = selection;
  if (overrides.size === 0) return { tags: new Map(), overrides };
  const tags = await runImageOverrideBuilds(overrides, platformByTarget);
  return { tags, overrides };
}

export function enforceStrictOverrides(
  strict: boolean,
  uncoveredPinnedTargets: readonly string[]
): void {
  if (!strict) return;
  if (uncoveredPinnedTargets.length === 0) return;
  throw new LocalStartServiceError(
    `--strict-overrides set, but ${uncoveredPinnedTargets.length} pinned target(s) ` +
      `remain uncovered: ${uncoveredPinnedTargets.join(', ')}. Pass --image-override ` +
      '<service>=<dockerfile> for each, drop --strict-overrides, or drop ' +
      '--from-cfn-stack to iterate on local CDK assets.'
  );
}

/** Build per call: the host installs the embed config at factory time, after import. */
export function ecsClusterOption(): Option {
  return new Option(
    '--cluster <name>',
    'Cluster name surfaced to ECS_CONTAINER_METADATA_URI_V4 and used as the docker network prefix'
  ).default(getEmbedConfig().resourceNamePrefix);
}

export function addEcsAssumeRoleOptions(
  cmd: Command,
  config: EcsAssumeRoleOptionsConfig = {}
): Command {
  const legacyAlias = config.legacyAssumeTaskRoleAlias ?? true;
  const sharedDescription =
    "Assume the task definition's TaskRoleArn (or the supplied ARN) and forward STS-issued temp " +
    'credentials via the metadata sidecar so containers run with the deployed task role. ' +
    "Bare flag uses the template's TaskRoleArn; pass an explicit ARN to override. ";
  if (legacyAlias) {
    cmd.addOption(
      new Option(
        '--assume-task-role [arn]',
        sharedDescription +
          'DEPRECATED alias of `--assume-role`; both forms work, but `--assume-role` is the ' +
          'cross-command name and will become the only form in a future release.'
      )
    );
  }
  return cmd
    .addOption(
      new Option(
        '--assume-role [arn]',
        sharedDescription +
          (legacyAlias
            ? 'Cross-command alias matching the same flag on `invoke` / `invoke-agentcore` / ' +
              '`start-api`; supersedes the older `--assume-task-role` (which still works).'
            : 'Same flag as on `invoke` / `invoke-agentcore` / `start-api`.')
      )
    )
    .addOption(emulateRoleViaOption('--assume-role'));
}

export interface EcsAssumeRoleOptionsConfig {
  readonly legacyAssumeTaskRoleAlias?: boolean;
}

let assumeTaskRoleDeprecationWarned = false;

/** @internal — test-only. */
export function __resetAssumeTaskRoleDeprecationLatch(): void {
  assumeTaskRoleDeprecationWarned = false;
}

function isTaskRoleInEffect(options: {
  assumeTaskRole?: string | boolean;
  assumeRole?: string | boolean;
}): boolean {
  const effective = resolveEcsAssumeRoleOption(options);
  return effective === true || typeof effective === 'string';
}

export function resolveEcsAssumeRoleOption(options: {
  assumeTaskRole?: string | boolean;
  assumeRole?: string | boolean;
}): string | boolean | undefined {
  if (options.assumeRole !== undefined) {
    return options.assumeRole;
  }
  if (options.assumeTaskRole !== undefined) {
    if (!assumeTaskRoleDeprecationWarned) {
      assumeTaskRoleDeprecationWarned = true;
      getLogger().warn(
        '--assume-task-role is deprecated; use --assume-role instead. ' +
          'Both forms continue to work, but --assume-role is the cross-command name.'
      );
    }
    return options.assumeTaskRole;
  }
  return undefined;
}

export function addCommonEcsServiceOptions(
  cmd: Command,
  config: EcsAssumeRoleOptionsConfig = {}
): Command {
  addAwsEndpointOptions(cmd);
  cmd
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
    );
  addEcsAssumeRoleOptions(cmd, config);
  cmd
    .addOption(
      new Option('--no-pull', 'Skip docker pull for every container image and the metadata sidecar')
    )
    .addOption(
      new Option(
        '--no-build',
        'Skip docker build on the local CDK-asset path for every container (use the previously-built tag). ' +
          'Requires the deterministic tag to already be in the local registry; errors with an actionable ' +
          'message when missing. No-op for ECR-pull / public-registry images. Per-container --image-override ' +
          'mappings take precedence (the override tag is used as-is, --no-build does not apply). Compatible with --no-pull.'
      )
    )
    .addOption(
      new Option(
        '--ecr-role-arn <arn>',
        'Role ARN to assume before authenticating against ECR for cross-account / centralized registries.'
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
        '--max-tasks <n>',
        'Hard cap on local replica count. Caps the template DesiredCount so local dev machines ' +
          "don't run an unbounded number of containers. Cannot exceed " +
          `${MAX_TASKS_SUBNET_RANGE_CAP} due to the per-replica link-local /24 subnet allocator's range.`
      )
        .default(3)
        .argParser(parseMaxTasks)
    )
    .addOption(
      new Option(
        '--restart-policy <policy>',
        "How to react when an essential container exits. 'on-failure' (default) restarts only " +
          "on non-zero exit; 'always' restarts on every exit; 'none' shuts the replica down " +
          'and runs the service degraded.'
      )
        .default('on-failure')
        .argParser(parseRestartPolicy)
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
    )
    .addOption(
      new Option(
        '--no-logs',
        'Disable foreground streaming of each replica container stdout/stderr. By default every ' +
          'booted replica streams its docker logs to the host terminal with a ' +
          '[svc=<service> r=<replica-index> c=<container>] prefix (parity with `run-task`). ' +
          'Pass --no-logs for multi-replica / multi-service runs whose interleaved log volume ' +
          'is unreadable; `docker logs -f <id>` in a separate terminal stays available.'
      )
    )
    .addOption(
      new Option(
        '--shadow-ready-timeout <ms>',
        "Issue #265 — milliseconds the `--watch` rolling primitive waits for a shadow replica's " +
          'first essential-container port to accept a TCP connection before swapping Cloud Map + ' +
          'front-door registrations off the old replica. Defaults to 60000 (60s) which covers ' +
          'realistic prod-shaped Node app cold-starts (TS->JS compile, full node_modules graph, ' +
          'framework boot, DB pool init). Bump higher when the reload log surfaces ' +
          `"TCP probe ${'<ip>:<port>'} did not accept within ${'<N>ms'}" — typical for Java / ` +
          'heavy ORM init / `--inspect-brk` attach pauses. Honored by ' +
          `--watch on \`${getEmbedConfig().binaryName} start-service\` and \`${getEmbedConfig().binaryName} start-alb\`. ` +
          `Env var: \`${getEmbedConfig().envPrefix}_SHADOW_READY_TIMEOUT_MS\` (flag wins over env).`
      ).argParser(parseShadowReadyTimeout)
    );

  [...commonOptions(), ...appOptions(), ...contextOptions].forEach((opt) => cmd.addOption(opt));
  cmd.addOption(regionOption);
  return cmd;
}

export function addImageOverrideOptions(cmd: Command): Command {
  return cmd
    .addOption(
      new Option(
        '--image-override <service=dockerfile or dockerfile>',
        "Replace a service target's deployed-registry image with a local `docker build` of the " +
          'supplied Dockerfile (repeatable). Two forms: <service>=<dockerfile> binds the service ' +
          'explicitly; a bare <dockerfile> opens a multi-select picker against the still-uncovered ' +
          'pinned targets (one Dockerfile across N services). Mix freely. Lets `--from-cfn-stack` ' +
          'still reach real AWS state while you iterate locally on the application container.'
      ).argParser(collectRepeated)
    )
    .addOption(
      new Option(
        '--image-build-arg <KEY=VAL>',
        'Global `docker build --build-arg KEY=VAL` pair applied to every --image-override build ' +
          '(repeatable). Lets a CDK Dockerfile that branches on an ARG (env target, base image tag, ' +
          'package mirror) honor that ARG locally without editing the Dockerfile.'
      ).argParser(collectRepeated)
    )
    .addOption(
      new Option(
        '--image-build-secret <id=src>',
        'Global `docker build --secret id=<id>,src=<src>` entry applied to every --image-override ' +
          'build (repeatable). Enables `RUN --mount=type=secret,id=<id>` in the Dockerfile — the ' +
          'standard private-registry / npm-token recipe (e.g. ' +
          '`--image-build-secret npmrc=./.npmrc`).'
      ).argParser(collectRepeated)
    )
    .addOption(
      new Option(
        '--image-target <stage or svc=stage>',
        'Repeatable. Bare `<stage>` is a global --target for every --image-override build; ' +
          '`<service>=<stage>` (issue #240) scopes the --target to one overridden target so a ' +
          'monorepo with different multi-stage Dockerfiles per service can stop each at its own ' +
          'intermediate stage. Per-service form overrides the global on the named target.'
      ).argParser(collectRepeated)
    )
    .addOption(
      new Option(
        '--image-context <dir or svc=dir>',
        'Repeatable. The `docker build` context for --image-override builds whose Dockerfile lives ' +
          'below it (a monorepo whose apps share code: --image-override Svc=apps/api/Dockerfile ' +
          '--image-context Svc=.). Bare `<dir>` applies to every overridden target; ' +
          '`<service>=<dir>` scopes it to one and overrides the global. Default: the ' +
          "Dockerfile's directory."
      ).argParser(collectRepeated)
    )
    .addOption(
      new Option(
        '--no-interactive-overrides',
        'Suppress the interactive boot prompt that walks each pinned target asking for a Dockerfile ' +
          'path, and the multi-select prompt fired by `--image-override <dockerfile>` (picker form). ' +
          'Useful for CI / scripted invocations.'
      )
    )
    .addOption(
      new Option(
        '--strict-overrides',
        'Fail fast at boot when any pinned target remains uncovered after `--image-override` + the ' +
          'boot prompt resolve. Off by default; the boot WARN per uncovered pinned target still ' +
          'fires regardless.'
      ).default(false)
    );
}

export function isBareAssumeRole(options: {
  assumeTaskRole?: string | boolean;
  assumeRole?: string | boolean;
}): boolean {
  return (options.assumeRole ?? options.assumeTaskRole) === true;
}

/**
 * Mixed mode assumes the task role in real AWS, but the record's IAM is the emulator's unless IAM
 * is "real-aws".
 */
export function taskRoleRecordIsEmulatorSide(): boolean {
  return getActiveWorkloadAwsWiring()?.mixed !== undefined && isAwsServiceRoutedToEmulator('IAM');
}

export function emulatorCopyTaskRoleMessage(logicalId: string): string {
  return (
    `--assume-role passed without an ARN, but in AWS Emulator mixed mode the task role ${displayIdent(logicalId)}'s ` +
    'deployed record is AWS Emulator\'s copy (the real stack lacks it, or IAM is not marked "real-aws"), and the role is ' +
    "assumed in real AWS. Pass the real role's ARN: --assume-role <arn>"
  );
}

export function warnIfTaskRoleIsLogicalId(
  task: Pick<ResolvedEcsTask, 'taskRoleUnresolved'>,
  stateProvider: unknown,
  imageContext?: Pick<EcsImageResolutionContext, 'ignoreStateForRoles' | 'roleRecordRealSideUnread'>
): void {
  if (task.taskRoleUnresolved === undefined) return;
  const { logicalId, reason } = task.taskRoleUnresolved;
  const id = displayIdent(logicalId);
  const explicit = "or pass the ARN explicitly: --assume-role '<arn>'.";
  let why: string;
  if (!stateProvider) {
    why =
      `without a state-source flag (e.g. --from-cfn-stack) ${getEmbedConfig().binaryName} cannot read the name it was deployed under. ` +
      `A role CDK names for you is deployed as '<Stack>-<LogicalId>-<suffix>', where AssumeRole fails: pass a state-source flag, ${explicit}`;
  } else if (imageContext?.roleRecordRealSideUnread) {
    why =
      "in AWS Emulator mixed mode the stack could not be read from real AWS, so the record holds only the emulator's role, which is not assumed in real AWS. " +
      `Deploy the stack to real AWS too, ${explicit}`;
  } else if (imageContext?.ignoreStateForRoles || taskRoleRecordIsEmulatorSide()) {
    why =
      "in AWS Emulator mixed mode the task role is assumed in real AWS, but the state record's IAM roles are the emulator's, so it is not read. " +
      `Mark IAM as a "real-aws" exception under Parameters (AWS_ENDPOINT_URL_IAM), ${explicit}`;
  } else if (reason === 'path-not-literal') {
    why = `the template's Path for it is not a literal IAM path, so its ARN cannot be built from the stack's record. Pass the ARN explicitly: --assume-role '<arn>'.`;
  } else {
    why = `the state source has no record of it (is the stack deployed?). Deploy the stack first, ${explicit}`;
  }
  getLogger().warn(
    `--assume-role: TaskRoleArn references the same-stack role ${id}, so a role named ${id} is assumed: ${why}`
  );
}

/**
 * A guard on any spelling of the path applies, so a slash or encoded variant cannot reach a
 * guarded rule's backend through an unguarded rule.
 */
export function routeWithVariantGuards(
  req: AlbRequestMatch,
  ruleRoutes: AlbPathRule<RouteAction>[],
  defaultRoute: RouteAction | undefined
): RouteAction | undefined {
  const primary = matchAlbPathRule(req, ruleRoutes) ?? defaultRoute;
  if (!primary || primary.auth) return primary;
  for (const path of pathAuthVariants(req.path)) {
    const guarded = (matchAlbPathRule({ ...req, path }, ruleRoutes) ?? defaultRoute)?.auth;
    if (guarded) return { ...primary, auth: guarded };
  }
  return primary;
}

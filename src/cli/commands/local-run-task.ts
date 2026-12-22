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
  assumeTaskRole?: string | boolean;
  assumeRole?: string | boolean;
  emulateRoleVia?: string;
  pull: boolean;
  build: boolean;
  ecrRoleArn?: string;
  hostPort?: string[];
  platform?: string;
  keepRunning: boolean;
  detach: boolean;
  fromCfnStack?: string | boolean;
  stackRegion?: string;
  imageOverride?: string[];
  imageBuildArg?: string[];
  imageBuildSecret?: string[];
  imageTarget?: string | string[];
  imageContext?: string | string[];
  interactiveOverrides?: boolean;
  strictOverrides?: boolean;
  [key: string]: unknown;
}

export interface CreateLocalRunTaskCommandOptions {
  extraStateProviders?: ExtraStateProviders;
  embedConfig?: CdkLocalEmbedConfig;
}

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
  let stateProvider: LocalStateProvider | undefined;
  let profileCredsFile: ProfileCredentialsFile | undefined;
  let detachedTaskStarted = false;

  // Single-flight: SIGINT and `finally` both call this; concurrent runs would double-remove
  // containers and corrupt `state`.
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

    const candidate = pickCandidateStack(resolvedTarget, stacks);
    const stateRegion = await resolveCfnFallbackRegion(options, candidate?.region);
    const stateProviderFor: StateProviderForWorkload = (workload) =>
      createLocalStateProvider(
        options,
        candidate?.stackName ?? '',
        stateRegion,
        extraStateProviders,
        { workload }
      );
    stateProvider = stateProviderFor(UNNAMED_WORKLOAD);

    const imageContext = await buildEcsImageResolutionContext(
      candidate,
      stateProvider,
      options,
      stateProviderFor,
      resolvedTarget
    );
    const task = resolveEcsTaskTarget(resolvedTarget, stacks, imageContext);
    // Select overrides before cross-stack reads, credentials, network or containers, so an
    // unresolvable image refuses first. Build later.
    const imageOverrideSelection = await selectRunTaskImageOverride({
      task,
      target: resolvedTarget,
      options,
      cwd: process.cwd(),
    });
    logger.info(
      `Target: ${displayStackName(`${task.stack.stackName}/${task.taskDefinitionLogicalId}`)} (family=${displayIdent(task.family)}, containers=${task.containers.length})`
    );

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
    // Must refuse before any credential, network or container work: an unresolved command element
    // would run a different command.
    assertEcsTaskCommandsResolved(task);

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

    const sidecarCredentials = await resolveSidecarCredentials(options, assumedCredentials);

    // Write the credentials file just before the run, so a refused run never puts credentials on
    // disk.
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
    // Mixed mode: every container can reach the sidecar, so it serves emulator keys; real role
    // credentials go only to "real-aws" containers.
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

    const imageOverrideResult = await buildRunTaskImageOverride(imageOverrideSelection);
    if (imageOverrideResult.imageOverrideByContainer) {
      runOpts.imageOverrideByContainer = imageOverrideResult.imageOverrideByContainer;
    }
    // Refuse an unpullable image before the task network or any container exists, and before the
    // WARN below.
    assertEcsTaskImagesResolvable(task, runOpts.imageOverrideByContainer);
    if (!imageOverrideResult.imageOverrideByContainer && imageOverrideResult.pinnedUncovered) {
      logger.warn(
        'Task definition image is pinned to a deployed registry; local source edits will not take ' +
          'effect. Pass --image-override <dockerfile> to rebuild it from local source.'
      );
    }

    // The studio serve-manager keys on this "running" banner to mark a task-def Run as running.
    if (!options.detach) {
      runOpts.onReady = (): void => {
        logger.info(
          `Task running (family=${task.family}); streaming container logs. Stop with Ctrl-C.`
        );
      };
    }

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
      // Call `keepTempFiles` first: detached containers mount these files, and the exit hook would
      // otherwise remove them.
      const keptDirs = getActiveWorkloadAwsWiring()?.keepTempFiles?.() ?? [];
      logger.info(
        `Task containers started in detached mode; ${getEmbedConfig().binaryName} is exiting.`
      );
      logger.info(
        `Use 'docker ps --filter network=${result.state.network?.networkName ?? '<network>'}' to inspect; ` +
          `tear down with 'docker rm -f' and 'docker network rm'.`
      );
      // A container in a loopback forwarder's namespace has no endpoint of its own, so the `docker
      // ps` network filter above lists only the forwarders.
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
    // Keep signal handlers until cleanup ends, so ^C joins it. A `--detach` run that failed while
    // starting must also clean up.
    if (!options.detach || !detachedTaskStarted) {
      await cleanup();
    }
    if (sigintHandler) process.off('SIGINT', sigintHandler);
    if (sigtermHandler) process.off('SIGTERM', sigtermHandler);
  }
}

class PlaceholderAccountError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlaceholderAccountError';
    Object.setPrototypeOf(this, PlaceholderAccountError.prototype);
  }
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
      throw new PlaceholderAccountError(
        `--assume-task-role: GetCallerIdentity returned no Account; cannot resolve placeholder ARN ${displayUntrustedValue(arn)}. ` +
          `Pass the ARN explicitly: --assume-task-role <arn>`
      );
    }
    return fillTaskRolePlaceholders(arn, account, identity.Arn);
  } catch (err) {
    // Never print the raw SDK error. Re-raise our own PlaceholderAccountError intact: it carries
    // the remedy.
    if (err instanceof PlaceholderAccountError) throw err;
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
    sessionNameSuffix: 'run-task',
    emulateRoleVia,
    roleFlag,
  });
}
/** @internal — test-only: the task-role assume a refused AssumeRole falls back from. */
export { assumeTaskRole as assumeTaskRoleForTest };

export async function buildEcsImageResolutionContext(
  candidate: StackInfo | undefined,
  stateProvider: LocalStateProvider | undefined,
  options: LocalRunTaskOptions,
  stateProviderFor?: StateProviderForWorkload,
  target?: string
): Promise<EcsImageResolutionContext | undefined> {
  const logger = getLogger();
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
      // Never put the SDK error `message` in a default-level log; use describeAwsFailureForWarn.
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
      // Mixed mode with real AWS unread: recorded "real-aws" roles are the emulator's and must
      // never be assumed in real AWS.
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
      // Keeps decrypted SecureString values off the `docker run` argv.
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
 * Must pick the stack by the same rule as `resolveEcsTaskTarget`, or a Stage target silently runs
 * with no state source.
 */
function pickCandidateStack(target: string, stacks: StackInfo[]): StackInfo | undefined {
  return candidateTargetStack(parseEcsTarget(target), target, stacks);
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

export async function resolveSidecarCredentials(
  options: { profile?: string },
  assumedCredentials:
    | { accessKeyId: string; secretAccessKey: string; sessionToken?: string }
    | undefined
): Promise<{ accessKeyId: string; secretAccessKey: string; sessionToken?: string } | undefined> {
  const wiring = getActiveWorkloadAwsWiring();
  if (wiring?.mode === 'emulator') {
    return emulatorIssuedCredentials(assumedCredentials) ?? wiring.emulatorCredentials;
  }
  if (assumedCredentials) return assumedCredentials;
  if (options.profile) return resolveProfileCredentials(options.profile);
  return resolveHostDefaultCredentials();
}

/**
 * Return undefined when a role is assumed: file or env keys would win over the sidecar's in the
 * SDK credential chain.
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

export interface RunTaskImageOverrideResult {
  imageOverrideByContainer?: Map<string, string>;
  pinnedUncovered?: boolean;
}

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

export async function resolveRunTaskImageOverride(
  args: RunTaskImageOverrideArgs
): Promise<RunTaskImageOverrideResult> {
  return buildRunTaskImageOverride(await selectRunTaskImageOverride(args));
}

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

export type RunTaskImageOverrideSelection =
  | { result: RunTaskImageOverrideResult }
  | {
      args: RunTaskImageOverrideArgs;
      overrides: Awaited<ReturnType<typeof resolveImageOverrides>>;
      pinned: boolean;
      uncovered: string[];
    };

export async function selectRunTaskImageOverride(
  args: RunTaskImageOverrideArgs
): Promise<RunTaskImageOverrideSelection> {
  const { task, target, options, cwd } = args;
  const essential = task.containers.find((c) => c.essential) ?? task.containers[0];
  const pinned = essential !== undefined && essential.image.kind !== 'cdk-asset';
  const pinnedTargets = pinned ? [target] : [];
  const pinnedLabels = new Map<string, string>();
  if (pinned) pinnedLabels.set(target, `${task.stack.stackName}/${task.taskDefinitionLogicalId}`);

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

  // Build-input flags must block this short-circuit so the orphan check still catches a forgotten
  // `--image-override`.
  if (
    pinnedTargets.length === 0 &&
    rawFlags.explicit.size === 0 &&
    rawFlags.pickerPaths.length === 0 &&
    rawFlags.perService.size === 0
  ) {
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

  // Run before `--strict-overrides` and any build, so an unresolvable image refuses with its own
  // message.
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

export async function buildRunTaskImageOverride(
  selection: RunTaskImageOverrideSelection
): Promise<RunTaskImageOverrideResult> {
  if ('result' in selection) return selection.result;
  const { args, overrides, pinned, uncovered } = selection;
  const { task, target, options } = args;
  const essential = task.containers.find((c) => c.essential) ?? task.containers[0];
  const tags = await runImageOverrideBuilds(
    overrides,
    new Map([[target, resolveEcsTaskPlatform(task, options.platform)]])
  );
  const tag = tags.get(target);
  if (tag !== undefined && essential !== undefined) {
    return { imageOverrideByContainer: new Map([[essential.name, tag]]) };
  }
  return { pinnedUncovered: pinned && uncovered.length > 0 };
}

export function addRunTaskSpecificOptions(cmd: Command): Command {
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
  addImageOverrideOptions(cmd);
  return cmd;
}

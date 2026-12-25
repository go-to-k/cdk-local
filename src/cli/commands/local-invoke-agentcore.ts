import { execFile as execFileCb } from 'node:child_process';
import {
  addAwsEndpointOptions,
  emulateRoleViaOption,
  warnIfEmulateRoleViaUnused,
} from '../options.js';
import {
  takeAwsEmulatorStateSourceHint,
  activateWorkloadAwsWiring,
  logMixedModeForWorkload,
  getActiveWorkloadAwsWiring,
  keepEmulatorIssuedCredentials,
  stateRoleRecordIsEmulatorSide,
} from '../../local/workload-aws-wiring.js';
import { attachLoopbackForwarder } from '../../local/docker-runner.js';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path, { dirname } from 'node:path';
import { promisify } from 'node:util';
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
import { displayIdent, displayStackName } from '../../utils/ident-display.js';
import {
  applyRoleArnIfSet,
  AssumeRoleFailure,
  mixedModeRoleRefusal,
  describeRejectedRoleArn,
  isIamRoleArn,
  refusedRoleArnMessage,
} from '../../utils/role-arn.js';
import { emulateRoleAfterDeniedAssume } from '../../utils/role-permission-emulation.js';
import { getDockerCmd } from '../../utils/docker-cmd.js';
import { dockerImageOperand } from '../../utils/docker-image-operand.js';
import { CdkLocalError, withErrorHandling } from '../../utils/error-handler.js';
import { listTargets } from '../../local/target-lister.js';
import { resolveSingleTarget } from '../../local/target-picker.js';
import { Synthesizer, type SynthesisOptions } from '../../synthesis/synthesizer.js';
import { withNestedStacks } from '../../synthesis/nested-stacks.js';
import { resolveApp, resolveWatchConfig } from '../config-loader.js';
import { readCdkPathOrUndefined } from '../cdk-path.js';
import { createFileWatcher, type FileWatcher } from '../../local/file-watcher.js';
import { createReloadQueue, stopWatchReloads, type ReloadQueue } from '../../local/reload-queue.js';
import {
  classifySourceChange,
  promoteSoftReloadOnPlatformChange,
  type ReloadAssetContext,
  type ReloadVerdict,
} from '../../local/source-change-classifier.js';

export { promoteSoftReloadOnPlatformChange };
import { createWatchPredicates } from './local-start-api.js';
import {
  createLocalStateProvider,
  resolveCfnFallbackRegion,
  type ExtraStateProviders,
  isCfnFlagPresent,
  deployedStackNamePseudo,
} from './local-state-source.js';
import type { LocalStateProvider, LocalStateRecord } from '../../local/local-state-provider.js';
import type { StackInfo } from '../../synthesis/assembly-reader.js';
import {
  getEmbedConfig,
  setEmbedConfig,
  type CdkLocalEmbedConfig,
} from '../../local/embed-config.js';
import {
  AGENTCORE_A2A_PROTOCOL,
  AGENTCORE_AGUI_PROTOCOL,
  AGENTCORE_MCP_PROTOCOL,
  agentCoreTargetWorkload,
  pickAgentCoreCandidateStack,
  resolveAgentCoreTarget,
  type AgentCoreCodeArtifact,
  type ResolvedAgentCoreRuntime,
} from '../../local/agentcore-resolver.js';
import { buildAgentCoreCodeImage } from '../../local/agentcore-code-build.js';
import { downloadAndExtractS3Bundle } from '../../local/agentcore-s3-bundle.js';
import {
  signAgentCoreInvocation,
  type SigV4Credentials,
} from '../../local/agentcore-sigv4-sign.js';
import {
  invokeAgentCore,
  waitForAgentCorePing,
  type AgentCoreInvokeResult,
} from '../../local/agentcore-client.js';
import {
  mcpInvokeOnce,
  MCP_CONTAINER_PORT,
  MCP_PATH,
  type McpInvokeResult,
  type McpJsonRpcRequest,
} from '../../local/agentcore-mcp-client.js';
import {
  a2aInvokeOnce,
  A2A_CONTAINER_PORT,
  A2A_PATH,
  type A2aInvokeResult,
  type A2aJsonRpcRequest,
} from '../../local/agentcore-a2a-client.js';
import { invokeAgentCoreWs, type AgentCoreWsResult } from '../../local/agentcore-ws-client.js';
import { createJwksCache, verifyJwtViaDiscovery } from '../../local/cognito-jwt.js';
import {
  readEnvVarsFileText,
  resolveEnvVars,
  type EnvOverrideFile,
} from '../../local/env-resolver.js';
import { prefetchStateAttributes } from '../../local/state-attribute-readback.js';
import {
  substituteAgainstStateAsync,
  substituteEnvVarsFromStateAsync,
  type SubstitutionContext,
} from '../../local/state-resolver.js';
import { crossStackSecretCheckOf, watchResolved } from '../../local/cross-stack-secret-check.js';
import {
  DynamicReferenceResolver,
  firstUsableRegion,
  keysNotFromTemplate,
  keysOverriddenBy,
  resolveDynamicReferencesInEnv,
  withoutKeys,
} from '../../local/dynamic-reference-resolver.js';
import {
  derivePseudoParametersFromRegion,
  type ImageResolutionContext,
} from '../../local/intrinsic-image.js';
import {
  ensureDockerAvailable,
  pickFreePort,
  pullImage,
  removeContainer,
  runDetached,
  streamLogs,
} from '../../local/docker-runner.js';
import { buildContainerImage } from '../../local/docker-image-builder.js';
import { assetPathDirs, outputAssetBound, watchManifestDir } from '../../local/lambda-resolver.js';
import { resolveAssetSourcePath } from '../../assets/asset-source-path.js';
import { parseEcrUri, pullEcrImage } from '../../local/ecr-puller.js';
import {
  AssetManifestLoader,
  getDockerImageBySourceHash,
} from '../../assets/asset-manifest-loader.js';
import type { FileAsset } from '../../types/assets.js';
import { singleFlight } from '../../utils/single-flight.js';
import { createShutdownSignalHandler } from '../../utils/shutdown-signal.js';
import { createContainerStartGuard } from '../../local/container-start-guard.js';
import { resolveProfileCredentials } from './local-start-api.js';
import {
  workloadStsClientConfig,
  accountLookupStsClientConfig,
  applyWorkloadEnvCredentials,
  warnWorkloadCredentialsStripped,
} from '../../utils/workload-identity.js';
import {
  applyProfileCredentialsOverlay,
  assumeRoleDetail,
  mixedModeEmulatorRoleWarning,
  resolveExecutionRoleArnFromState,
} from './local-invoke.js';
import {
  writeProfileCredentialsFile,
  type ProfileCredentialsFile,
} from './local-profile-credentials-file.js';
import { resolveContainerRegion, setContainerRegion } from '../../utils/profile-region.js';
import { namedEnvAwsRegion, regionOrAmbientDefault } from '../../utils/ambient-default-region.js';

export interface LocalInvokeAgentCoreOptions {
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
  containerHost: string;
  platform?: string;
  ws?: boolean;
  sessionId?: string;
  bearerToken?: string;
  verifyAuth: boolean;
  sigv4?: boolean;
  assumeRole?: string | boolean;
  emulateRoleVia?: string;
  ecrRoleArn?: string;
  fromCfnStack?: string | boolean;
  stackRegion?: string;
  timeout: number;
  watch?: boolean;
  [key: string]: unknown;
}

export function parseTimeoutMs(raw: string): number {
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new InvalidArgumentError(
      `--timeout must be a positive integer number of milliseconds (got '${raw}').`
    );
  }
  return parsed;
}

export interface CreateLocalInvokeAgentCoreCommandOptions {
  extraStateProviders?: ExtraStateProviders;
  embedConfig?: CdkLocalEmbedConfig;
}

async function localInvokeAgentCoreCommand(
  target: string | undefined,
  options: LocalInvokeAgentCoreOptions,
  extraStateProviders: ExtraStateProviders | undefined
): Promise<void> {
  const logger = getLogger();
  if (options.verbose) logger.setLevel('debug');

  let containerId: string | undefined;
  let stopLogs: (() => void) | undefined;
  let sigintHandler: (() => void) | undefined;
  let sigtermHandler: (() => void) | undefined;
  let profileCredsFile: ProfileCredentialsFile | undefined;
  let stateProvider: LocalStateProvider | undefined;
  // Stop the watch loop before removing the container, so an in-flight rebuild cannot start one
  // afterwards.
  let stopWatch: (() => Promise<void>) | undefined;

  const startGuard = createContainerStartGuard({
    cancelledCode: 'LOCAL_INVOKE_AGENTCORE_CANCELLED',
  });

  const cleanup = singleFlight(
    async (): Promise<void> => {
      // Call before the first await, so no container run can start afterwards.
      const pendingContainer = startGuard.stop();
      if (stopWatch) await stopWatch();
      if (stateProvider) {
        try {
          stateProvider.dispose();
        } catch (err) {
          getLogger().debug(
            `state provider dispose failed: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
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

  // Arm before synth, build and docker run, so a signal at any point removes what already started.
  const onSignal = createShutdownSignalHandler({
    cleanup,
    stoppingMessage: (signal) => `Received ${signal}, removing the agent container...`,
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
      entries: listTargets(stacks).agentCoreRuntimes,
      message: 'Select an AgentCore Runtime to invoke',
      noun: 'AgentCore Runtimes',
      onMissing: () =>
        new CdkLocalError(
          `${getEmbedConfig().cliName} invoke-agentcore requires a <target> (an AgentCore Runtime display path or logical ID). ` +
            `Run \`${getEmbedConfig().cliName} list\` to see them, or run it in a TTY to pick interactively.`,
          'LOCAL_INVOKE_AGENTCORE_TARGET_REQUIRED'
        ),
    });

    const candidate = pickAgentCoreCandidateStack(resolvedTarget, stacks);
    stateProvider = createLocalStateProvider(
      options,
      candidate?.stackName ?? '',
      await resolveCfnFallbackRegion(options, candidate?.region),
      extraStateProviders,
      { workload: agentCoreTargetWorkload(resolvedTarget, stacks) }
    );
    const { context: imageContext, loaded: loadedState } =
      stateProvider && candidate
        ? await buildAgentCoreImageContext(candidate, stateProvider, options)
        : { context: undefined, loaded: undefined };

    const resolved = resolveAgentCoreTarget(resolvedTarget, stacks, imageContext);
    logger.info(
      `Target: ${displayStackName(`${resolved.stack.stackName}/${resolved.logicalId}`)} (${resolved.protocol})`
    );
    logMixedModeForWorkload(
      { logicalId: resolved.logicalId, cdkPath: readCdkPathOrUndefined(resolved.resource) },
      `AgentCore runtime ${displayStackName(`${resolved.stack.stackName}/${resolved.logicalId}`)}`
    );
    const isMcp = resolved.protocol === AGENTCORE_MCP_PROTOCOL;
    const isA2a = resolved.protocol === AGENTCORE_A2A_PROTOCOL;
    const isAgui = resolved.protocol === AGENTCORE_AGUI_PROTOCOL;
    if (isAgui) {
      logger.info(
        'AGUI runtime: routing through the HTTP /invocations + /ws path (AG-UI wire is SSE / WebSocket on port 8080).'
      );
    }
    if ((isMcp || isA2a) && options.ws) {
      logger.warn(
        `--ws applies only to the HTTP / AGUI protocols; ignoring it for this ${resolved.protocol} runtime.`
      );
    }
    if (options.sigv4 && (isMcp || isA2a || options.ws)) {
      logger.warn(
        '--sigv4 signs the HTTP /invocations request only; ignoring it for the ' +
          (isMcp ? 'MCP' : isA2a ? 'A2A' : '/ws WebSocket') +
          ' path.'
      );
    }
    const watchEligible = options.ws === true && !isMcp && !isA2a;
    const watchActive = options.watch === true && watchEligible;
    if (options.watch === true && !watchEligible) {
      const ignoredFor = isMcp ? 'MCP' : isA2a ? 'A2A' : 'single-shot HTTP POST /invocations';
      logger.warn(
        `--watch is meaningful only with the long-running --ws session path; ` +
          `ignoring it for the ${ignoredFor} path (single-shot invocations run once and exit).`
      );
    }

    const sessionId = options.sessionId ?? randomUUID();
    const event = await readEvent(options);
    const mcpRequest = isMcp ? buildMcpRequest(event) : undefined;
    const a2aRequest = isA2a ? buildA2aRequest(event) : undefined;

    let authorization: string | undefined;
    if (isMcp || isA2a) {
      if (resolved.jwtAuthorizer || options.bearerToken) {
        const pathLabel = isMcp ? MCP_PATH : A2A_PATH;
        logger.info(
          `${resolved.protocol} runtime: invoking the local container's ${pathLabel} directly (vanilla ${resolved.protocol}). ` +
            `An inbound JWT / --bearer-token is an AgentCore managed-plane concern and is not applied locally.`
        );
      }
    } else {
      authorization = await resolveInboundAuthorization(resolved, options);
    }

    await resolveFromS3BucketIntrinsic(resolved, stateProvider, loadedState, imageContext, options);

    // Image build and `docker run` must use the same platform.
    const platform = resolveAgentCoreBootPlatform(options, resolved);
    const image = await resolveAgentCoreImage(
      resolved,
      options,
      platform,
      loadedState,
      stateProvider
    );

    const { env: dockerEnv, sensitiveEnvKeys } = await buildContainerEnv(
      resolved,
      options,
      profileCredentials,
      profileCredsFile,
      stateProvider,
      loadedState,
      imageContext
    );

    const hostPort = await pickFreePort();
    const containerHost = options.containerHost;
    // Keep the resource-name prefix: orphan sweeps find leftover containers by it.
    const containerName = `${getEmbedConfig().resourceNamePrefix}-agentcore-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    const containerPort = isMcp ? MCP_CONTAINER_PORT : isA2a ? A2A_CONTAINER_PORT : undefined;
    const containerPortLabel = isMcp
      ? `${MCP_CONTAINER_PORT}${MCP_PATH}`
      : isA2a
        ? `${A2A_CONTAINER_PORT}${A2A_PATH}`
        : '8080';
    logger.info(
      `Starting agent container (image=${image}, port=${hostPort} -> ${containerPortLabel})...`
    );
    containerId = await startGuard.run(
      () =>
        runDetached({
          image,
          mounts: [],
          env: dockerEnv,
          cmd: [],
          hostPort,
          host: containerHost,
          platform,
          name: containerName,
          ...(containerPort !== undefined && { containerPort }),
          ...(sensitiveEnvKeys.size > 0 && { sensitiveEnvKeys }),
        }),
      containerName
    );

    stopLogs = streamLogs(containerId);

    if (isMcp && mcpRequest) {
      // MCP has no /ping; mcpInvokeOnce waits for boot by retrying `initialize`.
      logger.info(`MCP request: ${mcpRequest.method}`);
      const mcp = await mcpInvokeOnce(containerHost, hostPort, mcpRequest, {
        requestTimeoutMs: options.timeout,
      });
      await new Promise((r) => setTimeout(r, 250));
      emitMcpResult(mcp);
    } else if (isA2a && a2aRequest) {
      // A2A has no /ping; a2aInvokeOnce waits for boot by retrying the POST.
      logger.info(`A2A request: ${a2aRequest.method}`);
      const a2a = await a2aInvokeOnce(containerHost, hostPort, a2aRequest, {
        requestTimeoutMs: options.timeout,
      });
      await new Promise((r) => setTimeout(r, 250));
      emitA2aResult(a2a);
    } else if (options.ws) {
      const interactive = process.stdin.isTTY === true;
      if (watchActive) {
        await runAgentCoreWatchLoop({
          containerHost,
          hostPort,
          event,
          sessionId,
          timeoutMs: options.timeout,
          interactive,
          options,
          resolvedTarget,
          resolved,
          synthesizer,
          synthOpts,
          stacks,
          platform,
          ...(authorization && { authorization }),
          registerStop: (stop) => {
            stopWatch = stop;
          },
          rebuild: async (signal) => {
            if (stopLogs) {
              try {
                stopLogs();
              } catch {
                /** best-effort */
              }
              stopLogs = undefined;
            }
            if (containerId) {
              await removeContainer(containerId);
              containerId = undefined;
            }
            const { stacks: newStacks } = await synthesizer.synthesize(synthOpts);
            const newCandidate = pickAgentCoreCandidateStack(resolvedTarget, newStacks);
            const { context: newImageContext, loaded: newLoaded } =
              stateProvider && newCandidate
                ? await buildAgentCoreImageContext(newCandidate, stateProvider, options)
                : { context: undefined, loaded: undefined };
            const newResolved = resolveAgentCoreTarget(resolvedTarget, newStacks, newImageContext);
            await resolveFromS3BucketIntrinsic(
              newResolved,
              stateProvider,
              newLoaded,
              newImageContext,
              options
            );
            const newPlatform = resolveAgentCoreBootPlatform(options, newResolved);
            const newImage = await resolveAgentCoreImage(
              newResolved,
              options,
              newPlatform,
              newLoaded,
              stateProvider
            );
            const { env: newEnv, sensitiveEnvKeys: newSensitive } = await buildContainerEnv(
              newResolved,
              options,
              profileCredentials,
              profileCredsFile,
              stateProvider,
              newLoaded,
              newImageContext
            );
            if (signal?.aborted) {
              throw new CdkLocalError(
                'Reload cancelled: shutting down.',
                'LOCAL_INVOKE_AGENTCORE_WATCH_CANCELLED'
              );
            }
            const newHostPort = await pickFreePort();
            const newName = `${getEmbedConfig().resourceNamePrefix}-agentcore-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
            logger.info(
              `Reload: starting agent container (image=${newImage}, port=${newHostPort} -> 8080)...`
            );
            containerId = await runDetached({
              image: newImage,
              mounts: [],
              env: newEnv,
              cmd: [],
              hostPort: newHostPort,
              host: containerHost,
              platform: newPlatform,
              name: newName,
              ...(newSensitive.size > 0 && { sensitiveEnvKeys: newSensitive }),
            });
            stopLogs = streamLogs(containerId);
            return {
              containerId,
              hostPort: newHostPort,
              stacks: newStacks,
              platform: newPlatform,
            };
          },
          softReload: async (newSourceDir) => {
            if (!containerId) {
              throw new CdkLocalError(
                'softReload: no live container to docker cp / docker restart into.',
                'LOCAL_INVOKE_AGENTCORE_WATCH_NO_CONTAINER'
              );
            }
            await softReloadAgentContainer(containerId, newSourceDir);
            const { stacks: newStacks } = await synthesizer.synthesize(synthOpts);
            return { stacks: newStacks };
          },
        });
      } else {
        await waitForAgentCorePing(containerHost, hostPort);
        const frameSource = interactive ? readStdinLines() : undefined;
        logger.info(
          interactive
            ? 'Opening the agent /ws WebSocket (interactive — stdin lines = follow-up frames; Ctrl-D to end)...'
            : 'Opening the agent /ws WebSocket and streaming frames...'
        );
        const wsResult = await invokeAgentCoreWs(containerHost, hostPort, event, {
          sessionId,
          timeoutMs: options.timeout,
          onMessage: wrapWsOnMessage((text) => process.stdout.write(text), interactive),
          ...(authorization && { authorization }),
          ...(frameSource && { frameSource }),
        });
        await new Promise((r) => setTimeout(r, 250));
        emitWsResult(wsResult);
      }
    } else {
      await waitForAgentCorePing(containerHost, hostPort);

      const additionalHeaders = await buildSigV4HeadersIfRequested(
        options,
        resolved,
        loadedState,
        containerHost,
        hostPort,
        event,
        sessionId,
        stateProvider
      );

      const result = await invokeAgentCore(containerHost, hostPort, event, {
        sessionId,
        timeoutMs: options.timeout,
        onChunk: (text) => process.stdout.write(text),
        ...(authorization && { authorization }),
        ...(additionalHeaders && { additionalHeaders }),
      });

      await new Promise((r) => setTimeout(r, 250));
      emitResult(result);
    }
  } finally {
    // Keep signal handlers until cleanup finishes, so a ^C joins it instead of killing the process
    // mid-teardown.
    await cleanup();
    if (sigintHandler) process.off('SIGINT', sigintHandler);
    if (sigtermHandler) process.off('SIGTERM', sigtermHandler);
  }
}

export async function resolveInboundAuthorization(
  resolved: ResolvedAgentCoreRuntime,
  options: { bearerToken?: string; verifyAuth: boolean }
): Promise<string | undefined> {
  const logger = getLogger();
  const authorizer = resolved.jwtAuthorizer;
  const header = options.bearerToken ? `Bearer ${options.bearerToken}` : undefined;

  if (!authorizer) return header;

  if (options.verifyAuth === false) {
    logger.warn(
      `Runtime ${displayIdent(resolved.logicalId)} declares a customJwtAuthorizer, but --no-verify-auth was set — ` +
        `skipping inbound JWT verification (local-dev escape hatch).`
    );
    return header;
  }

  if (!header) {
    throw new CdkLocalError(
      `Runtime ${displayIdent(resolved.logicalId)} requires an inbound JWT (customJwtAuthorizer). ` +
        `Pass --bearer-token <jwt>, or --no-verify-auth to skip verification for local dev.`,
      'LOCAL_INVOKE_AGENTCORE_AUTH_REQUIRED'
    );
  }

  const result = await verifyJwtViaDiscovery(
    {
      discoveryUrl: authorizer.discoveryUrl,
      ...(authorizer.allowedAudience && { allowedAudience: authorizer.allowedAudience }),
      ...(authorizer.allowedClients && { allowedClients: authorizer.allowedClients }),
      ...(authorizer.allowedScopes && { allowedScopes: authorizer.allowedScopes }),
      ...(authorizer.customClaims && { customClaims: authorizer.customClaims }),
    },
    header,
    createJwksCache(),
    { warnedAt: new Map() }
  );
  if (!result.allow) {
    throw new CdkLocalError(
      `Inbound JWT rejected by the runtime's customJwtAuthorizer ` +
        `(signature / issuer / expiry / audience check failed against ${authorizer.discoveryUrl}).`,
      'LOCAL_INVOKE_AGENTCORE_AUTH_DENIED'
    );
  }
  logger.info(`Inbound JWT verified against ${authorizer.discoveryUrl}.`);
  return header;
}

export async function resolveAgentCoreSigV4Context(
  options: LocalInvokeAgentCoreOptions,
  resolved: ResolvedAgentCoreRuntime,
  loaded: LocalStateRecord | undefined,
  stateProvider?: LocalStateProvider
): Promise<{ credentials: SigV4Credentials; region: string } | undefined> {
  if (!options.sigv4) return undefined;
  if (options.bearerToken) {
    throw new CdkLocalError(
      `--sigv4 and --bearer-token are mutually exclusive: pick one inbound auth.`,
      'LOCAL_INVOKE_AGENTCORE_AUTH_CONFLICT'
    );
  }
  if (resolved.jwtAuthorizer) {
    getLogger().warn(
      `Runtime ${displayIdent(resolved.logicalId)} declares a customJwtAuthorizer; --sigv4 ignored (JWT path takes precedence).`
    );
    return undefined;
  }
  const region =
    options.region ??
    options.stackRegion ??
    namedEnvAwsRegion() ??
    process.env['AWS_DEFAULT_REGION'] ??
    regionOrAmbientDefault(resolved.stack.region);
  if (!region) {
    throw new CdkLocalError(
      `--sigv4: no region resolved for the AgentCore signing scope. ` +
        `Pass --region <region>, set AWS_REGION, or use --from-cfn-stack with a region-bound stack.`,
      'LOCAL_INVOKE_AGENTCORE_SIGV4_NO_REGION'
    );
  }
  const credentials = await resolveHostCredentialsForSigV4(
    options,
    resolved,
    loaded,
    region,
    stateProvider
  );
  return { credentials, region };
}

export async function buildSigV4HeadersIfRequested(
  options: LocalInvokeAgentCoreOptions,
  resolved: ResolvedAgentCoreRuntime,
  loaded: LocalStateRecord | undefined,
  host: string,
  port: number,
  event: unknown,
  sessionId: string,
  stateProvider?: LocalStateProvider
): Promise<Record<string, string> | undefined> {
  const ctx = await resolveAgentCoreSigV4Context(options, resolved, loaded, stateProvider);
  if (!ctx) return undefined;
  const signed = await signAgentCoreInvocation({
    credentials: ctx.credentials,
    region: ctx.region,
    host,
    port,
    path: '/invocations',
    body: JSON.stringify(event ?? {}),
    sessionId,
  });
  const headers: Record<string, string> = {
    Authorization: signed.authorization,
    'X-Amz-Date': signed.amzDate,
    'X-Amz-Content-Sha256': signed.amzContentSha256,
  };
  if (signed.amzSecurityToken) headers['X-Amz-Security-Token'] = signed.amzSecurityToken;
  getLogger().info(`Signed /invocations with SigV4 (region=${ctx.region}).`);
  return headers;
}

export async function resolveHostCredentialsForSigV4(
  options: LocalInvokeAgentCoreOptions,
  resolved: ResolvedAgentCoreRuntime,
  loaded: LocalStateRecord | undefined,
  region: string,
  stateProvider: LocalStateProvider | undefined
): Promise<SigV4Credentials> {
  const logger = getLogger();
  const assumeRoleArn = await resolveAssumeRoleArn(options, resolved, loaded, stateProvider);
  if (assumeRoleArn) {
    try {
      return await assumeAgentCoreExecutionRole(
        assumeRoleArn,
        region,
        options.profile,
        options.emulateRoleVia
      );
    } catch (err) {
      const sigv4Detail = assumeRoleDetail(err, 'STS AssumeRole (--sigv4 signing)');
      logger.warn(
        `--assume-role: STS AssumeRole(${flattenToOneLine(assumeRoleArn)}) failed for --sigv4 signing: ` +
          `${sigv4Detail}. ` +
          `Falling back to ${options.profile ? `--profile ${displayUntrustedValue(options.profile)}` : 'shell credentials'}.`
      );
    }
  }
  if (options.profile) {
    const creds = await resolveProfileCredentials(options.profile);
    if (creds?.accessKeyId && creds.secretAccessKey) {
      return {
        accessKeyId: creds.accessKeyId,
        secretAccessKey: creds.secretAccessKey,
        ...(creds.sessionToken && { sessionToken: creds.sessionToken }),
      };
    }
  }
  const hostEnv: Record<string, string | undefined> = {
    AWS_ACCESS_KEY_ID: process.env['AWS_ACCESS_KEY_ID'],
    AWS_SECRET_ACCESS_KEY: process.env['AWS_SECRET_ACCESS_KEY'],
    AWS_SESSION_TOKEN: process.env['AWS_SESSION_TOKEN'],
  };
  applyWorkloadEnvCredentials(hostEnv);
  const accessKeyId = hostEnv['AWS_ACCESS_KEY_ID'];
  const secretAccessKey = hostEnv['AWS_SECRET_ACCESS_KEY'];
  if (accessKeyId && secretAccessKey) {
    const sessionToken = hostEnv['AWS_SESSION_TOKEN'];
    return {
      accessKeyId,
      secretAccessKey,
      ...(sessionToken && { sessionToken }),
    };
  }
  throw new CdkLocalError(
    `--sigv4: no AWS credentials available to sign the request. ` +
      `Set AWS_ACCESS_KEY_ID + AWS_SECRET_ACCESS_KEY, pass --profile <name>, or pass --assume-role <arn>.`,
    'LOCAL_INVOKE_AGENTCORE_SIGV4_NO_CREDENTIALS'
  );
}

export async function resolveAgentCoreImage(
  resolved: ResolvedAgentCoreRuntime,
  options: LocalInvokeAgentCoreOptions,
  platform: string,
  loaded?: LocalStateRecord,
  stateProvider?: LocalStateProvider
): Promise<string> {
  const logger = getLogger();
  const architecture = platformToArchitecture(platform);

  if (resolved.codeArtifact) {
    return resolveAgentCoreCodeImage(
      resolved,
      resolved.codeArtifact,
      options,
      architecture,
      loaded,
      stateProvider
    );
  }

  const containerUri = resolved.containerUri;
  if (containerUri === undefined) {
    throw new CdkLocalError(
      `AgentCore Runtime ${displayIdent(resolved.logicalId)} has neither a container image nor a code artifact to run.`,
      'LOCAL_INVOKE_AGENTCORE_NO_ARTIFACT'
    );
  }

  const manifestPath = resolved.stack.assetManifestPath;
  if (manifestPath) {
    const cdkOutDir = dirname(manifestPath);
    const loader = new AssetManifestLoader();
    const manifest = await loader.loadStackManifest(resolved.stack, cdkOutDir);
    if (manifest) {
      const entry = getDockerImageBySourceHash(manifest, containerUri);
      if (entry) {
        return buildContainerImage(entry.asset, cdkOutDir, {
          architecture,
          noBuild: options.build === false,
          assetOutdir: assetPathDirs(resolved.stack).assetOutdir,
          workload: {
            logicalId: resolved.logicalId,
            cdkPath: readCdkPathOrUndefined(resolved.resource),
          },
        });
      }
    }
  }

  // After the manifest match: an unsubstituted fromAsset URI (`${AWS::AccountId}...`) builds locally.
  dockerImageOperand(containerUri, `AgentCore Runtime ${displayIdent(resolved.logicalId)}`);
  if (parseEcrUri(containerUri)) {
    logger.info(`Pulling agent image from ECR: ${containerUri}`);
    return pullEcrImage(containerUri, {
      skipPull: options.pull === false,
      platform,
      ...(options.region !== undefined && { region: options.region }),
      ...(options.ecrRoleArn !== undefined && { ecrRoleArn: options.ecrRoleArn }),
      ...(options.profile !== undefined && { profile: options.profile }),
      workload: {
        logicalId: resolved.logicalId,
        cdkPath: readCdkPathOrUndefined(resolved.resource),
      },
    });
  }

  await pullImage(containerUri, options.pull === false, platform);
  return containerUri;
}

async function resolveAgentCoreCodeImage(
  resolved: ResolvedAgentCoreRuntime,
  code: AgentCoreCodeArtifact,
  options: LocalInvokeAgentCoreOptions,
  architecture: 'x86_64' | 'arm64',
  loaded?: LocalStateRecord,
  stateProvider?: LocalStateProvider
): Promise<string> {
  if (code.s3Source) {
    return resolveAgentCoreCodeImageFromS3(
      resolved,
      code,
      code.s3Source,
      options,
      architecture,
      loaded,
      stateProvider
    );
  }

  const manifestPath = resolved.stack.assetManifestPath;
  if (!manifestPath) {
    throw new CdkLocalError(
      `AgentCore Runtime ${displayIdent(resolved.logicalId)} uses a code artifact, but its stack has no asset ` +
        `manifest in cdk.out to read the bundle source from.`,
      'LOCAL_INVOKE_AGENTCORE_CODE_NO_MANIFEST'
    );
  }
  const cdkOutDir = dirname(manifestPath);
  const loader = new AssetManifestLoader();
  const manifest = await loader.loadStackManifest(resolved.stack, cdkOutDir);
  const fileAssets = manifest ? loader.getFileAssets(manifest) : undefined;
  // Manifest `files` are keyed by source hash, which may differ from the destination objectKey
  // hash.
  const asset = fileAssets
    ? (fileAssets.get(code.codeAssetHash) ??
      findFileAssetByObjectKey(fileAssets, code.codeAssetHash))
    : undefined;
  if (!asset) {
    throw new CdkLocalError(
      `AgentCore Runtime ${displayIdent(resolved.logicalId)} code bundle (asset ${displayIdent(code.codeAssetHash)}) was not found ` +
        `in the cdk.out asset manifest. ${getEmbedConfig().cliName} invoke-agentcore runs a local from-source ` +
        `build of a fromCodeAsset bundle — re-synthesize the app so the asset is staged in cdk.out and retry. ` +
        `(A fromS3 bundle is downloaded from S3 instead; this runtime has no literal Code.S3.Bucket.)`,
      'LOCAL_INVOKE_AGENTCORE_CODE_ASSET_NOT_FOUND'
    );
  }
  const sourceDir = loader.getAssetSourcePath(cdkOutDir, asset, {
    assetOutdir: assetPathDirs(resolved.stack).assetOutdir,
    subject: `AgentCore Runtime ${displayUntrustedValue(resolved.logicalId)} code bundle`,
    wrapError: (message) =>
      new CdkLocalError(message, 'LOCAL_INVOKE_AGENTCORE_CODE_SOURCE_ESCAPES_ASSEMBLY'),
  });
  if (!existsSync(sourceDir) || !statSync(sourceDir).isDirectory()) {
    throw new CdkLocalError(
      `AgentCore Runtime ${displayUntrustedValue(resolved.logicalId)} code bundle source ` +
        `${displayUntrustedValue(sourceDir)} does not exist or is not a ` +
        `directory. Re-synthesize the app and retry.`,
      'LOCAL_INVOKE_AGENTCORE_CODE_SOURCE_MISSING'
    );
  }
  return buildAgentCoreCodeImage({
    sourceDir,
    runtime: code.runtime,
    entryPoint: code.entryPoint,
    architecture,
    noBuild: options.build === false,
  });
}

export async function resolveAgentCoreCodeImageFromS3(
  resolved: ResolvedAgentCoreRuntime,
  code: AgentCoreCodeArtifact,
  s3Source: NonNullable<AgentCoreCodeArtifact['s3Source']>,
  options: LocalInvokeAgentCoreOptions,
  architecture: 'x86_64' | 'arm64',
  loaded: LocalStateRecord | undefined,
  stateProvider: LocalStateProvider | undefined
): Promise<string> {
  const logger = getLogger();
  if (typeof s3Source.bucket !== 'string' || s3Source.bucket.length === 0) {
    throw new CdkLocalError(
      `AgentCore Runtime ${displayIdent(resolved.logicalId)} fromS3 bundle reached the image step with no literal bucket. ` +
        `This is a cdk-local bug — please report it.`,
      'LOCAL_INVOKE_AGENTCORE_FROMS3_BUCKET_UNRESOLVED'
    );
  }
  const location = {
    bucket: s3Source.bucket,
    key: s3Source.key,
    ...(s3Source.versionId !== undefined && { versionId: s3Source.versionId }),
  };
  const region =
    options.region ??
    options.stackRegion ??
    namedEnvAwsRegion() ??
    process.env['AWS_DEFAULT_REGION'] ??
    regionOrAmbientDefault(resolved.stack.region);

  const assumeRoleArn = await resolveAssumeRoleArn(options, resolved, loaded, stateProvider);
  let credentials:
    | { accessKeyId: string; secretAccessKey: string; sessionToken: string }
    | undefined;
  if (assumeRoleArn) {
    try {
      credentials = await assumeAgentCoreExecutionRole(
        assumeRoleArn,
        region,
        options.profile,
        options.emulateRoleVia
      );
    } catch (err) {
      const bundleDetail = assumeRoleDetail(err, 'STS AssumeRole (fromS3 bundle download)');
      logger.warn(
        `--assume-role: STS AssumeRole(${flattenToOneLine(assumeRoleArn)}) failed for the fromS3 bundle download: ` +
          `${bundleDetail}. ` +
          `Falling back to ${options.profile ? `--profile ${displayUntrustedValue(options.profile)}` : 'the default credentials'}.`
      );
    }
  }

  const bundle = await downloadAndExtractS3Bundle(location, {
    ...(region !== undefined && { region }),
    ...(options.profile !== undefined && { profile: options.profile }),
    ...(credentials !== undefined && { credentials }),
    workload: { logicalId: resolved.logicalId, cdkPath: readCdkPathOrUndefined(resolved.resource) },
    ...(s3Source.bucketWithheld === true && { redactBucket: true }),
  });
  try {
    return await buildAgentCoreCodeImage({
      sourceDir: bundle.dir,
      runtime: code.runtime,
      entryPoint: code.entryPoint,
      architecture,
      noBuild: options.build === false,
    });
  } finally {
    await bundle.cleanup();
  }
}

function findFileAssetByObjectKey(
  fileAssets: Map<string, FileAsset>,
  hash: string
): FileAsset | undefined {
  const zip = `${hash}.zip`;
  for (const asset of fileAssets.values()) {
    const hit = Object.values(asset.destinations).some(
      (d) => d.objectKey === zip || d.objectKey.endsWith(`/${zip}`)
    );
    if (hit) return asset;
  }
  return undefined;
}

export async function buildContainerEnv(
  resolved: ResolvedAgentCoreRuntime,
  options: LocalInvokeAgentCoreOptions,
  profileCredentials:
    | { accessKeyId: string; secretAccessKey: string; sessionToken?: string }
    | undefined,
  profileCredsFile: ProfileCredentialsFile | undefined,
  stateProvider: LocalStateProvider | undefined,
  loaded: LocalStateRecord | undefined,
  imageContext: ImageResolutionContext | undefined
): Promise<{ env: Record<string, string>; sensitiveEnvKeys: Set<string> }> {
  const dynamicRefs = new DynamicReferenceResolver({
    ...(options.profile !== undefined && { profile: options.profile }),
    workload: { logicalId: resolved.logicalId, cdkPath: readCdkPathOrUndefined(resolved.resource) },
  });
  try {
    return await buildContainerEnvWith(
      resolved,
      options,
      profileCredentials,
      profileCredsFile,
      stateProvider,
      loaded,
      imageContext,
      dynamicRefs
    );
  } finally {
    dynamicRefs.dispose();
  }
}

async function buildContainerEnvWith(
  resolved: ResolvedAgentCoreRuntime,
  options: LocalInvokeAgentCoreOptions,
  profileCredentials:
    | { accessKeyId: string; secretAccessKey: string; sessionToken?: string }
    | undefined,
  profileCredsFile: ProfileCredentialsFile | undefined,
  stateProvider: LocalStateProvider | undefined,
  loaded: LocalStateRecord | undefined,
  imageContext: ImageResolutionContext | undefined,
  dynamicRefs: DynamicReferenceResolver
): Promise<{ env: Record<string, string>; sensitiveEnvKeys: Set<string> }> {
  const logger = getLogger();
  const overrides = readEnvOverridesFile(options.envVars);
  const cdkPath = readCdkPathOrUndefined(resolved.resource);
  const overriddenKeys = keysOverriddenBy(
    resolved.environmentVariables,
    (env) => resolveEnvVars(resolved.logicalId, cdkPath, env, overrides).resolved
  );
  let templateEnv: Record<string, unknown> = withoutKeys(
    resolved.environmentVariables,
    overriddenKeys
  );
  const sensitiveEnvKeys = new Set<string>();

  if (stateProvider && loaded) {
    const subContext: SubstitutionContext = {
      resources: await prefetchStateAttributes(
        stateProvider,
        imageContext?.stateResources ?? loaded.resources,
        Object.values(templateEnv)
      ),
      consumerRegion: loaded.region,
      resolveDynamicReferences: (value, producerRegion) =>
        dynamicRefs.resolveString(value, {
          region: producerRegion,
          consumer: `AgentCore Runtime ${resolved.logicalId} cross-stack env value`,
        }),
    };
    subContext.pseudoParameters = imageContext?.pseudoParameters ?? {
      ...derivePseudoParametersFromRegion(loaded.region),
      ...deployedStackNamePseudo(options, resolved.stack.stackName),
    };
    if (imageContext?.stateParameters) subContext.parameters = imageContext.stateParameters;
    if (imageContext?.stateSensitiveParameters?.length) {
      subContext.sensitiveParameters = new Set(imageContext.stateSensitiveParameters);
    }
    const resolver = await stateProvider.buildCrossStackResolver(loaded.region);
    if (resolver) subContext.crossStackResolver = resolver;
    const { env, audit } = await substituteEnvVarsFromStateAsync(templateEnv, subContext);
    templateEnv = env;
    for (const key of audit.resolvedKeys) {
      logger.debug(`${stateProvider.label}: substituted env var ${key}`);
    }
    for (const key of audit.sensitiveKeys) sensitiveEnvKeys.add(key);
    for (const { key, reason } of audit.unresolved) {
      logger.warn(
        `${stateProvider.label}: could not substitute env var ${key} (${reason}). ` +
          `Override it via --env-vars or it will be dropped.`
      );
    }
  }

  const envResult = resolveEnvVars(resolved.logicalId, cdkPath, templateEnv, overrides);
  for (const key of envResult.unresolved) {
    const overrideKeyExample = cdkPath?.replace(/\/Resource$/, '') ?? resolved.logicalId;
    logger.warn(
      `Environment variable ${key} contains a CloudFormation intrinsic and was dropped. ` +
        `Override it with --env-vars (e.g. {"${overrideKeyExample}":{"${key}":"<literal>"}}), ` +
        `or pass a state-source flag (e.g. --from-cfn-stack) to recover deployed values.`
    );
  }
  if (envResult.unresolved.length > 0 && !stateProvider) {
    const hint = takeAwsEmulatorStateSourceHint();
    if (hint) logger.warn(hint);
  }

  // Never resolve `{{resolve:...}}` inside decrypted SecureStrings or `--env-vars` overrides.
  const skipKeys = keysNotFromTemplate(templateEnv, envResult.resolved);
  for (const key of sensitiveEnvKeys) skipKeys.add(key);
  const dynamic = await resolveDynamicReferencesInEnv(envResult.resolved, {
    region: firstUsableRegion(
      loaded?.region,
      options.stackRegion,
      resolved.stack.region,
      options.region
    ),
    label: `AgentCore Runtime ${resolved.logicalId}`,
    skipKeys,
    resolver: dynamicRefs,
  });
  for (const key of dynamic.resolvedKeys) sensitiveEnvKeys.add(key);

  const dockerEnv: Record<string, string> = { ...dynamic.env };
  const assumeRoleArn = await resolveAssumeRoleArn(options, resolved, loaded, stateProvider);
  const stackRegion = options.stackRegion ?? resolved.stack.region;
  await applyAgentCoreCredentialEnv(dockerEnv, {
    ...(assumeRoleArn !== undefined && { assumeRoleArn }),
    ...(options.emulateRoleVia !== undefined && { emulateRoleVia: options.emulateRoleVia }),
    ...(options.region !== undefined && { region: options.region }),
    ...(stackRegion !== undefined && { stackRegion }),
    ...(loaded?.region !== undefined && { stateRegion: loaded.region }),
    ...(options.profile !== undefined && { profile: options.profile }),
    ...(profileCredentials !== undefined && { profileCredentials }),
    ...(profileCredsFile !== undefined && {
      profileCredsFile: {
        containerPath: profileCredsFile.containerPath,
        profileName: profileCredsFile.profileName,
      },
    }),
  });
  return { env: dockerEnv, sensitiveEnvKeys };
}

export async function resolveFromS3BucketIntrinsic(
  resolved: ResolvedAgentCoreRuntime,
  stateProvider: LocalStateProvider | undefined,
  loaded: LocalStateRecord | undefined,
  imageContext: ImageResolutionContext | undefined,
  options: Pick<LocalInvokeAgentCoreOptions, 'fromCfnStack'> = {}
): Promise<void> {
  const s3Source = resolved.codeArtifact?.s3Source;
  if (!s3Source || s3Source.bucketIntrinsic === undefined) return;
  if (s3Source.bucket !== undefined) return;

  if (!stateProvider || !loaded) {
    throw new CdkLocalError(
      `AgentCore Runtime ${displayIdent(resolved.logicalId)} fromS3 bundle's Code.S3.Bucket is an unresolved intrinsic ` +
        `(${displayUntrustedValue(describeIntrinsic(s3Source.bucketIntrinsic))}). ` +
        `Pass --from-cfn-stack so its physical bucket name can be resolved against the deployed stack state.`,
      'LOCAL_INVOKE_AGENTCORE_FROMS3_BUCKET_INTRINSIC_NO_STATE'
    );
  }

  const subContext: SubstitutionContext = {
    resources: imageContext?.stateResources ?? loaded.resources,
    consumerRegion: loaded.region,
  };
  subContext.pseudoParameters = imageContext?.pseudoParameters ?? {
    ...derivePseudoParametersFromRegion(loaded.region),
    ...deployedStackNamePseudo(options, resolved.stack.stackName),
  };
  const crossStackResolver = await stateProvider.buildCrossStackResolver(loaded.region);
  if (crossStackResolver) subContext.crossStackResolver = crossStackResolver;

  // A cross-stack bucket name with a secret verdict may be used but never printed.
  const watched = watchResolved(subContext, crossStackSecretCheckOf(subContext.crossStackResolver));
  const result = await substituteAgainstStateAsync(s3Source.bucketIntrinsic, watched.context);
  if (result.kind !== 'literal') {
    throw new CdkLocalError(
      `Could not resolve AgentCore Runtime ${displayIdent(resolved.logicalId)} fromS3 Code.S3.Bucket intrinsic ` +
        `(${displayUntrustedValue(describeIntrinsic(s3Source.bucketIntrinsic))}) against the --from-cfn-stack state: ${result.reason}. ` +
        `Confirm the referenced resource / export exists in the deployed stack.`,
      'LOCAL_INVOKE_AGENTCORE_FROMS3_BUCKET_INTRINSIC_UNRESOLVED'
    );
  }
  if (typeof result.value !== 'string' || result.value.length === 0) {
    throw new CdkLocalError(
      `AgentCore Runtime ${displayIdent(resolved.logicalId)} fromS3 Code.S3.Bucket intrinsic resolved to a ` +
        `${typeof result.value} value, not a bucket name string. ` +
        `(${displayUntrustedValue(describeIntrinsic(s3Source.bucketIntrinsic))})`,
      'LOCAL_INVOKE_AGENTCORE_FROMS3_BUCKET_INTRINSIC_NOT_STRING'
    );
  }
  s3Source.bucket = result.value;
  const withheld = watched.seen.producerSecret !== undefined || watched.seen.masked;
  if (withheld) s3Source.bucketWithheld = true;
  getLogger().info(
    withheld
      ? `Resolved fromS3 Code.S3.Bucket from state: ${describeIntrinsic(s3Source.bucketIntrinsic)} (value not shown: a cross-stack value its producer stack says may be a secret)`
      : `Resolved fromS3 Code.S3.Bucket from state: ${describeIntrinsic(s3Source.bucketIntrinsic)} -> ${result.value}`
  );
}

function describeIntrinsic(value: unknown): string {
  if (!value || typeof value !== 'object') return String(value);
  const obj = value as Record<string, unknown>;
  const key = Object.keys(obj)[0] ?? '?';
  const arg = obj[key];
  if (typeof arg === 'string') return `${key}:${arg}`;
  return key;
}

export async function buildAgentCoreImageContext(
  candidate: StackInfo,
  stateProvider: LocalStateProvider,
  options: LocalInvokeAgentCoreOptions
): Promise<{ context: ImageResolutionContext | undefined; loaded: LocalStateRecord | undefined }> {
  const logger = getLogger();
  const region =
    options.region ??
    namedEnvAwsRegion() ??
    process.env['AWS_DEFAULT_REGION'] ??
    regionOrAmbientDefault(candidate.region);

  let accountId: string | undefined;
  try {
    accountId = await resolveCallerAccountId(region, options.profile, isCfnFlagPresent(options));
  } catch (err) {
    logger.warn(
      `--from-cfn-stack: STS GetCallerIdentity failed: ${describeAwsFailureForWarn(err, 'STS GetCallerIdentity')}. ` +
        'A same-stack ECR image URI referencing ${AWS::AccountId} may not resolve.'
    );
  }

  const context: ImageResolutionContext = {};
  context.pseudoParameters = {
    ...derivePseudoParametersFromRegion(region, accountId),
    ...deployedStackNamePseudo(options, candidate.stackName),
  };

  const loaded = await stateProvider.load(candidate.stackName, candidate.region);
  if (loaded) {
    context.stateResources = loaded.resources;
    if (stateProvider.resolveTemplateSsmParameters) {
      const ssm = await stateProvider.resolveTemplateSsmParameters(candidate.template);
      if (Object.keys(ssm.values).length > 0) context.stateParameters = ssm.values;
      if (ssm.secureStringLogicalIds.length > 0) {
        context.stateSensitiveParameters = ssm.secureStringLogicalIds;
      }
    }
  } else {
    const loadError = stateProvider.getLastLoadError?.();
    if (loadError) context.stateLoadFailureMessage = loadError;
  }
  return { context, loaded: loaded ?? undefined };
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

export async function applyAgentCoreCredentialEnv(
  dockerEnv: Record<string, string>,
  args: {
    assumeRoleArn?: string;
    emulateRoleVia?: string;
    region?: string;
    stackRegion?: string;
    stateRegion?: string;
    profile?: string;
    profileCredentials?: { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
    profileCredsFile?: { containerPath: string; profileName: string };
  }
): Promise<void> {
  const logger = getLogger();
  const containerRegion = await resolveContainerRegion({
    region: args.region,
    stackRegion: args.stackRegion,
    stateRegion: args.stateRegion,
    profile: args.profile,
  });
  let assumeSucceeded = false;
  if (args.assumeRoleArn) {
    const stsRegion = containerRegion;
    try {
      const creds = await assumeAgentCoreExecutionRole(
        args.assumeRoleArn,
        stsRegion,
        args.profile,
        args.emulateRoleVia
      );
      dockerEnv['AWS_ACCESS_KEY_ID'] = creds.accessKeyId;
      dockerEnv['AWS_SECRET_ACCESS_KEY'] = creds.secretAccessKey;
      dockerEnv['AWS_SESSION_TOKEN'] = creds.sessionToken;
      assumeSucceeded = true;
    } catch (err) {
      // The ARN must stay in this warning (local-studio integ test greps it); flatten it, as it
      // can be wire-derived.
      const assumeDetail = assumeRoleDetail(err, 'STS AssumeRole');
      logger.warn(
        `--assume-role: STS AssumeRole(${flattenToOneLine(args.assumeRoleArn)}) failed: ${assumeDetail}. ` +
          "Falling back to the developer's shell credentials."
      );
    }
  }
  if (!assumeSucceeded) {
    const forwarded = forwardAwsEnv(dockerEnv);
    applyProfileCredentialsOverlay(dockerEnv, args.profileCredentials, false);
    if (forwarded === 'stripped' && !dockerEnv['AWS_ACCESS_KEY_ID']) {
      warnWorkloadCredentialsStripped();
    }
    if (args.profileCredsFile) {
      dockerEnv['AWS_SHARED_CREDENTIALS_FILE'] = args.profileCredsFile.containerPath;
      dockerEnv['AWS_PROFILE'] = args.profileCredsFile.profileName;
    }
  }
  // Must run after host variables are forwarded, so `--region` outranks a shell AWS_REGION.
  setContainerRegion(dockerEnv, containerRegion);
}

export async function resolveAssumeRoleArn(
  options: LocalInvokeAgentCoreOptions,
  resolved: ResolvedAgentCoreRuntime,
  loaded: LocalStateRecord | undefined,
  stateProvider?: Pick<LocalStateProvider, 'resolveAgentCoreRuntimeRoleArn'>
): Promise<string | undefined> {
  if (typeof options.assumeRole === 'string') {
    if (!isIamRoleArn(options.assumeRole)) {
      throw new CdkLocalError(
        `Invalid --assume-role value: expected an IAM role ARN like ` +
          `arn:aws:iam::123456789012:role/MyRole, got ${describeRejectedRoleArn(options.assumeRole)}.`,
        'LOCAL_INVOKE_AGENTCORE_ASSUME_ROLE_INVALID'
      );
    }
    return options.assumeRole;
  }
  if (options.assumeRole !== true) return undefined;
  if (resolved.roleArn !== undefined) {
    if (isIamRoleArn(resolved.roleArn)) return resolved.roleArn;
    getLogger().warn(
      `--assume-role: the template RoleArn for ${displayIdent(resolved.logicalId)} is not a well-formed IAM role ARN: ${describeRejectedRoleArn(resolved.roleArn)}. Ignoring it.`
    );
  }
  if (loaded) {
    // Never assume an emulator-side role in real AWS.
    const recordIsEmulatorSide = stateRoleRecordIsEmulatorSide(loaded.realSideUnread);
    const fromState = recordIsEmulatorSide
      ? undefined
      : resolveExecutionRoleArnFromState(loaded, resolved.logicalId, 'RoleArn');
    if (fromState) {
      getLogger().debug(
        `--assume-role: resolved RoleArn from state: ${flattenToOneLine(fromState)}`
      );
      return fromState;
    }
    const runtimePhysicalId = loaded.resources[resolved.logicalId]?.physicalId;
    if (stateProvider?.resolveAgentCoreRuntimeRoleArn && runtimePhysicalId) {
      const liveArn = await stateProvider.resolveAgentCoreRuntimeRoleArn(runtimePhysicalId);
      // Shape-check here too: stateProvider may be a host CLI's own implementation.
      if (liveArn !== undefined && !isIamRoleArn(liveArn)) {
        getLogger().warn(
          `--assume-role: GetAgentRuntime for ${displayIdent(resolved.logicalId)} produced a value that is not a well-formed IAM role ARN: ${describeRejectedRoleArn(liveArn)}. Ignoring it.`
        );
      } else if (liveArn) {
        // Flatten: the ARN is wire-derived and info logs are mirrored into studio's HTTP-served
        // log.
        getLogger().info(
          `--assume-role: auto-resolved execution role from GetAgentRuntime: ${flattenToOneLine(liveArn)}`
        );
        return liveArn;
      }
    }
    if (recordIsEmulatorSide) {
      getLogger().warn(mixedModeEmulatorRoleWarning('--assume-role <arn>'));
      return undefined;
    }
  }
  getLogger().warn(
    "--assume-role passed without an ARN, but the runtime's RoleArn is not a literal ARN in the template " +
      (loaded
        ? 'and could not be resolved from the deployed stack state. '
        : 'and no --from-cfn-stack state is available to resolve it. ') +
      'Pass the ARN explicitly: --assume-role <arn>. ' +
      "Falling back to the developer's shell credentials."
  );
  return undefined;
}

export function emitResult(result: AgentCoreInvokeResult): void {
  const logger = getLogger();
  if (result.status >= 400) {
    logger.warn(`Agent /invocations returned HTTP ${result.status}.`);
    process.exitCode = 1;
  }
  if (result.streamed) {
    process.stdout.write('\n');
    return;
  }
  process.stdout.write(`${result.raw}\n`);
}

export function emitWsResult(result: AgentCoreWsResult): void {
  process.stdout.write('\n');
  getLogger().debug(`Agent /ws closed after ${result.frames} frame(s).`);
}

export function buildMcpRequest(event: unknown): McpJsonRpcRequest {
  if (event === undefined || event === null) return { method: 'tools/list', params: {} };
  if (typeof event !== 'object' || Array.isArray(event)) {
    throw new CdkLocalError(
      'MCP --event must be a JSON object describing a JSON-RPC request ' +
        '(e.g. {"method":"tools/call","params":{"name":"...","arguments":{...}}}).',
      'LOCAL_INVOKE_AGENTCORE_MCP_EVENT_INVALID'
    );
  }
  const obj = event as Record<string, unknown>;
  if (Object.keys(obj).length === 0) return { method: 'tools/list', params: {} };
  if (typeof obj['method'] !== 'string') {
    throw new CdkLocalError(
      'MCP --event must include a string "method" (a JSON-RPC method such as ' +
        `"tools/list" or "tools/call"). Got keys: ${Object.keys(obj).join(', ')}.`,
      'LOCAL_INVOKE_AGENTCORE_MCP_EVENT_INVALID'
    );
  }
  return {
    method: obj['method'],
    ...(obj['params'] !== undefined && { params: obj['params'] }),
  };
}

export function emitMcpResult(result: McpInvokeResult): void {
  if (!result.ok) {
    getLogger().warn('MCP server returned a JSON-RPC error.');
    process.exitCode = 1;
  }
  process.stdout.write(`${result.raw}\n`);
}

export function buildA2aRequest(event: unknown): A2aJsonRpcRequest {
  if (event === undefined || event === null) return { method: 'agent/getCard', params: {} };
  if (typeof event !== 'object' || Array.isArray(event)) {
    throw new CdkLocalError(
      'A2A --event must be a JSON object describing a JSON-RPC request ' +
        '(e.g. {"method":"tasks/send","params":{"id":"...","message":{...}}}).',
      'LOCAL_INVOKE_AGENTCORE_A2A_EVENT_INVALID'
    );
  }
  const obj = event as Record<string, unknown>;
  if (Object.keys(obj).length === 0) return { method: 'agent/getCard', params: {} };
  if (typeof obj['method'] !== 'string') {
    throw new CdkLocalError(
      'A2A --event must include a string "method" (a JSON-RPC method such as ' +
        `"agent/getCard" or "tasks/send"). Got keys: ${Object.keys(obj).join(', ')}.`,
      'LOCAL_INVOKE_AGENTCORE_A2A_EVENT_INVALID'
    );
  }
  return {
    method: obj['method'],
    ...(obj['params'] !== undefined && { params: obj['params'] }),
  };
}

export function emitA2aResult(result: A2aInvokeResult): void {
  if (!result.ok) {
    getLogger().warn('A2A server returned a JSON-RPC error.');
    process.exitCode = 1;
  }
  process.stdout.write(`${result.raw}\n`);
}

export function platformToArchitecture(platform: string): 'x86_64' | 'arm64' {
  return platform === 'linux/amd64' ? 'x86_64' : 'arm64';
}

export type AgentCorePlatformSource = 'flag' | 'template' | 'default' | 'unresolved';

export function resolveAgentCorePlatform(
  explicit: string | undefined,
  resource: { Properties?: Record<string, unknown> } | undefined
): { platform: string; source: AgentCorePlatformSource } {
  if (explicit !== undefined) return { platform: explicit, source: 'flag' };
  const cpu = resource?.Properties?.['CpuConfigurations'];
  if (cpu === undefined) return { platform: 'linux/arm64', source: 'default' };
  if (!Array.isArray(cpu)) return { platform: 'linux/arm64', source: 'unresolved' };
  if (cpu.length === 0) return { platform: 'linux/arm64', source: 'default' };
  const first: unknown = cpu[0];
  if (first === null || typeof first !== 'object' || Array.isArray(first)) {
    return { platform: 'linux/arm64', source: 'unresolved' };
  }
  if (Object.keys(first).some((k) => k === 'Ref' || k.startsWith('Fn::'))) {
    return { platform: 'linux/arm64', source: 'unresolved' };
  }
  const arch = (first as Record<string, unknown>)['Architecture'];
  if (arch === undefined) return { platform: 'linux/arm64', source: 'default' };
  if (arch === 'X86_64') return { platform: 'linux/amd64', source: 'template' };
  if (arch === 'ARM64') return { platform: 'linux/arm64', source: 'template' };
  return { platform: 'linux/arm64', source: 'unresolved' };
}

export function resolveAgentCoreBootPlatform(
  options: { platform?: string | undefined },
  resolved: { logicalId: string; resource: { Properties?: Record<string, unknown> } }
): string {
  const { platform, source } = resolveAgentCorePlatform(options.platform, resolved.resource);
  const logger = getLogger();
  if (source === 'unresolved') {
    logger.warn(
      `AgentCore runtime ${displayIdent(resolved.logicalId)}: CpuConfigurations Architecture is not a ` +
        `literal X86_64 / ARM64, so the container is built and run as ${platform} (the AWS default). ` +
        'Pass --platform linux/amd64 for an X86_64 runtime.'
    );
  } else if (source === 'template') {
    logger.debug(`Platform ${platform} from the runtime's CpuConfigurations Architecture.`);
  }
  return platform;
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
  // Caller mode: swap out the --role-arn credentials before any --profile / --assume-role
  // injection, which must win.
  return applyWorkloadEnvCredentials(env);
}

async function assumeAgentCoreExecutionRole(
  roleArn: string,
  region: string | undefined,
  profile: string | undefined,
  emulateRoleVia: string | undefined
): Promise<{ accessKeyId: string; secretAccessKey: string; sessionToken: string }> {
  // Throw AssumeRoleFailure, not CdkLocalError: assumeRoleDetail withholds the message of other
  // non-service errors.
  if (!isIamRoleArn(roleArn)) {
    throw new AssumeRoleFailure(
      refusedRoleArnMessage(roleArn),
      `the role ARN is not well-formed: ${describeRejectedRoleArn(roleArn)}`
    );
  }
  const refusal = await mixedModeRoleRefusal(roleArn, region, profile);
  if (refusal !== undefined) {
    throw new AssumeRoleFailure(
      `AssumeRole(${flattenToOneLine(roleArn)}) not attempted: ${refusal}`,
      refusal
    );
  }
  const { STSClient, AssumeRoleCommand } = await import('@aws-sdk/client-sts');
  const sts = new STSClient(workloadStsClientConfig({ region, profile }));
  try {
    let response;
    try {
      response = await sts.send(
        new AssumeRoleCommand({
          RoleArn: roleArn,
          RoleSessionName: `${getEmbedConfig().resourceNamePrefix}-invoke-agentcore-${Date.now()}`,
          DurationSeconds: 3600,
        })
      );
    } catch (err) {
      const emulated = await emulateRoleAfterDeniedAssume(err, {
        roleArn,
        region,
        profile,
        emulateRoleVia,
        flag: '--assume-role',
        sessionNameSuffix: 'invoke-agentcore',
      });
      if (emulated !== undefined) return keepEmulatorIssuedCredentials(emulated);
      throw err;
    }
    const creds = response.Credentials;
    if (!creds?.AccessKeyId || !creds.SecretAccessKey || !creds.SessionToken) {
      throw new AssumeRoleFailure(
        `AssumeRole(${flattenToOneLine(roleArn)}) returned no usable credentials.`,
        'the response carried no usable credentials'
      );
    }
    return keepEmulatorIssuedCredentials({
      accessKeyId: creds.AccessKeyId,
      secretAccessKey: creds.SecretAccessKey,
      sessionToken: creds.SessionToken,
    });
  } finally {
    sts.destroy();
  }
}

export async function readEvent(options: LocalInvokeAgentCoreOptions): Promise<unknown> {
  if (options.event && options.eventStdin) {
    throw new Error('--event and --event-stdin are mutually exclusive.');
  }
  if (options.eventStdin) {
    return parseEvent(await readStdin(), '<stdin>');
  }
  if (options.event) {
    let raw: string;
    try {
      raw = readFileSync(options.event, 'utf-8');
    } catch (err) {
      throw new Error(
        `Failed to read --event file '${options.event}': ${err instanceof Error ? err.message : String(err)}`
      );
    }
    return parseEvent(raw, options.event);
  }
  return {};
}

function parseEvent(raw: string, source: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Failed to parse event payload from ${source} as JSON: ${err instanceof Error ? err.message : String(err)}`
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

export async function* readStdinLines(): AsyncIterable<string> {
  const { createInterface } = await import('node:readline');
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (line.length === 0) continue;
      yield line;
    }
  } finally {
    rl.close();
  }
}

export const WS_REPL_PROMPT = '> ';

export function wrapWsOnMessage(
  sink: (text: string) => void,
  interactive: boolean
): (text: string) => void {
  if (!interactive) return sink;
  return (text) => {
    sink(text.endsWith('\n') ? text : `${text}\n`);
    sink(WS_REPL_PROMPT);
  };
}

export function readEnvOverridesFile(filePath: string | undefined): EnvOverrideFile | undefined {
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
  return parsed as EnvOverrideFile;
}

/**
 * Issue #255 — `cdkl invoke-agentcore --watch` main loop. Wraps the
 * `/ws` dispatch in a reload-driven loop:
 *
 *   1. Open the WebSocket against the current container; stream frames
 *      to stdout. The connection is bound to an abort signal the
 *      watcher fires when a source change is detected.
 *   2. When the agent closes the stream naturally (no reload pending),
 *      the loop exits — `--watch` does NOT auto-reconnect on a benign
 *      close (the user can `^C` to leave or just re-run the command).
 *   3. When a reload fires, the abort signal closes the WS cleanly
 *      (resolves with the current frame count, not a reject), then the
 *      classifier picks `'rebuild'` vs `'soft-reload'` and the
 *      corresponding container-swap helper runs. After the swap, the
 *      loop re-opens the WS against the new / restarted container with
 *      the same `--event` first frame + a fresh stdin reader (when
 *      `interactive` mode is active — see `args.interactive`).
 *
 * Active `/ws` socket handling: the AgentCore `/ws` protocol does not
 * define mid-session container handoff, so the only honest local-dev
 * semantic is "close the socket cleanly and let the client reconnect."
 * The reload firing logs that loudly so the user sees it.
 *
 * `softReload` and `rebuild` are passed as callbacks so the watch loop
 * itself stays uncoupled from the boot pipeline + the docker helpers
 * the outer command owns. The host-side teardown (state provider
 * dispose, container removal, profile creds-file dispose) is the
 * outer command's `finally` cleanup — the watch loop only swaps the
 * one agent container.
 *
 * @internal — exported so a unit test can drive the loop without the
 * full Docker + chokidar pipeline.
 */
export async function runAgentCoreWatchLoop(args: {
  containerHost: string;
  hostPort: number;
  event: unknown;
  sessionId: string;
  timeoutMs: number;
  interactive: boolean;
  authorization?: string;
  options: LocalInvokeAgentCoreOptions;
  resolvedTarget: string;
  resolved: ResolvedAgentCoreRuntime;
  synthesizer: Synthesizer;
  synthOpts: SynthesisOptions;
  stacks: StackInfo[];
  rebuild: (
    signal?: AbortSignal
  ) => Promise<{ containerId: string; hostPort: number; stacks: StackInfo[]; platform?: string }>;
  platform?: string;
  softReload: (newAssetSourceDir: string) => Promise<{ stacks: StackInfo[] }>;
  __wsInvoker?: typeof invokeAgentCoreWs;
  __watcherFactory?: (onChange: (changedPaths: readonly string[]) => void) => FileWatcher;
  registerStop?: (stop: () => Promise<void>) => void;
  __waitForPing?: (host: string, port: number) => Promise<void>;
  __classifierContext?: (
    changedPaths: readonly string[]
  ) => Promise<ReloadAssetContext | undefined>;
}): Promise<void> {
  const logger = getLogger();
  const wsInvoker = args.__wsInvoker ?? invokeAgentCoreWs;
  const waitForPing = args.__waitForPing ?? waitForAgentCorePing;

  let currentHostPort = args.hostPort;
  let currentStacks = args.stacks;
  let livePlatform = args.platform;

  let reloadQueue: ReloadQueue | undefined;
  let currentAbort: AbortController | undefined;
  let pendingReload = false;
  let reloadFailed = false;

  const watcherFactory =
    args.__watcherFactory ??
    ((onChange) => {
      const watchRoot = process.cwd();
      const { ignored, shouldTrigger, excludePatterns } = createWatchPredicates({
        watchRoot,
        output: args.options.output,
        watchConfig: resolveWatchConfig(),
      });
      logger.info(
        `Watching ${watchRoot} for source changes (excluding ${excludePatterns.join(', ')}).`
      );
      return createFileWatcher({ paths: [watchRoot], ignored, shouldTrigger, onChange });
    });

  const cdkOutDir = args.options.output;
  const assetLoader = new AssetManifestLoader();

  reloadQueue = createReloadQueue({
    run: async (changedPaths, signal) => {
      let verdict: ReloadVerdict = { kind: 'rebuild', reason: 'classifier not consulted' };
      let assetCtx: ReloadAssetContext | undefined;
      try {
        let freshStacks: StackInfo[] | undefined;
        if (args.__classifierContext) {
          assetCtx = await args.__classifierContext(changedPaths);
        } else {
          ({ stacks: freshStacks } = await args.synthesizer.synthesize(args.synthOpts));
          const oldAssetHash = await deriveOldAssetHash({
            resolvedTarget: args.resolvedTarget,
            resolved: args.resolved,
            stacks: currentStacks,
            cdkOutDir,
            assetLoader,
          });
          assetCtx = await loadAgentCoreAssetContext({
            resolvedTarget: args.resolvedTarget,
            resolved: args.resolved,
            stacks: freshStacks,
            cdkOutDir,
            assetLoader,
            oldAssetHash,
          });
        }
        verdict = classifySourceChange(changedPaths, assetCtx);
        if (verdict.kind === 'soft-reload' && livePlatform !== undefined && freshStacks) {
          verdict = promoteSoftReloadOnPlatformChange(
            verdict,
            resolveAgentCorePlatform(
              args.options.platform,
              resolveAgentCoreTarget(args.resolvedTarget, freshStacks).resource
            ).platform,
            livePlatform
          );
        }
        logger.info(
          `Detected source change (${changedPaths.length} path(s)); verdict=${verdict.kind} (${verdict.reason}).`
        );
      } catch (err) {
        logger.warn(
          `Reload: classifier context unavailable ` +
            `(${err instanceof Error ? err.message : String(err)}); falling back to rebuild.`
        );
        verdict = {
          kind: 'rebuild',
          reason: 'classifier context unavailable; falling back to rebuild',
        };
      }
      if (signal.aborted) return;
      // Set pendingReload before aborting, so the resolved WS dispatch re-enters the loop instead
      // of exiting.
      pendingReload = true;
      logger.warn(
        'cdkl invoke-agentcore --watch: source change detected; closing the active /ws ' +
          'socket so the client can reconnect to the rebuilt container.'
      );
      currentAbort?.abort();
      try {
        if (verdict.kind === 'soft-reload') {
          const { stacks: newStacks } = await args.softReload(verdict.newAssetSourceDir);
          currentStacks = newStacks;
          logger.info(
            `Reload: soft-reloaded the agent container (docker cp + docker restart; ` +
              `container ID + host port preserved).`
          );
        } else {
          const {
            containerId: _newId,
            hostPort: newHostPort,
            stacks: newStacks,
            platform: rebuiltPlatform,
          } = await args.rebuild(signal);
          currentHostPort = newHostPort;
          currentStacks = newStacks;
          if (rebuiltPlatform !== undefined) livePlatform = rebuiltPlatform;
          logger.info(`Reload: rebuilt the agent container.`);
        }
      } catch (err) {
        if (signal.aborted) {
          logger.info('Reload cancelled: shutting down.');
          reloadFailed = true;
          currentAbort?.abort();
          return;
        }
        logger.error(
          `Reload failed: ${err instanceof Error ? err.message : String(err)}. ` +
            'The previous container may already be torn down; exiting --watch loop. ' +
            'Re-run cdkl invoke-agentcore --watch to recover.'
        );
        reloadFailed = true;
        currentAbort?.abort();
      }
    },
    onError: (err) =>
      logger.error(`Reload chain threw: ${err instanceof Error ? err.message : String(err)}`),
  });
  const queue = reloadQueue;
  const watcher = watcherFactory((changedPaths) => queue.schedule(changedPaths));
  args.registerStop?.(() =>
    stopWatchReloads({
      watcher,
      queue,
      onWatcherCloseError: (err) =>
        logger.warn(`Watcher close failed: ${err instanceof Error ? err.message : String(err)}`),
    })
  );

  try {
    let firstIteration = true;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      if (reloadFailed) break;
      await waitForPing(args.containerHost, currentHostPort);
      if (firstIteration) {
        logger.info(
          args.interactive
            ? 'Opening the agent /ws WebSocket (interactive — stdin lines = follow-up frames; Ctrl-D to end)...'
            : 'Opening the agent /ws WebSocket and streaming frames...'
        );
        firstIteration = false;
      } else {
        logger.info(
          args.interactive
            ? 'Re-opening the agent /ws WebSocket (interactive) against the rebuilt container...'
            : 'Re-opening the agent /ws WebSocket against the rebuilt container...'
        );
      }
      const abort = new AbortController();
      currentAbort = abort;
      pendingReload = false;
      const frameSource = args.interactive ? readStdinLines() : undefined;
      try {
        const result = await wsInvoker(args.containerHost, currentHostPort, args.event, {
          sessionId: args.sessionId,
          timeoutMs: args.timeoutMs,
          onMessage: wrapWsOnMessage((text) => process.stdout.write(text), args.interactive),
          abortSignal: abort.signal,
          ...(args.authorization && { authorization: args.authorization }),
          ...(frameSource && { frameSource }),
        });
        await new Promise((r) => setTimeout(r, 250));
        emitWsResult(result);
      } finally {
        currentAbort = undefined;
      }
      if (!pendingReload) {
        await queue.idle();
        if (!pendingReload) break;
      }
      await queue.idle();
    }
  } finally {
    await stopWatchReloads({
      watcher,
      queue,
      onWatcherCloseError: (err) =>
        logger.warn(`Watcher close failed: ${err instanceof Error ? err.message : String(err)}`),
    });
  }
}

/**
 * Issue #255 — soft-reload the agent container in place. `docker cp`
 * the freshly-synthed asset directory contents into the running
 * container's WORKDIR + `docker restart` the container.
 *
 * - WORKDIR is resolved from the live container's image config via
 *   `docker inspect --format '{{.Config.WorkingDir}}'`. An empty
 *   WORKDIR (Docker runtime default) maps to `/`. For
 *   CodeConfiguration runtimes the generated Dockerfile sets
 *   `WORKDIR /app`, so the copy lands there.
 * - The trailing `/.` on the source ensures CONTENTS are copied
 *   (not the directory itself); the trailing `/` on the dest forces
 *   docker cp to treat it as a directory.
 * - `docker restart` cycles PID 1 — the new source is picked up by
 *   the interpreted-language runtime on its next startup. The
 *   container ID + host port + network are preserved across the
 *   restart, so the surrounding watch loop's host-port reference
 *   stays valid.
 *
 * @internal — exported for unit tests of the docker-cp + docker-restart
 * shape without standing up a real container.
 */
const execFileAsync = promisify(execFileCb);

function describeExecError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const stderr = (err as { stderr?: unknown }).stderr;
  const stderrText =
    typeof stderr === 'string'
      ? stderr.trim()
      : stderr instanceof Buffer
        ? stderr.toString('utf8').trim()
        : '';
  return stderrText ? `${err.message}\n${stderrText}` : err.message;
}

export async function softReloadAgentContainer(
  containerId: string,
  newAssetSourceDir: string
): Promise<void> {
  const logger = getLogger();
  const dockerCmd = getDockerCmd();

  let workdir: string;
  try {
    const { stdout } = await execFileAsync(dockerCmd, [
      'inspect',
      '--format',
      '{{.Config.WorkingDir}}',
      containerId,
    ]);
    workdir = stdout.trim() || '/';
  } catch (err) {
    throw new CdkLocalError(
      `softReloadAgentContainer: docker inspect of container '${containerId}' failed: ` +
        `${describeExecError(err)}.`,
      'LOCAL_INVOKE_AGENTCORE_WATCH_SOFT_RELOAD_INSPECT_FAILED'
    );
  }
  const workdirDest = workdir.endsWith('/') ? workdir : `${workdir}/`;
  logger.info(
    `Soft-reload: docker cp ${flattenToOneLine(newAssetSourceDir)} -> ${containerId}:${workdirDest}; restart.`
  );
  try {
    await execFileAsync(
      dockerCmd,
      ['cp', `${newAssetSourceDir}/.`, `${containerId}:${workdirDest}`],
      {
        maxBuffer: 64 * 1024 * 1024,
      }
    );
  } catch (err) {
    throw new CdkLocalError(
      `softReloadAgentContainer: docker cp into '${containerId}:${workdir}' failed: ` +
        `${describeExecError(err)}.`,
      'LOCAL_INVOKE_AGENTCORE_WATCH_SOFT_RELOAD_CP_FAILED'
    );
  }
  try {
    await execFileAsync(dockerCmd, ['restart', containerId]);
  } catch (err) {
    throw new CdkLocalError(
      `softReloadAgentContainer: docker restart of '${containerId}' failed: ` +
        `${describeExecError(err)}.`,
      'LOCAL_INVOKE_AGENTCORE_WATCH_SOFT_RELOAD_RESTART_FAILED'
    );
  }
  // `docker restart` kills the loopback forwarder; reattach outside the restart's try to keep its
  // own error message.
  const wiring = getActiveWorkloadAwsWiring();
  if (wiring) await attachLoopbackForwarder(containerId, wiring);
}

/**
 * Issue #255 — build the per-firing classifier context for the agent
 * container. Mirrors the ECS service emulator's `loadAssetContextForTarget`
 * shape: returns `undefined` (and the classifier defaults to `'rebuild'`)
 * when the runtime's image is not a CDK docker-image asset, or when the
 * asset manifest lookup misses for either the OLD or NEW synth.
 *
 * For a CodeConfiguration (`fromCodeAsset`) runtime we treat the bundle's
 * `codeAssetHash` as the asset hash + the staged source directory as
 * `newAssetSourceDir`, and synthesize a `Dockerfile` basename that never
 * matches a real file (the generated Dockerfile lives in a build tmpdir,
 * not the source tree, so chokidar can't observe an edit to it). A
 * `fromS3` bundle has no local source tree, so it returns `undefined` and
 * the classifier defaults to rebuild.
 *
 * Container artifacts go through the same `AssetManifestLoader` lookup
 * the ECS path uses, then read `source.directory` + `source.dockerFile`
 * off the matched docker-image entry.
 *
 * @internal — exported for the watch loop's classifier dispatch test.
 */
export async function loadAgentCoreAssetContext(args: {
  resolvedTarget: string;
  resolved: ResolvedAgentCoreRuntime;
  stacks: StackInfo[];
  cdkOutDir: string;
  assetLoader: AssetManifestLoader;
  oldAssetHash: string | undefined;
}): Promise<ReloadAssetContext | undefined> {
  const { resolvedTarget, resolved, stacks, cdkOutDir, assetLoader, oldAssetHash } = args;
  const newCandidate = pickAgentCoreCandidateStack(resolvedTarget, stacks);
  if (!newCandidate) return undefined;
  if (resolved.codeArtifact) {
    if (resolved.codeArtifact.s3Source) return undefined;
    const manifest = await assetLoader.loadStackManifest(newCandidate, cdkOutDir);
    if (!manifest) return undefined;
    const fileAssets = assetLoader.getFileAssets(manifest);
    const asset = fileAssets.get(resolved.codeArtifact.codeAssetHash);
    if (!asset) return undefined;
    const sourceDir = assetLoader.getAssetSourcePath(
      watchManifestDir(newCandidate, cdkOutDir),
      asset,
      {
        assetOutdir: outputAssetBound(newCandidate, cdkOutDir),
        subject: `AgentCore Runtime ${displayUntrustedValue(resolved.logicalId)} code bundle`,
        wrapError: (message) =>
          new CdkLocalError(message, 'LOCAL_INVOKE_AGENTCORE_CODE_SOURCE_ESCAPES_ASSEMBLY'),
      }
    );
    return {
      ...(oldAssetHash !== undefined && { oldAssetHash }),
      newAssetHash: resolved.codeArtifact.codeAssetHash,
      newAssetSourceDir: sourceDir,
      // Sentinel that matches no source file: the real Dockerfile is generated in a tmpdir.
      dockerFile: '.cdkl-agentcore-generated-Dockerfile',
    };
  }
  if (resolved.containerUri === undefined) return undefined;
  const manifest = await assetLoader.loadStackManifest(newCandidate, cdkOutDir);
  if (!manifest) return undefined;
  const dockerImageEntry = getDockerImageBySourceHash(manifest, resolved.containerUri);
  if (!dockerImageEntry) return undefined;
  const newAssetHash = dockerImageEntry.hash;
  const newDockerImage = dockerImageEntry.asset;
  if (!newDockerImage.source.directory) return undefined;
  // An absolute source.directory outside the app outdir must be refused: it gets `docker cp`'d
  // into the container.
  const newAssetSourceDir = resolveAssetSourcePath({
    manifestDir: watchManifestDir(newCandidate, cdkOutDir),
    value: newDockerImage.source.directory,
    assetOutdir: outputAssetBound(newCandidate, cdkOutDir),
    absolute: 'honour',
    field: 'source.directory',
    subject: `AgentCore Runtime ${displayUntrustedValue(resolved.logicalId)} image asset`,
    action: 'copy from it',
    sink: 'copy that directory into the running agent container on a soft reload',
    wrapError: (message) =>
      new CdkLocalError(message, 'LOCAL_INVOKE_AGENTCORE_CODE_SOURCE_ESCAPES_ASSEMBLY'),
  });
  return {
    ...(oldAssetHash !== undefined && { oldAssetHash }),
    newAssetHash,
    newAssetSourceDir,
    dockerFile: path.basename(newDockerImage.source.dockerFile ?? 'Dockerfile'),
  };
}

export async function deriveOldAssetHash(args: {
  resolvedTarget: string;
  resolved: ResolvedAgentCoreRuntime;
  stacks: StackInfo[];
  cdkOutDir: string;
  assetLoader: AssetManifestLoader;
}): Promise<string | undefined> {
  const { resolvedTarget, resolved, stacks, cdkOutDir, assetLoader } = args;
  if (resolved.codeArtifact) return resolved.codeArtifact.codeAssetHash;
  if (resolved.containerUri === undefined) return undefined;
  const candidate = pickAgentCoreCandidateStack(resolvedTarget, stacks);
  if (!candidate) return undefined;
  const manifest = await assetLoader.loadStackManifest(candidate, cdkOutDir);
  if (!manifest) return undefined;
  const entry = getDockerImageBySourceHash(manifest, resolved.containerUri);
  return entry?.hash;
}

export function createLocalInvokeAgentCoreCommand(
  opts: CreateLocalInvokeAgentCoreCommandOptions = {}
): Command {
  setEmbedConfig(opts.embedConfig);
  const cmd = new Command('invoke-agentcore')
    .description(
      'Run a Bedrock AgentCore Runtime container locally and invoke it once over its protocol ' +
        'contract: HTTP (POST /invocations + GET /ping on 8080; SSE / WebSocket are HTTP wire-shape ' +
        'variants on the same port), MCP (POST /mcp Streamable HTTP on 8000), A2A, or AGUI. ' +
        'Resolves the AWS::BedrockAgentCore::Runtime, pulls/builds its container, injects ' +
        'env vars + AWS credentials, and prints the response. For an MCP runtime, runs the session ' +
        'handshake then sends one JSON-RPC request (tools/list by default, or the method/params from ' +
        '--event). Target accepts a CDK display path (MyStack/MyAgent) or stack-qualified logical ID ' +
        '(MyStack:MyAgentRuntime1234). Single-stack apps may omit the stack prefix. ' +
        'Omit <target> in an interactive terminal to pick from a list. ' +
        'Supports the container artifact and the CodeConfiguration managed-runtime artifact ' +
        '(fromCodeAsset, built from source) on all four protocols; the agent calls real AWS for managed services.'
    )
    .argument(
      '[target]',
      'CDK display path or stack-qualified logical ID of the AgentCore Runtime to invoke (omit to pick interactively in a TTY)'
    )
    .action(
      withErrorHandling(
        async (target: string | undefined, options: LocalInvokeAgentCoreOptions) => {
          await localInvokeAgentCoreCommand(target, options, opts.extraStateProviders);
        }
      )
    );

  addInvokeAgentCoreSpecificOptions(cmd);
  [...commonOptions(), ...appOptions(), ...contextOptions].forEach((opt) => cmd.addOption(opt));
  cmd.addOption(regionOption);
  return cmd;
}

export function addInvokeAgentCoreSpecificOptions(cmd: Command): Command {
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
        '--session-id <id>',
        'AgentCore runtime session id header value (default: a random UUID)'
      )
    )
    .addOption(
      new Option(
        '--ws',
        "Stream over the HTTP-protocol agent's bidirectional /ws WebSocket endpoint (on 8080) " +
          'instead of POST /invocations: send --event as the first frame and print every received ' +
          'frame to stdout until the agent closes. ' +
          'When stdin is a TTY, additionally reads stdin lines as follow-up text frames ' +
          '(multi-turn REPL; Ctrl-D to end). When stdin is piped / redirected / non-TTY (CI), ' +
          'only the initial --event frame is sent (one-shot). Force one-shot in a TTY with ' +
          '`cdkl ... --ws </dev/null`. Ignored for an MCP runtime.'
      ).default(false)
    )
    .addOption(
      new Option(
        '--bearer-token <jwt>',
        'Bearer JWT this command SUPPLIES (the supplier role) when the runtime declares a ' +
          'customJwtAuthorizer — `cdkl invoke-agentcore` is the local-dev client making the ' +
          'outbound call, so it always presents this token to its own invocation. Verified ' +
          "against the runtime's OIDC discovery URL (signature / issuer / expiry / audience) " +
          'before the container starts, then forwarded to /invocations as Authorization: ' +
          'Bearer <jwt>. ' +
          'Contrast with `cdkl start-alb --bearer-token`, where the role is reversed — the ' +
          'ALB front-door RECEIVES inbound requests and injects this token only as a default ' +
          'when an inbound request has none (default-when-missing).'
      )
    )
    .addOption(
      new Option(
        '--no-verify-auth',
        'Skip inbound JWT verification even when the runtime declares a customJwtAuthorizer ' +
          '(local-dev escape hatch). A --bearer-token, if given, is still forwarded.'
      )
    )
    .addOption(
      new Option(
        '--sigv4',
        'Sign the /invocations POST with AWS SigV4 (service bedrock-agentcore) using the resolved ' +
          'credentials, matching the cloud default when the runtime declares no customJwtAuthorizer. ' +
          'Opt-in: default unsigned. Mutually exclusive with --bearer-token; ignored on a JWT-protected runtime.'
      ).default(false)
    )
    .addOption(
      new Option(
        '--platform <platform>',
        'docker --platform for the agent container (linux/amd64 or linux/arm64). Default: from the ' +
          "runtime's CpuConfigurations Architecture (X86_64 -> linux/amd64; ARM64, absent or " +
          'not a literal -> linux/arm64). Used for both the image build and docker run.'
      ).choices(['linux/amd64', 'linux/arm64'])
    )
    .addOption(
      new Option(
        '--no-pull',
        'Skip docker pull (use cached image) — no-op for the local-build path'
      )
    )
    .addOption(
      new Option(
        '--no-build',
        'Skip docker build on the local-asset path (use the previously-built tag). No-op for the ECR / registry pull paths.'
      )
    )
    .addOption(
      new Option(
        '--container-host <host>',
        'Host IP the host uses to bind the agent port to. Must be a numeric IP (Docker rejects hostnames here). Defaults to 127.0.0.1.'
      ).default('127.0.0.1')
    )
    .addOption(
      new Option(
        '--timeout <ms>',
        'Per-request timeout in milliseconds. Applied to POST /invocations, POST /mcp, and the ' +
          '/ws open-to-close window. Raise this for long-running agent calls that exceed the default.'
      )
        .default(120000)
        .argParser(parseTimeoutMs)
    )
    .addOption(
      new Option(
        '--assume-role [arn]',
        "Assume the runtime's execution role and forward STS-issued temp credentials to the container " +
          'so the agent runs with the deployed role. Three forms: ' +
          '(1) `--assume-role <arn>` assumes the explicit ARN; ' +
          "(2) `--assume-role` (bare) uses the runtime's RoleArn when it is a literal ARN; " +
          '(3) `--no-assume-role` opts out. ' +
          "Off by default — the developer's shell credentials are forwarded unchanged."
      )
    )
    .addOption(emulateRoleViaOption('--assume-role'))
    .addOption(
      new Option(
        '--ecr-role-arn <arn>',
        'Role ARN to assume before authenticating against ECR for cross-account / centralized registries. ' +
          'Same-account / same-region pulls do not need this flag.'
      )
    )
    .addOption(
      new Option(
        '--from-cfn-stack [cfn-stack-name]',
        'Read a deployed CloudFormation stack via ListStackResources and substitute Ref / Fn::ImportValue ' +
          'in env vars with the deployed physical IDs / exports. Bare form uses the resolved stack name; ' +
          'pass an explicit value when the CFn stack name differs.'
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
        '--watch',
        'Re-synth and reload the agent container on CDK source changes. Only meaningful with the ' +
          'long-running --ws session path; single-shot POST /invocations, ' +
          'MCP, and A2A invocations run once and exit, so --watch is logged as a no-op WARN for them ' +
          'and the single shot proceeds. The active /ws socket is closed cleanly on every reload firing ' +
          'so the next session connects to the rebuilt container — the honest local-dev semantic.'
      ).default(false)
    );
}

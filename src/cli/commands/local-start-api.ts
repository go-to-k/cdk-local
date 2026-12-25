import {
  deployedFillMayBeSecret,
  firstUsableRegion,
  keysNotFromTemplate,
  resolveDynamicReferencesInEnv,
} from '../../local/dynamic-reference-resolver.js';
import {
  addAwsEndpointOptions,
  emulateRoleViaOption,
  warnIfEmulateRoleViaUnused,
} from '../options.js';
import {
  activateWorkloadAwsWiring,
  stateRoleRecordIsEmulatorSide,
  takeAwsEmulatorStateSourceHint,
} from '../../local/workload-aws-wiring.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { Command, Option } from 'commander';
import {
  appOptions,
  commonOptions,
  contextOptions,
  regionOption,
  parseContextOptions,
  parseAssumeRoleToken,
  effectiveAssumeRoleArn,
  normalizeStartApiAssumeRole,
  type AssumeRoleOption,
} from '../options.js';
import { resolveProfileCredentials } from '../../utils/profile-resolver.js';
import {
  accountLookupStsClientConfig,
  applyWorkloadEnvCredentials,
  warnWorkloadCredentialsStripped,
} from '../../utils/workload-identity.js';
import { getLogger } from '../../utils/logger.js';
import { describeAwsFailureForWarn, flattenToOneLine } from '../../local/credential-error.js';
import { displayUntrustedValue } from '../../utils/assembly-path.js';
import { displayIdent, displayStackName } from '../../utils/ident-display.js';
import {
  applyRoleArnIfSet,
  assumeRoleCredentials,
  describeRejectedRoleArn,
  isIamRoleArn,
} from '../../utils/role-arn.js';
import { CdkLocalError, withErrorHandling } from '../../utils/error-handler.js';
import { listTargets } from '../../local/target-lister.js';
import { isInteractive, pickManyTargets } from '../../local/target-picker.js';
import { Synthesizer, type SynthesisOptions } from '../../synthesis/synthesizer.js';
import {
  registeredStack,
  rootStackName,
  topLevelStacks,
  withNestedDescendants,
  withNestedStacks,
} from '../../synthesis/nested-stacks.js';
import { resolveApp, resolveWatchConfig, type CdkWatchConfig } from '../config-loader.js';
import { createGlobMatcher } from '../../utils/glob-match.js';
import { readCdkPathOrUndefined, stackForConstructPath } from '../cdk-path.js';
import { mixedModeEmulatorRoleWarning, resolveExecutionRoleArnFromState } from './local-invoke.js';
import type { AwsEmulatorWorkload } from '../../utils/aws-proxy.js';
import type { LocalStateProvider } from '../../local/local-state-provider.js';
import {
  createLocalStateProvider,
  deployedStackNamePseudo,
  groupWorkloadsRoutedApart,
  UNNAMED_WORKLOAD,
  isCfnFlagPresent,
  hasExtraStateProviderActive,
  rejectExplicitCfnStackWithMultipleStacks,
  resolveCfnFallbackRegion,
  type ExtraStateProviders,
} from './local-state-source.js';
import {
  getEmbedConfig,
  setEmbedConfig,
  type CdkLocalEmbedConfig,
} from '../../local/embed-config.js';
import type { StackInfo } from '../../synthesis/assembly-reader.js';
import type { TemplateResource } from '../../types/resource.js';
import type { ResourceState, StackState } from '../../types/state.js';
import { prefetchStateAttributes } from '../../local/state-attribute-readback.js';
import {
  applyDeployedEnvFallback,
  substituteEnvVarsFromState,
  type PseudoParameters,
  type SubstitutionContext,
} from '../../local/state-resolver.js';
import { derivePartitionAndUrlSuffix } from '../../local/ecs-task-resolver.js';
import { resolveRuntimeFileExtension, resolveRuntimeImage } from '../../local/runtime-image.js';
import { ensureDockerAvailable, pullImage } from '../../local/docker-runner.js';
import {
  applyDebuggerEnv,
  debugTimeoutNotice,
  rieInvokeTimeoutMs,
} from '../../local/debug-timeout.js';
import { architectureToPlatform, buildContainerImage } from '../../local/docker-image-builder.js';
import { parseEcrUri, pullEcrImage } from '../../local/ecr-puller.js';
import {
  derivePseudoParametersFromRegion,
  tryResolveImageFnJoin,
} from '../../local/intrinsic-image.js';
import {
  AssetManifestLoader,
  getDockerImageBySourceHash,
} from '../../assets/asset-manifest-loader.js';
import type { DockerImageAssetSource } from '../../types/assets.js';
import { discoverRoutes, type DiscoveredRoute } from '../../local/route-discovery.js';
import {
  discoverWebSocketApis,
  filterWebSocketApisByIdentifiers,
  availableWebSocketApiIdentifiers,
  type DiscoveredWebSocketApi,
} from '../../local/websocket-route-discovery.js';
import {
  attachWebSocketServer,
  handleManagementRequest,
  type AttachedWebSocketServer,
} from '../../local/websocket-server.js';
import { buildMgmtEndpointEnvUrl } from '../../local/websocket-mgmt-api.js';
import { HOST_GATEWAY_MIN_VERSION, probeHostGatewaySupport } from '../../local/docker-version.js';
import { warnSsrfRiskyUri } from '../../local/rest-v1-integrations.js';
import {
  createContainerPool,
  type ContainerSpec,
  type ContainerPool,
} from '../../local/container-pool.js';
import { resolveRieWrap } from '../../local/rie-mount.js';
import {
  startApiServer,
  readMtlsMaterialsFromDisk,
  type ServerState,
  type StartedApiServer,
  type MtlsServerConfig,
} from '../../local/http-server.js';
import {
  availableApiIdentifiers,
  filterRoutesByApiIdentifiers,
  groupRoutesByServer,
  type ApiServerGroup,
} from '../../local/api-server-grouping.js';
import {
  readEnvVarsFileText,
  resolveEnvVars,
  type EnvOverrideFile,
} from '../../local/env-resolver.js';
import {
  assetPathDirs,
  extractEphemeralStorageMb,
  materializeAssetCodeDir,
  resolveAssetCodeDirectory,
  resolveLambdaArchitecture,
  resolveLambdaLayers,
  type ResolvedLambdaLayer,
} from '../../local/lambda-resolver.js';
import { materializeLayerFromArn } from '../../local/layer-arn-materializer.js';
import { copyLayerTreeLastWins } from '../../local/layer-tree-copy.js';
import { describeStacks, matchStacks } from '../stack-matcher.js';
import {
  buildCorsConfigByApiId,
  buildCorsConfigFromCloudFrontChain,
  type CorsConfig,
} from '../../local/cors-handler.js';
import {
  attachStageContext,
  buildStageMap,
  type ResolvedStage,
} from '../../local/stage-resolver.js';
import { createFileWatcher, type FileWatcher } from '../../local/file-watcher.js';
import { createReloadQueue, stopWatchReloads, type ReloadQueue } from '../../local/reload-queue.js';
import { createShutdownSignalHandler } from '../../utils/shutdown-signal.js';
import { type NextStateMaterial } from '../../local/reload-orchestrator.js';
import {
  attachAuthorizers,
  resolveJwtAuthorizerIntrinsics,
  warnUnenforcedRouteAuthSettings,
  type AuthorizerInfo,
  type RouteWithAuth,
} from '../../local/authorizer-resolver.js';
import { createAuthorizerCache } from '../../local/authorizer-cache.js';
import {
  buildCognitoJwksUrl,
  buildJwksUrlFromIssuer,
  createJwksCache,
  type WarnedAt,
} from '../../local/cognito-jwt.js';
import { defaultCredentialsLoader, type CredentialsLoader } from '../../local/sigv4-verify.js';
import { singleFlight } from '../../utils/single-flight.js';
import { formatAuthority } from '../../utils/url-authority.js';
import { resolveContainerRegion, setContainerRegion } from '../../utils/profile-region.js';
import { namedEnvAwsRegion, regionOrAmbientDefault } from '../../utils/ambient-default-region.js';
import {
  writeProfileCredentialsFile,
  type ProfileCredentialsFile,
} from './local-profile-credentials-file.js';

interface LocalStartApiOptions {
  app?: string;
  output: string;
  verbose: boolean;
  region?: string;
  profile?: string;
  roleArn?: string;
  context?: string[];
  port: string;
  host: string;
  stack?: string;
  allStacks?: boolean;
  warm: boolean;
  perLambdaConcurrency: string;
  pull: boolean;
  build: boolean;
  ecrRoleArn?: string;
  containerHost: string;
  debugPortBase?: string;
  debugPort?: string;
  envVars?: string;
  assumeRole?: AssumeRoleOption;
  emulateRoleVia?: string;
  /**
   * Kept a separate boolean so Commander's bare flag cannot overwrite the --assume-role value
   * accumulator.
   */
  assumeRoleAuto?: boolean;
  layerRoleArn?: string;
  watch: boolean;
  stage?: string;
  api?: string;
  fromCfnStack?: string | boolean;
  strictSigv4?: boolean;
  stackRegion?: string;
  mtlsTruststore?: string;
  mtlsCert?: string;
  mtlsKey?: string;
  [key: string]: unknown;
}

export interface CreateLocalStartApiCommandOptions {
  extraStateProviders?: ExtraStateProviders;
  embedConfig?: CdkLocalEmbedConfig;
}

/**
 * Integ fixtures and `cdkl studio` parse this line; studio also requires a URL that `new URL()`
 * accepts.
 */
export function formatServerListeningBanner(
  scheme: string,
  host: string,
  port: number,
  pathSuffix: string,
  label: string
): string {
  return `Server listening on ${scheme}://${formatAuthority(host, port)}${pathSuffix}  (${label})\n`;
}

async function localStartApiCommand(
  targets: string[],
  options: LocalStartApiOptions,
  extraStateProviders: ExtraStateProviders | undefined
): Promise<void> {
  // Handlers are armed before synth: on boot failure, join any in-flight signal cleanup before
  // exiting.
  let boot:
    | { teardown: () => Promise<void>; detachSignals: () => void; signalled: () => boolean }
    | undefined;
  try {
    await serveStartApi(targets, options, extraStateProviders, (b) => {
      boot = b;
    });
  } catch (err) {
    if (boot) {
      await boot.teardown().catch(() => undefined);
      // A signal's shutdown owns the exit code (130 / 143); never race it with this error's exit
      // 1.
      if (boot.signalled()) await new Promise<never>(() => undefined);
      // An embedding host outlives a failed boot, so leave no signal listener behind.
      boot.detachSignals();
    }
    throw err;
  }
}

async function serveStartApi(
  targets: string[],
  options: LocalStartApiOptions,
  extraStateProviders: ExtraStateProviders | undefined,
  registerBoot: (boot: {
    teardown: () => Promise<void>;
    detachSignals: () => void;
    signalled: () => boolean;
  }) => void
): Promise<void> {
  const logger = getLogger();
  if (options.verbose) {
    logger.setLevel('debug');
  }

  let apiFilters: string[] = [...targets];
  if (options.api !== undefined) {
    if (targets.length > 0) {
      throw new Error(
        `Cannot specify both positional target(s) ([${targets.join(', ')}]) and --api flag ('${options.api}'). ` +
          `Use one or the other. The positional form is preferred — '--api' is a deprecated alias.`
      );
    }
    logger.warn(
      `[deprecated] --api <id> will be removed in a future major release. Use the positional argument instead: '${getEmbedConfig().cliName} start-api <id>'.`
    );
    apiFilters = [options.api];
  }

  const shouldPromptBare = shouldPromptBareMultiSelect(
    apiFilters,
    options.allStacks,
    isInteractive()
  );
  let effectiveTargets = [...apiFilters];
  const interactivePicked = { value: false };

  const allStacksConflictList = allStacksConflicts(options, targets, apiFilters);
  if (allStacksConflictList.length > 0) {
    throw new Error(
      `--all-stacks serves every stack's API and cannot be combined with a target subset selector (${allStacksConflictList.join(', ')}). ` +
        `Drop --all-stacks to target specific APIs, or drop the selector to serve them all. ` +
        `The bare --from-cfn-stack flag (no value) IS compatible with --all-stacks.`
    );
  }

  const normalizedAssumeRole = normalizeStartApiAssumeRole(
    options.assumeRole,
    options.assumeRoleAuto ?? false
  );
  if (normalizedAssumeRole === undefined) {
    delete options.assumeRole;
  } else {
    options.assumeRole = normalizedAssumeRole;
  }

  await activateWorkloadAwsWiring(options);
  warnIfEmulateRoleViaUnused(options.emulateRoleVia, {
    roleFlag: '--assume-role',
    roleRequested: normalizedAssumeRole !== undefined,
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

  const overrides = readEnvOverridesFile(options.envVars);
  const debugPortRaw = options.debugPortBase ?? options.debugPort;
  const debugPortBase = debugPortRaw ? parseDebugPort(debugPortRaw) : undefined;
  const perLambdaConcurrency = parsePerLambdaConcurrency(options.perLambdaConcurrency);
  const inlineTmpDirs = new Set<string>();
  const layerTmpDirs = new Set<string>();
  let profileCredsFile: ProfileCredentialsFile | undefined;

  // Declare all torn-down state and arm signal handlers before the first synth or container start.
  const servers: BootedApiServer[] = [];
  const wsServers: BootedWebSocketServer[] = [];
  // Holds every pool from creation; `servers` / `wsServers` learn a pool only once its server is
  // up.
  const bootPools: ContainerPool[] = [];
  let watcher: FileWatcher | undefined;
  let reloadQueue: ReloadQueue | undefined;
  let shuttingDown = false;
  let signalled = false;

  const runCleanup = singleFlight(async (): Promise<void> => {
    shuttingDown = true;
    // Stop the watcher and await any in-flight reload BEFORE disposing pools, or a fresh pool
    // leaks containers.
    await stopWatchReloads({
      watcher,
      queue: reloadQueue,
      onWatcherCloseError: (err) =>
        logger.warn(`watcher.close() failed: ${err instanceof Error ? err.message : String(err)}`),
    });
    // Close WebSockets (close frame 1001) before their HTTP server, so clients see a clean close.
    await Promise.allSettled(
      wsServers.map(async (ws) => {
        try {
          await ws.attached.close();
        } catch (err) {
          logger.warn(
            `WebSocket close() failed for ${ws.api.apiLogicalId}: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      })
    );
    await Promise.allSettled(
      servers.map(async ({ server, group }) => {
        try {
          await server.close();
        } catch (err) {
          logger.warn(
            `server.close() failed for ${group.displayName}: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      })
    );
    await Promise.allSettled(
      wsServers.map(async (ws) => {
        try {
          await ws.server.close();
        } catch (err) {
          logger.warn(
            `WebSocket server.close() failed for ${ws.api.apiLogicalId}: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      })
    );
    await Promise.allSettled(
      servers.map(async ({ server, group }) => {
        try {
          await server.getServerState().pool.dispose();
        } catch (err) {
          logger.warn(
            `pool.dispose() failed for ${group.displayName}: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      })
    );
    await Promise.allSettled(
      wsServers.map(async (ws) => {
        try {
          await ws.server.getServerState().pool.dispose();
        } catch (err) {
          logger.warn(
            `WebSocket pool.dispose() failed for ${ws.api.apiLogicalId}: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      })
    );
    await Promise.allSettled(
      bootPools.map(async (pool) => {
        try {
          await pool.dispose();
        } catch (err) {
          logger.warn(`pool.dispose() failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      })
    );
    for (const dir of inlineTmpDirs) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch (err) {
        logger.warn(
          `Failed to remove inline-code tmpdir ${dir}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    for (const dir of layerTmpDirs) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch (err) {
        logger.warn(
          `Failed to remove merged-layers tmpdir ${dir}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    if (profileCredsFile) {
      try {
        await profileCredsFile.dispose();
      } catch (err) {
        logger.warn(
          `Failed to remove profile credentials tmpdir ${profileCredsFile.hostPath}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  });
  const shutdown = createShutdownSignalHandler({
    cleanup: async () => {
      signalled = true;
      await runCleanup();
    },
    stoppingMessage: (signal) => `Received ${signal}, shutting down...`,
    forceExitHint: `Orphan containers may remain — run 'docker ps --filter name=${getEmbedConfig().resourceNamePrefix}-' and 'docker rm -f' to clean up.`,
    info: (m) => logger.info(m),
    warn: (m) => logger.warn(m),
  });

  const onSigint = (): void => shutdown('SIGINT');
  const onSigterm = (): void => shutdown('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  registerBoot({
    teardown: runCleanup,
    detachSignals: () => {
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
    },
    signalled: () => signalled,
  });

  const authorizerCache = createAuthorizerCache();
  const jwksCache = createJwksCache();
  const jwksWarnedAt: WarnedAt = new Map<string, number>();
  let sigV4CredentialsLoader: CredentialsLoader | undefined;
  const sigV4WarnedForeignIds = new Set<string>();
  const fromCfnTipEmitted: { value: boolean } = { value: false };
  const unmatchedTargetWarned = new Set<string>();
  const jwtIntrinsicWarned = new Set<string>();

  const synthesizeAndBuild = async (): Promise<NextStateMaterial> => {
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

    if (shouldPromptBare && !interactivePicked.value) {
      const apis = listTargets(stacks).apis;
      if (apis.length === 0) {
        throw new Error(
          `No APIs found in this CDK app to choose from. Run \`${getEmbedConfig().cliName} list\` to see what is available.`
        );
      }
      const picked = await pickManyTargets('Select APIs to serve', apis);
      apiFilters = picked;
      effectiveTargets = picked;
      interactivePicked.value = true;
    }

    const cfnStackFallback =
      typeof options.fromCfnStack === 'string' ? options.fromCfnStack : undefined;
    const targetStackPrefix = deriveSynthStackPrefix(effectiveTargets, stacks);
    const targetStacks = pickTargetStacks(
      stacks,
      options.stack,
      cfnStackFallback,
      targetStackPrefix,
      options.allStacks ||
        shouldSynthAllStacks(effectiveTargets, options.stack, cfnStackFallback, stacks)
    );
    if (targetStacks.length === 0) {
      throw new Error(
        'No stacks matched. Pass --stack <name> (or --from-cfn-stack <name>) or run from a single-stack app.'
      );
    }

    const routedStackNames = targetStacks.map((s) => s.stackName);
    tryEmitFromCfnRedundancyTipOnce(
      options.fromCfnStack,
      routedStackNames,
      fromCfnTipEmitted,
      (routedStackName) => {
        logger.info(
          `tip: --from-cfn-stack value matches the routed stack name (${displayStackName(routedStackName)}); you can omit the value: \`${getEmbedConfig().cliName} start-api ... --from-cfn-stack\` (bare flag) resolves to the same value.`
        );
      }
    );

    const routes = discoverRoutes(targetStacks);
    const wsDiscovery = discoverWebSocketApis(targetStacks);
    if (wsDiscovery.errors.length > 0) {
      for (const e of wsDiscovery.errors) {
        logger.warn(`WebSocket discovery: ${e}`);
      }
    }
    let webSocketApis = wsDiscovery.apis;
    if (routes.length === 0 && webSocketApis.length === 0) {
      throw new Error(
        `No supported API routes were discovered. ${getEmbedConfig().cliName} start-api supports AWS::ApiGateway::* (REST v1), AWS::ApiGatewayV2::* (HTTP + WebSocket), and AWS::Lambda::Url (Function URL) with AWS_PROXY integrations only.`
      );
    }

    let routesWithAuth = attachAuthorizers(targetStacks, routes);

    if (apiFilters.length > 0) {
      const { filtered, filteredWebSocketApis, unmatched } = resolveApiTargetSubset(
        routesWithAuth,
        apiFilters,
        targetStacks.map((s) => s.stackName),
        webSocketApis
      );
      if (unmatched.length > 0) {
        const available =
          [
            ...availableApiIdentifiers(routesWithAuth),
            ...availableWebSocketApiIdentifiers(webSocketApis),
          ].join(', ') || '(none)';
        for (const id of unmatched) {
          if (unmatchedTargetWarned.has(id)) continue;
          unmatchedTargetWarned.add(id);
          logger.warn(
            `Target '${id}' did not match any discovered API; it is ignored. Available identifiers: ${available}.`
          );
        }
      }
      routesWithAuth = filtered;
      webSocketApis = filteredWebSocketApis;
    }

    // Build everything keyed by bare logical id from served stacks only: an unserved Stage clone
    // would collide.
    const servedRoutes = routesWithAuth.map((r) => r.route);
    const servedStacks = stacksServing(targetStacks, servedRoutes, webSocketApis);

    const stageMap = new Map<string, ResolvedStage>();
    for (const stack of servedStacks) {
      const m = buildStageMap(stack.template, options.stage);
      for (const [k, v] of m) stageMap.set(k, v);
    }
    if (options.stage) {
      const missingApis = new Set<string>();
      for (const r of servedRoutes) {
        if (!r.apiLogicalId) continue;
        if (!stageMap.has(r.apiLogicalId)) missingApis.add(r.apiLogicalId);
      }
      for (const apiId of missingApis) {
        logger.warn(
          `--stage '${options.stage}' did not match any Stage on API ${displayIdent(apiId)}; routes on that API will get stageVariables: null.`
        );
      }
    }
    attachStageContext(servedRoutes, stageMap);

    // The direct map merges last: a Function URL's own `Cors` wins over a CloudFront-borrowed one.
    const corsConfigByApiId = new Map<string, CorsConfig>();
    for (const stack of servedStacks) {
      const fromCloudFront = buildCorsConfigFromCloudFrontChain(stack.template);
      for (const [k, v] of fromCloudFront) corsConfigByApiId.set(k, v);
      const direct = buildCorsConfigByApiId(stack.template);
      for (const [k, v] of direct) corsConfigByApiId.set(k, v);
    }

    // Container specs and stage / CORS maps are keyed by bare logical id, so served stacks must
    // not share one.
    assertServedLogicalIdsUnambiguous(servedStacks, servedRoutes, routesWithAuth, webSocketApis);

    const stateSourceActive =
      isCfnFlagPresent(options) || hasExtraStateProviderActive(options, extraStateProviders);
    const stateByStack = stateSourceActive
      ? await loadStateForRoutedStacks(
          servedStacks,
          servedRoutes,
          routesWithAuth,
          options,
          extraStateProviders,
          webSocketApis
        )
      : new Map<string, StackStateBundle>();
    routesWithAuth = withDeployedApiIds(routesWithAuth, stateByStack);
    routesWithAuth = resolveJwtAuthorizerIntrinsics(
      routesWithAuth,
      (stackName) => jwtAuthorizerSubstitutionContext(stateByStack.get(stackName)),
      jwtIntrinsicWarned
    );
    warnUnenforcedRouteAuthSettings(servedStacks, routesWithAuth, jwtIntrinsicWarned);

    const profileCredentials = options.profile
      ? await resolveProfileCredentials(options.profile)
      : undefined;

    // Written only on first boot, not on hot reload: when temporary SSO credentials expire, a
    // restart is needed to refresh this file.
    if (options.profile && profileCredentials && !profileCredsFile) {
      profileCredsFile = await writeProfileCredentialsFile(options.profile, profileCredentials);
    }

    const lambdaIds = uniqueLambdaIds(servedRoutes, routesWithAuth, webSocketApis);
    const specs = new Map<string, ContainerSpec>();
    for (let i = 0; i < lambdaIds.length; i++) {
      const logicalId = lambdaIds[i]!;
      const spec = await buildContainerSpec({
        logicalId,
        stacks: servedStacks,
        overrides,
        assumeRole: normalizedAssumeRole,
        ...(options.emulateRoleVia !== undefined && { emulateRoleVia: options.emulateRoleVia }),
        containerHost: options.containerHost,
        ...(debugPortBase !== undefined && { debugPort: debugPortBase + i }),
        stsRegion: options.region ?? process.env['AWS_REGION'] ?? process.env['AWS_DEFAULT_REGION'],
        inlineTmpDirs,
        layerTmpDirs,
        stateByStack,
        skipPull: options.pull === false,
        skipBuild: options.build === false,
        ...(options.profile !== undefined && { profile: options.profile }),
        ...(options.ecrRoleArn !== undefined && { ecrRoleArn: options.ecrRoleArn }),
        ...(options.layerRoleArn !== undefined && { layerRoleArn: options.layerRoleArn }),
        ...(profileCredentials && { profileCredentials }),
        ...(profileCredsFile && { profileCredsFile }),
        ...(profileCredentials?.region && { profileRegion: profileCredentials.region }),
        ...(options.stackRegion && { stackRegionOverride: options.stackRegion }),
      });
      specs.set(logicalId, spec);
    }

    await prepullZipBaseImages(specs.values(), options.pull === false);

    return {
      routes: routesWithAuth,
      specs,
      corsConfigByApiId,
      webSocketApis,
      stacks: servedStacks,
    };
  };

  const buildPool = (specs: Map<string, ContainerSpec>): ContainerPool => {
    // A pool built after shutdown began would never be disposed.
    if (shuttingDown) {
      throw new CdkLocalError(
        'Shutting down: no container pool is built.',
        'LOCAL_START_API_CANCELLED'
      );
    }
    const pool = createContainerPool(specs, {
      perLambdaConcurrency,
      skipPull: options.pull === false,
    });
    Object.defineProperty(pool, '__cdklSpecs', {
      value: specs,
      enumerable: false,
      configurable: true,
    });
    return pool;
  };

  const initialMaterial = await synthesizeAndBuild();

  await prewarmJwks(initialMaterial.routes, jwksCache);

  warnVpcConfigLambdas(initialMaterial.routes, initialMaterial.stacks ?? []);

  // Construct even with no IAM route yet: a `--watch` reload can add one.
  sigV4CredentialsLoader = defaultCredentialsLoader();
  warnIamRoutes(initialMaterial.routes);

  let maxTimeoutSec = 0;
  for (const spec of initialMaterial.specs.values()) {
    if (spec.lambda.timeoutSec > maxTimeoutSec) maxTimeoutSec = spec.lambda.timeoutSec;
  }
  const rieTimeoutMs = rieInvokeTimeoutMs(maxTimeoutSec, debugPortBase !== undefined);
  if (debugPortBase !== undefined) logger.info(debugTimeoutNotice('--debug-port-base'));

  const basePort = parseInt(options.port, 10);
  if (!Number.isFinite(basePort) || basePort < 0 || basePort > 65535) {
    throw new Error(`--port must be 0..65535 (got ${options.port}).`);
  }

  const mtlsConfig: MtlsServerConfig | undefined = resolveMtlsConfig(options);
  if (mtlsConfig) {
    logger.info(
      'mTLS enabled: client certificates required (chain check against --mtls-truststore at TLS handshake).'
    );
  }
  if (!mtlsConfig) warnUnenforcedMutualTls(initialMaterial.stacks ?? []);

  const initialGroups = groupRoutesByServer(initialMaterial.routes);
  let nextPort = basePort;
  for (const group of initialGroups) {
    const groupSpecs = filterSpecsForGroup(group, initialMaterial.specs);
    const groupPool = buildPool(groupSpecs);
    bootPools.push(groupPool);
    const groupState: ServerState = {
      routes: group.routes,
      pool: groupPool,
      corsConfigByApiId: initialMaterial.corsConfigByApiId,
    };
    if (options.warm) {
      logger.info(`Pre-warming ${groupSpecs.size} container(s) for ${group.displayName}...`);
      const handles = await Promise.allSettled(
        [...groupSpecs.keys()].map((id) => groupPool.acquire(id))
      );
      if (shuttingDown) {
        throw new CdkLocalError(
          'Shutting down: the boot is not continued.',
          'LOCAL_START_API_CANCELLED'
        );
      }
      for (const result of handles) {
        if (result.status === 'fulfilled') {
          groupPool.release(result.value);
        } else {
          logger.warn(
            `Pre-warm failed for one Lambda in ${group.displayName} (cold start cost will apply on first request): ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`
          );
        }
      }
    }
    const defaultRegion =
      options.region ?? process.env['AWS_REGION'] ?? process.env['AWS_DEFAULT_REGION'] ?? undefined;
    const started = await startApiServer({
      state: groupState,
      rieTimeoutMs,
      host: options.host,
      ...(mtlsConfig && { mtls: mtlsConfig }),
      port: basePort === 0 ? 0 : nextPort,
      authorizerCache,
      jwksCache,
      jwksWarnedAt,
      sigV4CredentialsLoader,
      sigV4WarnedForeignIds,
      sigV4Strict: options.strictSigv4 === true,
      ...(defaultRegion && { defaultRegion }),
      ...(options.region !== undefined && { sigV4Region: options.region }),
    });
    servers.push({ group, server: started });
    if (basePort !== 0) nextPort += 1;
  }

  const initialWsApis = initialMaterial.webSocketApis ?? [];
  warnUnsupportedWebSocketApis(initialWsApis, logger);

  const attachableWsApis = initialWsApis.filter((api) => !api.unsupported);
  if (attachableWsApis.length > 0) {
    const probe = await probeHostGatewaySupport();
    if (!probe.supported) {
      throw new Error(
        `${getEmbedConfig().cliName} start-api requires Docker ${HOST_GATEWAY_MIN_VERSION.major}.${HOST_GATEWAY_MIN_VERSION.minor}+ ` +
          `for WebSocket API support (--add-host=host.docker.internal:host-gateway needs the 20.10 host-gateway alias). ` +
          `Detected server version: ${probe.rawVersion || '<empty — daemon unreachable or output stripped>'}. ` +
          `Upgrade Docker, or remove the WebSocket API from this app to fall back to HTTP-only start-api.`
      );
    }
    if (probe.parsed === null) {
      logger.warn(
        `Docker server version "${probe.rawVersion}" did not match the canonical "<major>.<minor>" shape; ` +
          `assuming host-gateway support. If WebSocket containers fail to reach the local server, ` +
          `verify your Docker-compatible CLI honors --add-host=host.docker.internal:host-gateway.`
      );
    }
  }

  for (const api of initialWsApis) {
    // Never attach unsupported APIs: with `$connect` auth not emulated, unauthenticated clients
    // would get in.
    if (api.unsupported) continue;
    const wsLambdaIds = new Set(api.routes.map((r) => r.targetLambdaLogicalId));
    const wsSpecs = new Map<string, ContainerSpec>();
    for (const id of wsLambdaIds) {
      const spec = initialMaterial.specs.get(id);
      if (spec) wsSpecs.set(id, spec);
    }
    if (wsSpecs.size === 0) {
      logger.warn(
        `WebSocket API ${api.declaredAt}: no resolvable Lambda backing routes; skipping.`
      );
      continue;
    }
    const wsPool = buildPool(wsSpecs);
    bootPools.push(wsPool);
    const wsState: ServerState = {
      routes: [],
      pool: wsPool,
      corsConfigByApiId: new Map(),
    };
    const wsApiPath = `/${api.stage}`;
    let registryRef: AttachedWebSocketServer | undefined;
    const started = await startApiServer({
      state: wsState,
      rieTimeoutMs,
      host: options.host,
      port: basePort === 0 ? 0 : nextPort,
      authorizerCache,
      jwksCache,
      jwksWarnedAt,
      sigV4WarnedForeignIds,
      sigV4Strict: options.strictSigv4 === true,
      preDispatch: async (req, res) => {
        if (!registryRef) return false;
        return handleManagementRequest(req, res, registryRef.registry);
      },
    });
    const attached = attachWebSocketServer({
      httpServer: started.server,
      pool: wsPool,
      rieTimeoutMs,
      apis: [{ api, apiPath: wsApiPath }],
    });
    registryRef = attached;

    // Set env before the first acquire(). The endpoint needs /<stage>; the SDK needs some
    // credentials, even fake ones.
    const mgmtEndpoint = buildMgmtEndpointEnvUrl('host.docker.internal', started.port, api.stage);
    const hostGatewayMapping: { host: string; ip: string }[] = [
      { host: 'host.docker.internal', ip: 'host-gateway' },
    ];
    for (const id of wsLambdaIds) {
      const spec = initialMaterial.specs.get(id);
      if (!spec) continue;
      spec.env['AWS_ENDPOINT_URL_APIGATEWAYMANAGEMENTAPI'] = mgmtEndpoint;
      if (!spec.env['AWS_ACCESS_KEY_ID']) {
        spec.env['AWS_ACCESS_KEY_ID'] = 'AKIAIOSFODNN7EXAMPLE';
        spec.env['AWS_SECRET_ACCESS_KEY'] = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
      }
      if (!spec.env['AWS_REGION']) {
        spec.env['AWS_REGION'] =
          options.region ??
          process.env['AWS_REGION'] ??
          process.env['AWS_DEFAULT_REGION'] ??
          'us-east-1';
      }
      const merged = [...(spec.extraHosts ?? []), ...hostGatewayMapping];
      spec.extraHosts = merged;
    }

    wsServers.push({ api, server: started, attached, apiPath: wsApiPath });
    if (basePort !== 0) nextPort += 1;
  }

  printPerServerRouteTables(servers);
  const allRoutes = servers.flatMap((s) => s.group.routes.map((r) => r.route));
  warnUnsupportedRoutes(allRoutes, logger);
  warnSsrfRiskyIntegrations(allRoutes, logger);
  logger.info(
    `Per-Lambda concurrency: ${perLambdaConcurrency} (override with --per-lambda-concurrency)`
  );
  for (const { group, server } of servers) {
    process.stdout.write(
      formatServerListeningBanner(server.scheme, server.host, server.port, '', group.displayName)
    );
  }
  for (const ws of wsServers) {
    const scheme = ws.server.scheme === 'https' ? 'wss' : 'ws';
    process.stdout.write(
      formatServerListeningBanner(
        scheme,
        ws.server.host,
        ws.server.port,
        ws.apiPath,
        `${ws.api.apiLogicalId} (WebSocket API)`
      )
    );
  }
  process.stdout.write('^C to stop and clean up containers.\n');

  if (options.watch) {
    const watchRoot = process.cwd();
    const { ignored, shouldTrigger, excludePatterns } = createWatchPredicates({
      watchRoot,
      output: options.output,
      watchConfig: resolveWatchConfig(),
    });
    const queue = createReloadQueue({
      run: (_changedPaths, signal) =>
        reloadAllServers({
          synthesizeAndBuild,
          servers,
          buildPool,
          logger,
          signal,
        }),
      onError: (err) =>
        logger.warn(`Reload failed: ${err instanceof Error ? err.message : String(err)}`),
    });
    reloadQueue = queue;
    watcher = createFileWatcher({
      paths: [watchRoot],
      ignored,
      shouldTrigger,
      onChange: (changedPaths) => {
        logger.info('Detected source change; reloading...');
        queue.schedule(changedPaths);
      },
    });
    logger.info(
      `Watching ${watchRoot} for source changes (excluding ${excludePatterns.join(', ')}).`
    );
  }

  process.on('uncaughtException', (err) => {
    logger.error(
      `Uncaught exception: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`
    );
    shutdown('uncaughtException', 1);
  });
  process.on('unhandledRejection', (reason) => {
    logger.error(
      `Unhandled rejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`
    );
    shutdown('unhandledRejection', 1);
  });

  await new Promise<never>(() => undefined);
}

export interface WatchPredicates {
  ignored: (absPath: string) => boolean;
  shouldTrigger: (absPath: string) => boolean;
  excludePatterns: string[];
}

/**
 * Build the `--watch` file-watcher predicates for a source tree rooted
 * at `watchRoot` (the synth working directory).
 *
 * The files cdkl itself writes (the synth output directory,
 * `cdk.context.json`, a temp dir under the root) are always excluded so
 * the reload's own writes never re-trigger the watcher (no loop); `node_modules`
 * / `.git` are excluded for traversal cost. `cdk.json` `watch.exclude`
 * globs layer on top, and `watch.include` gates which changes fire a
 * reload. The output dir is only added as a glob when it lives UNDER the
 * watch root — when it equals the root (`''`) or sits outside it
 * (`..`-prefixed), a watcher rooted at `watchRoot` never traverses it,
 * so no exclude entry is needed (and a `''` / `..` glob is meaningless).
 *
 * `@internal` exported for unit tests (the exclude/include composition +
 * the output-dir relativization edge cases).
 */
export function createWatchPredicates(args: {
  watchRoot: string;
  output: string;
  watchConfig: CdkWatchConfig;
  tmpDir?: string;
}): WatchPredicates {
  const { watchRoot, output, watchConfig } = args;
  const toRel = (abs: string): string => path.relative(watchRoot, abs).split(path.sep).join('/');
  const outputRel = toRel(path.resolve(watchRoot, output));
  const underRoot = (rel: string): boolean => rel !== '' && !rel.startsWith('..');
  // Exclude what cdkl itself writes (synth output, cdk.context.json, temp dir), or each reload
  // triggers the next.
  const tmpRel = toRel(path.resolve(args.tmpDir ?? tmpdir()));
  const mandatoryExcludes = [
    ...(underRoot(outputRel) ? [outputRel] : []),
    ...(underRoot(tmpRel) ? [tmpRel] : []),
    'cdk.context.json',
  ];
  const excludePatterns = [...mandatoryExcludes, 'node_modules', '.git', ...watchConfig.exclude];
  const globMatcher = createGlobMatcher([
    ...excludePatterns.filter((p) => !mandatoryExcludes.includes(p)),
  ]);
  // Anchored at the watch root: a glob without `/` would match that basename at any depth.
  const isOwn = (rel: string): boolean =>
    mandatoryExcludes.some((own) => rel === own || rel.startsWith(`${own}/`));
  const excludeMatcher = (rel: string): boolean => isOwn(rel) || globMatcher(rel);
  const includeMatcher = createGlobMatcher(watchConfig.include);
  const ignored = (absPath: string): boolean => {
    const rel = toRel(absPath);
    if (rel === '') return false;
    if (rel.startsWith('..')) return true;
    return excludeMatcher(rel);
  };
  const shouldTrigger = (absPath: string): boolean => {
    const rel = toRel(absPath);
    if (rel === '' || rel.startsWith('..')) return false;
    if (excludeMatcher(rel)) return false;
    return includeMatcher(rel);
  };
  return { ignored, shouldTrigger, excludePatterns };
}

/** @internal exported for unit tests. */
export function pickTargetStacks(
  stacks: StackInfo[],
  pattern: string | undefined,
  cfnStackFallback?: string,
  targetFallback?: StackInfo | string,
  allStacks?: boolean
): StackInfo[] {
  if (allStacks) return stacks;

  // A target hint passes the matched stack itself, not its name: two stacks can share a physical
  // name.
  const effective = pattern ?? cfnStackFallback ?? targetFallback;
  if (effective !== undefined && typeof effective !== 'string') {
    return withNestedDescendants([effective], stacks);
  }
  if (effective) {
    return matchStacks(stacks, [effective]);
  }
  if (topLevelStacks(stacks).length === 1) return stacks;
  if (stacks.length === 0) return [];
  throw new Error(
    `Multi-stack app: pass --stack <name>, --from-cfn-stack <name>, a stack-qualified target like "<StackName>/<construct>", or --all-stacks to serve every stack. Available stacks: ${describeStacks(topLevelStacks(stacks))}.`
  );
}

/**
 * Issue #55: `--all-stacks` serves every stack's API as a union, so it
 * cannot be combined with a selector that names a target subset.
 * Returns the human-readable list of conflicting selectors (empty when
 * `--all-stacks` is off or there is no conflict).
 *
 * The bare `--from-cfn-stack` flag (Commander maps it to boolean `true`)
 * is NOT a conflict — it binds each routed stack to its own CFn stack,
 * which is exactly the multi-stack union case. Only an explicit
 * `--from-cfn-stack <name>` (a string) names a single stack and conflicts.
 *
 * Extracted as a pure function so it can be unit-tested without booting
 * the full server.
 *
 * @internal exported for unit tests.
 */
export function allStacksConflicts(
  options: Pick<LocalStartApiOptions, 'allStacks' | 'stack' | 'api' | 'fromCfnStack'>,
  targets: readonly string[],
  apiFilters: readonly string[]
): string[] {
  if (!options.allStacks) return [];
  const conflicts: string[] = [];
  if (apiFilters.length > 0) {
    conflicts.push(
      targets.length > 0 ? `target(s) [${targets.join(', ')}]` : `--api '${options.api}'`
    );
  }
  if (options.stack !== undefined) conflicts.push(`--stack '${options.stack}'`);
  if (typeof options.fromCfnStack === 'string') {
    conflicts.push(`--from-cfn-stack '${options.fromCfnStack}'`);
  }
  return conflicts;
}

export interface ApiTargetSubset {
  readonly filtered: RouteWithAuth[];
  readonly filteredWebSocketApis: DiscoveredWebSocketApi[];
  readonly unmatched: string[];
}

/**
 * Resolve the variadic `cdkl start-api <target...>` subset against the
 * discovered route surface — the pure core of the subset-serving path.
 *
 * Behavior:
 *  - Rejects a BARE logical id (no `:`, no `/`) when the app has more than
 *    one stack: a bare id is ambiguous because two stacks can carry the
 *    same logical id (mirrors `cdkl invoke` / `cdkl run-task`'s resolver).
 *    THROWS with the disambiguation hint.
 *  - Filters routes to the UNION of the identifiers via
 *    {@link filterRoutesByApiIdentifiers}. THROWS when the union is empty
 *    (no identifier matched anything), listing the available identifiers.
 *  - Returns the surviving union in `filtered` and the identifiers that
 *    matched nothing in `unmatched`. A single typo among valid ids keeps
 *    the siblings in `filtered` and surfaces the typo via `unmatched`;
 *    the caller is responsible for warning (so the warning can be gated
 *    one-shot across `--watch` reloads — see the call site).
 *
 * `availableApiIdentifiers(routes)` is computed ONCE here (not per-id) so
 * the resolution is O(N·M) rather than O(N²·M).
 *
 * @internal exported for unit tests + library consumers (re-exported from
 * the package entry).
 */
export function resolveApiTargetSubset(
  routes: readonly RouteWithAuth[],
  identifiers: readonly string[],
  stackNames: readonly string[],
  webSocketApis: readonly DiscoveredWebSocketApi[] = []
): ApiTargetSubset {
  if (stackNames.length > 1) {
    for (const id of identifiers) {
      const isBareId = !id.includes(':') && !id.includes('/');
      if (isBareId) {
        throw new Error(
          `Multiple stacks in app, target '${id}' is missing a stack prefix. ` +
            `Use 'StackName:${id}' or 'StackName/${id}' (Construct path form). ` +
            `Available stacks: ${stackNames.join(', ')}.`
        );
      }
    }
  }

  const filtered = filterRoutesByApiIdentifiers(routes, identifiers);
  const filteredWebSocketApis = filterWebSocketApisByIdentifiers(webSocketApis, identifiers);
  if (filtered.length === 0 && filteredWebSocketApis.length === 0) {
    const available =
      [...availableApiIdentifiers(routes), ...availableWebSocketApiIdentifiers(webSocketApis)].join(
        ', '
      ) || '(none)';
    throw new Error(
      `Target(s) [${identifiers.join(', ')}] did not match any discovered API. Available identifiers: ${available}.`
    );
  }

  const unmatched = identifiers.filter(
    (id) =>
      filterRoutesByApiIdentifiers(routes, [id]).length === 0 &&
      filterWebSocketApisByIdentifiers(webSocketApis, [id]).length === 0
  );

  return { filtered, filteredWebSocketApis, unmatched };
}

/**
 * The stack a positional start-api target implies, or `undefined` when the
 * target has no `/` (a bare logical id leaves the single-stack auto-pick
 * untouched).
 *
 * It is the STACK whose display path is the LONGEST prefix of the target
 * (`stackForConstructPath`): a stack under a `cdk.Stage` displays as
 * `MyStage/Api`, so the target's first segment is the Stage id and never names
 * a stack (#746). The stack itself is returned, not its name, so
 * `pickTargetStacks` selects exactly it. A head no stack path prefixes — a
 * wildcard — is returned as a pattern for `matchStacks`. The same rule as
 * cdkd's `targetStackHint` (go-to-k/cdkd#3953).
 *
 * @internal exported for unit tests.
 */
export function targetStackHint(
  target: string,
  stacks: readonly StackInfo[]
): StackInfo | string | undefined {
  const slash = target.indexOf('/');
  if (slash === -1) return undefined;
  return stackForConstructPath(target, stacks) ?? target.slice(0, slash);
}

/**
 * Derive the single synth stack shared by every supplied target, for the
 * synth-scope optimization (item 5 of the start-api subset UX).
 *
 * Each target's stack is its {@link targetStackHint}. Returns:
 *  - `undefined` when `targets` is empty (serve-all path — no prefix).
 *  - `undefined` when ANY target lacks a `/` (bare logical id — the synth
 *    target can't be inferred from it, so fall back to the existing
 *    single-stack auto-pick / multi-stack rejection path).
 *  - `undefined` when targets imply MORE THAN ONE distinct stack (the
 *    subset crosses stacks, so synth must cover all of them — see
 *    {@link shouldSynthAllStacks}).
 *  - the shared stack (or wildcard pattern) when every target implies the
 *    SAME one — keeping the single-stack synth optimization.
 *
 * @internal exported for unit tests.
 */
export function deriveSynthStackPrefix(
  targets: readonly string[],
  stacks: readonly StackInfo[]
): StackInfo | string | undefined {
  if (targets.length === 0) return undefined;
  const hints = new Set<StackInfo | string>();
  for (const t of targets) {
    const hint = targetStackHint(t, stacks);
    if (hint === undefined) return undefined;
    hints.add(hint);
  }
  return hints.size === 1 ? [...hints][0] : undefined;
}

/**
 * Decide whether synth should cover ALL stacks for the given target
 * subset (item 5). Synth is scoped to one stack only when a single stack
 * can be pinned; otherwise we synth every stack and the union is filtered
 * down by `apiFilters` afterwards.
 *
 * Returns `true` (synth all) when there ARE explicit targets but no
 * single stack can be pinned from them — i.e. `--stack` is unset, an
 * explicit `--from-cfn-stack <name>` is unset, AND
 * {@link deriveSynthStackPrefix} can't resolve one shared prefix (targets
 * span stacks, or any target is a bare logical id). Returns `false` when
 * there are no targets (serve-all already synths everything via the
 * regular path) or a stack is otherwise pinned.
 *
 * @internal exported for unit tests.
 */
export function shouldSynthAllStacks(
  targets: readonly string[],
  stackPattern: string | undefined,
  cfnStackFallback: string | undefined,
  stacks: readonly StackInfo[]
): boolean {
  if (targets.length === 0) return false;
  if (stackPattern !== undefined || cfnStackFallback !== undefined) return false;
  return deriveSynthStackPrefix(targets, stacks) === undefined;
}

/**
 * Decide whether bare `start-api` should open the pre-selected-all
 * multi-select picker. The picker runs ONLY when:
 *  - no explicit API subset was named (`apiFilters` empty — neither
 *    positional `<targets...>` nor the deprecated `--api`),
 *  - `--all-stacks` was not passed (that path already serves every API),
 *  - AND stdin/stdout is a TTY.
 *
 * In a non-TTY (CI / pipe) this returns `false`, and the caller serves
 * EVERY discovered API without prompting — start-api's one intentional
 * asymmetry vs invoke / run-task (which error when bare in a non-TTY),
 * because start-api legitimately has a "serve all" default.
 *
 * Extracted as a pure function (TTY is passed in) so the decision is
 * unit-testable without booting the server or juggling global TTY state.
 *
 * @internal exported for unit tests.
 */
export function shouldPromptBareMultiSelect(
  apiFilters: readonly string[],
  allStacks: boolean | undefined,
  isTty: boolean
): boolean {
  return apiFilters.length === 0 && !allStacks && isTty;
}

/**
 * Decide whether the `--from-cfn-stack <name>` redundancy tip should
 * fire for the current invocation. Fires only when:
 *  - `fromCfnStack` is a non-empty STRING (explicit value, not bare `true`)
 *  - exactly ONE stack is routed
 *  - the explicit value equals the routed stack's `stackName`
 *
 * Extracted as a pure function so it can be unit-tested without booting
 * the full server. See improvement A in the start-api UX PR.
 *
 * @internal exported for unit tests.
 */
export function shouldEmitFromCfnRedundancyTip(
  fromCfnStack: string | boolean | undefined,
  routedStackNames: readonly string[]
): boolean {
  if (typeof fromCfnStack !== 'string') return false;
  if (fromCfnStack.length === 0) return false;
  if (routedStackNames.length !== 1) return false;
  return fromCfnStack === routedStackNames[0];
}

/**
 * One-shot wrapper around `shouldEmitFromCfnRedundancyTip` for the
 * `--watch` hot-reload path. `synthesizeAndBuild` re-runs on every
 * reload firing, so without a gate the tip would re-emit on every
 * reload — noisy. This helper consults the caller-supplied ref:
 *  - If the predicate fires AND the ref is still `false`, calls `emit`
 *    and flips the ref to `true`.
 *  - On subsequent invocations the ref is `true` and the helper is a
 *    no-op for the rest of the ref's lifetime.
 *  - When the predicate does NOT fire (no `--from-cfn-stack` value /
 *    intentionally-different value / multi-stack run), the ref stays
 *    `false` so a future reload whose synthesized stacks change in a
 *    way that DOES make the value redundant still emits the tip once.
 *
 * The ref is owned by `localStartApiCommand` (one per server boot), so
 * independent server invocations get independent flags.
 *
 * @internal exported for unit tests.
 */
export function tryEmitFromCfnRedundancyTipOnce(
  fromCfnStack: string | boolean | undefined,
  routedStackNames: readonly string[],
  emittedRef: { value: boolean },
  emit: (routedStackName: string) => void
): void {
  if (emittedRef.value) return;
  if (!shouldEmitFromCfnRedundancyTip(fromCfnStack, routedStackNames)) return;
  const routedStackName = routedStackNames[0];
  if (routedStackName === undefined) return;
  emit(routedStackName);
  emittedRef.value = true;
}

/**
 * The stacks owning at least one served route or WebSocket API, in input
 * order. Every route carries its stack's physical name; should one not, the
 * whole input is kept rather than a stack silently dropped.
 *
 * @internal exported for unit tests.
 */
export function stacksServing(
  stacks: readonly StackInfo[],
  routes: readonly DiscoveredRoute[],
  webSocketApis: readonly DiscoveredWebSocketApi[]
): StackInfo[] {
  const names = new Set<string>();
  for (const r of routes) {
    if (r.apiStackName === undefined) return [...stacks];
    names.add(r.apiStackName);
  }
  for (const api of webSocketApis) names.add(api.apiStackName);
  return stacks.filter((s) => names.has(s.stackName));
}

function stacksDeclaring(
  logicalId: string,
  stacks: readonly StackInfo[],
  type?: string
): StackInfo[] {
  return stacks.filter((stack) => {
    const resource = stack.template.Resources?.[logicalId];
    return resource !== undefined && (type === undefined || resource.Type === type);
  });
}

/**
 * Refuse a served union in which a reachable Lambda's, or a served API's,
 * logical id is declared by more than one served stack. start-api keys its
 * container specs and its stage / CORS maps by the bare logical id, so the
 * first stack would silently win for both — never order-dependent first-match;
 * an explicit error naming the candidate stacks instead (#746). A `cdk.Stage`
 * deployed twice (Beta / Prod) always collides: its clones carry identical
 * logical ids.
 *
 * @internal exported for unit tests.
 */
export function assertServedLogicalIdsUnambiguous(
  stacks: readonly StackInfo[],
  routes: readonly DiscoveredRoute[],
  routesWithAuth: readonly RouteWithAuth[],
  webSocketApis: readonly DiscoveredWebSocketApi[] = []
): void {
  if (stacks.length < 2) return;
  const checks: Array<[string, string | undefined]> = [];
  for (const id of uniqueLambdaIds(routes, routesWithAuth, webSocketApis)) {
    checks.push([id, 'AWS::Lambda::Function']);
  }
  const apiIds = new Set<string>();
  for (const { route } of routesWithAuth) {
    if (route.source !== 'function-url' && route.apiLogicalId) apiIds.add(route.apiLogicalId);
  }
  for (const api of webSocketApis) apiIds.add(api.apiLogicalId);
  for (const id of apiIds) checks.push([id, undefined]);

  for (const [logicalId, type] of checks) {
    const owners = stacksDeclaring(logicalId, stacks, type);
    if (owners.length > 1) {
      throw new Error(
        `Logical ID ${displayUntrustedValue(logicalId)} is declared by ${owners.length} of the served stacks ` +
          `(${describeStacks(owners)}), and ${getEmbedConfig().cliName} start-api cannot serve two resources ` +
          `under one logical ID. Serve one stack at a time: pass --stack '<stack display path>' ` +
          `or a stack-qualified target.`
      );
    }
  }
}

function uniqueLambdaIds(
  routes: readonly DiscoveredRoute[],
  routesWithAuth: readonly RouteWithAuth[],
  webSocketApis: readonly DiscoveredWebSocketApi[] = []
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of routes) {
    if (r.unsupported || r.mockCors || r.serviceIntegration) continue;
    if (r.lambdaLogicalId.length === 0) continue;
    if (!seen.has(r.lambdaLogicalId)) {
      seen.add(r.lambdaLogicalId);
      out.push(r.lambdaLogicalId);
    }
  }
  for (const entry of routesWithAuth) {
    if (entry.route.unsupported || entry.route.mockCors || entry.route.serviceIntegration) {
      continue;
    }
    const auth = entry.authorizer;
    if (!auth) continue;
    if (auth.kind === 'lambda-token' || auth.kind === 'lambda-request') {
      if (!seen.has(auth.lambdaLogicalId)) {
        seen.add(auth.lambdaLogicalId);
        out.push(auth.lambdaLogicalId);
      }
    }
  }
  for (const api of webSocketApis) {
    for (const r of api.routes) {
      if (!seen.has(r.targetLambdaLogicalId)) {
        seen.add(r.targetLambdaLogicalId);
        out.push(r.targetLambdaLogicalId);
      }
    }
  }
  return out;
}

async function prewarmJwks(
  routesWithAuth: readonly RouteWithAuth[],
  jwksCache: import('../../local/cognito-jwt.js').JwksCache
): Promise<void> {
  const urls = new Set<string>();
  for (const entry of routesWithAuth) {
    const auth = entry.authorizer;
    if (!auth) continue;
    if (auth.kind === 'cognito') {
      for (const pool of auth.pools) {
        urls.add(buildCognitoJwksUrl(pool.region, pool.userPoolId));
      }
    } else if (auth.kind === 'jwt') {
      const url =
        auth.region && auth.userPoolId
          ? buildCognitoJwksUrl(auth.region, auth.userPoolId)
          : buildJwksUrlFromIssuer(auth.issuer);
      urls.add(url);
    }
  }
  await Promise.all([...urls].map((u) => jwksCache.fetchAndCache(u)));
}

function warnVpcConfigLambdas(
  routesWithAuth: readonly RouteWithAuth[],
  stacks: readonly StackInfo[]
): void {
  const logger = getLogger();
  const seen = new Set<string>();
  const reachable: string[] = [];
  for (const entry of routesWithAuth) {
    if (!seen.has(entry.route.lambdaLogicalId)) {
      seen.add(entry.route.lambdaLogicalId);
      reachable.push(entry.route.lambdaLogicalId);
    }
    const auth: AuthorizerInfo | undefined = entry.authorizer;
    if (auth && (auth.kind === 'lambda-token' || auth.kind === 'lambda-request')) {
      if (!seen.has(auth.lambdaLogicalId)) {
        seen.add(auth.lambdaLogicalId);
        reachable.push(auth.lambdaLogicalId);
      }
    }
  }
  for (const logicalId of reachable) {
    for (const stack of stacks) {
      const resource = stack.template.Resources?.[logicalId];
      if (!resource || resource.Type !== 'AWS::Lambda::Function') continue;
      const props = resource.Properties ?? {};
      const vpcConfig = props['VpcConfig'];
      if (vpcConfig && typeof vpcConfig === 'object' && Object.keys(vpcConfig).length > 0) {
        logger.warn(
          `Lambda ${logicalId} has VpcConfig — local container will reach external services via the host's network, NOT through the deployed VPC's NAT/private subnets. Calls to private RDS/ElastiCache will fail.`
        );
      }
      break;
    }
  }
}

export function warnUnenforcedMutualTls(stacks: readonly StackInfo[]): void {
  for (const stack of stacks) {
    for (const [logicalId, resource] of Object.entries(stack.template.Resources ?? {})) {
      if (
        resource.Type !== 'AWS::ApiGateway::DomainName' &&
        resource.Type !== 'AWS::ApiGatewayV2::DomainName'
      )
        continue;
      if ((resource.Properties ?? {})['MutualTlsAuthentication'] === undefined) continue;
      getLogger().warn(
        `${displayStackName(`${stack.stackName}/${logicalId}`)} requires mutual TLS on its custom domain; ${getEmbedConfig().cliName} start-api serves without client certificates unless --mtls-truststore / --mtls-cert / --mtls-key are set.`
      );
    }
  }
}

function warnIamRoutes(routesWithAuth: readonly RouteWithAuth[]): boolean {
  const logger = getLogger();
  const iamRoutes: string[] = [];
  const oacRoutes: string[] = [];
  for (const entry of routesWithAuth) {
    if (entry.authorizer?.kind !== 'iam') continue;
    if (entry.authorizer.oacFronted === true) {
      oacRoutes.push(entry.route.declaredAt);
    } else {
      iamRoutes.push(entry.route.declaredAt);
    }
  }
  if (iamRoutes.length === 0 && oacRoutes.length === 0) return false;
  if (iamRoutes.length > 0) {
    logger.warn(
      `${iamRoutes.length} route(s) declare AuthorizationType: AWS_IAM — ${getEmbedConfig().cliName} start-api ` +
        `verifies the SigV4 signatures it CAN (requests signed with your local AWS credentials), but ` +
        `cannot verify a federated / Cognito Identity Pool / cross-account signer and does NOT emulate ` +
        `IAM policy evaluation (resource / action / condition rules). By default such unverifiable ` +
        `requests warn-and-pass with a placeholder principalId — pass --strict-sigv4 to deny them ` +
        `instead. Downstream authorization is the dev's responsibility.`
    );
    for (const declaredAt of iamRoutes) {
      logger.warn(`  - ${declaredAt}`);
    }
  }
  if (oacRoutes.length > 0) {
    logger.warn(
      `${oacRoutes.length} Function URL route(s) with AuthType: AWS_IAM are fronted by a CloudFront ` +
        `Origin Access Control. In production CloudFront re-signs the origin request, so no local ` +
        `client signature can be verified — ${getEmbedConfig().cliName} start-api passes these through (warn-and-pass) ` +
        `and they ignore --strict-sigv4. Do NOT trust the request identity in handler code.`
    );
    for (const declaredAt of oacRoutes) {
      logger.warn(`  - ${declaredAt}`);
    }
  }
  return true;
}

export function resolveStartApiAssumeRoleArn(args: {
  logicalId: string;
  assumeRole: AssumeRoleOption | undefined;
  lambdaResource: TemplateResource;
  stateBundle: StackStateBundle | undefined;
}): string | undefined {
  const { logicalId, assumeRole, lambdaResource, stateBundle } = args;
  if (!assumeRole) return undefined;

  const explicit = effectiveAssumeRoleArn(logicalId, assumeRole);
  if (explicit) return explicit;

  if (!assumeRole.bareAutoResolve) return undefined;

  const roleProp = (lambdaResource.Properties ?? {})['Role'];
  if (typeof roleProp === 'string') {
    if (isIamRoleArn(roleProp)) {
      return roleProp;
    }
    // On a malformed template Role, fall through to the state lookup on purpose.
    getLogger().warn(
      `--assume-role: the template Role for ${displayIdent(logicalId)} is not a well-formed IAM role ARN: ${describeRejectedRoleArn(roleProp)}. Ignoring it.`
    );
  }
  if (stateBundle && stateRoleRecordIsEmulatorSide(stateBundle.realSideUnread)) {
    getLogger().warn(mixedModeEmulatorRoleWarning(`--assume-role ${logicalId}=<arn>`));
    return undefined;
  }
  if (stateBundle) {
    const fromState = resolveExecutionRoleArnFromState(
      { ...stateBundle.state, realSideLogicalIds: stateBundle.realSideLogicalIds },
      logicalId
    );
    if (fromState) {
      // Flatten: the ARN is wire-derived, and info logs are mirrored into studio's HTTP-served
      // ring.
      getLogger().info(
        `--assume-role: auto-resolved execution role for ${displayIdent(logicalId)} from state: ${flattenToOneLine(
          fromState
        )}`
      );
      return fromState;
    }
  }

  getLogger().warn(
    `--assume-role: could not auto-resolve the execution role ARN for ${displayIdent(logicalId)}. ` +
      `Pair --assume-role with --from-cfn-stack (or a host-provided state-source extension) ` +
      `so the deployed Role's ARN can be looked up, OR pin the ARN explicitly with ` +
      `--assume-role ${logicalId}=<arn>. ` +
      "Falling back to the developer's shell credentials for this Lambda."
  );
  return undefined;
}

export async function buildContainerSpec(args: {
  logicalId: string;
  stacks: StackInfo[];
  overrides: EnvOverrideFile | undefined;
  assumeRole: AssumeRoleOption | undefined;
  emulateRoleVia?: string;
  containerHost: string;
  debugPort?: number;
  stsRegion: string | undefined;
  inlineTmpDirs: Set<string>;
  layerTmpDirs: Set<string>;
  stateByStack: Map<string, StackStateBundle>;
  skipPull: boolean;
  skipBuild?: boolean;
  ecrRoleArn?: string;
  profile?: string;
  layerRoleArn?: string;
  profileCredentials?: { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
  profileCredsFile?: ProfileCredentialsFile;
  profileRegion?: string | undefined;
  stackRegionOverride?: string | undefined;
}): Promise<ContainerSpec> {
  const {
    logicalId,
    stacks,
    overrides,
    assumeRole,
    containerHost,
    debugPort,
    stsRegion,
    inlineTmpDirs,
    layerTmpDirs,
    stateByStack,
    skipPull,
    profile,
    layerRoleArn,
    profileCredentials,
    profileCredsFile,
    profileRegion,
    stackRegionOverride,
  } = args;
  const lambda = resolveLambdaByLogicalId(logicalId, stacks);

  let codeDir: string | undefined;
  let optDir: string | undefined;
  let imageRef: string | undefined;
  let platform: string | undefined;
  if (lambda.kind === 'zip') {
    if (lambda.codePath) {
      const materialized = materializeAssetCodeDir(lambda.codePath);
      codeDir = materialized.dir;
      if (materialized.tmpDir) inlineTmpDirs.add(materialized.tmpDir);
    } else {
      codeDir = materializeInlineCode(
        lambda.handler,
        lambda.inlineCode ?? '',
        resolveRuntimeFileExtension(lambda.runtime),
        inlineTmpDirs
      );
    }

    optDir = await materializeLambdaLayers(lambda.layers, layerTmpDirs, layerRoleArn, {
      logicalId: lambda.logicalId,
      cdkPath: readCdkPathOrUndefined(lambda.resource),
    });
  } else {
    const built = await resolveContainerImageForStartApi(lambda, skipPull, args.profile, {
      ...(args.skipBuild !== undefined && { noBuild: args.skipBuild }),
      ...(args.ecrRoleArn !== undefined && { ecrRoleArn: args.ecrRoleArn }),
      ...(args.stsRegion !== undefined && { region: args.stsRegion }),
    });
    imageRef = built.imageRef;
    platform = architectureToPlatform(lambda.architecture);
  }

  let templateEnv = getTemplateEnv(lambda.resource);
  const stackBundle = stateByStack.get(lambda.stack.stackName);
  const stateBundle = functionStateBundle(stackBundle, logicalId);
  let stateAudit: ReturnType<typeof substituteEnvVarsFromState>['audit'] | undefined;
  const plaintextKeys = new Set<string>();
  const deployedSecretKeys: string[] = [];
  if (stateBundle) {
    const context: SubstitutionContext = {
      resources: stateBundle.envResources ?? stateBundle.state.resources,
    };
    if (stateBundle.pseudoParameters) {
      context.pseudoParameters = stateBundle.pseudoParameters;
    }
    if (stateBundle.ssmParameters) {
      context.parameters = stateBundle.ssmParameters;
    }
    if (stateBundle.ssmSecureStringLogicalIds?.length) {
      context.sensitiveParameters = new Set(stateBundle.ssmSecureStringLogicalIds);
    }
    const { env, audit } = substituteEnvVarsFromState(templateEnv, context);
    templateEnv = env;
    for (const key of audit.resolvedKeys) {
      getLogger().debug(`Lambda ${logicalId}: state source substituted env var ${key}`);
    }
    let unresolved = audit.unresolved;
    const resolvedKeys = [...audit.resolvedKeys];
    const deployedEnv = stateBundle.deployedEnvByLambda?.get(logicalId);
    if (unresolved.length > 0 && deployedEnv) {
      const fb = applyDeployedEnvFallback(templateEnv, unresolved, deployedEnv);
      templateEnv = fb.env;
      unresolved = fb.stillUnresolved;
      for (const key of fb.filled) {
        resolvedKeys.push(key);
        // Deploy-time values are already plaintext: never re-scan them for dynamic references.
        plaintextKeys.add(key);
        if (
          deployedFillMayBeSecret(getTemplateEnv(lambda.resource)?.[key], lambda.stack.template)
        ) {
          deployedSecretKeys.push(key);
        }
        getLogger().debug(
          `Lambda ${logicalId}: filled env var ${key} from deployed function config`
        );
      }
    }
    stateAudit = {
      resolvedKeys,
      unresolved,
      sensitiveKeys: [...audit.sensitiveKeys, ...deployedSecretKeys],
    };
    for (const { key, reason } of unresolved) {
      getLogger().warn(
        `Lambda ${displayIdent(logicalId)}: state source could not substitute env var ${displayIdent(key)} (${reason}). ` +
          `Override it via --env-vars or it will be dropped.`
      );
    }
  }
  const lambdaCdkPath = readCdkPathOrUndefined(lambda.resource);
  const envResult = resolveEnvVars(logicalId, lambdaCdkPath, templateEnv, overrides);
  for (const key of envResult.unresolved) {
    if (stateAudit && stateAudit.unresolved.some((u) => u.key === key)) continue;
    const overrideKeyExample = lambdaCdkPath?.replace(/\/Resource$/, '') ?? logicalId;
    getLogger().warn(
      `Lambda ${logicalId}: env var ${key} contains a CloudFormation intrinsic and was dropped. ` +
        `Override it with --env-vars (e.g. {"${overrideKeyExample}":{"${key}":"<literal>"}}) ` +
        `or pass a state-source flag (e.g. --from-cfn-stack or a host-provided extension) to recover deployed values.`
    );
  }
  if (envResult.unresolved.length > 0 && !stateBundle) {
    const hint = takeAwsEmulatorStateSourceHint();
    if (hint) getLogger().warn(hint);
  }

  for (const key of stateAudit?.sensitiveKeys ?? []) plaintextKeys.add(key);
  for (const key of keysNotFromTemplate(templateEnv, envResult.resolved)) plaintextKeys.add(key);
  const dynamic = await resolveDynamicReferencesInEnv(envResult.resolved, {
    region: firstUsableRegion(
      stateBundle?.region,
      stackRegionOverride,
      lambda.stack.region,
      stsRegion,
      profileRegion
    ),
    label: `Lambda ${logicalId}`,
    skipKeys: plaintextKeys,
    ...(profile !== undefined && { profile }),
    workload: { logicalId, cdkPath: lambdaCdkPath },
  });

  const dockerEnv: Record<string, string> = {
    AWS_LAMBDA_FUNCTION_NAME: logicalId,
    AWS_LAMBDA_FUNCTION_MEMORY_SIZE: String(lambda.memoryMb),
    AWS_LAMBDA_FUNCTION_TIMEOUT: String(lambda.timeoutSec),
    AWS_LAMBDA_FUNCTION_VERSION: '$LATEST',
    AWS_LAMBDA_LOG_GROUP_NAME: `/aws/lambda/${logicalId}`,
    AWS_LAMBDA_LOG_STREAM_NAME: 'local',
    ...dynamic.env,
  };

  const roleArn = resolveStartApiAssumeRoleArn({
    logicalId,
    assumeRole,
    lambdaResource: lambda.resource,
    // Use this function's own bundle, not the stack's: mixed-mode provenance is per function.
    stateBundle,
  });
  const containerRegion = await resolveContainerRegion({
    region: stsRegion,
    stackRegion: stackRegionOverride ?? lambda.stack.region,
    stateRegion: stateBundle?.region ?? stackBundle?.region,
    profile,
  });
  if (roleArn) {
    const creds = await assumeLambdaExecutionRole(
      roleArn,
      containerRegion,
      profile,
      args.emulateRoleVia
    );
    dockerEnv['AWS_ACCESS_KEY_ID'] = creds.accessKeyId;
    dockerEnv['AWS_SECRET_ACCESS_KEY'] = creds.secretAccessKey;
    dockerEnv['AWS_SESSION_TOKEN'] = creds.sessionToken;
  } else {
    const forwarded = forwardAwsEnv(dockerEnv);
    if (profileCredentials) {
      dockerEnv['AWS_ACCESS_KEY_ID'] = profileCredentials.accessKeyId;
      dockerEnv['AWS_SECRET_ACCESS_KEY'] = profileCredentials.secretAccessKey;
      if (profileCredentials.sessionToken) {
        dockerEnv['AWS_SESSION_TOKEN'] = profileCredentials.sessionToken;
      } else {
        delete dockerEnv['AWS_SESSION_TOKEN'];
      }
    }
    if (forwarded === 'stripped' && !dockerEnv['AWS_ACCESS_KEY_ID']) {
      warnWorkloadCredentialsStripped();
    }

    // Keep inside the no-role branch, or `fromIni({ profile })` in the handler bypasses the
    // assumed role.
    if (profileCredsFile) {
      dockerEnv['AWS_SHARED_CREDENTIALS_FILE'] = profileCredsFile.containerPath;
      dockerEnv['AWS_PROFILE'] = profileCredsFile.profileName;
    }
  }

  // Must follow the forwarded host variables: `--region` outranks a shell `AWS_REGION`.
  setContainerRegion(dockerEnv, containerRegion);

  if (debugPort !== undefined) {
    applyDebuggerEnv(dockerEnv, debugPort);
  }

  const tmpfs =
    lambda.ephemeralStorageMb !== undefined
      ? { target: '/tmp', sizeMb: lambda.ephemeralStorageMb }
      : undefined;

  const sensitiveKeyList = [...(stateAudit?.sensitiveKeys ?? []), ...dynamic.resolvedKeys];
  const sensitiveEnvKeys = sensitiveKeyList.length > 0 ? new Set(sensitiveKeyList) : undefined;

  if (lambda.kind === 'zip') {
    const spec: ContainerSpec = {
      kind: 'zip',
      lambda,
      codeDir: codeDir!,
      env: dockerEnv,
      ...(sensitiveEnvKeys && { sensitiveEnvKeys }),
      containerHost,
      ...(optDir !== undefined && { optDir }),
      ...(debugPort !== undefined && { debugPort }),
      ...(tmpfs !== undefined && { tmpfs }),
      ...(profileCredsFile && {
        profileCredentialsFile: {
          hostPath: profileCredsFile.hostPath,
          containerPath: profileCredsFile.containerPath,
        },
      }),
    };
    return spec;
  }

  const rie = await resolveRieWrap({
    image: imageRef!,
    platform: platform!,
    entryPoint: lambda.imageConfig.entryPoint,
    command: lambda.imageConfig.command,
    skipPull,
  });

  const spec: ContainerSpec = {
    kind: 'image',
    lambda,
    image: imageRef!,
    platform: platform!,
    command: rie ? rie.cmd : (lambda.imageConfig.command ?? []),
    ...(rie && { entryPoint: rie.entryPoint, rieMount: rie.mount }),
    ...(!rie &&
      lambda.imageConfig.entryPoint !== undefined &&
      lambda.imageConfig.entryPoint.length > 0 && {
        entryPoint: lambda.imageConfig.entryPoint,
      }),
    ...(lambda.imageConfig.workingDirectory !== undefined && {
      workingDir: lambda.imageConfig.workingDirectory,
    }),
    env: dockerEnv,
    ...(sensitiveEnvKeys && { sensitiveEnvKeys }),
    containerHost,
    ...(debugPort !== undefined && { debugPort }),
    ...(tmpfs !== undefined && { tmpfs }),
    ...(profileCredsFile && {
      profileCredentialsFile: {
        hostPath: profileCredsFile.hostPath,
        containerPath: profileCredsFile.containerPath,
      },
    }),
  };
  return spec;
}

export async function prepullZipBaseImages(
  specs: Iterable<ContainerSpec>,
  skipPull: boolean
): Promise<void> {
  const distinct = new Map<string, { image: string; platform: string }>();
  for (const spec of specs) {
    if (spec.kind !== 'zip') continue;
    const image = resolveRuntimeImage(spec.lambda.runtime);
    const platform = architectureToPlatform(spec.lambda.architecture);
    distinct.set(`${image}\0${platform}`, { image, platform });
  }
  for (const { image, platform } of distinct.values()) {
    await pullImage(image, skipPull, platform);
  }
}

export async function resolveContainerImageForStartApi(
  lambda: ResolvedStartApiImageLambda,
  skipPull: boolean,
  profile?: string,
  options?: { noBuild?: boolean; ecrRoleArn?: string; region?: string }
): Promise<{ imageRef: string }> {
  const logger = getLogger();
  const localBuild = await resolveLocalBuildPlan(lambda);
  if (localBuild) {
    const imageRef = await buildContainerImage(localBuild.asset, localBuild.cdkOutDir, {
      architecture: lambda.architecture,
      assetOutdir: localBuild.assetOutdir,
      workload: { logicalId: lambda.logicalId, cdkPath: readCdkPathOrUndefined(lambda.resource) },
      ...(options?.noBuild !== undefined && { noBuild: options.noBuild }),
    });
    return { imageRef };
  }
  if (!parseEcrUri(lambda.imageUri)) {
    throw new Error(
      `Container Lambda ${displayIdent(lambda.logicalId)} has no matching asset in cdk.out, and Code.ImageUri ` +
        `${displayUntrustedValue(String(lambda.imageUri))} is not an ECR URI ${getEmbedConfig().binaryName} can authenticate against. ` +
        'Re-synthesize the CDK app (so cdk.out includes the build context) or deploy the image to ECR first.'
    );
  }
  logger.info(`No matching cdk.out asset for ${lambda.imageUri}; falling back to ECR pull...`);
  const imageRef = await pullEcrImage(lambda.imageUri, {
    skipPull,
    platform: architectureToPlatform(lambda.architecture),
    workload: { logicalId: lambda.logicalId, cdkPath: readCdkPathOrUndefined(lambda.resource) },
    ...(profile !== undefined && { profile }),
    ...(options?.ecrRoleArn !== undefined && { ecrRoleArn: options.ecrRoleArn }),
    ...(options?.region !== undefined && { region: options.region }),
  });
  return { imageRef };
}

async function resolveLocalBuildPlan(lambda: ResolvedStartApiImageLambda): Promise<
  | {
      asset: { source: DockerImageAssetSource };
      cdkOutDir: string;
      assetOutdir: string;
    }
  | undefined
> {
  const manifestPath = lambda.stack.assetManifestPath;
  if (!manifestPath) return undefined;
  const cdkOutDir = path.dirname(manifestPath);
  const loader = new AssetManifestLoader();
  const manifest = await loader.loadStackManifest(lambda.stack, cdkOutDir);
  if (!manifest) return undefined;
  const entry = getDockerImageBySourceHash(manifest, lambda.imageUri);
  if (!entry) return undefined;
  return { asset: entry.asset, cdkOutDir, assetOutdir: assetPathDirs(lambda.stack).assetOutdir };
}

/** Docker rejects two mounts at /opt, so multiple layers must be merged into one host dir. */
export async function materializeLambdaLayers(
  layers: ResolvedLambdaLayer[],
  layerTmpDirs: Set<string>,
  layerRoleArn: string | undefined,
  workload?: AwsEmulatorWorkload
): Promise<string | undefined> {
  if (layers.length === 0) return undefined;

  const flat: { logicalId: string; assetPath: string }[] = [];
  for (const layer of layers) {
    if (layer.kind === 'asset') {
      flat.push({ logicalId: layer.logicalId, assetPath: layer.assetPath });
      continue;
    }
    const dir = await materializeLayerFromArn(layer, {
      ...(layerRoleArn !== undefined && { roleArn: layerRoleArn }),
      ...(workload !== undefined && { workload }),
    });
    layerTmpDirs.add(dir);
    flat.push({ logicalId: layer.arn, assetPath: dir });
  }

  if (flat.length === 1) return flat[0]!.assetPath;
  const dir = mkdtempSync(
    path.join(tmpdir(), `${getEmbedConfig().resourceNamePrefix}-start-api-layers-`)
  );
  try {
    for (const layer of flat) {
      copyLayerTreeLastWins(layer.assetPath, dir);
    }
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  layerTmpDirs.add(dir);
  return dir;
}

type ResolvedStartApiLambda = ResolvedStartApiZipLambda | ResolvedStartApiImageLambda;

interface ResolvedStartApiLambdaBase {
  stack: StackInfo;
  logicalId: string;
  resource: TemplateResource;
  memoryMb: number;
  timeoutSec: number;
  layers: ResolvedLambdaLayer[];
  ephemeralStorageMb?: number;
}

interface ResolvedStartApiZipLambda extends ResolvedStartApiLambdaBase {
  kind: 'zip';
  runtime: string;
  handler: string;
  codePath: string | null;
  inlineCode?: string;
  architecture: 'x86_64' | 'arm64';
}

export interface ResolvedStartApiImageLambda extends ResolvedStartApiLambdaBase {
  kind: 'image';
  /** Bootstrap placeholders are already resolved; `${AWS::*}` pseudo parameters are not. */
  imageUri: string;
  imageConfig: {
    command?: string[];
    entryPoint?: string[];
    workingDirectory?: string;
  };
  architecture: 'x86_64' | 'arm64';
}

export function resolveLambdaByLogicalId(
  logicalId: string,
  stacks: StackInfo[]
): ResolvedStartApiLambda {
  const owners = stacksDeclaring(logicalId, stacks, 'AWS::Lambda::Function');
  if (owners.length > 1) {
    throw new Error(
      `Lambda ${displayUntrustedValue(logicalId)} is declared by ${owners.length} stacks ` +
        `(${describeStacks(owners)}); pass --stack '<stack display path>' to pick one.`
    );
  }
  for (const stack of owners) {
    const resource = stack.template.Resources![logicalId]!;
    const props = resource.Properties ?? {};
    const memoryMb = typeof props['MemorySize'] === 'number' ? props['MemorySize'] : 128;
    const timeoutSec = typeof props['Timeout'] === 'number' ? props['Timeout'] : 3;

    const code = (props['Code'] ?? {}) as Record<string, unknown>;
    const imageUri = extractImageUri(
      code['ImageUri'],
      logicalId,
      stack.stackName,
      stack.template.Resources ?? {},
      stack.region
    );
    if (imageUri !== undefined) {
      return resolveImageLambda({
        stack,
        logicalId,
        resource,
        props,
        memoryMb,
        timeoutSec,
        imageUri,
      });
    }

    const runtime = typeof props['Runtime'] === 'string' ? props['Runtime'] : '';
    const handler = typeof props['Handler'] === 'string' ? props['Handler'] : '';
    if (!runtime) {
      throw new Error(
        `Lambda ${displayIdent(logicalId)} has no Runtime property and no Code.ImageUri. ` +
          `${getEmbedConfig().cliName} start-api cannot tell if this is a ZIP or a container Lambda.`
      );
    }
    if (!handler) {
      throw new Error(`Lambda ${displayIdent(logicalId)} has no Handler property.`);
    }
    const inlineCode = typeof code['ZipFile'] === 'string' ? code['ZipFile'] : undefined;
    let codePath: string | null = null;
    if (!inlineCode) {
      codePath = resolveAssetCodePath(stack, logicalId, resource);
    }
    const layers = resolveLambdaLayers(stack, logicalId, props);
    const ephemeralStorageMb = extractEphemeralStorageMb(props, logicalId);
    const architecture = resolveLambdaArchitecture(props, logicalId);
    return {
      kind: 'zip',
      stack,
      logicalId,
      resource,
      runtime,
      handler,
      memoryMb,
      timeoutSec,
      codePath,
      layers,
      architecture,
      ...(inlineCode !== undefined && { inlineCode }),
      ...(ephemeralStorageMb !== undefined && { ephemeralStorageMb }),
    };
  }
  throw new Error(
    `No AWS::Lambda::Function resource named ${displayIdent(logicalId)} found in target stacks. This is likely a synthesis bug — the route-discovery phase resolved a route to this logical ID.`
  );
}

function extractImageUri(
  value: unknown,
  logicalId: string,
  stackName: string,
  resources: Record<string, TemplateResource>,
  region: string | undefined
): string | undefined {
  if (typeof value === 'string' && value.length > 0) return value;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const sub = obj['Fn::Sub'];
    if (typeof sub === 'string' && sub.length > 0) return sub;
    if (Array.isArray(sub) && typeof sub[0] === 'string') return sub[0];

    if ('Fn::Join' in obj) {
      const pseudoParameters = derivePseudoParametersFromRegion(region);
      const joinResolved = tryResolveImageFnJoin(
        value,
        resources,
        pseudoParameters ? { pseudoParameters } : undefined
      );
      if (joinResolved.kind === 'resolved') return joinResolved.uri;
      if (joinResolved.kind === 'needs-state') {
        throw new Error(
          `Lambda ${displayIdent(logicalId)} in ${displayStackName(stackName)} references same-stack ECR repository ${displayIdent(joinResolved.repoLogicalId)} via Fn::Join. ` +
            `${getEmbedConfig().cliName} cannot resolve the repository URI without state — ` +
            'deploy the stack first, rebuild via lambda.DockerImageCode.fromImageAsset, or pin a public image.'
        );
      }
      if (joinResolved.kind === 'unsupported-join') {
        throw new Error(
          `Lambda ${displayIdent(logicalId)} in ${displayStackName(stackName)} has an unsupported Fn::Join Code.ImageUri shape: ${joinResolved.reason}. ` +
            `${getEmbedConfig().cliName} recognizes the canonical CDK 2.x lambda.DockerImageCode.fromEcr Fn::Join shape ` +
            '(delimiter "" with nested Fn::Select/Fn::Split over an ECR Repository Arn GetAtt + Ref to the repo).'
        );
      }
      const accountIdHint = pseudoParameters
        ? ` (likely \${AWS::AccountId}, which ${getEmbedConfig().binaryName} cannot derive without a state source or STS)`
        : ` (${getEmbedConfig().binaryName} could not derive AWS pseudo parameters because stack.region was undefined)`;
      throw new Error(
        `Lambda ${displayIdent(logicalId)} in ${displayStackName(stackName)} has an Fn::Join Code.ImageUri that ${getEmbedConfig().cliName} cannot resolve${accountIdHint}. ` +
          'Workarounds: deploy first and run with a state-source flag (e.g. --from-cfn-stack or a host-provided extension), or pin a fully-literal public image URI.'
      );
    }
  }
  return undefined;
}

function resolveImageLambda(args: {
  stack: StackInfo;
  logicalId: string;
  resource: TemplateResource;
  props: Record<string, unknown>;
  memoryMb: number;
  timeoutSec: number;
  imageUri: string;
}): ResolvedStartApiImageLambda {
  const { stack, logicalId, resource, props, memoryMb, timeoutSec, imageUri } = args;

  const rawImageConfig = (props['ImageConfig'] ?? {}) as Record<string, unknown>;
  const imageConfig: ResolvedStartApiImageLambda['imageConfig'] = {};
  if (Array.isArray(rawImageConfig['Command'])) {
    imageConfig.command = rawImageConfig['Command'].filter(
      (s): s is string => typeof s === 'string'
    );
  }
  if (Array.isArray(rawImageConfig['EntryPoint'])) {
    imageConfig.entryPoint = rawImageConfig['EntryPoint'].filter(
      (s): s is string => typeof s === 'string'
    );
  }
  if (typeof rawImageConfig['WorkingDirectory'] === 'string') {
    imageConfig.workingDirectory = rawImageConfig['WorkingDirectory'];
  }

  const arches = props['Architectures'];
  let architecture: 'x86_64' | 'arm64' = 'x86_64';
  if (Array.isArray(arches) && arches.length > 0) {
    const first: unknown = arches[0];
    if (first === 'arm64') architecture = 'arm64';
    else if (first === 'x86_64') architecture = 'x86_64';
    else {
      throw new Error(
        `Lambda ${displayIdent(logicalId)} has unsupported Architectures value ${displayIdent(String(first))}. ` +
          `${getEmbedConfig().cliName} start-api supports x86_64 and arm64.`
      );
    }
  }

  const ephemeralStorageMb = extractEphemeralStorageMb(props, logicalId);

  return {
    kind: 'image',
    stack,
    logicalId,
    resource,
    memoryMb,
    timeoutSec,
    imageUri,
    imageConfig,
    architecture,
    layers: [],
    ...(ephemeralStorageMb !== undefined && { ephemeralStorageMb }),
  };
}

function resolveAssetCodePath(
  stack: StackInfo,
  logicalId: string,
  resource: TemplateResource
): string {
  const meta = resource.Metadata;
  const assetPath = meta?.['aws:asset:path'];
  if (typeof assetPath !== 'string' || assetPath.length === 0) {
    throw new Error(
      `Lambda ${displayUntrustedValue(logicalId)} has no Metadata['aws:asset:path']. ${getEmbedConfig().cliName} start-api needs this hint to find the local asset directory. Re-synthesize the app and retry.`
    );
  }
  const { manifestDir, assetOutdir } = assetPathDirs(stack);
  return resolveAssetCodeDirectory(
    manifestDir,
    assetPath,
    (message) => new Error(message),
    assetOutdir,
    logicalId
  );
}

function printRouteTable(routes: readonly RouteWithAuth[]): void {
  const flat = routes.map((r) => r.route);
  const sorted = [...flat].sort((a, b) => {
    if (a.pathPattern !== b.pathPattern) return a.pathPattern.localeCompare(b.pathPattern);
    return a.method.localeCompare(b.method);
  });
  const methodWidth = Math.max(...sorted.map((r) => r.method.length), 6);
  const pathWidth = Math.max(...sorted.map((r) => r.pathPattern.length), 8);
  process.stdout.write('Discovered routes:\n');
  for (const r of sorted) {
    const sourceLabel =
      r.source === 'http-api'
        ? 'HTTP API'
        : r.source === 'rest-v1'
          ? `REST v1, stage ${displayIdent(r.stage)}`
          : 'Function URL';
    const target = r.mockCors
      ? '[MOCK CORS preflight]'
      : r.unsupported
        ? '[501 Not Implemented]'
        : r.serviceIntegration
          ? `[${displayIdent(r.serviceIntegration.subtype)}]`
          : r.restV1Integration
            ? formatRestV1IntegrationLabel(r.restV1Integration)
            : r.lambdaLogicalId;
    process.stdout.write(
      `  ${r.method.padEnd(methodWidth)}  ${r.pathPattern.padEnd(pathWidth)}  -> ${target}  (${sourceLabel})\n`
    );
  }
  process.stdout.write('\n');
}

function formatRestV1IntegrationLabel(
  integration: NonNullable<DiscoveredRoute['restV1Integration']>
): string {
  switch (integration.kind) {
    case 'mock':
      return '[MOCK]';
    case 'http-proxy':
      return `[HTTP_PROXY ${displayUntrustedValue(String(integration.uri))}]`;
    case 'http':
      return `[HTTP ${displayUntrustedValue(String(integration.uri))}]`;
    case 'aws-lambda':
      return `${displayIdent(integration.lambdaLogicalId)} [AWS]`;
  }
}

function materializeInlineCode(
  handler: string,
  source: string,
  fileExtension: string,
  tmpDirsOut: Set<string>
): string {
  const lastDot = handler.lastIndexOf('.');
  if (lastDot <= 0) {
    throw new Error(
      `Handler ${displayUntrustedValue(handler)} is malformed: expected '<modulePath>.<exportName>'.`
    );
  }
  const modulePath = handler.substring(0, lastDot);
  const dir = mkdtempSync(path.join(tmpdir(), `${getEmbedConfig().resourceNamePrefix}-start-api-`));
  tmpDirsOut.add(dir);
  const filePath = path.join(dir, `${modulePath}${fileExtension}`);
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, source, 'utf-8');
  return dir;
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

function readEnvOverridesFile(filePath: string | undefined): EnvOverrideFile | undefined {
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
  // Must run before --profile / --assume-role credential injection, which still wins.
  return applyWorkloadEnvCredentials(env);
}

export { resolveProfileCredentials };

async function assumeLambdaExecutionRole(
  roleArn: string,
  region: string | undefined,
  profile: string | undefined,
  emulateRoleVia: string | undefined
): Promise<{ accessKeyId: string; secretAccessKey: string; sessionToken: string }> {
  return assumeRoleCredentials({
    roleArn,
    region,
    profile,
    sessionNameSuffix: 'start-api',
    emulateRoleVia,
  });
}

function parsePerLambdaConcurrency(raw: string): number {
  const parsed = parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    throw new Error(`--per-lambda-concurrency must be a positive integer (got '${raw}')`);
  }
  if (parsed > 4) {
    getLogger().warn(
      `--per-lambda-concurrency ${parsed} exceeds the v1 cap of 4; clamping to 4. (Raise this in a follow-up PR if your workload needs more.)`
    );
    return 4;
  }
  return parsed;
}

interface BootedApiServer {
  group: ApiServerGroup;
  readonly server: StartedApiServer;
}

interface BootedWebSocketServer {
  api: DiscoveredWebSocketApi;
  readonly server: StartedApiServer;
  readonly attached: AttachedWebSocketServer;
  readonly apiPath: string;
}

function filterSpecsForGroup(
  group: ApiServerGroup,
  allSpecs: Map<string, ContainerSpec>
): Map<string, ContainerSpec> {
  const ids = new Set<string>();
  for (const rwa of group.routes) {
    ids.add(rwa.route.lambdaLogicalId);
    const auth = rwa.authorizer;
    if (auth && (auth.kind === 'lambda-token' || auth.kind === 'lambda-request')) {
      ids.add(auth.lambdaLogicalId);
    }
  }
  const out = new Map<string, ContainerSpec>();
  for (const id of ids) {
    const spec = allSpecs.get(id);
    if (spec) out.set(id, spec);
  }
  return out;
}

function printPerServerRouteTables(servers: readonly BootedApiServer[]): void {
  for (const { group, server } of servers) {
    process.stdout.write(
      `\n${group.displayName}  (http://${formatAuthority(server.host, server.port)})\n`
    );
    printRouteTable(group.routes);
  }
}

function warnUnsupportedRoutes(
  routes: readonly DiscoveredRoute[],
  logger: ReturnType<typeof getLogger>
): number {
  const unsupported = routes.filter((r) => r.unsupported);
  if (unsupported.length === 0) return 0;
  logger.warn(
    `${unsupported.length} route(s) will respond HTTP 501 Not Implemented when hit (boot continued):`
  );
  for (const r of unsupported) {
    logger.warn(`  - ${r.method} ${r.pathPattern}: ${r.unsupported!.reason}`);
  }
  return unsupported.length;
}

function warnUnsupportedWebSocketApis(
  apis: readonly DiscoveredWebSocketApi[],
  logger: ReturnType<typeof getLogger>
): number {
  const unsupported = apis.filter((api) => api.unsupported);
  if (unsupported.length === 0) return 0;
  logger.warn(
    `${unsupported.length} WebSocket API(s) will NOT accept upgrade requests (boot continued):`
  );
  for (const api of unsupported) {
    logger.warn(`  - ${api.declaredAt}: ${api.unsupported!.reason}`);
  }
  return unsupported.length;
}

function warnSsrfRiskyIntegrations(
  routes: readonly DiscoveredRoute[],
  logger: ReturnType<typeof getLogger>
): void {
  const seen = new Set<string>();
  for (const r of routes) {
    const integ = r.restV1Integration;
    if (!integ) continue;
    if (integ.kind !== 'http' && integ.kind !== 'http-proxy') continue;
    if (seen.has(integ.uri)) continue;
    seen.add(integ.uri);
    warnSsrfRiskyUri(integ.uri, `${r.method} ${r.pathPattern}`, (msg) => logger.warn(msg));
  }
}

async function reloadAllServers(args: {
  synthesizeAndBuild: () => Promise<NextStateMaterial>;
  servers: readonly BootedApiServer[];
  buildPool: (specs: Map<string, ContainerSpec>) => ContainerPool;
  logger: ReturnType<typeof getLogger>;
  signal?: AbortSignal;
}): Promise<void> {
  const { synthesizeAndBuild, servers, buildPool, logger, signal } = args;
  let material: NextStateMaterial;
  try {
    material = await synthesizeAndBuild();
  } catch (err) {
    logger.warn(
      `cdk synth failed during reload; keeping previous version. (${err instanceof Error ? err.message : String(err)})`
    );
    return;
  }
  if (signal?.aborted) {
    logger.info('Reload cancelled: shutting down.');
    return;
  }
  const newGroups = groupRoutesByServer(material.routes);
  const newByKey = new Map(newGroups.map((g) => [g.serverKey, g] as const));
  const oldKeys = new Set(servers.map((s) => s.group.serverKey));
  const newKeys = new Set(newByKey.keys());

  const added = [...newKeys].filter((k) => !oldKeys.has(k));
  const removed = [...oldKeys].filter((k) => !newKeys.has(k));
  if (added.length > 0) {
    logger.warn(
      `Reload detected new API surface(s): ${added.join(', ')}. Restart '${getEmbedConfig().cliName} start-api' to serve them.`
    );
  }
  if (removed.length > 0) {
    logger.warn(
      `Reload detected removed API surface(s): ${removed.join(', ')}. Their servers will keep serving stale routes until restart.`
    );
  }

  for (const booted of servers) {
    const group = newByKey.get(booted.group.serverKey);
    if (!group) continue;
    const groupSpecs = filterSpecsForGroup(group, material.specs);
    const newPool = buildPool(groupSpecs);
    const newState: ServerState = {
      routes: group.routes,
      pool: newPool,
      corsConfigByApiId: material.corsConfigByApiId,
    };
    const previousState = booted.server.setServerState(newState);
    booted.group = group;
    void previousState.pool.dispose().catch((err) => {
      logger.debug(
        `Previous pool dispose() failed for ${group.displayName}: ${err instanceof Error ? err.message : String(err)}`
      );
    });
  }

  printPerServerRouteTables(servers);
  const allRoutes = servers.flatMap((s) => s.group.routes.map((r) => r.route));
  warnUnsupportedRoutes(allRoutes, logger);
  warnSsrfRiskyIntegrations(allRoutes, logger);
}

export function functionStateBundle(
  stackBundle: StackStateBundle | undefined,
  logicalId: string
): StackStateBundle | undefined {
  return (
    stackBundle?.byLambda?.get(logicalId) ??
    (stackBundle?.withoutSharedState ? undefined : stackBundle)
  );
}

export interface StackStateBundle {
  state: StackState;
  /**
   * Only env substitution may read this: values read back must not reach authorizer settings,
   * which can print them.
   */
  envResources?: Record<string, ResourceState>;
  realSideUnread?: boolean;
  realSideLogicalIds?: readonly string[] | undefined;
  region?: string;
  pseudoParameters?: PseudoParameters;
  deployedEnvByLambda?: Map<string, Record<string, string>>;
  ssmParameters?: Record<string, string | string[]>;
  ssmSecureStringLogicalIds?: string[];
  byLambda?: Map<string, StackStateBundle>;
  /**
   * Set when only byLambda loaded: a function with no entry there resolves as without a state
   * source.
   */
  withoutSharedState?: boolean;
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

export function jwtAuthorizerSubstitutionContext(
  bundle: StackStateBundle | undefined
): SubstitutionContext | undefined {
  if (!bundle || bundle.withoutSharedState) return undefined;
  const pseudoParameters =
    bundle.pseudoParameters ?? derivePseudoParametersFromRegion(bundle.region);
  return {
    resources: bundle.state.resources,
    ...(pseudoParameters && { pseudoParameters }),
  };
}

export async function loadStateForRoutedStacks(
  stacks: readonly StackInfo[],
  routes: readonly DiscoveredRoute[],
  routesWithAuth: readonly RouteWithAuth[],
  options: LocalStartApiOptions,
  extraStateProviders: ExtraStateProviders | undefined,
  webSocketApis: readonly DiscoveredWebSocketApi[] = []
): Promise<Map<string, StackStateBundle>> {
  const out = new Map<string, StackStateBundle>();

  const lambdaIds = uniqueLambdaIds(routes, routesWithAuth, webSocketApis);
  const reachableStackNames = new Set<string>();
  for (const logicalId of lambdaIds) {
    for (const stack of stacks) {
      const resource = stack.template.Resources?.[logicalId];
      if (resource && resource.Type === 'AWS::Lambda::Function') {
        reachableStackNames.add(stack.stackName);
        break;
      }
    }
  }
  for (const { authorizer } of routesWithAuth) {
    if ((authorizer?.kind === 'jwt' || authorizer?.kind === 'cognito') && authorizer.pending) {
      reachableStackNames.add(authorizer.pending.stackName);
    }
    if (
      (authorizer?.kind === 'jwt' || authorizer?.kind === 'cognito') &&
      authorizer.scopes?.state === 'unresolved'
    ) {
      reachableStackNames.add(authorizer.scopes.stackName);
    }
    if (
      (authorizer?.kind === 'lambda-token' || authorizer?.kind === 'cognito') &&
      authorizer.identityValidation?.state === 'unresolved'
    ) {
      reachableStackNames.add(authorizer.identityValidation.stackName);
    }
  }

  const stackHasIntrinsicEnv = (stackName: string): boolean => {
    for (const logicalId of lambdaIds) {
      for (const stack of stacks) {
        if (stack.stackName !== stackName) continue;
        const resource = stack.template.Resources?.[logicalId];
        if (!resource || resource.Type !== 'AWS::Lambda::Function') continue;
        if (envHasIntrinsicValue(getTemplateEnv(resource))) return true;
      }
    }
    return false;
  };

  rejectExplicitCfnStackWithMultipleStacks(
    options,
    new Set(
      [...reachableStackNames].map((n) => rootStackName(registeredStack(n) ?? { stackName: n }))
    ).size
  );
  for (const stackName of reachableStackNames) {
    const stack = stacks.find((s) => s.stackName === stackName);
    if (!stack) continue;
    const region = await resolveCfnFallbackRegion(options, stack.region);
    const providerFor = (workload: AwsEmulatorWorkload): LocalStateProvider | undefined =>
      createLocalStateProvider(options, stack.stackName, region, extraStateProviders, {
        workload,
      });
    const stackLambdaIds = lambdaIds.filter(
      (id) => stack.template.Resources?.[id]?.Type === 'AWS::Lambda::Function'
    );
    const groups = groupWorkloadsRoutedApart(stackLambdaIds, (logicalId) => ({
      logicalId,
      cdkPath: readCdkPathOrUndefined(stack.template.Resources![logicalId]!),
    }));
    const grouped = new Set(groups.flatMap((g) => g.items));
    const shared = await loadStackStateBundle(stack, providerFor(UNNAMED_WORKLOAD), {
      lambdaIds: stackLambdaIds.filter((id) => !grouped.has(id)),
      intrinsicEnv: stackHasIntrinsicEnv(stackName),
      options,
    });
    const byLambda = new Map<string, StackStateBundle>();
    for (const group of groups) {
      const own = await loadStackStateBundle(stack, providerFor(group.workload), {
        lambdaIds: group.items,
        intrinsicEnv: stackHasIntrinsicEnv(stackName),
        options,
        ...(shared?.pseudoParameters && { pseudoParameters: shared.pseudoParameters }),
      });
      if (own) for (const logicalId of group.items) byLambda.set(logicalId, own);
    }
    const bundle: StackStateBundle | undefined =
      shared ??
      (byLambda.size > 0
        ? {
            state: {
              version: 1,
              stackName: stack.stackName,
              resources: {},
              outputs: {},
              lastModified: 0,
            },
            withoutSharedState: true,
          }
        : undefined);
    if (!bundle) continue;
    if (byLambda.size > 0) bundle.byLambda = byLambda;
    out.set(stackName, bundle);
  }
  return out;
}

async function loadStackStateBundle(
  stack: StackInfo,
  provider: LocalStateProvider | undefined,
  args: {
    lambdaIds: readonly string[];
    intrinsicEnv: boolean;
    options: LocalStartApiOptions;
    pseudoParameters?: PseudoParameters;
  }
): Promise<StackStateBundle | undefined> {
  if (!provider) return undefined;
  try {
    const loaded = await provider.load(stack.stackName, stack.region);
    if (!loaded) return undefined;

    const readValues: unknown[] = [];
    for (const logicalId of args.lambdaIds) {
      const env = getTemplateEnv(stack.template.Resources?.[logicalId] ?? {});
      if (env) readValues.push(...Object.values(env));
    }
    const envResources = await prefetchStateAttributes(provider, loaded.resources, readValues);

    const syntheticState: StackState = {
      version: 1,
      stackName: stack.stackName,
      resources: loaded.resources,
      outputs: loaded.outputs,
      lastModified: 0,
    };
    const bundle: StackStateBundle = {
      state: syntheticState,
      ...(envResources !== loaded.resources && { envResources }),
      region: loaded.region,
      ...(loaded.realSideUnread === true && { realSideUnread: true }),
      ...(loaded.realSideLogicalIds !== undefined && {
        realSideLogicalIds: loaded.realSideLogicalIds,
      }),
    };
    if (args.intrinsicEnv) {
      const pseudo =
        args.pseudoParameters ??
        (await resolvePseudoParametersForStartApi(loaded.region, args.options, stack.stackName));
      if (pseudo) bundle.pseudoParameters = pseudo;
    }
    if (provider.resolveDeployedFunctionEnv) {
      const deployedEnvByLambda = new Map<string, Record<string, string>>();
      for (const logicalId of args.lambdaIds) {
        const resource = stack.template.Resources?.[logicalId];
        if (!resource || resource.Type !== 'AWS::Lambda::Function') continue;
        if (!envHasIntrinsicValue(getTemplateEnv(resource))) continue;
        const physicalId = loaded.resources[logicalId]?.physicalId;
        if (!physicalId) continue;
        const deployedEnv = await provider.resolveDeployedFunctionEnv(physicalId);
        if (deployedEnv) deployedEnvByLambda.set(logicalId, deployedEnv);
      }
      if (deployedEnvByLambda.size > 0) bundle.deployedEnvByLambda = deployedEnvByLambda;
    }
    if (args.intrinsicEnv && provider.resolveTemplateSsmParameters) {
      const ssmParameters = await provider.resolveTemplateSsmParameters(stack.template);
      if (Object.keys(ssmParameters.values).length > 0) {
        bundle.ssmParameters = ssmParameters.values;
      }
      if (ssmParameters.secureStringLogicalIds.length > 0) {
        bundle.ssmSecureStringLogicalIds = ssmParameters.secureStringLogicalIds;
      }
    }
    getLogger().debug(
      `${provider.label}: loaded state for ${displayStackName(stack.stackName)} (${loaded.region})`
    );
    return bundle;
  } finally {
    provider.dispose();
  }
}

export async function resolvePseudoParametersForStartApi(
  stateRegion: string,
  options: LocalStartApiOptions,
  stackName?: string
): Promise<PseudoParameters | undefined> {
  const logger = getLogger();
  const region =
    options.region ??
    namedEnvAwsRegion() ??
    process.env['AWS_DEFAULT_REGION'] ??
    regionOrAmbientDefault(stateRegion);
  let accountId: string | undefined;
  try {
    const { STSClient, GetCallerIdentityCommand } = await import('@aws-sdk/client-sts');
    const sts = new STSClient(
      accountLookupStsClientConfig({
        region,
        profile: options.profile,
        readFromCfnStack: isCfnFlagPresent(options),
      })
    );
    try {
      const identity = await sts.send(new GetCallerIdentityCommand({}));
      accountId = identity.Account;
    } finally {
      sts.destroy();
    }
  } catch (err) {
    // Never interpolate the SDK error's `message` here: describeAwsFailureForWarn decides what
    // prints at this level and what is withheld to debug.
    logger.warn(
      `--from-state: resolver needs \${AWS::AccountId} but STS GetCallerIdentity failed: ${describeAwsFailureForWarn(err, 'STS GetCallerIdentity')}. ` +
        'Substitution will be skipped for AWS::AccountId; affected env entries will be dropped with per-key warnings.'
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

function parseDebugPort(raw: string): number {
  const parsed = parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`--debug-port-base must be 1..65535 (got '${raw}')`);
  }
  return parsed;
}

export function resolveMtlsConfig(
  options: Pick<LocalStartApiOptions, 'mtlsTruststore' | 'mtlsCert' | 'mtlsKey'>
): MtlsServerConfig | undefined {
  const present: string[] = [];
  const absent: string[] = [];
  if (options.mtlsTruststore !== undefined && options.mtlsTruststore !== '') {
    present.push('--mtls-truststore');
  } else {
    absent.push('--mtls-truststore');
  }
  if (options.mtlsCert !== undefined && options.mtlsCert !== '') {
    present.push('--mtls-cert');
  } else {
    absent.push('--mtls-cert');
  }
  if (options.mtlsKey !== undefined && options.mtlsKey !== '') {
    present.push('--mtls-key');
  } else {
    absent.push('--mtls-key');
  }
  if (present.length === 0) return undefined;
  if (absent.length > 0) {
    throw new Error(
      `mTLS configuration is incomplete: ${present.join(', ')} set but ${absent.join(', ')} missing. ` +
        'All three of --mtls-truststore, --mtls-cert, and --mtls-key must be set together to enable mTLS, ' +
        'or all three left unset for plain HTTP.'
    );
  }
  return readMtlsMaterialsFromDisk({
    truststorePath: options.mtlsTruststore!,
    certPath: options.mtlsCert!,
    keyPath: options.mtlsKey!,
  });
}

export function createLocalStartApiCommand(opts: CreateLocalStartApiCommandOptions = {}): Command {
  setEmbedConfig(opts.embedConfig);
  const startApi = new Command('start-api')
    .description(
      'Run a long-running local HTTP server that maps API Gateway routes (REST v1, HTTP API, Function URL) to Lambda invocations against the AWS Lambda Runtime Interface Emulator (Docker required). Supports Lambda TOKEN/REQUEST authorizers, Cognito User Pool / HTTP v2 JWT authorizers, and AWS_IAM auth (REST v1 `AuthorizationType: AWS_IAM` and Function URL `AuthType: AWS_IAM` — SigV4 signature verification only; IAM policy evaluation is NOT emulated). When JWKS is unreachable, JWT authorizers fall back to pass-through (every token accepted) with a warn line — local dev fallback. VPC-config Lambdas run locally and surface a warn line at startup; their containers do NOT get attached to the deployed VPC subnets, so calls to private RDS / ElastiCache will fail.'
    )
    .argument(
      '[targets...]',
      `Optional API subset filter. Pass one or more identifiers to serve exactly that subset (the union; each on its own port). Each accepts the bare CDK logical id ('MyHttpApi'; single-stack apps only), stack-qualified logical id ('MyStack:MyHttpApi'), full CDK Construct path ('MyStack/MyHttpApi/Resource'), or an ancestor Construct path that prefix-matches ('MyStack/MyHttpApi'). When omitted in a TTY, a multi-select picker opens with every API pre-selected (Enter serves all, deselect to pick a subset); when omitted in a non-TTY (CI / pipe) every discovered API is served. Mirrors \`${getEmbedConfig().cliName} invoke\` / \`${getEmbedConfig().cliName} run-task\` target syntax.`
    )
    .action(
      withErrorHandling(async (targets: string[], options: LocalStartApiOptions) => {
        await localStartApiCommand(targets, options, opts.extraStateProviders);
      })
    );

  addStartApiSpecificOptions(startApi);
  [...commonOptions(), ...appOptions(), ...contextOptions].forEach((opt) =>
    startApi.addOption(opt)
  );
  startApi.addOption(regionOption);

  return startApi;
}

export function addStartApiSpecificOptions(cmd: Command): Command {
  addAwsEndpointOptions(cmd);
  return cmd
    .addOption(
      new Option('--port <port>', 'HTTP server port (default: auto-allocate)').default('0')
    )
    .addOption(new Option('--host <host>', 'Bind address').default('127.0.0.1'))
    .addOption(new Option('--stack <name>', 'Stack to start (single-stack apps auto-detect)'))
    .addOption(
      new Option(
        '--all-stacks',
        "Serve every stack's API in a multi-stack app (each API on its own port) instead of erroring out. Mutually exclusive with a positional target subset, --stack, and an explicit --from-cfn-stack <name>; the bare --from-cfn-stack flag stays compatible (binds each routed stack to its own CFn stack)."
      ).default(false)
    )
    .addOption(
      new Option('--warm', 'Pre-start one container per Lambda at server boot').default(false)
    )
    .addOption(
      new Option(
        '--per-lambda-concurrency <n>',
        'Pool size cap per Lambda (default 2, max 4)'
      ).default('2')
    )
    .addOption(new Option('--no-pull', 'Skip docker pull (cached image)'))
    .addOption(
      new Option(
        '--no-build',
        'Skip docker build on every container Lambda local-asset build (use the previously-built tag). ' +
          'Requires the deterministic tag to already be in the local registry; errors with an ' +
          'actionable message when missing. No-op for ZIP Lambdas and the IMAGE ECR-pull path. ' +
          'Compatible with --no-pull.'
      )
    )
    .addOption(
      new Option(
        '--container-host <host>',
        'IP the host uses to bind/probe the RIE port (must be a numeric IP — `docker run -p <ip>:<port>:8080` rejects hostnames). Defaults to 127.0.0.1.'
      ).default('127.0.0.1')
    )
    .addOption(
      new Option(
        '--debug-port-base <port>',
        'Reserve a contiguous --debug-port range (one per Lambda)'
      )
    )
    .addOption(
      new Option(
        '--debug-port <port>',
        'Alias of --debug-port-base for parity with `cdkl invoke --debug-port`. ' +
          'Reserves a contiguous --debug-port range (one per Lambda) starting at <port>.'
      )
    )
    .addOption(
      new Option(
        '--ecr-role-arn <arn>',
        'Role ARN to assume before authenticating against ECR for cross-account / centralized ' +
          'registries on the container-Lambda ECR-pull fallback. Issues sts:AssumeRole via the ' +
          'default credential chain and uses the temporary credentials for ' +
          'ecr:GetAuthorizationToken + docker pull. Required when the caller does not have direct ' +
          'cross-account access to the target repository. Same-account / same-region pulls do not ' +
          'need this flag.'
      )
    )
    .addOption(
      new Option(
        '--env-vars <file>',
        'JSON env-var overrides (SAM-compatible: {"LogicalId":{"KEY":"VALUE"}, "Parameters": {...}})'
      )
    )
    .addOption(
      new Option(
        '--assume-role <arn-or-pair>',
        "Assume the Lambda's execution role and forward STS-issued temp creds. Two forms: " +
          '(1) `--assume-role <arn>` sets a single global default ARN used for every routed Lambda; ' +
          '(2) `--assume-role <LogicalId>=<arn>` (repeatable) is a per-Lambda override (wins over the global default and over --assume-role-auto for the named Lambda). ' +
          'Pair with --assume-role-auto to auto-resolve every other Lambda. Precedence: per-Lambda > (--assume-role-auto OR global default) > unset (developer creds passed through).'
      ).argParser((raw, prev: AssumeRoleOption | undefined) => parseAssumeRoleToken(raw, prev))
    )
    .addOption(
      new Option(
        '--assume-role-auto',
        "Auto-resolve EACH routed Lambda's own execution role per-Lambda (literal ARN / Fn::GetAtt against template / --from-cfn-stack state). " +
          "Slower boot — one STS call per Lambda — but the right shape when each Lambda's deployed role differs. " +
          'Mutually exclusive with `--assume-role <arn>` (global default); errors at boot. ' +
          'Compatible with `--assume-role <LogicalId>=<arn>` per-Lambda overrides — the map wins for named Lambdas, auto-resolve handles the rest.'
      ).default(false)
    )
    .addOption(emulateRoleViaOption('--assume-role'))
    .addOption(
      new Option(
        '--watch',
        "Hot-reload: re-synth + re-discover routes when the CDK app's source changes (honors cdk.json watch.include/exclude; cdk.out, cdk.context.json, node_modules, .git are always excluded). Off by default; the server keeps the previous version serving when synth fails mid-reload."
      ).default(false)
    )
    .addOption(
      new Option(
        '--stage <name>',
        "Select an API Gateway Stage by its 'StageName'. Default: the first Stage attached to each API. Drives event.stageVariables for both REST v1 and HTTP API v2. NOTE: For HTTP API v2 routes, requestContext.stage is always '$default' regardless of this flag (AWS-side limitation — HTTP API only exposes one stage to the integration event); only event.stageVariables is affected for v2 routes. For REST v1 routes the selected StageName is also threaded into requestContext.stage."
      )
    )
    .addOption(
      new Option(
        '--api <id>',
        'DEPRECATED — use the positional <targets...> argument instead. Accepts a SINGLE identifier; for a subset pass multiple positional targets. Same accepted forms (bare logical id, stack-qualified, Construct path, ancestor prefix). Will be removed in a future major release.'
      )
    )
    .addOption(
      new Option(
        '--layer-role-arn <arn>',
        'Role to sts:AssumeRole before calling lambda:GetLayerVersion on every literal-ARN ' +
          'entry in Properties.Layers (issue #448). Use only when the dev credentials cannot ' +
          'read the layer — typically cross-account layers. AWS-published public layers (e.g. ' +
          'Lambda Powertools) are readable from every account and need no role.'
      )
    )
    .addOption(
      new Option(
        '--from-cfn-stack [cfn-stack-name]',
        'Read a deployed CloudFormation stack via ListStackResources and substitute Ref / Fn::ImportValue ' +
          'in Lambda env vars with the deployed physical IDs / exports. ' +
          'Use for CDK apps deployed via the upstream CDK CLI (`cdk deploy`). ' +
          'Bare form uses the resolved stack name per routed stack; pass an explicit value when a single CFn stack should serve every routed stack. ' +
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
        '--mtls-truststore <path>',
        'PEM-encoded CA bundle for client-certificate verification (mutual TLS). ' +
          'When set, the local server switches from HTTP to HTTPS and the TLS handshake rejects ' +
          "clients whose certificate doesn't chain to one of these CAs. Verified certs are surfaced " +
          'on the Lambda event under requestContext.identity.clientCert (REST v1) / ' +
          'requestContext.authentication.clientCert (HTTP API v2). Must be set together with ' +
          '--mtls-cert + --mtls-key; partial flag sets are rejected. ' +
          'Generate a CA + server + client cert for local dev: ' +
          `openssl req -x509 -newkey rsa:2048 -nodes -keyout ca-key.pem -out ca.pem -subj "/CN=${getEmbedConfig().resourceNamePrefix}-ca" -days 365; ` +
          'openssl req -newkey rsa:2048 -nodes -keyout server-key.pem -out server-csr.pem -subj "/CN=localhost"; ' +
          'openssl x509 -req -in server-csr.pem -CA ca.pem -CAkey ca-key.pem -CAcreateserial -out server-cert.pem -days 365; ' +
          'openssl req -newkey rsa:2048 -nodes -keyout client-key.pem -out client-csr.pem -subj "/CN=client"; ' +
          'openssl x509 -req -in client-csr.pem -CA ca.pem -CAkey ca-key.pem -CAcreateserial -out client-cert.pem -days 365; ' +
          'curl --cacert ca.pem --cert client-cert.pem --key client-key.pem https://localhost:<port>/...'
      )
    )
    .addOption(
      new Option(
        '--mtls-cert <path>',
        'PEM-encoded server certificate for mutual TLS. Self-signed is fine for local dev. ' +
          'Must be set together with --mtls-truststore + --mtls-key.'
      )
    )
    .addOption(
      new Option(
        '--mtls-key <path>',
        'PEM-encoded server private key matching --mtls-cert. ' +
          'Must be set together with --mtls-truststore + --mtls-cert.'
      )
    )
    .addOption(
      new Option(
        '--strict-sigv4',
        'Opt-in: DENY AWS_IAM SigV4 requests that cannot be cryptographically verified ' +
          '(foreign access-key-id — e.g. a federated / Cognito Identity Pool / cross-account ' +
          'signer — OR no local AWS credentials configured) instead of the default warn-and-pass. ' +
          'DEFAULT off: cdk-local warn-and-passes unverifiable IAM requests with a placeholder ' +
          'principalId so local dev exercises app logic without reproducing an auth boundary it ' +
          'cannot fully emulate. OAC-fronted Function URLs always warn-and-pass regardless.'
      ).default(false)
    );
}

/** Carry each Lambda-authorized route's deployed API id from the loaded state, when it has one. */
export function withDeployedApiIds(
  routesWithAuth: RouteWithAuth[],
  stateByStack: ReadonlyMap<string, StackStateBundle>
): RouteWithAuth[] {
  return routesWithAuth.map((entry) => {
    const kind = entry.authorizer?.kind;
    if (kind !== 'lambda-token' && kind !== 'lambda-request') return entry;
    const { apiStackName, apiLogicalId } = entry.route;
    if (apiStackName === undefined || apiLogicalId === undefined) return entry;
    const physicalId = stateByStack.get(apiStackName)?.state.resources[apiLogicalId]?.physicalId;
    if (typeof physicalId !== 'string' || physicalId.length === 0) return entry;
    return { ...entry, route: { ...entry.route, deployedApiId: physicalId } };
  });
}

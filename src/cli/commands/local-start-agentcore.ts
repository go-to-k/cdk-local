import { Command, InvalidArgumentError, Option } from 'commander';
import {
  addAwsEndpointOptions,
  emulateRoleViaOption,
  warnIfEmulateRoleViaUnused,
} from '../options.js';
import { activateWorkloadAwsWiring } from '../../local/workload-aws-wiring.js';
import { createContainerStartGuard } from '../../local/container-start-guard.js';
import {
  appOptions,
  commonOptions,
  contextOptions,
  regionOption,
  parseContextOptions,
} from '../options.js';
import { getLogger } from '../../utils/logger.js';
import { displayIdent, displayStackName } from '../../utils/ident-display.js';
import { applyRoleArnIfSet } from '../../utils/role-arn.js';
import { CdkLocalError, withErrorHandling } from '../../utils/error-handler.js';
import { listTargets } from '../../local/target-lister.js';
import { resolveSingleTarget } from '../../local/target-picker.js';
import {
  Synthesizer,
  type CdkAppSynthesizer,
  type SynthesisOptions,
} from '../../synthesis/synthesizer.js';
import { withNestedStacks } from '../../synthesis/nested-stacks.js';
import type { StackInfo } from '../../synthesis/assembly-reader.js';
import { resolveApp } from '../config-loader.js';
import {
  createLocalStateProvider,
  resolveCfnFallbackRegion,
  type ExtraStateProviders,
} from './local-state-source.js';
import type { LocalStateProvider } from '../../local/local-state-provider.js';
import {
  getEmbedConfig,
  setEmbedConfig,
  type CdkLocalEmbedConfig,
} from '../../local/embed-config.js';
import {
  AGENTCORE_A2A_PROTOCOL,
  AGENTCORE_MCP_PROTOCOL,
  agentCoreTargetWorkload,
  pickAgentCoreCandidateStack,
  resolveAgentCoreTarget,
} from '../../local/agentcore-resolver.js';
import { waitForAgentCorePing, waitForAgentCoreHttpReady } from '../../local/agentcore-client.js';
import { MCP_CONTAINER_PORT, MCP_PATH } from '../../local/agentcore-mcp-client.js';
import { A2A_CONTAINER_PORT, A2A_PATH } from '../../local/agentcore-a2a-client.js';
import {
  AGENTCORE_SIGNING_SERVICE,
  startAgentCoreHttpServer,
  type AgentCoreServeRoute,
  type AgentCoreServeSignRequest,
  type RunningAgentCoreHttpServer,
} from '../../local/agentcore-http-server.js';
import { selectServeInboundAuth } from '../../local/agentcore-serve-auth.js';
import { firstUsableRegion } from '../../local/dynamic-reference-resolver.js';
import { inboundSigV4Line } from '../../local/studio-upstream-signer.js';
import { isLoopbackHostname } from '../../utils/loopback-host.js';
import { signAgentCoreInvocation } from '../../local/agentcore-sigv4-sign.js';
import { createFileWatcher, type FileWatcher } from '../../local/file-watcher.js';
import { createShutdownSignalHandler } from '../../utils/shutdown-signal.js';
import { createReloadQueue, stopWatchReloads, type ReloadQueue } from '../../local/reload-queue.js';
import { classifySourceChange, type ReloadVerdict } from '../../local/source-change-classifier.js';
import { AssetManifestLoader } from '../../assets/asset-manifest-loader.js';
import {
  ensureDockerAvailable,
  pickFreePort,
  removeContainer,
  runDetached,
  streamLogs,
} from '../../local/docker-runner.js';
import { createWatchPredicates, resolveProfileCredentials } from './local-start-api.js';
import { resolveWatchConfig } from '../config-loader.js';
import {
  writeProfileCredentialsFile,
  type ProfileCredentialsFile,
} from './local-profile-credentials-file.js';
import {
  buildAgentCoreImageContext,
  buildContainerEnv,
  deriveOldAssetHash,
  loadAgentCoreAssetContext,
  parseTimeoutMs,
  promoteSoftReloadOnPlatformChange,
  resolveAgentCoreBootPlatform,
  resolveAgentCoreImage,
  resolveAgentCorePlatform,
  resolveAgentCoreSigV4Context,
  resolveFromS3BucketIntrinsic,
  softReloadAgentContainer,
  type LocalInvokeAgentCoreOptions,
} from './local-invoke-agentcore.js';

interface LocalStartAgentCoreOptions extends LocalInvokeAgentCoreOptions {
  port: number;
  host: string;
}

function parsePort(raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    throw new InvalidArgumentError(`--port must be an integer 0-65535, got '${raw}'.`);
  }
  return n;
}

export interface AgentCoreServePlan {
  containerPort: number | undefined;
  containerPortLabel: string;
  routes: AgentCoreServeRoute[];
  attachWs: boolean;
  readyPath: string | undefined;
}

export function resolveAgentCoreServePlan(protocol: string): AgentCoreServePlan {
  if (protocol === AGENTCORE_MCP_PROTOCOL) {
    return {
      containerPort: MCP_CONTAINER_PORT,
      containerPortLabel: `${MCP_CONTAINER_PORT}${MCP_PATH}`,
      routes: [{ method: 'POST', path: MCP_PATH }],
      attachWs: false,
      readyPath: MCP_PATH,
    };
  }
  if (protocol === AGENTCORE_A2A_PROTOCOL) {
    return {
      containerPort: A2A_CONTAINER_PORT,
      containerPortLabel: `${A2A_CONTAINER_PORT}${A2A_PATH}`,
      routes: [{ method: 'POST', path: A2A_PATH }],
      attachWs: false,
      readyPath: A2A_PATH,
    };
  }
  return {
    containerPort: undefined,
    containerPortLabel: '8080',
    routes: [
      { method: 'POST', path: '/invocations' },
      { method: 'GET', path: '/ping' },
    ],
    attachWs: true,
    readyPath: undefined,
  };
}

async function localStartAgentCoreCommand(
  target: string | undefined,
  options: LocalStartAgentCoreOptions,
  extraStateProviders: ExtraStateProviders | undefined,
  hostSynthesizer?: CdkAppSynthesizer
): Promise<void> {
  // Signal handlers are armed before synth: a boot failure must join any running teardown before
  // exiting, or the exit cuts it short.
  let boot:
    | { teardown: () => Promise<void>; detachSignals: () => void; signalled: () => boolean }
    | undefined;
  try {
    await serveAgentCore(target, options, extraStateProviders, hostSynthesizer, (b) => {
      boot = b;
    });
  } catch (err) {
    if (boot) {
      await boot.teardown().catch(() => undefined);
      // A signal's shutdown owns the exit code (130 / 143): never race it with exit 1.
      if (boot.signalled()) await new Promise<never>(() => undefined);
      boot.detachSignals();
    }
    throw err;
  }
}

async function serveAgentCore(
  target: string | undefined,
  options: LocalStartAgentCoreOptions,
  extraStateProviders: ExtraStateProviders | undefined,
  hostSynthesizer: CdkAppSynthesizer | undefined,
  registerBoot: (boot: {
    teardown: () => Promise<void>;
    detachSignals: () => void;
    signalled: () => boolean;
  }) => void
): Promise<void> {
  const logger = getLogger();
  if (options.verbose) logger.setLevel('debug');

  let containerId: string | undefined;
  let stopLogs: (() => void) | undefined;
  let server: RunningAgentCoreHttpServer | undefined;
  let profileCredsFile: ProfileCredentialsFile | undefined;
  let stateProvider: LocalStateProvider | undefined;
  let watcher: FileWatcher | undefined;
  let reloadQueue: ReloadQueue | undefined;
  let shuttingDown = false;
  let tornDown = false;

  const startGuard = createContainerStartGuard({
    cancelledCode: 'LOCAL_START_AGENTCORE_CANCELLED',
  });

  // Memoized so a boot failure racing a signal awaits the same teardown.
  let teardownPromise: Promise<void> | undefined;
  const teardown = (): Promise<void> => (teardownPromise ??= doTeardown());
  const doTeardown = async (): Promise<void> => {
    tornDown = true;
    // Must precede the first await: no boot `docker run` may start after this check.
    const pendingContainer = startGuard.stop();
    // Await the in-flight reload so `containerId` names the live container that teardown removes.
    await stopWatchReloads({
      watcher,
      queue: reloadQueue,
      onWatcherCloseError: (err) =>
        logger.debug(`watcher close failed: ${err instanceof Error ? err.message : String(err)}`),
    });
    if (server) {
      try {
        await server.close();
      } catch (err) {
        logger.debug(`server close failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (stopLogs) {
      try {
        stopLogs();
      } catch (err) {
        logger.debug(`streamLogs stop failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    containerId ??= await pendingContainer;
    if (containerId) {
      try {
        await removeContainer(containerId);
      } catch (err) {
        logger.debug(
          `removeContainer(${containerId}) failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    if (stateProvider) {
      try {
        stateProvider.dispose();
      } catch {
        /** best-effort */
      }
    }
    if (profileCredsFile) {
      try {
        await profileCredsFile.dispose();
      } catch {
        /** best-effort */
      }
    }
  };

  // Arm signal handlers before synth, image build and `docker run`, so a signal at any boot step
  // leaves no orphan.
  const shutdown = createShutdownSignalHandler({
    cleanup: async () => {
      shuttingDown = true;
      await teardown().catch(() => undefined);
    },
    stoppingMessage: (signal) => `Received ${signal}, shutting down...`,
    forceExitHint: `Run 'docker ps -a --filter name=${getEmbedConfig().resourceNamePrefix}-' to find what is left.`,
    info: (m) => logger.info(m),
    warn: (m) => logger.warn(m),
  });
  const onSigint = (): void => shutdown('SIGINT');
  const onSigterm = (): void => shutdown('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  registerBoot({
    teardown,
    detachSignals: () => {
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
    },
    signalled: () => shuttingDown,
  });

  await activateWorkloadAwsWiring(options);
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

  const resolvedTarget = await resolveSingleTarget(target, {
    entries: listTargets(stacks).agentCoreRuntimes,
    message: 'Select an AgentCore Runtime to serve',
    noun: 'AgentCore Runtimes',
    onMissing: () =>
      new CdkLocalError(
        `${getEmbedConfig().cliName} start-agentcore requires a <target> (an AgentCore Runtime display path or logical ID). ` +
          `Run \`${getEmbedConfig().cliName} list\` to see them, or run it in a TTY to pick interactively.`,
        'LOCAL_START_AGENTCORE_TARGET_REQUIRED'
      ),
  });

  const candidate = pickAgentCoreCandidateStack(resolvedTarget, stacks);
  // Check before the state read, so a state error does not mask a host refusal.
  if (candidate) checkSelectedStacks?.([candidate.stackName]);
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
  if (resolved.stack.stackName !== candidate?.stackName) {
    checkSelectedStacks?.([resolved.stack.stackName]);
  }
  logger.info(
    `Target: ${displayStackName(`${resolved.stack.stackName}/${resolved.logicalId}`)} (${resolved.protocol})`
  );

  const plan = resolveAgentCoreServePlan(resolved.protocol);

  const sigv4Context = await resolveAgentCoreSigV4Context(
    options,
    resolved,
    loadedState,
    stateProvider
  );
  const authPlan = selectServeInboundAuth(resolved, options, sigv4Context !== undefined);
  const inboundGate = planInboundSigV4Gate(resolved, options);
  const inboundSigV4 = inboundGate !== undefined;
  const inboundRegion = inboundGate?.region;
  if (inboundSigV4) {
    logger.warn(
      `Runtime ${displayIdent(resolved.logicalId)} declares no customJwtAuthorizer, so AgentCore ` +
        `authenticates every inbound request with IAM (SigV4, service bedrock-agentcore): locally ` +
        `a request reaches the agent only when it is signed with the AWS credentials cdk-local ` +
        `resolves${inboundRegion !== undefined ? ` for ${inboundRegion}` : ''}; anything else ` +
        `answers 403. IAM policies are not evaluated. Pass --no-verify-auth to serve unsigned ` +
        `requests.`
    );
  }
  const inboundChecked =
    inboundSigV4 || (resolved.jwtAuthorizer !== undefined && options.verifyAuth !== false);
  assertContainerHostKeepsAuth(options.containerHost, inboundChecked);
  if (authPlan.authCheck && resolved.jwtAuthorizer) {
    logger.info(
      `Inbound JWT: each request verified per-request against ${resolved.jwtAuthorizer.discoveryUrl}` +
        `${options.verifyAuth === false ? ' (verification DISABLED via --no-verify-auth)' : ''}.`
    );
  }

  await resolveFromS3BucketIntrinsic(resolved, stateProvider, loadedState, imageContext, options);

  const platform = resolveAgentCoreBootPlatform(options, resolved);
  // A `--watch` soft reload keeps the container, so a changed platform must force a rebuild.
  let livePlatform = platform;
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

  let containerHostPort = await pickFreePort();
  const containerHost = options.containerHost;
  // Keep the resource-name prefix: the `docker ps --filter name=cdkl-` orphan sweep relies on it.
  const containerName = `${getEmbedConfig().resourceNamePrefix}-agentcore-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  logger.info(
    `Starting agent container (image=${image}, port=${containerHostPort} -> ${plan.containerPortLabel})...`
  );
  const bootPort = containerHostPort;
  containerId = await startGuard.run(
    () =>
      runDetached({
        image,
        mounts: [],
        env: dockerEnv,
        cmd: [],
        hostPort: bootPort,
        host: containerHost,
        platform,
        name: containerName,
        ...(plan.containerPort !== undefined && { containerPort: plan.containerPort }),
        ...(sensitiveEnvKeys.size > 0 && { sensitiveEnvKeys }),
      }),
    containerName
  );
  stopLogs = streamLogs(containerId);

  try {
    if (plan.readyPath === undefined) {
      await waitForAgentCorePing(containerHost, containerHostPort, options.timeout);
    } else {
      await waitForAgentCoreHttpReady(
        containerHost,
        containerHostPort,
        plan.readyPath,
        options.timeout
      );
    }
    const signRequest: AgentCoreServeSignRequest | undefined =
      authPlan.sign && sigv4Context
        ? async ({ method, path, body, sessionId }) => {
            const signed = await signAgentCoreInvocation({
              credentials: sigv4Context.credentials,
              region: sigv4Context.region,
              host: containerHost,
              port: containerHostPort,
              path,
              // Sign the raw Buffer, not a re-encoded string: the signature must match the
              // forwarded bytes.
              body,
              sessionId,
              method,
            });
            const h: Record<string, string> = {
              Authorization: signed.authorization,
              'X-Amz-Date': signed.amzDate,
              'X-Amz-Content-Sha256': signed.amzContentSha256,
            };
            if (signed.amzSecurityToken) h['X-Amz-Security-Token'] = signed.amzSecurityToken;
            return h;
          }
        : undefined;

    if (inboundSigV4) logger.info(inboundSigV4Line(AGENTCORE_SIGNING_SERVICE, inboundRegion));
    server = await startAgentCoreHttpServer({
      containerHost,
      containerPort: containerHostPort,
      host: options.host,
      port: options.port,
      routes: plan.routes,
      attachWs: plan.attachWs,
      ...(authPlan.bridgeAuthorization && { authorization: authPlan.bridgeAuthorization }),
      ...(authPlan.authCheck && { authCheck: authPlan.authCheck }),
      ...(signRequest && { signRequest }),
      ...(options.sessionId && { sessionId: options.sessionId }),
      ...(inboundSigV4 && {
        inboundSigV4: { ...(inboundRegion !== undefined && { region: inboundRegion }) },
      }),
    });
  } catch (err) {
    await teardown();
    throw err;
  }

  // Keep the `Server listening on ws://...` line verbatim: studio's serve-manager readyRe matches
  // it.
  if (server.wsUrl) {
    logger.info(
      `Server listening on ${server.wsUrl}  (${displayIdent(resolved.logicalId)} (AgentCore WebSocket))`
    );
    logger.info(
      `HTTP contract served on ${server.httpUrl} — POST ${server.httpUrl}/invocations, GET ${server.httpUrl}/ping`
    );
  } else {
    const contractPath = plan.routes[0]?.path ?? '/';
    const contractUrl = `${server.httpUrl}${contractPath}`;
    logger.info(`Server listening on ${server.httpUrl}  (${displayIdent(resolved.logicalId)})`);
    logger.info(`${resolved.protocol} contract served on ${contractUrl} — POST ${contractUrl}`);
  }
  logger.info('Press ^C to shut down.');

  if (options.watch) {
    const cdkOutDir = options.output;
    const assetLoader = new AssetManifestLoader();
    // Capture the asset hash before any reload re-synths cdk.out, or the old and new hashes always
    // match.
    let currentAssetHash = await deriveOldAssetHash({
      resolvedTarget,
      resolved,
      stacks,
      cdkOutDir,
      assetLoader,
    });

    const waitReady = async (port: number): Promise<void> => {
      if (plan.readyPath === undefined) {
        await waitForAgentCorePing(containerHost, port, options.timeout);
      } else {
        await waitForAgentCoreHttpReady(containerHost, port, plan.readyPath, options.timeout);
      }
    };

    const watchRoot = process.cwd();
    const { ignored, shouldTrigger, excludePatterns } = createWatchPredicates({
      watchRoot,
      output: options.output,
      watchConfig: resolveWatchConfig(),
    });
    logger.info(
      `Watching ${watchRoot} for source changes (excluding ${excludePatterns.join(', ')}). ` +
        `The warm container reloads in place; the serve stays up.`
    );
    reloadQueue = createReloadQueue({
      run: async (changedPaths) => {
        if (tornDown || shuttingDown) return;
        // Re-resolve from the fresh synth: the boot `resolved` asset hash and container URI are
        // stale after an edit.
        let freshStacks: StackInfo[];
        let freshResolved: ReturnType<typeof resolveAgentCoreTarget>;
        let freshLoaded: Awaited<ReturnType<typeof buildAgentCoreImageContext>>['loaded'];
        let freshImageContext: Awaited<ReturnType<typeof buildAgentCoreImageContext>>['context'];
        let verdict: ReloadVerdict;
        let nextAssetHash = currentAssetHash;
        try {
          const synthRes = await synthesizer.synthesize(synthOpts);
          freshStacks = synthRes.stacks;
          synthRes.checkSelectedStacks?.([resolved.stack.stackName]);
          const freshCandidate = pickAgentCoreCandidateStack(resolvedTarget, freshStacks);
          const ctx =
            stateProvider && freshCandidate
              ? await buildAgentCoreImageContext(freshCandidate, stateProvider, options)
              : { context: undefined, loaded: undefined };
          freshImageContext = ctx.context;
          freshLoaded = ctx.loaded;
          freshResolved = resolveAgentCoreTarget(resolvedTarget, freshStacks, freshImageContext);
          await resolveFromS3BucketIntrinsic(
            freshResolved,
            stateProvider,
            freshLoaded,
            freshImageContext,
            options
          );
          const assetCtx = await loadAgentCoreAssetContext({
            resolvedTarget,
            resolved: freshResolved,
            stacks: freshStacks,
            cdkOutDir,
            assetLoader,
            oldAssetHash: currentAssetHash,
          });
          if (assetCtx?.newAssetHash !== undefined) nextAssetHash = assetCtx.newAssetHash;
          verdict = classifySourceChange(changedPaths, assetCtx);
          verdict = promoteSoftReloadOnPlatformChange(
            verdict,
            resolveAgentCorePlatform(options.platform, freshResolved.resource).platform,
            livePlatform
          );
          logger.info(
            `Detected source change (${changedPaths.length} path(s)); verdict=${verdict.kind} (${verdict.reason}).`
          );
        } catch (err) {
          logger.error(
            `Reload: re-synth / classify failed ` +
              `(${err instanceof Error ? err.message : String(err)}); skipping this change. ` +
              `The serve stays up against the current container.`
          );
          return;
        }

        if (tornDown || shuttingDown) return;

        try {
          if (verdict.kind === 'soft-reload') {
            if (!containerId) {
              throw new CdkLocalError(
                'Reload: no live container to docker cp / docker restart into.',
                'LOCAL_START_AGENTCORE_WATCH_NO_CONTAINER'
              );
            }
            await softReloadAgentContainer(containerId, verdict.newAssetSourceDir);
            await waitReady(containerHostPort);
            logger.info(
              `Reload: soft-reloaded the agent container (docker cp + docker restart; ` +
                `container ID + host port preserved).`
            );
          } else {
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
            const newPlatform = resolveAgentCoreBootPlatform(options, freshResolved);
            const newImage = await resolveAgentCoreImage(
              freshResolved,
              options,
              newPlatform,
              freshLoaded,
              stateProvider
            );
            const { env: newEnv, sensitiveEnvKeys: newSensitive } = await buildContainerEnv(
              freshResolved,
              options,
              profileCredentials,
              profileCredsFile,
              stateProvider,
              freshLoaded,
              freshImageContext
            );
            if (tornDown || shuttingDown) return;
            const newPort = await pickFreePort();
            const newName = `${getEmbedConfig().resourceNamePrefix}-agentcore-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
            logger.info(
              `Reload: starting agent container (image=${newImage}, port=${newPort} -> ${plan.containerPortLabel})...`
            );
            containerId = await runDetached({
              image: newImage,
              mounts: [],
              env: newEnv,
              cmd: [],
              hostPort: newPort,
              host: containerHost,
              platform: newPlatform,
              name: newName,
              ...(plan.containerPort !== undefined && { containerPort: plan.containerPort }),
              ...(newSensitive.size > 0 && { sensitiveEnvKeys: newSensitive }),
            });
            livePlatform = newPlatform;
            stopLogs = streamLogs(containerId);
            containerHostPort = newPort;
            await waitReady(newPort);
            server?.setContainerPort(newPort);
            logger.info(
              `Reload: rebuilt the agent container; serve re-pointed to port ${newPort}.`
            );
          }
          currentAssetHash = nextAssetHash;
          logger.info('Reload complete.');
        } catch (err) {
          logger.error(
            `Reload failed: ${err instanceof Error ? err.message : String(err)}. ` +
              `The serve stays up; edit + save again to retry.`
          );
        }
      },
      onError: (err) =>
        logger.error(`Reload failed: ${err instanceof Error ? err.message : String(err)}.`),
    });
    const queue = reloadQueue;
    watcher = createFileWatcher({
      paths: [watchRoot],
      ignored,
      shouldTrigger,
      onChange: (changedPaths) => queue.schedule(changedPaths),
    });
  }

  await new Promise<never>(() => undefined);
}

export interface CreateLocalStartAgentCoreCommandOptions {
  extraStateProviders?: ExtraStateProviders;
  synthesizer?: CdkAppSynthesizer;
  embedConfig?: CdkLocalEmbedConfig;
}

export function createLocalStartAgentCoreCommand(
  opts: CreateLocalStartAgentCoreCommandOptions = {}
): Command {
  setEmbedConfig(opts.embedConfig);
  const cmd = new Command('start-agentcore')
    .description(
      "Serve a Bedrock AgentCore Runtime's contract locally against a warm container. Boots the " +
        'AWS::BedrockAgentCore::Runtime container ONCE (same image / env / credential resolution as ' +
        'invoke-agentcore) and keeps it warm, so a client can hit it repeatedly. HTTP / AGUI runtimes ' +
        'serve POST /invocations + GET /ping plus the bidirectional /ws endpoint behind a host bridge ' +
        '(injects the AgentCore session-id, and Authorization under a customJwtAuthorizer, so a ' +
        'header-less client like a browser can connect); MCP runtimes serve POST /mcp, A2A POST /. ' +
        'Target accepts a CDK display path (MyStack/MyAgent) or stack-qualified logical ID; ' +
        'single-stack apps may omit the prefix. Omit <target> in a TTY to pick from a list. Runs ' +
        'until ^C.'
    )
    .argument(
      '[target]',
      'CDK display path or stack-qualified logical ID of the AgentCore Runtime to serve (omit to pick interactively in a TTY)'
    )
    .action(
      withErrorHandling(async (target: string | undefined, options: LocalStartAgentCoreOptions) => {
        await localStartAgentCoreCommand(
          target,
          options,
          opts.extraStateProviders,
          opts.synthesizer
        );
      })
    );

  addStartAgentCoreSpecificOptions(cmd);
  [...commonOptions(), ...appOptions(), ...contextOptions].forEach((opt) => cmd.addOption(opt));
  cmd.addOption(regionOption);
  return cmd;
}

export function addStartAgentCoreSpecificOptions(cmd: Command): Command {
  addAwsEndpointOptions(cmd);
  return cmd
    .addOption(
      new Option(
        '--port <n>',
        'Serve bind port the client connects to (HTTP contract + /ws on the same port). Default 0 (OS-assigned).'
      )
        .default(0)
        .argParser(parsePort)
    )
    .addOption(
      new Option('--host <ip>', 'Serve bind host. Default 127.0.0.1.').default('127.0.0.1')
    )
    .addOption(
      new Option(
        '--session-id <id>',
        'Pin one AgentCore runtime session id header value for every forwarded request / /ws ' +
          'connection (default: a fresh random UUID each, so each is its own session).'
      )
    )
    .addOption(
      new Option(
        '--bearer-token <jwt>',
        'Bearer JWT to present when the runtime declares a customJwtAuthorizer. Verified against ' +
          "the runtime's OIDC discovery URL before the container starts, then injected as " +
          'Authorization: Bearer <jwt> on every forwarded request and the container /ws upgrade.'
      )
    )
    .addOption(
      new Option(
        '--no-verify-auth',
        'Skip inbound auth verification: the JWT check of a runtime declaring a ' +
          'customJwtAuthorizer, or the SigV4 check of one that declares none (local-dev escape ' +
          'hatch). A --bearer-token, if given, is still forwarded.'
      )
    )
    .addOption(
      new Option(
        '--sigv4',
        'Sign each forwarded request with AWS SigV4 (service bedrock-agentcore) when the runtime ' +
          'declares NO customJwtAuthorizer, so the warm container sees the same Authorization / ' +
          'X-Amz-* headers the cloud receives. Mutually exclusive with --bearer-token; ignored ' +
          '(with a warning) when a customJwtAuthorizer is declared.'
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
        '--platform <platform>',
        'docker --platform for the agent container (linux/amd64 or linux/arm64). Default: from the ' +
          "runtime's CpuConfigurations Architecture (X86_64 -> linux/amd64; ARM64, absent or " +
          'not a literal -> linux/arm64). Used for both the image build and docker run.'
      ).choices(['linux/amd64', 'linux/arm64'])
    )
    .addOption(
      new Option(
        '--watch',
        'Re-synth + reload the warm container in place on a CDK source change, keeping the serve up. ' +
          'A per-firing classifier picks rebuild (boot a fresh container, re-point the serve) vs ' +
          'soft-reload (docker cp + docker restart the same container) — the same pattern as ' +
          'start-service / invoke-agentcore --ws --watch.'
      )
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
        'Host IP used to bind the agent container port. Must be a numeric IP. Defaults to 127.0.0.1.'
      ).default('127.0.0.1')
    )
    .addOption(
      new Option(
        '--timeout <ms>',
        'Maximum time in milliseconds to wait for the container to become ready (the GET /ping readiness deadline). Default 120000.'
      )
        .default(120000)
        .argParser(parseTimeoutMs)
    )
    .addOption(
      new Option(
        '--assume-role [arn]',
        "Assume the runtime's execution role and forward STS-issued temp credentials to the container. " +
          '(1) `--assume-role <arn>` assumes the explicit ARN; ' +
          "(2) `--assume-role` (bare) uses the runtime's literal RoleArn; " +
          '(3) `--no-assume-role` opts out. Off by default.'
      )
    )
    .addOption(emulateRoleViaOption('--assume-role'))
    .addOption(
      new Option(
        '--ecr-role-arn <arn>',
        'Role ARN to assume before authenticating against ECR for cross-account / centralized registries.'
      )
    )
    .addOption(
      new Option(
        '--from-cfn-stack [cfn-stack-name]',
        'Read a deployed CloudFormation stack and substitute Ref / Fn::ImportValue in env vars / image ' +
          'URIs with the deployed physical IDs / exports. Bare form uses the resolved stack name.'
      )
    )
    .addOption(
      new Option(
        '--stack-region <region>',
        'Region of the state record to read. Used with --from-cfn-stack as the CFn client region.'
      )
    );
}

/**
 * A runtime without a `customJwtAuthorizer` authenticates inbound requests with IAM (SigV4), so
 * the serve verifies them unless `--no-verify-auth` is given.
 */
export function planInboundSigV4Gate(
  resolved: { jwtAuthorizer?: unknown; stack: { region?: string | undefined } },
  options: { verifyAuth?: boolean; region?: string }
): { region?: string } | undefined {
  if (resolved.jwtAuthorizer || options.verifyAuth === false) return undefined;
  const region = firstUsableRegion(resolved.stack.region, options.region);
  return region !== undefined ? { region } : {};
}

/**
 * The agent container publishes its port on `--container-host`; anywhere but loopback that port
 * answers without the inbound auth check this serve applies, so refuse rather than expose it.
 */
export function assertContainerHostKeepsAuth(containerHost: string, inboundChecked: boolean): void {
  if (!inboundChecked || isLoopbackHostname(containerHost)) return;
  throw new CdkLocalError(
    `--container-host ${displayIdent(containerHost)} is not a loopback address: the agent ` +
      `container's published port would answer there without the inbound auth check this serve ` +
      `applies. Use a loopback --container-host, or pass --no-verify-auth to serve the runtime ` +
      `without the check.`,
    'LOCAL_START_AGENTCORE_CONTAINER_HOST_EXPOSED'
  );
}

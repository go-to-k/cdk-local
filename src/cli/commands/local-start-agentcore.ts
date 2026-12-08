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
  startAgentCoreHttpServer,
  type AgentCoreServeRoute,
  type AgentCoreServeSignRequest,
  type RunningAgentCoreHttpServer,
} from '../../local/agentcore-http-server.js';
import { selectServeInboundAuth } from '../../local/agentcore-serve-auth.js';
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

/**
 * Options for `cdkl start-agentcore`. A superset of the single-shot
 * `invoke-agentcore` options (so the shared boot / env / auth / image helpers
 * can be reused verbatim) plus the serve bind controls. The invoke-only fields
 * (`--ws` / `--event` / `--event-stdin`) are absent — this command never
 * single-shots; it keeps the container warm and serves its contract. `--sigv4`
 * IS accepted (issue #454): it signs each forwarded request, the serve
 * counterpart of invoke's single-shot signing.
 */
interface LocalStartAgentCoreOptions extends LocalInvokeAgentCoreOptions {
  /** Serve bind port (`--port`, default 0 = OS-assigned). */
  port: number;
  /** Serve bind host (`--host`, default 127.0.0.1). */
  host: string;
}

/**
 * Parser for `--port <n>`. Accepts 0 (OS-assigned) through 65535.
 */
function parsePort(raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    throw new InvalidArgumentError(`--port must be an integer 0-65535, got '${raw}'.`);
  }
  return n;
}

/**
 * How `cdkl start-agentcore` serves a warm container for a given runtime
 * protocol. The HTTP serve proxy is protocol-agnostic — only the published
 * container port, the routing table, the `/ws`-attach decision, and the
 * readiness probe differ per protocol. Exported so a unit test can lock the
 * per-protocol mapping without the Docker pipeline.
 */
export interface AgentCoreServePlan {
  /**
   * Container port the host port maps to (`runDetached.containerPort`), or
   * `undefined` to use the default 8080 (HTTP / AGUI).
   */
  containerPort: number | undefined;
  /** Human label for the boot log (`<port>` or `<port><path>`). */
  containerPortLabel: string;
  /** `{method, path}` pairs the serve forwards to the warm container. */
  routes: AgentCoreServeRoute[];
  /** Whether to attach the `/ws` bridge (HTTP / AGUI only). */
  attachWs: boolean;
  /**
   * Path for the post-boot HTTP readiness probe (MCP / A2A, which have no
   * `GET /ping`), or `undefined` to use the `GET /ping` wait (HTTP / AGUI).
   */
  readyPath: string | undefined;
}

/**
 * Map a resolved runtime's protocol to its warm-serve plan. All four protocols
 * are served (issue #454): HTTP / AGUI on 8080 (`POST /invocations` + `GET
 * /ping` + the `/ws` bridge), MCP on 8000 (`POST /mcp`), A2A on 9000
 * (`POST /`). MCP / A2A are pure request/response pass-through with no `/ws`.
 */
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
  // HTTP / AGUI: 8080, the default routes (POST /invocations + GET /ping) +
  // the /ws bridge, GET /ping readiness.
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

/**
 * `cdkl start-agentcore <target>` — boot a Bedrock AgentCore Runtime container
 * locally ONCE, keep it warm, and serve its native contract on one host port
 * until SIGINT / SIGTERM, so a client can hit the agent repeatedly against the
 * SAME warm container (issue #454).
 *
 * All four protocols are served (the proxy is protocol-agnostic; only the
 * routing + readiness differ per {@link resolveAgentCoreServePlan}):
 *  - HTTP / AGUI (8080): `POST /invocations` + `GET /ping`, plus the
 *    bidirectional `/ws` endpoint behind a host bridge. The `/ws` upgrade
 *    requires the session-id (and, under a `customJwtAuthorizer`,
 *    `Authorization`) header a browser `WebSocket` cannot set, so the bridge
 *    accepts a header-less client and injects those headers on the container
 *    leg.
 *  - MCP (8000): `POST /mcp`. A2A (9000): `POST /`. No `/ws` — pure
 *    request/response pass-through (the client drives the handshake).
 *
 * The container is booted once via the SAME image / env / auth resolution as
 * `cdkl invoke-agentcore`; the process then blocks until SIGINT / SIGTERM,
 * tearing down the serve and the container.
 */
async function localStartAgentCoreCommand(
  target: string | undefined,
  options: LocalStartAgentCoreOptions,
  extraStateProviders: ExtraStateProviders | undefined,
  hostSynthesizer?: CdkAppSynthesizer
): Promise<void> {
  // #972: the shutdown handlers are armed before synth, so a boot step can
  // fail while a signal's teardown is still running (a ^C reaches the synth /
  // build child too). Join that teardown before the error exits the process,
  // or the exit cuts it short; a boot failure with no signal tears down too.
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
      // A signal's shutdown owns the exit (130 / 143): never race it with
      // this error's exit 1.
      if (boot.signalled()) await new Promise<never>(() => undefined);
      // An embedding host keeps running after a failed boot: leave no
      // listener behind (the CLI exits anyway).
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
  // Serializes + coalesces --watch reload firings (#882); teardown cancels the
  // pending one and waits for the in-flight one, so its container becomes the
  // one teardown removes instead of racing teardown to leave an orphan behind.
  let reloadQueue: ReloadQueue | undefined;
  let shuttingDown = false;
  let tornDown = false;

  // #972: the boot `docker run` in flight when a signal lands (its id is not
  // known yet) and a refusal of a boot run after the teardown began. A
  // `--watch` reload's run is covered by `stopWatchReloads`, which waits for it.
  const startGuard = createContainerStartGuard({
    cancelledCode: 'LOCAL_START_AGENTCORE_CANCELLED',
  });

  // Memoized: a boot failure racing a signal awaits the SAME teardown instead
  // of returning early while the first one is still removing the container.
  let teardownPromise: Promise<void> | undefined;
  const teardown = (): Promise<void> => (teardownPromise ??= doTeardown());
  const doTeardown = async (): Promise<void> => {
    tornDown = true;
    // Before the first await: no boot run may start once this has looked.
    const pendingContainer = startGuard.stop();
    // Close the watcher, drop the pending reload, and let the in-flight one
    // finish its current docker op (its internal tornDown checks stop it
    // proceeding to a fresh container), so `containerId` points at the live
    // container teardown removes.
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
        /* best-effort */
      }
    }
    if (profileCredsFile) {
      try {
        await profileCredsFile.dispose();
      } catch {
        /* best-effort */
      }
    }
  };

  // Wire the shutdown handlers NOW — before synth, the image build and the
  // `docker run` (#972) — so a SIGINT / SIGTERM arriving at any point of the
  // boot tears down whatever was already started instead of orphaning it (a
  // signal before anything exists still exits 130 / 143). `teardown` is
  // null-safe (the server may not exist yet) and memoized, so a boot-error
  // path and a racing signal share one teardown.
  // #882: a second signal waits for the teardown; a third force-exits (the
  // teardown now waits for an in-flight reload, which can be a slow build).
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
  // Before the state read, so a host refusal (a failed lookup) is not masked by a
  // state error; the resolver below normally lands on this same stack.
  if (candidate) checkSelectedStacks?.([candidate.stackName]);
  stateProvider = createLocalStateProvider(
    options,
    candidate?.stackName ?? '',
    await resolveCfnFallbackRegion(options, candidate?.region),
    extraStateProviders,
    // Mixed mode: names resolve by this runtime's own exceptions.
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

  // Protocol -> warm-serve plan (container port + routes + /ws-attach +
  // readiness). All four protocols are served (issue #454).
  const plan = resolveAgentCoreServePlan(resolved.protocol);

  // Inbound auth (issue #454). Unlike single-shot invoke-agentcore (which
  // validates the --bearer-token ONCE at boot), the warm serve verifies the
  // CALLER's token PER REQUEST against the customJwtAuthorizer (as the cloud
  // does). Resolve the strategy before any Docker work:
  //  - customJwtAuthorizer => a per-request authCheck gates each POST contract
  //    request (401 missing / 403 invalid); the --bearer-token (if any) is the
  //    default injected when the inbound request carries none.
  //  - else --sigv4 => resolve the SigV4 signing context (creds + region; same
  //    resolution as invoke-agentcore) and sign each forwarded POST.
  //  - else => forward the --bearer-token verbatim (pass-through), if given.
  // The conflict / region / creds checks live in resolveAgentCoreSigV4Context
  // (shared with invoke); it returns undefined when --sigv4 is off or an
  // authorizer is declared (the JWT path wins, warns).
  const sigv4Context = await resolveAgentCoreSigV4Context(
    options,
    resolved,
    loadedState,
    stateProvider
  );
  const authPlan = selectServeInboundAuth(resolved, options, sigv4Context !== undefined);
  if (authPlan.authCheck && resolved.jwtAuthorizer) {
    logger.info(
      `Inbound JWT: each request verified per-request against ${resolved.jwtAuthorizer.discoveryUrl}` +
        `${options.verifyAuth === false ? ' (verification DISABLED via --no-verify-auth)' : ''}.`
    );
  }

  // Resolve a fromS3 bundle's intrinsic bucket before the image step.
  await resolveFromS3BucketIntrinsic(resolved, stateProvider, loadedState, imageContext, options);

  // One platform for the image build AND `docker run` (#1037).
  const platform = resolveAgentCoreBootPlatform(options, resolved);
  // The platform of the LIVE container: a `--watch` soft reload keeps the
  // container, so a changed platform forces a rebuild instead (#1037).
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

  // Mutable: a `--watch` rebuild rotates the warm container to a NEW host port
  // (the signRequest closure + the reload watcher read this live).
  let containerHostPort = await pickFreePort();
  const containerHost = options.containerHost;
  // Stable `cdkl-`-prefixed name so the orphan sweep (`docker ps --filter
  // name=cdkl-`) used by `/cleanup` + `/run-integ` finds this long-lived
  // container if the process is killed before teardown.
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
        // MCP / A2A publish the host port to 8000 / 9000 (HTTP / AGUI -> 8080).
        ...(plan.containerPort !== undefined && { containerPort: plan.containerPort }),
        ...(sensitiveEnvKeys.size > 0 && { sensitiveEnvKeys }),
      }),
    containerName
  );
  stopLogs = streamLogs(containerId);

  // A failure in the post-boot setup (readiness wait or server bind) must stop
  // the booted container before rethrowing.
  try {
    // HTTP / AGUI wait on GET /ping; MCP / A2A (no /ping) wait on an HTTP
    // response to the protocol path.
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
    // --sigv4: sign each forwarded POST against the warm container's host:port
    // (built here, now that the port is known). Reuses the boot-resolved
    // credentials + region from resolveAgentCoreSigV4Context.
    const signRequest: AgentCoreServeSignRequest | undefined =
      authPlan.sign && sigv4Context
        ? async ({ method, path, body, sessionId }) => {
            const signed = await signAgentCoreInvocation({
              credentials: sigv4Context.credentials,
              region: sigv4Context.region,
              host: containerHost,
              port: containerHostPort,
              path,
              // Pass the raw Buffer (not a re-encoded string) so the signature
              // commits to the exact bytes the proxy forwards.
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
    });
  } catch (err) {
    await teardown();
    throw err;
  }

  // Ready lines. For HTTP / AGUI the warm container serves its HTTP contract
  // (POST /invocations + GET /ping) AND the /ws bridge on one port; the
  // `Server listening on ws://...` line is kept VERBATIM so studio's
  // serve-manager readyRe still captures the ws:// endpoint for its WebSocket
  // console, and the HTTP line points humans / curl at the request endpoints.
  // MCP / A2A have no /ws, so they print the http:// listen line + the protocol
  // contract path instead.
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

  // --watch (issue #454, slice 4b). Re-synth + reload the warm container in
  // place on a CDK source change, keeping the HOST serve UP — only the
  // container rotates (like start-service: the front-door stays, the replicas
  // roll). A per-firing classifier (shared with invoke-agentcore --ws --watch
  // + the ECS serves) picks rebuild vs soft-reload; a rebuild boots a fresh
  // container on a NEW port and re-points the serve via `server.setContainerPort`
  // (the proxy reads the port live per request, the /ws bridge per upgrade), a
  // soft-reload `docker cp` + `docker restart`s the SAME container (port
  // preserved). The forever-promise below is serve-level, so a per-container
  // teardown during reload never unblocks it.
  if (options.watch) {
    const cdkOutDir = options.output;
    const assetLoader = new AssetManifestLoader();
    // The CURRENTLY-RUNNING container's asset hash, captured at boot BEFORE any
    // reload re-synths over cdk.out. The classifier compares it against the
    // freshly-synthed hash to pick soft-reload (hash flipped: a real source
    // edit) vs rebuild (unchanged: a CDK construct / unrelated edit). It must be
    // captured here — deriving it at reload time would read the post-re-synth
    // manifest and always match the new hash (no flip ever detected). Updated
    // after each successful reload.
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
        // A reload firing queued before shutdown must not start fresh Docker
        // work — teardown awaits this chain, so bailing here keeps it from
        // booting an orphan container the shutdown can't see.
        if (tornDown || shuttingDown) return;
        // Re-synth + re-resolve the runtime FRESH (so the asset context reads
        // the NEW hash — the boot `resolved`'s containerUri / codeAssetHash is
        // stale after an edit, and with >1 docker asset the single-asset
        // fallback cannot save it). Then classify rebuild vs soft-reload by
        // comparing the boot/last-reloaded hash against the fresh one. A synth
        // / classify failure skips this change — a reload cannot proceed
        // without a fresh synth.
        let freshStacks: StackInfo[];
        let freshResolved: ReturnType<typeof resolveAgentCoreTarget>;
        let freshLoaded: Awaited<ReturnType<typeof buildAgentCoreImageContext>>['loaded'];
        let freshImageContext: Awaited<ReturnType<typeof buildAgentCoreImageContext>>['context'];
        let verdict: ReloadVerdict;
        // The freshly-synthed asset hash (carried out of the try so the
        // post-reload bookkeeping can advance `currentAssetHash`).
        let nextAssetHash = currentAssetHash;
        try {
          const synthRes = await synthesizer.synthesize(synthOpts);
          freshStacks = synthRes.stacks;
          // The served runtime's stack, before the state read below.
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

        // Shutdown may have raced the (slow) synth above — bail before any
        // container mutation so teardown's container removal is the last word.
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
            // Rebuild: tear down the OLD container, build + run a fresh one on
            // a NEW port (reusing the fresh resolution above — inbound auth is
            // NOT re-resolved; the bearer / discovery URL / sigv4 context is
            // stable across a source edit), and re-point the still-listening
            // serve at it.
            if (stopLogs) {
              try {
                stopLogs();
              } catch {
                /* best-effort */
              }
              stopLogs = undefined;
            }
            if (containerId) {
              await removeContainer(containerId);
              containerId = undefined;
            }
            // Re-resolved against the new synth: an edited Architecture is followed.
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
            // #882: shutdown raced the image build above — start no container
            // after it (teardown removes the one it knows about).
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
            // Re-point the live serve at the new container (proxy + /ws bridge
            // read the port live); the OLD container is already gone.
            server?.setContainerPort(newPort);
            logger.info(
              `Reload: rebuilt the agent container; serve re-pointed to port ${newPort}.`
            );
          }
          // The freshly-synthed asset is now the live one — the next edit
          // compares against its hash.
          currentAssetHash = nextAssetHash;
          logger.info('Reload complete.');
        } catch (err) {
          // A reload failure keeps the serve up against whatever container is
          // currently live (a soft-reload leaves the old one; a rebuild that
          // failed mid-flight may have torn it down — the next edit retries).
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

  // Block forever — signal handlers exit the process. Serve-level (NOT tied to
  // any per-container controller), so a reload's container teardown never
  // unblocks it and tears the serve down.
  await new Promise<never>(() => undefined);
}

export interface CreateLocalStartAgentCoreCommandOptions {
  extraStateProviders?: ExtraStateProviders;
  /** Synthesizes the CDK app in place of the built-in toolkit-lib one. */
  synthesizer?: CdkAppSynthesizer;
  /** Embed-time branding overrides for a host wrapping this factory. */
  embedConfig?: CdkLocalEmbedConfig;
}

/**
 * `cdkl start-agentcore <target>` — long-running warm serve for a Bedrock
 * AgentCore Runtime. Boots the container once and serves its native contract on
 * one host port: HTTP / AGUI get `POST /invocations` + `GET /ping` plus the
 * `/ws` bridge (which injects the session-id / Authorization upgrade headers a
 * browser `WebSocket` cannot set), MCP gets `POST /mcp`, A2A gets `POST /`. The
 * serve counterpart of the single-shot `cdkl invoke-agentcore`; the studio
 * `agentcore-ws` serve kind spawns this command.
 */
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

/**
 * Register the option block `cdkl start-agentcore` adds on top of the shared
 * common / app / context helpers. Shared with any host CLI (e.g. cdkd's
 * `local start-agentcore`) wrapping this factory, so adding or renaming a
 * `start-agentcore`-only flag here propagates without duplicate
 * `.addOption(...)` blocks. Chainable: returns `cmd`.
 */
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
        'Skip inbound JWT verification even when the runtime declares a customJwtAuthorizer ' +
          '(local-dev escape hatch). A --bearer-token, if given, is still forwarded.'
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

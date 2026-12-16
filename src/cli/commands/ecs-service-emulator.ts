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
  type AuthGuardStateContext,
  type FrontDoorAuthGuard,
} from '../../local/elb-front-door-resolver.js';
import { buildAuthCheck } from '../../local/front-door-auth.js';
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

/**
 * Neutral ECS-service emulator orchestration shared by `cdkl start-service`
 * (pure replica runner) and `cdkl start-alb` (ALB front-door entry). It synths,
 * lets a {@link EmulatorStrategy} pick targets and turn them into the concrete
 * set of {@link ServiceBoot}s (plus an optional {@link FrontDoorPlan}), then
 * boots every service replica pool (shared docker network + Cloud Map registry
 * + restart watcher) and, when a front-door plan is present, stands up ONE
 * host-side reverse proxy per listener port that path-routes across the
 * services it fronts.
 *
 * The front-door MECHANISM (generic "expose services' replicas on host ports
 * and path-route between them") lives here; the ALB-specific resolution (which
 * listener fronts which service on which path) lives entirely in the
 * `start-alb` command. `start-service` returns no front-door plan, so it never
 * touches the front-door path.
 */

/** Shared CLI option shape for both ECS-service commands. */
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
  /** See `local-run-task.ts` for the same flag's three-state grammar. */
  assumeTaskRole?: string | boolean;
  /**
   * Issue #249 / C6 — non-breaking cross-command alias of
   * {@link assumeTaskRole}. Same three-state grammar. When BOTH are
   * passed `--assume-role` wins. {@link resolveEcsAssumeRoleOption}
   * collapses the two into a single effective value and fires a
   * one-time deprecation warn when only the legacy
   * `--assume-task-role` is set.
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
   * Issue #249 / C8 — `--no-build` parity with `cdkl invoke`.
   * Commander maps `--no-build` to `build: boolean` (default `true`).
   * When the user passes `--no-build` the value flips to `false` and
   * the runner skips `docker build` on every CDK-asset container's
   * local-build path, requiring the deterministic tag to already be in
   * the local docker registry.
   */
  build: boolean;
  ecrRoleArn?: string;
  /** `--host-port <containerPort=hostPort>` overrides (start-service; repeatable). */
  hostPort?: string[];
  /** `--lb-port <listenerPort=hostPort>` front-door overrides (start-alb; repeatable). */
  lbPort?: string[];
  /**
   * `--assume-host <host>` / `--assume-host <listenerPort>=<host>` (start-alb;
   * repeatable): the Host every inbound request is evaluated and forwarded
   * with, for all listeners or one (go-to-k/cdk-local#862).
   */
  assumeHost?: string[];
  /**
   * Terminate TLS locally for HTTPS front-door listeners (start-alb).
   * Defaults to `false`: a cloud-HTTPS listener is served over plain HTTP
   * locally (with `X-Forwarded-Proto: https` preserved so the upstream app
   * still sees `https`). When `true` (or implied by `--tls-cert` /
   * `--tls-key`), the listener terminates TLS using the supplied PEM pair
   * or an auto-generated self-signed cert.
   */
  tls?: boolean;
  /**
   * Path to a PEM-encoded server cert for HTTPS front-door listeners
   * (start-alb). Must be set together with `--tls-key`. Implies
   * {@link tls}. Absent (with `--tls` alone) = auto-generated self-signed
   * cert cached under `$XDG_CACHE_HOME/cdk-local/alb-https/`.
   */
  tlsCert?: string;
  /**
   * Path to a PEM-encoded server private key for HTTPS front-door listeners
   * (start-alb). Must be set together with `--tls-cert`. Implies
   * {@link tls}.
   */
  tlsKey?: string;
  /**
   * Local enforcement of authenticate-* guards (start-alb only). Defaults to
   * `true`; `--no-verify-auth` flips it to `false` (Commander convention)
   * which makes every request pass the guard. Useful for local dev that does
   * not want to mint a Bearer token.
   */
  verifyAuth?: boolean;
  /**
   * Default Bearer JWT injected as `Authorization: Bearer <jwt>` when the
   * inbound request has none (start-alb only). Verified against the same
   * JWKS / OIDC discovery URL the deployed ALB would.
   */
  bearerToken?: string;
  platform?: string;
  /** Cap on local replica count regardless of template `DesiredCount`. */
  maxTasks: number;
  /** Restart-on-exit policy: 'on-failure' (default), 'always', or 'none'. */
  restartPolicy: 'on-failure' | 'always' | 'none';
  /**
   * Issue #606: alternative state source. Reads physical IDs from a
   * deployed CloudFormation stack via `ListStackResources`.
   */
  fromCfnStack?: string | boolean;
  stackRegion?: string;
  /**
   * Issue #214 — `cdkl start-service --watch` (Phase 1 + Phase 2) and
   * `cdkl start-alb --watch` (Phase 3). Re-synth and per-replica roll
   * each booted ECS service when the CDK app source changes (shadow
   * boot under bumped generation suffix → TCP-ready probe → atomic
   * Cloud Map + front-door pool registration swap → retire old
   * container, sequenced one replica at a time so peer services + the
   * ALB front-door's continuous request stream see zero connection
   * refusals across the reload). Wired per command via
   * `addStartServiceSpecificOptions` / `addAlbSpecificOptions`; each
   * strategy decides whether to honor it via `supportsWatch`.
   */
  watch?: boolean;
  /**
   * Issue #227 — stream each replica's container stdout / stderr to the
   * host terminal with a `[svc=<serviceName> r=<i> c=<container>] ` prefix
   * (matching `cdkl run-task`'s log surface). Defaults to `true`;
   * `--no-logs` flips it to `false` for runs whose multi-replica /
   * multi-service interleaved log volume makes the foreground
   * unreadable. `docker logs -f <id>` in a separate terminal stays
   * available either way.
   *
   * Commander's `--no-logs` form populates `logs: false` (the negation
   * convention). When neither flag is supplied, `logs` is `undefined` →
   * the emulator treats this as opt-in default-on for parity with
   * `cdkl run-task`.
   */
  logs?: boolean;
  /**
   * Issue #238 — `--image-override <service>=<dockerfile>` or
   * `<dockerfile>` (picker form), repeatable. Maps a pinned-image
   * service target to a local Dockerfile build so iteration on local
   * source still works under `--from-cfn-stack` against a
   * `ContainerImage.fromEcrRepository(...)` service. Picker-form
   * paths fire a multi-select against the still-uncovered pinned
   * targets at boot. Explicit + picker forms mix freely in one
   * invocation.
   */
  imageOverride?: string[];
  /**
   * Issue #238 / #240 — `--image-build-arg KEY=VAL` (global) or
   * `<svc>:KEY=VAL` (per-service, issue #240), repeatable. Global
   * applies to every overridden target's `docker build --build-arg`;
   * per-service overrides the global per-key on the named target.
   */
  imageBuildArg?: string[];
  /**
   * Issue #238 / #240 — `--image-build-secret id=src` (global) or
   * `<svc>:id=src` (per-service, issue #240), repeatable. Global
   * forwards to `docker build --secret id=<id>,src=<src>` for every
   * overridden target; per-service overrides the global per-id on
   * the named target so a monorepo can mount different `npmrc`
   * tokens per service Dockerfile.
   */
  imageBuildSecret?: string[];
  /**
   * Issue #238 / #240 — `--image-target <stage>` (global) or
   * `<svc>=<stage>` (per-service, issue #240). Repeatable now that
   * per-service variants exist (each occurrence may be a different
   * shape). Forwarded to `docker build --target=<stage>` for every
   * overridden target (or the named one when the per-service form
   * is used).
   */
  imageTarget?: string[];
  /**
   * Issue #847 — `--image-context <dir>` (global) or `<svc>=<dir>`
   * (per-service), repeatable. The `docker build` context for an overridden
   * target whose Dockerfile lives below it (a monorepo); the default stays
   * the Dockerfile's parent directory.
   */
  imageContext?: string[];
  /**
   * Issue #238 — `--no-interactive-overrides`. Suppresses the boot
   * prompt + the picker-form prompt; the override map is whatever
   * the explicit `--image-override <svc>=<dockerfile>` flags resolve
   * to. Commander's `--no-...` negation form: undefined when not
   * supplied; the engine treats `interactiveOverrides === false` as
   * "suppress every prompt".
   */
  interactiveOverrides?: boolean;
  /**
   * Issue #238 — `--strict-overrides`. After the override engine
   * resolves, if any pinned target remains uncovered, the emulator
   * fails fast with a {@link LocalStartServiceError} naming the
   * still-uncovered targets. Default off: warn-and-run.
   */
  strictOverrides?: boolean;
  /**
   * Issue #265 — `--shadow-ready-timeout <ms>`. Per-invocation
   * override of the shadow-replica TCP-ready probe budget used by
   * the `--watch` rolling primitive. Resolved precedence: flag wins
   * over the `${envPrefix}_SHADOW_READY_TIMEOUT_MS` env var, env wins
   * over the {@link DEFAULT_SHADOW_READY_TIMEOUT_MS} default (60s).
   * Positive integer milliseconds; the CLI parser rejects 0 / negative /
   * non-integer values up-front.
   */
  shadowReadyTimeout?: number;
  /** Host-injected extra state-source flag fields. */
  [key: string]: unknown;
}

/** One ECS service to boot. Front-door wiring lives in the {@link FrontDoorPlan}. */
export interface ServiceBoot {
  /** Service target string (`Stack:LogicalId` or `Stack/Path`). */
  target: string;
}

/**
 * The backing target one weighted forward target routes to: either an ECS
 * service (round-robin a replica pool) or a Lambda function (invoke locally per
 * request, #123). A single weighted forward may mix both.
 */
export type PlannedForwardTarget = PlannedEcsForwardTarget | PlannedLambdaForwardTarget;

/** The backing (service target, container) an ECS weighted forward target routes to. */
export interface PlannedEcsForwardTarget {
  kind: 'ecs';
  /** Service target string (`Stack:LogicalId`) whose replica pool serves this. */
  serviceTarget: string;
  /** Container the listener forwards to. */
  targetContainerName: string;
  /** Container port the target group targets. */
  targetContainerPort: number;
  /** Forward weight for weighted routing (single-target forward = 1). */
  weight: number;
}

/** A Lambda weighted forward target (#123): a resolved function invoked locally per request. */
export interface PlannedLambdaForwardTarget {
  kind: 'lambda';
  /** The resolved Lambda the front-door boots + invokes. */
  lambda: ResolvedLambda;
  /** Target-group ARN-or-id surfaced under the event's `requestContext.elb`. */
  targetGroupArn: string;
  /** Whether the TG has `lambda.multi_value_headers.enabled=true`. */
  multiValueHeaders: boolean;
  /** Forward weight for weighted routing (single-target forward = 1). */
  weight: number;
}

/** A planned forward action: one or more weighted backing targets (ECS and/or Lambda). */
export interface PlannedForwardAction {
  kind: 'forward';
  targets: PlannedForwardTarget[];
}

/** A planned redirect action (no backing pool). */
export interface PlannedRedirectAction {
  kind: 'redirect';
  statusCode: 301 | 302;
  protocol?: string;
  host?: string;
  port?: string;
  path?: string;
  query?: string;
}

/** A planned fixed-response action (no backing pool). */
export interface PlannedFixedResponseAction {
  kind: 'fixed-response';
  statusCode: number;
  contentType?: string;
  messageBody?: string;
}

/** Any planned listener / rule action (the strategy-side mirror of the front-door's RouteAction). */
export type PlannedAction =
  | PlannedForwardAction
  | PlannedRedirectAction
  | PlannedFixedResponseAction;

/** One host front-door listener: a bound host port + its routing table. */
export interface PlannedFrontDoorListener {
  /** ALB listener port (for the `X-Forwarded-Port` header / logs). */
  listenerPort: number;
  /** Host port to bind (the listener port, or its `--lb-port` override). */
  hostPort: number;
  /** Listener protocol (`HTTP` or `HTTPS`); drives TLS termination + X-Forwarded-Proto. */
  protocol: 'HTTP' | 'HTTPS';
  /** Default action (absent for a rules-only listener -> 404 on miss). */
  defaultAction?: PlannedAction;
  /** Default action's authenticate-* guard (set when DefaultActions[] wrapped one). */
  defaultAuthGuard?: FrontDoorAuthGuard;
  /**
   * `--assume-host` value for this listener: the Host its rules see and the
   * upstream receives for every request (go-to-k/cdk-local#862). Absent = the
   * request's own Host.
   */
  assumeHost?: string;
  /** Rules, evaluated by priority (lower first); each carries up to all six ALB condition fields. */
  rules: Array<{
    priority: number;
    pathPatterns: string[];
    hostPatterns: string[];
    httpHeaderConditions: AlbHttpHeaderCondition[];
    httpRequestMethods: string[];
    queryStringConditions: AlbQueryStringCondition[];
    sourceIpCidrs: string[];
    action: PlannedAction;
    /** authenticate-* guard wrapping the action (set when Actions[] declared one). */
    authGuard?: FrontDoorAuthGuard;
  }>;
}

/** The full set of host front-doors to stand up for one emulator invocation. */
export interface FrontDoorPlan {
  listeners: PlannedFrontDoorListener[];
}

/** Mutable front-door pool list for a single service's runner (one entry per (container, port)). */
type FrontDoorServicePools = Array<{
  pool: FrontDoorEndpointPool;
  targetContainerName: string;
  targetContainerPort: number;
}>;

/**
 * Per-command behavior the neutral orchestration delegates to: how to pick
 * targets when none are passed, how to turn chosen targets into concrete
 * service boots (+ an optional front-door plan + warnings), and the `--lb-port`
 * host-port remap.
 */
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
  /**
   * When true, the service resolver does not emit the `LoadBalancers but
   * no local listener` hint for booted services. `start-alb` sets this:
   * by construction every service booted under it is fronted by the
   * local front-door, so the hint is misleading. `start-service` leaves
   * it falsy.
   */
  suppressLoadBalancerWarning?: boolean;
  /**
   * Issue #214 (Phase 1 + Phase 2 + Phase 3) — opt this strategy into
   * the emulator's `--watch` reload pathway. Both `serviceStrategy()`
   * (start-service) and `albStrategy()` (start-alb) set this true; a
   * source change triggers the same per-replica rolling primitive
   * (`rollServiceReplica`) for every booted ECS service. The ALB
   * front-door pool already swaps atomically as part of that primitive
   * — its `register` / `unregister` are single-assignment Map mutations
   * and `next()` reads happen on a single JS thread, so a continuous
   * external request stream against the listener port never observes
   * a partial swap. The gate is kept as a strategy field rather than a
   * runtime guard so a future strategy added through the engine (host
   * CLIs that wrap `runEcsServiceEmulator`) does not get watch implicitly.
   */
  supportsWatch?: boolean;
}

/**
 * Long-running ECS-service emulator. Synths the app, resolves the strategy's
 * targets into service boots, boots every replica pool (with optional
 * front-door), and blocks until `^C`. Idempotent single-flight cleanup tears
 * down every replica + front-door server + the shared network + sidecar.
 */
export async function runEcsServiceEmulator(
  targets: string[],
  options: EcsServiceEmulatorOptions,
  strategy: EmulatorStrategy,
  extraStateProviders: ExtraStateProviders | undefined,
  hostSynthesizer?: CdkAppSynthesizer
): Promise<void> {
  const logger = getLogger();
  if (options.verbose) logger.setLevel('debug');

  // Commander resolves `--no-pull` to `options.pull = false` (the default is
  // true). Compute the "should we skip docker pull?" flag once here.
  const skipPull = options.pull === false;

  // Issue #265 — resolve `--shadow-ready-timeout` / `${envPrefix}_SHADOW_READY_TIMEOUT_MS`
  // / default precedence ONCE at boot and stamp it onto the runner's
  // module-level state. The runner's rolling + soft-reload pathways
  // read `shadowReadyTimeoutMs` (set by `setShadowReadyTimeoutMs`)
  // on every probe, so a per-invocation value sticks for the entire
  // session. Done BEFORE any docker / synth budget so an invalid env
  // value surfaces its warn early.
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
  // Host-side ALB front-door servers (one per listener port), shared across the
  // services they front. Created once before the boot loop; torn down after all
  // replicas are down so no request is forwarded to a vanished container.
  let frontDoorServers: StartedFrontDoorServer[] = [];
  // Per-service-target front-door pools to thread into each runner.
  let frontDoorByService = new Map<string, FrontDoorServicePools>();
  // Long-lived Lambda-target containers behind the front-door (#123). Torn
  // down alongside the front-door servers so no request is dispatched to a
  // vanished container.
  let frontDoorLambdaRunners: FrontDoorLambdaRunner[] = [];
  // Phase 1 of issue #214 — `cdkl start-service --watch` file watcher + the
  // queue that serializes (and, since #882, coalesces) reload events. Set when
  // the watcher is wired (only when `options.watch && strategy.supportsWatch`);
  // the cleanup path closes the watcher, cancels the pending reload and waits
  // only for the in-flight one before tearing down services, so a reload never
  // races shutdown and a busy watched tree cannot keep the shutdown waiting.
  let watcher: FileWatcher | undefined;
  let reloadQueue: ReloadQueue | undefined;
  // #973: the shared network (and its metadata sidecar) while
  // `createSharedSvcNetwork` is in flight, so a signal then removes it too.
  let sharedNetworkPending: Promise<TaskNetwork | undefined> | undefined;
  // A signal's shutdown owns the exit (130 / 143); see the `finally` below.
  let signalled = false;
  // #973: set synchronously when the cleanup begins. The boot carries on
  // beside a signal's cleanup, so it checks this before each step that would
  // start something the cleanup may already have looked past.
  let stopping = false;
  const throwIfStopping = (): void => {
    if (stopping) throw new LocalStartServiceError('Shutting down: the boot is not continued.');
  };

  const cleanup = singleFlight(
    async (): Promise<void> => {
      stopping = true;
      // Phase 1 of issue #214 / #882 — close the watcher so no new reload is
      // queued after shutdown started, cancel the pending reload (pre-#882 the
      // cleanup awaited every queued firing, so a busy watched tree kept the
      // shutdown booting shadow generations for minutes), then wait for the
      // in-flight reload so cleanup doesn't race a partial replica swap. The
      // in-flight reload sees its aborted signal and stops at its next step.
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
            // SIGINT-during-bootOneTarget early-failure path.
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
      // Close the front-door servers AFTER every replica is down so no in-flight
      // request is forwarded to a torn-down container. Idempotent.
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
      // Stop the Lambda-target containers AFTER the front-door servers are
      // closed so no in-flight request lands on a torn-down RIE container.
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
    // #973: armed before synth and the first container (the shared network's
    // sidecar, the ALB Lambda targets), so a signal at any point of the boot
    // removes what was already started; one before anything exists still
    // exits 130 / 143. #882: a second ^C no longer skips the cleanup (it used to force-exit and
    // leave the replicas, the sidecar and the network behind); a third does.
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
    // A front-door whose listeners forward ONLY to Lambda targets (#123) has no
    // ECS service to boot; it is still runnable (the Lambda containers live
    // behind the front-door). Only error when there is nothing to run at all.
    const hasFrontDoorListeners = !!frontDoor && frontDoor.listeners.length > 0;
    if (boots.length === 0 && !hasFrontDoorListeners) {
      throw new LocalStartServiceError(
        `No runnable target resolved from ${resolvedTargets.join(', ')}.`
      );
    }

    // Issue #606: reject explicit `--from-cfn-stack <name>` when multiple
    // services are booted in one invocation.
    rejectExplicitCfnStackWithMultipleStacks(options, boots.length);
    // #1004: an authenticate-* guard whose config is an intrinsic resolves
    // from the deployed state before the front-door is built. Once per boot:
    // `--watch` does not rebuild the front-door. Under --no-verify-auth the
    // guards are disabled, so there is nothing to resolve (and nothing to
    // warn about).
    const resolvedFrontDoor =
      frontDoor && options.verifyAuth !== false
        ? await resolveFrontDoorPlanAuthGuards(frontDoor, stacks, options, extraStateProviders)
        : frontDoor;
    perTarget = boots.map((boot) => ({ boot, runState: createServiceRunState() }));

    // Issue #238 — resolve `--image-override` (+ the boot prompt for
    // any still-uncovered pinned target in a TTY) BEFORE the boot loop
    // so docker build budget for the override is spent up-front, and
    // the boot path can inject the locally-built tag into the runner.
    // Walks four stages:
    //   1. Peek every target's resolved image to identify pinned ones
    //      (representative essential container — same anchor the
    //      boot WARN + reload-skip use).
    //   2. Parse `--image-override` / `--image-build-arg` /
    //      `--image-build-secret` / `--image-target` flag values.
    //   3. Resolve explicit + picker-form mappings + boot prompt
    //      against the pinned target set.
    //   4. Build every covered Dockerfile via `docker build` and
    //      record the resulting local-only tags.
    // Throws on a malformed flag / missing Dockerfile / build failure
    // — the emulator's outer try/finally tears down what was set up.
    // Stages 1-3 (`selectImageOverrides`) run HERE, before the shared sidecar
    // credentials, the shared network and the front-door
    // (go-to-k/cdk-local#1065): they need none of them, and they are where a
    // service image nothing covers is refused, so a refused run creates
    // nothing first. Stage 4 (`buildImageOverrides`) runs after the front-door,
    // just before the boot loop.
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
    // A task role puts the shared network on 169.254.170.0/24, the only
    // place SDKs read task-role credentials from (issue #854). Its sidecar
    // starts with NO credentials — not even `--profile`'s, which no
    // container under a task role needs — and is restarted with the
    // assumed role's credentials when the first service resolves its role
    // (`serveTaskRoleFromSharedSidecar`). The `--profile` credentials are
    // then not resolved at all, so they never reach the sidecar or the
    // on-disk profile file either.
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

    // Stand up the host front-door(s) BEFORE booting replicas: the pools start
    // empty (so the proxy answers 503 until replicas register) and a host-port
    // bind failure should surface before any docker budget is spent. No-op when
    // the strategy returned no plan (start-service / pure compute).
    if (resolvedFrontDoor && resolvedFrontDoor.listeners.length > 0) {
      // #973: each Lambda-target runner joins the cleanup as soon as it
      // exists, so a signal while `buildFrontDoor` boots them stops them too.
      const built = await buildFrontDoor(
        resolvedFrontDoor,
        options,
        logger,
        extraStateProviders,
        (r) => {
          frontDoorLambdaRunners.push(r);
          // The cleanup may already be past its runner step: stopped now, the
          // runner refuses its `start()`.
          if (stopping) void r.stop().catch(() => undefined);
        }
      );
      frontDoorServers = built.servers;
      frontDoorByService = built.frontDoorByService;
    }

    // The override builds (#238 stage 4) run here, after the shared
    // credentials, network and front-door: a host-port bind or credential
    // failure still surfaces before any docker build budget is spent.
    throwIfStopping();
    const { tags: imageOverrideTags, overrides: imageOverrideMap } =
      await buildImageOverrides(imageOverrideSelection);
    throwIfStopping();

    // Boot every target SEQUENTIALLY so a first-target failure surfaces before
    // we burn docker budget on the rest.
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
      // Lambda-target-only front-door (#123): no ECS replicas, just the
      // Lambda container(s) behind the front-door.
      logger.info(
        `Service(s) running: ${frontDoorLambdaRunners.length} Lambda target(s) behind the ALB front-door.`
      );
    }
    // Issue #234 (broadened by #238) — warn per booted target whose
    // representative container image is NOT a local CDK docker-image
    // asset AND was NOT covered by `--image-override`. Such targets
    // resolve to a deployed-registry pin (ECR via `--from-cfn-stack`
    // against `ContainerImage.fromEcrRepository(...)`, or a public-
    // registry pin like `ContainerImage.fromRegistry(...)`). The
    // rolling primitive would re-pull byte-identical content on each
    // save and report `Reload complete.` even though nothing in the
    // running container changed — a silent no-op disguised as success.
    // Warn UP-FRONT (per target) so the user knows local source edits
    // will not take effect before they spend time saving files. The
    // reload pathway also skips the no-op roll (see `reloadAllServices`);
    // this boot-time warn is the proactive half.
    //
    // #238 broadens the WARN to fire on ANY cold start (not gated on
    // `--watch`). Even without `--watch`, the user has signalled they
    // want to run this service locally; surfacing "running image is
    // pinned to a deployed registry" up-front is the right hint
    // regardless of whether they'd save a file later. The watch
    // wiring stays gated separately (the watcher only fires under
    // `--watch && supportsWatch`).
    // Issue #242 / N1 — derive the pinned set through `listPinnedTargets`
    // so the WARN loop walks the same one-shot helper the override
    // engine's pre-boot resolution consumed. Source-only iteration of
    // `perTarget` here is unchanged; the per-target isLocalCdkAsset +
    // describePinnedImageUri pair is now collapsed into one helper call.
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

    // Issue #238 — `--strict-overrides` fail-fast guard. After the
    // override engine has resolved + built every covered Dockerfile,
    // if any pinned target remains uncovered, refuse to run (the
    // user opted in to "fail when local source iteration is
    // impossible for any target", typically in CI / scripted setups).
    // Boot WARN already fired above for the same set; this throws on
    // top of it so the user sees both diagnostics before exiting.
    enforceStrictOverrides(options.strictOverrides === true, uncoveredPinnedTargets);

    // Surface the consolidated endpoint URLs at the very END of the boot
    // stream — AFTER the pinned-image WARN above — so two things hold at once:
    // the access URL is the LAST thing printed (not buried between streamed
    // `docker pull` output and the per-replica boot logs), AND the up-front
    // pin WARN lands BEFORE the "Press ^C to shut down" banner rather than
    // after it (where it read as an afterthought the user only sees once
    // they've already spent time). Two sources:
    //   - per-service static host-port publishes recorded in
    //     `state.publishedEndpoints` by the runner (single-replica start-service);
    //   - per-listener ALB front-door servers (start-alb), echoed here so they
    //     end up at the bottom too — the buildFrontDoor `ALB front-door: ...`
    //     line is emitted earlier (and is the load-bearing marker integ tests
    //     grep for), but it streams BEFORE the docker-pull noise and ends up
    //     buried, exactly the same problem this banner solves for start-service.
    // Empty when neither source has anything to show (e.g. multi-replica
    // start-service with no front-door). Placed after enforceStrictOverrides
    // so a `--strict-overrides` failure throws BEFORE the misleading
    // "Press ^C to shut down" is printed.
    logEndpointsBanner(perTarget, frontDoorServers, logger);
    logger.info('Press ^C to shut down.');

    // Phase 1 + Phase 2 + Phase 3 of issue #214 — `cdkl start-service --watch`
    // (Phases 1-2) and `cdkl start-alb --watch` (Phase 3) source-tree
    // watcher. Both `serviceStrategy()` and `albStrategy()` opt in via
    // `supportsWatch: true`; the gate keeps a future strategy added through
    // this engine from getting `--watch` implicitly. The watcher reuses the
    // start-api debounced file-watcher and predicate composition verbatim so
    // cdk.json `watch.include` / `watch.exclude` semantics are identical.
    //
    // Issue #238 dropped the same `watchActive` const that gated the boot
    // WARN (now broadened to fire on any cold start). The watcher itself
    // still needs the same predicate — only the WARN was broadened.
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
        // Surface any unhandled throw from `reloadAllServices` (e.g. a
        // future refactor adds a step outside the function's existing
        // synth + per-target try/catches) instead of swallowing it
        // silently — otherwise the emulator goes quietly stale.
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

    // Block on a SIGINT/SIGTERM that resolves via the cleanup -> process.exit
    // path. The replicas + front-door + Lambda containers keep serving until
    // then. The pre-#214 shape used
    // `Promise.all(perTarget.map(pt => pt.controller!.waitForShutdown()))` —
    // equivalent in non-watch mode because `controller.shutdown()` is only
    // invoked from the SIGINT handler / cleanup() pass — but the `--watch`
    // reload pathway calls `oldController.shutdown()` mid-run to swap a
    // replica, which would resolve the OLD controller's `waitForShutdown`
    // and unblock the main loop prematurely. Block on a forever-promise
    // instead and let `cleanup() -> process.exit` be the only termination
    // path; degraded replicas mark themselves shutting-down but never
    // resolve the controller's promise, so this matches the pre-#214
    // behavior for the watch-off case.
    await new Promise<void>(() => {
      /* resolved only by the SIGINT/SIGTERM handler's process.exit */
    });
  } finally {
    // #882: keep the signal handlers installed until the cleanup has finished,
    // so a ^C during a non-signal exit's cleanup joins it (single-flight)
    // instead of killing the process with the default handler mid-teardown.
    await cleanup();
    // #973: a boot step failing because a signal stopped it (a ^C reaches the
    // synth / build child too) must not race the signal's exit (130 / 143)
    // with this error's exit 1, nor drop the second / third-signal policy.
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
  /**
   * Phase 4 of issue #214 — the set of chokidar-reported paths that
   * triggered this reload. The classifier (run per target, after the
   * fresh synth has updated the asset manifests) decides whether each
   * target rolls via the Phase 2/3 rebuild primitive or the Phase 4
   * bind-mount fast path based on this set.
   */
  changedPaths: readonly string[];
  /**
   * Issue #238 — boot-time resolved `--image-override` map
   * (`serviceTarget -> localImageTag`). The rolling primitive
   * threads each entry into the new replica's runner so the
   * shadow boot uses the locally-built image, not the deployed
   * pin. Empty / absent entry => normal CDK-asset / ECR / public
   * image resolution.
   *
   * Issue #262 — this map is REFRESHED on every reload from the
   * retained `imageOverrideMap` (re-running
   * {@link runImageOverrideBuilds}) so a source edit under a
   * covered Dockerfile actually propagates. The original
   * boot-time tags are discarded on success; on per-target rebuild
   * failure the boot-time value for THAT target survives so the
   * old replica stays serving.
   */
  imageOverrideTags: ReadonlyMap<string, string>;
  /**
   * Issue #262 — the post-Stage-3 resolved override map retained
   * from boot. Re-fed to {@link runImageOverrideBuilds} on every
   * reload so a covered Dockerfile's content-addressed tag flips
   * when the source / Dockerfile bytes change, and the rolling
   * primitive picks up the freshly-built image. The interactive
   * Stage 1 (picker) and Stage 3 (boot prompt) re-runs are
   * intentionally skipped — those resolved once at boot. Empty
   * map => no covered overrides, nothing to re-build.
   */
  imageOverrideMap: ImageOverrideMap;
  logger: ReturnType<typeof getLogger>;
  /**
   * Issue #882 — aborted when shutdown starts. Checked between steps (after
   * the synth, between image-override rebuilds, before each target's roll,
   * and between replicas) so a signal stops the reload before any further
   * Docker work; a step already running finishes first.
   */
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

  // Issue #262 — re-build each covered `--image-override` Dockerfile so
  // a source edit under the override Dockerfile's context propagates.
  // The boot-time tags map is seeded as the fallback (so a per-target
  // build failure here doesn't strand the rolling primitive with no
  // image: the OLD tag stays valid + the OLD replica keeps serving).
  // We invoke `runImageOverrideBuilds` per-entry rather than over the
  // whole map so one target's `docker build` failure (Dockerfile
  // deleted mid-watch, syntax error in user source, missing secret
  // file) doesn't abort the rebuilds for sibling targets — mirror
  // the per-target try/catch shape the classifier already uses below.
  //
  // Skipped on reload: Stage 1 picker (interactive, resolved at boot),
  // Stage 3 boot prompt (interactive, resolved at boot), and
  // `enforceImageOverrideOrphans` (the `ImageOverrideMap` shape is
  // stable post-boot, so re-validating would be a tautology).
  const imageOverrideTags = new Map<string, string>(boottimeImageOverrideTags);
  // go-to-k/cdk-local#1065 — targets whose re-synthesized image cannot run:
  // neither rebuilt nor rolled, so their previous replicas keep serving.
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
    // The preflight loaded state: a signal during it must not start a build.
    // The platform below reuses the preflight's peek (an await with no I/O
    // or Docker work), so nothing slow sits between this check and the build.
    if (reloadCancelled(signal, logger)) return;
    try {
      // #1038 — rebuild for the platform the re-synthesized task runs as.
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
              // The preflight's peek, so a reload peeks each target once.
              peek: async () => preflight.service,
            }),
          ],
        ])
      );
      const newTag = oneTagMap.get(target);
      if (newTag !== undefined) imageOverrideTags.set(target, newTag);
    } catch (err) {
      // Match the synth-failure warn shape above: name the trigger +
      // error head, then continue. The boot-time tag stays in
      // `imageOverrideTags` so the per-target roll below either rolls
      // against the old image (verdict !== skip) or falls through to
      // the source-change classifier's normal path. The OLD replicas
      // for this target keep serving regardless because the rolling
      // primitive's shadow-boot-then-swap order means the old
      // container only goes away after a healthy shadow comes up.
      logger.warn(
        `Reload of ${displayStackName(target)}: --image-override rebuild failed; keeping the previous local image. ` +
          `(${err instanceof Error ? err.message : String(err)})`
      );
    }
  }

  // The new `frontDoor` plan is intentionally discarded: `reloadAllServices`
  // only rolls EXISTING service replicas through the new task definition.
  // For `start-alb --watch`, mid-watch edits to listener rules (path /
  // host / header / method / query-string / source-ip conditions),
  // weighted-forward weights, redirect / fixed-response actions, Lambda
  // target groups, listener `Certificates[]`, or auth-* guards are NOT
  // applied across a reload — the boot-time `frontDoorByService` +
  // `frontDoorServers` lock in those decisions. To pick up listener-side
  // CDK edits the user needs to `^C` and re-launch. Tracked under
  // issue #214 (see PR body's "Out-of-scope" section) for a future
  // follow-up.
  const { boots: newBoots, warnings } = strategy.resolveBoots(stacks, resolvedTargets);
  for (const w of warnings) logger.warn(w);
  const newBootByTarget = new Map(newBoots.map((b) => [b.target, b] as const));

  // Refresh the per-stack Cloud Map index in place so the rolling
  // primitive's shadow-boot publish path reads the new namespace /
  // discovery-name shape (the discovery object holds the same map
  // reference, so the runner observes the update without a re-wire).
  cloudMapIndexByStack.clear();
  for (const stack of stacks) {
    const index = buildCloudMapIndex(stack);
    cloudMapIndexByStack.set(stack.stackName, index);
    for (const w of index.warnings) logger.warn(w);
  }

  // Phase 4 of issue #214 — pre-resolve a per-target asset context the
  // classifier consumes. `loadAssetContextForTarget` parses the freshly-
  // synthed `<stackName>.assets.json` (idempotent, cheap), pulls out the
  // target's docker-image asset hash + staged source directory, and
  // returns undefined when the target's image isn't a CDK docker-image
  // asset (ECR / public pin — the fast path has no source to copy
  // anyway). Loaded once per reload + target so the classifier stays
  // pure; `cdkOutDir` is `options.output` (the --output CLI flag).
  const cdkOutDir = options.output;
  const assetLoader = new AssetManifestLoader();

  // Per-target sequential reload — keep docker churn predictable.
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
    // Phase 4 — classify this firing for THIS target. The classifier
    // is pure + synchronous; the only async work is the asset
    // manifest load which we do once per target per reload.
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
      // A classifier-context build failure (e.g. asset manifest
      // malformed, asset hash mismatch) is non-fatal: fall back to
      // the Phase 1-3 rebuild path which carries no asset-context
      // dependency.
      logger.warn(
        `Reload of ${displayStackName(newBoot.target)}: classifier context unavailable ` +
          `(${err instanceof Error ? err.message : String(err)}); falling back to rebuild.`
      );
      verdict = {
        kind: 'rebuild',
        reason: 'classifier context unavailable; falling back to rebuild',
      };
    }
    // Issue #234 — when the classifier returns `rebuild` with the
    // "target image is not a CDK docker-image asset" reason, the
    // rolling primitive would re-pull a byte-identical deployed
    // image (ECR pin / public-registry pin — typical under
    // `--from-cfn-stack` against `ContainerImage.fromEcrRepository
    // (...)`). The roll docker-pulls the same bytes, swaps, retires
    // the old replica — a no-op disguised as `Reload complete.`.
    // Skip the roll for THIS target; the boot-time WARN already
    // told the user this `--watch` configuration can't pick up
    // local source changes. The rest of the per-target loop still
    // rolls peer targets whose images ARE local CDK assets.
    //
    // Follow-up (out of scope for #234): env / Secrets diff under
    // `--from-cfn-stack` is the one signal a reload could
    // legitimately propagate here (deployed stack flipped a
    // SecureString / env value); plumb a fast-path env-only reload
    // for ECR-pinned targets so a watcher firing can still apply
    // such changes without booting a shadow container.
    //
    // Narrow the skip to the actual "image is a deployed-registry
    // pin" case. `loadAssetContextForTarget` returns `undefined` (and
    // the classifier defaults to `rebuild` with the reason below) for
    // SEVEN distinct conditions — only one of which is "image is not a
    // CDK asset". The other six (no candidate stack, resolver throw,
    // no containers in the synthed task, manifest unreadable, asset
    // hash drift, executable-mode asset) are degradation / race paths
    // where the rolling primitive should still try to run and surface
    // the underlying failure to the user. We use the booted
    // controller's resolved service as the ground truth for "the
    // currently-running image is a pin", because that's what the
    // skip-rationale ("re-pulling byte-identical content") rests on.
    //
    // Issue #238 carve-out: when `--image-override` covers this target,
    // the running container is a LOCAL `docker build` of the supplied
    // Dockerfile (`cdkl-override-<svc>-<hash>:local`), NOT a deployed
    // registry pin — even though `controller.service` still holds the
    // resolved-from-template ECR pin (the override is injected at
    // runner level via `imageOverrideByContainer`, never by mutating
    // the resolved service). Re-rolling IS meaningful for these
    // targets (a Dockerfile / dependency-manifest edit would otherwise
    // get silently skipped), so let the rolling primitive run.
    if (
      verdict.kind === 'rebuild' &&
      verdict.reason === 'target image is not a CDK docker-image asset' &&
      !isLocalCdkAssetImage(controller.service) &&
      !imageOverrideTags.has(newBoot.target)
    ) {
      // go-to-k/cdk-local#1065 — the skip reads the RUNNING image; a
      // re-synthesized image that can no longer run is reported, not skipped
      // silently as a no-op.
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

/**
 * Issue #882 — true (and logged once per check) when shutdown has aborted the
 * reload, so the caller returns before starting further Docker work.
 */
function reloadCancelled(
  signal: AbortSignal | undefined,
  logger: ReturnType<typeof getLogger>
): boolean {
  if (!signal?.aborted) return false;
  logger.info('Reload cancelled: shutting down.');
  return true;
}

/**
 * Phase 4 of issue #214 — load the per-target asset context the
 * source-change classifier consumes. Resolves the target's docker-image
 * asset hash via the freshly-synthed `<stackName>.assets.json` and
 * derives the staged source directory + Dockerfile basename.
 *
 * Returns `undefined` (and logs at debug) when:
 *   - The target's image isn't a CDK docker-image asset (ECR / public
 *     registry pin). The classifier treats `undefined` as `rebuild`
 *     because there's no local source tree to copy.
 *   - The asset manifest can't be loaded (stack not synthed yet, file
 *     missing). Same treatment — defensive default to `rebuild`.
 *   - The asset hash isn't in the manifest's `dockerImages`. Same.
 *
 * Throws on a malformed manifest (parse failure surfaced via
 * {@link AssetManifestLoader}) so the caller can fall back to rebuild
 * with a warn line that explains why the classifier couldn't run.
 */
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
  // Resolve the new task descriptor's image asset. We reuse the
  // ALREADY-resolved `controller.service` for the OLD hash diagnostic
  // (still on Phase 1-3 boot's image), and re-run the resolver on the
  // fresh stacks to discover the NEW hash. Both lookups skip when the
  // image isn't a CDK asset.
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
  // Pick the FIRST essential container's image — same heuristic the
  // soft-reload primitive uses to decide which container(s) to cycle.
  // A multi-essential task with mixed image kinds (one CDK asset +
  // one ECR pin) is rare; we treat the first essential's image as
  // representative.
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
    // `executable`-mode docker asset (custom build script). No staged
    // source directory to copy from.
    logger.debug(
      `loadAssetContext: docker asset ${displayIdent(newAssetHash)} for stack ${displayStackName(candidate.stackName)} ` +
        `is executable-mode (no source.directory). Classifier will see no asset context (rebuild).`
    );
    return undefined;
  }
  // The directory a SOFT reload `docker cp`s into the running replicas.
  // `path.resolve` HONOURS an absolute value, so it is judged as the absolute
  // path it is and REFUSED outside the app's outdir, like a relative escape
  // (go-to-k/cdk-local#745). Not accepted-with-warning as at the CloudFront
  // origin: the boot build FOLDS an absolute value, so a real `--no-staging`
  // assembly never boots a container to reload. The caller catches a refusal
  // and falls back to a rebuild, whose `buildDockerImage` refuses a relative
  // escape and folds an absolute value. Relative values resolve from the
  // manifest's own directory, as the build does.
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
  // Phase 4 follow-up (#218) — read the OLD asset hash from the
  // LIVE replica's `lastDeployedAssetHash` stamp, not from
  // `controller.service` (the boot-time descriptor, which never
  // updates across rolling reloads). The first non-shutting-down
  // replica is the source of truth for "what's running right now"
  // because the rolling primitive sequences swaps one replica at a
  // time; in steady state every replica carries the same hash. Falls
  // back to the boot-time descriptor for replicas whose stamp is
  // missing (defensive — e.g. when a host CLI hand-builds the run
  // state and skips the stamp).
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
    // Normalize to basename so a custom `source.dockerFile` value that
    // includes a relative path (e.g. `dockerfiles/Prod.Dockerfile`)
    // still matches the classifier's per-changed-path basename
    // comparison — otherwise an edit to such a file would silently
    // route to soft-reload and leave the running image stale.
    dockerFile: path.basename(newDockerImage.source.dockerFile ?? 'Dockerfile'),
  };
}

/**
 * Phase 2 of issue #214 — roll every replica of one target through the
 * new task descriptor sequentially. Extracted from {@link reloadAllServices}
 * so the per-target try/catch logic (synth-failure / resolve-failure /
 * per-replica boot-failure) stays uniform and readable.
 *
 * State-provider lifetime mirrors {@link bootOneTarget}: a fresh
 * `LocalStateProvider` is created at the top, disposed in `finally`,
 * even when the resolve / roll throws.
 */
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
  /**
   * Phase 4 of issue #214 — per-target classifier verdict produced by
   * {@link classifySourceChange}. `'soft-reload'` skips the rebuild
   * primitive and invokes {@link softReloadReplica} for each replica
   * (`docker cp` + stop / start, no shadow boot, no atomic Cloud
   * Map / front-door swap: the same registrations are re-published).
   * `'rebuild'` falls through to the Phase 2/3 rolling primitive.
   */
  verdict: ReloadVerdict;
  /**
   * Issue #238 — boot-time-resolved local Dockerfile build tag for
   * this service target (if any). Threaded into the new replica's
   * `resolveServiceAndRunnerOpts` call so the shadow boot uses the
   * locally-built image instead of the deployed pin. Undefined when
   * the target is not under `--image-override`.
   */
  imageOverrideTag?: string;
  logger: ReturnType<typeof getLogger>;
  /** Issue #882 — aborted on shutdown; checked before each replica's roll. */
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
      // Resolution failure is recoverable on the next save (e.g. the
      // user added a Service Connect block referencing an undeclared
      // namespace and is mid-edit). Keep every existing replica
      // serving and tell the user what tripped.
      const reason = err instanceof Error ? err.message : String(err);
      logger.error(
        `Reload of ${displayStackName(newBoot.target)} was rejected: ${reason}. Existing replica(s) keep serving.`
      );
      return;
    }
    const { service: newService, runnerOpts: newRunnerOpts } = resolved;
    // #1038 — a soft reload keeps the replica's container, so it cannot move
    // it to another architecture: a changed platform rolls a rebuild instead.
    verdict = promoteSoftReloadOnPlatformChange(
      verdict,
      resolveEcsTaskPlatform(newService.task, options.platform),
      liveReplicaPlatform(controller, options.platform)
    );

    // Snapshot the active replicas (non-shutting-down) BEFORE the roll
    // so subsequent `controller.runState.replicas.push(shadow)` doesn't
    // appear in the iteration set. Snapshot by reference identity so
    // each iteration finds its replica by index in runState.replicas
    // regardless of intra-iteration mutations.
    const oldReplicas = controller.runState.replicas.filter((r) => !r.shuttingDown);
    if (oldReplicas.length === 0) {
      logger.warn(
        `Reload of ${displayStackName(newBoot.target)}: no live replicas to roll (all shutting down). ` +
          '`^C` and re-run start-service to recover.'
      );
      return;
    }

    // Effective new replica count (clamped by --max-tasks). When it
    // differs from the LIVE replica count (the snapshot of non-
    // shutting-down replicas), the rolling pathway still rolls
    // min(old, new) replicas through the new task definition but does
    // not add / remove the difference — scale-during-watch is left to
    // a follow-up under #214. Compare against `oldReplicas.length`
    // (the live count, refreshed every save) rather than
    // `controller.service.desiredCount` (the original boot's value,
    // never updated across rolls) so a user who saves once at
    // `DesiredCount: 2`, then saves again at the same value, does not
    // see the warn twice.
    if (newService.desiredCount !== oldReplicas.length) {
      logger.warn(
        `Reload of ${displayStackName(newBoot.target)}: service DesiredCount=${newService.desiredCount} ` +
          `does not match the ${oldReplicas.length} live replica(s); rolling existing replicas ` +
          'only — scale changes during --watch are not yet supported. `^C` and re-run ' +
          'start-service to apply the new replica count.'
      );
    }

    // Phase 4 of issue #214 — the verdict picks the per-replica
    // action. `'soft-reload'` uses {@link softReloadReplica} (`docker
    // cp` + stop / start, no shadow boot, no atomic Cloud Map /
    // front-door swap: the same registrations are re-published);
    // `'rebuild'` uses {@link rollServiceReplica} verbatim — the
    // existing Phase 2/3 rolling primitive. The same per-replica
    // sequential loop wraps both: external traffic still sees a roll
    // that touches one replica at a time, and a per-replica failure
    // is logged + the loop continues.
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
        // The watcher tore this replica down between snapshot + roll.
        // Skip; the next save can pick up the gap.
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
    // `pt.runState` and `pt.controller` are unchanged across either a
    // Phase 2 rolling reload or a Phase 4 soft-reload — the controller
    // is preserved; rebuild swaps replicas in place via
    // `rollServiceReplica`, soft-reload restarts them in place via
    // `softReloadReplica`.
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

/**
 * Resolve a {@link ServiceBoot} to its `(ResolvedEcsService, ServiceRunnerOptions)`
 * pair. Shared by the initial boot path (`runOneTarget`) and the
 * Phase 2 of issue #214 rolling-reload pathway (`reloadAllServices`).
 *
 * Walks the same steps the original `runOneTarget` body did:
 *   1. Build the per-target image-resolution context (resolves
 *      asset / `Fn::Sub` / `--from-cfn-stack` overlays for image URIs).
 *   2. Resolve the ECS service target into a {@link ResolvedEcsService}.
 *   3. Apply the cross-stack env / secret resolver when the task
 *      references `Fn::ImportValue` / `Fn::GetStackOutput` across
 *      stacks.
 *   4. Resolve task-role credentials when `--assume-task-role` is set.
 *   5. Resolve `--env-vars` overrides.
 *   6. Compose {@link ServiceRunnerOptions} (including the shared
 *      `discovery` + per-service `frontDoor` pools the rolling
 *      reload depends on for atomic registry swaps).
 *
 * Side effects: logs the target descriptor + Service Connect /
 * ServiceRegistries banners ONLY on the initial boot. The reload
 * pathway calls this on every save; the banners would otherwise
 * spam the console once per save. Pass `quiet: true` to skip them.
 */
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

  // An `--image-override` covering this target replaces its same-stack ECR
  // image (issue #847), so the "pass a state-source flag" WARN would be noise;
  // an uncovered sibling container still fails below with the full remedy.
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
  // Issue #847 — a same-stack ECR image the override does not cover has no
  // URI to pull: refuse it now, before any AWS call or replica network. The
  // override covers the representative container (first essential, else
  // first) — the same anchor the per-container map below is keyed on.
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

  // Cross-stack env / secret resolution post-pass.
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
  // Issue #961 — a Command / EntryPoint / HealthCheck.Command element that did
  // not resolve would run a different command: refuse before any credential,
  // network or replica work.
  assertEcsTaskCommandsResolved(service.task);

  // Per-service task-role credentials.
  // Issue #249 / C6 — collapse `--assume-task-role` (legacy) and
  // `--assume-role` (cross-command alias) into the same effective
  // value before branching.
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
  // The shared sidecar is what containers read their task-role credentials
  // from; `runEcsTask` ignores `taskCredentials` for an existing network,
  // so hand them to the sidecar here (issue #854).
  // Mixed mode: the shared sidecar keeps serving no real identity; the role's
  // credentials go only to the containers that keep a "real-aws" exception.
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
  // No credential flag: the host default chain rides each container's env
  // (issue #889, as `run-task` does since #883).
  const defaultCredentials = await resolveServiceDefaultCredentials(options, assumedCredentials);
  if (defaultCredentials) taskOpts.defaultCredentials = defaultCredentials;
  // Let each replica's containers reach a server on the host (an
  // `AWS_ENDPOINT_URL_*` local endpoint / tunneled VPC resource) via
  // `host.docker.internal`. Memoized — one `docker version` probe per
  // process regardless of service / replica count.
  const hostGatewayExtraHosts = await resolveHostGatewayExtraHosts();
  if (hostGatewayExtraHosts.length > 0) taskOpts.hostGatewayExtraHosts = hostGatewayExtraHosts;

  // Issue #238 — when an --image-override resolved a local Dockerfile
  // build for this service target, inject the pre-built local tag
  // into the runner's per-container override map keyed on the
  // representative essential container's name (mirrors the same
  // first-essential anchor `isLocalCdkAssetImage` and
  // `loadAssetContextForTarget` use, so override + classifier verdict
  // / pin detector all agree on which container drives the verdict).
  // Sibling containers without an override entry still go through
  // their normal pull / build path.
  if (opts.imageOverrideTag !== undefined) {
    const essential =
      service.task.containers.find((c) => c.essential) ?? service.task.containers[0];
    if (essential) {
      taskOpts.imageOverrideByContainer = new Map([[essential.name, opts.imageOverrideTag]]);
      // Skip docker pull on the override tag — it's a deterministic
      // local-only tag the engine just built, NOT something present
      // in any registry. The runner's prepareImages short-circuit
      // already bypasses prepareOneImage for this container, so the
      // global --no-pull semantics for sibling containers are
      // unaffected.
    }
  }

  // Front-door pools for THIS service (built once at the emulator level and
  // shared with the listener servers). Each replica publishes + registers its
  // ephemeral endpoint into these pools as it boots. Undefined / empty for a
  // pure-compute boot (start-service) or a service no listener forwards to.
  const runnerOpts: ServiceRunnerOptions = {
    maxTasks: options.maxTasks,
    restartPolicy: options.restartPolicy,
    taskOptions: taskOpts,
    discovery,
    ...(frontDoorPools && frontDoorPools.length > 0
      ? { frontDoor: { pools: frontDoorPools } }
      : {}),
    // Issue #227 — Commander's `--no-logs` populates `options.logs =
    // false`. Default ON when neither flag is supplied (`options.logs ===
    // undefined`) for parity with `cdkl run-task`.
    streamLogs: options.logs !== false,
  };

  return { service, runnerOpts };
}

/**
 * Collect the unique backing Lambdas across every forward action in the plan
 * (default actions + listener rules), keyed by logical id. start-service plans
 * have no Lambda targets so this is empty.
 */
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

/**
 * Issue #380 — resolve the container env for every ALB `TargetType: lambda`
 * target group's backing Lambda, the SAME way `cdkl invoke` /
 * `cdkl start-cloudfront` do, via the shared {@link resolveLambdaContainerEnv}.
 * Returns a `logicalId -> LambdaContainerEnvResult` map the front-door threads
 * into each Lambda runner so the function's declared `Environment.Variables` +
 * `--from-cfn-stack` intrinsic substitution + `--assume-role` / `--profile`
 * creds all reach the locally-invoked Lambda. `--assume-role` collapses the
 * legacy `--assume-task-role` alias via {@link resolveEcsAssumeRoleOption}, and
 * `--env-vars` overlays the same SAM-shape `Parameters` it overlays onto the
 * ECS task containers. Empty when the plan carries no Lambda targets.
 */
async function resolveAlbLambdaTargetEnv(
  plan: FrontDoorPlan,
  options: EcsServiceEmulatorOptions,
  extraStateProviders: ExtraStateProviders | undefined
): Promise<Map<string, LambdaContainerEnvResult>> {
  const lambdas = collectAlbLambdaTargets(plan);
  const out = new Map<string, LambdaContainerEnvResult>();
  if (lambdas.size === 0) return out;

  const effectiveAssumeRole = resolveEcsAssumeRoleOption(options);
  // Host fields first (a host's `--from-state` + its companions): without them
  // the dispatcher never selects the host's provider for a Lambda target
  // (go-to-k/cdk-local#699). cdk-local's own keys below still win.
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

/**
 * Stand up one host-side reverse-proxy server PER LISTENER PORT from the
 * resolved {@link FrontDoorPlan}, path-routing each request across the services
 * the listener fronts, and return the started servers (for teardown) plus a
 * per-service-target pool list to thread into each service's runner (so every
 * replica publishes + registers its ephemeral endpoint into the right pool).
 *
 * One `FrontDoorEndpointPool` is created per distinct (service, container,
 * port) forward target and SHARED between the listener's routing table and the
 * owning service's runner context — same object on both sides, so a replica
 * registering itself is immediately reachable through the front-door.
 *
 * On a bind failure (e.g. EACCES on a privileged listener port, or the port is
 * already in use) every server started so far is closed and the error is
 * re-thrown with a `--lb-port` hint.
 */
export async function buildFrontDoor(
  plan: FrontDoorPlan,
  options: EcsServiceEmulatorOptions,
  logger: ReturnType<typeof getLogger>,
  // State providers for resolving ALB Lambda-target container env under
  // `--from-cfn-stack` (issue #380). The production caller passes the
  // emulator's providers; it defaults so ECS-routing unit tests (which carry
  // no Lambda targets) can omit it — with no Lambda targets the resolution is
  // never invoked, so the omission never masks a missing-state bug.
  extraStateProviders?: ExtraStateProviders,
  // Called with each Lambda-target runner as soon as it is created, before
  // its `start()` (#973): the caller's signal cleanup then stops a runner
  // whose boot is still in flight.
  onLambdaRunner?: (runner: FrontDoorLambdaRunner) => void
): Promise<{
  servers: StartedFrontDoorServer[];
  frontDoorByService: Map<string, FrontDoorServicePools>;
  lambdaRunners: FrontDoorLambdaRunner[];
}> {
  const containerHost = options.containerHost;
  const servers: StartedFrontDoorServer[] = [];
  // ECS poolKey -> { pool, target }. Built lazily so the same (service,
  // container, port) reuses one pool across listeners / rules.
  const poolRegistry = new Map<
    string,
    { pool: FrontDoorEndpointPool; target: PlannedEcsForwardTarget }
  >();
  // Lambda logicalId -> one warm runner, reused across listeners / rules.
  const lambdaRegistry = new Map<string, FrontDoorLambdaRunner>();

  // Issue #380 — resolve each ALB Lambda target group's container env the
  // SAME way `cdkl invoke` does, so a `TargetType: lambda` target reaches its
  // deployed resources: declared `Environment.Variables` + `--from-cfn-stack`
  // intrinsic substitution + `--assume-role` STS creds (else forwarded shell /
  // `--profile` creds). Pre-resolved once per unique backing Lambda (boot-time
  // only — the front-door is not rebuilt on `--watch` reload), then threaded
  // into each runner below. start-service plans carry no Lambda targets, so
  // this is a no-op there.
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
  // Build / reuse the weighted dispatch entry for one planned forward target:
  // an ECS pool or a Lambda invoker, carrying the target's forward weight.
  const weightedTargetFor = (t: PlannedForwardTarget): WeightedForwardTarget => {
    const dispatch = dispatchFor(t);
    return dispatch.kind === 'lambda'
      ? { lambda: dispatch.lambda, weight: t.weight }
      : { pool: dispatch.pool, weight: t.weight };
  };
  // Convert a planned action into the front-door's RouteAction, building /
  // reusing a pool or Lambda runner per weighted forward target.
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

  // Decide whether HTTPS listeners terminate TLS locally. Opting in requires
  // either an explicit `--tls`, or supplying `--tls-cert` / `--tls-key`
  // (passing the cert pair is treated as a strong signal that the user wants
  // real TLS — they would not have bothered otherwise). The default leaves
  // cloud-HTTPS listeners on plain HTTP locally; `X-Forwarded-Proto: https`
  // is preserved further down so upstream apps still see the deployed
  // listener protocol.
  const hasHttpsListener = plan.listeners.some((l) => l.protocol === 'HTTPS');
  const wantTls =
    options.tls === true || options.tlsCert !== undefined || options.tlsKey !== undefined;
  const needsTlsMaterials = hasHttpsListener && wantTls;
  // Resolve TLS materials once, up front, when any HTTPS listener will
  // actually terminate TLS locally. Kept OUTSIDE the surrounding try/catch
  // so a TLS resolution failure (e.g. openssl missing, BYO PEM unreadable)
  // surfaces its own actionable error instead of being re-wrapped in the
  // generic `--lb-port` port-bind envelope below. A single resolve is
  // shared across every HTTPS listener.
  const tlsMaterials: FrontDoorTlsMaterials | undefined = needsTlsMaterials
    ? await resolveFrontDoorTlsMaterials({
        certPath: options.tlsCert,
        keyPath: options.tlsKey,
      })
    : undefined;

  // Shared JWKS cache + warn-re-emit Map, both at buildFrontDoor scope so two
  // rules pointing at the same Cognito JWKS URL share the per-time-window
  // dedup (#247) for the "JWKS unreachable -> pass-through" warn line instead
  // of each warning independently. The warn re-emits every
  // WARN_REEMIT_INTERVAL_MS per URL so a long-running `--watch` session keeps
  // surfacing the degraded-auth state.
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

  // Set once the listener phase is done and a Lambda target is booting, so the
  // catch below can tell the two failure phases apart.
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
      }): RouteAction | undefined => matchAlbPathRule(req, ruleRoutes) ?? defaultRoute;

      const tls = listener.protocol === 'HTTPS' && wantTls ? tlsMaterials : undefined;
      const forwardedProto: 'http' | 'https' = listener.protocol === 'HTTPS' ? 'https' : 'http';
      const degradedHttps = listener.protocol === 'HTTPS' && !wantTls;
      // Per-listener rule summary surfaced in the no-rule-matched 404 body so a
      // user whose request missed on (say) the Host header sees every rule's
      // condition + action target, not just the request path (issue #228).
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
        // A privileged listener port (< 1024, e.g. 80 / 443) cannot be bound
        // without root. Rather than crash the whole front-door, fall back to an
        // OS-assigned high host port and log the remap so the serve still comes
        // up (issue #351). An explicit `--lb-port` override still wins (its
        // remapped hostPort is what we tried first). Without this, every ALB on
        // 80 / 443 was un-startable from `cdkl studio`, which surfaced only a
        // cryptic "Server exited before listening (code 1)".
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

    // Boot every distinct Lambda-target container before returning so the
    // front-door is invokable as soon as it accepts connections. A boot
    // failure tears down everything started so far (servers + earlier
    // runners), like a listener failure, but is reported under its own
    // message naming the target: the `--lb-port` hint below is a remedy for
    // the listener phase only, and would point an image-pull / container-start
    // / secret-refusal failure at the wrong fix (issue #752).
    for (const runner of lambdaRegistry.values()) {
      bootingLambda = flattenToOneLine(runner.logicalId);
      logger.info(
        `Booting Lambda target ${displayIdent(bootingLambda)} behind the ALB front-door...`
      );
      await runner.start();
    }
    // Every target is up: anything added below must not be blamed on the
    // last Lambda that booted.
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

/** Human-readable summary of a planned rule's six ALB condition fields (for the boot banner). */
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

/** Human-readable summary of a planned action (for the boot banner). */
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

/** One forward target, described in full (for a single-target forward banner). */
function describeTarget(t: PlannedForwardTarget): string {
  if (t.kind === 'lambda') {
    return `Lambda ${displayIdent(t.lambda.logicalId)} (invoke)`;
  }
  return `${displayStackName(t.serviceTarget)} (container ${displayIdent(t.targetContainerName)}:${t.targetContainerPort}) (round-robin)`;
}

/** One forward target, described compactly (for a weighted-forward banner). */
function describeTargetShort(t: PlannedForwardTarget): string {
  return t.kind === 'lambda'
    ? `Lambda ${displayIdent(t.lambda.logicalId, { listMember: true })}`
    : displayIdent(t.serviceTarget, { listMember: true, maxCodePoints: STACK_REF_MAX_CODE_POINTS });
}

/**
 * Build the per-rule summary the front-door surfaces in its no-rule-matched
 * 404 body (issue #228). One condition row per constrained ALB field, plus a
 * pre-formatted action target. Distinct from {@link describeConditions} /
 * {@link describeAction} (which produce a single-line boot-banner string) —
 * the 404 body needs the rule decomposed into its constituent fields so the
 * formatter can render `field in [values]` rows.
 */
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

/**
 * Describe a planned action for the no-rule-matched 404 body (issue #228).
 * Uses the `<ECS: ...>` / `<Lambda: ...>` shape the issue body proposes so a
 * user can read each rule's target at a glance.
 */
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

/**
 * One forward target named the way the 404 body shows it: `<ECS: Service>` or
 * `<Lambda: LogicalId>` — distinct from the boot-banner format (which also
 * prints the container / port / round-robin hint) so the 404 body stays
 * scannable.
 */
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
      throw new LocalStartServiceError(
        `--assume-role: GetCallerIdentity returned no Account; cannot resolve placeholder ARN ${displayUntrustedValue(arn)}.`
      );
    }
    return fillTaskRolePlaceholders(arn, account, identity.Arn);
  } catch (err) {
    // Issue #579 review round 4 — the sixth and last site of the derived
    // population, and the exact twin of `local-run-task.ts`'s
    // `resolvePlaceholderAccount` (both are `try { send } finally { destroy }`
    // with no `catch`, and neither caller catches). It was deferred one round
    // because PR #610 held this file; #610 merged, so it lands here rather than
    // becoming a follow-up issue.
    //
    // `--assume-task-role` is not needed to reach it: the placeholder is what
    // the resolver emits for an inline same-stack IAM role, so a plain
    // `--from-cfn-stack` run on the default credential chain gets here.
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

/**
 * Test-only seam (issue #579), mirroring `local-run-task.ts`'s. The function is
 * module-private and otherwise reachable only through the full emulator boot,
 * which needs Docker. NOT part of the library surface — not re-exported from
 * `index.ts` / `internal.ts`.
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

/**
 * Resolve the front-door plan's authenticate-* guards whose template config
 * is an intrinsic (#1004) against each owning stack's deployed state. Without
 * an active state source, or when a stack's state does not load, the guards
 * stay on the placeholder (a Bearer token is required, not verified) and a
 * warning says so. Exported for unit testing.
 */
export async function resolveFrontDoorPlanAuthGuards(
  plan: FrontDoorPlan,
  stacks: StackInfo[],
  options: EcsServiceEmulatorOptions,
  extraStateProviders: ExtraStateProviders | undefined
): Promise<FrontDoorPlan> {
  const stackNames = pendingAuthGuardStackNames(plan.listeners);
  if (stackNames.length === 0) return plan;
  // A stack missing from `contexts` means no state source is active; a
  // `{ loadError }` entry means one was, and carries why the state did not
  // load, so the guard warning names the cause rather than a flag the user
  // already passed.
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
        // A refused read is the user's to settle, not a missing state record:
        // a guard built without it would accept any token.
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

/**
 * The state provider of one service target, for the names a container no
 * `--env-vars` section names reads (`UNNAMED_WORKLOAD`), and the factory of
 * one for a single workload (AWS Emulator mixed mode, #905). Exported for
 * unit testing.
 */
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

/** A state provider for one workload: `createLocalStateProvider(..., { workload })`. */
export type StateProviderForWorkload = (
  workload: AwsEmulatorWorkload
) => LocalStateProvider | undefined;

/** Every ECS container name a task definition of `stack` declares, in template order. */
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

/**
 * AWS Emulator mixed mode (go-to-k/cdk-local#905): fill `ctx.containerStates`
 * for every container of `stack` whose own `--env-vars` section routes a
 * different set of services than `Parameters` alone, from one provider per
 * distinct set. `ctx`'s own state is the `Parameters`-only one
 * (`UNNAMED_WORKLOAD`), so a container no section names keeps it. A no-op
 * outside mixed mode.
 *
 * Exported for `run-task`, which shares it.
 */
export async function loadMixedModeContainerStates(
  ctx: EcsImageResolutionContext,
  stack: StackInfo,
  stateProviderFor: StateProviderForWorkload,
  /** The target's task definitions: only their attributes are read back (#1063). */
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

/**
 * AWS Emulator mixed mode: the groups of `stack`'s containers whose own
 * `--env-vars` sections route services apart (#905). Empty outside mixed mode.
 */
function mixedModeContainerGroups(stack: StackInfo): Array<{
  workload: AwsEmulatorWorkload;
  items: string[];
}> {
  return groupWorkloadsRoutedApart(ecsContainerNamesOf(stack), (containerName) => ({
    containerName,
  }));
}

/**
 * The scope of the SHARED state's `Fn::GetAtt` read-back (#1063): the target's
 * task definitions, minus the containers a mixed-mode group reads for itself,
 * so a container routed apart never costs a read on the shared side.
 */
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

/** Set `map[key]` as an own data property, even for `__proto__` (#769). */
function defineOwnState(
  map: Record<string, ContainerStateContext>,
  key: string,
  value: ContainerStateContext
): void {
  Object.defineProperty(map, key, { value, enumerable: true, writable: true, configurable: true });
}

/**
 * Build the substitution context the ECS resolver consumes. Exported for the
 * site-level binding test that locks the `--from-cfn-stack` SSM-parameter
 * resolution call (issue #94).
 */
export async function buildEcsImageResolutionContext(
  target: string,
  stacks: StackInfo[],
  options: EcsServiceEmulatorOptions,
  stateProvider: LocalStateProvider | undefined,
  opts: {
    suppressStateWarning?: boolean;
    /**
     * Issue #847 — an `--image-override` covers the target, replacing its
     * same-stack ECR image, so only the "same-stack ECR needs state" WARN is
     * dropped (the env / secret intrinsics WARN still fires).
     */
    imageOverridden?: boolean;
    /**
     * AWS Emulator mixed mode: the state provider for one workload
     * (`createLocalStateProvider(..., { workload })`), so a container whose
     * own `--env-vars` section routes other services reads its own names
     * (#905). Omitted, every container reads `stateProvider`'s.
     */
    stateProviderFor?: StateProviderForWorkload;
  } = {}
): Promise<EcsImageResolutionContext | undefined> {
  const logger = getLogger();
  const candidate = pickCandidateStack(target, stacks);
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
    // `suppressStateWarning` is set by the pre-boot pin-classification peek
    // (`resolveAndBuildImageOverrides`), which calls this builder purely to
    // classify each target's image kind and handles its OWN resolution errors
    // as DEBUG. Without the guard the peek + the real boot both emit this WARN
    // for the same target, so the user sees it twice (once per call site).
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

/**
 * The stack whose state feeds the state source / image context, by the SAME
 * rule `resolveEcsServiceTarget` resolves the service with
 * (`candidateTargetStack`) — a Stage stack's target starts with the Stage id.
 */
function pickCandidateStack(target: string, stacks: StackInfo[]): StackInfo | undefined {
  // Parsed HERE, from the one target string: a `parsed` that disagreed with
  // `target` would silently drop to the first-segment match.
  return candidateTargetStack(parseEcsTarget(target), target, stacks);
}

/**
 * The stacks an emulator invocation serves, handed to a host synthesizer's
 * `checkSelectedStacks`: each chosen target's and each booted service's stack (a
 * load balancer forwards only within its own stack, so its Lambdas add none). A
 * target matching no stack adds nothing; its resolver reports the miss.
 */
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

/**
 * Print a consolidated "Service endpoints:" banner so the access URL ends up
 * at the BOTTOM of the boot output instead of buried mid-`docker pull`. Two
 * sources are surfaced:
 *
 *  1. Per-service static host-port publishes recorded by the runner in
 *     `EcsRunState.publishedEndpoints` (single-replica `start-service`).
 *     Multi-replica services skip the host-port publish and contribute
 *     nothing here.
 *  2. Host-side ALB front-door listener URLs (`start-alb`). The
 *     `buildFrontDoor` step also logs an `ALB front-door: ...` line for each
 *     listener earlier in the stream (it's the load-bearing marker the integ
 *     tests grep for), but it streams BEFORE the docker-pull noise. Echoing
 *     it here re-surfaces the URL at the bottom for the user.
 *
 * Silent when neither source has anything to show.
 */
export function logEndpointsBanner(
  perTarget: ReadonlyArray<{ controller?: ServiceController }>,
  frontDoorServers: ReadonlyArray<StartedFrontDoorServer>,
  logger: ReturnType<typeof getLogger>
): void {
  const lines: string[] = [];
  for (const pt of perTarget) {
    const controller = pt.controller;
    if (!controller) continue;
    // Static publishes are identical across replicas (only single-replica
    // services publish; multi-replica skips host-port publish entirely), so
    // we read the first active replica's record.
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
  // Use `Number` (not `parseInt`) so trailing garbage, decimals, and
  // scientific notation are rejected rather than silently truncated:
  //   parseInt('1.5', 10)    -> 1        (silent truncate)
  //   parseInt('1e6', 10)    -> 1        (parses just the '1')
  //   parseInt('45000abc')   -> 45000    (trailing garbage)
  //   Number('1.5')          -> 1.5      -> rejected by isInteger
  //   Number('1e6')          -> 1000000  -> accepted (correct)
  //   Number('45000abc')     -> NaN      -> rejected
  // Plus the leading-empty case: Number('') -> 0 which we reject below.
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new InvalidArgumentError(`${flagName} must be a positive integer (got '${raw}').`);
  }
  return parsed;
}

/**
 * Hard cap on `--max-tasks` driven by the per-replica subnet allocator in
 * `ecs-service-runner.ts:pickSubnetOctet`.
 */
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

/**
 * Issue #265 — parser for `--shadow-ready-timeout <ms>`. Positive
 * integer milliseconds; rejects 0 / negative / non-integer / NaN
 * values up-front so the runner's `setShadowReadyTimeoutMs` guard
 * is a second line of defense rather than the primary surface.
 */
export function parseShadowReadyTimeout(raw: string): number {
  return parsePositiveInt(raw, '--shadow-ready-timeout');
}

/**
 * Issue #265 — resolve the shadow-replica TCP-ready probe budget
 * from the precedence chain: `--shadow-ready-timeout` flag wins
 * over the `${envPrefix}_SHADOW_READY_TIMEOUT_MS` env var, env wins
 * over the {@link DEFAULT_SHADOW_READY_TIMEOUT_MS} default. Exported
 * so a unit test can verify the precedence without standing up the
 * full emulator.
 *
 * Invalid env values (non-positive / non-integer) are warned about
 * and dropped — the env var is a convenience knob; a typo there
 * should NOT fail the whole boot. The flag form is parsed by
 * Commander's argParser and errors out at parse time, so it is
 * trusted as a positive integer by the time it reaches here.
 */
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

/**
 * The host default chain a service's task containers get as `AWS_*` env when
 * no credential flag gave them any (issue #889). The shared sidecar holds the
 * same chain, but nothing points a container at it: only a task role is
 * advertised (`AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`, read only at
 * 169.254.170.2), and the shared network stays off 169.254.170.0/24 without
 * one (#849). `undefined` with `--assume-role` (the sidecar serves the role),
 * with `--profile` (its mounted credentials file), under `--aws-emulator` full
 * mode (emulator keys only), or when the chain finds nothing. Resolved per
 * boot, so a `--watch` rebuild or rolling restart after a miss (an SSO login
 * that came later) or near the old keys' expiry picks up new keys. The
 * runner fills them only into a container env that names no credential
 * source of its own.
 */
export async function resolveServiceDefaultCredentials(
  options: { profile?: string },
  assumedCredentials: { accessKeyId: string } | undefined
): Promise<{ accessKeyId: string; secretAccessKey: string; sessionToken?: string } | undefined> {
  if (assumedCredentials || options.profile) return undefined;
  if (getActiveWorkloadAwsWiring()?.mode === 'emulator') return undefined;
  return resolveHostDefaultCredentials();
}

/**
 * Resolve the credentials forwarded to the AWS-published metadata-endpoints
 * sidecar (shared across every replica boot in one CLI invocation). `--profile`
 * resolves via the SDK default chain; unset resolves the host's default credential chain
 * (`undefined` when it finds nothing); under `--aws-emulator` the endpoint's
 * credentials only. Per-service
 * `--assume-task-role` overrides are intentionally NOT consulted here. Exported
 * for a unit test that exercises both branches.
 */
export async function resolveSharedSidecarCredentials(options: {
  profile?: string;
}): Promise<{ accessKeyId: string; secretAccessKey: string; sessionToken?: string } | undefined> {
  const wiring = getActiveWorkloadAwsWiring();
  if (wiring?.mode === 'emulator') return wiring.emulatorCredentials;
  // Mixed mode: the shared sidecar is reachable by every container, so it
  // serves the emulator's keys (a task role goes to excepted containers as env).
  if (wiring?.mixed) return wiring.mixed.emulatorCredentials;
  if (options.profile) return resolveProfileCredentials(options.profile);
  // No flag: the host's default credential chain (go-to-k/cdkd#6129).
  return resolveHostDefaultCredentials();
}

/**
 * #1038 — the platform the LIVE replicas of a service run as: the first
 * non-shutting-down replica's `deployedPlatform` stamp (set on every boot,
 * including each rolled replica). `controller.service` is the boot-time
 * descriptor and never updates across reloads, so it is only the fallback for
 * a replica without a stamp (a host that hand-builds the run state).
 * Exported for unit testing.
 */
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

/** {@link liveReplicaPlatform} for a target, or the flag when it has no live controller. */
function livePlatformForTarget(
  perTarget: ReadonlyArray<{ boot: { target: string }; controller?: ServiceController }>,
  target: string,
  platformFlag: string | undefined
): string | undefined {
  const controller = perTarget.find((pt) => pt.boot.target === target)?.controller;
  return controller ? liveReplicaPlatform(controller, platformFlag) : platformFlag;
}

/**
 * Resolve one service target WITH its image-resolution context (so
 * `--from-cfn-stack` substitutions apply and an intrinsic the resolver needs
 * deployed state for does not throw), suppressing the warnings the real boot
 * path emits once. `undefined` on any failure (logged at debug). Used by the
 * `--image-override` pinned-set peek and by #1038's reload platform lookup.
 */
async function peekServiceForTarget(
  target: string,
  stacks: StackInfo[],
  options: EcsServiceEmulatorOptions,
  extraStateProviders: ExtraStateProviders | undefined,
  logger: ReturnType<typeof getLogger>
): Promise<ResolvedEcsService | undefined> {
  // A state-source setup error (an invalid flag) still throws here, as it did
  // before #1065: the boot reports it instead of booting without state.
  const outcome = await peekServiceOutcome(target, stacks, options, extraStateProviders, logger, {
    rethrowSetupErrors: true,
  });
  return 'service' in outcome ? outcome.service : undefined;
}

/** Carries a state-source setup error past {@link peekServiceOutcome}'s catch. */
class PeekSetupError {
  readonly cause: unknown;
  constructor(cause: unknown) {
    this.cause = cause;
  }
}

/**
 * {@link peekServiceForTarget} with the failure kept: `{ error }` when the
 * service cannot be resolved (go-to-k/cdk-local#1065 reports it on a reload
 * instead of treating it as "nothing to refuse").
 */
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
    // Suppress the "needs deployed state" WARN here: this is a peek (its own
    // errors are DEBUG, below), and the real boot path emits the WARN once.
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
  // The roll would resolve the same service and fail the same way.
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

/**
 * #1038 — the platform an `--image-override` is rebuilt for on a `--watch`
 * reload: the one the re-synthesized task runs as (`--platform` >
 * `RuntimePlatform`), resolved exactly as the boot does. When the fresh
 * resolution fails, the platform the LIVE replicas run as (`livePlatform`).
 * Exported for unit testing.
 */
export async function reloadPlatformFor(args: {
  target: string;
  stacks: StackInfo[];
  options: EcsServiceEmulatorOptions;
  extraStateProviders: ExtraStateProviders | undefined;
  logger: ReturnType<typeof getLogger>;
  livePlatform: string | undefined;
  /** Test seam; defaults to {@link peekServiceForTarget}. */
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

/** The arguments of {@link selectImageOverrides}. */
export interface ImageOverrideSelectArgs {
  perTarget: string[];
  stacks: StackInfo[];
  options: EcsServiceEmulatorOptions;
  extraStateProviders: ExtraStateProviders | undefined;
  logger: ReturnType<typeof getLogger>;
}

/** The covered Dockerfiles {@link buildImageOverrides} builds, per target. */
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

  // Issue #242 / N1 — collect every target's resolved service first,
  // then hand the whole list to `listPinnedTargets` so the pinned set +
  // labels are derived through the same helper the post-boot WARN
  // loop consumes. Each target is re-resolved with its own image-
  // resolution context (so `--from-cfn-stack` substitutions are
  // applied) — necessary to distinguish a CDK asset, an ECR pin, and
  // a public-registry pin in the resolved template.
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

  // Parse the raw flags. A parser error is reported as a clean
  // user-error (no override is possible if the flag is malformed).
  // Issue #659 — then rewrite a `<service>` key naming a pinned service by
  // its logical id / display name to the target string the pinned set is
  // keyed by, so the documented `AppService=<dockerfile>` form matches.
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

  // Short-circuit: nothing to do when no override flag was passed AND
  // no pinned target exists to prompt about. Saves a no-op pass on the
  // common case (local CDK assets, no flags).
  //
  // Per-service build-input flags (`--image-build-arg <svc>:KEY=VAL`,
  // `--image-build-secret <svc>:id=src`, `--image-target <svc>=stage`)
  // are intentionally NOT eligible for short-circuit: a user who passes
  // a per-service flag alone but no `--image-override` for that service
  // has a typo or forgotten mapping that the orphan validator
  // (`enforceImageOverrideOrphans`, called below) MUST surface as a
  // hard `LocalStartServiceError`. Short-circuiting before the
  // validator runs would silently drop those flags.
  if (
    pinnedTargets.length === 0 &&
    rawFlags.explicit.size === 0 &&
    rawFlags.pickerPaths.length === 0 &&
    rawFlags.perService.size === 0
  ) {
    // go-to-k/cdkd#8418 — nothing can cover any image here, so a service
    // whose image cannot be resolved (a sidecar's, behind a CDK-asset
    // representative) refuses now, before any target boots.
    for (const { service } of resolvedForPeek) assertEcsTaskImagesResolvable(service.task);
    return { overrides: new Map(), platformByTarget: new Map() };
  }

  // Resolve overrides — picker prompts + boot prompt fire here when in
  // a TTY and `--no-interactive-overrides` is unset.
  const noInteractive = options.interactiveOverrides === false;
  const overrides = await resolveImageOverrides({
    rawFlags,
    pinnedTargets,
    pinnedLabels,
    interactiveBootPrompt: true,
    noInteractive,
  });

  // Issue #240 — orphan validation runs AFTER Stage 3 (boot prompt
  // complete). A per-service flag (`--image-build-arg <svc>:KEY=VAL`,
  // `--image-build-secret <svc>:id=src`, `--image-target <svc>=stage`)
  // that names a service still not covered in `overrides` is a hard
  // error — the user typo'd or forgot the corresponding
  // `--image-override <svc>=<dockerfile>`. Wrapped as
  // `LocalStartServiceError` inside the engine so the global error
  // handler renders it cleanly.
  enforceImageOverrideOrphans(rawFlags, overrides);

  // go-to-k/cdkd#8418 — a service image that cannot be resolved and that no
  // override replaces refuses with its own message here, before
  // `--strict-overrides` would replace it with the generic one and before any
  // build runs. An override covers the representative container only.
  for (const { target, service } of resolvedForPeek) {
    const representative =
      service.task.containers.find((c) => c.essential) ?? service.task.containers[0];
    assertEcsTaskImagesResolvable(
      service.task,
      new Set(overrides.has(target) && representative ? [representative.name] : [])
    );
  }

  // `--strict-overrides` refuses BEFORE any replica boots: the post-boot
  // check below the boot loop only runs once every replica is up, so an
  // uncovered pin would first be pulled (or, under `--no-pull`, fail the boot
  // with a cache-miss error that never names the strict guard).
  enforceStrictOverrides(
    options.strictOverrides === true,
    pinnedTargets.filter((t) => !overrides.has(t))
  );

  if (overrides.size === 0) return { overrides: new Map(), platformByTarget: new Map() };

  // Build every covered Dockerfile. Per-build progress goes to stderr
  // via the docker-runner's streamLive path; the per-target
  // "Building override image..." line surfaces ahead of each build.
  //
  // Issue #262 — retain the resolved `overrides` map (the post-Stage-3
  // `ImageOverrideMap`) alongside the per-target tag map. The watcher's
  // reload pathway calls `runImageOverrideBuilds(overrides)` AGAIN per
  // reload firing so a source edit under a covered Dockerfile flips
  // the content-addressed tag and the rolling primitive boots a shadow
  // from the freshly-built image. Without retention, the reload reuses
  // the stale boot-time tag and the user's source edit silently never
  // reaches the running container.
  // #1038 — each override is built for the platform its service's task RUNS
  // as (`--platform` > `RuntimePlatform`), the value the runner hands to
  // `docker run`.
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

/**
 * Issue #238 — `--strict-overrides` guard. Extracted so the boot path's
 * fail-fast behavior can be exercised under a unit test without booting
 * the full emulator. Throws {@link LocalStartServiceError} when `strict`
 * is true AND at least one pinned target remains uncovered; otherwise a
 * no-op. The error message names every uncovered target so the user can
 * pass the corresponding `--image-override` mapping.
 */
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

/**
 * Build the canonical `--cluster <name>` Option for every ECS surface.
 *
 * Shared between `cdkl run-task` and the `start-service` / `start-alb`
 * pair so the default (the active embed config's `resourceNamePrefix`)
 * is defined exactly once — issue #249 / C12. Building it as a fresh
 * Option per call (not a module-level const) is load-bearing: the
 * embed config is host-installed at command-factory time, and a
 * module-level Option would freeze the host-default prefix at
 * import time.
 */
export function ecsClusterOption(): Option {
  return new Option(
    '--cluster <name>',
    'Cluster name surfaced to ECS_CONTAINER_METADATA_URI_V4 and used as the docker network prefix'
  ).default(getEmbedConfig().resourceNamePrefix);
}

/**
 * Add the `--assume-task-role` flag plus its `--assume-role` alias to
 * an ECS command. Issue #249 / C6 — every non-ECS command calls the
 * same concept `--assume-role`, so the ECS surface accepts the
 * cross-command name as a NON-BREAKING alias. Precedence when both
 * are passed: `--assume-role` (new) wins. {@link resolveEcsAssumeRoleOption}
 * computes the effective value and fires a one-time deprecation warn
 * when only the legacy `--assume-task-role` is set.
 *
 * Breaking unification of all three parsers (`invoke`, `start-api`,
 * ECS) is tracked separately under issue #256.
 *
 * A host CLI that has retired the legacy name passes
 * `{ legacyAssumeTaskRoleAlias: false }` (go-to-k/cdk-local#1007): only
 * `--assume-role` is registered, so Commander rejects `--assume-task-role`
 * as an unknown option and {@link resolveEcsAssumeRoleOption} never sees it.
 * The default keeps both flags, byte-identical to the pre-#1007 surface.
 */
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

/**
 * Settings for {@link addEcsAssumeRoleOptions} and
 * {@link addCommonEcsServiceOptions} (go-to-k/cdk-local#1007).
 */
export interface EcsAssumeRoleOptionsConfig {
  /**
   * Register the deprecated `--assume-task-role` alias next to
   * `--assume-role`. Default `true`. A host CLI that has removed the legacy
   * name passes `false`.
   */
  readonly legacyAssumeTaskRoleAlias?: boolean;
}

/**
 * Module-level latch for the `--assume-task-role` deprecation warn.
 * Per-process single-fire, so a `--watch` reload that re-enters the
 * resolver on every source-change firing does not spam the user.
 *
 * Test-only `__resetAssumeTaskRoleDeprecationLatch` lets the unit suite
 * drive the latch through repeated invocations.
 */
let assumeTaskRoleDeprecationWarned = false;

/** @internal — test-only. */
export function __resetAssumeTaskRoleDeprecationLatch(): void {
  assumeTaskRoleDeprecationWarned = false;
}

/**
 * True when `--assume-role` / `--assume-task-role` asks for a task role (an
 * ARN, or the bare flag), so every container's credentials come from the
 * metadata sidecar at `169.254.170.2`.
 */
function isTaskRoleInEffect(options: {
  assumeTaskRole?: string | boolean;
  assumeRole?: string | boolean;
}): boolean {
  const effective = resolveEcsAssumeRoleOption(options);
  return effective === true || typeof effective === 'string';
}

/**
 * Collapse `--assume-task-role` (legacy) and `--assume-role` (new) into
 * a single effective value. When BOTH are set, `--assume-role` wins
 * (matches Commander's "later wins" default for repeatable flags, and
 * gives the cross-command name priority). When ONLY `--assume-task-role`
 * is set, fires a **per-process one-time** deprecation warn naming the
 * replacement — the latch above prevents `--watch` reloads from
 * re-emitting the warn on every source-change firing.
 *
 * Issue #249 / C6.
 */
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

/**
 * Add the CLI options shared by both ECS-service commands (`start-service` and
 * `start-alb`) to a command. The command-specific argument / description and
 * the one unique option (`--host-port` vs `--lb-port`) are added by each
 * factory.
 *
 * `config` is forwarded to {@link addEcsAssumeRoleOptions}; the default
 * keeps the deprecated `--assume-task-role` alias.
 */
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

/**
 * Issue #238 — register the `--image-override` flag family shared by
 * `cdkl start-service` and `cdkl start-alb`. Both commands accept the
 * same seven flags; this helper keeps the wording in one place so a
 * future copy edit lands in both surfaces simultaneously.
 *
 * `--image-override` is repeatable (accumulator); `--image-build-arg`
 * and `--image-build-secret` are repeatable too; `--image-target` is a
 * single string (the global multi-stage target); `--no-interactive-overrides`
 * and `--strict-overrides` are booleans. The engine in
 * {@link runEcsServiceEmulator}'s boot path consumes them.
 *
 * Shared between `cdkl start-service` and `cdkl start-alb` and exposed
 * via `cdk-local/internal` so host CLIs (e.g. cdkd) that wrap the same
 * factories inherit the flag set without duplication.
 */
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

/**
 * Whether the effective role flag is the bare form (`--assume-role` /
 * `--assume-task-role` with no ARN). `--assume-role` wins when both are set,
 * as in {@link resolveEcsAssumeRoleOption}, which this reads without its
 * one-time deprecation warn.
 */
export function isBareAssumeRole(options: {
  assumeTaskRole?: string | boolean;
  assumeRole?: string | boolean;
}): boolean {
  return (options.assumeRole ?? options.assumeTaskRole) === true;
}

/**
 * Whether the state record's IAM roles are the WRONG side for a bare
 * `--assume-role` (go-to-k/cdkd#6223): in AWS Emulator mixed mode the task
 * role is assumed in real AWS, while the record's IAM resources are the
 * emulator's unless `Parameters` marks IAM as a `"real-aws"` exception. The
 * record would then name an emulator role to real STS.
 *
 * Shared with `run-task`.
 */
export function taskRoleRecordIsEmulatorSide(): boolean {
  return getActiveWorkloadAwsWiring()?.mixed !== undefined && isAwsServiceRoutedToEmulator('IAM');
}

/**
 * Warn when the bare `--assume-role` is about to assume the placeholder built
 * from the task role's LOGICAL id (go-to-k/cdkd#6223): that names the deployed
 * role only when its name is the logical id, and a role CDK names itself is
 * deployed as `<Stack>-<LogicalId>-<suffix>`. Each cause names its remedy.
 *
 * Shared with `run-task`.
 */
/**
 * The bare role flag's refusal when the task role's record is AWS Emulator's
 * copy (#1054): the role is assumed in real AWS, and nothing names its real ARN.
 */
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

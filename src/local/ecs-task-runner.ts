import { describeExitWithoutArgv } from '../utils/docker-argv-redaction.js';
import { noImplicitEcrPullArgs } from '../utils/docker-registry-config.js';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import graphlib from 'graphlib';
import {
  finchSecretArgvRefusal,
  getDockerCmd,
  isDockerClientEnvKey,
  isMalformedEnvKey,
  runDockerStreaming,
  warnFinchArgvExposure,
} from '../utils/docker-cmd.js';
import { getLogger } from '../utils/logger.js';
import { defineOwnKey } from '../utils/own-keys.js';
import {
  DockerRunnerError,
  pullImage,
  removeContainer,
  rememberForwardedPorts,
  startNamespaceOwnerForwarder,
  appendEnvFlags,
  describeRefusedSensitiveEnvKeys,
  execEnvForSecrets,
  pickFreePort,
  SENSITIVE_ENV_KEYS,
} from './docker-runner.js';
import { attachContainerLogStreamer, type ContainerLogStopper } from './container-log-streamer.js';
import { platformTagSuffix, warnIfEmulatedPlatform } from './docker-image-builder.js';
import { buildDockerImage } from '../assets/docker-build.js';
import { assetPathDirs } from './lambda-resolver.js';
import { isImageInLocalCache, pullEcrImage } from './ecr-puller.js';
import { displayUntrustedValue } from '../utils/assembly-path.js';
import { displayIdent, displayStackName, displayToolOutput } from '../utils/ident-display.js';
import { LocalInvokeBuildError } from '../utils/error-handler.js';
import { AssetManifestLoader } from '../assets/asset-manifest-loader.js';
import {
  buildMetadataEnv,
  createTaskNetwork,
  SHARED_SVC_SUBNET_OCTET,
  destroyTaskNetwork,
  type TaskNetwork,
} from './ecs-network.js';
import { resolveEcsSecrets, type ResolvedSecret } from './ecs-secrets-resolver.js';
import {
  DynamicReferenceResolver,
  containsDynamicReference,
  firstUsableRegion,
  resolveDynamicReferencesInEnv,
} from './dynamic-reference-resolver.js';
import {
  assertEcsTaskCommandsResolved,
  checkVolumeHostPath,
  type ResolvedEcsContainer,
  type ResolvedEcsImage,
  type ResolvedEcsTask,
  type ResolvedEcsVolume,
} from './ecs-task-resolver.js';
import { getEmbedConfig } from './embed-config.js';
import type { LoopbackForwarderNamespace } from './loopback-forwarder.js';
import {
  workloadGetsEmulatorKeysOnly,
  applyWorkloadAwsWiringToEnv,
  awsEmulatorSqsHostBlocks,
  effectiveLoopbackPorts,
  emulatorIssuedCredentials,
  getActiveWorkloadAwsWiring,
} from './workload-aws-wiring.js';
import { applyEnvOverrideMap } from './env-resolver.js';
import { formatAuthority } from '../utils/url-authority.js';
import { resolveContainerRegion } from '../utils/profile-region.js';

const execFileAsync = promisify(execFile);

/**
 * Top-level orchestrator for `cdkl run-task`. Coordinates image
 * preparation, secret resolution, docker-network bring-up, container
 * boot in `dependsOn` order, log streaming, exit propagation, and
 * teardown. Designed to be called from the CLI with an idempotent
 * `cleanup()` hook hoisted in the caller so SIGINT and the outer finally
 * share teardown semantics with `cdkl invoke`.
 */

export class EcsTaskRunnerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EcsTaskRunnerError';
    Object.setPrototypeOf(this, EcsTaskRunnerError.prototype);
  }
}

export interface RunEcsTaskOptions {
  /** `--cluster <name>`. Surfaced to metadata sidecar and the network prefix. */
  cluster: string;
  /** Override container env vars (SAM-style top-level keys are container names; `Parameters` is global). */
  envOverrides?: Record<string, Record<string, string | null> | undefined>;
  /** Host IP to bind published container ports to. Default `127.0.0.1`. */
  containerHost: string;
  /**
   * When true, the runner omits EVERY `-p <hostPort>:<containerPort>`
   * flag from `docker run` (Issue #585). Set by `cdk-local
   * start-service` for multi-replica services: N replicas of one
   * service all map the same container port, so publishing a fixed host
   * port makes the 2nd+ replica fail to boot with `Bind for
   * 127.0.0.1:<port> failed: port is already allocated` — true whether
   * the TaskDefinition declares an explicit `hostPort` or omits it (cdk-local
   * defaults the omitted host port to `containerPort`). Peer comms still
   * works via container IP / network alias on the shared docker network
   * (the production-like path — real ECS Service Connect / awsvpc tasks
   * have per-task ENIs and never share a host port), so dropping the
   * host-port publish is the correct local analogue. Single-replica
   * services leave this unset so `curl localhost:<port>` from the host
   * still works.
   */
  skipHostPortPublish?: boolean;
  /**
   * `--host-port <containerPort>=<hostPort>` overrides (`containerPort ->
   * hostPort`). When a published container port has an entry here, it is
   * bound on that host port instead of the declared one. Lets the user
   * map a privileged container port (e.g. 80) to a non-privileged host
   * port (e.g. 8080) so the run avoids macOS Docker Desktop's privileged
   * helper. Empty / unset = bind the declared host port (`host ==
   * container`).
   */
  hostPortOverrides?: Record<number, number>;
  /**
   * Issue #86 v1 — container ports to publish on docker-assigned EPHEMERAL
   * host ports (`-p <containerHost>::<port>/tcp`), independent of
   * {@link skipHostPortPublish}. Set by `cdkl start-alb` for the ALB-fronted
   * service: each replica publishes its target container port on a unique
   * ephemeral host port (so N replicas never collide) and the local front-door
   * round-robins to `127.0.0.1:<ephemeralPort>`. The caller discovers the
   * assigned host port post-boot via `getPublishedHostPort`. A port listed here
   * is NOT also fixed-published (the declared `-p host:port:port` is suppressed
   * for it) so the ephemeral binding is unambiguous. Empty / unset → no extra
   * publish flags emitted.
   */
  ephemeralPublishContainerPorts?: number[];
  /**
   * Issue #357 — free-host-port allocator used to auto-remap a privileged
   * declared host port (`< 1024`, e.g. 80) that the user did NOT pin via
   * `--host-port`, so `docker run` never tries to publish e.g.
   * `127.0.0.1:80:80` (macOS Docker Desktop rejects privileged-port
   * publishing through the `com.docker.vmnetd` helper, and a `< 1024` host
   * port needs root on Linux too). Defaults to {@link pickFreePort};
   * injected by tests for deterministic ports.
   */
  allocateHostPort?: () => Promise<number>;
  /**
   * AWS Emulator mixed mode: the assumed task role's REAL credentials. The
   * metadata sidecar then serves the emulator's keys (`taskCredentials`), and
   * only a container that keeps a `"real-aws"` exception gets these, as env
   * keys, so no other container can read the real role from 169.254.170.2.
   */
  mixedModeRoleCredentials?: {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
  };
  /** Optional STS-issued temp credentials to expose via the metadata sidecar (`--assume-task-role`). */
  taskCredentials?: {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
  };
  /**
   * ARN of the task role being assumed. When set, containers get
   * `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI=/creds` and a runner-created
   * network is pinned to `169.254.170.0/24` (ignoring {@link subnetOctet}),
   * the only place SDKs read task-role credentials from.
   */
  taskRoleArn?: string;
  /** Force a `--platform` (default: inferred from task `RuntimePlatform.CpuArchitecture`). */
  platformOverride?: string;
  /** Skip `docker pull` on every image (sidecar + each container's image). */
  skipPull: boolean;
  /**
   * Issue #249 / C8 — skip `docker build` on every CDK-asset container's
   * local-build path. Requires the deterministic tag to already be in
   * the local docker registry (built by an earlier run); throws
   * {@link LocalInvokeBuildError} with an actionable message when the
   * tag is missing. No-op for `ecr` / `public` container images.
   * Compatible with {@link skipPull}.
   */
  skipBuild?: boolean;
  /**
   * Optional role ARN to assume before authenticating against ECR for
   * cross-account / centralized registry pulls (#455). Forwarded to
   * `pullEcrImage`'s `ecrRoleArn` option. Same-account / same-region
   * pulls do not need this.
   */
  ecrRoleArn?: string;
  /**
   * The CLI's `--profile`, forwarded to `pullEcrImage` so the ECR auth
   * authenticates as the profile's account. For `--from-cfn-stack` the
   * image lives in the deployed (profile) account; without this the
   * default credential chain authenticates as the wrong account and the
   * pull is denied. Distinct from `ecrRoleArn` (cross-account via
   * AssumeRole) — both can be set, in which case the assumed role wins.
   */
  profile?: string;
  /** Don't `docker rm -f` containers on task exit; useful for `docker exec` post-mortems. */
  keepRunning: boolean;
  /** Start the containers and return without streaming logs. */
  detach: boolean;
  /**
   * Issue #366 — called ONCE after every container has started (and log
   * streamers are attached) but BEFORE the runner blocks waiting for the
   * essential container to exit. Non-detach only. `cdkl run-task` uses it to
   * print a stable "Task running" banner that the studio serve-manager keys on
   * to flip the run to `running`.
   */
  onReady?: () => void;
  /**
   * `--region`: AWS region for secret resolution, and the first source of each
   * container's `AWS_REGION` (the full order is `resolveContainerRegion`'s,
   * go-to-k/cdk-local#925).
   */
  region?: string;
  /**
   * `--stack-region`: the region the task's stack lives in. Resolving a
   * plain-name `{{resolve:...}}` reference uses it ahead of the synth region
   * and `region` (issue #784), the same precedence the Lambda env builder uses.
   */
  stackRegion?: string;
  /**
   * Region the task's state record was loaded from, when a state source
   * loaded one. A container's `AWS_REGION` falls back to it after the stack's
   * own region and before the profile's (go-to-k/cdk-local#925).
   */
  stateRecordRegion?: string;
  /**
   * Optional pre-resolved `ImagePlan` map — only used by tests. Production
   * callers leave undefined and let the runner walk every container's
   * Image / docker build / ECR pull path.
   */
  imagePlanByContainer?: Map<string, string>;
  /**
   * Issue #238 — per-container `--image-override` tag map (set by the
   * `start-service` / `start-alb` boot path when an override engine
   * resolved a local Dockerfile build for this task's representative
   * container). When a container's name is in this map, the runner
   * uses the override tag verbatim and skips `prepareOneImage`'s
   * pull / build path for that container. Sibling containers without
   * an entry still go through their normal resolution. Distinct from
   * {@link imagePlanByContainer} (a full short-circuit used by tests).
   */
  imageOverrideByContainer?: ReadonlyMap<string, string>;
  /**
   * Optional second-from-last octet of the link-local /24 subnet for this
   * task's docker network (1..254). Default 171 without a task role. It is a
   * preference: the create walks on to a free /24 when another network
   * holds it. Ignored when {@link taskRoleArn} is set (pinned to 170). See
   * `buildEndpointSubnet` in `ecs-network.ts`.
   */
  subnetOctet?: number;
  /**
   * Phase 3 of #262 (Issue #460) — extra `--add-host name:ip` flag
   * pairs the docker-runner injects into EVERY user container's
   * `docker run` invocation. Used by the Cloud Map / Service Connect
   * overlay to map `<discoveryName>.<namespace>` (and bare
   * `<discoveryName>` ClientAlias short forms) to the IP of a peer
   * replica's container on the host's docker bridge.
   *
   * **Shape**: flat array of `['--add-host', 'name:ip', '--add-host', 'name2:ip2', ...]`.
   * The runner appends these to `docker run` verbatim — caller is
   * responsible for filtering out self-host (no point adding a
   * replica's own service to its own resolver) and for building the
   * flag pairs in the order they should be evaluated (docker's
   * resolver hits each entry in order; first match wins). Empty /
   * undefined → no extra flags emitted.
   */
  addHostFlags?: ReadonlyArray<string>;
  /**
   * `host.docker.internal` extra-host mapping(s) to add so this container
   * can reach a server bound on the host (e.g. an `AWS_ENDPOINT_URL_*`
   * local endpoint, or a tunneled VPC resource). Resolved ONCE at command
   * boot via `resolveHostGatewayExtraHosts()` and threaded down here —
   * merged into the verbatim `--add-host` flag list alongside
   * {@link addHostFlags}. Empty / undefined → no mapping (Docker Desktop
   * resolves `host.docker.internal` natively; Linux native dockerd needs
   * this). Distinct from {@link addHostFlags}, which carries the Cloud Map
   * peer-discovery entries.
   */
  hostGatewayExtraHosts?: ReadonlyArray<{ host: string; ip: string }>;
  /**
   * Pre-existing docker network + sidecar to reuse instead of letting
   * the runner create a fresh per-task one. Set by the
   * `cdkl start-service` CLI which creates ONE shared network at
   * the start of the run (per design doc § 5 Option A — peer services
   * can reach each other by IP without docker `network connect`
   * choreography). When this option is supplied, `runEcsTask`:
   *   1. Skips `createTaskNetwork()`.
   *   2. Uses `existingNetwork.networkName` / `sidecarIp` for every
   *      container's `--network` and `ECS_CONTAINER_METADATA_URI_V4`
   *      env injection.
   *   3. Marks `state.network.ownedByCaller = true` so
   *      `cleanupEcsRun()` does NOT teardown the shared lifecycle —
   *      only the caller (CLI) tears down once at the end of the run.
   *
   * When undefined, the pre-existing per-task lifecycle applies (one
   * network per task, created + destroyed with the task).
   */
  existingNetwork?: TaskNetwork;
  /**
   * Extra docker `--network-alias <alias>` values to register against
   * specific containers in the task. Keyed by container name so the
   * runner only attaches the aliases to the matching container's
   * `docker run` invocation — Service Connect aliases belong to the
   * container that declared the matching `PortMappings[].Name`, not
   * to every container in the task.
   *
   * Used by `cdkl start-service` Option A (shared docker
   * network) so peers can reach this service by its Service Connect
   * `<discoveryName>` short-form / ClientAlias / fqdn via docker's
   * built-in DNS server — without depending on a separate Cloud Map
   * DNS sidecar. Empty / undefined → no extra aliases emitted
   * (network-aliases default to the container's `--name` only).
   */
  networkAliasesByContainer?: ReadonlyMap<string, ReadonlyArray<string>>;
  /**
   * Issue #805 — containers booted WITHOUT their `--name`-derived
   * `--network-alias <container.name>`. Set only by the service runner's
   * rolling rebuild for a shadow container whose name doubles as one of
   * its withheld Service Connect aliases (`addContainer('api')` +
   * discoveryName `api`), so peers cannot resolve it before it listens;
   * the runner attaches the alias once it does.
   */
  containerNameAliasOmitted?: ReadonlySet<string>;
  /**
   * ECS analogue of the Lambda-container credential fix:
   * synthesized AWS shared credentials file (one INI section under
   * `[<profileName>]`) bind-mounted read-only into EVERY user
   * container, plus `AWS_SHARED_CREDENTIALS_FILE` +
   * `AWS_PROFILE` env-var injection. Lets handlers that call
   * `fromIni({ profile: '<name>' })` explicitly resolve to the same
   * `--profile`-resolved creds the metadata sidecar serves, instead
   * of failing with `CredentialsProviderError: Profile <name> could
   * not be found` inside the container.
   *
   * Set by the CLI ONLY when `--profile` is effective AND
   * `--assume-task-role` is NOT (precedence: assume-task-role >
   * profile-file > sidecar). Caller is responsible for the
   * `writeProfileCredentialsFile()` allocation + `dispose()` cleanup
   * in its single-flight chain — the runner just plumbs the mount
   * and env-vars through `buildDockerRunArgs`.
   */
  profileCredentialsFile?: { hostPath: string; containerPath: string; profileName: string };
  /**
   * Credentials set as `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` /
   * `AWS_SESSION_TOKEN` in every container whose env has no
   * `AWS_ACCESS_KEY_ID` after the template and `--env-vars` (issue #883:
   * `run-task` with no credential flag passes the host's default chain).
   * The values ride docker's value-from-process-env form, never argv, and
   * are replaced under `--aws-emulator`.
   */
  defaultCredentials?: { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
}

/**
 * Single struct that carries everything the orchestrator must tear down,
 * regardless of which step failed. Designed so the caller can hoist a
 * single `cleanup(state)` call in both the outer finally and the SIGINT
 * handler.
 */
export interface EcsRunState {
  network: TaskNetwork | undefined;
  /** Resolved docker volume names (`docker volume rm` on teardown). */
  dockerVolumeNames: string[];
  /** Container name → docker id, in start order. */
  startedContainers: { name: string; id: string }[];
  /** Active log streams (stop functions). Drained on teardown. */
  logStoppers: ContainerLogStopper[];
  /**
   * Per-container host-port publishes recorded as the runner builds the
   * `docker run -p host:hostPort:containerPort/proto` args, in publish order.
   * The orchestrator (start-service / run-task) reads this AFTER boot to
   * print a single consolidated "Endpoints:" banner so users don't have to
   * scrape it out of the streamed docker-pull output. Empty when
   * `skipHostPortPublish` (multi-replica) suppresses every publish; for
   * ALB-fronted single-replica services, only ports OUTSIDE
   * `ephemeralPublishContainerPorts` are recorded — the front-door owns
   * its own visibility for the ports it fronts.
   */
  publishedEndpoints: PublishedHostEndpoint[];
  /**
   * Loopback forwarders that OWN a task container's network namespace (issue
   * #878), recorded once each one reports READY (until then a signal guard
   * removes it on Ctrl-C). `joined` once
   * its container started in that namespace: the forwarder then holds the
   * container's network endpoint (IP, aliases, published ports), and teardown
   * removes it AFTER the container.
   */
  forwarders: EcsRunForwarder[];
}

/** One namespace-owning loopback forwarder of a task container (issue #878). */
export interface EcsRunForwarder {
  /** Task-definition name of the container that joins (or will join) it. */
  containerName: string;
  /** The forwarder's docker name. */
  name: string;
  /** The forwarder's docker id. */
  id: string;
  /** True once the container started in the forwarder's namespace. */
  joined: boolean;
}

/**
 * One static `-p host:hostPort:containerPort/proto` publish that the runner
 * surfaced for an end-user-facing container port. Used to populate the
 * post-boot "Endpoints:" banner.
 */
export interface PublishedHostEndpoint {
  containerName: string;
  containerPort: number;
  host: string;
  hostPort: number;
  protocol: string;
  /** True when `--host-port <containerPort>=<hostPort>` remapped the host port. */
  overridden: boolean;
}

export interface RunEcsTaskResult {
  /** Exit code of the essential container (0 by default when `--keep-running` and no exit awaited). */
  exitCode: number;
  /** Name of the essential container whose exit drove the result. */
  essentialContainerName?: string;
  state: EcsRunState;
}

/**
 * Build a fresh, empty `EcsRunState`. Surfaces a single allocation point
 * so the CLI's `cleanup()` closure doesn't have to reach into runner
 * internals.
 */
export function createEcsRunState(): EcsRunState {
  return {
    network: undefined,
    dockerVolumeNames: [],
    startedContainers: [],
    logStoppers: [],
    publishedEndpoints: [],
    forwarders: [],
  };
}

/**
 * How long `runEcsTask` waits, after the essential container exits, for its
 * log stream to end on its own. `docker logs -f` returns as soon as the log is
 * written out, so this bounds only a stream that never closes.
 */
const LOG_DRAIN_TIMEOUT_MS = 2000;

/**
 * Cleanup the resources tracked in `state`. Idempotent and safe to call
 * from both the outer `finally` AND the SIGINT handler. Errors per-step
 * are logged at debug so cleanup never masks a real handler error.
 */
export async function cleanupEcsRun(
  state: EcsRunState,
  options: { keepRunning: boolean }
): Promise<void> {
  const logger = getLogger().child('ecs-runner');
  for (const stop of state.logStoppers) {
    try {
      stop();
    } catch (err) {
      logger.debug(`log stream stop failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  state.logStoppers = [];

  // A forwarder whose container never started (a failure or ^C between the
  // two `docker run`s) owns a namespace nothing joins: it only holds the
  // container's published ports. Removed even under `--keep-running`.
  await removeForwarders((state.forwarders ?? []).filter((f) => !f.joined));
  state.forwarders = (state.forwarders ?? []).filter((f) => f.joined);

  if (!options.keepRunning) {
    for (const c of state.startedContainers) {
      try {
        await stopContainer(c.id, 10);
      } catch (err) {
        logger.debug(
          `docker stop ${c.id} failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      try {
        await removeContainer(c.id);
      } catch (err) {
        logger.debug(
          `docker rm -f ${c.id} failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    state.startedContainers = [];
    // After the containers: each joined its forwarder's network namespace, so
    // removing a forwarder first would cut the container's network while it
    // stops. `rm -f`, not `stop`: node as PID 1 ignores SIGTERM.
    await removeForwarders(state.forwarders);
    state.forwarders = [];
  }

  // Sidecar + network teardown runs unconditionally for runner-owned
  // networks (the docs spell out that `--keep-running` only spares
  // user containers — the network + sidecar would otherwise leak
  // across runs). Caller-owned (shared) networks survive per-task
  // cleanup — `cdkl start-service` tears down ONCE at the end
  // of the run after every replica has been cleaned up.
  if (state.network && !state.network.ownedByCaller) {
    await destroyTaskNetwork(state.network);
  }
  state.network = undefined;

  for (const v of state.dockerVolumeNames) {
    try {
      await execFileAsync(getDockerCmd(), ['volume', 'rm', v]);
      logger.debug(`Removed docker volume ${v}`);
    } catch (err) {
      logger.debug(
        `docker volume rm ${v} failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
  state.dockerVolumeNames = [];
}

async function removeForwarders(forwarders: readonly EcsRunForwarder[]): Promise<void> {
  // `removeContainer` logs its own failure at debug and never throws.
  for (const f of forwarders) await removeContainer(f.id || f.name);
}

/**
 * Merge the Cloud Map peer-discovery `--add-host` flag pairs
 * ({@link RunEcsTaskOptions.addHostFlags}) with the boot-resolved
 * `host.docker.internal` host-gateway mapping(s)
 * ({@link RunEcsTaskOptions.hostGatewayExtraHosts}) into one verbatim
 * `['--add-host', 'name:ip', ...]` list for `docker run`. The host-gateway
 * entry uses a distinct name, so its position relative to the peer entries
 * is irrelevant (docker's resolver matches by name). Pure — exported for
 * the site-level merge test.
 */
export function mergeHostGatewayAddHostFlags(
  addHostFlags: ReadonlyArray<string> | undefined,
  hostGatewayExtraHosts: ReadonlyArray<{ host: string; ip: string }> | undefined
): string[] {
  return [
    ...(addHostFlags ?? []),
    ...(hostGatewayExtraHosts ?? []).flatMap((h) => ['--add-host', `${h.host}:${h.ip}`]),
  ];
}

/**
 * Top-level entry point. Mutates `state` as it makes progress so the
 * caller's `cleanup(state)` can roll back partial side effects on any
 * thrown error.
 */
export async function runEcsTask(
  task: ResolvedEcsTask,
  options: RunEcsTaskOptions,
  state: EcsRunState
): Promise<RunEcsTaskResult> {
  const logger = getLogger();

  if (task.containers.length === 0) {
    throw new EcsTaskRunnerError(
      `Task ${displayIdent(task.taskDefinitionLogicalId)} has no containers — nothing to run.`
    );
  }

  // Issue #961 — an argv element that did not resolve sits in the array as an
  // empty placeholder. The CLI paths refuse it right after resolution; this
  // covers a host that calls the runner directly.
  assertEcsTaskCommandsResolved(task);

  for (const w of task.warnings) logger.warn(w);

  // Build the dependency DAG up front so cyclic configs fail before we
  // touch docker.
  const dag = buildDependencyGraph(task.containers);
  const startOrder = topoSort(dag, task.containers);

  // Under finch's Lima VM a value-less `-e KEY` lands on the limactl argv as
  // `-e KEY=<value>` (#749). Refuse BEFORE any image is prepared, any secret
  // fetched or any resource created, unless the operator opted in. Every
  // container is checked before throwing, so one run names them all.
  const finchRefusals: string[] = [];
  for (const c of task.containers) {
    // A name `appendEnvFlags` will drop (a docker-client var or a malformed
    // name, issue #772) never reaches the limactl argv, so it is not refused.
    // A dynamic-reference env var (#784) becomes plaintext before boot, so it
    // counts here too — decided from the token's syntax, before any fetch.
    const refusal = finchSecretArgvRefusal(
      [
        ...c.secrets.map((s) => s.name),
        // A dropped secret reaches the container only through an override.
        ...(c.droppedSecretNames ?? []).filter((n) =>
          overriddenEnvKeys(options.envOverrides, c.name).includes(n)
        ),
        ...c.sensitiveEnvKeys,
        ...dynamicReferenceEnvKeys(c, options.envOverrides),
      ].filter((n) => !isMalformedEnvKey(n) && !isDockerClientEnvKey(n)),
      { label: 'Container', name: c.name }
    );
    if (refusal !== undefined) finchRefusals.push(refusal);
  }
  if (finchRefusals.length > 0) throw new EcsTaskRunnerError(finchRefusals.join('\n'));

  // A dynamic reference in `Command` / `EntryPoint` / a health-check command
  // would have to be resolved ONTO the `docker run` argv, where any local
  // process can read it. Refuse instead of resolving it there or handing the
  // container the token (issue #784).
  const argvRefusals: string[] = [];
  for (const c of task.containers) {
    const fields: Array<[string, string[] | undefined]> = [
      ['Command', c.command],
      ['EntryPoint', c.entryPoint],
      ['HealthCheck.Command', c.healthCheck?.command],
    ];
    for (const [field, argv] of fields) {
      if (argv?.some((a) => containsDynamicReference(a))) {
        argvRefusals.push(
          `Container ${displayUntrustedValue(c.name)}: ${field} carries a CloudFormation dynamic reference ({{resolve:...}}). ` +
            'cdk-local resolves dynamic references only in Environment, because resolving one here would put the secret on the docker run argv. ' +
            'Move the value into an Environment variable or a Secrets entry.'
        );
      }
    }
  }
  if (argvRefusals.length > 0) throw new EcsTaskRunnerError(argvRefusals.join('\n'));

  // Resolve every container's image. Production callers leave
  // `imagePlanByContainer` undefined — the resolver below walks the asset
  // manifest / ECR / public-image path per image.
  const imagePlan = options.imagePlanByContainer ?? new Map<string, string>();
  if (!options.imagePlanByContainer) {
    await prepareImages(task, imagePlan, options);
  }

  // Resolve every container's secrets in parallel BEFORE network /
  // container boot — any failure short-circuits the whole task. Mirrors
  // the ECS Agent's "fail-fast on missing secret" UX.
  //
  // A secret whose env key `--env-vars` names for this container (or under
  // `Parameters`; a `null` clear included) is NOT fetched (issue #848): the
  // override replaces the value in the container anyway, so the AWS call buys
  // nothing and fails the boot when the caller holds no credentials for the
  // secret's account. The key stays off the `docker run` argv — see
  // `buildDockerRunArgs`.
  const allSecrets: { containerName: string; name: string; valueFrom: string }[] = [];
  for (const c of task.containers) {
    const overridden = new Set(overriddenEnvKeys(options.envOverrides, c.name));
    for (const s of c.secrets) {
      if (overridden.has(s.name)) {
        logger.debug(
          `Secret ${displayIdent(c.name)}.${displayIdent(s.name)} not fetched: --env-vars gives this key.`
        );
        continue;
      }
      allSecrets.push({ containerName: c.name, name: s.name, valueFrom: s.valueFrom });
    }
  }
  const resolvedSecrets = await resolveEcsSecrets(allSecrets, {
    ...(options.region !== undefined && { region: options.region }),
    ...(options.profile !== undefined && { profile: options.profile }),
  });
  const secretsByContainer = groupSecretsByContainer(resolvedSecrets);

  // CloudFormation dynamic references (`{{resolve:...}}`) in container
  // `Environment` values — the same resolver every container-env builder
  // uses (issue #784), fail-fast before any network / container exists, like
  // the Secrets above. Region: the stack owning the task definition.
  const dynamicEnvByContainer = new Map<
    string,
    { env: Record<string, string>; resolvedKeys: string[] }
  >();
  const dynamicRefs = new DynamicReferenceResolver({
    ...(options.profile !== undefined && { profile: options.profile }),
  });
  try {
    for (const c of task.containers) {
      const tokenKeys = new Set(dynamicReferenceEnvKeys(c, options.envOverrides));
      if (tokenKeys.size === 0) continue;
      dynamicEnvByContainer.set(
        c.name,
        await resolveDynamicReferencesInEnv(c.environment, {
          region: firstUsableRegion(options.stackRegion, task.stack.region, options.region),
          label: `Container ${c.name}`,
          skipKeys: new Set(Object.keys(c.environment).filter((k) => !tokenKeys.has(k))),
          resolver: dynamicRefs,
          // Mixed mode: this container's own exceptions route the fetches.
          workload: { containerName: c.name },
        })
      );
    }
  } finally {
    dynamicRefs.dispose();
  }

  // Each container's `AWS_REGION`: a deployed task always has its region in
  // the environment, so not only `--region` but the host variables, the
  // stack's / state record's region and the profile's reach it
  // (go-to-k/cdk-local#925). The container's own `Environment` /
  // `--env-vars` entry still wins (applied after the metadata env).
  const containerRegion = await resolveContainerRegion({
    region: options.region,
    stackRegion: options.stackRegion ?? task.stack?.region,
    stateRegion: options.stateRecordRegion,
    profile: options.profile,
  });

  // Bring the network + sidecar up. From this point on the cleanup
  // path is non-trivial — any failure must `destroyTaskNetwork(state.network)`
  // for runner-owned networks, but caller-owned (shared) networks survive
  // per-task cleanup.
  if (options.existingNetwork) {
    // Option A (design § 5) — `cdkl start-service` creates one
    // shared network at the start of the run; every replica reuses it.
    // The runner marks the state's network as caller-owned so
    // `cleanupEcsRun()` skips teardown (only the CLI tears down once).
    state.network = { ...options.existingNetwork, ownedByCaller: true };
  } else {
    const netCreateOpts: Parameters<typeof createTaskNetwork>[0] = {
      prefix: options.cluster,
      skipPull: options.skipPull,
    };
    if (options.taskCredentials) netCreateOpts.credentials = options.taskCredentials;
    if (options.cluster) netCreateOpts.cluster = options.cluster;
    // A task role pins the AWS-documented 169.254.170.0/24 (no octet):
    // SDKs read `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI` only from
    // 169.254.170.2, so a run that holds that /24 is a conflict, not a
    // reason to move. Without a role nothing needs that address, so the
    // create walks the free /24s from 171 (the walk skips 170), leaving
    // 170 to task-role runs (issue #850).
    if (!options.taskRoleArn) {
      netCreateOpts.subnetOctet = options.subnetOctet ?? SHARED_SVC_SUBNET_OCTET;
    }
    state.network = await createTaskNetwork(netCreateOpts);
  }

  // Realize docker volumes (per-task `Scope: 'task'` are torn down at
  // cleanup; `Scope: 'shared'` would survive but the docs explicitly
  // pin v1 to per-task semantics).
  const volumeByName = await realizeDockerVolumes(task.volumes, state);

  // Issue #357 — auto-remap privileged declared host ports (< 1024) the user
  // did NOT pin via `--host-port` to free high ports, so `docker run` never
  // tries to publish e.g. `127.0.0.1:80:80` (macOS Docker Desktop rejects
  // privileged-port publishing; a < 1024 host port needs root). Skipped when
  // host-port publishing is suppressed (multi-replica — nothing is published).
  let effectiveHostPortOverrides = options.hostPortOverrides;
  let autoRemappedContainerPorts: ReadonlySet<number> | undefined;
  if (!options.skipHostPortPublish) {
    const remaps = await resolvePrivilegedHostPortRemaps({
      task,
      userOverrides: options.hostPortOverrides,
      ephemeralPorts: new Set(options.ephemeralPublishContainerPorts ?? []),
      allocate: options.allocateHostPort ?? pickFreePort,
    });
    const remapKeys = Object.keys(remaps);
    if (remapKeys.length > 0) {
      effectiveHostPortOverrides = { ...options.hostPortOverrides, ...remaps };
      autoRemappedContainerPorts = new Set(remapKeys.map(Number));
    }
  }

  // Merge the Cloud Map peer-discovery `--add-host` flags with the
  // boot-resolved `host.docker.internal:host-gateway` mapping so every
  // container can also reach a server on the host (an `AWS_ENDPOINT_URL_*`
  // local endpoint / tunneled VPC resource). Both are verbatim
  // `['--add-host', 'name:ip', ...]` pairs; the host-gateway entry uses a
  // distinct name so order vs the peer entries is irrelevant.
  const mergedAddHostFlags = mergeHostGatewayAddHostFlags(
    options.addHostFlags,
    options.hostGatewayExtraHosts
  );

  // Pre-compute every container's CMD args so the start loop only does
  // docker calls.
  const dockerCmds = new Map<
    string,
    {
      args: string[];
      sensitiveEnv: Record<string, string>;
      loopbackPorts: number[];
      forwarder?: ReturnType<typeof buildDockerRunArgs>['forwarder'];
    }
  >();
  for (const container of task.containers) {
    const image = imagePlan.get(container.name);
    if (!image) {
      throw new EcsTaskRunnerError(
        `Internal: no resolved image for container ${displayIdent(container.name)}.`
      );
    }
    const dynamic = dynamicEnvByContainer.get(container.name);
    const built = buildDockerRunArgs({
      task,
      container:
        dynamic && dynamic.resolvedKeys.length > 0
          ? {
              ...container,
              environment: dynamic.env,
              sensitiveEnvKeys: [...container.sensitiveEnvKeys, ...dynamic.resolvedKeys],
            }
          : container,
      image,
      network: state.network.networkName,
      volumeByName,
      secrets: secretsByContainer.get(container.name) ?? [],
      envOverrides: options.envOverrides,
      containerHost: options.containerHost,
      roleArn: options.taskRoleArn,
      platformOverride: options.platformOverride,
      region: containerRegion,
      sidecarIp: state.network.sidecarIp,
      ...(options.mixedModeRoleCredentials && {
        mixedModeRoleCredentials: options.mixedModeRoleCredentials,
      }),
      ...(options.taskCredentials && { taskCredentials: options.taskCredentials }),
      ...(options.skipHostPortPublish ? { skipHostPortPublish: true } : {}),
      ...(effectiveHostPortOverrides ? { hostPortOverrides: effectiveHostPortOverrides } : {}),
      ...(autoRemappedContainerPorts ? { autoRemappedContainerPorts } : {}),
      ...(options.ephemeralPublishContainerPorts &&
      options.ephemeralPublishContainerPorts.length > 0
        ? { ephemeralPublishContainerPorts: options.ephemeralPublishContainerPorts }
        : {}),
      ...(mergedAddHostFlags.length > 0 ? { addHostFlags: mergedAddHostFlags } : {}),
      ...((options.networkAliasesByContainer?.get(container.name)?.length ?? 0) > 0
        ? { networkAliases: options.networkAliasesByContainer!.get(container.name)! }
        : {}),
      ...(options.containerNameAliasOmitted?.has(container.name)
        ? { omitContainerNameAlias: true }
        : {}),
      ...(options.profileCredentialsFile && {
        profileCredentialsFile: options.profileCredentialsFile,
      }),
      ...(options.defaultCredentials && { defaultCredentials: options.defaultCredentials }),
    });
    dockerCmds.set(container.name, {
      args: built.args,
      sensitiveEnv: built.sensitiveEnv,
      loopbackPorts: built.loopbackPorts,
      ...(built.forwarder ? { forwarder: built.forwarder } : {}),
    });
    // Warn HERE, in the build loop, so every container's dropped keys are
    // reported even when an earlier container's `docker run` fails (#772).
    if (built.collisions.length > 0) {
      logger.warn(
        describeRefusedSensitiveEnvKeys(
          `Container ${displayUntrustedValue(container.name)}`,
          built.collisions
        )
      );
    }
    for (const ep of built.publishedEndpoints) state.publishedEndpoints.push(ep);
  }

  // Boot containers in dependency order. Each container's `dependsOn`
  // gates its start: START condition needs `docker run` to have
  // returned; COMPLETE / SUCCESS / HEALTHY each wait for the dependency
  // container's lifecycle to reach the matching state. The DAG's
  // `startOrder` is the dependency-respecting topological order; any
  // remaining condition gating fires inside the per-container
  // `awaitDependencies` step.
  const startedByName = new Map<string, { id: string; container: ResolvedEcsContainer }>();
  const logStopperByName = new Map<string, ContainerLogStopper>();
  for (const containerName of startOrder) {
    const container = task.containers.find((c) => c.name === containerName)!;
    await awaitDependencies(container, startedByName);

    const cmd = dockerCmds.get(container.name)!;
    const { sensitiveEnv, loopbackPorts } = cmd;
    let args = cmd.args;
    // Reach a loopback AWS endpoint on the host from inside the container
    // (workload-aws-wiring.ts): a forwarder that OWNS the container's network
    // namespace starts FIRST, and on READY the container joins it, so its
    // first AWS call cannot race the forwarder (issue #878). Without a
    // forwarder (outside `--aws-emulator` a failed one is a warning) the
    // container starts on its own network endpoint.
    const wiring = getActiveWorkloadAwsWiring();
    let joined: EcsRunForwarder | undefined;
    if (cmd.forwarder && wiring && loopbackPorts.length > 0) {
      const fwd = cmd.forwarder;
      const fwdId = await startNamespaceOwnerForwarder({
        name: fwd.name,
        namespace: fwd.namespace,
        ports: loopbackPorts,
        wiring,
        workloadLabel: `container ${displayIdent(container.name)}`,
      });
      if (fwdId !== undefined) {
        joined = { containerName: container.name, name: fwd.name, id: fwdId, joined: false };
        state.forwarders.push(joined);
        args = fwd.args;
      }
    }
    logger.info(
      `Starting container ${displayIdent(container.name)} (image=${displayIdent(imagePlan.get(container.name))})`
    );
    let id: string;
    // Under finch's Lima VM these values reach the limactl argv (#749).
    warnFinchArgvExposure(Object.keys(sensitiveEnv));
    try {
      const { stdout } = await execFileAsync(getDockerCmd(), args, {
        maxBuffer: 10 * 1024 * 1024,
        ...execEnvForSecrets(sensitiveEnv),
      });
      id = stdout.trim();
    } catch (err) {
      const e = err as { stderr?: string; message?: string };
      throw new DockerRunnerError(
        `docker run failed for container ${displayIdent(container.name)}: ${displayToolOutput(e.stderr?.trim() || describeExitWithoutArgv(err))}`
      );
    }
    state.startedContainers.push({ name: container.name, id });
    if (joined) joined.joined = true;
    // Without one, a `--watch` restart attaches a forwarder for exactly the
    // ports this container's env points at (none when the task overrode it).
    else if (wiring) rememberForwardedPorts(id, wiring, loopbackPorts);
    startedByName.set(container.name, { id, container });

    if (!options.detach) {
      const stopper = attachContainerLogStreamer(`[${displayIdent(container.name)}] `, id);
      state.logStoppers.push(stopper);
      logStopperByName.set(container.name, stopper);
    }
  }

  if (options.detach) {
    return { exitCode: 0, state };
  }

  // Issue #366 — every container is up + log streamers attached; signal ready
  // BEFORE blocking on the essential container's exit so a caller (the studio
  // serve-manager) can flip the run to `running`.
  options.onReady?.();

  // Wait for the essential container to exit. AWS-side ECS treats the
  // first `essential: true` container as the task-driving one; cdk-local
  // mirrors that. When no container declares `essential: false`, every
  // container is essential — we use `containers[0]` as the
  // task-driving one.
  const essential = task.containers.find((c) => c.essential) ?? task.containers[0]!;
  const essentialId = startedByName.get(essential.name)?.id;
  if (!essentialId) {
    throw new EcsTaskRunnerError(
      `Essential container ${displayIdent(essential.name)} did not start.`
    );
  }
  const exitCode = await waitForContainerExit(essentialId);
  // Let the essential container's `docker logs -f` relay what it has left
  // before teardown stops it: a container that exits right after starting
  // otherwise loses its output (go-to-k/cdk-local#990).
  await logStopperByName.get(essential.name)?.drain(LOG_DRAIN_TIMEOUT_MS);
  return { exitCode, essentialContainerName: essential.name, state };
}

/**
 * Build the directed graph for `dependsOn` ordering. Each container is
 * a node; an edge `A -> B` means A must start AFTER B. graphlib's
 * topological sort returns B before A so the start loop walks the array
 * in correct order. Cyclic graphs are rejected up front with the
 * offending cycle named.
 */
export function buildDependencyGraph(containers: ResolvedEcsContainer[]): graphlib.Graph {
  const g = new graphlib.Graph({ directed: true });
  for (const c of containers) g.setNode(c.name);
  for (const c of containers) {
    for (const d of c.dependsOn) {
      g.setEdge(c.name, d.containerName);
    }
  }
  const cycles = graphlib.alg.findCycles(g);
  if (cycles.length > 0) {
    throw new EcsTaskRunnerError(
      `Cyclic DependsOn detected: ${cycles.map((c) => c.join(' -> ')).join('; ')}`
    );
  }
  return g;
}

export function topoSort(g: graphlib.Graph, containers: ResolvedEcsContainer[]): string[] {
  // Layered topological sort with template-order tiebreak. Each node's
  // depth = max(depth of nodes it depends on) + 1; nodes with no
  // dependencies are at depth 0. Sorting by (depth, templateIndex)
  // guarantees dependencies are listed before dependents (valid topo
  // order) AND that siblings at the same depth follow the user's
  // template order. The pre-fix double-sort (`topsort.reverse().sort()`)
  // re-ranked globally by template index and could violate topo order
  // when an adversarial template listed a dependent BEFORE its
  // dependency.
  //
  // Edges point dependent -> dependency; a node's depth is one more
  // than the max depth of any node it points to. Cycles are rejected up
  // front in `buildDependencyGraph`, so memoized recursion terminates.
  const depth = new Map<string, number>();
  const computeDepth = (name: string): number => {
    const cached = depth.get(name);
    if (cached !== undefined) return cached;
    let max = -1;
    const successors = g.successors(name) ?? [];
    for (const s of successors) {
      const d = computeDepth(s);
      if (d > max) max = d;
    }
    const result = max + 1;
    depth.set(name, result);
    return result;
  };
  for (const node of g.nodes()) computeDepth(node);

  const byPosition = new Map<string, number>();
  containers.forEach((c, idx) => byPosition.set(c.name, idx));

  return containers
    .map((c) => c.name)
    .filter((n) => depth.has(n))
    .sort((a, b) => {
      const da = depth.get(a)!;
      const db = depth.get(b)!;
      if (da !== db) return da - db;
      return (byPosition.get(a) ?? 0) - (byPosition.get(b) ?? 0);
    });
}

/**
 * Await the dependency conditions for one container. Walks the
 * container's `dependsOn` list in order, blocking on each according to
 * its condition. START is a no-op when the dependency is already in
 * `startedByName` (graphlib has already ordered dependencies before
 * dependents).
 */
async function awaitDependencies(
  container: ResolvedEcsContainer,
  started: Map<string, { id: string; container: ResolvedEcsContainer }>
): Promise<void> {
  for (const dep of container.dependsOn) {
    const entry = started.get(dep.containerName);
    if (!entry) {
      throw new EcsTaskRunnerError(
        `Container ${displayIdent(container.name)} depends on ${displayIdent(dep.containerName)} but the latter never started.`
      );
    }
    switch (dep.condition) {
      case 'START':
        // already started — the topological order guarantees this.
        break;
      case 'COMPLETE':
        await waitForContainerExit(entry.id);
        break;
      case 'SUCCESS': {
        const code = await waitForContainerExit(entry.id);
        if (code !== 0) {
          throw new EcsTaskRunnerError(
            `Container ${displayIdent(container.name)} requires dependency ${displayIdent(dep.containerName)} to exit 0, but it exited ${code}.`
          );
        }
        break;
      }
      case 'HEALTHY':
        await waitForContainerHealthy(entry.id, dep.containerName);
        break;
    }
  }
}

/**
 * Poll `docker inspect --format '{{.State.Health.Status}}'` until the
 * container reports `healthy`, capped at 5 minutes (AWS-side ECS uses
 * the user-declared interval × retries × startPeriod budget but we keep
 * a fixed local cap so a hung healthcheck doesn't block teardown
 * indefinitely).
 */
async function waitForContainerHealthy(containerId: string, displayName: string): Promise<void> {
  const logger = getLogger().child('ecs-runner');
  const deadline = Date.now() + 5 * 60 * 1000;
  let lastStatus = '';
  while (Date.now() < deadline) {
    try {
      const { stdout } = await execFileAsync(getDockerCmd(), [
        'inspect',
        '--format',
        '{{.State.Health.Status}}',
        containerId,
      ]);
      const status = stdout.trim();
      if (status !== lastStatus) {
        logger.debug(`Container ${displayIdent(displayName)} health status: ${status}`);
        lastStatus = status;
      }
      if (status === 'healthy') return;
      if (status === 'unhealthy') {
        throw new EcsTaskRunnerError(
          `Container ${displayIdent(displayName)} health status is 'unhealthy'; aborting before dependents start.`
        );
      }
    } catch (err) {
      if (err instanceof EcsTaskRunnerError) throw err;
      // `docker inspect` may transiently fail right after start; log and retry.
      logger.debug(
        `docker inspect on ${displayIdent(displayName)} failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    await sleep(1000);
  }
  throw new EcsTaskRunnerError(
    `Container ${displayIdent(displayName)} did not become healthy within 5 minutes.`
  );
}

async function waitForContainerExit(containerId: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync(getDockerCmd(), ['wait', containerId], {
      maxBuffer: 1024 * 1024,
    });
    const code = Number.parseInt(stdout.trim(), 10);
    return Number.isFinite(code) ? code : 1;
  } catch (err) {
    const e = err as { stderr?: string; message?: string };
    throw new DockerRunnerError(
      `docker wait failed: ${e.stderr?.trim() || e.message || String(err)}`
    );
  }
}

async function stopContainer(containerId: string, graceSeconds: number): Promise<void> {
  try {
    await execFileAsync(getDockerCmd(), ['stop', '-t', String(graceSeconds), containerId]);
  } catch {
    // Ignore — the subsequent `docker rm -f` covers stuck containers.
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

/**
 * Resolve every container's `Image` to a tag the runner can pass to
 * `docker run`. The map is keyed by container name; entries are
 * populated in parallel up to the asset-manifest bound (single
 * `docker build` for shared assets is left to docker's own cache).
 */
// Exported for unit testing — the `imageOverrideByContainer`
// short-circuit (issue #238) is the load-bearing contract for
// `--image-override` end-to-end, but `runEcsTask` is too heavy to drive
// for a single short-circuit branch (network + secrets + docker run /
// log stream / exit propagation). Exposing `prepareImages` lets us
// behaviourally cover the override branch without booting the full
// task runner.
export async function prepareImages(
  task: ResolvedEcsTask,
  out: Map<string, string>,
  options: RunEcsTaskOptions
): Promise<void> {
  const logger = getLogger().child('ecs-runner');
  // Sequential is fine — most tasks have 1–3 containers and each
  // `docker build` / pull would saturate IO anyway.
  for (const container of task.containers) {
    // Issue #238 — per-container --image-override tag short-circuit.
    // The override engine already built + tagged this image locally;
    // skip the pull / build path entirely so we never `docker pull`
    // a deterministic local-only tag (which doesn't exist in any
    // registry).
    const overrideTag = options.imageOverrideByContainer?.get(container.name);
    if (overrideTag !== undefined) {
      out.set(container.name, overrideTag);
      logger.debug(
        `Container ${displayIdent(container.name)} image=${displayIdent(overrideTag)} (--image-override)`
      );
      continue;
    }
    const image = await prepareOneImage(task, container, options);
    out.set(container.name, image);
    logger.debug(`Container ${displayIdent(container.name)} image=${displayIdent(image)}`);
  }
}

/**
 * The docker platform for every container of an ECS task, resolved once and
 * shared by the image step (build / pull) and `docker run` (#1038): an
 * explicit `--platform` wins, else `RuntimePlatform.CpuArchitecture`
 * (`ARM64` -> `linux/arm64`, `X86_64` -> `linux/amd64`), else `undefined` —
 * no `--platform` at all, so docker uses the host's architecture (and a
 * build uses the asset's own `platform`, when it declares one).
 */
export function resolveEcsTaskPlatform(
  task: Pick<ResolvedEcsTask, 'runtimePlatform'>,
  platformOverride: string | undefined
): string | undefined {
  if (platformOverride) return platformOverride;
  if (task.runtimePlatform) {
    return task.runtimePlatform.cpuArchitecture === 'ARM64' ? 'linux/arm64' : 'linux/amd64';
  }
  return undefined;
}

/**
 * The deterministic local tag of an ECS CDK-asset image:
 * `<prefix>-run-task-<assetHash16>[-<arch>]`. The architecture suffix is the
 * build platform (`linux/arm64` -> `arm64`); absent when the build takes the
 * host's architecture.
 */
export function ecsAssetImageTag(
  assetHash: string | undefined,
  buildPlatform: string | undefined
): string {
  return `${getEmbedConfig().resourceNamePrefix}-run-task-${(assetHash ?? 'single').slice(0, 16)}${platformTagSuffix(buildPlatform)}`;
}

async function prepareOneImage(
  task: ResolvedEcsTask,
  container: ResolvedEcsContainer,
  options: RunEcsTaskOptions
): Promise<string> {
  const image: ResolvedEcsImage = container.image;
  // The SAME platform `buildDockerRunArgs` hands to `docker run`, so the
  // image is built / pulled for the architecture it runs as (#1038).
  const platform = resolveEcsTaskPlatform(task, options.platformOverride);
  switch (image.kind) {
    case 'same-stack-ecr':
      // Issue #847 — no URI to pull. The CLI paths refuse this before any
      // resource exists (`assertEcsTaskImagesResolvable`); this covers a host
      // that calls the runner directly.
      throw new EcsTaskRunnerError(image.unresolvedReason);
    case 'public': {
      await pullImage(image.uri, options.skipPull, platform);
      return image.uri;
    }
    case 'ecr': {
      return pullEcrImage(image.uri, {
        skipPull: options.skipPull,
        ...(platform !== undefined && { platform }),
        workload: { containerName: container.name },
        ...(options.region !== undefined && { region: options.region }),
        ...(options.ecrRoleArn !== undefined && { ecrRoleArn: options.ecrRoleArn }),
        ...(options.profile !== undefined && { profile: options.profile }),
      });
    }
    case 'cdk-asset': {
      const cdkOutDir = task.stack.assetManifestPath
        ? dirname(task.stack.assetManifestPath)
        : undefined;
      if (!cdkOutDir) {
        throw new EcsTaskRunnerError(
          `Container ${displayIdent(container.name)} uses a CDK asset image but the stack has no asset manifest. ` +
            'Re-synthesize the app (without `--output <stale-dir>`) and retry.'
        );
      }
      const loader = new AssetManifestLoader();
      const manifest = await loader.loadStackManifest(task.stack, cdkOutDir);
      if (!manifest) {
        throw new EcsTaskRunnerError(
          `No asset manifest at ${displayUntrustedValue(cdkOutDir)} for stack ${displayStackName(task.stack.stackName)}.`
        );
      }
      const dockerImages = manifest.dockerImages ?? {};
      const entries = Object.entries(dockerImages);
      let asset: { source: import('../types/assets.js').DockerImageAssetSource } | undefined;
      if (image.assetHash && dockerImages[image.assetHash]) {
        asset = dockerImages[image.assetHash];
      } else if (entries.length === 1) {
        asset = entries[0]![1];
      }
      if (!asset) {
        throw new EcsTaskRunnerError(
          `Container ${displayIdent(container.name)} references a CDK asset image but no matching entry was found in cdk.out. ` +
            'Re-synthesize the CDK app and retry.'
        );
      }
      // The build platform is the run platform when one is resolved, else the
      // asset's own `platform` (what `buildDockerImage` falls back to), else
      // the host's. It is part of the tag so `--no-build` never reuses an
      // image built for another architecture (#1038).
      const tag = ecsAssetImageTag(image.assetHash, platform ?? asset.source.platform);
      // Issue #249 / C8 — `--no-build` short-circuit. Skip docker build
      // entirely when the deterministic local tag is already in the
      // registry from an earlier run; error with an actionable message
      // when missing so the user knows to drop `--no-build` or pre-build
      // manually.
      //
      // Reject the cache-hit path when `image.assetHash` is undefined:
      // the tag falls back to `...-single`, which is shared across
      // multiple invocations against unrelated assets. A `--no-build`
      // cache hit on that synthetic key would silently reuse a stale
      // image from an unrelated prior run. Force the user to drop
      // `--no-build` (so the next build seeds a stable hash) or to
      // re-synthesize the CDK app with `assetHash` set.
      if (options.skipBuild === true) {
        const logger = getLogger().child('ecs-runner');
        if (image.assetHash === undefined) {
          throw new LocalInvokeBuildError(
            `Cannot honor --no-build for ECS container ${displayIdent(container.name)}: ` +
              `the asset has no stable assetHash (synthetic tag ${displayIdent(tag)} may collide ` +
              'with unrelated prior runs). Drop --no-build, or re-synthesize with an ' +
              'explicit assetHash on the ContainerImage.fromAsset call.'
          );
        }
        logger.info(
          `Skipping docker build (--no-build) for container ${displayIdent(container.name)}; verifying ${displayIdent(tag)} is in local registry...`
        );
        if (!(await isImageInLocalCache(tag))) {
          throw new LocalInvokeBuildError(
            `image ${displayIdent(tag)} not in local registry and --no-build is set ` +
              `(ECS container ${displayIdent(container.name)}); remove --no-build or run \`docker build\` manually first.`
          );
        }
        logger.debug(
          `Local tag ${displayIdent(tag)} is cached; skipping build for container ${displayIdent(container.name)}.`
        );
        return tag;
      }
      const actualTag = await buildDockerImage(asset, cdkOutDir, {
        tag,
        // The containment bound for `source.directory`: the app's outdir,
        // Stage-aware (go-to-k/cdk-local#745).
        assetOutdir: assetPathDirs(task.stack).assetOutdir,
        ...(platform !== undefined && { platform }),
        wrapError: (stderr: string) =>
          new LocalInvokeBuildError(
            `docker build failed for ECS container ${displayIdent(container.name)} ` +
              `(${displayUntrustedValue(asset.source.directory ?? asset.source.executable?.[0] ?? '')}): ${stderr}`
          ),
        progressLabel: `Building container image for ${displayIdent(container.name)}`,
        workload: { containerName: container.name },
      });
      if (actualTag !== tag) {
        // `executable` source mode returns the script's own tag — re-tag
        // to the deterministic `tag` so the downstream `docker run` finds
        // the image under the expected name. Routed through the shared
        // `runDockerStreaming` helper for consistency with publisher /
        // local-invoke.
        try {
          await runDockerStreaming(['tag', actualTag, tag]);
        } catch (err) {
          const e = err as { stderr?: string; message?: string };
          throw new LocalInvokeBuildError(
            `docker tag failed re-tagging ${displayIdent(actualTag)} → ${displayIdent(tag)} for ECS container ${displayIdent(container.name)}: ${displayToolOutput(e.stderr?.trim() || e.message || String(err))}`
          );
        }
      }
      return tag;
    }
  }
}

/**
 * `docker volume create` for every `DockerVolumeConfiguration` entry.
 * Anonymous + host-path volumes need no create call — they're realized
 * at `docker run` time via `-v <hostPath>:<containerPath>`.
 *
 * Exported for unit testing.
 */
export async function realizeDockerVolumes(
  volumes: ResolvedEcsVolume[],
  state: EcsRunState
): Promise<Map<string, ResolvedEcsVolume & { dockerVolumeName?: string }>> {
  const logger = getLogger().child('ecs-runner');
  const out = new Map<string, ResolvedEcsVolume & { dockerVolumeName?: string }>();
  for (const v of volumes) {
    if (v.kind === 'host') {
      if (v.hostPath && !checkVolumeHostPath(v.hostPath)) {
        logger.warn(
          `Volume ${displayUntrustedValue(v.name)}: host path ${displayUntrustedValue(v.hostPath)} does not exist or is not a directory. ` +
            'Docker will create an anonymous bind mount; create the host path before run-task if you expected to bind-mount it.'
        );
      }
      out.set(v.name, v);
      continue;
    }
    const cfg = v.dockerVolumeConfig;
    const args: string[] = ['volume', 'create'];
    if (cfg?.driver) args.push('--driver', cfg.driver);
    if (cfg?.driverOpts) {
      for (const [k, val] of Object.entries(cfg.driverOpts)) args.push('--opt', `${k}=${val}`);
    }
    if (cfg?.labels) {
      for (const [k, val] of Object.entries(cfg.labels)) args.push('--label', `${k}=${val}`);
    }
    const dockerVolumeName = `${getEmbedConfig().resourceNamePrefix}-${v.name}-${randHex(4)}`;
    args.push(dockerVolumeName);
    try {
      await execFileAsync(getDockerCmd(), args);
      state.dockerVolumeNames.push(dockerVolumeName);
      logger.debug(
        `Created docker volume ${displayIdent(dockerVolumeName)} for task volume ${displayIdent(v.name)}`
      );
    } catch (err) {
      const e = err as { stderr?: string; message?: string };
      throw new DockerRunnerError(
        `docker volume create failed for ${displayIdent(v.name)}: ${displayToolOutput(e.stderr?.trim() || describeExitWithoutArgv(err))}`
      );
    }
    out.set(v.name, { ...v, dockerVolumeName });
  }
  return out;
}

function randHex(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}

/** Env keys a `--env-vars` override names for this container (a `null` clear included). */
function overriddenEnvKeys(
  overrides: RunEcsTaskOptions['envOverrides'],
  containerName: string
): string[] {
  if (!overrides) return [];
  return [
    ...Object.keys(overrides['Parameters'] ?? {}),
    ...Object.keys(overrides[containerName] ?? {}),
  ];
}

/** Env keys whose template value holds a dynamic reference that will be resolved. */
function dynamicReferenceEnvKeys(
  container: ResolvedEcsTask['containers'][number],
  overrides: RunEcsTaskOptions['envOverrides']
): string[] {
  // A `Secrets` entry of the same name replaces the env value in the
  // container, so its token is never what the container receives.
  const skip = new Set([
    ...container.sensitiveEnvKeys,
    ...container.secrets.map((s) => s.name),
    ...overriddenEnvKeys(overrides, container.name),
  ]);
  return Object.keys(container.environment).filter(
    (k) => !skip.has(k) && containsDynamicReference(container.environment[k])
  );
}

function groupSecretsByContainer(
  resolved: ResolvedSecret[]
): Map<string, { name: string; value: string }[]> {
  const out = new Map<string, { name: string; value: string }[]>();
  for (const r of resolved) {
    const arr = out.get(r.containerName) ?? [];
    arr.push({ name: r.name, value: r.value });
    out.set(r.containerName, arr);
  }
  return out;
}

interface BuildDockerRunArgs {
  task: ResolvedEcsTask;
  container: ResolvedEcsContainer;
  image: string;
  network: string;
  volumeByName: Map<string, ResolvedEcsVolume & { dockerVolumeName?: string }>;
  secrets: { name: string; value: string }[];
  envOverrides: Record<string, Record<string, string | null> | undefined> | undefined;
  containerHost: string;
  roleArn: string | undefined;
  platformOverride: string | undefined;
  region: string | undefined;
  /**
   * Optional sidecar IP for the metadata-endpoints sidecar on this
   * task's docker network. Defaults to `169.254.170.2`; `cdk-local
   * start-service` overrides per replica so each replica's containers
   * point at their own sidecar instance.
   */
  sidecarIp?: string;
  /**
   * {@link RunEcsTaskOptions.taskCredentials}. Read only under `--aws-emulator`
   * (not mixed mode): a task role the emulator's STS issued then replaces the
   * emulator's keys in the container env (go-to-k/cdk-local#951).
   */
  taskCredentials?: {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
  };
  /** {@link RunEcsTaskOptions.mixedModeRoleCredentials}. */
  mixedModeRoleCredentials?: {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
  };
  /**
   * Issue #585 — when true, omit EVERY `-p <hostPort>:<containerPort>`
   * flag. Set by `cdkl start-service` for multi-replica services
   * so the 2nd+ replica does not collide on a shared host port (see the
   * matching field on {@link RunEcsTaskOptions} for the full rationale).
   */
  skipHostPortPublish?: boolean;
  /**
   * `--host-port` overrides (`containerPort -> hostPort`); see the
   * matching field on {@link RunEcsTaskOptions}. Includes the privileged-port
   * auto-remaps (issue #357) merged over the user's pins by the caller.
   */
  hostPortOverrides?: Record<number, number>;
  /**
   * Issue #357 — container ports whose `hostPortOverrides` entry is an
   * automatic privileged-port remap (not a user `--host-port` pin), so the
   * publish log labels them "(privileged-port auto-remap)" rather than
   * "(--host-port override)".
   */
  autoRemappedContainerPorts?: ReadonlySet<number>;
  /**
   * Issue #86 v1 — container ports to publish on EPHEMERAL host ports, used by
   * the local ALB front-door. A port is published (as
   * `-p <containerHost>::<port>/<proto>`) only when THIS container declares a
   * matching `portMappings` entry, so the flag lands on the target container
   * even when {@link skipHostPortPublish} dropped the declared mappings. See
   * the matching field on {@link RunEcsTaskOptions}.
   */
  ephemeralPublishContainerPorts?: number[];
  /**
   * Issue #460 — extra `--add-host name:ip` flag pairs forwarded
   * verbatim to `docker run`. Used by the Cloud Map overlay so
   * `<discoveryName>.<namespace>` (and bare ClientAlias short forms)
   * resolve inside this container. Caller is responsible for the
   * flag-pair shape (`['--add-host', 'name:ip', ...]`).
   */
  addHostFlags?: ReadonlyArray<string>;
  /**
   * Issue #460 / design § 5 Option A — extra `--network-alias <alias>`
   * values the runner adds to the `docker run` invocation. Used by
   * `cdkl start-service` shared-network mode so peers can reach
   * this container by its Service Connect discoveryName / ClientAlias
   * / fqdn via docker's built-in DNS server. The container's
   * `--name`-derived alias is ALWAYS added (line 813); these are
   * additional aliases registered alongside it.
   */
  networkAliases?: ReadonlyArray<string>;
  /**
   * Issue #805 — skip the `--network-alias <container.name>` this
   * builder otherwise always adds (see `containerNameAliasOmitted`).
   */
  omitContainerNameAlias?: boolean;
  /**
   * ECS analogue of the Lambda-container credential fix — bind-mounts
   * a host-side AWS shared credentials file (one `[<profileName>]`
   * INI section) read-only into the container and sets
   * `AWS_SHARED_CREDENTIALS_FILE` + `AWS_PROFILE` env vars so handler
   * code calling `fromIni({ profile })` resolves to the same creds
   * the metadata sidecar serves. When undefined (the default), no
   * mount / env vars are emitted — `--profile` is forwarded to the
   * sidecar only.
   */
  profileCredentialsFile?: { hostPath: string; containerPath: string; profileName: string };
  /**
   * Credentials set as `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` /
   * `AWS_SESSION_TOKEN` in every container whose env has no
   * `AWS_ACCESS_KEY_ID` after the template and `--env-vars` (issue #883:
   * `run-task` with no credential flag passes the host's default chain).
   * The values ride docker's value-from-process-env form, never argv, and
   * are replaced under `--aws-emulator`.
   */
  defaultCredentials?: { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
}

/**
 * Parse `--host-port <containerPort>=<hostPort>` overrides into a
 * `containerPort -> hostPort` map.
 *
 * By default cdk-local publishes a container port on the SAME host port
 * (`host == container`), which is predictable but fails on macOS for
 * privileged ports (< 1024): Docker Desktop binds those through the
 * `com.docker.vmnetd` privileged helper, which prompts for an admin
 * password and fails when cancelled. Rather than silently changing the
 * host port, the user opts in explicitly — e.g. `--host-port 80=8080`
 * publishes the container's port 80 on host port 8080.
 *
 * Repeatable; each value is `<containerPort>=<hostPort>` with both in
 * 1-65535. Throws on a malformed value so the CLI surfaces a clear error.
 */
export function parseHostPortOverrides(values: string[] | undefined): Record<number, number> {
  const out: Record<number, number> = {};
  for (const raw of values ?? []) {
    const m = /^(\d+)=(\d+)$/.exec(raw.trim());
    if (!m) {
      throw new Error(
        `Invalid --host-port '${raw}'. Expected <containerPort>=<hostPort> (e.g. 80=8080).`
      );
    }
    const containerPort = Number(m[1]);
    const hostPort = Number(m[2]);
    for (const [label, p] of [
      ['container', containerPort],
      ['host', hostPort],
    ] as const) {
      if (p < 1 || p > 65535) {
        throw new Error(`Invalid --host-port '${raw}': ${label} port must be 1-65535.`);
      }
    }
    out[containerPort] = hostPort;
  }
  return out;
}

/**
 * Issue #357 — auto-remap privileged declared host ports to free high host
 * ports so `docker run` never tries to publish e.g. `127.0.0.1:80:80`.
 *
 * For each container port whose DECLARED host port (`hostPort ?? containerPort`)
 * is privileged (`< 1024`), is NOT already pinned by a user `--host-port`
 * override, and is NOT an ephemeral front-door port, a free high host port is
 * allocated and recorded as an additional override. A loud WARN names the remap
 * and the `--host-port` escape hatch so the change is never silent. The
 * returned map is keyed by containerPort and meant to be merged OVER the user
 * overrides (which always win).
 *
 * Why: macOS Docker Desktop rejects publishing a privileged host port through
 * the `com.docker.vmnetd` helper, and a `< 1024` host port needs root on Linux
 * — so a single-replica `start-service` / `run-task` / `start-alb` publish of a
 * task definition that declares container port 80 used to fail at `docker run`.
 * Remapping makes it work out of the box; the user can still pin a specific
 * (even privileged) port with `--host-port`.
 *
 * Pure except for the injected `allocate` (a free-host-port finder). Callers
 * skip this entirely when host-port publishing is suppressed (multi-replica).
 * One remap per containerPort (the override map is flat / keyed by container
 * port), matching the existing `--host-port` semantics.
 *
 * Applied automatically by `runEcsTask`; exported (no leading underscore) so the
 * unit tests can assert the remap decisions directly with an injected allocator.
 */
export async function resolvePrivilegedHostPortRemaps(opts: {
  task: ResolvedEcsTask;
  userOverrides: Record<number, number> | undefined;
  ephemeralPorts: ReadonlySet<number>;
  allocate: () => Promise<number>;
}): Promise<Record<number, number>> {
  const { task, userOverrides, ephemeralPorts, allocate } = opts;
  const remaps: Record<number, number> = {};
  const seen = new Set<number>();
  for (const container of task.containers) {
    for (const pm of container.portMappings) {
      const cp = pm.containerPort;
      if (seen.has(cp)) continue; // one remap per container port (flat override map)
      if (ephemeralPorts.has(cp)) continue; // front-door ephemeral publish, not a fixed bind
      if (userOverrides && userOverrides[cp] !== undefined) continue; // user pinned it explicitly
      const declaredHostPort = pm.hostPort ?? cp;
      if (declaredHostPort >= 1024) continue; // not privileged — leave it
      seen.add(cp);
      const freePort = await allocate();
      remaps[cp] = freePort;
      getLogger()
        .child('ecs')
        .warn(
          `Container ${displayIdent(container.name)} container port ${cp} declares a privileged host port ` +
            `${declaredHostPort}, which cannot be published locally (macOS Docker Desktop rejects ` +
            `privileged-port publishing; a host port < 1024 needs root). Auto-remapped to host port ` +
            `${freePort}. Pass --host-port ${cp}=<hostPort> to pin a specific host port.`
        );
    }
  }
  return remaps;
}

/**
 * Env keys that name a container's own credential source. When any is set,
 * `defaultCredentials` is not filled in (issue #883).
 */
const OWN_CREDENTIAL_SOURCE_KEYS = [
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_PROFILE',
  'AWS_SHARED_CREDENTIALS_FILE',
  'AWS_WEB_IDENTITY_TOKEN_FILE',
  'AWS_CONTAINER_CREDENTIALS_FULL_URI',
  'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
] as const;

/**
 * Build the full `docker run -d` argument list for one container.
 * Exported (no-leading-underscore) so the unit tests can assert against
 * the shape directly without spawning a process.
 */
export function buildDockerRunArgs(opts: BuildDockerRunArgs): {
  args: string[];
  sensitiveEnv: Record<string, string>;
  /** Sensitive keys refused by {@link appendEnvFlags} (issue #772); names only. */
  collisions: string[];
  publishedEndpoints: PublishedHostEndpoint[];
  /** Loopback ports the final env still points at (the forwarder serves them). */
  loopbackPorts: number[];
  /**
   * Set when {@link loopbackPorts} is non-empty: the loopback forwarder that
   * OWNS this container's network namespace (issue #878). The runner starts it
   * first and, on READY, runs {@link forwarder.args} -- this same container
   * joined to the forwarder with `--network container:<name>` -- in place of
   * `args`, so the app's first AWS call cannot race the forwarder.
   */
  forwarder?: {
    /** The forwarder container's name (`<container docker name>-awsfwd`). */
    name: string;
    /** What Docker refuses on a `--network container:` joiner, carried by the forwarder. */
    namespace: LoopbackForwarderNamespace;
    /** This container's `docker run` argv joined to the forwarder's namespace. */
    args: string[];
  };
} {
  const { task, container, image, network, volumeByName, secrets, containerHost, roleArn } = opts;
  // `args` runs the container on its own network endpoint. `joinArgs` runs the
  // same container in the loopback forwarder's namespace: every flag Docker
  // refuses with `--network container:<id>` (`--network-alias`, `-p`,
  // `--add-host`, `--link`) goes to the forwarder's namespace instead. A flag
  // pushed through `both` reaches both argvs.
  const args: string[] = ['run', '-d'];
  const joinArgs: string[] = ['run', '-d'];
  const both = (...xs: string[]): void => {
    args.push(...xs);
    joinArgs.push(...xs);
  };
  const ownerAliases: string[] = [];
  const ownerPublish: string[] = [];
  const ownerAddHosts: string[] = [];
  const ownerLinks: string[] = [];
  const publishedEndpoints: PublishedHostEndpoint[] = [];

  // Stable name so siblings can reach this container via DNS.
  const dockerName = `${getEmbedConfig().resourceNamePrefix}-${task.family}-${container.name}-${randHex(3)}`;
  const forwarderName = `${dockerName}-awsfwd`;
  both('--name', dockerName);
  args.push('--network', network);
  joinArgs.push('--network', `container:${forwarderName}`);
  if (!opts.omitContainerNameAlias) {
    args.push('--network-alias', container.name);
    ownerAliases.push(container.name);
  }

  // Issue #460 / design § 5 Option A — extra `--network-alias` for
  // every Service Connect discoveryName / ClientAlias short-form /
  // fqdn this container should be reachable as. With a shared docker
  // network across all services in the CLI run, peers resolve any
  // alias via docker's built-in DNS server — no extra DNS sidecar
  // needed. De-duplicated against the `container.name` alias above.
  if (opts.networkAliases && opts.networkAliases.length > 0) {
    const seen = new Set<string>([container.name]);
    for (const a of opts.networkAliases) {
      if (!seen.has(a)) {
        args.push('--network-alias', a);
        ownerAliases.push(a);
        seen.add(a);
      }
    }
  }

  // Issue #460 — Cloud Map / Service Connect overlay. The
  // `--add-host` flags here come from the in-process CloudMapRegistry
  // populated by the service runner after each peer replica boots.
  // Multi-replica routing is approximated as "first registered
  // endpoint per fqdn" — full multi-instance DNS rotation requires
  // the deferred DNS-sidecar option (§6 of the design).
  if (opts.addHostFlags && opts.addHostFlags.length > 0) {
    for (const f of opts.addHostFlags) args.push(f);
    // Verbatim `['--add-host', 'name:ip', ...]` pairs: the values go to the owner.
    for (let i = 0; i + 1 < opts.addHostFlags.length; i++) {
      if (opts.addHostFlags[i] === '--add-host') ownerAddHosts.push(opts.addHostFlags[++i]!);
    }
  }

  const resolvedPlatform = resolveEcsTaskPlatform(task, opts.platformOverride);
  if (resolvedPlatform) {
    both('--platform', resolvedPlatform);
    // An ECS task container threads `--platform` too (RuntimePlatform /
    // override), but runs via execFileAsync rather than runDetached — so
    // surface CPU emulation here as well: a Swift/Rust ECS task can die
    // under emulation with the same opaque `exec format error`.
    warnIfEmulatedPlatform(resolvedPlatform, { label: `${task.family}/${container.name}` });
  }

  // Issue #585 — multi-replica services skip the host-port publish.
  // N replicas of one service all map the same container port; binding
  // a fixed host port makes the 2nd+ replica fail with `port is already
  // allocated`. Peer comms still works via container IP / network alias
  // on the shared docker network (production-like — real ECS Service
  // Connect tasks have per-task ENIs and never share a host port).
  // Ports that are published ephemerally for the front-door (below) must NOT
  // also get the fixed declared publish — otherwise a single-replica ALB
  // service would bind the same container port TWICE (`-p host:80:80` AND
  // `-p host::80`), and `getPublishedHostPort` could read the fixed binding
  // instead of the ephemeral one. The ephemeral publish is the front-door's
  // sole binding for these ports.
  const ephemeralPorts = new Set(opts.ephemeralPublishContainerPorts ?? []);
  if (!opts.skipHostPortPublish) {
    for (const pm of container.portMappings) {
      if (ephemeralPorts.has(pm.containerPort)) continue;
      const declaredHostPort = pm.hostPort ?? pm.containerPort;
      const hostPort = opts.hostPortOverrides?.[pm.containerPort] ?? declaredHostPort;
      const overridden = hostPort !== declaredHostPort;
      const autoRemapped = opts.autoRemappedContainerPorts?.has(pm.containerPort) ?? false;
      const overrideNote = autoRemapped
        ? ' (privileged-port auto-remap)'
        : overridden
          ? ' (--host-port override)'
          : '';
      getLogger()
        .child('ecs')
        .info(
          `Container ${displayIdent(container.name)} container port ${pm.containerPort} published on ` +
            `${formatAuthority(containerHost, hostPort)}${overrideNote}. ` +
            `Reach it at ${formatAuthority(containerHost, hostPort)}.`
        );
      const publish = `${containerHost}:${hostPort}:${pm.containerPort}/${pm.protocol}`;
      args.push('-p', publish);
      ownerPublish.push(publish);
      publishedEndpoints.push({
        containerName: container.name,
        containerPort: pm.containerPort,
        host: containerHost,
        hostPort,
        protocol: pm.protocol,
        overridden,
      });
    }
  }

  // Issue #86 v1 — ALB front-door ephemeral publish. For each requested
  // target container port that THIS container actually declares, publish it on
  // a docker-assigned ephemeral host port (`-p <host>::<port>/<proto>`),
  // independent of skipHostPortPublish. N replicas can each publish the same
  // container port without colliding because the host port is unallocated; the
  // service runner discovers the assigned port via `getPublishedHostPort` and
  // round-robins the front-door to it.
  if (ephemeralPorts.size > 0) {
    const alreadyEphemeral = new Set<number>();
    for (const pm of container.portMappings) {
      if (!ephemeralPorts.has(pm.containerPort) || alreadyEphemeral.has(pm.containerPort)) continue;
      alreadyEphemeral.add(pm.containerPort);
      const publish = `${containerHost}::${pm.containerPort}/${pm.protocol}`;
      args.push('-p', publish);
      ownerPublish.push(publish);
    }
  }

  // Bind-mount the host-side profile credentials file read-only at the
  // fixed in-container path so `fromIni({
  // profile })` handlers resolve to the same creds the sidecar
  // serves. The `:ro` flag is load-bearing: a compromised handler
  // must not be able to tamper with the host-side temp file. Set
  // BEFORE the user's own `MountPoints` so a (malformed) user mount
  // that targets `/cdk-local-aws/credentials` doesn't shadow the
  // creds file — docker honors mount-order by container path
  // uniqueness; a later mount at the same target would fail or shadow.
  // The process-wide AWS wiring (workload-aws-wiring.ts): under
  // `--aws-emulator` no host credential file reaches the container.
  const wiring = getActiveWorkloadAwsWiring();
  // A mixed-mode container keeping no "real-aws" exception gets the emulator's
  // keys only, so judge on the env it will end up with (template, then the
  // `--env-vars` layers, as assembled below).
  const previewEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(container.environment)) defineOwnKey(previewEnv, k, v);
  if (opts.envOverrides) {
    applyEnvOverrideMap(previewEnv, opts.envOverrides['Parameters']);
    applyEnvOverrideMap(previewEnv, opts.envOverrides[container.name]);
  }
  const profileCredentialsFile = workloadGetsEmulatorKeysOnly(previewEnv, wiring)
    ? undefined
    : opts.profileCredentialsFile;
  if (profileCredentialsFile) {
    both('-v', `${profileCredentialsFile.hostPath}:${profileCredentialsFile.containerPath}:ro`);
  }
  for (const m of wiring?.mounts ?? []) {
    if (!container.mountPoints.some((mp) => mp.containerPath === m.containerPath)) {
      both('-v', `${m.hostPath}:${m.containerPath}:ro`);
    }
  }

  // Mounts: walk the container's `MountPoints` and look up the matching
  // volume to decide bind-mount vs docker volume.
  for (const mp of container.mountPoints) {
    const v = volumeByName.get(mp.sourceVolume);
    if (!v) continue;
    if (v.kind === 'host') {
      if (v.hostPath) {
        const ro = mp.readOnly ? ':ro' : '';
        both('-v', `${v.hostPath}:${mp.containerPath}${ro}`);
      } else {
        // Anonymous: only the container path, docker manages the volume.
        both('-v', mp.containerPath);
      }
    } else {
      const name = v.dockerVolumeName ?? v.name;
      const ro = mp.readOnly ? ':ro' : '';
      both('-v', `${name}:${mp.containerPath}${ro}`);
    }
  }

  // Env precedence (highest wins):
  //   1. function-specific `--env-vars` entry
  //   2. global `Parameters` `--env-vars` entry
  //   3. resolved secrets
  //   4. template literal env
  //   5. forwarded AWS endpoint / CA entries (workload-aws-wiring, `forward` mode)
  //   6. profile credentials file env (AWS_SHARED_CREDENTIALS_FILE / AWS_PROFILE)
  //   7. metadata sidecar env (sidecar URL / role URL)
  // Default-chain credentials (`defaultCredentials`) then fill an env that
  // names no credential source of its own. `--aws-emulator` is applied after all of them and wins over every layer.
  let finalEnv: Record<string, string> = {};
  const metaEnv = buildMetadataEnv({
    containerName: container.name,
    ...(roleArn !== undefined && { roleArn }),
    ...(opts.region !== undefined && { region: opts.region }),
    ...(opts.sidecarIp !== undefined && { sidecarIp: opts.sidecarIp }),
  });
  Object.assign(finalEnv, metaEnv);
  // Mixed mode with a task role: the sidecar serves the emulator's keys, and
  // the real role reaches only a container that keeps an exception, as env.
  if (
    opts.mixedModeRoleCredentials &&
    wiring?.mixed &&
    !workloadGetsEmulatorKeysOnly(previewEnv, wiring)
  ) {
    delete finalEnv['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'];
    finalEnv['AWS_ACCESS_KEY_ID'] = opts.mixedModeRoleCredentials.accessKeyId;
    finalEnv['AWS_SECRET_ACCESS_KEY'] = opts.mixedModeRoleCredentials.secretAccessKey;
    if (opts.mixedModeRoleCredentials.sessionToken) {
      finalEnv['AWS_SESSION_TOKEN'] = opts.mixedModeRoleCredentials.sessionToken;
    }
  }
  // Point the container's SDK chain at the bind-mounted credentials file
  // so `fromIni({ profile })` calls inside
  // the handler resolve to the same creds. `AWS_PROFILE` makes
  // `fromIni()` (no explicit arg) ALSO use this profile. Sits ABOVE
  // template / secret / --env-vars overrides so a user template that
  // sets its own `AWS_PROFILE` (e.g. for a different in-container
  // chain) still wins.
  if (profileCredentialsFile) {
    finalEnv['AWS_SHARED_CREDENTIALS_FILE'] = profileCredentialsFile.containerPath;
    finalEnv['AWS_PROFILE'] = profileCredentialsFile.profileName;
  }
  // Forwarded endpoint / CA entries sit BELOW the template and `--env-vars`,
  // so a value the task declares wins.
  if (wiring?.mode === 'forward') {
    for (const [k, v] of Object.entries(wiring.env)) defineOwnKey(finalEnv, k, v);
  }
  // Own-key copies, not `Object.assign` / assignment: both go through
  // [[Set]], so an env var or secret literally named `__proto__` would hit
  // Object.prototype's setter and never reach the container (issue #769).
  for (const [k, v] of Object.entries(container.environment)) defineOwnKey(finalEnv, k, v);
  for (const s of secrets) defineOwnKey(finalEnv, s.name, s.value);

  const overrides = opts.envOverrides;
  if (overrides) {
    applyEnvOverrideMap(finalEnv, overrides['Parameters']);
    applyEnvOverrideMap(finalEnv, overrides[container.name]);
  }
  // Default-chain credentials fill an env that names no credential source of
  // its own (a template / `--env-vars` key, profile, credentials file, web
  // identity or container-credentials URI), which then wins as a whole. An
  // `--env-vars` `"AWS_ACCESS_KEY_ID": null` opts the container out
  // (issue #883).
  const defaultCredentials = opts.defaultCredentials;
  const optedOut = [overrides?.['Parameters'], overrides?.[container.name]].some(
    (m) =>
      m !== undefined && Object.hasOwn(m, 'AWS_ACCESS_KEY_ID') && m['AWS_ACCESS_KEY_ID'] === null
  );
  if (
    defaultCredentials &&
    wiring?.mode !== 'emulator' &&
    !optedOut &&
    !OWN_CREDENTIAL_SOURCE_KEYS.some((k) => finalEnv[k])
  ) {
    finalEnv['AWS_ACCESS_KEY_ID'] = defaultCredentials.accessKeyId;
    finalEnv['AWS_SECRET_ACCESS_KEY'] = defaultCredentials.secretAccessKey;
    if (defaultCredentials.sessionToken) {
      finalEnv['AWS_SESSION_TOKEN'] = defaultCredentials.sessionToken;
    }
  }
  // `--aws-emulator` is forced last: the endpoint, its credentials only,
  // and the scrub of every variable that could reach real credentials.
  // Under `forward` the entries were applied above; only the region mirror
  // (AWS_DEFAULT_REGION next to AWS_REGION) is left to do here.
  if (wiring) {
    // `--assume-task-role` under `--aws-emulator` (go-to-k/cdk-local#951): the
    // task role's credentials the EMULATOR's STS issued take the emulator
    // keys' place, so the container runs as the role there (env credentials
    // outrank the metadata endpoint, which serves the same role). Any other
    // credential is replaced by the emulator's keys.
    const emulatorRole =
      wiring.mode === 'emulator' ? emulatorIssuedCredentials(opts.taskCredentials) : undefined;
    finalEnv = applyWorkloadAwsWiringToEnv(
      finalEnv,
      wiring.mode === 'emulator'
        ? emulatorRole
          ? { ...wiring, emulatorCredentials: emulatorRole }
          : wiring
        : { ...wiring, env: {} }
    );
    // Under --aws-emulator, a real SQS host is unreachable from a container
    // whose SQS goes to the emulator (go-to-k/cdk-local#947). On a joiner the
    // entries go to the namespace owner, whose `/etc/hosts` it shares.
    for (const h of awsEmulatorSqsHostBlocks(finalEnv, wiring)) {
      const mapping = `${h.host}:${h.ip}`;
      args.push('--add-host', mapping);
      ownerAddHosts.push(mapping);
    }
  }

  // Resolved secret values (and any AWS credentials that landed in the
  // env) route through docker's value-from-process-env form (`-e KEY`,
  // value supplied via the spawned docker process's env) so they never
  // appear in `docker run`'s argv. Non-secret config keeps `-e KEY=VALUE`.
  const sensitiveEnvKeys = new Set<string>(SENSITIVE_ENV_KEYS);
  for (const s of secrets) sensitiveEnvKeys.add(s.name);
  // A declared secret that `--env-vars` overrode was never fetched (issue
  // #848), so it is absent from `secrets`; the value the override supplies
  // for it is still treated as a secret and kept off the argv.
  for (const s of container.secrets) sensitiveEnvKeys.add(s.name);
  // Same for a declared secret the resolver dropped (intrinsic ValueFrom, no
  // state source): an `--env-vars` value for it is still a secret.
  for (const n of container.droppedSecretNames ?? []) sensitiveEnvKeys.add(n);
  // Env keys that resolved to a decrypted SecureString SSM parameter
  // (issue #99) — same off-argv treatment as secrets.
  for (const k of container.sensitiveEnvKeys) sensitiveEnvKeys.add(k);
  const envFlags: string[] = [];
  const { passthrough: sensitiveEnv, collisions } = appendEnvFlags(
    envFlags,
    finalEnv,
    sensitiveEnvKeys
  );
  both(...envFlags);

  if (container.user) both('--user', container.user);
  if (container.privileged) both('--privileged');
  if (container.readonlyRootFilesystem) both('--read-only');
  if (container.workingDirectory) both('--workdir', container.workingDirectory);
  for (const u of container.ulimits) {
    both('--ulimit', `${u.name}=${u.softLimit}:${u.hardLimit}`);
  }
  for (const link of container.links) {
    args.push('--link', link);
    ownerLinks.push(link);
  }

  if (container.healthCheck) {
    both('--health-cmd', shellJoin(container.healthCheck.command));
    if (container.healthCheck.interval !== undefined) {
      both('--health-interval', `${container.healthCheck.interval}s`);
    }
    if (container.healthCheck.timeout !== undefined) {
      both('--health-timeout', `${container.healthCheck.timeout}s`);
    }
    if (container.healthCheck.retries !== undefined) {
      both('--health-retries', String(container.healthCheck.retries));
    }
    if (container.healthCheck.startPeriod !== undefined) {
      both('--health-start-period', `${container.healthCheck.startPeriod}s`);
    }
  }

  // EntryPoint maps the same way as docker — first item to --entrypoint,
  // the rest become positional args before CMD.
  let entryPointTail: string[] = [];
  if (container.entryPoint && container.entryPoint.length > 0) {
    both('--entrypoint', container.entryPoint[0]!);
    entryPointTail = container.entryPoint.slice(1);
  }

  both(...noImplicitEcrPullArgs(image), image, ...entryPointTail, ...(container.command ?? []));
  const loopbackPorts = wiring ? effectiveLoopbackPorts(finalEnv, wiring) : [];
  return {
    args,
    sensitiveEnv,
    collisions,
    publishedEndpoints,
    loopbackPorts,
    ...(loopbackPorts.length > 0 && {
      forwarder: {
        name: forwarderName,
        namespace: {
          network,
          networkAliases: ownerAliases,
          publish: ownerPublish,
          addHosts: ownerAddHosts,
          links: ownerLinks,
        },
        args: joinArgs,
      },
    }),
  };
}

/**
 * Quote each arg for `docker --health-cmd`. Docker's healthcheck takes
 * a single string which is passed to `/bin/sh -c`, so multi-word commands
 * need to be space-joined. We escape single quotes / `$` characters to
 * avoid shell injection from CFn-supplied values.
 */
function shellJoin(parts: string[]): string {
  return parts
    .map((p) => {
      if (/^[A-Za-z0-9_\-./=:]+$/.test(p)) return p;
      return `'${p.replace(/'/g, "'\\''")}'`;
    })
    .join(' ');
}

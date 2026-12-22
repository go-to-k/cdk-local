import { getLogger } from '../utils/logger.js';
import { resolveEcsTaskPlatform } from './ecs-task-platform.js';
import { singleFlight } from '../utils/single-flight.js';
import {
  cleanupEcsRun,
  createEcsRunState,
  runEcsTask,
  type EcsRunState,
  type RunEcsTaskOptions,
} from './ecs-task-runner.js';
import type { ResolvedEcsService } from './ecs-service-resolver.js';
import type { CloudMapRegistry, RegistrationHandle } from './cloud-map-registry.js';
import type { CloudMapIndex } from './cloud-map-resolver.js';
import type { FrontDoorEndpointPool } from './front-door-pool.js';
import { getContainerNetworkIp, getPublishedHostPort } from './docker-inspect.js';
import { SHARED_SVC_SUBNET_OCTET, type TaskNetwork } from './ecs-network.js';
import { getEmbedConfig } from './embed-config.js';
import { flattenToOneLine } from './credential-error.js';
import { attachContainerLogStreamer } from './container-log-streamer.js';
import { formatAuthority } from '../utils/url-authority.js';
import { displayIdent, displayStackName } from '../utils/ident-display.js';

export class EcsServiceRunnerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EcsServiceRunnerError';
    Object.setPrototypeOf(this, EcsServiceRunnerError.prototype);
  }
}

export const SOFT_RELOAD_COMPLETION_LOG_SUFFIX =
  'restart + TCP-ready probe complete; Cloud Map + front-door re-published.';

/**
 * Must not contain the success suffix's wording: --watch scripts grep that to detect a passed
 * probe.
 */
const SOFT_RELOAD_PROBE_TIMEOUT_LOG_SUFFIX =
  'restarted, but the TCP-ready probe timed out; Cloud Map + front-door re-published anyway.';

export interface ServiceRunnerOptions {
  maxTasks: number;
  restartPolicy: 'on-failure' | 'always' | 'none';
  taskOptions: RunEcsTaskOptions;
  discovery?: ServiceDiscoveryContext;
  frontDoor?: FrontDoorRunnerContext;
  streamLogs?: boolean;
}

export interface FrontDoorRunnerContext {
  pools: ReadonlyArray<{
    pool: FrontDoorEndpointPool;
    targetContainerName: string;
    targetContainerPort: number;
  }>;
}

export interface ServiceDiscoveryContext {
  registry: CloudMapRegistry;
  cloudMapIndexByStack: ReadonlyMap<string, CloudMapIndex>;
  sharedNetwork?: TaskNetwork;
}

export interface ServiceReplicaInstance {
  index: number;
  /**
   * Generation 0 adds no name or owner-key suffix; later ones do, so a shadow can coexist with the
   * old replica.
   */
  generation: number;
  state: EcsRunState;
  restartCount: number;
  shuttingDown: boolean;
  cloudMapHandles: RegistrationHandle[];
  frontDoorOwnerKey: string | undefined;
  inFlightBoot: Promise<void> | undefined;
  softReloadInProgress?: boolean;
  withheldAliasContainers?: string[];
  softReloadGeneration?: number;
  lastDeployedAssetHash?: string | undefined;
  deployedPlatform?: string | undefined;
  lastError?: Error;
}

export interface ServiceRunState {
  replicas: ServiceReplicaInstance[];
  shuttingDown: boolean;
}

export function createServiceRunState(): ServiceRunState {
  return { replicas: [], shuttingDown: false };
}

export function computeReplicaCount(desiredCount: number, maxTasks: number): number {
  if (maxTasks < 1) {
    throw new EcsServiceRunnerError(
      `--max-tasks must be >= 1 (got ${maxTasks}); local dev needs at least one running replica.`
    );
  }
  if (desiredCount <= 0) return 1;
  return Math.min(desiredCount, maxTasks);
}

export function backoffDelayMs(restartCount: number): number {
  const base = 1000;
  const cap = 30_000;
  const factor = Math.pow(2, Math.min(restartCount, 10));
  return Math.min(base * factor, cap);
}

/** Octets 170..253 minus 171, which is reserved for the shared-service network. */
export const SUBNET_ALLOCATOR_RANGE = 83;

export function pickSubnetOctet(index: number): number {
  const slot = ((index % SUBNET_ALLOCATOR_RANGE) + SUBNET_ALLOCATOR_RANGE) % SUBNET_ALLOCATOR_RANGE;
  const base = 170;
  const candidate = base + slot;
  return candidate < SHARED_SVC_SUBNET_OCTET ? candidate : candidate + 1;
}

export function shouldRestart(
  exitCode: number,
  policy: ServiceRunnerOptions['restartPolicy']
): boolean {
  if (policy === 'none') return false;
  if (policy === 'always') return true;
  return exitCode !== 0;
}

export async function startEcsService(
  service: ResolvedEcsService,
  options: ServiceRunnerOptions,
  runState: ServiceRunState
): Promise<ServiceController> {
  const logger = getLogger().child('ecs-service');
  for (const w of service.warnings) logger.warn(w);

  const replicaCount = computeReplicaCount(service.desiredCount, options.maxTasks);
  if (replicaCount < service.desiredCount) {
    logger.warn(
      `Service ${displayIdent(service.serviceName)} template DesiredCount=${service.desiredCount} exceeds ` +
        `--max-tasks=${options.maxTasks}; running ${replicaCount} replica(s) locally. ` +
        'Raise --max-tasks to lift the cap, or accept the reduced concurrency for local dev.'
    );
  }
  logger.info(
    `Starting ECS service ${displayIdent(service.serviceName)} with ${replicaCount} replica(s) ` +
      `(restartPolicy=${options.restartPolicy})`
  );

  for (let i = 0; i < replicaCount; i++) {
    const instance: ServiceReplicaInstance = {
      index: i,
      generation: 0,
      state: createEcsRunState(),
      restartCount: 0,
      shuttingDown: false,
      inFlightBoot: undefined,
      cloudMapHandles: [],
      frontDoorOwnerKey: undefined,
    };
    runState.replicas.push(instance);
    const bootPromise = bootReplica(service, options, instance);
    instance.inFlightBoot = bootPromise;
    try {
      await bootPromise;
    } catch (err) {
      instance.lastError = err instanceof Error ? err : new Error(String(err));
      throw new EcsServiceRunnerError(
        `Failed to boot replica ${i} of service ${displayIdent(service.serviceName)}: ` +
          `${instance.lastError.message}`
      );
    } finally {
      instance.inFlightBoot = undefined;
    }
  }

  for (const instance of runState.replicas) {
    void watchReplica(service, options, instance, runState);
  }

  return new ServiceController(service, runState, options);
}

export class ServiceController {
  readonly service: ResolvedEcsService;
  readonly runState: ServiceRunState;
  readonly options: ServiceRunnerOptions;
  private shutdownResolve: (() => void) | undefined;
  private shutdownPromise: Promise<void>;
  private readonly runShutdown: () => Promise<void>;

  constructor(
    service: ResolvedEcsService,
    runState: ServiceRunState,
    options: ServiceRunnerOptions
  ) {
    this.service = service;
    this.runState = runState;
    this.options = options;
    this.shutdownPromise = new Promise<void>((resolve) => {
      this.shutdownResolve = resolve;
    });
    this.runShutdown = singleFlight(() => this.doShutdown());
  }

  activeReplicaCount(): number {
    return this.runState.replicas.filter((r) => !r.shuttingDown).length;
  }

  waitForShutdown(): Promise<void> {
    return this.shutdownPromise;
  }

  async shutdown(): Promise<void> {
    await this.runShutdown();
    return this.shutdownPromise;
  }

  private async doShutdown(): Promise<void> {
    this.runState.shuttingDown = true;
    const logger = getLogger().child('ecs-service');
    logger.info(`Shutting down service ${displayIdent(this.service.serviceName)}...`);

    // Mark before awaiting, so an in-flight watcher restart cannot resurrect a replica.
    for (const r of this.runState.replicas) r.shuttingDown = true;

    // Settle in-flight boots before cleanup, or a half-booted replica's network and sidecar leak.
    const inFlightBoots = this.runState.replicas
      .map((r) => r.inFlightBoot)
      .filter((p): p is Promise<void> => p !== undefined);
    if (inFlightBoots.length > 0) {
      logger.debug(
        `Awaiting ${inFlightBoots.length} in-flight bootReplica() call(s) before cleanup...`
      );
      await Promise.allSettled(inFlightBoots);
    }

    await Promise.allSettled(
      this.runState.replicas.map(async (instance) => {
        // Unregister before network teardown so peers never see an unreachable endpoint.
        if (this.options.discovery) {
          for (const handle of instance.cloudMapHandles) {
            try {
              this.options.discovery.registry.unregister(handle);
            } catch {
              /** Best-effort unregister. */
            }
          }
          instance.cloudMapHandles = [];
        }
        unregisterReplicaFromFrontDoor(instance, this.options.frontDoor);
        try {
          await cleanupEcsRun(instance.state, {
            keepRunning: this.options.taskOptions.keepRunning,
          });
        } catch (err) {
          logger.debug(
            `Replica ${instance.index} cleanup failed: ` +
              `${err instanceof Error ? err.message : String(err)}`
          );
        }
      })
    );
    this.shutdownResolve?.();
  }
}

export function buildNetworkAliasesByContainer(
  service: ResolvedEcsService
): Map<string, ReadonlyArray<string>> {
  const out = new Map<string, string[]>();
  const sc = service.serviceConnect;
  if (!sc) return out as Map<string, ReadonlyArray<string>>;

  for (const entry of sc.services) {
    const owner = service.task.containers.find((c) =>
      c.portMappings.some((pm) => pm.name === entry.portName)
    );
    if (!owner) continue;
    const aliases: string[] = [];
    aliases.push(entry.discoveryName);
    aliases.push(`${entry.discoveryName}.${sc.namespaceName}`);
    for (const ca of entry.clientAliases) {
      if (ca.dnsName) aliases.push(ca.dnsName);
    }
    const existing = out.get(owner.name) ?? [];
    for (const a of aliases) {
      if (!existing.includes(a)) existing.push(a);
    }
    out.set(owner.name, existing);
  }
  return out as Map<string, ReadonlyArray<string>>;
}

async function bootReplica(
  service: ResolvedEcsService,
  options: ServiceRunnerOptions,
  instance: ServiceReplicaInstance,
  bootOpts: {
    deferPublish?: boolean;
  } = {}
): Promise<void> {
  const logger = getLogger().child('ecs-service');
  const gen = instance.generation;
  const genSuffix = gen > 0 ? `-g${gen}` : '';
  const ownerKeyGenSuffix = gen > 0 ? `:g${gen}` : '';
  const perReplicaCluster = `${options.taskOptions.cluster}-svc-${service.serviceLogicalId.toLowerCase()}-r${instance.index}${genSuffix}`;
  const ownerKeyPrefix = `${service.serviceLogicalId}:r${instance.index}${ownerKeyGenSuffix}`;
  const addHostFlags = options.discovery?.registry
    ? options.discovery.registry.buildAddHostFlags(ownerKeyPrefix)
    : [];
  const sharedNetwork = options.discovery?.sharedNetwork;
  const networkAliasesByContainer = buildNetworkAliasesByContainer(service);
  const replicaCount = computeReplicaCount(service.desiredCount, options.maxTasks);
  const skipHostPortPublish = replicaCount > 1;
  const ephemeralPublishContainerPorts = options.frontDoor
    ? [...new Set(options.frontDoor.pools.map((p) => p.targetContainerPort))]
    : [];
  // Aliases are withheld only without host ports: adding them later means re-attaching, which
  // drops ports if running.
  const withheldAliasContainers: string[] = [];
  if (bootOpts.deferPublish && sharedNetwork) {
    for (const container of service.task.containers) {
      if (!networkAliasesByContainer.has(container.name)) continue;
      if (
        containerPublishesHostPorts(container, {
          skipHostPortPublish,
          ephemeralPublishContainerPorts,
        })
      ) {
        continue;
      }
      networkAliasesByContainer.delete(container.name);
      withheldAliasContainers.push(container.name);
    }
  }
  // A container name that is also a Service Connect name would still resolve via the
  // container-name alias.
  const containerNameAliasOmitted = new Set(
    withheldAliasContainers.filter((name) =>
      (buildNetworkAliasesByContainer(service).get(name) ?? []).includes(name)
    )
  );
  instance.withheldAliasContainers = withheldAliasContainers;
  const perReplicaTaskOptions: RunEcsTaskOptions = {
    ...options.taskOptions,
    cluster: perReplicaCluster,
    detach: true,
    ...(skipHostPortPublish ? { skipHostPortPublish: true } : {}),
    ...(sharedNetwork
      ? { existingNetwork: sharedNetwork }
      : { subnetOctet: pickSubnetOctet(instance.index) }),
    ...(addHostFlags.length > 0 ? { addHostFlags } : {}),
    ...(networkAliasesByContainer.size > 0 ? { networkAliasesByContainer } : {}),
    ...(containerNameAliasOmitted.size > 0 ? { containerNameAliasOmitted } : {}),
    ...(ephemeralPublishContainerPorts.length > 0 ? { ephemeralPublishContainerPorts } : {}),
  };
  logger.info(`Booting replica ${instance.index} (${displayIdent(perReplicaCluster)})`);
  await runEcsTask(service.task, perReplicaTaskOptions, instance.state);

  if (options.streamLogs !== false) {
    // Use serviceDisplayName: serviceName can be the hash-suffixed logical ID.
    for (const started of instance.state.startedContainers) {
      const prefix = `[svc=${displayStackName(service.serviceDisplayName)} r=${instance.index} c=${displayIdent(started.name)}] `;
      instance.state.logStoppers.push(
        attachContainerLogStreamer(prefix, started.id, {
          expectRestart: () => instance.softReloadInProgress === true,
        })
      );
    }
  }

  if (options.discovery && !bootOpts.deferPublish) {
    await publishReplicaToCloudMap(service, instance, options.discovery, ownerKeyPrefix);
  }

  if (options.frontDoor && !bootOpts.deferPublish) {
    await publishReplicaToFrontDoor(
      service,
      instance,
      options.frontDoor,
      options.taskOptions.containerHost,
      ownerKeyPrefix
    );
  }

  instance.lastDeployedAssetHash = pickEssentialAssetHash(service);
  instance.deployedPlatform = resolveEcsTaskPlatform(
    service.task,
    options.taskOptions.platformOverride
  );
}

/**
 * Issue #805 — whether `buildDockerRunArgs` (ecs-task-runner) will publish
 * any host port for `container`, mirroring its two `-p` branches: every
 * declared mapping unless `skipHostPortPublish`, plus an ephemeral publish
 * for each mapped port the front-door targets. Kept here, not exported from
 * the task runner, because suites that `vi.mock` that module would lose it.
 *
 * @internal exported for its unit test
 */
export function containerPublishesHostPorts(
  container: { portMappings: ReadonlyArray<{ containerPort: number }> },
  opts: { skipHostPortPublish: boolean; ephemeralPublishContainerPorts: ReadonlyArray<number> }
): boolean {
  if (container.portMappings.length === 0) return false;
  if (!opts.skipHostPortPublish) return true;
  return container.portMappings.some((pm) =>
    opts.ephemeralPublishContainerPorts.includes(pm.containerPort)
  );
}

/**
 * Issue #878 — the docker id holding `containerName`'s network endpoint in
 * `state`: the loopback forwarder whose namespace the container joined (a
 * loopback AWS endpoint is active), else the container `containerId` itself.
 * Read IPs and published host ports from, and `docker network
 * connect` / `disconnect`, THIS id: a joined container has no endpoint of its
 * own, while `docker exec` / `cp` / `stop` / `start` still target the
 * container. Kept here, not in the task runner, for the same `vi.mock`
 * reason as {@link containerPublishesHostPorts}.
 *
 * @internal exported for its unit test
 */
export function networkEndpointId(
  state: Pick<EcsRunState, 'forwarders'>,
  containerName: string,
  containerId: string
): string {
  const owner = (state.forwarders ?? []).find((f) => f.containerName === containerName && f.joined);
  return owner?.id ?? containerId;
}

function joinsForwarder(state: Pick<EcsRunState, 'forwarders'>, containerName: string): boolean {
  return (state.forwarders ?? []).some((f) => f.containerName === containerName && f.joined);
}

async function publishGatedReplica(
  service: ResolvedEcsService,
  options: ServiceRunnerOptions,
  instance: ServiceReplicaInstance,
  deadline: number,
  isShuttingDown: () => boolean,
  label = `Shadow replica r${instance.index} (gen ${instance.generation})`
): Promise<void> {
  const network = instance.state.network;
  const withheld = instance.withheldAliasContainers ?? [];
  if (network && withheld.length > 0) {
    const fullAliases = buildNetworkAliasesByContainer(service);
    for (const name of withheld) {
      if (isShuttingDown()) return;
      const container = service.task.containers.find((c) => c.name === name);
      const started = instance.state.startedContainers.find((c) => c.name === name);
      if (!container || !started) continue;
      const port = container.portMappings[0]?.containerPort;
      if (port !== undefined) {
        const outcome = await waitForContainerListening(started.id, port, deadline);
        if (outcome === 'exited') {
          getLogger()
            .child('ecs-service')
            .debug(
              `${label}: ${displayIdent(name)} exited before listening; leaving its aliases withheld.`
            );
          continue;
        }
      }
      if (isShuttingDown()) return;
      const endpoint = networkEndpointId(instance.state, name, started.id);
      const ip = await getContainerNetworkIp(endpoint, network.networkName);
      if (!ip) {
        throw new EcsServiceRunnerError(
          `${label}: no docker IP for ` +
            `${displayIdent(name)} on ${network.networkName}; cannot attach its Service Connect aliases.`
        );
      }
      const aliases = [name];
      for (const a of fullAliases.get(name) ?? []) if (!aliases.includes(a)) aliases.push(a);
      await dockerNetworkDisconnectImpl(network.networkName, endpoint);
      await dockerNetworkConnectImpl(network.networkName, endpoint, { ip, aliases });
    }
    instance.withheldAliasContainers = [];
  }
  if (isShuttingDown()) return;
  const ownerKeyPrefix = replicaOwnerKeyPrefix(service, instance);
  if (options.discovery) {
    await publishReplicaToCloudMap(service, instance, options.discovery, ownerKeyPrefix);
  }
  if (options.frontDoor) {
    await publishReplicaToFrontDoor(
      service,
      instance,
      options.frontDoor,
      options.taskOptions.containerHost,
      ownerKeyPrefix
    );
  }
}

function replicaOwnerKeyPrefix(
  service: ResolvedEcsService,
  instance: ServiceReplicaInstance
): string {
  const genSuffix = instance.generation > 0 ? `:g${instance.generation}` : '';
  return `${service.serviceLogicalId}:r${instance.index}${genSuffix}`;
}

/**
 * Phase 4 follow-up (#218) — extract the CDK asset hash from a
 * resolved service's first essential container (with the same
 * fallback the watcher uses: first essential, else first container).
 * Returns `undefined` when the image isn't a CDK asset OR carries
 * no hash. Pure helper so the boot + rolling + soft-reload paths
 * share one source of truth for "what's running right now".
 *
 * Exported for unit tests; not part of the semver-covered public
 * surface.
 *
 * @internal
 */
export function pickEssentialAssetHash(service: ResolvedEcsService): string | undefined {
  const essential = service.task.containers.find((c) => c.essential) ?? service.task.containers[0];
  if (!essential) return undefined;
  const image = essential.image as { kind?: string; assetHash?: string } | undefined;
  if (image?.kind !== 'cdk-asset') return undefined;
  return image.assetHash;
}

async function publishReplicaToCloudMap(
  service: ResolvedEcsService,
  instance: ServiceReplicaInstance,
  discovery: ServiceDiscoveryContext,
  ownerKeyPrefix: string
): Promise<void> {
  const logger = getLogger().child('ecs-service');
  const networkName = instance.state.network?.networkName;
  if (!networkName) return;

  const essential = service.task.containers.find((c) => c.essential) ?? service.task.containers[0];
  if (!essential) return;
  const started = instance.state.startedContainers.find((c) => c.name === essential.name);
  if (!started) return;

  let ip: string | undefined;
  try {
    ip = await getContainerNetworkIp(
      networkEndpointId(instance.state, started.name, started.id),
      networkName
    );
  } catch (err) {
    logger.warn(
      `Replica ${instance.index}: docker inspect failed before Cloud Map publish: ` +
        `${err instanceof Error ? err.message : String(err)}`
    );
    return;
  }
  if (!ip) {
    logger.warn(
      `Replica ${instance.index}: no docker IP discovered on network ${networkName}; ` +
        'skipping Cloud Map publish for this replica.'
    );
    return;
  }

  if (service.serviceConnect) {
    const ns = service.serviceConnect.namespaceName;
    const index = discovery.cloudMapIndexByStack.get(service.stack.stackName);
    if (index && !index.namespacesByName.has(ns)) {
      logger.warn(
        `ECS Service ${displayIdent(service.serviceLogicalId)} ServiceConnectConfiguration.Namespace=${displayIdent(ns)} ` +
          'does not match any AWS::ServiceDiscovery::PrivateDnsNamespace declared in stack ' +
          `${displayStackName(service.stack.stackName)}. Publishing under the literal name anyway; peer services ` +
          'using the same literal will still discover this endpoint.'
      );
    }
    let i = 0;
    for (const entry of service.serviceConnect.services) {
      const ownerKey = `${ownerKeyPrefix}:sc:${i}`;
      const handle = discovery.registry.register(ns, entry.discoveryName, {
        ip,
        port: entry.containerPort,
        ownerKey,
      });
      instance.cloudMapHandles.push(handle);
      for (const alias of entry.clientAliases) {
        if (alias.dnsName) {
          discovery.registry.registerAlias(alias.dnsName, handle.fqdn);
        }
      }
      i++;
    }
  }

  if (service.serviceRegistries.length > 0) {
    const index = discovery.cloudMapIndexByStack.get(service.stack.stackName);
    if (!index) {
      logger.warn(
        `ECS Service ${displayIdent(service.serviceLogicalId)} declares ServiceRegistries[] but ${getEmbedConfig().productName} has ` +
          `no Cloud Map index for stack ${displayStackName(service.stack.stackName)}. Skipping registration.`
      );
      return;
    }
    let j = 0;
    for (const reg of service.serviceRegistries) {
      const cm = index.servicesByLogicalId.get(reg.cloudMapServiceLogicalId);
      if (!cm) {
        logger.warn(
          `ECS Service ${displayIdent(service.serviceLogicalId)} ServiceRegistries[].cloudMapServiceLogicalId=` +
            `${displayIdent(reg.cloudMapServiceLogicalId)} did not resolve to an AWS::ServiceDiscovery::Service ` +
            `in stack ${displayStackName(service.stack.stackName)}. Skipping this registration.`
        );
        continue;
      }
      let port = reg.containerPort;
      if (port === undefined && essential.portMappings.length > 0) {
        port = essential.portMappings[0]!.containerPort;
      }
      if (port === undefined) {
        logger.warn(
          `ECS Service ${displayIdent(service.serviceLogicalId)} ServiceRegistries[] entry for Cloud Map ` +
            `service ${displayIdent(cm.logicalId)} has no resolvable container port; skipping.`
        );
        continue;
      }
      const ownerKey = `${ownerKeyPrefix}:sr:${j}`;
      const handle = discovery.registry.register(cm.namespaceName, cm.name, {
        ip,
        port,
        ownerKey,
      });
      instance.cloudMapHandles.push(handle);
      j++;
    }
  }
}

async function publishReplicaToFrontDoor(
  service: ResolvedEcsService,
  instance: ServiceReplicaInstance,
  frontDoor: FrontDoorRunnerContext,
  containerHost: string,
  ownerKeyPrefix: string
): Promise<void> {
  const logger = getLogger().child('ecs-service');
  instance.frontDoorOwnerKey = ownerKeyPrefix;
  for (const target of frontDoor.pools) {
    const started = instance.state.startedContainers.find(
      (c) => c.name === target.targetContainerName
    );
    if (!started) {
      logger.warn(
        `ECS Service ${displayIdent(service.serviceLogicalId)} front-door: container ` +
          `${displayIdent(target.targetContainerName)} did not start for replica ${instance.index}; ` +
          'the front-door cannot route to it.'
      );
      continue;
    }
    let hostPort: number | undefined;
    try {
      hostPort = await getPublishedHostPort(
        networkEndpointId(instance.state, started.name, started.id),
        target.targetContainerPort
      );
    } catch (err) {
      logger.warn(
        `Replica ${instance.index}: docker inspect failed before front-door publish: ` +
          `${err instanceof Error ? err.message : String(err)}`
      );
      continue;
    }
    if (hostPort === undefined) {
      logger.warn(
        `Replica ${instance.index}: container port ${target.targetContainerPort} on ` +
          `${displayIdent(target.targetContainerName)} was not published on a host port; ` +
          'skipping front-door registration for this replica.'
      );
      continue;
    }
    target.pool.register(ownerKeyPrefix, { host: containerHost, port: hostPort });
    logger.debug(
      `Front-door: replica ${instance.index} registered at ${containerHost}:${hostPort} ` +
        `(container ${target.targetContainerName}:${target.targetContainerPort}).`
    );
  }
}

function unregisterReplicaFromFrontDoor(
  instance: ServiceReplicaInstance,
  frontDoor: FrontDoorRunnerContext | undefined
): void {
  if (!frontDoor || !instance.frontDoorOwnerKey) return;
  for (const target of frontDoor.pools) {
    target.pool.unregister(instance.frontDoorOwnerKey);
  }
  instance.frontDoorOwnerKey = undefined;
}

let shadowReadyTimeoutMs = 60_000;
let shadowReadyIntervalMs = 100;

export const DEFAULT_SHADOW_READY_TIMEOUT_MS = 60_000;

export function setShadowReadyTimeoutMs(timeoutMs: number): void {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(
      `setShadowReadyTimeoutMs: timeoutMs must be a positive finite number; got ${timeoutMs}.`
    );
  }
  shadowReadyTimeoutMs = timeoutMs;
}

/**
 * Test-only hook to shrink the shadow-replica TCP-ready probe's
 * timeout / poll interval so a `rollServiceReplica` unit test can
 * exercise the timeout branch without burning real seconds. Pass
 * `undefined` to restore the production defaults.
 *
 * @internal
 */
export function __setShadowReadyConfig(
  config: { timeoutMs: number; intervalMs: number } | undefined
): void {
  if (config === undefined) {
    shadowReadyTimeoutMs = 60_000;
    shadowReadyIntervalMs = 100;
    return;
  }
  shadowReadyTimeoutMs = config.timeoutMs;
  shadowReadyIntervalMs = config.intervalMs;
}

/**
 * Phase 2 of issue #214 — per-replica rolling reload primitive used by
 * `cdkl start-service --watch`. Boots one fresh "shadow" replica under a
 * bumped generation suffix, atomically swaps Cloud Map / front-door
 * registrations off the old replica, then stops and cleans up the old
 * container.
 *
 * Sequence:
 *   1. Locate the old replica by `oldReplicaIndex` (rejects when it's
 *      already shutting down or missing — the reloader must not race
 *      itself across overlapping firings, which the emulator's
 *      reload queue (`createReloadQueue`) guarantees externally).
 *   2. Allocate a shadow {@link ServiceReplicaInstance} with the same
 *      logical `index` and `generation = old.generation + 1`. Appended
 *      to `runState.replicas` so a SIGTERM mid-roll tears it down too.
 *   3. `bootReplica(newService, newOptions, shadow)` boots the new
 *      container, publishes Cloud Map handles under the bumped
 *      generation suffix, and registers the shadow in the front-door
 *      pool. The OLD replica's handles + pool entry stay live during
 *      this window so consumers never see a gap.
 *   4. Atomically swap: unregister old's Cloud Map handles, drop its
 *      front-door pool entry, mark `oldInstance.shuttingDown = true`
 *      so the watcher exits. The shadow is already serving by this
 *      point.
 *   5. `cleanupEcsRun(oldInstance.state)` tears the old container +
 *      network down. The shadow remains in `runState.replicas`.
 *   6. Start the shadow's watcher so restart-on-exit is wired the
 *      same as Phase 1's boot loop.
 *
 * Failure modes:
 *   - `bootReplica` fails: keep the old replica serving. Best-effort
 *     teardown of partial shadow state. Re-throws so the reloader can
 *     log and continue with the remaining replicas.
 *   - Old shutdown fails: surfaced via the logger; the shadow is
 *     already live so the service stays available.
 *
 * @internal — wired only by the emulator's reload pathway.
 */
export async function rollServiceReplica(args: {
  controller: ServiceController;
  oldReplicaIndex: number;
  newService: ResolvedEcsService;
  /** Must share the original options' discovery.registry and frontDoor.pools objects. */
  newOptions: ServiceRunnerOptions;
}): Promise<void> {
  const { controller, oldReplicaIndex, newService, newOptions } = args;
  const logger = getLogger().child('ecs-service');
  const oldInstance = controller.runState.replicas[oldReplicaIndex];
  if (!oldInstance) {
    throw new EcsServiceRunnerError(
      `rollServiceReplica: no replica at index ${oldReplicaIndex} ` +
        `(replicas=${controller.runState.replicas.length}).`
    );
  }
  if (oldInstance.shuttingDown) {
    logger.warn(
      `Rolling replica r${oldInstance.index} (gen ${oldInstance.generation}): retired by its ` +
        'own watcher mid-roll (essential container exited). Skipping this slot; save again to ' +
        're-boot it.'
    );
    return;
  }

  // Must match skipHostPortPublish: a lone replica holds the host port, so stop it before the
  // shadow boots.
  const effectiveReplicaCount = computeReplicaCount(newService.desiredCount, newOptions.maxTasks);
  const teardownOldFirst = effectiveReplicaCount === 1;

  const shadow: ServiceReplicaInstance = {
    index: oldInstance.index,
    generation: oldInstance.generation + 1,
    state: createEcsRunState(),
    restartCount: 0,
    shuttingDown: false,
    inFlightBoot: undefined,
    cloudMapHandles: [],
    frontDoorOwnerKey: undefined,
  };
  // Push before boot so a shutdown mid-boot also cleans up the shadow.
  controller.runState.replicas.push(shadow);

  if (teardownOldFirst) {
    logger.info(
      `Rolling replica ${shadow.index} (gen ${shadow.generation}): single-replica + ` +
        'host-port publish — tearing old down before shadow boot to avoid host-port collision.'
    );
    if (newOptions.discovery) {
      for (const handle of oldInstance.cloudMapHandles) {
        try {
          newOptions.discovery.registry.unregister(handle);
        } catch {
          /** Best-effort unregister. */
        }
      }
      oldInstance.cloudMapHandles = [];
    }
    unregisterReplicaFromFrontDoor(oldInstance, newOptions.frontDoor);
    oldInstance.shuttingDown = true;
    try {
      await cleanupEcsRun(oldInstance.state, {
        keepRunning: newOptions.taskOptions.keepRunning,
      });
    } catch (err) {
      logger.warn(
        `Rolling replica ${oldInstance.index}: cleanup of old (gen ${oldInstance.generation}) ` +
          `failed: ${err instanceof Error ? err.message : String(err)}. ` +
          'Attempting shadow boot anyway.'
      );
    }
    const oldIdx = controller.runState.replicas.indexOf(oldInstance);
    if (oldIdx !== -1) controller.runState.replicas.splice(oldIdx, 1);
  } else {
    logger.info(
      `Rolling replica ${shadow.index} (gen ${shadow.generation}): booting shadow before retiring old.`
    );
  }

  const bootPromise = (async (): Promise<void> => {
    await bootReplica(newService, newOptions, shadow, { deferPublish: !teardownOldFirst });
    const deadline = Date.now() + shadowReadyTimeoutMs;
    await waitForReplicaTcpReady(newService, shadow, {
      timeoutMs: Math.max(1, deadline - Date.now()),
      intervalMs: shadowReadyIntervalMs,
      isShuttingDown: () => shadow.shuttingDown || controller.runState.shuttingDown,
    });
    if (!teardownOldFirst) {
      await publishGatedReplica(
        newService,
        newOptions,
        shadow,
        deadline,
        () => shadow.shuttingDown || controller.runState.shuttingDown
      );
    }
  })();
  shadow.inFlightBoot = bootPromise;
  try {
    await bootPromise;
  } catch (err) {
    const shadowIdx = controller.runState.replicas.indexOf(shadow);
    if (shadowIdx !== -1) controller.runState.replicas.splice(shadowIdx, 1);
    await disconnectOldFromSharedNetwork(shadow).catch(() => undefined);
    try {
      await cleanupEcsRun(shadow.state, { keepRunning: false });
    } catch {
      /** Best-effort cleanup. */
    }
    if (teardownOldFirst) {
      logger.error(
        `Rolling replica ${shadow.index}: shadow boot failed and the old replica was ` +
          'already torn down for the single-replica path. Save again with a clean boot to ' +
          're-start the service.'
      );
    }
    throw err;
  } finally {
    shadow.inFlightBoot = undefined;
  }

  if (teardownOldFirst) {
    void watchReplica(newService, newOptions, shadow, controller.runState);
    logger.info(
      `Rolling replica ${shadow.index} (gen ${shadow.generation}): single-replica reload complete.`
    );
    return;
  }

  if (newOptions.discovery) {
    for (const handle of oldInstance.cloudMapHandles) {
      try {
        newOptions.discovery.registry.unregister(handle);
      } catch {
        /** Best-effort unregister. */
      }
    }
    oldInstance.cloudMapHandles = [];
  }
  unregisterReplicaFromFrontDoor(oldInstance, newOptions.frontDoor);

  // Set shuttingDown before the drain, so an exit during it is not restarted as a crash.
  oldInstance.shuttingDown = true;
  await disconnectOldFromSharedNetwork(oldInstance, { drain: true }).catch((err) => {
    logger.debug(
      `Rolling replica ${oldInstance.index}: shared-network disconnect of old ` +
        `(gen ${oldInstance.generation}) failed: ${err instanceof Error ? err.message : String(err)}. ` +
        'Proceeding with cleanup (the docker-rm step still tears it down).'
    );
  });

  oldInstance.shuttingDown = true;
  try {
    await cleanupEcsRun(oldInstance.state, {
      keepRunning: newOptions.taskOptions.keepRunning,
    });
  } catch (err) {
    logger.warn(
      `Rolling replica ${oldInstance.index}: cleanup of old (gen ${oldInstance.generation}) ` +
        `failed: ${err instanceof Error ? err.message : String(err)}. The shadow is live; ` +
        'the stale container may need a manual `docker rm`.'
    );
  }

  const oldIdx = controller.runState.replicas.indexOf(oldInstance);
  if (oldIdx !== -1) controller.runState.replicas.splice(oldIdx, 1);

  void watchReplica(newService, newOptions, shadow, controller.runState);

  logger.info(
    `Rolling replica ${shadow.index} (gen ${shadow.generation}): swap complete; old retired.`
  );
}

/**
 * Phase 4 of issue #214 — bind-mount source fast path. `docker cp` the
 * post-synth asset source directory into each essential container of
 * the live replica, then stop + start it. Skips `docker build`,
 * skips a shadow boot, and keeps the container's id and network IP
 * (pinned on the shared-network re-attach), so NO registry swap is
 * needed: the drained registrations are re-published under the same
 * owner key, re-reading the published host port.
 *
 * Sequence (per replica, sequenced by the rolling loop one at a time
 * so peer services + the ALB front-door always have at least N-1 live
 * endpoints across the reload — same zero-connection-refusal guarantee
 * the Phase 2/3 rebuild pathway makes):
 *   1. Locate the live replica by {@link oldReplicaIndex}; reject when
 *      shutting down (the next save can roll a clean boot instead).
 *   2. Pre-restart DRAIN: drop the replica's Cloud Map handles + every
 *      front-door pool entry under its owner key. Both registries are
 *      synchronous Map mutations; once these complete, peer wget +
 *      front-door `next()` calls route to the surviving replicas. The
 *      handle / owner-key snapshots are kept on `instance.*` so the
 *      symmetric re-register step can pick them up (Cloud Map handles
 *      are rebuilt fresh via `publishReplicaToCloudMap`; the docker
 *      network IP is preserved — pinned on the shared-network
 *      re-attach — so the new handles point at the SAME endpoint).
 *   3. Set {@link ServiceReplicaInstance.softReloadInProgress} = true
 *      so the watcher's `waitForExitImpl` post-exit branch defers to
 *      the in-flight restart instead of re-bootstrapping the replica
 *      from scratch.
 *   4. For each essential container in the replica's started set:
 *      a. Resolve the container's image WORKDIR via `docker inspect`
 *         (default `/` when unset — matches Docker's runtime default
 *         for a Dockerfile with no `WORKDIR`).
 *      b. `docker cp <sourceDirToCopy>/. <containerId>:<workdir>/`
 *         — copy the synthesized asset directory's contents into the
 *         container at the WORKDIR. Trailing `/.` is critical: it
 *         copies the SOURCE DIRECTORY'S CONTENTS, not the directory
 *         itself, mirroring `cp -r src/. dst/`.
 *      c. `docker stop` + `docker start <containerId>` — cycle PID 1.
 *         The image and container id are preserved.
 *      On the shared service network (issue #660) the container is
 *      first DETACHED from it, so Docker's embedded DNS stops answering
 *      its Service Connect aliases while the old app still serves —
 *      the registry drain in step 2 never reaches that DNS. It is
 *      re-attached at its old IP while stopped: WITH its aliases when
 *      it publishes host ports (a running container cannot be
 *      re-attached without losing them), by IP only otherwise, its
 *      aliases following after step 5.
 *   5. {@link waitForReplicaTcpReady} confirms the essential
 *      container's first port is listening.
 *   6. Post-TCP-ready RE-REGISTER: re-publish Cloud Map handles +
 *      front-door pool entry under the SAME per-replica owner key
 *      prefix used at initial boot, so the registrations remain
 *      idempotent across multiple `--watch` reloads. After this
 *      step, peers + the front-door route to the replica again.
 *   7. Clear `softReloadInProgress` in a `finally` so the watcher
 *      always exits its defer-loop, even on a docker error.
 *
 * Failure modes:
 *   - `docker inspect` / `docker cp` / `docker stop` / `docker start` /
 *     `docker network connect` errors:
 *     surfaced to the caller via a throw. The replica may be in an
 *     inconsistent state (drained from registries + partial cp + a
 *     possibly-crashed PID 1). The caller (`reloadAllServices`) logs
 *     the failure and continues with the remaining replicas; the
 *     drained state is intentionally NOT re-registered on error so
 *     peers + the front-door stop routing to a broken replica until
 *     the next clean save (or `^C` and re-run). A container already
 *     detached from the shared network is re-attached with its aliases,
 *     best-effort, before the throw — otherwise the next save would find
 *     no IP for it and never put it back.
 *   - TCP probe timeout: best-effort warn (mirrors
 *     {@link rollServiceReplica}); the registrations are re-published
 *     anyway because the container IS up — just slow to bind. The
 *     dying-old-handles-AND-fresh-app-not-yet-listening worst case
 *     would otherwise leave the replica drained forever.
 *
 * Out of scope for the v1 primitive (deferred follow-ups):
 *   - Per-container WORKDIR caching across multiple essential
 *     containers in the same task. The `docker inspect` call is
 *     ~10ms; not worth the cache invalidation surface for a path
 *     fired ~once per save.
 *   - SIGHUP / `docker exec`-driven in-process reload. Image-specific
 *     (uvicorn / nodemon / etc.). A container stop + start is the
 *     universal primitive; signal-based reload is a future opt-in if the
 *     per-restart latency proves prohibitive.
 *
 * @internal — wired only by the emulator's reload pathway.
 */
export async function softReloadReplica(args: {
  controller: ServiceController;
  oldReplicaIndex: number;
  newService: ResolvedEcsService;
  sourceDirToCopy: string;
}): Promise<void> {
  const { controller, oldReplicaIndex, newService, sourceDirToCopy } = args;
  const logger = getLogger().child('ecs-service');
  const instance = controller.runState.replicas[oldReplicaIndex];
  if (!instance) {
    throw new EcsServiceRunnerError(
      `softReloadReplica: no replica at index ${oldReplicaIndex} ` +
        `(replicas=${controller.runState.replicas.length}).`
    );
  }
  if (instance.shuttingDown) {
    logger.warn(
      `Soft-reload of replica r${instance.index} (gen ${instance.generation}): retired by its ` +
        'own watcher mid-reload. Skipping; save again to re-boot it from scratch.'
    );
    return;
  }

  const essentialContainers = newService.task.containers.filter((c) => c.essential);
  const containersToCycle =
    essentialContainers.length > 0
      ? essentialContainers
      : newService.task.containers.length > 0
        ? [newService.task.containers[0]!]
        : [];
  if (containersToCycle.length === 0) {
    throw new EcsServiceRunnerError(
      `softReloadReplica: service ${displayIdent(newService.serviceLogicalId)} has no containers to cycle.`
    );
  }

  const startedById = new Map(instance.state.startedContainers.map((c) => [c.name, c.id] as const));

  const networkAliasesByContainer = buildNetworkAliasesByContainer(newService);
  // Network ops target `endpoint` (the joined loopback forwarder, else the container);
  // cp/stop/start target `id`.
  const targets: Array<{
    name: string;
    id: string;
    endpoint: string;
    joined: boolean;
    aliases: string[];
    port?: number;
  }> = [];
  for (const container of containersToCycle) {
    const id = startedById.get(container.name);
    if (!id) {
      throw new EcsServiceRunnerError(
        `softReloadReplica: replica r${instance.index} has no started container named ` +
          `${displayIdent(container.name)} (started: ${[...startedById.keys()].map((k) => displayIdent(k, { listMember: true })).join(', ') || 'none'}).`
      );
    }
    const aliases = [container.name];
    for (const a of networkAliasesByContainer.get(container.name) ?? []) {
      if (!aliases.includes(a)) aliases.push(a);
    }
    const port = container.portMappings[0]?.containerPort;
    targets.push({
      name: container.name,
      id,
      endpoint: networkEndpointId(instance.state, container.name, id),
      joined: joinsForwarder(instance.state, container.name),
      aliases,
      ...(port !== undefined ? { port } : {}),
    });
  }

  const controllerOptions = controller.options;
  if (controllerOptions.discovery) {
    for (const handle of instance.cloudMapHandles) {
      try {
        controllerOptions.discovery.registry.unregister(handle);
      } catch {
        /** Best-effort unregister. */
      }
    }
    instance.cloudMapHandles = [];
  }
  unregisterReplicaFromFrontDoor(instance, controllerOptions.frontDoor);

  instance.softReloadInProgress = true;
  instance.softReloadGeneration = (instance.softReloadGeneration ?? 0) + 1;
  const attachPlans = new Map<string, SharedNetworkAttachPlan>();
  try {
    logger.info(
      `Soft-reloading replica r${instance.index} (gen ${instance.generation}): ` +
        `docker cp ${flattenToOneLine(sourceDirToCopy)} -> ${targets.length} essential container(s); restart.`
    );
    for (const target of targets) {
      let workdir: string;
      try {
        workdir = (await dockerInspectWorkdirImpl(target.id)) || '/';
      } catch (err) {
        throw new EcsServiceRunnerError(
          `softReloadReplica: docker inspect of container ${displayIdent(target.name)} (${target.id}) ` +
            `failed: ${err instanceof Error ? err.message : String(err)}. ` +
            'This replica is unregistered from Cloud Map + the front-door pool until the ' +
            'next save triggers another reload.'
        );
      }
      // `/.` copies the directory's contents; the trailing `/` makes docker treat the destination
      // as a directory.
      const workdirDest = workdir.endsWith('/') ? workdir : `${workdir}/`;
      try {
        await dockerCpImpl(`${sourceDirToCopy}/.`, `${target.id}:${workdirDest}`);
      } catch (err) {
        throw new EcsServiceRunnerError(
          `softReloadReplica: docker cp into ${displayIdent(target.name)} (${target.id}:${workdir}) ` +
            `failed: ${err instanceof Error ? err.message : String(err)}. ` +
            'This replica is unregistered from Cloud Map + the front-door pool until the ' +
            'next save triggers another reload.'
        );
      }
    }
    // Detach before stop (docker DNS still answers otherwise), but only after every cp succeeds.
    const sharedNetworkName = instance.state.network?.ownedByCaller
      ? instance.state.network.networkName
      : undefined;
    if (sharedNetworkName) {
      for (const target of targets) {
        const plan = await detachFromSharedNetwork(target, sharedNetworkName);
        if (plan) attachPlans.set(target.id, plan);
      }
      if (await reattachForDrain(attachPlans)) await sleep(reloadDrainMs);
    }
    for (const target of targets) {
      // Not `docker restart`: re-attach while STOPPED, since re-attaching a running container
      // drops its host ports.
      try {
        await dockerStopImpl(target.id);
        const plan = attachPlans.get(target.id);
        if (plan && (plan.publishesHostPorts || !plan.attached)) {
          if (plan.attached) {
            await dockerNetworkDisconnectImpl(plan.networkName, plan.endpointId);
            plan.attached = false;
          }
          await attachToSharedNetwork(plan, plan.publishesHostPorts);
        }
        await dockerStartImpl(target.id, { joinedForwarder: target.joined });
      } catch (err) {
        throw new EcsServiceRunnerError(
          `softReloadReplica: docker stop / start of ${displayIdent(target.name)} (${target.id}) ` +
            `failed: ${err instanceof Error ? err.message : String(err)}. ` +
            'This replica is unregistered from Cloud Map + the front-door pool until the ' +
            'next save triggers another reload.'
        );
      }
    }
    const aliasDeadline = Date.now() + shadowReadyTimeoutMs;
    const ready =
      (await waitForReplicaTcpReady(newService, instance, {
        timeoutMs: shadowReadyTimeoutMs,
        intervalMs: shadowReadyIntervalMs,
        label: `Soft-reloaded replica r${instance.index} (gen ${instance.generation})`,
      })) === 'ready';
    for (const target of targets) {
      const plan = attachPlans.get(target.id);
      if (!plan || plan.aliasesAttached) continue;
      if (target.port !== undefined) {
        await waitForContainerListening(target.id, target.port, aliasDeadline);
      }
      try {
        await dockerNetworkDisconnectImpl(plan.networkName, plan.endpointId);
        plan.attached = false;
        await attachToSharedNetwork(plan, true);
      } catch (err) {
        throw new EcsServiceRunnerError(
          `softReloadReplica: restoring the network aliases of ${displayIdent(target.name)} (${target.id}) ` +
            `failed: ${err instanceof Error ? err.message : String(err)}. ` +
            'This replica is unregistered from Cloud Map + the front-door pool until the ' +
            'next save triggers another reload.'
        );
      }
    }
    const ownerKeyPrefix = replicaOwnerKeyPrefix(newService, instance);
    if (controllerOptions.discovery) {
      await publishReplicaToCloudMap(
        newService,
        instance,
        controllerOptions.discovery,
        ownerKeyPrefix
      );
    }
    if (controllerOptions.frontDoor) {
      await publishReplicaToFrontDoor(
        newService,
        instance,
        controllerOptions.frontDoor,
        controllerOptions.taskOptions.containerHost,
        ownerKeyPrefix
      );
    }
    instance.lastDeployedAssetHash = pickEssentialAssetHash(newService);
    logger.info(
      `Soft-reloaded replica r${instance.index} (gen ${instance.generation}): ` +
        (ready ? SOFT_RELOAD_COMPLETION_LOG_SUFFIX : SOFT_RELOAD_PROBE_TIMEOUT_LOG_SUFFIX)
    );
  } catch (err) {
    for (const plan of attachPlans.values()) {
      const id = plan.endpointId;
      if (plan.aliasesAttached) continue;
      try {
        if (plan.attached) {
          await dockerNetworkDisconnectImpl(plan.networkName, id);
          plan.attached = false;
        }
        try {
          await attachToSharedNetwork(plan, true);
        } catch {
          await dockerNetworkConnectImpl(plan.networkName, id, { aliases: plan.aliases });
          plan.attached = true;
          plan.aliasesAttached = true;
        }
      } catch (restoreErr) {
        logger.debug(
          `Soft-reload of replica r${instance.index}: re-attaching container ${id} to ` +
            `${plan.networkName} failed: ` +
            `${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`
        );
      }
    }
    throw err;
  } finally {
    instance.softReloadInProgress = false;
  }
}

const defaultDockerInspectWorkdirImpl = async (containerId: string): Promise<string> => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { getDockerCmd } = await import('../utils/docker-cmd.js');
  const execFileAsync = promisify(execFile);
  const { stdout } = await execFileAsync(getDockerCmd(), [
    'inspect',
    '--format',
    '{{.Config.WorkingDir}}',
    containerId,
  ]);
  return stdout.trim();
};

let dockerInspectWorkdirImpl: (containerId: string) => Promise<string> =
  defaultDockerInspectWorkdirImpl;

/**
 * Test-only hook to substitute the `docker inspect` step the
 * soft-reload primitive runs before `docker cp`. Pass `undefined`
 * to restore the production `execFile`-backed impl.
 *
 * @internal
 */
export function __setDockerInspectWorkdirImpl(
  impl: ((containerId: string) => Promise<string>) | undefined
): void {
  if (impl === undefined) {
    dockerInspectWorkdirImpl = defaultDockerInspectWorkdirImpl;
    return;
  }
  dockerInspectWorkdirImpl = impl;
}

const defaultDockerCpImpl = async (src: string, dst: string): Promise<void> => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { getDockerCmd } = await import('../utils/docker-cmd.js');
  const execFileAsync = promisify(execFile);
  await execFileAsync(getDockerCmd(), ['cp', src, dst], {
    maxBuffer: 64 * 1024 * 1024,
  });
};

let dockerCpImpl: (src: string, dst: string) => Promise<void> = defaultDockerCpImpl;

/**
 * Test-only hook to substitute the `docker cp` step the soft-reload
 * primitive runs. Pass `undefined` to restore the production
 * `execFile`-backed impl.
 *
 * @internal
 */
export function __setDockerCpImpl(
  impl: ((src: string, dst: string) => Promise<void>) | undefined
): void {
  if (impl === undefined) {
    dockerCpImpl = defaultDockerCpImpl;
    return;
  }
  dockerCpImpl = impl;
}

const defaultDockerStopImpl = async (containerId: string): Promise<void> => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { getDockerCmd } = await import('../utils/docker-cmd.js');
  await promisify(execFile)(getDockerCmd(), ['stop', containerId]);
};

const defaultDockerStartImpl = async (
  containerId: string,
  opts: { joinedForwarder?: boolean } = {}
): Promise<void> => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { getDockerCmd } = await import('../utils/docker-cmd.js');
  await promisify(execFile)(getDockerCmd(), ['start', containerId]);
  if (opts.joinedForwarder) return;
  // A forwarder attached after start shares the container's pid namespace, so the stop ended it.
  const { getActiveWorkloadAwsWiring } = await import('./workload-aws-wiring.js');
  const wiring = getActiveWorkloadAwsWiring();
  if (wiring) {
    const { attachLoopbackForwarder } = await import('./docker-runner.js');
    await attachLoopbackForwarder(containerId, wiring);
  }
};

let dockerStopImpl: (containerId: string) => Promise<void> = defaultDockerStopImpl;
let dockerStartImpl: (containerId: string, opts?: { joinedForwarder?: boolean }) => Promise<void> =
  defaultDockerStartImpl;

/**
 * Test-only hooks to substitute the `docker stop` / `docker start`
 * steps the soft-reload primitive runs. Pass `undefined` to restore the
 * production `execFile`-backed impl.
 *
 * @internal
 */
export function __setDockerStopImpl(
  impl: ((containerId: string) => Promise<void>) | undefined
): void {
  dockerStopImpl = impl ?? defaultDockerStopImpl;
}

/** @internal — see {@link __setDockerStopImpl}. */
export function __setDockerStartImpl(
  impl: ((containerId: string, opts?: { joinedForwarder?: boolean }) => Promise<void>) | undefined
): void {
  dockerStartImpl = impl ?? defaultDockerStartImpl;
}

/** Re-attach at the same IP: peers booted earlier hold it in static --add-host entries. */
interface SharedNetworkAttachPlan {
  endpointId: string;
  networkName: string;
  ip: string;
  aliases: string[];
  publishesHostPorts: boolean;
  attached: boolean;
  aliasesAttached: boolean;
}

async function detachFromSharedNetwork(
  target: { name: string; id: string; endpoint: string; joined: boolean; aliases: string[] },
  networkName: string
): Promise<SharedNetworkAttachPlan | undefined> {
  const logger = getLogger().child('ecs-service');
  let ip: string | undefined;
  try {
    ip = await getContainerNetworkIp(target.endpoint, networkName);
  } catch {
    ip = undefined;
  }
  if (!ip) {
    logger.debug(
      `Soft-reload: no IP for ${displayIdent(target.name)} (${target.id}) on ${networkName}; ` +
        'restarting it in place without detaching its network aliases first.'
    );
    return undefined;
  }
  let publishesHostPorts: boolean;
  try {
    publishesHostPorts = await dockerInspectPublishesHostPortsImpl(target.endpoint);
  } catch {
    // Assume it publishes: re-attaching while stopped is always safe, while running is not.
    publishesHostPorts = true;
  }
  if (target.joined && publishesHostPorts) {
    // A joined forwarder stays running, so re-attaching it would drop its host ports: do not
    // detach.
    logger.debug(
      `Soft-reload: ${displayIdent(target.name)} (${target.id}) publishes host ports through its ` +
        'loopback forwarder; restarting it in place without detaching its network aliases first.'
    );
    return undefined;
  }
  try {
    await dockerNetworkDisconnectImpl(networkName, target.endpoint);
  } catch (err) {
    logger.debug(
      `Soft-reload: detaching ${displayIdent(target.name)} (${target.id}) from ${networkName} failed: ` +
        `${err instanceof Error ? err.message : String(err)}. Restarting it in place.`
    );
    return undefined;
  }
  return {
    endpointId: target.endpoint,
    networkName,
    ip,
    aliases: target.aliases,
    publishesHostPorts,
    attached: false,
    aliasesAttached: false,
  };
}

const DEFAULT_RELOAD_DRAIN_MS = 1000;
let reloadDrainMs = DEFAULT_RELOAD_DRAIN_MS;

/**
 * Test-only hook to shrink the drain window. Pass `undefined` to restore the
 * production default.
 *
 * @internal
 */
export function __setReloadDrainMs(ms: number | undefined): void {
  reloadDrainMs = ms ?? DEFAULT_RELOAD_DRAIN_MS;
}

async function reattachForDrain(plans: Map<string, SharedNetworkAttachPlan>): Promise<boolean> {
  let any = false;
  for (const plan of plans.values()) {
    const id = plan.endpointId;
    try {
      await attachToSharedNetwork(plan, false);
      any = true;
    } catch (err) {
      getLogger()
        .child('ecs-service')
        .debug(
          `Soft-reload: drain re-attach of ${id} to ${plan.networkName} failed: ` +
            `${err instanceof Error ? err.message : String(err)}. Stopping it without a drain.`
        );
    }
  }
  return any;
}

async function attachToSharedNetwork(
  plan: SharedNetworkAttachPlan,
  withAliases: boolean
): Promise<void> {
  await dockerNetworkConnectImpl(plan.networkName, plan.endpointId, {
    ip: plan.ip,
    aliases: withAliases ? plan.aliases : [],
  });
  plan.attached = true;
  plan.aliasesAttached = withAliases;
}

const defaultDockerNetworkConnectImpl = async (
  networkName: string,
  containerId: string,
  opts: { ip?: string; aliases: ReadonlyArray<string> }
): Promise<void> => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { getDockerCmd } = await import('../utils/docker-cmd.js');
  const args = ['network', 'connect'];
  if (opts.ip) args.push('--ip', opts.ip);
  for (const a of opts.aliases) args.push('--alias', a);
  args.push(networkName, containerId);
  await promisify(execFile)(getDockerCmd(), args);
};

let dockerNetworkConnectImpl: (
  networkName: string,
  containerId: string,
  opts: { ip?: string; aliases: ReadonlyArray<string> }
) => Promise<void> = defaultDockerNetworkConnectImpl;

/**
 * Test-only hook to substitute / spy on the soft-reload's
 * `docker network connect`. Pass `undefined` to restore the production impl.
 *
 * @internal
 */
export function __setDockerNetworkConnectImpl(
  impl:
    | ((
        networkName: string,
        containerId: string,
        opts: { ip?: string; aliases: ReadonlyArray<string> }
      ) => Promise<void>)
    | undefined
): void {
  dockerNetworkConnectImpl = impl ?? defaultDockerNetworkConnectImpl;
}

const defaultDockerInspectPublishesHostPortsImpl = async (
  containerId: string
): Promise<boolean> => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { getDockerCmd } = await import('../utils/docker-cmd.js');
  const { stdout } = await promisify(execFile)(getDockerCmd(), [
    'inspect',
    '--format',
    '{{json .HostConfig.PortBindings}}',
    containerId,
  ]);
  const parsed: unknown = JSON.parse(stdout.trim() || 'null');
  if (!parsed || typeof parsed !== 'object') return false;
  return Object.values(parsed as Record<string, unknown>).some(
    (bindings) => Array.isArray(bindings) && bindings.length > 0
  );
};

let dockerInspectPublishesHostPortsImpl: (containerId: string) => Promise<boolean> =
  defaultDockerInspectPublishesHostPortsImpl;

/**
 * Test-only hook to substitute the soft-reload's published-host-port
 * read. Pass `undefined` to restore the production impl.
 *
 * @internal
 */
export function __setDockerInspectPublishesHostPortsImpl(
  impl: ((containerId: string) => Promise<boolean>) | undefined
): void {
  dockerInspectPublishesHostPortsImpl = impl ?? defaultDockerInspectPublishesHostPortsImpl;
}

async function disconnectOldFromSharedNetwork(
  oldInstance: ServiceReplicaInstance,
  opts: { drain?: boolean } = {}
): Promise<void> {
  const network = oldInstance.state.network;
  if (!network || !network.ownedByCaller) return;
  const networkName = network.networkName;
  const targets = [
    ...new Set(
      oldInstance.state.startedContainers.map((c) =>
        networkEndpointId(oldInstance.state, c.name, c.id)
      )
    ),
  ];
  const drainIps = new Map<string, string>();
  if (opts.drain) {
    for (const id of targets) {
      const ip = await getContainerNetworkIp(id, networkName).catch(() => undefined);
      if (ip) drainIps.set(id, ip);
    }
  }
  // Never disconnect the metadata sidecar: on the shared network every replica uses it for
  // task-role credentials.
  for (const id of targets) {
    try {
      await dockerNetworkDisconnectImpl(networkName, id);
    } catch (err) {
      void err;
    }
  }
  if (drainIps.size === 0) return;
  let reattached = false;
  for (const [id, ip] of drainIps) {
    try {
      await dockerNetworkConnectImpl(networkName, id, { ip, aliases: [] });
      reattached = true;
    } catch {
      /** Best-effort: cleanup stops and removes it anyway. */
    }
  }
  if (reattached) await sleep(reloadDrainMs);
}

const defaultDockerNetworkDisconnectImpl = async (
  networkName: string,
  containerId: string
): Promise<void> => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { getDockerCmd } = await import('../utils/docker-cmd.js');
  const execFileAsync = promisify(execFile);
  await execFileAsync(getDockerCmd(), [
    'network',
    'disconnect',
    '--force',
    networkName,
    containerId,
  ]);
};

let dockerNetworkDisconnectImpl: (networkName: string, containerId: string) => Promise<void> =
  defaultDockerNetworkDisconnectImpl;

/**
 * Test-only hook to substitute / spy on the `docker network disconnect`
 * step the rolling primitive runs before tearing the old replica down.
 * Pass `undefined` to restore the production `execFile`-backed impl.
 *
 * @internal
 */
export function __setDockerNetworkDisconnectImpl(
  impl: ((networkName: string, containerId: string) => Promise<void>) | undefined
): void {
  if (impl === undefined) {
    dockerNetworkDisconnectImpl = defaultDockerNetworkDisconnectImpl;
    return;
  }
  dockerNetworkDisconnectImpl = impl;
}

/** Probe inside the container: on Docker Desktop the host cannot route to container IPs. */
async function waitForReplicaTcpReady(
  service: ResolvedEcsService,
  replica: ServiceReplicaInstance,
  opts: {
    timeoutMs: number;
    intervalMs: number;
    label?: string;
    isShuttingDown?: () => boolean;
  }
): Promise<ReadinessOutcome> {
  const logger = getLogger().child('ecs-service');
  const label = opts.label ?? `Shadow replica r${replica.index} (gen ${replica.generation})`;
  const networkName = replica.state.network?.networkName;
  if (!networkName) return 'ready';

  const essential = service.task.containers.find((c) => c.essential) ?? service.task.containers[0];
  if (!essential || essential.portMappings.length === 0) {
    return 'ready';
  }
  const started = replica.state.startedContainers.find((c) => c.name === essential.name);
  if (!started) return 'ready';

  const port = essential.portMappings[0]!.containerPort;
  const startedAt = Date.now();
  const deadline = startedAt + opts.timeoutMs;
  let lastErr: string | undefined;
  let target = formatAuthority(started.name, port);
  let inContainer = true;
  let ip: string | undefined;
  while (Date.now() < deadline) {
    if (opts.isShuttingDown?.()) return 'not-ready';
    if (inContainer) {
      const result = await listenProbeImpl(started.id, port, deadline - Date.now());
      if (result.kind === 'listening') {
        logger.debug(
          `${label}: port ${port} listening in ${Date.now() - startedAt}ms (in-container check).`
        );
        return 'ready';
      }
      if (result.kind === 'unsupported') {
        logger.debug(
          `${label}: in-container LISTEN check unavailable (${result.detail}); ` +
            'falling back to a host-side TCP connect.'
        );
        inContainer = false;
        continue;
      }
      if (result.kind === 'exited') {
        logger.warn(`${label}: the container exited before port ${port} listened. Proceeding.`);
        return 'exited';
      }
      lastErr = result.kind === 'not-listening' ? 'not listening yet' : result.detail;
    } else {
      if (ip === undefined) {
        try {
          ip = await getContainerNetworkIp(
            networkEndpointId(replica.state, started.name, started.id),
            networkName
          );
        } catch (err) {
          logger.warn(
            `${label}: TCP-ready probe could not resolve docker IP: ` +
              `${err instanceof Error ? err.message : String(err)}. Proceeding.`
          );
          return 'not-ready';
        }
        if (!ip) {
          logger.warn(
            `${label}: TCP-ready probe found no docker IP for ${started.name} on ` +
              `${networkName}. Proceeding.`
          );
          return 'not-ready';
        }
        target = formatAuthority(ip, port);
      }
      try {
        await tcpProbeImpl(ip, port);
        logger.debug(`${label}: TCP probe ${target} accepted in ${Date.now() - startedAt}ms.`);
        return 'ready';
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
      }
    }
    await sleep(opts.intervalMs);
  }
  logger.warn(
    `${label}: TCP probe ${target} did not accept within ${opts.timeoutMs}ms ` +
      `(last: ${lastErr ?? 'n/a'}). Proceeding anyway — the new source is the user ` +
      'intent. Initial requests may 502 until the app finishes binding.'
  );
  return 'not-ready';
}

export type ReadinessOutcome = 'ready' | 'not-ready' | 'exited';

export type ListenProbeResult =
  | { kind: 'listening' }
  | { kind: 'not-listening' }
  | { kind: 'unsupported'; detail: string }
  | { kind: 'error'; detail: string }
  | { kind: 'exited'; detail: string };

/**
 * POSIX `sh` script behind {@link dockerExecListenProbe}; `$1` is the
 * port. Exits 0 when a socket on a NON-loopback address of the
 * container is in LISTEN state (`st` `0A`) on that port, 3 when none
 * is, 4 when neither `/proc/net/tcp` nor `/proc/net/tcp6` is readable.
 * A loopback-only bind is NOT ready: no peer can reach it. The kernel
 * prints the port as 4 upper-case hex digits and an IPv4 address in
 * host byte order, so 127.x.x.x ends in `7F` (also inside an IPv4-mapped
 * `::ffff:127.x.x.x` in `tcp6`).
 *
 * Exported for the unit test that runs it against fixture `/proc` files.
 *
 * @internal
 */
export const LISTEN_PROBE_SCRIPT = [
  'p=$(printf "%04X" "$1")',
  'seen=0',
  'for f in /proc/net/tcp /proc/net/tcp6; do',
  '  [ -r "$f" ] || continue',
  '  seen=1',
  '  while read -r _ l _ s _; do',
  '    [ "$s" = 0A ] || continue',
  '    case "$l" in *:"$p") ;; *) continue ;; esac',
  '    case "$l" in ??????7F:*|0000000000000000FFFF0000??????7F:*) continue ;; esac',
  '    case "$l" in 00000000000000000000000001000000:*) continue ;; esac',
  '    exit 0',
  '  done < "$f"',
  'done',
  '[ "$seen" = 1 ] && exit 3',
  'exit 4',
].join('\n');

/**
 * Production in-container LISTEN check:
 * `docker exec <id> sh -c <LISTEN_PROBE_SCRIPT> sh <port>`. The port
 * rides as a positional argument, never interpolated into the script.
 * Exit 126 / 127 with a "not found" stderr is docker's "could not exec
 * `sh`" — the image has no shell — and maps to `unsupported`, as does the
 * script's own exit 4; every other failure is transient (`error`).
 *
 * Exported for its exit-code mapping unit test.
 *
 * @internal
 */
export async function dockerExecListenProbe(
  containerId: string,
  port: number,
  timeoutMs = 10_000
): Promise<ListenProbeResult> {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { getDockerCmd } = await import('../utils/docker-cmd.js');
  try {
    await promisify(execFile)(
      getDockerCmd(),
      ['exec', containerId, 'sh', '-c', LISTEN_PROBE_SCRIPT, 'sh', String(port)],
      { timeout: Math.max(1, Math.min(10_000, timeoutMs)) }
    );
    return { kind: 'listening' };
  } catch (err) {
    const e = err as { code?: unknown; signal?: unknown; stderr?: unknown; message?: string };
    // Never use e.message for an exec that ran: it echoes the whole argv, script included.
    const ran = typeof e.code === 'number' || typeof e.signal === 'string';
    const detail = flattenToOneLine(
      (typeof e.stderr === 'string' && e.stderr.trim()) ||
        (ran ? `exit ${String(e.code ?? e.signal)}` : e.message || String(err))
    ).slice(0, 200);
    if (e.code === 3) return { kind: 'not-listening' };
    if (e.code === 4) return { kind: 'unsupported', detail: 'no readable /proc/net/tcp' };
    // 126 also means exec into a stopped container; only a missing `sh` is a property of the
    // image.
    const stderr = typeof e.stderr === 'string' ? e.stderr : '';
    if (/is not running|stopped state/i.test(stderr)) return { kind: 'exited', detail };
    if ((e.code === 126 || e.code === 127) && /not found|no such file/i.test(stderr)) {
      return { kind: 'unsupported', detail };
    }
    return { kind: 'error', detail };
  }
}

let listenProbeImpl: (
  containerId: string,
  port: number,
  timeoutMs?: number
) => Promise<ListenProbeResult> = dockerExecListenProbe;

/**
 * Test-only hook to substitute the in-container LISTEN check. Pass
 * `undefined` to restore the production `docker exec` impl.
 *
 * @internal
 */
export function __setListenProbeImpl(
  impl:
    | ((containerId: string, port: number, timeoutMs?: number) => Promise<ListenProbeResult>)
    | undefined
): void {
  listenProbeImpl = impl ?? dockerExecListenProbe;
}

async function waitForContainerListening(
  containerId: string,
  port: number,
  deadline: number
): Promise<ReadinessOutcome> {
  while (Date.now() < deadline) {
    const result = await listenProbeImpl(containerId, port, deadline - Date.now());
    if (result.kind === 'listening') return 'ready';
    if (result.kind === 'exited') return 'exited';
    if (result.kind === 'unsupported') return 'not-ready';
    await sleep(shadowReadyIntervalMs);
  }
  return 'not-ready';
}

const defaultTcpProbeImpl = async (host: string, port: number): Promise<void> => {
  const { createConnection } = await import('node:net');
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection({ host, port });
    const onError = (err: Error): void => {
      socket.destroy();
      reject(err);
    };
    socket.once('connect', () => {
      socket.destroy();
      resolve();
    });
    socket.once('error', onError);
  });
};

let tcpProbeImpl: (host: string, port: number) => Promise<void> = defaultTcpProbeImpl;

/**
 * Test-only hook to short-circuit the TCP-connect probe in unit tests
 * (the runner's rolling primitive's pre-swap readiness gate). Pass
 * `undefined` to restore the production `node:net` `createConnection`
 * implementation.
 *
 * @internal
 */
export function __setTcpProbeImpl(
  impl: ((host: string, port: number) => Promise<void>) | undefined
): void {
  if (impl === undefined) {
    tcpProbeImpl = defaultTcpProbeImpl;
    return;
  }
  tcpProbeImpl = impl;
}

async function watchReplica(
  service: ResolvedEcsService,
  options: ServiceRunnerOptions,
  instance: ServiceReplicaInstance,
  runState: ServiceRunState
): Promise<void> {
  const logger = getLogger().child('ecs-service');
  while (!instance.shuttingDown && !runState.shuttingDown) {
    const essentialId = pickEssentialContainerId(instance, service);
    if (!essentialId) {
      await sleep(500);
      continue;
    }
    // `docker wait` can lag past a whole soft reload, so snapshot the generation; the in-progress
    // flag is not enough.
    const softReloadGenBeforeWait = instance.softReloadGeneration ?? 0;
    let exitCode: number;
    try {
      exitCode = await waitForExitImpl(essentialId);
    } catch (err) {
      logger.debug(
        `docker wait failed for replica ${instance.index}: ` +
          `${err instanceof Error ? err.message : String(err)}`
      );
      exitCode = -1;
    }
    if (instance.shuttingDown || runState.shuttingDown) return;

    const softReloadHappenedMidWait =
      (instance.softReloadGeneration ?? 0) !== softReloadGenBeforeWait;
    if (instance.softReloadInProgress || softReloadHappenedMidWait) {
      while (instance.softReloadInProgress && !instance.shuttingDown && !runState.shuttingDown) {
        await sleep(100);
      }
      if (instance.shuttingDown || runState.shuttingDown) return;
      continue;
    }

    logger.warn(
      `Replica ${instance.index} essential container exited with code ${exitCode} ` +
        `(restartCount=${instance.restartCount}).`
    );
    const willRestart = shouldRestart(exitCode, options.restartPolicy);
    if (!willRestart || instance.restartCount === 0) {
      await printExitedContainerLogs(instance.index, essentialId, logger);
    }
    if (!willRestart) {
      logger.warn(
        `Replica ${instance.index} not restarting (policy=${options.restartPolicy}, ` +
          `exit=${exitCode}). Service running in degraded mode.`
      );
      // Do not call cleanupEcsRun here: the controller's shutdown path is the single owner of
      // teardown.
      instance.shuttingDown = true;
      return;
    }

    const delay = backoffDelayMs(instance.restartCount);
    logger.info(`Restarting replica ${instance.index} in ${delay}ms...`);
    await sleep(delay);
    if (instance.shuttingDown || runState.shuttingDown) return;

    if (options.discovery) {
      for (const handle of instance.cloudMapHandles) {
        try {
          options.discovery.registry.unregister(handle);
        } catch {
          /** Best-effort unregister. */
        }
      }
      instance.cloudMapHandles = [];
    }
    unregisterReplicaFromFrontDoor(instance, options.frontDoor);

    try {
      await cleanupEcsRun(instance.state, {
        keepRunning: false,
      });
    } catch (err) {
      logger.debug(
        `Replica ${instance.index} pre-restart cleanup failed: ` +
          `${err instanceof Error ? err.message : String(err)}`
      );
    }
    instance.state = createEcsRunState();
    instance.restartCount += 1;

    const isShuttingDown = (): boolean => instance.shuttingDown || runState.shuttingDown;
    const bootPromise = (async (): Promise<void> => {
      await bootReplica(service, options, instance, { deferPublish: true });
      const deadline = Date.now() + shadowReadyTimeoutMs;
      const label = `Restarted replica r${instance.index} (gen ${instance.generation})`;
      const outcome = await waitForReplicaTcpReady(service, instance, {
        timeoutMs: shadowReadyTimeoutMs,
        intervalMs: shadowReadyIntervalMs,
        label,
        isShuttingDown,
      });
      if (outcome === 'exited') return;
      await publishGatedReplica(service, options, instance, deadline, isShuttingDown, label);
    })();
    instance.inFlightBoot = bootPromise;
    try {
      await bootPromise;
    } catch (err) {
      instance.lastError = err instanceof Error ? err : new Error(String(err));
      logger.error(
        `Replica ${instance.index} restart failed: ` +
          `${instance.lastError.message}. Service running in degraded mode.`
      );
      instance.shuttingDown = true;
      return;
    } finally {
      instance.inFlightBoot = undefined;
    }
  }
}

function pickEssentialContainerId(
  instance: ServiceReplicaInstance,
  service?: ResolvedEcsService
): string | undefined {
  if (service) {
    const essential =
      service.task.containers.find((c) => c.essential) ?? service.task.containers[0];
    if (essential) {
      const started = instance.state.startedContainers.find((c) => c.name === essential.name);
      if (started) return started.id;
    }
  }
  return instance.state.startedContainers[0]?.id;
}

const defaultWaitForExitImpl = async (containerId: string): Promise<number> => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { getDockerCmd } = await import('../utils/docker-cmd.js');
  const execFileAsync = promisify(execFile);
  const { stdout } = await execFileAsync(getDockerCmd(), ['wait', containerId], {
    maxBuffer: 1024 * 1024,
  });
  const code = parseInt(stdout.trim(), 10);
  return Number.isFinite(code) ? code : -1;
};

let waitForExitImpl: (containerId: string) => Promise<number> = defaultWaitForExitImpl;

export function __setWaitForExitImpl(
  impl: ((containerId: string) => Promise<number>) | undefined
): void {
  if (impl === undefined) {
    waitForExitImpl = defaultWaitForExitImpl;
    return;
  }
  waitForExitImpl = impl;
}

const EXIT_LOG_TAIL_LINES = 50;

const defaultReadContainerLogsImpl = async (containerId: string): Promise<string> => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { getDockerCmd } = await import('../utils/docker-cmd.js');
  const execFileAsync = promisify(execFile);
  const { stdout, stderr } = await execFileAsync(
    getDockerCmd(),
    ['logs', '--tail', String(EXIT_LOG_TAIL_LINES), containerId],
    { maxBuffer: 4 * 1024 * 1024 }
  );
  return [stdout, stderr].filter((s) => s.length > 0).join('\n');
};

/**
 * One warn per line: studio pattern-matches unprefixed stdout lines, so app output could re-point
 * its proxy.
 */
export async function printExitedContainerLogs(
  replicaIndex: number,
  containerId: string,
  logger: { warn: (m: string) => void; debug: (m: string) => void },
  read: (id: string) => Promise<string> = defaultReadContainerLogsImpl
): Promise<void> {
  let raw: string;
  try {
    raw = await read(containerId);
  } catch (err) {
    logger.debug(
      `Replica ${replicaIndex}: could not read container logs: ${err instanceof Error ? err.message : String(err)}`
    );
    return;
  }
  const tail = raw.trimEnd();
  if (tail.length === 0) return;
  logger.warn(
    `Replica ${replicaIndex} essential container logs (last ${EXIT_LOG_TAIL_LINES} lines):`
  );
  for (const line of tail.split(/\r?\n/)) {
    const flat = flattenToOneLine(line).trimEnd();
    if (flat.trim().length === 0) continue;
    logger.warn(`Replica ${replicaIndex} | ${flat}`);
  }
}

const defaultSleepImpl = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

let sleepImpl: (ms: number) => Promise<void> = defaultSleepImpl;

export function __setSleepImpl(impl: ((ms: number) => Promise<void>) | undefined): void {
  if (impl === undefined) {
    sleepImpl = defaultSleepImpl;
    return;
  }
  sleepImpl = impl;
}

function sleep(ms: number): Promise<void> {
  return sleepImpl(ms);
}

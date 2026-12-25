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
import { dockerImageOperand } from '../utils/docker-image-operand.js';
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
import { resolveEcsTaskPlatform } from './ecs-task-platform.js';

export { resolveEcsTaskPlatform };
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

export class EcsTaskRunnerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EcsTaskRunnerError';
    Object.setPrototypeOf(this, EcsTaskRunnerError.prototype);
  }
}

export interface RunEcsTaskOptions {
  cluster: string;
  /** Keyed by container name; the `Parameters` key applies to every container. */
  envOverrides?: Record<string, Record<string, string | null> | undefined>;
  containerHost: string;
  skipHostPortPublish?: boolean;
  hostPortOverrides?: Record<number, number>;
  ephemeralPublishContainerPorts?: number[];
  allocateHostPort?: () => Promise<number>;
  /** Secret: real role credentials, only for containers that keep a "real-aws" exception. */
  mixedModeRoleCredentials?: {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
  };
  taskCredentials?: {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
  };
  taskRoleArn?: string;
  platformOverride?: string;
  skipPull: boolean;
  skipBuild?: boolean;
  ecrRoleArn?: string;
  profile?: string;
  keepRunning: boolean;
  detach: boolean;
  onReady?: () => void;
  region?: string;
  stackRegion?: string;
  stateRecordRegion?: string;
  imagePlanByContainer?: Map<string, string>;
  imageOverrideByContainer?: ReadonlyMap<string, string>;
  subnetOctet?: number;
  addHostFlags?: ReadonlyArray<string>;
  hostGatewayExtraHosts?: ReadonlyArray<{ host: string; ip: string }>;
  existingNetwork?: TaskNetwork;
  networkAliasesByContainer?: ReadonlyMap<string, ReadonlyArray<string>>;
  containerNameAliasOmitted?: ReadonlySet<string>;
  profileCredentialsFile?: { hostPath: string; containerPath: string; profileName: string };
  defaultCredentials?: { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
}

export interface EcsRunState {
  network: TaskNetwork | undefined;
  dockerVolumeNames: string[];
  startedContainers: { name: string; id: string }[];
  logStoppers: ContainerLogStopper[];
  publishedEndpoints: PublishedHostEndpoint[];
  forwarders: EcsRunForwarder[];
}

export interface EcsRunForwarder {
  containerName: string;
  name: string;
  id: string;
  joined: boolean;
}

export interface PublishedHostEndpoint {
  containerName: string;
  containerPort: number;
  host: string;
  hostPort: number;
  protocol: string;
  overridden: boolean;
}

export interface RunEcsTaskResult {
  exitCode: number;
  essentialContainerName?: string;
  state: EcsRunState;
}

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

const LOG_DRAIN_TIMEOUT_MS = 2000;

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

  // Unjoined forwarders only hold published ports, so remove them even under keepRunning.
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
    // Remove forwarders after containers, which share their network namespace. PID 1 node ignores
    // SIGTERM.
    await removeForwarders(state.forwarders);
    state.forwarders = [];
  }

  // A runner-owned network and its sidecar are torn down even under keepRunning; a caller-owned
  // network is left for the caller to destroy.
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
  for (const f of forwarders) await removeContainer(f.id || f.name);
}

export function mergeHostGatewayAddHostFlags(
  addHostFlags: ReadonlyArray<string> | undefined,
  hostGatewayExtraHosts: ReadonlyArray<{ host: string; ip: string }> | undefined
): string[] {
  return [
    ...(addHostFlags ?? []),
    ...(hostGatewayExtraHosts ?? []).flatMap((h) => ['--add-host', `${h.host}:${h.ip}`]),
  ];
}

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

  assertEcsTaskCommandsResolved(task);

  for (const w of task.warnings) logger.warn(w);

  const dag = buildDependencyGraph(task.containers);
  const startOrder = topoSort(dag, task.containers);

  // Refuse before any image, secret fetch or resource: finch puts `-e KEY=<value>` on the limactl
  // argv.
  const finchRefusals: string[] = [];
  for (const c of task.containers) {
    const refusal = finchSecretArgvRefusal(
      [
        ...c.secrets.map((s) => s.name),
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

  // Never resolve dynamic references into argv: any local process can read it.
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

  const imagePlan = options.imagePlanByContainer ?? new Map<string, string>();
  if (!options.imagePlanByContainer) {
    await prepareImages(task, imagePlan, options);
  }

  // Overridden secrets are not fetched: the caller may lack credentials for the secret's account.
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
          workload: { containerName: c.name },
        })
      );
    }
  } finally {
    dynamicRefs.dispose();
  }

  const containerRegion = await resolveContainerRegion({
    region: options.region,
    stackRegion: options.stackRegion ?? task.stack?.region,
    stateRegion: options.stateRecordRegion,
    profile: options.profile,
  });

  if (options.existingNetwork) {
    state.network = { ...options.existingNetwork, ownedByCaller: true };
  } else {
    const netCreateOpts: Parameters<typeof createTaskNetwork>[0] = {
      prefix: options.cluster,
      skipPull: options.skipPull,
    };
    if (options.taskCredentials) netCreateOpts.credentials = options.taskCredentials;
    if (options.cluster) netCreateOpts.cluster = options.cluster;
    // SDKs read task-role credentials only from 169.254.170.2, so a task role must keep that /24.
    if (!options.taskRoleArn) {
      netCreateOpts.subnetOctet = options.subnetOctet ?? SHARED_SVC_SUBNET_OCTET;
    }
    state.network = await createTaskNetwork(netCreateOpts);
  }

  const volumeByName = await realizeDockerVolumes(task.volumes, state);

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

  const mergedAddHostFlags = mergeHostGatewayAddHostFlags(
    options.addHostFlags,
    options.hostGatewayExtraHosts
  );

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

  const startedByName = new Map<string, { id: string; container: ResolvedEcsContainer }>();
  const logStopperByName = new Map<string, ContainerLogStopper>();
  for (const containerName of startOrder) {
    const container = task.containers.find((c) => c.name === containerName)!;
    await awaitDependencies(container, startedByName);

    const cmd = dockerCmds.get(container.name)!;
    const { sensitiveEnv, loopbackPorts } = cmd;
    let args = cmd.args;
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

  options.onReady?.();

  const essential = task.containers.find((c) => c.essential) ?? task.containers[0]!;
  const essentialId = startedByName.get(essential.name)?.id;
  if (!essentialId) {
    throw new EcsTaskRunnerError(
      `Essential container ${displayIdent(essential.name)} did not start.`
    );
  }
  const exitCode = await waitForContainerExit(essentialId);
  // Drain logs before teardown, or a quickly exiting container loses its output.
  await logStopperByName.get(essential.name)?.drain(LOG_DRAIN_TIMEOUT_MS);
  return { exitCode, essentialContainerName: essential.name, state };
}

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
    // Ignore: the later `docker rm -f` covers stuck containers.
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

export async function prepareImages(
  task: ResolvedEcsTask,
  out: Map<string, string>,
  options: RunEcsTaskOptions
): Promise<void> {
  const logger = getLogger().child('ecs-runner');
  for (const container of task.containers) {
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
  // Must be the same platform `buildDockerRunArgs` passes to `docker run`.
  const platform = resolveEcsTaskPlatform(task, options.platformOverride);
  switch (image.kind) {
    case 'same-stack-ecr':
    case 'unresolved':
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
      // The platform is part of the tag so `--no-build` never reuses another architecture's image.
      const tag = ecsAssetImageTag(image.assetHash, platform ?? asset.source.platform);
      // Without assetHash the tag is shared by unrelated assets, so `--no-build` could run a stale
      // image.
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
        const subject = `Container ${displayIdent(container.name)}`;
        const tagArgs = [
          'tag',
          dockerImageOperand(actualTag, subject),
          dockerImageOperand(tag, subject),
        ];
        try {
          await runDockerStreaming(tagArgs);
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

function dynamicReferenceEnvKeys(
  container: ResolvedEcsTask['containers'][number],
  overrides: RunEcsTaskOptions['envOverrides']
): string[] {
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
  sidecarIp?: string;
  taskCredentials?: {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
  };
  mixedModeRoleCredentials?: {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
  };
  skipHostPortPublish?: boolean;
  hostPortOverrides?: Record<number, number>;
  autoRemappedContainerPorts?: ReadonlySet<number>;
  ephemeralPublishContainerPorts?: number[];
  addHostFlags?: ReadonlyArray<string>;
  networkAliases?: ReadonlyArray<string>;
  omitContainerNameAlias?: boolean;
  profileCredentialsFile?: { hostPath: string; containerPath: string; profileName: string };
  defaultCredentials?: { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
}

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
      if (seen.has(cp)) continue;
      if (ephemeralPorts.has(cp)) continue;
      if (userOverrides && userOverrides[cp] !== undefined) continue;
      const declaredHostPort = pm.hostPort ?? cp;
      if (declaredHostPort >= 1024) continue;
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

export function buildDockerRunArgs(opts: BuildDockerRunArgs): {
  args: string[];
  sensitiveEnv: Record<string, string>;
  collisions: string[];
  publishedEndpoints: PublishedHostEndpoint[];
  loopbackPorts: number[];
  forwarder?: {
    name: string;
    namespace: LoopbackForwarderNamespace;
    args: string[];
  };
} {
  const { task, container, image, network, volumeByName, secrets, containerHost, roleArn } = opts;
  // Docker refuses --network-alias, -p, --add-host, --link with `--network container:`; the owner
  // gets them.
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

  const dockerName = `${getEmbedConfig().resourceNamePrefix}-${task.family}-${container.name}-${randHex(3)}`;
  const forwarderName = `${dockerName}-awsfwd`;
  both('--name', dockerName);
  args.push('--network', network);
  joinArgs.push('--network', `container:${forwarderName}`);
  if (!opts.omitContainerNameAlias) {
    args.push('--network-alias', container.name);
    ownerAliases.push(container.name);
  }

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

  if (opts.addHostFlags && opts.addHostFlags.length > 0) {
    for (const f of opts.addHostFlags) args.push(f);
    for (let i = 0; i + 1 < opts.addHostFlags.length; i++) {
      if (opts.addHostFlags[i] === '--add-host') ownerAddHosts.push(opts.addHostFlags[++i]!);
    }
  }

  const resolvedPlatform = resolveEcsTaskPlatform(task, opts.platformOverride);
  if (resolvedPlatform) {
    both('--platform', resolvedPlatform);
    warnIfEmulatedPlatform(resolvedPlatform, { label: `${task.family}/${container.name}` });
  }

  // Ephemeral ports must not also be fixed-published, or the port lookup may read the fixed
  // binding.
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

  // Keep `:ro` so a handler cannot tamper with the host file; mount before the user's MountPoints.
  const wiring = getActiveWorkloadAwsWiring();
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

  for (const mp of container.mountPoints) {
    const v = volumeByName.get(mp.sourceVolume);
    if (!v) continue;
    if (v.kind === 'host') {
      if (v.hostPath) {
        const ro = mp.readOnly ? ':ro' : '';
        both('-v', `${v.hostPath}:${mp.containerPath}${ro}`);
      } else {
        both('-v', mp.containerPath);
      }
    } else {
      const name = v.dockerVolumeName ?? v.name;
      const ro = mp.readOnly ? ':ro' : '';
      both('-v', `${name}:${mp.containerPath}${ro}`);
    }
  }

  let finalEnv: Record<string, string> = {};
  const metaEnv = buildMetadataEnv({
    containerName: container.name,
    ...(roleArn !== undefined && { roleArn }),
    ...(opts.region !== undefined && { region: opts.region }),
    ...(opts.sidecarIp !== undefined && { sidecarIp: opts.sidecarIp }),
  });
  Object.assign(finalEnv, metaEnv);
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
  if (profileCredentialsFile) {
    finalEnv['AWS_SHARED_CREDENTIALS_FILE'] = profileCredentialsFile.containerPath;
    finalEnv['AWS_PROFILE'] = profileCredentialsFile.profileName;
  }
  if (wiring?.mode === 'forward') {
    for (const [k, v] of Object.entries(wiring.env)) defineOwnKey(finalEnv, k, v);
  }
  // Object.assign or plain assignment would silently lose an env var or secret named `__proto__`.
  for (const [k, v] of Object.entries(container.environment)) defineOwnKey(finalEnv, k, v);
  for (const s of secrets) defineOwnKey(finalEnv, s.name, s.value);

  const overrides = opts.envOverrides;
  if (overrides) {
    applyEnvOverrideMap(finalEnv, overrides['Parameters']);
    applyEnvOverrideMap(finalEnv, overrides[container.name]);
  }
  // An `--env-vars` `"AWS_ACCESS_KEY_ID": null` opts the container out of default credentials.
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
  if (wiring) {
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
    for (const h of awsEmulatorSqsHostBlocks(finalEnv, wiring)) {
      const mapping = `${h.host}:${h.ip}`;
      args.push('--add-host', mapping);
      ownerAddHosts.push(mapping);
    }
  }

  // Secrecy: sensitive values go through `-e KEY` and the docker process env, never argv.
  const sensitiveEnvKeys = new Set<string>(SENSITIVE_ENV_KEYS);
  for (const s of secrets) sensitiveEnvKeys.add(s.name);
  // An `--env-vars` value for a declared secret, fetched or not, is still secret.
  for (const s of container.secrets) sensitiveEnvKeys.add(s.name);
  for (const n of container.droppedSecretNames ?? []) sensitiveEnvKeys.add(n);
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

  let entryPointTail: string[] = [];
  if (container.entryPoint && container.entryPoint.length > 0) {
    both('--entrypoint', container.entryPoint[0]!);
    entryPointTail = container.entryPoint.slice(1);
  }

  both(
    ...noImplicitEcrPullArgs(image),
    dockerImageOperand(
      image,
      `Container ${displayIdent(container.name)} in task ${displayIdent(task.family)}`
    ),
    ...entryPointTail,
    ...(container.command ?? [])
  );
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

/** `--health-cmd` runs via `/bin/sh -c`: CFn-supplied parts must be escaped against injection. */
function shellJoin(parts: string[]): string {
  return parts
    .map((p) => {
      if (/^[A-Za-z0-9_\-./=:]+$/.test(p)) return p;
      return `'${p.replace(/'/g, "'\\''")}'`;
    })
    .join(' ');
}

import { describeExitWithoutArgv } from '../utils/docker-argv-redaction.js';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { promisify } from 'node:util';
import { getDockerCmd, warnFinchArgvExposure } from '../utils/docker-cmd.js';
import { dockerImageOperand } from '../utils/docker-image-operand.js';
import { getLogger } from '../utils/logger.js';
import {
  DockerRunnerError,
  pullImage,
  removeContainer,
  appendEnvFlags,
  describeRefusedSensitiveEnvKeys,
  execEnvForSecrets,
  SENSITIVE_ENV_KEYS,
} from './docker-runner.js';
import { getEmbedConfig } from './embed-config.js';
import { displayToolOutput } from '../utils/ident-display.js';

const execFileAsync = promisify(execFile);

const METADATA_ENDPOINT_REPOSITORY = 'amazon/amazon-ecs-local-container-endpoints';

export const METADATA_ENDPOINT_IP = '169.254.170.2';

/** SDKs read relative credential URIs only from 169.254.170.2, so a task role requires this /24. */
export const TASK_ROLE_SUBNET_OCTET = 170;

/** Use `/creds`: `/role*` routes re-assume the role (denied) or 404. */
export const TASK_ROLE_CREDENTIALS_PATH = '/creds';

interface MetadataEndpointImage {
  image: string;
  /** Pass to every pull and run: the image is single-platform, and `DOCKER_DEFAULT_PLATFORM` may name another. */
  platform: string;
}

let metadataEndpointImage: Promise<MetadataEndpointImage> | undefined;

/** The sidecar image matching the container engine's architecture, probed once per process. */
function resolveMetadataEndpointImage(): Promise<MetadataEndpointImage> {
  // The published `latest` tag is amd64-only, so the architecture must be in the tag.
  metadataEndpointImage ??= detectEngineArch().then((arch) => ({
    image: `${METADATA_ENDPOINT_REPOSITORY}:latest-${arch}`,
    platform: `linux/${arch}`,
  }));
  return metadataEndpointImage;
}

async function detectEngineArch(): Promise<'amd64' | 'arm64'> {
  let engineArch = '';
  try {
    const { stdout } = await execFileAsync(getDockerCmd(), [
      'version',
      '--format',
      '{{.Server.Arch}}',
    ]);
    engineArch = stdout.trim();
  } catch (err) {
    // Docker-compatible CLIs may not have this template field.
    const e = err as { stderr?: string };
    getLogger()
      .child('ecs-network')
      .debug(
        `container engine architecture probe failed: ${displayToolOutput(e.stderr?.trim() || describeExitWithoutArgv(err))}`
      );
  }
  if (engineArch === 'arm64' || engineArch === 'aarch64') return 'arm64';
  if (engineArch === 'amd64' || engineArch === 'x86_64') return 'amd64';
  return process.arch === 'arm64' ? 'arm64' : 'amd64';
}

export function buildEndpointSubnet(subnetOctet: number): {
  cidr: string;
  sidecarIp: string;
} {
  if (subnetOctet < 1 || subnetOctet > 254 || !Number.isInteger(subnetOctet)) {
    throw new Error(
      `buildEndpointSubnet: subnetOctet must be an integer in 1..254 (got ${subnetOctet}).`
    );
  }
  return {
    cidr: `169.254.${subnetOctet}.0/24`,
    sidecarIp: `169.254.${subnetOctet}.2`,
  };
}

export interface TaskNetwork {
  networkName: string;
  sidecarContainerId: string;
  sidecarIp: string;
  ownedByCaller?: boolean;
  taskRoleArn?: string;
}

export interface CreateTaskNetworkOptions {
  prefix?: string;
  credentials?: {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
  };
  cluster?: string;
  skipPull?: boolean;
  subnetOctet?: number;
}

export const SHARED_SVC_SUBNET_OCTET = 171;

/** Lets the orphan sweep spare networks whose owner process is still alive. */
export const OWNER_PID_LABEL = 'cdk-local.owner-pid';
export const OWNER_HOST_LABEL = 'cdk-local.owner-host';

/** Skips 169 (IMDS), 170 (task-role subnet) unless preferred, and 0/255 (reserved by RFC 3927). */
export function fallbackSubnetOctets(preferred: number): number[] {
  const out = [preferred];
  const push = (o: number): void => {
    if (o !== preferred) out.push(o);
  };
  for (let o = 171; o <= 254; o++) push(o);
  for (let o = 1; o <= 168; o++) push(o);
  return out;
}

export function isSubnetTakenError(message: string): boolean {
  return /pool overlaps|overlaps with|overlapping|is already used|already in use/i.test(message);
}

export async function createSharedSvcNetwork(
  options: Omit<CreateTaskNetworkOptions, 'subnetOctet'> & {
    taskRole?: boolean;
  } = {}
): Promise<TaskNetwork> {
  const prefix = options.prefix ?? getEmbedConfig().resourceNamePrefix;
  await sweepOrphanedSvcNetworks(prefix);
  const suffix = randomBytes(4).toString('hex');
  const networkName = `${prefix}-svc-${suffix}`;
  const { sidecarContainerId, sidecarIp } = await createNetworkAndSidecar({
    networkName,
    subnetOctets: options.taskRole
      ? [TASK_ROLE_SUBNET_OCTET]
      : fallbackSubnetOctets(SHARED_SVC_SUBNET_OCTET),
    labels: {
      [OWNER_PID_LABEL]: String(process.pid),
      [OWNER_HOST_LABEL]: hostname(),
    },
    skipPull: options.skipPull ?? false,
    ...(options.credentials !== undefined ? { credentials: options.credentials } : {}),
    ...(options.cluster !== undefined ? { cluster: options.cluster } : {}),
  });
  return { networkName, sidecarContainerId, sidecarIp, ownedByCaller: true };
}

/**
 * A network created on another host (remote DOCKER_HOST) cannot be judged here, so it counts as
 * alive.
 */
function ownerIsAlive(pidLabel: string, hostLabel: string): boolean {
  if (hostLabel !== hostname()) return true;
  const pid = Number(pidLabel);
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/**
 * A live owner may have only its sidecar attached for minutes while building images; unlabeled
 * networks use attachment alone.
 */
export async function sweepOrphanedSvcNetworks(prefix: string): Promise<string[]> {
  const logger = getLogger().child('ecs-network');
  const filter = `${prefix}-svc-`;
  let names: string[];
  try {
    const { stdout } = await execFileAsync(getDockerCmd(), [
      'network',
      'ls',
      '--filter',
      `name=${filter}`,
      '--format',
      '{{.Name}}',
    ]);
    names = stdout
      .split('\n')
      .map((n) => n.trim())
      .filter((n) => n.length > 0);
  } catch (err) {
    const e = err as { stderr?: string; message?: string };
    logger.debug(
      `docker network ls (sweep) failed: ${displayToolOutput(e.stderr || e.message || String(err))}`
    );
    return [];
  }

  const swept: string[] = [];
  for (const name of names) {
    let attached: string[];
    try {
      const { stdout } = await execFileAsync(getDockerCmd(), [
        'network',
        'inspect',
        name,
        '--format',
        '{{range .Containers}}{{.Name}} {{end}}',
      ]);
      attached = stdout
        .split(/\s+/)
        .map((c) => c.trim())
        .filter((c) => c.length > 0);
    } catch (err) {
      const e = err as { stderr?: string; message?: string };
      logger.debug(
        `docker network inspect ${name} (sweep) failed: ${displayToolOutput(e.stderr || e.message || String(err))}`
      );
      continue;
    }

    const sidecarName = `${name}-metadata`;
    const hasLiveOwner = attached.some((c) => c !== sidecarName);
    if (hasLiveOwner) {
      continue;
    }

    let owner: { pid: string; host: string };
    try {
      const { stdout } = await execFileAsync(getDockerCmd(), [
        'network',
        'inspect',
        name,
        '--format',
        `{{index .Labels "${OWNER_PID_LABEL}"}} {{index .Labels "${OWNER_HOST_LABEL}"}}`,
      ]);
      const [pid = '', host = ''] = stdout.trim().split(/\s+/);
      owner = { pid, host };
    } catch (err) {
      const e = err as { stderr?: string; message?: string };
      logger.debug(
        `docker network inspect ${name} labels (sweep) failed: ${displayToolOutput(e.stderr || e.message || String(err))}`
      );
      continue;
    }
    if (owner.pid !== '' && ownerIsAlive(owner.pid, owner.host)) {
      if (owner.host !== hostname()) {
        logger.info(
          `Keeping shared network ${name}: it was created on host ${displayToolOutput(owner.host)}, ` +
            'whose processes cannot be checked from here; `docker network rm` it if it is stale.'
        );
      }
      continue;
    }

    logger.info(`Reclaiming orphaned shared network ${name} (no live owner)...`);
    await removeContainer(sidecarName);
    await destroyNetworkOnly(name);
    swept.push(name);
  }
  return swept;
}

/** `docker network create` is the atomic claim on a /24, so concurrent runs never share one. */
async function createNetworkAndSidecar(args: {
  networkName: string;
  subnetOctets: number[];
  labels?: Record<string, string>;
  credentials?: CreateTaskNetworkOptions['credentials'];
  cluster?: string;
  skipPull: boolean;
}): Promise<{ sidecarContainerId: string; sidecarIp: string }> {
  const logger = getLogger().child('ecs-network');
  const { networkName, subnetOctets, labels, credentials, cluster, skipPull } = args;

  const { image, platform } = await resolveMetadataEndpointImage();
  await pullImage(image, skipPull, platform);

  const labelArgs = Object.entries(labels ?? {}).flatMap(([k, v]) => ['--label', `${k}=${v}`]);
  let sidecarIp: string | undefined;
  let lastCidr = '';
  let lastDetail = '';
  logger.info(`Creating docker network ${networkName}...`);
  for (const octet of subnetOctets) {
    const subnet = buildEndpointSubnet(octet);
    lastCidr = subnet.cidr;
    logger.debug(`Trying subnet ${subnet.cidr} for ${networkName}`);
    try {
      await execFileAsync(getDockerCmd(), [
        'network',
        'create',
        '--driver',
        'bridge',
        '--subnet',
        subnet.cidr,
        ...labelArgs,
        networkName,
      ]);
      sidecarIp = subnet.sidecarIp;
      logger.info(`Created docker network ${networkName} (subnet ${subnet.cidr})`);
      break;
    } catch (err) {
      const e = err as { stderr?: string; message?: string };
      lastDetail = e.stderr?.trim() || e.message || String(err);
      if (subnetOctets.length > 1 && isSubnetTakenError(lastDetail)) {
        logger.debug(`Subnet ${subnet.cidr} is taken; trying the next link-local /24`);
        continue;
      }
      break;
    }
  }
  if (sidecarIp === undefined) {
    let hint: string;
    if (subnetOctets.length > 1) {
      hint = isSubnetTakenError(lastDetail)
        ? 'Hint: every candidate link-local /24 subnet is taken; remove leftover networks ' +
          'with `docker network ls` + `docker network rm`.'
        : 'Hint: check that the docker daemon is running and can create bridge networks.';
    } else if (isSubnetTakenError(lastDetail)) {
      hint = pinnedSubnetConflictHint(lastCidr, await findNetworkHoldingSubnet(lastCidr));
    } else {
      hint = 'Hint: check that the docker daemon is running and can create bridge networks.';
    }
    throw new DockerRunnerError(
      `docker network create failed: ${displayToolOutput(lastDetail)}. ${hint}`
    );
  }

  try {
    const sidecarContainerId = await startSidecar({
      networkName,
      sidecarIp,
      ...(credentials !== undefined ? { credentials } : {}),
      ...(cluster !== undefined ? { cluster } : {}),
    });
    return { sidecarContainerId, sidecarIp };
  } catch (err) {
    await destroyNetworkOnly(networkName);
    throw err;
  }
}

async function startSidecar(args: {
  networkName: string;
  sidecarIp: string;
  credentials?: CreateTaskNetworkOptions['credentials'];
  cluster?: string;
}): Promise<string> {
  const logger = getLogger().child('ecs-network');
  const { networkName, sidecarIp, credentials, cluster } = args;
  const { image, platform } = await resolveMetadataEndpointImage();
  const sidecarArgs: string[] = [
    'run',
    '-d',
    '--rm',
    '--platform',
    platform,
    '--name',
    `${networkName}-metadata`,
    '--network',
    networkName,
    '--ip',
    sidecarIp,
  ];
  const sidecarEnv: Record<string, string> = {};
  if (credentials) {
    sidecarEnv['AWS_ACCESS_KEY_ID'] = credentials.accessKeyId;
    sidecarEnv['AWS_SECRET_ACCESS_KEY'] = credentials.secretAccessKey;
    if (credentials.sessionToken) {
      sidecarEnv['AWS_SESSION_TOKEN'] = credentials.sessionToken;
    }
  }
  if (cluster) sidecarEnv['CLUSTER'] = cluster;
  const { passthrough: sidecarPassthroughEnv, collisions: sidecarCollisions } = appendEnvFlags(
    sidecarArgs,
    sidecarEnv,
    SENSITIVE_ENV_KEYS
  );
  if (sidecarCollisions.length > 0) {
    logger.warn(describeRefusedSensitiveEnvKeys('Metadata sidecar', sidecarCollisions));
  }
  sidecarArgs.push(dockerImageOperand(image));
  warnFinchArgvExposure(Object.keys(sidecarPassthroughEnv));

  logger.info(`Starting ECS local-container-endpoints sidecar at ${sidecarIp}...`);
  try {
    const { stdout } = await execFileAsync(getDockerCmd(), sidecarArgs, {
      maxBuffer: 10 * 1024 * 1024,
      ...execEnvForSecrets(sidecarPassthroughEnv),
    });
    return stdout.trim();
  } catch (err) {
    const e = err as { stderr?: string; message?: string };
    throw new DockerRunnerError(
      `Failed to start metadata-endpoints sidecar: ${displayToolOutput(e.stderr?.trim() || describeExitWithoutArgv(err))}`
    );
  }
}

export async function createTaskNetwork(
  options: CreateTaskNetworkOptions = {}
): Promise<TaskNetwork> {
  const prefix = options.prefix ?? getEmbedConfig().resourceNamePrefix;
  const suffix = randomBytes(4).toString('hex');
  const networkName = `${prefix}-task-${suffix}`;
  const { sidecarContainerId, sidecarIp } = await createNetworkAndSidecar({
    networkName,
    subnetOctets:
      options.subnetOctet === undefined
        ? [TASK_ROLE_SUBNET_OCTET]
        : fallbackSubnetOctets(options.subnetOctet),
    skipPull: options.skipPull ?? false,
    ...(options.credentials !== undefined ? { credentials: options.credentials } : {}),
    ...(options.cluster !== undefined ? { cluster: options.cluster } : {}),
  });
  return { networkName, sidecarContainerId, sidecarIp };
}

export function buildMetadataEnv(opts: {
  containerName: string;
  roleArn?: string;
  region?: string;
  sidecarIp?: string;
}): Record<string, string> {
  const ip = opts.sidecarIp ?? METADATA_ENDPOINT_IP;
  const env: Record<string, string> = {
    ECS_CONTAINER_METADATA_URI_V4: `http://${ip}/v4/${opts.containerName}`,
    ECS_CONTAINER_METADATA_URI: `http://${ip}/v3/${opts.containerName}`,
  };
  if (opts.roleArn) {
    if (ip !== METADATA_ENDPOINT_IP) {
      throw new DockerRunnerError(
        `A task role needs the metadata sidecar at ${METADATA_ENDPOINT_IP} (SDKs read task-role ` +
          `credentials only from there), but this task's network put it at ${ip}.`
      );
    }
    env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'] = TASK_ROLE_CREDENTIALS_PATH;
  }
  if (opts.region) env['AWS_REGION'] = opts.region;
  return env;
}

/**
 * One role per sidecar: never give it the caller's own credentials to assume roles, as every
 * container could read them at `/creds`.
 */
export async function serveTaskRoleFromSharedSidecar(
  net: TaskNetwork,
  args: {
    roleArn: string;
    credentials: NonNullable<CreateTaskNetworkOptions['credentials']>;
    cluster?: string;
  }
): Promise<void> {
  if (net.taskRoleArn === args.roleArn) return;
  if (net.taskRoleArn !== undefined) {
    throw new DockerRunnerError(
      `This run's services resolve to different task roles (${displayToolOutput(net.taskRoleArn)} ` +
        `and ${displayToolOutput(args.roleArn)}; on a --watch reload, the task role changed ` +
        `since startup), but the shared metadata sidecar at ` +
        `${METADATA_ENDPOINT_IP} can serve only one. Pass one role for every service with ` +
        '`--assume-role <arn>`, start the services in separate runs one at a time, or restart ' +
        'the run after changing the role.'
    );
  }
  if (net.sidecarIp !== METADATA_ENDPOINT_IP) {
    throw new DockerRunnerError(
      `A task role needs the metadata sidecar at ${METADATA_ENDPOINT_IP}, but network ` +
        `${net.networkName} put it at ${net.sidecarIp}.`
    );
  }
  getLogger()
    .child('ecs-network')
    .info(
      `Restarting the metadata sidecar to serve task role ${displayToolOutput(args.roleArn)}...`
    );
  await removeContainer(net.sidecarContainerId);
  net.sidecarContainerId = await startSidecar({
    networkName: net.networkName,
    sidecarIp: net.sidecarIp,
    credentials: args.credentials,
    ...(args.cluster !== undefined ? { cluster: args.cluster } : {}),
  });
  net.taskRoleArn = args.roleArn;
}

async function findNetworkHoldingSubnet(cidr: string): Promise<string | undefined> {
  try {
    const { stdout: ls } = await execFileAsync(getDockerCmd(), [
      'network',
      'ls',
      '--format',
      '{{.Name}}',
    ]);
    const names = ls
      .split('\n')
      .map((n) => n.trim())
      .filter((n) => n.length > 0);
    if (names.length === 0) return undefined;
    const { stdout } = await execFileAsync(getDockerCmd(), [
      'network',
      'inspect',
      '--format',
      '{{.Name}} {{range .IPAM.Config}}{{.Subnet}} {{end}}',
      ...names,
    ]);
    for (const line of stdout.split('\n')) {
      const [name, ...subnets] = line.trim().split(/\s+/);
      if (name && subnets.includes(cidr)) return name;
    }
  } catch {
    // A conflict message without the holder's name is still correct.
  }
  return undefined;
}

function pinnedSubnetConflictHint(cidr: string, holder: string | undefined): string {
  const { productName, cliName } = getEmbedConfig();
  const who =
    holder !== undefined
      ? `docker network ${displayToolOutput(holder)} already holds ${cidr}`
      : `another network already holds ${cidr}`;
  const remove =
    holder !== undefined
      ? `\`docker network rm ${displayToolOutput(holder)}\``
      : '`docker network ls` + `docker network rm`';
  return (
    `Hint: ${who}. A task role needs that subnet: AWS SDKs read task-role credentials only ` +
    `from the metadata sidecar at ${METADATA_ENDPOINT_IP}, so a ${productName} run with a task ` +
    `role (\`${cliName} run-task\` / \`start-service\` / \`start-alb\` with \`--assume-role\`) ` +
    `cannot move to another subnet, and only one can be active per host. Stop the run that ` +
    `owns it, or remove a leftover network with ${remove}, then retry.`
  );
}

export async function destroyTaskNetwork(net: TaskNetwork | undefined): Promise<void> {
  if (!net) return;
  await removeContainer(net.sidecarContainerId);
  await destroyNetworkOnly(net.networkName);
}

async function destroyNetworkOnly(networkName: string): Promise<void> {
  if (!networkName) return;
  const logger = getLogger().child('ecs-network');
  try {
    await execFileAsync(getDockerCmd(), ['network', 'rm', networkName]);
    logger.debug(`Removed docker network ${networkName}`);
  } catch (err) {
    const e = err as { stderr?: string; message?: string };
    logger.debug(
      `docker network rm ${networkName} failed: ${displayToolOutput(e.stderr || e.message || String(err))}`
    );
  }
}

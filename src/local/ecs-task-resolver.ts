import { dirname, isAbsolute, resolve } from 'node:path';
import { IMAGE_OPERAND_RULE, isDockerImageOperand } from '../utils/docker-image-operand.js';
import { resourcesWithNestedStacks } from '../synthesis/nested-stacks.js';
import {
  getActiveWorkloadAwsWiring,
  stateProvenanceKnown,
  stateRecordIsEmulatorCopy,
  takeAwsEmulatorStateSourceHint,
} from './workload-aws-wiring.js';
import { existsSync, statSync } from 'node:fs';
import type { StackInfo } from '../synthesis/assembly-reader.js';
import type { TemplateResource } from '../types/resource.js';
import { buildCdkPathIndex, resolveCdkPathToLogicalIds } from '../cli/cdk-path.js';
import { describeStacks, selectTargetStack } from '../cli/stack-matcher.js';
import {
  formatSameStackRepoGap,
  formatStateRemedy,
  substituteImagePlaceholders,
  tryResolveImageFnJoin,
  contextForContainer,
  type ImageResolutionContext,
} from './intrinsic-image.js';
import {
  containsCrossStackIntrinsic,
  resolveWithSensitivity,
  resolveWithSensitivityAsync,
  substituteWithSensitivity,
  type CrossStackResolver,
  type StateSubstitutionResult,
  type SubstitutionContext,
} from './state-resolver.js';
import {
  crossStackSecretArgvReason,
  crossStackSecretCheckOf,
  crossStackSecretValueFromReason,
  watchResolved,
} from './cross-stack-secret-check.js';
import {
  getAttReads,
  isSecretCapableGetAtt,
  readsSecretCapableAttribute,
} from './secret-attributes.js';
import { prefetchStateAttributes } from './state-attribute-readback.js';
import type { LocalStateProvider } from './local-state-provider.js';
import type { ResourceState } from '../types/state.js';
import {
  DynamicReferenceResolver,
  containsDynamicReference,
  crossStackDynamicReferenceHook,
} from './dynamic-reference-resolver.js';
import { getEmbedConfig } from './embed-config.js';
import { parseEcrRegistryHost } from './ecr-uri.js';
import { defineOwnKey } from '../utils/own-keys.js';
import { displayUntrustedValue } from '../utils/assembly-path.js';
import { displayIdent } from '../utils/ident-display.js';
import { isIamRoleArn } from '../utils/role-arn.js';

export interface ResolvedEcsTask {
  stack: StackInfo;
  taskDefinitionLogicalId: string;
  resource: TemplateResource;
  family: string;
  networkMode: 'bridge' | 'awsvpc' | 'host' | 'none';
  /**
   * A role with no state record gets a placeholder ARN; `${AWS::Partition}` / `${AWS::AccountId}`
   * are filled from STS by the CLI.
   */
  taskRoleArn?: string;
  taskRoleUnresolved?: { logicalId: string; reason: TaskRoleUnresolvedReason };
  executionRoleArn?: string;
  containers: ResolvedEcsContainer[];
  volumes: ResolvedEcsVolume[];
  runtimePlatform?: { cpuArchitecture: 'X86_64' | 'ARM64'; operatingSystemFamily: 'LINUX' };
  warnings: string[];
}

export interface ResolvedEcsContainer {
  name: string;
  image: ResolvedEcsImage;
  command?: string[];
  entryPoint?: string[];
  workingDirectory?: string;
  environment: Record<string, string>;
  sensitiveEnvKeys: string[];
  secrets: { name: string; valueFrom: string }[];
  droppedSecretNames?: string[];
  portMappings: {
    name?: string;
    containerPort: number;
    hostPort?: number;
    protocol: 'tcp' | 'udp';
  }[];
  mountPoints: { sourceVolume: string; containerPath: string; readOnly: boolean }[];
  dependsOn: { containerName: string; condition: 'START' | 'COMPLETE' | 'SUCCESS' | 'HEALTHY' }[];
  links: string[];
  essential: boolean;
  healthCheck?: {
    command: string[];
    interval?: number;
    timeout?: number;
    retries?: number;
    startPeriod?: number;
  };
  user?: string;
  privileged?: boolean;
  readonlyRootFilesystem?: boolean;
  ulimits: { name: string; softLimit: number; hardLimit: number }[];
  warnings: string[];
  droppedEnvWithoutState?: boolean;
  /**
   * Unresolved argv elements keep their position as '' placeholders; the run must be refused
   * before any container starts.
   */
  unresolvedCommandElements?: UnresolvedCommandElement[];
}

export interface UnresolvedCommandElement {
  field: 'Command' | 'EntryPoint' | 'HealthCheck.Command';
  index: number;
  reason: string;
}

export type ResolvedEcsImage =
  | { kind: 'cdk-asset'; assetHash?: string }
  | { kind: 'ecr'; uri: string; account: string; region: string }
  | { kind: 'public'; uri: string }
  | { kind: 'same-stack-ecr'; repoLogicalId: string; unresolvedReason: string }
  | { kind: 'unresolved'; unresolvedReason: string };

export interface ResolvedEcsVolume {
  name: string;
  kind: 'host' | 'docker';
  hostPath?: string;
  dockerVolumeConfig?: {
    scope: 'task' | 'shared';
    autoprovision?: boolean;
    driver?: string;
    driverOpts?: Record<string, string>;
    labels?: Record<string, string>;
  };
}

export class EcsTaskResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EcsTaskResolutionError';
    Object.setPrototypeOf(this, EcsTaskResolutionError.prototype);
  }
}

export function unresolvedImageReason(image: ResolvedEcsImage): string | undefined {
  return image.kind === 'same-stack-ecr' || image.kind === 'unresolved'
    ? image.unresolvedReason
    : undefined;
}

export function assertEcsTaskImagesResolvable(
  task: Pick<ResolvedEcsTask, 'containers'>,
  coveredContainers: ReadonlySet<string> | ReadonlyMap<string, unknown> = new Set()
): void {
  const reasons: string[] = [];
  for (const c of task.containers) {
    const reason = unresolvedImageReason(c.image);
    if (reason === undefined || coveredContainers.has(c.name)) continue;
    reasons.push(reason);
  }
  if (reasons.length > 0) throw new EcsTaskResolutionError(reasons.join('\n'));
}

export { PARTITION_TABLE, derivePartitionAndUrlSuffix } from './intrinsic-image.js';

export type EcsImageResolutionContext = ImageResolutionContext;

export interface ParsedEcsTarget {
  stackPattern: string | null;
  pathOrId: string;
  isPath: boolean;
}

export interface EcsImageResolutionNeeds {
  needsPseudoParameters: boolean;
  needsStateResources: boolean;
  needsEnvOrSecretSubstitution: boolean;
  needsCrossStackResolver: boolean;
  needsTaskRoleState: boolean;
}

export function detectEcsImageResolutionNeeds(stack: StackInfo): EcsImageResolutionNeeds {
  const resources = stack.template.Resources ?? {};
  let needsPseudoParameters = false;
  let needsStateResources = false;
  let needsEnvOrSecretSubstitution = false;
  let needsCrossStackResolver = false;
  let needsTaskRoleState = false;

  for (const res of Object.values(resources)) {
    if (res.Type !== 'AWS::ECS::TaskDefinition') continue;
    const props = res.Properties ?? {};
    const containers = Array.isArray(props['ContainerDefinitions'])
      ? props['ContainerDefinitions']
      : [];
    for (const c of containers) {
      if (!c || typeof c !== 'object') continue;
      const co = c as Record<string, unknown>;
      const image = co['Image'];
      const need = inspectImageForSubstitutions(image, resources);
      if (need.pseudo) needsPseudoParameters = true;
      if (need.state) needsStateResources = true;
      if (containerHasIntrinsicEnvOrSecret(co)) needsEnvOrSecretSubstitution = true;
      const argv = containerArgvElements(co);
      if (argv.some((v) => v !== null && typeof v === 'object')) {
        needsEnvOrSecretSubstitution = true;
      }
      if (argv.some(isCrossStackIntrinsic)) {
        needsEnvOrSecretSubstitution = true;
        needsCrossStackResolver = true;
      }
      if (containerHasCrossStackEnvOrSecret(co)) {
        needsEnvOrSecretSubstitution = true;
        needsCrossStackResolver = true;
      }
    }
    const rawVolumes = props['Volumes'];
    if (Array.isArray(rawVolumes)) {
      for (const v of rawVolumes) {
        if (volumeHasIntrinsicSourcePath(v)) {
          needsEnvOrSecretSubstitution = true;
          break;
        }
      }
    }
    // Own flag: the CLI loads state for it only on the bare --assume-task-role path.
    if (sameStackRoleLogicalId(props['TaskRoleArn'], resources) !== undefined) {
      needsTaskRoleState = true;
    }
    if (
      isFnJoinOrSubIntrinsic(props['TaskRoleArn']) ||
      isFnJoinOrSubIntrinsic(props['ExecutionRoleArn'])
    ) {
      needsEnvOrSecretSubstitution = true;
    }
  }
  return {
    needsPseudoParameters,
    needsStateResources,
    needsEnvOrSecretSubstitution,
    needsCrossStackResolver,
    needsTaskRoleState,
  };
}

function containerHasCrossStackEnvOrSecret(c: Record<string, unknown>): boolean {
  const env = c['Environment'];
  if (Array.isArray(env)) {
    for (const entry of env) {
      if (!entry || typeof entry !== 'object') continue;
      const v = (entry as Record<string, unknown>)['Value'];
      if (isCrossStackIntrinsic(v)) return true;
    }
  }
  const secrets = c['Secrets'];
  if (Array.isArray(secrets)) {
    for (const entry of secrets) {
      if (!entry || typeof entry !== 'object') continue;
      const v = (entry as Record<string, unknown>)['ValueFrom'];
      if (isCrossStackIntrinsic(v)) return true;
    }
  }
  return false;
}

function containerArgvElements(c: Record<string, unknown>): unknown[] {
  const health = c['HealthCheck'];
  const lists = [
    c['Command'],
    c['EntryPoint'],
    health && typeof health === 'object'
      ? (health as Record<string, unknown>)['Command']
      : undefined,
  ];
  return lists.flatMap((l) => (Array.isArray(l) ? (l as unknown[]) : []));
}

export interface EcsPrefetchScope {
  taskDefinitions?: ReadonlySet<string> | undefined;
  container?: ((name: string) => boolean) | undefined;
}

/**
 * Secret-capable argv reads are skipped here: they are refused before substitution, so never
 * needed.
 */
export async function prefetchEcsStateAttributes(
  provider: LocalStateProvider | undefined,
  resources: Record<string, ResourceState>,
  stack: StackInfo,
  scope: EcsPrefetchScope = {}
): Promise<Record<string, ResourceState>> {
  if (!provider?.resolveAttribute) return resources;
  const values: unknown[] = [];
  for (const [logicalId, resource] of Object.entries(stack.template.Resources ?? {})) {
    if (resource?.Type !== 'AWS::ECS::TaskDefinition') continue;
    if (scope.taskDefinitions && !scope.taskDefinitions.has(logicalId)) continue;
    const defs = resource.Properties?.['ContainerDefinitions'];
    if (!Array.isArray(defs)) continue;
    for (const def of defs as unknown[]) {
      if (!def || typeof def !== 'object') continue;
      const c = def as Record<string, unknown>;
      if (scope.container && !(typeof c['Name'] === 'string' && scope.container(c['Name']))) {
        continue;
      }
      for (const key of ['Environment', 'Secrets'] as const) {
        const entries = c[key];
        if (!Array.isArray(entries)) continue;
        for (const entry of entries as unknown[]) {
          if (!entry || typeof entry !== 'object') continue;
          values.push(
            (entry as Record<string, unknown>)[key === 'Environment' ? 'Value' : 'ValueFrom']
          );
        }
      }
      for (const element of containerArgvElements(c)) {
        if (!readsSecretCapableAttribute(element, resources)) values.push(element);
      }
    }
  }
  return prefetchStateAttributes(provider, resources, values);
}

export function ecsTargetTaskDefinitions(
  target: string | undefined,
  stack: StackInfo
): ReadonlySet<string> | undefined {
  if (target === undefined) return undefined;
  try {
    const parsed = parseEcsTarget(target);
    const resources = stack.template.Resources ?? {};
    const ids = parsed.isPath
      ? resolveCdkPathToLogicalIds(parsed.pathOrId, buildCdkPathIndex(stack.template)).map(
          (r) => r.logicalId
        )
      : [parsed.pathOrId];
    const out = new Set<string>();
    for (const id of ids) {
      const resource = Object.hasOwn(resources, id) ? resources[id] : undefined;
      if (resource?.Type === 'AWS::ECS::TaskDefinition') out.add(id);
      if (resource?.Type === 'AWS::ECS::Service') {
        const ref = (resource.Properties?.['TaskDefinition'] as { Ref?: unknown } | undefined)?.Ref;
        if (typeof ref === 'string') out.add(ref);
        else if (typeof resource.Properties?.['TaskDefinition'] === 'string') {
          out.add(resource.Properties['TaskDefinition'] as string);
        }
      }
    }
    return out.size > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

function isCrossStackIntrinsic(value: unknown): boolean {
  return containsCrossStackIntrinsic(value);
}

function volumeHasIntrinsicSourcePath(v: unknown): boolean {
  if (!v || typeof v !== 'object') return false;
  const host = (v as Record<string, unknown>)['Host'];
  if (!host || typeof host !== 'object') return false;
  const sp = (host as Record<string, unknown>)['SourcePath'];
  if (sp === undefined || sp === null) return false;
  if (typeof sp === 'string') return false;
  return typeof sp === 'object';
}

function isFnJoinOrSubIntrinsic(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  return 'Fn::Join' in obj || 'Fn::Sub' in obj;
}

function containerHasIntrinsicEnvOrSecret(c: Record<string, unknown>): boolean {
  const env = c['Environment'];
  if (Array.isArray(env)) {
    for (const entry of env) {
      if (!entry || typeof entry !== 'object') continue;
      const v = (entry as Record<string, unknown>)['Value'];
      if (
        v !== undefined &&
        typeof v !== 'string' &&
        typeof v !== 'number' &&
        typeof v !== 'boolean'
      ) {
        return true;
      }
    }
  }
  const secrets = c['Secrets'];
  if (Array.isArray(secrets)) {
    for (const entry of secrets) {
      if (!entry || typeof entry !== 'object') continue;
      const v = (entry as Record<string, unknown>)['ValueFrom'];
      if (v !== undefined && typeof v !== 'string') return true;
    }
  }
  return false;
}

function inspectImageForSubstitutions(
  image: unknown,
  resources: Record<string, TemplateResource>
): { pseudo: boolean; state: boolean } {
  if (!image || typeof image !== 'object') return { pseudo: false, state: false };
  const obj = image as Record<string, unknown>;

  const getAtt = obj['Fn::GetAtt'];
  if (getAtt !== undefined) {
    let lid: string | undefined;
    if (Array.isArray(getAtt) && typeof getAtt[0] === 'string') lid = getAtt[0];
    else if (typeof getAtt === 'string') lid = getAtt.split('.')[0];
    if (lid && resources[lid]?.Type === 'AWS::ECR::Repository') {
      return { pseudo: false, state: true };
    }
  }

  const join = obj['Fn::Join'];
  if (Array.isArray(join) && join.length === 2 && Array.isArray(join[1])) {
    const scan: { pseudo: boolean; state: boolean } = { pseudo: false, state: false };
    inspectIntrinsicNeeds(join[1], resources, scan);
    if (scan.pseudo || scan.state) return scan;
  }

  let sub: string | undefined;
  const subRaw = obj['Fn::Sub'];
  if (typeof subRaw === 'string') sub = subRaw;
  else if (Array.isArray(subRaw) && typeof subRaw[0] === 'string') sub = subRaw[0];
  if (!sub) return { pseudo: false, state: false };

  let pseudo = false;
  let state = false;
  const placeholderRegex = /\$\{([^}]+)\}/g;
  let m: RegExpExecArray | null;
  while ((m = placeholderRegex.exec(sub)) !== null) {
    const key = m[1]!;
    if (key.startsWith('AWS::')) {
      pseudo = true;
      continue;
    }
    const dot = key.indexOf('.');
    const lid = dot === -1 ? key : key.slice(0, dot);
    if (resources[lid]?.Type === 'AWS::ECR::Repository') state = true;
  }
  return { pseudo, state };
}

function inspectIntrinsicNeeds(
  node: unknown,
  resources: Record<string, TemplateResource>,
  scan: { pseudo: boolean; state: boolean }
): void {
  if (node === null || node === undefined) return;
  if (typeof node === 'string' || typeof node === 'number' || typeof node === 'boolean') return;
  if (Array.isArray(node)) {
    for (const item of node) inspectIntrinsicNeeds(item, resources, scan);
    return;
  }
  if (typeof node !== 'object') return;
  const obj = node as Record<string, unknown>;

  if (typeof obj['Ref'] === 'string') {
    const target = obj['Ref'];
    if (target.startsWith('AWS::')) scan.pseudo = true;
    else if (resources[target]?.Type === 'AWS::ECR::Repository') scan.state = true;
    return;
  }

  const getAtt = obj['Fn::GetAtt'];
  if (getAtt !== undefined) {
    let lid: string | undefined;
    if (Array.isArray(getAtt) && typeof getAtt[0] === 'string') lid = getAtt[0];
    else if (typeof getAtt === 'string') lid = getAtt.split('.')[0];
    if (lid && resources[lid]?.Type === 'AWS::ECR::Repository') scan.state = true;
    return;
  }

  for (const value of Object.values(obj)) {
    inspectIntrinsicNeeds(value, resources, scan);
  }
}

export function parseEcsTarget(target: string): ParsedEcsTarget {
  if (typeof target !== 'string' || target.length === 0) {
    throw new EcsTaskResolutionError(
      "Empty target. Pass a CDK display path (e.g. 'MyStack/MyService/TaskDef') or stack-qualified logical ID (e.g. 'MyStack:MyServiceTaskDefXYZ1234')."
    );
  }
  const colonIdx = target.indexOf(':');
  const slashIdx = target.indexOf('/');
  if (colonIdx > 0 && (slashIdx === -1 || colonIdx < slashIdx)) {
    const stackPattern = target.substring(0, colonIdx);
    const pathOrId = target.substring(colonIdx + 1);
    if (pathOrId.length === 0) {
      throw new EcsTaskResolutionError(`Target '${target}' has no logical ID after ':'.`);
    }
    return { stackPattern, pathOrId, isPath: pathOrId.includes('/') };
  }
  if (slashIdx > 0) {
    return { stackPattern: target.substring(0, slashIdx), pathOrId: target, isPath: true };
  }
  return { stackPattern: null, pathOrId: target, isPath: false };
}

export function resolveEcsTaskTarget(
  target: string,
  stacks: StackInfo[],
  context?: EcsImageResolutionContext
): ResolvedEcsTask {
  if (stacks.length === 0) {
    throw new EcsTaskResolutionError('No stacks found in the synthesized assembly.');
  }
  const parsed = parseEcsTarget(target);
  const stack = pickStack(parsed, stacks, target);
  const resources = stack.template.Resources ?? {};

  let logicalId: string | undefined;
  let resource: TemplateResource | undefined;

  if (parsed.isPath) {
    const index = buildCdkPathIndex(stack.template);
    const resolved = resolveCdkPathToLogicalIds(parsed.pathOrId, index);
    const taskDefs = resolved.filter(
      ({ logicalId: l }) => resources[l]?.Type === 'AWS::ECS::TaskDefinition'
    );
    if (taskDefs.length === 0) {
      throw notFoundError(target, stack, resourcesWithNestedStacks(stack, stacks));
    }
    if (taskDefs.length > 1) {
      throw new EcsTaskResolutionError(
        `Target '${target}' matches ${taskDefs.length} task definitions in ${stack.stackName}: ` +
          taskDefs.map((t) => t.logicalId).join(', ') +
          '. Refine the path or use the stack:LogicalId form.'
      );
    }
    logicalId = taskDefs[0]!.logicalId;
    resource = resources[logicalId];
  } else {
    resource = resources[parsed.pathOrId];
    if (!resource) throw notFoundError(target, stack, resourcesWithNestedStacks(stack, stacks));
    logicalId = parsed.pathOrId;
  }

  if (!logicalId || !resource)
    throw notFoundError(target, stack, resourcesWithNestedStacks(stack, stacks));

  if (resource.Type === 'AWS::Lambda::Function') {
    throw new EcsTaskResolutionError(
      `Resource ${displayIdent(logicalId)} in ${stack.stackName} is a Lambda function, not an ECS task definition. ` +
        `Use \`${getEmbedConfig().cliName} invoke\` for Lambda; \`${getEmbedConfig().cliName} run-task\` is ECS only.`
    );
  }
  if (resource.Type !== 'AWS::ECS::TaskDefinition') {
    throw new EcsTaskResolutionError(
      `Resource ${displayIdent(logicalId)} in ${stack.stackName} is ${displayIdent(resource.Type)}, not an AWS::ECS::TaskDefinition.`
    );
  }

  return extractTaskDefinitionProperties(stack, logicalId, resource, context);
}

function pickStack(parsed: ParsedEcsTarget, stacks: StackInfo[], target: string): StackInfo {
  const selection = selectTargetStack(parsed, target, stacks);
  switch (selection.kind) {
    case 'found':
      return selection.stack;
    case 'no-prefix':
      throw new EcsTaskResolutionError(
        `Multiple stacks in app, target '${parsed.pathOrId}' is missing a stack prefix. ` +
          `Use 'StackName:${parsed.pathOrId}' or 'StackName/...' (path form). ` +
          `Available stacks: ${describeStacks(stacks)}.`
      );
    case 'not-found':
      throw new EcsTaskResolutionError(
        `Stack '${selection.pattern}' not found. Available stacks: ${describeStacks(stacks)}.`
      );
    case 'ambiguous':
      throw new EcsTaskResolutionError(
        `Stack pattern '${selection.pattern}' matched ${selection.matched.length} stacks: ` +
          describeStacks(selection.matched) +
          ". Use a more specific pattern, or the stack's display path (path form)."
      );
  }
}

function extractTaskDefinitionProperties(
  stack: StackInfo,
  logicalId: string,
  resource: TemplateResource,
  context?: EcsImageResolutionContext
): ResolvedEcsTask {
  const props = resource.Properties ?? {};
  const warnings: string[] = [];

  const family = pickString(props['Family']) ?? logicalId;

  const rawNetworkMode = pickString(props['NetworkMode']) ?? 'bridge';
  let networkMode: ResolvedEcsTask['networkMode'];
  if (
    rawNetworkMode === 'bridge' ||
    rawNetworkMode === 'awsvpc' ||
    rawNetworkMode === 'host' ||
    rawNetworkMode === 'none'
  ) {
    networkMode = rawNetworkMode;
  } else {
    throw new EcsTaskResolutionError(
      `Task definition ${displayIdent(logicalId)} has unsupported NetworkMode ${displayIdent(rawNetworkMode)}. ` +
        'Supported values: bridge / awsvpc / host / none.'
    );
  }
  if (networkMode === 'awsvpc') {
    warnings.push(
      `NetworkMode 'awsvpc' on ${displayIdent(logicalId)} is mapped to docker bridge locally — ` +
        'docker cannot emulate ENI-per-task, so the task gets no VPC subnet or security group, and its traffic leaves through the host network.'
    );
  }

  if (props['ProxyConfiguration']) {
    warnings.push(
      `Task definition ${displayIdent(logicalId)} declares 'ProxyConfiguration' (custom Envoy / App Mesh bootstrap), ` +
        `which is NOT honored by '${getEmbedConfig().cliName} start-service' / '${getEmbedConfig().cliName} run-task' in v1. ` +
        'Local execution will run without the configured proxy. See design doc § 2 for the rationale.'
    );
  }

  const resources = stack.template.Resources ?? {};

  const subContext = buildSubstitutionContextFromImageContext(context);
  // Mixed mode: the role is assumed in real AWS, so it must not resolve against emulator-copy
  // records.
  const provenance = { realSideLogicalIds: context?.stateRealSideLogicalIds };
  const emulatorCopy = (id: string): boolean =>
    subContext?.resources[id] !== undefined && stateRecordIsEmulatorCopy(provenance, id);
  const dropRole = (id: string, r: { resourceType: string }): boolean =>
    emulatorCopy(id) ||
    (r.resourceType === 'AWS::IAM::Role' && context?.ignoreStateForRoles === true);
  // Template parameters carry no provenance, so a role resolves without them once provenance is
  // known.
  const provenanceKnown = stateProvenanceKnown(provenance);
  const roleSubContext = subContext
    ? {
        ...subContext,
        resources: Object.fromEntries(
          Object.entries(subContext.resources).filter(([id, r]) => !dropRole(id, r))
        ),
        ...(provenanceKnown && { parameters: {}, sensitiveParameters: new Set<string>() }),
        // Mixed mode: account and partition stay placeholders, filled from the real caller, never
        // the emulator account.
        ...(getActiveWorkloadAwsWiring()?.mixed !== undefined && {
          pseudoParameters: {
            ...subContext.pseudoParameters,
            accountId: TASK_ROLE_ACCOUNT_PLACEHOLDER,
            partition: TASK_ROLE_PARTITION_PLACEHOLDER,
          },
        }),
      }
    : subContext;
  const taskRole = resolveRoleArn(props['TaskRoleArn'], resources, roleSubContext, emulatorCopy);
  const taskRoleArn = taskRole.arn;
  const executionRoleArn = resolveRoleArn(
    props['ExecutionRoleArn'],
    resources,
    roleSubContext,
    emulatorCopy
  ).arn;

  const runtimePlatform = parseRuntimePlatform(props['RuntimePlatform']);

  const rawContainers = props['ContainerDefinitions'];
  if (!Array.isArray(rawContainers) || rawContainers.length === 0) {
    throw new EcsTaskResolutionError(
      `Task definition ${displayIdent(logicalId)} has no ContainerDefinitions.`
    );
  }
  const containers = rawContainers.map((c, idx) =>
    parseContainerDefinition(c, idx, logicalId, resources, stack, context)
  );

  for (const ctr of containers) {
    for (const w of ctr.warnings) {
      warnings.push(`Container ${displayIdent(ctr.name)}: ${w}`);
    }
  }
  if (containers.some((c) => c.droppedEnvWithoutState)) {
    const hint = takeAwsEmulatorStateSourceHint();
    if (hint) warnings.push(hint);
  }

  const rawVolumes = props['Volumes'];
  const volumes = Array.isArray(rawVolumes)
    ? rawVolumes.map((v, idx) => parseVolume(v, idx, logicalId, subContext))
    : [];

  const containerNames = new Set(containers.map((c) => c.name));
  for (const c of containers) {
    for (const d of c.dependsOn) {
      if (!containerNames.has(d.containerName)) {
        throw new EcsTaskResolutionError(
          `Container ${displayIdent(c.name)} depends on ${displayIdent(d.containerName)}, which is not defined in task ${displayIdent(logicalId)}.`
        );
      }
    }
  }

  const out: ResolvedEcsTask = {
    stack,
    taskDefinitionLogicalId: logicalId,
    resource,
    family,
    networkMode,
    containers,
    volumes,
    warnings,
  };
  if (taskRoleArn !== undefined) out.taskRoleArn = taskRoleArn;
  if (taskRole.unresolved !== undefined) out.taskRoleUnresolved = taskRole.unresolved;
  if (executionRoleArn !== undefined) out.executionRoleArn = executionRoleArn;
  if (runtimePlatform !== undefined) out.runtimePlatform = runtimePlatform;
  return out;
}

function parseRuntimePlatform(value: unknown): ResolvedEcsTask['runtimePlatform'] | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const obj = value as Record<string, unknown>;
  const cpu = obj['CpuArchitecture'];
  const os = obj['OperatingSystemFamily'];
  if (typeof cpu !== 'string' || typeof os !== 'string') return undefined;
  if (cpu !== 'X86_64' && cpu !== 'ARM64') return undefined;
  if (os !== 'LINUX') return undefined;
  return { cpuArchitecture: cpu, operatingSystemFamily: os };
}

function parseContainerDefinition(
  raw: unknown,
  idx: number,
  taskLogicalId: string,
  resources: Record<string, TemplateResource>,
  stack: StackInfo,
  context?: EcsImageResolutionContext
): ResolvedEcsContainer {
  if (!raw || typeof raw !== 'object') {
    throw new EcsTaskResolutionError(
      `Task ${displayIdent(taskLogicalId)} ContainerDefinitions[${idx}] is not an object.`
    );
  }
  const c = raw as Record<string, unknown>;
  const name = pickString(c['Name']);
  if (!name) {
    throw new EcsTaskResolutionError(
      `Task ${displayIdent(taskLogicalId)} ContainerDefinitions[${idx}] has no Name.`
    );
  }

  const image = parseContainerImage(c['Image'], name, taskLogicalId, resources, stack, context);

  const containerContext = contextForContainer(context, name);
  const subContext = buildSubstitutionContextFromImageContext(containerContext);

  const unresolvedCommandElements: UnresolvedCommandElement[] = [];
  const argv = (raw: unknown, field: UnresolvedCommandElement['field']): string[] | undefined =>
    resolveArgvArray(raw, field, subContext, containerContext, unresolvedCommandElements);
  const command = argv(c['Command'], 'Command');
  const entryPoint = argv(c['EntryPoint'], 'EntryPoint');
  const workingDirectory = pickString(c['WorkingDirectory']);

  const environment: Record<string, string> = {};
  const sensitiveEnvKeys: string[] = [];
  const droppedEnvKeys: { key: string; reason: string }[] = [];
  let droppedEnvWithoutState = false;
  if (Array.isArray(c['Environment'])) {
    for (const entry of c['Environment'] as unknown[]) {
      if (!entry || typeof entry !== 'object') continue;
      const e = entry as Record<string, unknown>;
      const key = pickString(e['Name']);
      const value = e['Value'];
      if (!key) continue;
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        // Own-key writes: Object.prototype's setter would drop an env var named `__proto__`.
        defineOwnKey(environment, key, String(value));
        continue;
      }
      if (subContext) {
        const { result: sub, consumedSensitive } = resolveWithSensitivity(value, subContext);
        if (sub.kind === 'literal') {
          defineOwnKey(environment, key, String(sub.value));
          if (consumedSensitive) sensitiveEnvKeys.push(key);
          continue;
        }
        droppedEnvKeys.push({ key, reason: sub.reason });
      } else {
        droppedEnvWithoutState = true;
        droppedEnvKeys.push({
          key,
          reason: 'intrinsic-valued; pass --from-state to substitute against deployed state',
        });
      }
    }
  }

  const secrets: ResolvedEcsContainer['secrets'] = [];
  const droppedSecretKeys: { key: string; reason: string }[] = [];
  if (Array.isArray(c['Secrets'])) {
    for (const entry of c['Secrets'] as unknown[]) {
      if (!entry || typeof entry !== 'object') continue;
      const e = entry as Record<string, unknown>;
      const sName = pickString(e['Name']);
      const valueFromRaw = e['ValueFrom'];
      if (!sName) continue;
      if (typeof valueFromRaw === 'string' && valueFromRaw.length > 0) {
        secrets.push({ name: sName, valueFrom: valueFromRaw });
        continue;
      }
      if (subContext) {
        const { result: sub, sensitive } = substituteWithSensitivity(valueFromRaw, subContext);
        if (sub.kind === 'literal' && typeof sub.value === 'string' && sub.value.length > 0) {
          const refused = sensitiveValueFromReason(sensitive, sub.value);
          if (refused !== undefined) {
            droppedSecretKeys.push({ key: sName, reason: refused });
            continue;
          }
          secrets.push({ name: sName, valueFrom: sub.value });
          continue;
        }
        droppedSecretKeys.push({
          key: sName,
          reason: sub.kind === 'literal' ? 'resolved to non-string / empty value' : sub.reason,
        });
      } else {
        droppedSecretKeys.push({
          key: sName,
          reason: 'intrinsic-valued ValueFrom; pass --from-state to resolve the deployed ARN',
        });
      }
    }
  }

  const portMappings: ResolvedEcsContainer['portMappings'] = [];
  if (Array.isArray(c['PortMappings'])) {
    for (const entry of c['PortMappings'] as unknown[]) {
      if (!entry || typeof entry !== 'object') continue;
      const p = entry as Record<string, unknown>;
      const containerPort = typeof p['ContainerPort'] === 'number' ? p['ContainerPort'] : undefined;
      if (containerPort === undefined) continue;
      const hostPort = typeof p['HostPort'] === 'number' ? p['HostPort'] : undefined;
      const protocol = pickString(p['Protocol']) === 'udp' ? 'udp' : 'tcp';
      const pm: ResolvedEcsContainer['portMappings'][number] = { containerPort, protocol };
      if (hostPort !== undefined) pm.hostPort = hostPort;
      const portName = typeof p['Name'] === 'string' ? p['Name'] : undefined;
      if (portName !== undefined) pm.name = portName;
      portMappings.push(pm);
    }
  }

  const mountPoints: ResolvedEcsContainer['mountPoints'] = [];
  if (Array.isArray(c['MountPoints'])) {
    for (const entry of c['MountPoints'] as unknown[]) {
      if (!entry || typeof entry !== 'object') continue;
      const m = entry as Record<string, unknown>;
      const sourceVolume = pickString(m['SourceVolume']);
      const containerPath = pickString(m['ContainerPath']);
      if (!sourceVolume || !containerPath) continue;
      mountPoints.push({
        sourceVolume,
        containerPath,
        readOnly: m['ReadOnly'] === true,
      });
    }
  }

  const dependsOn: ResolvedEcsContainer['dependsOn'] = [];
  if (Array.isArray(c['DependsOn'])) {
    for (const entry of c['DependsOn'] as unknown[]) {
      if (!entry || typeof entry !== 'object') continue;
      const d = entry as Record<string, unknown>;
      const containerName = pickString(d['ContainerName']);
      const condition = pickString(d['Condition']);
      if (!containerName || !condition) continue;
      if (
        condition !== 'START' &&
        condition !== 'COMPLETE' &&
        condition !== 'SUCCESS' &&
        condition !== 'HEALTHY'
      ) {
        throw new EcsTaskResolutionError(
          `Container ${displayIdent(name)} has invalid DependsOn condition ${displayIdent(condition)}. ` +
            'Accepted values: START / COMPLETE / SUCCESS / HEALTHY.'
        );
      }
      dependsOn.push({ containerName, condition });
    }
  }

  const links = pickStringArray(c['Links']) ?? [];
  const essential = c['Essential'] === false ? false : true;

  let healthCheck: ResolvedEcsContainer['healthCheck'] | undefined;
  if (c['HealthCheck'] && typeof c['HealthCheck'] === 'object') {
    const h = c['HealthCheck'] as Record<string, unknown>;
    const command2 = argv(h['Command'], 'HealthCheck.Command');
    if (command2 && command2.length > 0) {
      healthCheck = { command: command2 };
      if (typeof h['Interval'] === 'number') healthCheck.interval = h['Interval'];
      if (typeof h['Timeout'] === 'number') healthCheck.timeout = h['Timeout'];
      if (typeof h['Retries'] === 'number') healthCheck.retries = h['Retries'];
      if (typeof h['StartPeriod'] === 'number') healthCheck.startPeriod = h['StartPeriod'];
    }
  }

  const user = pickString(c['User']);
  const privileged = c['Privileged'] === true ? true : undefined;
  const readonlyRootFilesystem = c['ReadonlyRootFilesystem'] === true ? true : undefined;

  const ulimits: ResolvedEcsContainer['ulimits'] = [];
  if (Array.isArray(c['Ulimits'])) {
    for (const entry of c['Ulimits'] as unknown[]) {
      if (!entry || typeof entry !== 'object') continue;
      const u = entry as Record<string, unknown>;
      const uName = pickString(u['Name']);
      const soft = typeof u['SoftLimit'] === 'number' ? u['SoftLimit'] : undefined;
      const hard = typeof u['HardLimit'] === 'number' ? u['HardLimit'] : undefined;
      if (!uName || soft === undefined || hard === undefined) continue;
      ulimits.push({ name: uName, softLimit: soft, hardLimit: hard });
    }
  }

  const warnings: string[] = [];
  for (const d of droppedEnvKeys) {
    warnings.push(`Environment ${displayIdent(d.key)} dropped: ${d.reason}`);
  }
  for (const d of droppedSecretKeys) {
    warnings.push(`Secret ${displayIdent(d.key)} dropped: ${d.reason}`);
  }

  const out: ResolvedEcsContainer = {
    name,
    image,
    environment,
    sensitiveEnvKeys,
    secrets,
    portMappings,
    mountPoints,
    dependsOn,
    links,
    essential,
    ulimits,
    warnings,
  };
  if (droppedEnvWithoutState) out.droppedEnvWithoutState = true;
  if (droppedSecretKeys.length > 0) out.droppedSecretNames = droppedSecretKeys.map((d) => d.key);
  if (command !== undefined) out.command = command;
  if (entryPoint !== undefined) out.entryPoint = entryPoint;
  if (workingDirectory !== undefined) out.workingDirectory = workingDirectory;
  if (healthCheck !== undefined) out.healthCheck = healthCheck;
  if (user !== undefined) out.user = user;
  if (privileged !== undefined) out.privileged = privileged;
  if (readonlyRootFilesystem !== undefined) out.readonlyRootFilesystem = readonlyRootFilesystem;
  if (unresolvedCommandElements.length > 0) {
    out.unresolvedCommandElements = unresolvedCommandElements;
  }
  return out;
}

function resolveArgvArray(
  raw: unknown,
  field: UnresolvedCommandElement['field'],
  subContext: SubstitutionContext | undefined,
  context: EcsImageResolutionContext | undefined,
  unresolved: UnresolvedCommandElement[]
): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.map((element: unknown, index) => {
    if (typeof element === 'string') return element;
    if (typeof element === 'number' || typeof element === 'boolean') return String(element);
    if (!element || typeof element !== 'object' || Array.isArray(element)) {
      unresolved.push({ field, index, reason: 'not a string or an intrinsic' });
      return '';
    }
    if (isCrossStackIntrinsic(element)) {
      unresolved.push({ field, index, reason: CROSS_STACK_ARGV_REASON });
      return '';
    }
    if (!subContext) {
      unresolved.push({
        field,
        index,
        reason: `intrinsic-valued and no deployed state was loaded: ${formatStateRemedy(context)}`,
      });
      return '';
    }
    const secret = secretAttributeRead(element, subContext.resources);
    if (secret !== undefined) {
      unresolved.push({ field, index, reason: secret });
      return '';
    }
    const { result: sub, consumedSensitive } = resolveWithSensitivity(element, subContext);
    const arg = argvValue(sub, consumedSensitive);
    if ('value' in arg) return arg.value;
    unresolved.push({ field, index, reason: arg.reason });
    return '';
  });
}

const STATE_SECRET_MASK = '***';

/**
 * State holds some secrets in plaintext, and argv lands on the `docker run` command line, so
 * secret reads are refused.
 */
function secretAttributeRead(
  element: unknown,
  stateResources: SubstitutionContext['resources']
): string | undefined {
  for (const [logicalId, attribute] of getAttReads(element)) {
    const record = Object.hasOwn(stateResources, logicalId) ? stateResources[logicalId] : undefined;
    const recorded = record?.attributes;
    const stored = recorded && Object.hasOwn(recorded, attribute) ? recorded[attribute] : undefined;
    const type = typeof record?.resourceType === 'string' ? record.resourceType : '';
    if (isSecretCapableGetAtt(type, attribute) || stored === STATE_SECRET_MASK) {
      return (
        `reads ${displayIdent(logicalId)}.${displayIdent(attribute)}, an attribute that is or may be a secret, which ` +
        `${getEmbedConfig().binaryName} will not put on the docker run command line; ` +
        'pass the value through Environment or Secrets instead'
      );
    }
  }
  return undefined;
}

/**
 * The async pass substitutes nested cross-stack values first, so a computed GetAtt/Sub target
 * would bypass secretAttributeRead.
 */
function computedAttributeRead(node: unknown): string | undefined {
  if (node === null || typeof node !== 'object') return undefined;
  if (Array.isArray(node)) {
    for (const item of node) {
      const r = computedAttributeRead(item);
      if (r !== undefined) return r;
    }
    return undefined;
  }
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === 'Fn::GetAtt' && isCrossStackIntrinsic(value)) {
      return (
        'a Fn::GetAtt whose logical ID or attribute name is a cross-stack reference, ' +
        'which CloudFormation does not accept'
      );
    }
    if (key === 'Fn::Sub') {
      const template = Array.isArray(value) ? value[0] : value;
      if (isCrossStackIntrinsic(template)) {
        return 'a Fn::Sub whose template is a cross-stack reference, which CloudFormation does not accept';
      }
    }
    const r = computedAttributeRead(value);
    if (r !== undefined) return r;
  }
  return undefined;
}

const SECRET_POINTER_ARN =
  /^arn:aws(?:-[a-z]+)*:(?:secretsmanager:[a-z0-9-]+:\d{12}:secret:[A-Za-z0-9/_+=.@!-]+(?::[A-Za-z0-9/_+=.@-]*:[A-Za-z0-9/_+=.@-]*:[A-Za-z0-9/_+=.@-]*)?|ssm:[a-z0-9-]+:\d{12}:parameter\/[A-Za-z0-9/_.-]+)$/;

function isSecretPointerArn(value: string): boolean {
  return SECRET_POINTER_ARN.test(value);
}

/** Never quote the value: it may be the secret itself. */
function sensitiveValueFromReason(sensitive: boolean, value: string): string | undefined {
  if (!sensitive || isSecretPointerArn(value)) return undefined;
  return (
    'its ValueFrom is built from a value that is or may be a secret and did not resolve to a ' +
    'Secrets Manager or SSM parameter ARN, so it is not used (the value is not shown)'
  );
}

function redropSecret(
  task: ResolvedEcsTask,
  container: ResolvedEcsContainer,
  containerName: string,
  name: string,
  reason: string
): void {
  const own = `Secret ${displayIdent(name)} dropped:`;
  const line = `${own} ${reason}`;
  container.warnings = [...container.warnings.filter((w) => !w.startsWith(own)), line];
  const taskOwn = `Container ${displayIdent(containerName)}: ${own}`;
  task.warnings = [
    ...task.warnings.filter((w) => !w.startsWith(taskOwn)),
    `Container ${displayIdent(containerName)}: ${line}`,
  ];
  if (!container.droppedSecretNames?.includes(name)) {
    container.droppedSecretNames = [...(container.droppedSecretNames ?? []), name];
  }
}

const CROSS_STACK_ARGV_REASON =
  'a cross-stack reference (Fn::ImportValue / Fn::GetStackOutput): it resolves only from a state source ' +
  'with the producer stack deployed';

function argvValue(
  sub: StateSubstitutionResult,
  consumedSensitive: boolean
): { value: string } | { reason: string } {
  // Check sensitivity first: an unresolved reason can quote a SecureString value, and the reason
  // is printed.
  if (consumedSensitive) {
    return {
      reason:
        'resolved from a SecureString parameter or a credential attribute (go-to-k/cdk-local#1058), ' +
        'which would put the secret on the docker run argv; ' +
        'move the value into an Environment variable or a Secrets entry',
    };
  }
  if (sub.kind !== 'literal') return { reason: sub.reason };
  const value = sub.value;
  if (typeof value === 'number' || typeof value === 'boolean') return { value: String(value) };
  if (value === STATE_SECRET_MASK) {
    return { reason: 'resolved to the secret mask (***), not the deployed value' };
  }
  if (containsDynamicReference(value)) {
    return {
      reason:
        'resolved to a CloudFormation dynamic reference ({{resolve:...}}), which is resolved only in Environment, ' +
        'because resolving one here would put the secret on the docker run argv; ' +
        'move the value into an Environment variable or a Secrets entry',
    };
  }
  return { value };
}

export function assertEcsTaskCommandsResolved(
  task: Pick<ResolvedEcsTask, 'containers' | 'taskDefinitionLogicalId'>
): void {
  const lines: string[] = [];
  for (const container of task.containers) {
    for (const u of container.unresolvedCommandElements ?? []) {
      lines.push(
        `  - Container ${displayIdent(container.name)} ${u.field}[${u.index}]: ${u.reason}`
      );
    }
  }
  if (lines.length === 0) return;
  throw new EcsTaskResolutionError(
    `Task ${displayIdent(task.taskDefinitionLogicalId)} has container command elements ` +
      `${getEmbedConfig().binaryName} could not resolve:\n${lines.join('\n')}\n` +
      'Refusing to run the task with these arguments missing, since that runs a different command ' +
      'than the deployed task.'
  );
}

function buildSubstitutionContextFromImageContext(
  context: EcsImageResolutionContext | undefined
): SubstitutionContext | undefined {
  if (!context?.stateResources) return undefined;
  const subContext: SubstitutionContext = { resources: context.stateResources };
  if (context.pseudoParameters) {
    subContext.pseudoParameters = { ...context.pseudoParameters };
  }
  if (context.stateParameters) {
    subContext.parameters = { ...context.stateParameters };
  }
  if (context.stateSensitiveParameters?.length) {
    subContext.sensitiveParameters = new Set(context.stateSensitiveParameters);
  }
  return subContext;
}

/** Must not throw on an unresolvable image, so --image-override can still replace it. */
function parseContainerImage(
  raw: unknown,
  containerName: string,
  taskLogicalId: string,
  resources: Record<string, TemplateResource>,
  stack: StackInfo,
  context?: EcsImageResolutionContext
): ResolvedEcsImage {
  const image = parseImage(raw, containerName, taskLogicalId, resources, stack, context);
  if ((image.kind === 'public' || image.kind === 'ecr') && !isDockerImageOperand(image.uri)) {
    return unresolvedImage(
      `Container ${displayIdent(containerName)} in task ${displayIdent(taskLogicalId)} has the Image ${displayIdent(image.uri)}, ` +
        `which is not a valid image reference: ${IMAGE_OPERAND_RULE}. ` +
        'Fix the Image in the CDK app and re-synthesize, or pass --image-override to build the image from a local Dockerfile.'
    );
  }
  return image;
}

function parseImage(
  raw: unknown,
  containerName: string,
  taskLogicalId: string,
  resources: Record<string, TemplateResource>,
  _stack: StackInfo,
  context?: EcsImageResolutionContext
): ResolvedEcsImage {
  const getAttImage = tryResolveImageGetAtt(raw, resources, context);
  if (getAttImage?.kind === 'resolved') {
    return classifyResolvedImage(getAttImage.uri);
  }
  if (getAttImage?.kind === 'needs-state') {
    return sameStackEcrImage(containerName, taskLogicalId, getAttImage.repoLogicalId, context);
  }

  const joinResolved = tryResolveImageFnJoin(raw, resources, context);
  if (joinResolved.kind === 'resolved') {
    return classifyResolvedImage(joinResolved.uri);
  }
  if (joinResolved.kind === 'needs-state') {
    return sameStackEcrImage(
      containerName,
      taskLogicalId,
      joinResolved.repoLogicalId,
      context,
      ' via Fn::Join'
    );
  }
  if (joinResolved.kind === 'unsupported-join') {
    return unresolvedImage(
      `Container ${displayIdent(containerName)} in task ${displayIdent(taskLogicalId)} has an unsupported Fn::Join Image shape: ${joinResolved.reason}. ` +
        `${getEmbedConfig().cliName} recognizes the canonical CDK 2.x ContainerImage.fromEcrRepository Fn::Join shape ` +
        '(delimiter "" with nested Fn::Select/Fn::Split over an ECR Repository Arn GetAtt + Ref to the repo).'
    );
  }

  const flat = extractImageString(raw);
  if (!flat) {
    return unresolvedImage(
      `Container ${displayIdent(containerName)} in task ${displayIdent(taskLogicalId)} has an unparseable Image property. ` +
        `${getEmbedConfig().cliName} supports flat string images, single-key Fn::Sub bodies, and CDK-asset Image references.`
    );
  }

  if (flat.includes('cdk-hnb659fds-container-assets-')) {
    const hashMatch = /:([a-f0-9]{8,})$/.exec(flat);
    const out: ResolvedEcsImage = { kind: 'cdk-asset' };
    if (hashMatch) out.assetHash = hashMatch[1]!;
    return out;
  }

  const substituted = substituteImagePlaceholders(flat, resources, context);

  // Check before the ECR regex: a leftover `${X}` in the path would still match the host and yield
  // a broken URI.
  if (substituted.includes('${')) {
    const unresolvedRepoRef = findUnresolvedEcrRepositoryRef(substituted, resources);
    if (unresolvedRepoRef) {
      return sameStackEcrImage(containerName, taskLogicalId, unresolvedRepoRef, context);
    }
    if (substituted.includes('AWS::')) {
      return unresolvedImage(
        `Container ${displayIdent(containerName)} in task ${displayIdent(taskLogicalId)} has an Image that references AWS pseudo parameters (${displayUntrustedValue(substituted)}). ` +
          `${getEmbedConfig().productName} could not resolve them: confirm AWS credentials are configured so STS GetCallerIdentity succeeds, ` +
          'and that --region / AWS_REGION names the target region. ' +
          'Workaround: build the image locally (ContainerImage.fromAsset) or pin a public image.'
      );
    }
    return unresolvedImage(
      `Container ${displayIdent(containerName)} in task ${displayIdent(taskLogicalId)} has an Image with unresolved \${...} placeholders (${displayUntrustedValue(substituted)}). ` +
        `${getEmbedConfig().cliName} only resolves AWS pseudo parameters and same-stack AWS::ECR::Repository refs.`
    );
  }

  const ecrHost = parseEcrRegistryHost(substituted);
  if (ecrHost) {
    return { kind: 'ecr', uri: substituted, account: ecrHost.accountId, region: ecrHost.region };
  }

  return { kind: 'public', uri: substituted };
}

function unresolvedImage(unresolvedReason: string): ResolvedEcsImage {
  return { kind: 'unresolved', unresolvedReason };
}

function sameStackEcrImage(
  containerName: string,
  taskLogicalId: string,
  repoLogicalId: string,
  context: EcsImageResolutionContext | undefined,
  via = ''
): ResolvedEcsImage {
  return {
    kind: 'same-stack-ecr',
    repoLogicalId,
    unresolvedReason:
      `Container ${displayIdent(containerName)} in task ${displayIdent(taskLogicalId)} references same-stack ECR repository ${displayIdent(repoLogicalId)}${via}. ` +
      formatSameStackRepoGap(context, repoLogicalId, getEmbedConfig().cliName) +
      ', build via ContainerImage.fromAsset, pin a public image, or pass --image-override to build it from a local Dockerfile.',
  };
}

function findUnresolvedEcrRepositoryRef(
  substituted: string,
  resources: Record<string, TemplateResource>
): string | undefined {
  const placeholderRegex = /\$\{([^}]+)\}/g;
  let m: RegExpExecArray | null;
  while ((m = placeholderRegex.exec(substituted)) !== null) {
    const key = m[1]!;
    if (key.startsWith('AWS::')) continue;
    const dot = key.indexOf('.');
    const lid = dot === -1 ? key : key.slice(0, dot);
    if (resources[lid]?.Type === 'AWS::ECR::Repository') return lid;
  }
  return undefined;
}

function classifyResolvedImage(uri: string): ResolvedEcsImage {
  if (uri.includes('cdk-hnb659fds-container-assets-')) {
    const hashMatch = /:([a-f0-9]{8,})$/.exec(uri);
    const out: ResolvedEcsImage = { kind: 'cdk-asset' };
    if (hashMatch) out.assetHash = hashMatch[1]!;
    return out;
  }
  const ecrHost = parseEcrRegistryHost(uri);
  if (ecrHost) {
    return { kind: 'ecr', uri, account: ecrHost.accountId, region: ecrHost.region };
  }
  return { kind: 'public', uri };
}

function tryResolveImageGetAtt(
  raw: unknown,
  resources: Record<string, TemplateResource>,
  context: EcsImageResolutionContext | undefined
): { kind: 'resolved'; uri: string } | { kind: 'needs-state'; repoLogicalId: string } | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const arg = obj['Fn::GetAtt'];
  if (arg === undefined) return undefined;

  let logicalId: string | undefined;
  let attr: string | undefined;
  if (
    Array.isArray(arg) &&
    arg.length === 2 &&
    typeof arg[0] === 'string' &&
    typeof arg[1] === 'string'
  ) {
    logicalId = arg[0];
    attr = arg[1];
  } else if (typeof arg === 'string') {
    const dot = arg.indexOf('.');
    if (dot > 0 && dot < arg.length - 1) {
      logicalId = arg.slice(0, dot);
      attr = arg.slice(dot + 1);
    }
  }
  if (!logicalId || !attr) return undefined;

  const refResource = resources[logicalId];
  if (refResource?.Type !== 'AWS::ECR::Repository') return undefined;
  if (attr !== 'RepositoryUri' && attr !== 'Arn') return undefined;

  const cached = context?.stateResources?.[logicalId]?.attributes?.[attr];
  if (typeof cached === 'string' && cached.length > 0) return { kind: 'resolved', uri: cached };
  if (attr === 'RepositoryUri') return { kind: 'needs-state', repoLogicalId: logicalId };
  return undefined;
}

function extractImageString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length > 0) return value;
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const sub = obj['Fn::Sub'];
    if (typeof sub === 'string' && sub.length > 0) return sub;
    if (Array.isArray(sub) && typeof sub[0] === 'string') return sub[0];
    const join = obj['Fn::Join'];
    if (Array.isArray(join) && join.length === 2 && Array.isArray(join[1])) {
      const sep = typeof join[0] === 'string' ? join[0] : '';
      const parts = (join[1] as unknown[])
        .map((p) => (typeof p === 'string' ? p : extractImageString(p)))
        .filter((p): p is string => p !== undefined);
      if (parts.length === (join[1] as unknown[]).length) return parts.join(sep);
    }
  }
  return undefined;
}

function parseVolume(
  raw: unknown,
  idx: number,
  taskLogicalId: string,
  subContext?: SubstitutionContext
): ResolvedEcsVolume {
  if (!raw || typeof raw !== 'object') {
    throw new EcsTaskResolutionError(
      `Task ${displayIdent(taskLogicalId)} Volumes[${idx}] is not an object.`
    );
  }
  const v = raw as Record<string, unknown>;
  const name = pickString(v['Name']);
  if (!name) {
    throw new EcsTaskResolutionError(
      `Task ${displayIdent(taskLogicalId)} Volumes[${idx}] has no Name.`
    );
  }

  if (v['EFSVolumeConfiguration']) {
    throw new EcsTaskResolutionError(
      `Task ${displayIdent(taskLogicalId)} Volumes[${idx}] ${displayIdent(name)} uses EFSVolumeConfiguration, which ${getEmbedConfig().cliName} cannot proxy locally. ` +
        `Workaround: bind-mount a local directory at the same containerPath via Host: { SourcePath: '<local-path>' }, or override at runtime via --env-vars semantics for a Phase 2 follow-up.`
    );
  }
  if (v['FSxWindowsFileServerVolumeConfiguration']) {
    throw new EcsTaskResolutionError(
      `Task ${displayIdent(taskLogicalId)} Volumes[${idx}] ${displayIdent(name)} uses FSxWindowsFileServerVolumeConfiguration, which ${getEmbedConfig().cliName} cannot proxy locally.`
    );
  }

  const dockerCfg = v['DockerVolumeConfiguration'];
  if (dockerCfg && typeof dockerCfg === 'object') {
    const d = dockerCfg as Record<string, unknown>;
    const scope = pickString(d['Scope']) === 'shared' ? 'shared' : 'task';
    const cfg: ResolvedEcsVolume['dockerVolumeConfig'] = { scope };
    if (typeof d['Autoprovision'] === 'boolean') cfg.autoprovision = d['Autoprovision'];
    const driver = pickString(d['Driver']);
    if (driver) cfg.driver = driver;
    if (d['DriverOpts'] && typeof d['DriverOpts'] === 'object') {
      const opts: Record<string, string> = {};
      for (const [k, val] of Object.entries(d['DriverOpts'] as Record<string, unknown>)) {
        if (typeof val === 'string') opts[k] = val;
      }
      cfg.driverOpts = opts;
    }
    if (d['Labels'] && typeof d['Labels'] === 'object') {
      const labels: Record<string, string> = {};
      for (const [k, val] of Object.entries(d['Labels'] as Record<string, unknown>)) {
        if (typeof val === 'string') labels[k] = val;
      }
      cfg.labels = labels;
    }
    return { name, kind: 'docker', dockerVolumeConfig: cfg };
  }

  // An unresolvable SourcePath must hard-error: an anonymous volume would silently mount empty.
  const host = v['Host'];
  if (host && typeof host === 'object') {
    const rawSourcePath = (host as Record<string, unknown>)['SourcePath'];
    const sourcePath = resolveVolumeSourcePath(rawSourcePath, name, idx, taskLogicalId, subContext);
    if (sourcePath !== undefined) {
      const abs = isAbsolute(sourcePath) ? sourcePath : resolve(process.cwd(), sourcePath);
      return { name, kind: 'host', hostPath: abs };
    }
  }
  return { name, kind: 'host' };
}

function resolveVolumeSourcePath(
  raw: unknown,
  volumeName: string,
  idx: number,
  taskLogicalId: string,
  subContext: SubstitutionContext | undefined
): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'string') return raw.length > 0 ? raw : undefined;
  if (typeof raw !== 'object') {
    throw new EcsTaskResolutionError(
      `Task ${displayIdent(taskLogicalId)} Volumes[${idx}] ${displayIdent(volumeName)} Host.SourcePath must be a string or a CFn intrinsic, got ${typeof raw}.`
    );
  }
  if (!subContext) {
    throw new EcsTaskResolutionError(
      `Task ${displayIdent(taskLogicalId)} Volumes[${idx}] ${displayIdent(volumeName)} Host.SourcePath is a CFn intrinsic (Ref/Fn::Sub/Fn::Join/Fn::GetAtt). ` +
        `Pass --from-state to substitute it against the deployed state + AWS pseudo parameters.`
    );
  }
  // The host path lands on `docker run -v` argv and in messages: refuse sensitive values and never
  // quote them.
  const { result: sub, sensitive } = substituteWithSensitivity(raw, subContext);
  if (sensitive) {
    throw new EcsTaskResolutionError(
      `Task ${displayIdent(taskLogicalId)} Volumes[${idx}] ${displayIdent(volumeName)} Host.SourcePath is built ` +
        'from a value that is or may be a secret, which would put it on the docker run command line; use a literal path.'
    );
  }
  if (sub.kind === 'literal' && typeof sub.value === 'string' && sub.value.length > 0) {
    return sub.value;
  }
  throw new EcsTaskResolutionError(
    `Task ${displayIdent(taskLogicalId)} Volumes[${idx}] ${displayIdent(volumeName)} Host.SourcePath could not be resolved: ` +
      (sub.kind === 'literal' ? 'resolved to non-string / empty value' : sub.reason)
  );
}

export const TASK_ROLE_ACCOUNT_PLACEHOLDER = '${AWS::AccountId}';

export const TASK_ROLE_PARTITION_PLACEHOLDER = '${AWS::Partition}';

function placeholderRoleArn(pathAndName: string): string {
  return `arn:${TASK_ROLE_PARTITION_PLACEHOLDER}:iam::${TASK_ROLE_ACCOUNT_PLACEHOLDER}:role${pathAndName}`;
}

export function fillTaskRolePlaceholders(
  arn: string,
  account: string,
  callerArn: string | undefined
): string {
  const segment = callerArn?.split(':')[1];
  const partition = callerArn?.startsWith('arn:') && segment ? segment : 'aws';
  return arn
    .split(TASK_ROLE_ACCOUNT_PLACEHOLDER)
    .join(account)
    .split(TASK_ROLE_PARTITION_PLACEHOLDER)
    .join(partition);
}

export function hasTaskRolePlaceholder(arn: string): boolean {
  return (
    arn.includes(TASK_ROLE_ACCOUNT_PLACEHOLDER) || arn.includes(TASK_ROLE_PARTITION_PLACEHOLDER)
  );
}

export function sameStackRoleLogicalId(
  value: unknown,
  resources: Record<string, TemplateResource>
): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const obj = value as Record<string, unknown>;
  let refLogicalId: string | undefined;
  if ('Ref' in obj && typeof obj['Ref'] === 'string') {
    refLogicalId = obj['Ref'];
  } else if ('Fn::GetAtt' in obj) {
    const arg = obj['Fn::GetAtt'];
    if (Array.isArray(arg) && typeof arg[0] === 'string') {
      // Only `Arn` (or no attribute) is accepted: the emitted ARN is always the role ARN.
      const attr = typeof arg[1] === 'string' ? arg[1] : '';
      if (attr === '' || attr === 'Arn') refLogicalId = arg[0];
    }
  }
  if (refLogicalId === undefined) return undefined;
  return resources[refLogicalId]?.Type === 'AWS::IAM::Role' ? refLogicalId : undefined;
}

export type TaskRoleUnresolvedReason =
  | 'no-state'
  | 'no-record'
  | 'path-not-literal'
  | 'emulator-copy';

interface RoleArnResolution {
  arn?: string;
  unresolved?: { logicalId: string; reason: TaskRoleUnresolvedReason };
}

/** For AWS::IAM::Role the physical ID is the role name, not the ARN. */
function roleArnFromStateRecord(
  logicalId: string,
  role: TemplateResource,
  subContext: SubstitutionContext | undefined
): { arn: string } | { reason: TaskRoleUnresolvedReason } {
  if (!subContext) return { reason: 'no-state' };
  const record = subContext.resources[logicalId];
  if (!record) return { reason: 'no-record' };
  const arn = record.attributes?.['Arn'];
  if (typeof arn === 'string' && arn.length > 0) return { arn };
  const name = record.physicalId;
  if (typeof name !== 'string' || name.length === 0) return { reason: 'no-record' };
  if (name.startsWith('arn:')) return { arn: name };
  const rawPath = role.Properties?.['Path'];
  if (rawPath === undefined) return { arn: placeholderRoleArn(`/${name}`) };
  if (typeof rawPath !== 'string' || !/^\/(?:.*\/)?$/.test(rawPath)) {
    return { reason: 'path-not-literal' };
  }
  return { arn: placeholderRoleArn(`${rawPath}${name}`) };
}

function resolveRoleArn(
  value: unknown,
  resources: Record<string, TemplateResource>,
  subContext?: SubstitutionContext,
  emulatorCopy: (logicalId: string) => boolean = () => false
): RoleArnResolution {
  if (value === undefined || value === null) return {};
  if (typeof value === 'string') return { arn: value };
  if (typeof value !== 'object') return {};
  const obj = value as Record<string, unknown>;

  const refLogicalId = sameStackRoleLogicalId(value, resources);
  // No warning here: resolution runs even without a role flag.
  if (refLogicalId !== undefined && emulatorCopy(refLogicalId)) {
    return { unresolved: { logicalId: refLogicalId, reason: 'emulator-copy' } };
  }
  if (refLogicalId !== undefined) {
    const fromState = roleArnFromStateRecord(refLogicalId, resources[refLogicalId]!, subContext);
    if ('arn' in fromState) return { arn: fromState.arn };
    return {
      arn: placeholderRoleArn(`/${refLogicalId}`),
      unresolved: { logicalId: refLogicalId, reason: fromState.reason },
    };
  }
  if ('Ref' in obj || 'Fn::GetAtt' in obj) return {};

  if ('Fn::Join' in obj || 'Fn::Sub' in obj) {
    if (!subContext) return {};
    // Role ARNs are printed: refuse certain secrets; suspected ones pass only as a well-formed IAM
    // role ARN.
    const {
      result: sub,
      sensitive,
      certainlySecret,
    } = substituteWithSensitivity(value, subContext);
    if (sub.kind !== 'literal' || typeof sub.value !== 'string' || sub.value.length === 0) {
      return {};
    }
    if (certainlySecret) return {};
    if (sensitive && !isIamRoleArn(sub.value)) return {};
    return { arn: sub.value };
  }

  return {};
}

function pickString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function pickStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const v of value) {
    if (typeof v === 'string') out.push(v);
  }
  return out;
}

function notFoundError(
  target: string,
  stack: StackInfo,
  resources: Record<string, TemplateResource>
): EcsTaskResolutionError {
  const tasks: { displayPath: string; logicalId: string }[] = [];
  for (const [logicalId, resource] of Object.entries(resources)) {
    if (resource.Type !== 'AWS::ECS::TaskDefinition') continue;
    const meta = resource.Metadata;
    const cdkPath = typeof meta?.['aws:cdk:path'] === 'string' ? meta['aws:cdk:path'] : '';
    tasks.push({ displayPath: cdkPath || logicalId, logicalId });
  }
  let msg = `target '${target}' did not match any ECS task definition in ${stack.stackName}.\n\n`;
  if (tasks.length === 0) {
    msg += `Stack ${stack.stackName} has no AWS::ECS::TaskDefinition resources.`;
  } else {
    const width = Math.max(...tasks.map((t) => t.displayPath.length));
    msg += `Available task definitions in ${stack.stackName}:\n`;
    for (const t of tasks) {
      msg += `  ${t.displayPath.padEnd(width)}  (${displayIdent(t.logicalId)})\n`;
    }
  }
  return new EcsTaskResolutionError(msg.trimEnd());
}

export function buildCdkOutDir(stack: StackInfo): string | undefined {
  if (!stack.assetManifestPath) return undefined;
  return dirname(stack.assetManifestPath);
}

export function checkVolumeHostPath(hostPath: string): boolean {
  try {
    return existsSync(hostPath) && statSync(hostPath).isDirectory();
  } catch {
    return false;
  }
}

export async function applyCrossStackValuesToTask(
  task: ResolvedEcsTask,
  crossStackResolver: CrossStackResolver,
  opts: {
    imageContext: EcsImageResolutionContext | undefined;
    consumerRegion: string;
    profile?: string | undefined;
  }
): Promise<void> {
  const { imageContext } = opts;
  const dynamicRefs = new DynamicReferenceResolver({
    ...(opts.profile !== undefined && { profile: opts.profile }),
  });
  const subContext: SubstitutionContext = {
    resources: imageContext?.stateResources ?? {},
    ...(imageContext?.pseudoParameters && { pseudoParameters: imageContext.pseudoParameters }),
    ...(imageContext?.stateParameters && { parameters: imageContext.stateParameters }),
    ...(imageContext?.stateSensitiveParameters?.length && {
      sensitiveParameters: new Set(imageContext.stateSensitiveParameters),
    }),
    consumerRegion: opts.consumerRegion,
    crossStackResolver,
    // Cross-stack `{{resolve:...}}` must resolve in the producer's region.
    resolveDynamicReferences: crossStackDynamicReferenceHook(
      dynamicRefs,
      `Task ${task.taskDefinitionLogicalId} cross-stack env value`
    ),
  };
  const containerState = (name: string): ContainerSubstitutionState | undefined => {
    const own = imageContext?.containerStates;
    if (!own || !Object.hasOwn(own, name)) return undefined;
    const state = own[name]!;
    return {
      resources: state.stateResources ?? {},
      parameters: state.stateParameters,
      sensitiveParameters: state.stateSensitiveParameters?.length
        ? new Set(state.stateSensitiveParameters)
        : undefined,
    };
  };
  try {
    await applyCrossStackResolverToTask(task, subContext, containerState);
  } finally {
    dynamicRefs.dispose();
  }
}

function argvTarget(
  container: ResolvedEcsContainer,
  field: UnresolvedCommandElement['field']
): string[] | undefined {
  if (field === 'Command') return container.command;
  if (field === 'EntryPoint') return container.entryPoint;
  return container.healthCheck?.command;
}

function rawArgv(
  c: Record<string, unknown>,
  field: UnresolvedCommandElement['field']
): unknown[] | undefined {
  let raw: unknown;
  if (field === 'Command') raw = c['Command'];
  else if (field === 'EntryPoint') raw = c['EntryPoint'];
  else {
    const h = c['HealthCheck'];
    raw = h && typeof h === 'object' ? (h as Record<string, unknown>)['Command'] : undefined;
  }
  return Array.isArray(raw) ? (raw as unknown[]) : undefined;
}

export interface ContainerSubstitutionState {
  resources: SubstitutionContext['resources'];
  parameters: SubstitutionContext['parameters'] | undefined;
  sensitiveParameters: SubstitutionContext['sensitiveParameters'] | undefined;
}

function withContainerState<T extends Omit<SubstitutionContext, 'resolveDynamicReferences'>>(
  context: T,
  state: ContainerSubstitutionState
): T {
  const out: T = { ...context, resources: state.resources };
  if (state.parameters) out.parameters = state.parameters;
  else delete out.parameters;
  if (state.sensitiveParameters) out.sensitiveParameters = state.sensitiveParameters;
  else delete out.sensitiveParameters;
  return out;
}

export async function applyCrossStackResolverToTask(
  task: ResolvedEcsTask,
  context: SubstitutionContext,
  containerState?: (containerName: string) => ContainerSubstitutionState | undefined
): Promise<void> {
  if (!context.crossStackResolver) return;
  const { resolveDynamicReferences: _envOnly, ...secretContext } = context;
  // Read the producer secret check before any wrapper below hides it.
  const producerSecrets = crossStackSecretCheckOf(context.crossStackResolver);
  const props = task.resource.Properties ?? {};
  const rawContainers = props['ContainerDefinitions'];
  if (!Array.isArray(rawContainers)) return;

  for (let idx = 0; idx < task.containers.length; idx += 1) {
    const container = task.containers[idx]!;
    const raw = rawContainers[idx];
    if (!raw || typeof raw !== 'object') continue;
    const c = raw as Record<string, unknown>;
    const containerName = pickString(c['Name']) ?? container.name;
    const resolveRefs = context.resolveDynamicReferences;
    const ownState = containerState?.(container.name);
    const baseContext = ownState ? withContainerState(context, ownState) : context;
    const containerContext: SubstitutionContext = resolveRefs
      ? {
          ...baseContext,
          resolveDynamicReferences: (v, region) =>
            resolveRefs(v, region, { containerName: container.name }),
        }
      : baseContext;

    const resolvedEnvKeys = new Set<string>();
    const resolvedSecretNames = new Set<string>();

    if (Array.isArray(c['Environment'])) {
      for (const entry of c['Environment'] as unknown[]) {
        if (!entry || typeof entry !== 'object') continue;
        const e = entry as Record<string, unknown>;
        const key = pickString(e['Name']);
        const value = e['Value'];
        if (!key) continue;
        if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
          continue;
        }
        // `Object.hasOwn`, not `in`: `'__proto__' in {}` is true.
        if (Object.hasOwn(container.environment, key)) continue;
        if (!isCrossStackIntrinsic(value)) {
          continue;
        }
        const watched = watchResolved(containerContext, producerSecrets);
        const { result: sub, consumedSensitive } = await resolveWithSensitivityAsync(
          value,
          watched.context
        );
        if (sub.kind === 'literal') {
          defineOwnKey(container.environment, key, String(sub.value));
          resolvedEnvKeys.add(key);
          if (
            (consumedSensitive || watched.seen.producerSecret !== undefined) &&
            !container.sensitiveEnvKeys.includes(key)
          ) {
            container.sensitiveEnvKeys.push(key);
          }
        }
      }
    }

    if (Array.isArray(c['Secrets'])) {
      for (const entry of c['Secrets'] as unknown[]) {
        if (!entry || typeof entry !== 'object') continue;
        const e = entry as Record<string, unknown>;
        const sName = pickString(e['Name']);
        const valueFromRaw = e['ValueFrom'];
        if (!sName) continue;
        if (typeof valueFromRaw === 'string' && valueFromRaw.length > 0) continue;
        if (container.secrets.some((s) => s.name === sName)) continue;
        if (!isCrossStackIntrinsic(valueFromRaw)) continue;
        // No dynamic-reference hook: ValueFrom is echoed, so it must never resolve to plaintext.
        const watched = watchResolved(
          ownState ? withContainerState(secretContext, ownState) : secretContext,
          producerSecrets
        );
        const { result: sub, consumedSensitive } = await resolveWithSensitivityAsync(
          valueFromRaw,
          watched.context
        );
        if (
          watched.seen.producerSecret !== undefined &&
          !(
            watched.seen.producerSecret.verdict !== 'secret' &&
            sub.kind === 'literal' &&
            typeof sub.value === 'string' &&
            isSecretPointerArn(sub.value)
          )
        ) {
          redropSecret(
            task,
            container,
            containerName,
            sName,
            crossStackSecretValueFromReason(watched.seen.producerSecret)
          );
          continue;
        }
        if (sub.kind === 'literal' && typeof sub.value === 'string' && sub.value.length > 0) {
          const refused = sensitiveValueFromReason(consumedSensitive, sub.value);
          if (refused !== undefined) {
            redropSecret(task, container, containerName, sName, refused);
            continue;
          }
          container.secrets.push({ name: sName, valueFrom: sub.value });
          resolvedSecretNames.add(sName);
        }
      }
    }

    // No dynamic-reference hook: plaintext must never land on the `docker run` argv.
    if (container.unresolvedCommandElements?.length) {
      const argvContext = ownState ? withContainerState(secretContext, ownState) : secretContext;
      const remaining: UnresolvedCommandElement[] = [];
      for (const u of container.unresolvedCommandElements) {
        const target = argvTarget(container, u.field);
        const rawElement = rawArgv(c, u.field)?.[u.index];
        if (!target || !isCrossStackIntrinsic(rawElement)) {
          remaining.push(u);
          continue;
        }
        const refusal =
          secretAttributeRead(rawElement, argvContext.resources) ??
          computedAttributeRead(rawElement);
        if (refusal !== undefined) {
          remaining.push({ ...u, reason: refusal });
          continue;
        }
        const watched = watchResolved(argvContext, producerSecrets);
        const { result: sub, consumedSensitive } = await resolveWithSensitivityAsync(
          rawElement,
          watched.context
        );
        const arg = watched.seen.masked
          ? {
              reason: `resolved a cross-stack value recorded as the secret mask (${STATE_SECRET_MASK}), not the deployed value`,
            }
          : watched.seen.producerSecret !== undefined
            ? { reason: crossStackSecretArgvReason(watched.seen.producerSecret) }
            : argvValue(sub, consumedSensitive);
        if ('value' in arg) {
          target[u.index] = arg.value;
          continue;
        }
        remaining.push({ ...u, reason: arg.reason });
      }
      if (remaining.length > 0) container.unresolvedCommandElements = remaining;
      else delete container.unresolvedCommandElements;
    }

    if (resolvedEnvKeys.size > 0 || resolvedSecretNames.size > 0) {
      container.warnings = container.warnings.filter((w) => {
        for (const k of resolvedEnvKeys) {
          if (w.startsWith(`Environment ${displayIdent(k)} dropped:`)) return false;
        }
        for (const k of resolvedSecretNames) {
          if (w.startsWith(`Secret ${displayIdent(k)} dropped:`)) return false;
        }
        return true;
      });
      task.warnings = task.warnings.filter((w) => {
        for (const k of resolvedEnvKeys) {
          if (
            w.startsWith(
              `Container ${displayIdent(containerName)}: Environment ${displayIdent(k)} dropped:`
            )
          ) {
            return false;
          }
        }
        for (const k of resolvedSecretNames) {
          if (
            w.startsWith(
              `Container ${displayIdent(containerName)}: Secret ${displayIdent(k)} dropped:`
            )
          ) {
            return false;
          }
        }
        return true;
      });
    }
  }
}

import type { StackInfo } from '../synthesis/assembly-reader.js';
import type { TemplateResource } from '../types/resource.js';
import { buildCdkPathIndex, resolveCdkPathToLogicalIds } from '../cli/cdk-path.js';
import { describeStacks, selectTargetStack } from '../cli/stack-matcher.js';
import {
  EcsTaskResolutionError,
  parseEcsTarget,
  resolveEcsTaskTarget,
  type EcsImageResolutionContext,
  type ParsedEcsTarget,
  type ResolvedEcsTask,
} from './ecs-task-resolver.js';
import { getEmbedConfig } from './embed-config.js';
import { displayUntrustedValue } from '../utils/assembly-path.js';
import { displayIdent, displayStackName } from '../utils/ident-display.js';
import { topLevelStacks, resourcesWithNestedStacks } from '../synthesis/nested-stacks.js';

export interface ResolvedServiceConnect {
  namespaceName: string;
  services: ReadonlyArray<{
    portName: string;
    containerPort: number;
    discoveryName: string;
    clientAliases: ReadonlyArray<{ dnsName?: string; port: number }>;
  }>;
}

export interface ResolvedServiceRegistry {
  cloudMapServiceLogicalId: string;
  containerName?: string;
  containerPort?: number;
}

export interface ResolvedEcsService {
  stack: StackInfo;
  serviceLogicalId: string;
  resource: TemplateResource;
  serviceName: string;
  serviceDisplayName: string;
  desiredCount: number;
  healthCheckGracePeriodSeconds: number;
  task: ResolvedEcsTask;
  serviceConnect?: ResolvedServiceConnect;
  serviceRegistries: ReadonlyArray<ResolvedServiceRegistry>;
  warnings: string[];
}

export interface ResolveServiceOptions {
  suppressLoadBalancerWarning?: boolean;
}

export function resolveEcsServiceTarget(
  target: string,
  stacks: StackInfo[],
  context?: EcsImageResolutionContext,
  options?: ResolveServiceOptions
): ResolvedEcsService {
  if (stacks.length === 0) {
    throw new EcsTaskResolutionError('No stacks found in the synthesized assembly.');
  }
  const parsed = parseEcsTarget(target);
  const stack = pickStack(parsed, stacks, target);
  const resources = stack.template.Resources ?? {};

  let serviceLogicalId: string | undefined;
  let serviceResource: TemplateResource | undefined;

  if (parsed.isPath) {
    const index = buildCdkPathIndex(stack.template);
    const resolved = resolveCdkPathToLogicalIds(parsed.pathOrId, index);
    const services = resolved.filter(
      ({ logicalId: l }) => resources[l]?.Type === 'AWS::ECS::Service'
    );
    if (services.length === 0) {
      throw notFoundError(target, stack, resourcesWithNestedStacks(stack, stacks), parsed);
    }
    if (services.length > 1) {
      throw new EcsTaskResolutionError(
        `Target '${target}' matches ${services.length} ECS services in ${stack.stackName}: ` +
          services.map((s) => s.logicalId).join(', ') +
          '. Refine the path or use the stack:LogicalId form.'
      );
    }
    serviceLogicalId = services[0]!.logicalId;
    serviceResource = resources[serviceLogicalId];
  } else {
    serviceResource = resources[parsed.pathOrId];
    if (!serviceResource)
      throw notFoundError(target, stack, resourcesWithNestedStacks(stack, stacks), parsed);
    serviceLogicalId = parsed.pathOrId;
  }

  if (!serviceLogicalId || !serviceResource)
    throw notFoundError(target, stack, resourcesWithNestedStacks(stack, stacks), parsed);

  if (serviceResource.Type === 'AWS::ECS::TaskDefinition') {
    throw new EcsTaskResolutionError(
      `Resource ${displayIdent(serviceLogicalId)} in ${stack.stackName} is an ECS TaskDefinition, not a Service. ` +
        `Use \`${getEmbedConfig().cliName} run-task\` for one-shot tasks; \`${getEmbedConfig().cliName} start-service\` is Service-only.`
    );
  }
  if (serviceResource.Type !== 'AWS::ECS::Service') {
    throw new EcsTaskResolutionError(
      `Resource ${displayIdent(serviceLogicalId)} in ${stack.stackName} is ${displayIdent(serviceResource.Type)}, not an AWS::ECS::Service.`
    );
  }

  return extractServiceProperties(
    stack,
    serviceLogicalId,
    serviceResource,
    stacks,
    context,
    options
  );
}

export function extractServiceProperties(
  stack: StackInfo,
  serviceLogicalId: string,
  resource: TemplateResource,
  stacks: StackInfo[],
  context?: EcsImageResolutionContext,
  options?: ResolveServiceOptions
): ResolvedEcsService {
  const props = (resource.Properties ?? {}) as Record<string, unknown>;
  const warnings: string[] = [];

  const taskDefRef = props['TaskDefinition'];
  if (taskDefRef === undefined || taskDefRef === null) {
    throw new EcsTaskResolutionError(
      `ECS Service ${displayIdent(serviceLogicalId)} in ${stack.stackName} has no TaskDefinition property.`
    );
  }
  const taskDefLogicalId = resolveTaskDefinitionReference(taskDefRef, stack, serviceLogicalId);

  const task = resolveEcsTaskTarget(`${stack.stackName}:${taskDefLogicalId}`, stacks, context);

  const desiredCount = parseDesiredCount(props['DesiredCount'], serviceLogicalId);
  const healthCheckGracePeriodSeconds = parseHealthCheckGrace(
    props['HealthCheckGracePeriodSeconds'],
    serviceLogicalId
  );
  const serviceName = parseServiceName(props['ServiceName'], serviceLogicalId);
  const serviceDisplayName = deriveServiceDisplayName(
    props['ServiceName'],
    serviceLogicalId,
    resource.Metadata as Record<string, unknown> | undefined
  );

  if (
    !options?.suppressLoadBalancerWarning &&
    Array.isArray(props['LoadBalancers']) &&
    (props['LoadBalancers'] as unknown[]).length > 0
  ) {
    const { cliName } = getEmbedConfig();
    warnings.push(
      `ECS Service ${displayIdent(serviceLogicalId)} declares LoadBalancers, but \`${cliName} start-service\` ` +
        'runs the replicas only; no local listener fronts them. Reach the containers via their ' +
        `published ports, or run \`${cliName} start-alb <Stack>/<Alb>\` to boot the same replicas ` +
        'behind a local front-door that round-robins the listener rules.'
    );
  }

  const serviceConnect = extractServiceConnect(props['ServiceConnectConfiguration'], task);
  const serviceRegistries = extractServiceRegistries(
    props['ServiceRegistries'],
    serviceLogicalId,
    warnings
  );

  const out: ResolvedEcsService = {
    stack,
    serviceLogicalId,
    resource,
    serviceName,
    serviceDisplayName,
    desiredCount,
    healthCheckGracePeriodSeconds,
    task,
    serviceRegistries,
    warnings,
  };
  if (serviceConnect) out.serviceConnect = serviceConnect;
  return out;
}

function extractServiceConnect(
  raw: unknown,
  task: ResolvedEcsTask
): ResolvedServiceConnect | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const cfg = raw as Record<string, unknown>;
  if (cfg['Enabled'] === false) return undefined;

  const namespaceName = pickServiceConnectNamespace(cfg['Namespace']);
  if (!namespaceName) {
    throw new EcsTaskResolutionError(
      `ServiceConnectConfiguration.Namespace must be a literal string (the Cloud Map ` +
        `namespace name like '${getEmbedConfig().resourceNamePrefix}.local'); got ${JSON.stringify(cfg['Namespace'])}. ` +
        'Intrinsic / cross-stack namespace references are not supported in v1.'
    );
  }

  const rawServices = cfg['Services'];
  if (!Array.isArray(rawServices) || rawServices.length === 0) {
    return { namespaceName, services: [] };
  }

  const portByName = new Map<string, number>();
  for (const c of task.containers) {
    for (const pm of c.portMappings) {
      if (pm.name) portByName.set(pm.name, pm.containerPort);
    }
  }

  const services: Array<{
    portName: string;
    containerPort: number;
    discoveryName: string;
    clientAliases: Array<{ dnsName?: string; port: number }>;
  }> = [];
  for (const entry of rawServices) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    const portName = typeof e['PortName'] === 'string' ? e['PortName'] : undefined;
    if (!portName) {
      throw new EcsTaskResolutionError(
        `ServiceConnectConfiguration.Services[] entry has no PortName: ${JSON.stringify(entry)}. ` +
          'Every Service entry must reference a producer-side PortMappings[].Name.'
      );
    }
    const containerPort = portByName.get(portName);
    if (containerPort === undefined) {
      const available = [...portByName.keys()].join(', ') || '(none)';
      throw new EcsTaskResolutionError(
        `ServiceConnectConfiguration.Services[].PortName=${displayIdent(portName)} does not match any ` +
          `PortMappings[].Name on the producer TaskDef (available: ${available}).`
      );
    }
    const clientAliases: { dnsName?: string; port: number }[] = [];
    if (Array.isArray(e['ClientAliases'])) {
      for (const ca of e['ClientAliases'] as unknown[]) {
        if (!ca || typeof ca !== 'object') continue;
        const caObj = ca as Record<string, unknown>;
        const dnsName = typeof caObj['DnsName'] === 'string' ? caObj['DnsName'] : undefined;
        const port = typeof caObj['Port'] === 'number' ? caObj['Port'] : containerPort;
        const aliasEntry: { dnsName?: string; port: number } = { port };
        if (dnsName !== undefined) aliasEntry.dnsName = dnsName;
        clientAliases.push(aliasEntry);
      }
    }
    const aliasWithName = clientAliases.find((c) => c.dnsName !== undefined);
    const discoveryName = aliasWithName?.dnsName ?? portName;
    services.push({ portName, containerPort, discoveryName, clientAliases });
  }

  return { namespaceName, services };
}

function extractServiceRegistries(
  raw: unknown,
  serviceLogicalId: string,
  warnings: string[]
): ReadonlyArray<ResolvedServiceRegistry> {
  if (!Array.isArray(raw)) return [];
  const out: ResolvedServiceRegistry[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    const registryArn = e['RegistryArn'];
    let cloudMapServiceLogicalId: string | undefined;
    if (typeof registryArn === 'string') {
      warnings.push(
        `ECS Service ${displayIdent(serviceLogicalId)} ServiceRegistries[] entry has a literal-string ` +
          `RegistryArn (${displayUntrustedValue(registryArn)}); ${getEmbedConfig().productName} cannot resolve external Cloud Map services ` +
          'locally. Skipping this registration; peer services will not discover this endpoint ' +
          'through the in-process registry. Use Fn::GetAtt: [<CloudMapServiceLogicalId>, "Arn"] ' +
          `instead so ${getEmbedConfig().productName} can resolve the namespace + service name from the synthesized template.`
      );
      continue;
    }
    if (registryArn && typeof registryArn === 'object' && !Array.isArray(registryArn)) {
      const obj = registryArn as Record<string, unknown>;
      const getAtt = obj['Fn::GetAtt'];
      if (Array.isArray(getAtt) && typeof getAtt[0] === 'string') {
        cloudMapServiceLogicalId = getAtt[0];
      }
    }
    if (!cloudMapServiceLogicalId) continue;
    const reg: ResolvedServiceRegistry = { cloudMapServiceLogicalId };
    if (typeof e['ContainerName'] === 'string') reg.containerName = e['ContainerName'];
    if (typeof e['ContainerPort'] === 'number') reg.containerPort = e['ContainerPort'];
    out.push(reg);
  }
  return out;
}

function pickServiceConnectNamespace(raw: unknown): string | undefined {
  if (typeof raw === 'string' && raw.length > 0) return raw;
  return undefined;
}

function resolveTaskDefinitionReference(
  taskDefRef: unknown,
  stack: StackInfo,
  serviceLogicalId: string
): string {
  if (typeof taskDefRef === 'string') {
    return taskDefRef;
  }
  if (taskDefRef && typeof taskDefRef === 'object' && !Array.isArray(taskDefRef)) {
    const obj = taskDefRef as Record<string, unknown>;
    const refValue = obj['Ref'];
    if (typeof refValue === 'string') {
      const resources = stack.template.Resources ?? {};
      const target = resources[refValue];
      if (!target) {
        throw new EcsTaskResolutionError(
          `ECS Service ${displayIdent(serviceLogicalId)} references TaskDefinition ${displayIdent(refValue)} but no ` +
            `such resource exists in ${stack.stackName}.`
        );
      }
      if (target.Type !== 'AWS::ECS::TaskDefinition') {
        throw new EcsTaskResolutionError(
          `ECS Service ${displayIdent(serviceLogicalId)} references ${displayIdent(refValue)} as TaskDefinition but it ` +
            `is of type ${displayIdent(target.Type)}, not AWS::ECS::TaskDefinition.`
        );
      }
      return refValue;
    }
  }
  throw new EcsTaskResolutionError(
    `ECS Service ${displayIdent(serviceLogicalId)} has an unsupported TaskDefinition reference shape: ` +
      `${JSON.stringify(taskDefRef)}. ${getEmbedConfig().cliName} start-service v1 supports only Ref to a ` +
      'same-stack AWS::ECS::TaskDefinition; cross-stack TaskDefinitions are deferred.'
  );
}

function parseDesiredCount(raw: unknown, serviceLogicalId: string): number {
  if (raw === undefined || raw === null) return 1;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return Math.floor(raw);
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw)) {
    return parseInt(raw, 10);
  }
  throw new EcsTaskResolutionError(
    `ECS Service ${displayIdent(serviceLogicalId)} has an unsupported DesiredCount value: ` +
      `${JSON.stringify(raw)}. Must be a non-negative integer.`
  );
}

function parseHealthCheckGrace(raw: unknown, _serviceLogicalId: string): number {
  if (raw === undefined || raw === null) return 30;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return Math.floor(raw);
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw)) {
    return parseInt(raw, 10);
  }
  return 30;
}

function parseServiceName(raw: unknown, serviceLogicalId: string): string {
  if (typeof raw === 'string' && raw.length > 0) return raw;
  return serviceLogicalId;
}

export function deriveServiceDisplayName(
  rawServiceName: unknown,
  serviceLogicalId: string,
  metadata: Record<string, unknown> | undefined
): string {
  if (typeof rawServiceName === 'string' && rawServiceName.length > 0) {
    return rawServiceName;
  }
  const cdkPath = typeof metadata?.['aws:cdk:path'] === 'string' ? metadata['aws:cdk:path'] : '';
  if (cdkPath.length > 0) {
    const segments = cdkPath.split('/');
    while (segments.length > 1) {
      const tail = segments[segments.length - 1];
      if (tail === 'Service' || tail === 'Resource' || tail === 'Default') {
        segments.pop();
        continue;
      }
      break;
    }
    const tail = segments[segments.length - 1];
    if (typeof tail === 'string' && tail.length > 0) return tail;
  }
  return serviceLogicalId;
}

function pickStack(parsed: ParsedEcsTarget, stacks: StackInfo[], target: string): StackInfo {
  const selection = selectTargetStack(parsed, target, stacks);
  switch (selection.kind) {
    case 'found':
      return selection.stack;
    case 'no-prefix':
      throw new EcsTaskResolutionError(
        `Target has no stack prefix, and the assembly contains ${topLevelStacks(stacks).length} stacks: ` +
          `${describeStacks(topLevelStacks(stacks))}. Pass the target as 'Stack/Path' or 'Stack:LogicalId'.`
      );
    case 'not-found':
      throw new EcsTaskResolutionError(
        `No stack matches '${selection.pattern}'. Available stacks: ${describeStacks(stacks)}.`
      );
    case 'ambiguous':
      throw new EcsTaskResolutionError(
        `Multiple stacks match '${selection.pattern}': ${describeStacks(selection.matched)}. ` +
          "Refine the pattern, or use the stack's display path (path form)."
      );
  }
}

function notFoundError(
  target: string,
  stack: StackInfo,
  resources: Record<string, TemplateResource>,
  parsed: ParsedEcsTarget
): EcsTaskResolutionError {
  const services: { displayPath: string; logicalId: string }[] = [];
  for (const [logicalId, r] of Object.entries(resources)) {
    if (r.Type !== 'AWS::ECS::Service') continue;
    const meta = r.Metadata;
    const cdkPath = typeof meta?.['aws:cdk:path'] === 'string' ? meta['aws:cdk:path'] : '';
    services.push({ displayPath: cdkPath || logicalId, logicalId });
  }
  if (services.length === 0) {
    return new EcsTaskResolutionError(
      `Target '${target}' did not match any resource in ${stack.stackName}, and the stack ` +
        'declares no AWS::ECS::Service resources at all.'
    );
  }
  const width = Math.max(...services.map((s) => s.displayPath.length));
  let msg = `Target '${target}' did not match any ECS Service in ${stack.stackName}.\n\n`;
  msg += `Available services in ${stack.stackName} (CDK path and logical ID):\n`;
  for (const s of services) {
    msg += `  ${s.displayPath.padEnd(width)}  (${displayIdent(s.logicalId)})\n`;
  }
  if (parsed.isPath) {
    const tail = parsed.pathOrId.includes('/')
      ? parsed.pathOrId.slice(parsed.pathOrId.lastIndexOf('/') + 1)
      : parsed.pathOrId;
    if (services.some((s) => s.logicalId === tail)) {
      msg +=
        `\n${displayIdent(tail)} is a logical ID, but the 'Stack/Path' form matches CDK construct paths. ` +
        `To target it by logical ID, use the colon form: ${displayStackName(`${stack.stackName}:${tail}`)}.`;
    }
  }
  return new EcsTaskResolutionError(msg.trimEnd());
}

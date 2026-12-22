import { readCdkPathOrUndefined } from '../cli/cdk-path.js';
import type { StackInfo } from '../synthesis/assembly-reader.js';
import { getLogger } from '../utils/logger.js';
import {
  AGENTCORE_RUNTIME_TYPE,
  AGENTCORE_MCP_PROTOCOL,
  AGENTCORE_A2A_PROTOCOL,
} from './agentcore-resolver.js';
import { discoverRoutes } from './route-discovery.js';
import { discoverWebSocketApis } from './websocket-route-discovery.js';

export interface TargetEntry {
  logicalId: string;
  stackName: string;
  qualifiedId: string;
  displayPath?: string;
  kind?: string;
  agentCoreHasWs?: boolean;
  agentCoreContractPath?: string;
}

export interface TargetListing {
  lambdas: TargetEntry[];
  apis: TargetEntry[];
  ecsServices: TargetEntry[];
  ecsTaskDefinitions: TargetEntry[];
  agentCoreRuntimes: TargetEntry[];
  loadBalancers: TargetEntry[];
  cloudFrontDistributions: TargetEntry[];
  webFunctions: TargetEntry[];
  microvmImages: TargetEntry[];
}

function makeEntry(
  stackName: string,
  logicalId: string,
  cdkPath: string | undefined,
  kind?: string
): TargetEntry {
  const entry: TargetEntry = {
    logicalId,
    stackName,
    qualifiedId: `${stackName}:${logicalId}`,
  };
  const display = cdkPath ? cdkPath.replace(/\/Resource$/, '') : undefined;
  if (display) entry.displayPath = display;
  if (kind) entry.kind = kind;
  return entry;
}

function apiKindLabel(source: 'http-api' | 'rest-v1' | 'function-url'): string {
  switch (source) {
    case 'http-api':
      return 'HTTP API v2';
    case 'rest-v1':
      return 'REST API v1';
    case 'function-url':
      return 'Function URL';
  }
}

function scanByType(stacks: readonly StackInfo[], type: string): TargetEntry[] {
  const entries: TargetEntry[] = [];
  for (const stack of stacks) {
    const resources = stack.template.Resources ?? {};
    for (const [logicalId, resource] of Object.entries(resources)) {
      if (resource.Type !== type) continue;
      entries.push(makeEntry(stack.stackName, logicalId, readCdkPathOrUndefined(resource)));
    }
  }
  return entries;
}

function scanAgentCoreRuntimes(stacks: readonly StackInfo[]): TargetEntry[] {
  const entries: TargetEntry[] = [];
  for (const stack of stacks) {
    const resources = stack.template.Resources ?? {};
    for (const [logicalId, resource] of Object.entries(resources)) {
      if (resource.Type !== AGENTCORE_RUNTIME_TYPE) continue;
      const entry = makeEntry(stack.stackName, logicalId, readCdkPathOrUndefined(resource));
      const protocol = (resource.Properties as Record<string, unknown> | undefined)?.[
        'ProtocolConfiguration'
      ];
      entry.agentCoreHasWs =
        protocol !== AGENTCORE_MCP_PROTOCOL && protocol !== AGENTCORE_A2A_PROTOCOL;
      // Contract POST path must match resolveAgentCoreServePlan.
      entry.agentCoreContractPath =
        protocol === AGENTCORE_MCP_PROTOCOL
          ? '/mcp'
          : protocol === AGENTCORE_A2A_PROTOCOL
            ? '/'
            : '/invocations';
      entries.push(entry);
    }
  }
  return entries;
}

function listApiSurfaces(stacks: readonly StackInfo[]): TargetEntry[] {
  const byKey = new Map<string, TargetEntry>();
  const add = (
    stackName: string,
    logicalId: string,
    cdkPath: string | undefined,
    kind: string
  ): void => {
    // Keyed by construct path first: two Stage stacks can share a physical stack name and every
    // logical id.
    const key = cdkPath ?? `${stackName}:${logicalId}`;
    if (!byKey.has(key)) byKey.set(key, makeEntry(stackName, logicalId, cdkPath, kind));
  };

  try {
    for (const route of discoverRoutes(stacks)) {
      if (!route.apiStackName) continue;
      // start-api addresses a Function URL by its backing Lambda's logical id, not the URL
      // resource's.
      const logicalId =
        route.source === 'function-url' ? route.lambdaLogicalId : route.apiLogicalId;
      if (!logicalId) continue;
      add(route.apiStackName, logicalId, route.apiCdkPath, apiKindLabel(route.source));
    }
  } catch (err) {
    getLogger().warn(
      `Could not enumerate REST / HTTP / Function URL targets: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const { apis, errors } = discoverWebSocketApis(stacks);
  for (const api of apis) {
    add(api.apiStackName, api.apiLogicalId, api.apiCdkPath, 'WebSocket');
  }
  for (const e of errors) {
    getLogger().warn(`Could not enumerate a WebSocket API target: ${e}`);
  }

  return [...byKey.values()];
}

function scanApplicationLoadBalancers(stacks: readonly StackInfo[]): TargetEntry[] {
  const entries: TargetEntry[] = [];
  for (const stack of stacks) {
    const resources = stack.template.Resources ?? {};
    for (const [logicalId, resource] of Object.entries(resources)) {
      if (resource.Type !== 'AWS::ElasticLoadBalancingV2::LoadBalancer') continue;
      const type = (resource.Properties as Record<string, unknown> | undefined)?.['Type'];
      if (type !== undefined && type !== 'application') continue;
      entries.push(makeEntry(stack.stackName, logicalId, readCdkPathOrUndefined(resource)));
    }
  }
  return entries;
}

export function listTargets(stacks: readonly StackInfo[]): TargetListing {
  return {
    lambdas: sortEntries(scanByType(stacks, 'AWS::Lambda::Function')),
    apis: sortApiEntries(listApiSurfaces(stacks)),
    ecsServices: sortEntries(scanByType(stacks, 'AWS::ECS::Service')),
    ecsTaskDefinitions: sortEntries(scanByType(stacks, 'AWS::ECS::TaskDefinition')),
    agentCoreRuntimes: sortEntries(scanAgentCoreRuntimes(stacks)),
    loadBalancers: sortEntries(scanApplicationLoadBalancers(stacks)),
    cloudFrontDistributions: sortEntries(scanByType(stacks, 'AWS::CloudFront::Distribution')),
    webFunctions: sortEntries(scanByType(stacks, 'AWS::Lambda::WebFunction')),
    microvmImages: sortEntries(scanByType(stacks, 'AWS::Lambda::MicrovmImage')),
  };
}

const pathOf = (e: TargetEntry): string => e.displayPath ?? e.qualifiedId;

function sortEntries(entries: TargetEntry[]): TargetEntry[] {
  return [...entries].sort((a, b) => pathOf(a).localeCompare(pathOf(b)));
}

const API_KIND_ORDER = ['HTTP API v2', 'REST API v1', 'Function URL', 'WebSocket'];

export function sortApiEntries(entries: TargetEntry[]): TargetEntry[] {
  return [...entries].sort((a, b) => {
    if (a.stackName !== b.stackName) return a.stackName.localeCompare(b.stackName);
    const ka = API_KIND_ORDER.indexOf(a.kind ?? '');
    const kb = API_KIND_ORDER.indexOf(b.kind ?? '');
    if (ka !== kb) return ka - kb;
    return pathOf(a).localeCompare(pathOf(b));
  });
}

export function countTargets(listing: TargetListing): number {
  return (
    listing.lambdas.length +
    listing.apis.length +
    listing.ecsServices.length +
    listing.ecsTaskDefinitions.length +
    listing.agentCoreRuntimes.length +
    listing.loadBalancers.length +
    listing.cloudFrontDistributions.length +
    listing.webFunctions.length +
    listing.microvmImages.length
  );
}

import type { StackInfo } from '../synthesis/assembly-reader.js';
import { EcsTaskResolutionError } from './ecs-task-resolver.js';
import { getEmbedConfig } from './embed-config.js';
import { displayIdent, displayStackName } from '../utils/ident-display.js';

/** CDK sets ServiceConnectConfiguration.Namespace to the literal namespace Name, not a Ref or ARN. */
export interface ResolvedCloudMapNamespace {
  logicalId: string;
  name: string;
}

export interface ResolvedCloudMapService {
  logicalId: string;
  namespaceLogicalId: string;
  namespaceName: string;
  name: string;
  dnsRecords: ReadonlyArray<{ type: 'A' | 'SRV'; ttlSeconds: number }>;
}

export interface CloudMapIndex {
  namespacesByLogicalId: Map<string, ResolvedCloudMapNamespace>;
  namespacesByName: Map<string, ResolvedCloudMapNamespace>;
  servicesByLogicalId: Map<string, ResolvedCloudMapService>;
  warnings: string[];
}

export function buildCloudMapIndex(stack: StackInfo): CloudMapIndex {
  const namespacesByLogicalId = new Map<string, ResolvedCloudMapNamespace>();
  const namespacesByName = new Map<string, ResolvedCloudMapNamespace>();
  const servicesByLogicalId = new Map<string, ResolvedCloudMapService>();
  const warnings: string[] = [];
  const resources = stack.template.Resources ?? {};

  for (const [logicalId, resource] of Object.entries(resources)) {
    if (resource.Type === 'AWS::ServiceDiscovery::PublicDnsNamespace') {
      throw new EcsTaskResolutionError(
        `Stack ${displayStackName(stack.stackName)}: AWS::ServiceDiscovery::PublicDnsNamespace ${displayIdent(logicalId)} ` +
          'is not supported by local emulation — public DNS defeats the "local" point. ' +
          `Use a PrivateDnsNamespace for ${getEmbedConfig().cliName} start-service.`
      );
    }
    if (resource.Type === 'AWS::ServiceDiscovery::HttpNamespace') {
      throw new EcsTaskResolutionError(
        `Stack ${displayStackName(stack.stackName)}: AWS::ServiceDiscovery::HttpNamespace ${displayIdent(logicalId)} is not ` +
          'supported by local emulation — HttpNamespace uses the AWS Cloud Map ' +
          'DiscoverInstances API directly (no DNS), which would require shimming the AWS SDK ' +
          'inside every container. Use a PrivateDnsNamespace + DnsConfig instead.'
      );
    }
    if (resource.Type !== 'AWS::ServiceDiscovery::PrivateDnsNamespace') continue;

    const props = (resource.Properties ?? {}) as Record<string, unknown>;
    const name = typeof props['Name'] === 'string' ? props['Name'] : undefined;
    if (!name) {
      throw new EcsTaskResolutionError(
        `Stack ${displayStackName(stack.stackName)}: PrivateDnsNamespace ${displayIdent(logicalId)} has no literal Name ` +
          'property. Intrinsic-valued names are not supported (cross-stack / dynamic ' +
          'namespace names require deploy-state resolution which is out of scope for v1).'
      );
    }
    const entry: ResolvedCloudMapNamespace = { logicalId, name };
    namespacesByLogicalId.set(logicalId, entry);
    if (namespacesByName.has(name)) {
      warnings.push(
        `Stack ${displayStackName(stack.stackName)}: two PrivateDnsNamespace resources share Name=${displayIdent(name)} ` +
          `(${displayIdent(namespacesByName.get(name)!.logicalId)} and ${displayIdent(logicalId)}). ` +
          'Local emulation routes registrations to the first; the second will silently shadow.'
      );
    } else {
      namespacesByName.set(name, entry);
    }
  }

  for (const [logicalId, resource] of Object.entries(resources)) {
    if (resource.Type !== 'AWS::ServiceDiscovery::Service') continue;
    const props = (resource.Properties ?? {}) as Record<string, unknown>;

    const namespaceLogicalId = resolveNamespaceIdRef(
      props['NamespaceId'] ??
        (props['DnsConfig'] as Record<string, unknown> | undefined)?.['NamespaceId'],
      stack.stackName,
      logicalId
    );

    const ns = namespacesByLogicalId.get(namespaceLogicalId);
    if (!ns) {
      throw new EcsTaskResolutionError(
        `Stack ${displayStackName(stack.stackName)}: AWS::ServiceDiscovery::Service ${displayIdent(logicalId)} references ` +
          `NamespaceId ${displayIdent(namespaceLogicalId)} but no PrivateDnsNamespace with that logical id ` +
          'exists in this stack. Cross-stack Cloud Map namespaces are not supported in v1.'
      );
    }

    const name = typeof props['Name'] === 'string' ? props['Name'] : undefined;
    if (!name) {
      throw new EcsTaskResolutionError(
        `Stack ${displayStackName(stack.stackName)}: AWS::ServiceDiscovery::Service ${displayIdent(logicalId)} has no literal ` +
          'Name property. Intrinsic-valued names are not supported in v1.'
      );
    }

    const dnsRecords = extractDnsRecords(props);

    servicesByLogicalId.set(logicalId, {
      logicalId,
      namespaceLogicalId,
      namespaceName: ns.name,
      name,
      dnsRecords,
    });
  }

  return { namespacesByLogicalId, namespacesByName, servicesByLogicalId, warnings };
}

function resolveNamespaceIdRef(raw: unknown, stackName: string, serviceLogicalId: string): string {
  if (typeof raw === 'string') {
    return raw;
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (typeof obj['Ref'] === 'string') return obj['Ref'];
    const getAtt = obj['Fn::GetAtt'];
    if (Array.isArray(getAtt) && typeof getAtt[0] === 'string') {
      return getAtt[0];
    }
  }
  throw new EcsTaskResolutionError(
    `Stack ${displayStackName(stackName)}: AWS::ServiceDiscovery::Service ${displayIdent(serviceLogicalId)} has an ` +
      `unsupported NamespaceId reference shape: ${JSON.stringify(raw)}. Accepted shapes are ` +
      "{Fn::GetAtt: [<NsLogicalId>, 'Id']} or {Ref: <NsLogicalId>} pointing at a same-stack " +
      'PrivateDnsNamespace.'
  );
}

function extractDnsRecords(
  serviceProps: Record<string, unknown>
): ReadonlyArray<{ type: 'A' | 'SRV'; ttlSeconds: number }> {
  const dnsConfig = serviceProps['DnsConfig'];
  if (!dnsConfig || typeof dnsConfig !== 'object') return [];
  const records = (dnsConfig as Record<string, unknown>)['DnsRecords'];
  if (!Array.isArray(records)) return [];
  const out: { type: 'A' | 'SRV'; ttlSeconds: number }[] = [];
  for (const r of records) {
    if (!r || typeof r !== 'object') continue;
    const obj = r as Record<string, unknown>;
    const type = obj['Type'];
    if (type !== 'A' && type !== 'SRV') continue;
    const ttl = obj['TTL'];
    const ttlSeconds =
      typeof ttl === 'number' && Number.isFinite(ttl) && ttl >= 0
        ? Math.floor(ttl)
        : typeof ttl === 'string' && /^\d+$/.test(ttl)
          ? parseInt(ttl, 10)
          : 60;
    out.push({ type, ttlSeconds });
  }
  return out;
}

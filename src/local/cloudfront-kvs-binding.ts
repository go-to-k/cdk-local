import type { CompiledCloudFrontFunction } from './cloudfront-function-runtime.js';
import type { ResolvedDistribution } from './cloudfront-resolver.js';
import {
  createCloudFrontModule,
  createLocalFileKvsDataSource,
  type KvsDataSource,
} from './cloudfront-kvs.js';
import { createDeployedKvsDataSource, type KvsClientCredentials } from './cloudfront-kvs-client.js';
import { displayIdent } from '../utils/ident-display.js';

export interface DeployedKvsRef {
  arn: string;
  id?: string;
}

export interface ResolveKvsModulesOptions {
  kvsFiles?: Map<string, string>;
  resolveDeployedKvs?: (kvsLogicalId: string) => Promise<DeployedKvsRef | undefined>;
  region?: string;
  credentials?: KvsClientCredentials;
}

export async function resolveKvsModulesForDistribution(
  distribution: ResolvedDistribution,
  options: ResolveKvsModulesOptions
): Promise<{ warnings: string[] }> {
  const warnings: string[] = [];
  for (const fn of collectKvsFunctions(distribution)) {
    const sources: KvsDataSource[] = [];
    for (const assoc of fn.kvsAssociations ?? []) {
      const source = await buildSourceForAssociation(assoc, options);
      if (source) {
        sources.push(source);
      } else {
        const ref = assoc.kvsLogicalId ?? '<store>';
        warnings.push(
          `CloudFront Function ${displayIdent(fn.logicalId)} reads KeyValueStore ${displayIdent(ref)}, but no binding ` +
            `resolved it — cf.kvs() reads will fail. Pass --from-cfn-stack to read the deployed ` +
            `store, or --kvs-file ${ref}=<file.json> for a local map.`
        );
      }
    }
    if (sources.length > 0) {
      fn.cloudfrontModule = createCloudFrontModule(sources);
    } else {
      delete fn.cloudfrontModule;
    }
  }
  return { warnings };
}

function collectKvsFunctions(distribution: ResolvedDistribution): CompiledCloudFrontFunction[] {
  const byLogicalId = new Map<string, CompiledCloudFrontFunction>();
  for (const behavior of distribution.behaviors) {
    for (const fn of [behavior.viewerRequest, behavior.viewerResponse]) {
      if (fn && fn.kvsAssociations && fn.kvsAssociations.length > 0) {
        byLogicalId.set(fn.logicalId, fn);
      }
    }
  }
  return [...byLogicalId.values()];
}

async function buildSourceForAssociation(
  assoc: NonNullable<CompiledCloudFrontFunction['kvsAssociations']>[number],
  options: ResolveKvsModulesOptions
): Promise<KvsDataSource | undefined> {
  if (assoc.kvsLogicalId !== undefined) {
    const filePath = options.kvsFiles?.get(assoc.kvsLogicalId);
    if (filePath !== undefined) {
      return createLocalFileKvsDataSource({ id: assoc.kvsLogicalId, filePath });
    }
  }

  if (typeof assoc.arnValue === 'string' && assoc.arnValue.startsWith('arn:')) {
    return makeDeployedSource(assoc.arnValue, idFromArn(assoc.arnValue), options);
  }
  if (assoc.kvsLogicalId !== undefined && options.resolveDeployedKvs) {
    const ref = await options.resolveDeployedKvs(assoc.kvsLogicalId);
    if (ref) return makeDeployedSource(ref.arn, ref.id, options);
  }
  return undefined;
}

function makeDeployedSource(
  arn: string,
  id: string | undefined,
  options: ResolveKvsModulesOptions
): KvsDataSource {
  return createDeployedKvsDataSource({
    kvsArn: arn,
    ...(id !== undefined && { kvsId: id }),
    ...(options.region !== undefined && { region: options.region }),
    ...(options.credentials !== undefined && { credentials: options.credentials }),
  });
}

export function idFromArn(arn: string): string | undefined {
  const slash = arn.lastIndexOf('/');
  return slash >= 0 && slash < arn.length - 1 ? arn.slice(slash + 1) : undefined;
}

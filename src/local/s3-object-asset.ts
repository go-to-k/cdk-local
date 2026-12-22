import type { AssetManifest, FileAsset } from '../types/assets.js';
import type { CloudFormationTemplate, TemplateResource } from '../types/resource.js';

export function findFileAssetForObjectKey(
  manifest: AssetManifest,
  key: string
): { hash: string; asset: FileAsset } | undefined {
  for (const [hash, asset] of Object.entries(manifest.files ?? {})) {
    for (const dest of Object.values(asset.destinations ?? {})) {
      if (dest.objectKey === key || dest.objectKey.endsWith(`/${key}`)) return { hash, asset };
    }
  }
  const hash = key.replace(/^.*\//, '').replace(/\.zip$/, '');
  const byHash = Object.hasOwn(manifest.files ?? {}, hash) ? manifest.files[hash] : undefined;
  return byHash ? { hash, asset: byHash } : undefined;
}

export function isBucketDeploymentResource(resource: TemplateResource | undefined): boolean {
  return resource !== undefined && String(resource.Type).startsWith('Custom::CDKBucketDeployment');
}

export function bucketDeploymentSourceObjectKeys(resource: TemplateResource): unknown[] {
  const keys = resource.Properties?.['SourceObjectKeys'];
  return Array.isArray(keys) ? keys : [];
}

export type BucketDeploymentObjectKeyResolution =
  | { kind: 'resolved'; deploymentLogicalId: string; index: number; sourceObjectKey: string }
  | { kind: 'extracts'; deploymentLogicalId: string; index: number }
  | { kind: 'object-keys-not-output'; deploymentLogicalId: string; index: number }
  | { kind: 'prefixed-destination'; deploymentLogicalId: string; index: number }
  | { kind: 'index-out-of-range'; deploymentLogicalId: string; index: number; sourceCount: number }
  | { kind: 'source-key-not-literal'; deploymentLogicalId: string; index: number };

export function resolveBucketDeploymentObjectKey(
  template: CloudFormationTemplate,
  value: unknown
): BucketDeploymentObjectKeyResolution | undefined {
  const select = asObject(value)?.['Fn::Select'];
  if (!Array.isArray(select) || select.length !== 2) return undefined;
  const index = selectIndex(select[0]);
  const deploymentLogicalId = sourceObjectKeysGetAttTarget(select[1]);
  if (index === undefined || deploymentLogicalId === undefined) return undefined;
  const resources = template.Resources ?? {};
  const deployment = Object.hasOwn(resources, deploymentLogicalId)
    ? resources[deploymentLogicalId]
    : undefined;
  if (!deployment || !isBucketDeploymentResource(deployment)) return undefined;

  // The deployment handler defaults each flag to `'true'` and tests `== 'true'`; a non-literal
  // counts as the default.
  const props = deployment.Properties ?? {};
  if (handlerFlag(props['Extract'])) return { kind: 'extracts', deploymentLogicalId, index };
  if (!handlerFlag(props['OutputObjectKeys'])) {
    return { kind: 'object-keys-not-output', deploymentLogicalId, index };
  }
  // A prefixed zip sits at `<prefix><key>` while the attribute returns `<key>`. The handler treats
  // `/` as no prefix.
  const prefix = props['DestinationBucketKeyPrefix'];
  if (prefix !== undefined && prefix !== '' && prefix !== '/') {
    return { kind: 'prefixed-destination', deploymentLogicalId, index };
  }
  const keys = bucketDeploymentSourceObjectKeys(deployment);
  if (index >= keys.length) {
    return { kind: 'index-out-of-range', deploymentLogicalId, index, sourceCount: keys.length };
  }
  const sourceObjectKey = keys[index];
  if (typeof sourceObjectKey !== 'string' || sourceObjectKey.length === 0) {
    return { kind: 'source-key-not-literal', deploymentLogicalId, index };
  }
  return { kind: 'resolved', deploymentLogicalId, index, sourceObjectKey };
}

function handlerFlag(value: unknown): boolean {
  if (value === undefined || value === true || value === 'true') return true;
  return typeof value === 'object' && value !== null;
}

function selectIndex(value: unknown): number | undefined {
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+$/.test(value)
        ? Number(value)
        : NaN;
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

function sourceObjectKeysGetAttTarget(value: unknown): string | undefined {
  const getAtt = asObject(value)?.['Fn::GetAtt'];
  if (Array.isArray(getAtt)) {
    return getAtt.length === 2 && typeof getAtt[0] === 'string' && getAtt[1] === 'SourceObjectKeys'
      ? getAtt[0]
      : undefined;
  }
  if (typeof getAtt === 'string' && getAtt.endsWith('.SourceObjectKeys')) {
    const id = getAtt.slice(0, -'.SourceObjectKeys'.length);
    return id.length > 0 && !id.includes('.') ? id : undefined;
  }
  return undefined;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

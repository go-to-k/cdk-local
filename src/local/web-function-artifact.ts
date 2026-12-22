import { existsSync, rmSync, statSync } from 'fs';
import { dirname } from 'path';
import { AssetManifestLoader } from '../assets/asset-manifest-loader.js';
import { resolveAssetSourcePath } from '../assets/asset-source-path.js';
import type { StackInfo } from '../synthesis/assembly-reader.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import { CdkLocalError } from '../utils/error-handler.js';
import { displayIdent } from '../utils/ident-display.js';
import { displayUntrustedValue } from '../utils/assembly-path.js';
import { getEmbedConfig } from './embed-config.js';
import { assetPathDirs, materializeAssetCodeDir } from './lambda-resolver.js';
import {
  findFileAssetForObjectKey,
  resolveBucketDeploymentObjectKey,
  type BucketDeploymentObjectKeyResolution,
} from './s3-object-asset.js';

export type WebFunctionArtifact = WebFunctionZipArtifact | WebFunctionImageArtifact;

export interface WebFunctionZipArtifact {
  kind: 'zip';
  runtime: string;
  codeDir: string;
  tmpDir?: string;
  assetHash: string;
}

export interface WebFunctionImageArtifact {
  kind: 'image';
  imageUri: string;
}

export interface WebFunctionCodeConfig {
  runtime: string;
  s3Object: {
    bucket: unknown;
    key: string;
    versionId?: string;
    deployment?: { logicalId: string; index: number };
  };
}

const SUPPORTED_CODE_CONFIG_KEYS: readonly string[] = ['S3Object'];

/**
 * A non-literal S3 key is refused, except Fn::Select on an `extract: false` BucketDeployment's
 * SourceObjectKeys: it copies the zip unchanged.
 */
export function parseWebFunctionBuildConfig(
  revisionLogicalId: string,
  buildConfig: unknown,
  template?: CloudFormationTemplate
): WebFunctionCodeConfig {
  const subject = `Web function revision ${displayIdent(revisionLogicalId)}`;
  const build = asObject(buildConfig);
  const runtime = asObject(build?.['RuntimeConfig'])?.['Runtime'];
  if (typeof runtime !== 'string' || runtime.length === 0) {
    throw new CdkLocalError(
      `${subject} has no literal BuildConfig.RuntimeConfig.Runtime.`,
      'LOCAL_START_WEB_FUNCTION_NO_RUNTIME'
    );
  }
  const codeConfig = asObject(build?.['CodeConfig']);
  if (!codeConfig) {
    throw new CdkLocalError(
      `${subject} has no BuildConfig.CodeConfig object.`,
      'LOCAL_START_WEB_FUNCTION_NO_CODE_CONFIG'
    );
  }
  const unknownKeys = Object.keys(codeConfig).filter(
    (k) => !SUPPORTED_CODE_CONFIG_KEYS.includes(k)
  );
  if (unknownKeys.length > 0) {
    throw new CdkLocalError(
      `${subject} uses BuildConfig.CodeConfig.${unknownKeys.map((k) => displayIdent(k)).join(', ')}, ` +
        `which ${getEmbedConfig().cliName} start-web-function does not support yet. Supported: ` +
        `${SUPPORTED_CODE_CONFIG_KEYS.join(', ')}.`,
      'LOCAL_START_WEB_FUNCTION_UNSUPPORTED_CODE_CONFIG'
    );
  }
  const s3 = asObject(codeConfig['S3Object']);
  if (!s3) {
    throw new CdkLocalError(
      `${subject} has no BuildConfig.CodeConfig.S3Object.`,
      'LOCAL_START_WEB_FUNCTION_NO_CODE_CONFIG'
    );
  }
  const rawKey = s3['Key'];
  let key: string;
  let deployment: WebFunctionCodeConfig['s3Object']['deployment'];
  if (typeof rawKey === 'string' && rawKey.length > 0) {
    key = rawKey;
  } else {
    const viaDeployment = template ? resolveBucketDeploymentObjectKey(template, rawKey) : undefined;
    if (viaDeployment === undefined) {
      throw new CdkLocalError(
        `${subject} has a CodeConfig.S3Object.Key that is not a literal string ` +
          `(${describeValue(rawKey)}). The code must come from a CDK asset in this app: an ` +
          `s3assets.Asset passing asset.s3BucketName / asset.s3ObjectKey, whose key synthesizes ` +
          `as a literal` +
          (template
            ? `, or a BucketDeployment with extract: false passing ` +
              `Fn.select(<i>, deployment.objectKeys), which resolves to its i-th source asset.`
            : '.'),
        'LOCAL_START_WEB_FUNCTION_CODE_KEY_NOT_LITERAL'
      );
    }
    key = bucketDeploymentSourceKey(subject, viaDeployment);
    deployment = { logicalId: viaDeployment.deploymentLogicalId, index: viaDeployment.index };
  }
  const versionId = s3['VersionId'];
  return {
    runtime,
    s3Object: {
      bucket: s3['Bucket'],
      key,
      ...(typeof versionId === 'string' && { versionId }),
      ...(deployment !== undefined && { deployment }),
    },
  };
}

function bucketDeploymentSourceKey(
  subject: string,
  r: BucketDeploymentObjectKeyResolution
): string {
  const named = `CodeConfig.S3Object.Key selects source ${r.index} of BucketDeployment ${displayIdent(r.deploymentLogicalId)}`;
  switch (r.kind) {
    case 'resolved':
      return r.sourceObjectKey;
    case 'extracts':
      throw new CdkLocalError(
        `${subject} ${named}, which does not set extract to a literal false, so it unpacks its sources ` +
          `and no object in the destination bucket holds that source's zip (Lambda could not ` +
          `read it either). Set extract: false on the BucketDeployment so it copies the zip as-is.`,
        'LOCAL_START_WEB_FUNCTION_CODE_KEY_DEPLOYMENT_EXTRACTS'
      );
    case 'prefixed-destination':
      throw new CdkLocalError(
        `${subject} ${named}, which sets a destinationKeyPrefix: the zip lands at ` +
          `<prefix><key> while objectKeys returns <key>, so the selected key names no object ` +
          `(Lambda could not read it either). Remove destinationKeyPrefix from the deployment.`,
        'LOCAL_START_WEB_FUNCTION_CODE_KEY_DEPLOYMENT_SOURCE_UNRESOLVED'
      );
    case 'object-keys-not-output':
      throw new CdkLocalError(
        `${subject} ${named}, which sets outputObjectKeys: false, so its SourceObjectKeys ` +
          `attribute is empty and the selection has no value. Remove outputObjectKeys: false.`,
        'LOCAL_START_WEB_FUNCTION_CODE_KEY_DEPLOYMENT_SOURCE_UNRESOLVED'
      );
    case 'index-out-of-range':
      throw new CdkLocalError(
        `${subject} ${named}, which has only ${r.sourceCount} source(s).`,
        'LOCAL_START_WEB_FUNCTION_CODE_KEY_DEPLOYMENT_SOURCE_UNRESOLVED'
      );
    case 'source-key-not-literal':
      throw new CdkLocalError(
        `${subject} ${named}, whose SourceObjectKeys entry is not a literal string, so it is not ` +
          `a CDK asset of this app. Deploy the code with s3deploy.Source.asset(...).`,
        'LOCAL_START_WEB_FUNCTION_CODE_KEY_DEPLOYMENT_SOURCE_UNRESOLVED'
      );
  }
}

export async function resolveWebFunctionArtifact(
  stack: StackInfo,
  revisionLogicalId: string,
  code: WebFunctionCodeConfig,
  loader: AssetManifestLoader = new AssetManifestLoader()
): Promise<WebFunctionArtifact> {
  const subject = `Web function revision ${displayUntrustedValue(revisionLogicalId)} code bundle`;
  const { deployment } = code.s3Object;
  const keyOrigin = deployment
    ? ` (source ${deployment.index} of BucketDeployment ${displayIdent(deployment.logicalId)})`
    : '';
  const notFound = (): CdkLocalError =>
    new CdkLocalError(
      `${subject} (S3Object bucket ${describeValue(code.s3Object.bucket)}, key ` +
        `${displayUntrustedValue(code.s3Object.key)}${keyOrigin}) matches no file asset in this app's cdk.out. ` +
        `${getEmbedConfig().cliName} start-web-function runs code that comes from a CDK asset in ` +
        `this app (for example an s3assets.Asset of a directory); it does not download deployed ` +
        `code. Re-synthesize the app, or point the revision at an asset.`,
      'LOCAL_START_WEB_FUNCTION_CODE_ASSET_NOT_FOUND'
    );
  const manifestPath = stack.assetManifestPath;
  if (!manifestPath) throw notFound();
  const manifestDir = dirname(manifestPath);
  const manifest = await loader.loadStackManifest(stack, manifestDir);
  const match = manifest ? findFileAssetForObjectKey(manifest, code.s3Object.key) : undefined;
  if (!match) throw notFound();

  if (typeof match.asset.source.path !== 'string' || match.asset.source.path.length === 0) {
    throw new CdkLocalError(
      `${subject} matches file asset ${displayIdent(match.hash)}, which has no source.path ` +
        `(it is produced by source.executable at publish time), so there is no staged bundle ` +
        `in cdk.out to mount. Give the revision an asset of a directory or a .zip file ` +
        `(for example s3assets.Asset with path: '<dir>').`,
      'LOCAL_START_WEB_FUNCTION_CODE_ASSET_NO_PATH'
    );
  }
  const sourcePath = resolveAssetSourcePath({
    manifestDir,
    value: match.asset.source.path,
    assetOutdir: assetPathDirs(stack).assetOutdir,
    absolute: 'honour-warn',
    field: 'source.path',
    subject,
    action: 'mount it',
    sink: 'bind-mount that directory into the web function container',
    wrapError: (message) =>
      new CdkLocalError(message, 'LOCAL_START_WEB_FUNCTION_CODE_SOURCE_ESCAPES_ASSEMBLY'),
  });
  if (!existsSync(sourcePath)) {
    throw new CdkLocalError(
      `${subject} source ${displayUntrustedValue(sourcePath)} does not exist. Re-synthesize the app and retry.`,
      'LOCAL_START_WEB_FUNCTION_CODE_SOURCE_MISSING'
    );
  }
  if (!statSync(sourcePath).isDirectory() && !sourcePath.endsWith('.zip')) {
    throw new CdkLocalError(
      `${subject} source ${displayUntrustedValue(sourcePath)} is neither a directory nor a .zip ` +
        `archive, so it is not a code bundle.`,
      'LOCAL_START_WEB_FUNCTION_CODE_SOURCE_NOT_BUNDLE'
    );
  }
  const materialized = materializeAssetCodeDir(sourcePath);
  return {
    kind: 'zip',
    runtime: code.runtime,
    codeDir: materialized.dir,
    ...(materialized.tmpDir !== undefined && { tmpDir: materialized.tmpDir }),
    assetHash: match.hash,
  };
}

export function disposeWebFunctionArtifact(artifact: WebFunctionArtifact | undefined): void {
  if (artifact?.kind !== 'zip' || artifact.tmpDir === undefined) return;
  try {
    if (existsSync(artifact.tmpDir)) rmSync(artifact.tmpDir, { recursive: true, force: true });
  } catch {
    /** best-effort */
  }
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function describeValue(value: unknown): string {
  if (typeof value === 'string') return displayUntrustedValue(value);
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    json = undefined;
  }
  return displayUntrustedValue(json ?? String(value));
}

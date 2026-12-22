import { readFile } from 'fs/promises';
import { basename, dirname, join } from 'path';
import type { AssetManifest, DockerImageAsset, FileAsset } from '../types/assets.js';
import {
  displayUntrustedValue,
  renderAssemblyPathEscape,
  resolveAssemblyPath,
} from '../utils/assembly-path.js';
import { getLogger } from '../utils/logger.js';
import { displayStackName } from '../utils/ident-display.js';
import { resolveAssetSourcePath } from './asset-source-path.js';

export class AssetManifestLoader {
  private logger = getLogger().child('AssetManifestLoader');

  /**
   * Use the assembly's manifest path: CDK names the file by artifact id, not stackName (differs
   * under cdk.Stage or explicit stackName).
   */
  async loadStackManifest(
    stack: { stackName: string; assetManifestPath?: string | undefined },
    fallbackDir: string
  ): Promise<AssetManifest | null> {
    if (stack.assetManifestPath) {
      return this.loadManifest(
        dirname(stack.assetManifestPath),
        stack.stackName,
        basename(stack.assetManifestPath)
      );
    }
    return this.loadManifest(fallbackDir, stack.stackName);
  }

  async loadManifest(
    cdkOutputDir: string,
    stackName: string,
    fileName: string = `${stackName}.assets.json`
  ): Promise<AssetManifest | null> {
    const resolved = resolveAssemblyPath(cdkOutputDir, fileName);
    if (!resolved.contained) {
      throw new Error(
        `Refusing to read the asset manifest for stack ` +
          `${displayUntrustedValue(stackName)}: it ` +
          renderAssemblyPathEscape(resolved, cdkOutputDir, 'read it')
      );
    }
    const manifestPath = join(cdkOutputDir, fileName);

    try {
      this.logger.debug(`Loading asset manifest from: ${displayUntrustedValue(manifestPath)}`);
      const content = await readFile(manifestPath, 'utf-8');
      const manifest = JSON.parse(content) as AssetManifest;

      this.logger.debug(
        `Loaded asset manifest: ${Object.keys(manifest.files).length} file assets, ` +
          `${Object.keys(manifest.dockerImages).length} docker image assets`
      );

      return manifest;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.logger.debug(`Asset manifest not found: ${displayUntrustedValue(manifestPath)}`);
        return null;
      }

      throw new Error(
        `Failed to load asset manifest from ${displayUntrustedValue(manifestPath)}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  getFileAssets(manifest: AssetManifest): Map<string, FileAsset> {
    const fileAssets = new Map<string, FileAsset>();

    for (const [assetHash, asset] of Object.entries(manifest.files)) {
      if (asset.source.path.endsWith('.json') || asset.source.path.endsWith('.template.json')) {
        this.logger.debug(
          `Skipping CloudFormation template asset: ${displayStackName(asset.displayName)}`
        );
        continue;
      }

      fileAssets.set(assetHash, asset);
    }

    this.logger.debug(`Found ${fileAssets.size} file assets (excluding templates)`);
    return fileAssets;
  }

  getAssetSourcePath(
    cdkOutputDir: string,
    asset: FileAsset,
    opts: { assetOutdir: string; subject: string; wrapError: (message: string) => Error }
  ): string {
    return resolveAssetSourcePath({
      manifestDir: cdkOutputDir,
      value: asset.source.path,
      assetOutdir: opts.assetOutdir,
      absolute: 'fold',
      field: 'source.path',
      subject: opts.subject,
      action: 'build an image from it',
      sink: 'build an image from that directory and run it locally',
      wrapError: opts.wrapError,
    });
  }

  /**
   * `assetOutdir` must be the app's outdir, not the manifest dir: a cdk.Stage writes
   * `../asset.<hash>`.
   */
  resolveAssetDestinationValue(
    value: string,
    accountId: string,
    region: string,
    partition = 'aws'
  ): string {
    return value
      .replace(/\$\{AWS::AccountId\}/g, accountId)
      .replace(/\$\{AWS::Region\}/g, region)
      .replace(/\$\{AWS::Partition\}/g, partition);
  }
}

export function getDockerImageBySourceHash(
  manifest: AssetManifest,
  imageUri: string
): { hash: string; asset: DockerImageAsset } | undefined {
  const dockerImages = manifest.dockerImages ?? {};
  const entries = Object.entries(dockerImages);
  if (entries.length === 0) return undefined;

  const hash = extractHashFromImageUri(imageUri);
  if (hash !== undefined) {
    const asset = dockerImages[hash];
    if (asset) {
      return { hash, asset };
    }
  }

  // The single-asset fallback needs the asset's own repository: any other URI would silently run
  // another function's code.
  if (entries.length === 1) {
    const [singleHash, singleAsset] = entries[0]!;
    if (imageUriTargetsAssetRepository(imageUri, singleAsset)) {
      return { hash: singleHash, asset: singleAsset };
    }
  }

  return undefined;
}

function imageUriTargetsAssetRepository(imageUri: string, asset: DockerImageAsset): boolean {
  const repo = extractRepositoryFromImageUri(imageUri);
  if (repo === undefined) return false;
  for (const dest of Object.values(asset.destinations ?? {})) {
    const name = dest?.repositoryName;
    if (typeof name !== 'string' || name.length === 0) continue;
    if (pseudoParameterPatternsOverlap(name, repo)) return true;
  }
  return false;
}

function extractRepositoryFromImageUri(imageUri: string): string | undefined {
  const slash = imageUri.indexOf('/');
  if (slash < 0) return undefined;
  let path = imageUri.slice(slash + 1);
  const at = path.indexOf('@');
  if (at >= 0) path = path.slice(0, at);
  const lastSlash = path.lastIndexOf('/');
  const colon = path.lastIndexOf(':');
  if (colon > lastSlash && !path.slice(colon).includes('}')) path = path.slice(0, colon);
  return path.length > 0 ? path : undefined;
}

const PSEUDO_PARAMETER = Symbol('pseudo-parameter');

/** Only `${AWS::...}` is a wildcard; other `${...}` compares literally. */
function pseudoParameterPatternsOverlap(a: string, b: string): boolean {
  const ta = tokenizePseudoParameters(a);
  const tb = tokenizePseudoParameters(b);
  const memo = new Map<number, boolean>();
  const match = (i: number, j: number): boolean => {
    if (i === ta.length || j === tb.length) return i === ta.length && j === tb.length;
    const key = i * (tb.length + 1) + j;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    let result = false;
    if (ta[i] === PSEUDO_PARAMETER) {
      for (let k = j; k < tb.length && tb[k] !== '/' && !result; k++) result = match(i + 1, k + 1);
    } else if (tb[j] === PSEUDO_PARAMETER) {
      for (let k = i; k < ta.length && ta[k] !== '/' && !result; k++) result = match(k + 1, j + 1);
    } else {
      result = ta[i] === tb[j] && match(i + 1, j + 1);
    }
    memo.set(key, result);
    return result;
  };
  return match(0, 0);
}

function tokenizePseudoParameters(value: string): (string | typeof PSEUDO_PARAMETER)[] {
  const tokens: (string | typeof PSEUDO_PARAMETER)[] = [];
  const parts = value.split(/\$\{AWS::[^}]*\}/);
  parts.forEach((part, index) => {
    if (index > 0) tokens.push(PSEUDO_PARAMETER);
    tokens.push(...Array.from(part));
  });
  return tokens;
}

function extractHashFromImageUri(imageUri: string): string | undefined {
  if (imageUri.includes('@sha256:')) return undefined;

  const match = /:([a-f0-9]{8,})$/.exec(imageUri);
  return match?.[1];
}

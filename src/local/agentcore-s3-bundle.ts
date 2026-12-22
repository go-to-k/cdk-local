import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, normalize, sep } from 'node:path';
import { unzipSync } from 'fflate';
import {
  deployArtifactClientConfig,
  deployArtifactsReadEmulator,
  type AwsEmulatorWorkload,
} from '../utils/aws-proxy.js';
import { CdkLocalError } from '../utils/error-handler.js';
import { getLogger } from '../utils/logger.js';
import { getEmbedConfig } from './embed-config.js';
import { describeAwsFailureForWarn, flattenToOneLine } from './credential-error.js';
import { displayUntrustedValue } from '../utils/assembly-path.js';

export interface S3BundleLocation {
  bucket: string;
  key: string;
  versionId?: string;
}

export interface S3BundleCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export interface DownloadS3BundleOptions {
  region?: string;
  profile?: string;
  credentials?: S3BundleCredentials;
  fetchObject?: (location: S3BundleLocation) => Promise<Uint8Array>;
  workload?: AwsEmulatorWorkload;
  /**
   * Bucket may be a secret cross-stack value: withhold it from every log and error; only the
   * download uses the real name.
   */
  redactBucket?: boolean;
}

export interface ExtractedS3Bundle {
  dir: string;
  cleanup: () => Promise<void>;
}

export async function downloadAndExtractS3Bundle(
  location: S3BundleLocation,
  options: DownloadS3BundleOptions = {}
): Promise<ExtractedS3Bundle> {
  const ref = formatRef(location, options.redactBucket);
  getLogger().info(`Downloading fromS3 code bundle ${ref}...`);

  const bytes = await (options.fetchObject ?? defaultFetchObject(options))(location);

  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes);
  } catch (err) {
    throw new CdkLocalError(
      `Failed to unzip the fromS3 code bundle ${ref}: ${err instanceof Error ? err.message : String(err)}. ` +
        `The object must be a ZIP archive of the agent source.`,
      'LOCAL_INVOKE_AGENTCORE_S3_BUNDLE_UNZIP_FAILED'
    );
  }

  const dir = await mkdtemp(join(tmpdir(), `${getEmbedConfig().resourceNamePrefix}-agentcore-s3-`));
  try {
    let wrote = 0;
    for (const [name, content] of Object.entries(files)) {
      if (name.endsWith('/')) continue;
      const dest = resolveSafeEntryPath(dir, name);
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, content);
      wrote += 1;
    }
    if (wrote === 0) {
      throw new CdkLocalError(
        `The fromS3 code bundle ${ref} contained no files.`,
        'LOCAL_INVOKE_AGENTCORE_S3_BUNDLE_EMPTY'
      );
    }
  } catch (err) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }

  return {
    dir,
    cleanup: () => rm(dir, { recursive: true, force: true }).then(() => undefined),
  };
}

/**
 * Under --from-cfn-stack, bucket and key come from deployed state: flatten them to one line before
 * logging.
 */
function formatRef(location: S3BundleLocation, redactBucket = false): string {
  const version = location.versionId ? `?versionId=${flattenToOneLine(location.versionId)}` : '';
  const bucket = redactBucket ? WITHHELD_BUCKET : flattenToOneLine(location.bucket);
  return `s3://${bucket}/${flattenToOneLine(location.key)}${version}`;
}

const WITHHELD_BUCKET = '<cross-stack value withheld>';

/** SDK errors can name the bucket too (ARN, virtual host), case-folded or percent-encoded. */
function bucketScrubber(bucket: string): ((text: string) => string) | undefined {
  const forms = new Set([bucket]);
  try {
    forms.add(encodeURIComponent(bucket));
  } catch {
    // A lone surrogate has no encoded form.
  }
  const alternatives = [...forms]
    .filter((form) => form !== '')
    .sort((a, b) => b.length - a.length)
    .map((form) => form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (alternatives.length === 0) return undefined;
  const pattern = new RegExp(alternatives.join('|'), 'giu');
  return (text) => text.replace(pattern, WITHHELD_BUCKET);
}

function resolveSafeEntryPath(root: string, entry: string): string {
  const dest = normalize(join(root, entry));
  const rootWithSep = root.endsWith(sep) ? root : root + sep;
  if (dest !== root && !dest.startsWith(rootWithSep)) {
    throw new CdkLocalError(
      `Refusing to extract a fromS3 bundle entry that escapes the target dir: ${displayUntrustedValue(entry)}.`,
      'LOCAL_INVOKE_AGENTCORE_S3_BUNDLE_ZIP_SLIP'
    );
  }
  return dest;
}

// A fromS3 code bundle is the unit's own artifact, so it is fetched on the role.
function defaultFetchObject(
  options: DownloadS3BundleOptions
): (location: S3BundleLocation) => Promise<Uint8Array> {
  return async (location) => {
    const { S3Client, GetObjectCommand } = await import('@aws-sdk/client-s3');
    const fromEmulator = deployArtifactsReadEmulator('S3', options.workload);
    const client = new S3Client({
      ...deployArtifactClientConfig({
        service: 'S3',
        profile: options.profile,
        workload: options.workload,
      }),
      ...(options.region && { region: options.region }),
      ...(options.profile && !options.credentials && !fromEmulator && { profile: options.profile }),
      ...(options.credentials &&
        !fromEmulator && {
          credentials: {
            accessKeyId: options.credentials.accessKeyId,
            secretAccessKey: options.credentials.secretAccessKey,
            ...(options.credentials.sessionToken && {
              sessionToken: options.credentials.sessionToken,
            }),
          },
        }),
    });
    try {
      const res = await client.send(
        new GetObjectCommand({
          Bucket: location.bucket,
          Key: location.key,
          ...(location.versionId && { VersionId: location.versionId }),
        })
      );
      if (!res.Body) {
        throw new CdkLocalError(
          `S3 GetObject for ${formatRef(location, options.redactBucket)} returned an empty body.`,
          'LOCAL_INVOKE_AGENTCORE_S3_BUNDLE_EMPTY_BODY'
        );
      }
      return await res.Body.transformToByteArray();
    } catch (err) {
      // Raw SDK errors print unflattened at default level and can carry a credential_process
      // command line: keep them wrapped.
      if (err instanceof CdkLocalError) throw err;
      throw new CdkLocalError(
        `S3 GetObject for ${formatRef(location, options.redactBucket)} failed: ${describeAwsFailureForWarn(
          err,
          'S3 GetObject (fromS3 bundle)',
          options.redactBucket ? bucketScrubber(location.bucket) : undefined
        )}`,
        'LOCAL_INVOKE_AGENTCORE_S3_BUNDLE_FETCH_FAILED'
      );
    } finally {
      client.destroy();
    }
  };
}

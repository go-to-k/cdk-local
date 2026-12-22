import { createWriteStream, rmSync } from 'node:fs';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, normalize, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { displayUntrustedValue } from '../utils/assembly-path.js';
import {
  deployArtifactsReadEmulator,
  proxyAwareFetch,
  type AwsEmulatorWorkload,
} from '../utils/aws-proxy.js';
import { workloadClientConfig } from '../utils/workload-identity.js';
import { getLogger } from '../utils/logger.js';
import type { ResolvedArnLambdaLayer } from './lambda-resolver.js';
import { getEmbedConfig } from './embed-config.js';
import {
  describeAwsFailureForWarn,
  flattenToOneLine,
  sanitizeServiceExceptionMessage,
} from './credential-error.js';
import { isIamRoleArn, refusedRoleArnMessage } from '../utils/role-arn.js';

export interface MaterializeLayerOptions {
  roleArn?: string;
  lambdaClientFactory?: (region: string, credentials?: AwsCredentials) => LambdaSendClient;
  stsClientFactory?: (region: string) => StsSendClient;
  fetchZip?: (presignedUrl: string) => Promise<Uint8Array>;
  workload?: AwsEmulatorWorkload;
}

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export interface LambdaSendClient {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  send(command: any): Promise<{ Content?: { Location?: string } }>;
  destroy?: () => void;
}

export interface StsSendClient {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  send(command: any): Promise<{
    Credentials?: {
      AccessKeyId?: string;
      SecretAccessKey?: string;
      SessionToken?: string;
    };
  }>;
  destroy?: () => void;
}

export class LayerMaterializationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LayerMaterializationError';
    Object.setPrototypeOf(this, LayerMaterializationError.prototype);
  }
}

/**
 * Bare message that the catch must still wrap with layer and call context;
 * `LayerMaterializationError` is re-thrown unwrapped.
 */
class UnframedLayerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnframedLayerError';
    Object.setPrototypeOf(this, UnframedLayerError.prototype);
  }
}

function layerFailureDetail(err: unknown, operation: string): string {
  return err instanceof UnframedLayerError
    ? err.message
    : describeAwsFailureForWarn(err, operation);
}

export async function materializeLayerFromArn(
  layer: ResolvedArnLambdaLayer,
  options: MaterializeLayerOptions = {}
): Promise<string> {
  const logger = getLogger();

  let credentials: AwsCredentials | undefined;
  if (options.roleArn && deployArtifactsReadEmulator('LAMBDA', options.workload)) {
    logger.debug(
      '--layer-role-arn is not assumed under --aws-emulator: the layer is read from AWS Emulator.'
    );
  } else if (options.roleArn) {
    try {
      credentials = await assumeRoleForLayer(options.roleArn, layer.region, options);
      logger.debug(
        `Layer ${displayUntrustedValue(layer.arn)}: assumed role ${options.roleArn} for GetLayerVersion`
      );
    } catch (err) {
      if (err instanceof LayerMaterializationError) throw err;
      throw new LayerMaterializationError(
        `Layer ${displayUntrustedValue(layer.arn)}: STS AssumeRole(${flattenToOneLine(options.roleArn)}) failed: ${layerFailureDetail(
          err,
          'STS AssumeRole (--layer-role-arn)'
        )}. ` + 'Check the role trust policy permits your principal and sts:AssumeRole is allowed.'
      );
    }
  }

  let presignedUrl: string;
  try {
    presignedUrl = await fetchLayerContentUrl(layer, credentials, options);
  } catch (err) {
    if (err instanceof LayerMaterializationError) throw err;
    const hint = looksLikeAccessDenied(err)
      ? ' GetLayerVersion access denied; check the credentials / role can read the layer ' +
        '(grant lambda:GetLayerVersion on the layer ARN, or pass --layer-role-arn <arn> ' +
        'to assume a role in the layer account).'
      : '';
    throw new LayerMaterializationError(
      `Layer ${displayUntrustedValue(layer.arn)}: GetLayerVersion failed in region ${layer.region}: ${layerFailureDetail(
        err,
        'Lambda GetLayerVersion'
      )}.${hint}`
    );
  }

  let zipBytes: Uint8Array;
  try {
    zipBytes = await downloadPresignedZip(presignedUrl, options);
  } catch (err) {
    // Proxy and TLS error text can be multi-line and unbounded, so sanitize it.
    throw new LayerMaterializationError(
      `Layer ${displayUntrustedValue(layer.arn)}: failed to download layer ZIP from the presigned URL: ${sanitizeServiceExceptionMessage(
        errMsg(err)
      )}.`
    );
  }

  const dir = await mkdtemp(
    join(
      tmpdir(),
      `${getEmbedConfig().resourceNamePrefix}-arn-layer-${layer.name}-${layer.version}-`
    )
  );
  try {
    await unzipBufferToDirectory(zipBytes, dir);
  } catch (err) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best-effort
    }
    throw new LayerMaterializationError(
      `Layer ${displayUntrustedValue(layer.arn)}: failed to unzip layer contents into '${dir}': ${errMsg(err)}.`
    );
  }
  return dir;
}

async function fetchLayerContentUrl(
  layer: ResolvedArnLambdaLayer,
  credentials: AwsCredentials | undefined,
  options: MaterializeLayerOptions
): Promise<string> {
  const factory =
    options.lambdaClientFactory ?? (await defaultLambdaClientFactory(options.workload));
  const client = factory(layer.region, credentials);
  try {
    // Strip the version from the original ARN (keeps its partition). Require a numeric tail: host
    // callers can pass an unparsed ARN.
    const versionSuffix = /^(.*):(\d+)$/.exec(layer.arn);
    if (!versionSuffix) {
      throw new LayerMaterializationError(
        `Layer ${displayUntrustedValue(layer.arn)}: not a layer-version ARN (no ':<version>' suffix to strip). ` +
          `Expected arn:<partition>:lambda:<region>:<account>:layer:<name>:<version>.`
      );
    }
    const versionLessArn = versionSuffix[1]!;
    const command = await buildGetLayerVersionCommand(versionLessArn, Number(layer.version));
    const response = await client.send(command);
    const url = response?.Content?.Location;
    if (!url || typeof url !== 'string') {
      throw new UnframedLayerError(
        'GetLayerVersion response did not include Content.Location (presigned ZIP URL)'
      );
    }
    return url;
  } finally {
    client.destroy?.();
  }
}

async function assumeRoleForLayer(
  roleArn: string,
  region: string,
  options: MaterializeLayerOptions
): Promise<AwsCredentials> {
  // Throw an already-framed error: the caller's wrapper would print the raw roleArn without a
  // length cap.
  if (!isIamRoleArn(roleArn)) {
    throw new LayerMaterializationError(refusedRoleArnMessage(roleArn));
  }

  const factory = options.stsClientFactory ?? (await defaultStsClientFactory());
  const client = factory(region);
  try {
    const command = await buildAssumeRoleCommand(roleArn);
    const response = await client.send(command);
    const creds = response?.Credentials;
    if (!creds?.AccessKeyId || !creds.SecretAccessKey) {
      throw new UnframedLayerError('AssumeRole returned no Credentials');
    }
    return {
      accessKeyId: creds.AccessKeyId,
      secretAccessKey: creds.SecretAccessKey,
      ...(creds.SessionToken !== undefined && { sessionToken: creds.SessionToken }),
    };
  } finally {
    client.destroy?.();
  }
}

// A literal layer ARN is code the developer did not write, so it resolves as the workload
// identity, unlike the fromS3 bundle.
async function defaultLambdaClientFactory(
  workload: AwsEmulatorWorkload | undefined
): Promise<(region: string, credentials?: AwsCredentials) => LambdaSendClient> {
  const { LambdaClient } = await import('@aws-sdk/client-lambda');
  return (region, credentials) =>
    new LambdaClient({
      ...workloadClientConfig({ service: 'LAMBDA', workload }),
      region,
      ...(credentials &&
        !deployArtifactsReadEmulator('LAMBDA', workload) && {
          credentials: {
            accessKeyId: credentials.accessKeyId,
            secretAccessKey: credentials.secretAccessKey,
            ...(credentials.sessionToken !== undefined && {
              sessionToken: credentials.sessionToken,
            }),
          },
        }),
    });
}

async function defaultStsClientFactory(): Promise<(region: string) => StsSendClient> {
  const { STSClient } = await import('@aws-sdk/client-sts');
  // sts-audit: ignore: this is a region-only factory whose call chain
  // does not yet receive `--profile` (issue #448's --layer-role-arn flow
  // assumes default-credential-chain access to the layer's account);
  // when --profile threading is extended to layer materialization, this
  // becomes a `buildStsClientConfig({ region, profile })` call.
  return (region) => new STSClient({ ...workloadClientConfig(), region });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function buildGetLayerVersionCommand(layerArn: string, versionNumber: number): Promise<any> {
  const { GetLayerVersionCommand } = await import('@aws-sdk/client-lambda');
  return new GetLayerVersionCommand({ LayerName: layerArn, VersionNumber: versionNumber });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function buildAssumeRoleCommand(roleArn: string): Promise<any> {
  const { AssumeRoleCommand } = await import('@aws-sdk/client-sts');
  return new AssumeRoleCommand({
    RoleArn: roleArn,
    RoleSessionName: `${getEmbedConfig().resourceNamePrefix}-layer-${Date.now()}`,
    DurationSeconds: 3600,
  });
}

async function downloadPresignedZip(
  presignedUrl: string,
  options: MaterializeLayerOptions
): Promise<Uint8Array> {
  if (options.fetchZip) return options.fetchZip(presignedUrl);
  // Not global `fetch`: the download must work behind proxy-only egress.
  const response = await proxyAwareFetch(presignedUrl);
  if (!response.ok) {
    throw new Error(
      // The presigned host chooses `statusText`, so flatten it.
      `HTTP ${response.status} ${flattenToOneLine(response.statusText)} from layer Content.Location URL`
    );
  }
  const buf = await response.arrayBuffer();
  return new Uint8Array(buf);
}

async function unzipBufferToDirectory(zipBytes: Uint8Array, destDir: string): Promise<void> {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const eocdSig = 0x06054b50;
  const maxComment = 0xffff;
  const minScan = Math.max(0, zipBytes.byteLength - maxComment - 22);
  let eocdOffset = -1;
  for (let i = zipBytes.byteLength - 22; i >= minScan; i--) {
    if (view.getUint32(i, true) === eocdSig) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Not a ZIP file (no End of Central Directory record found)');
  }
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  const destAbsolute = resolve(destDir);
  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;
  let parsed = 0;
  while (cursor < cdEnd && parsed < totalEntries) {
    if (view.getUint32(cursor, true) !== 0x02014b50) {
      throw new Error(`Corrupt ZIP: missing Central Directory header at offset ${cursor}`);
    }
    const compressionMethod = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const fileNameLength = view.getUint16(cursor + 28, true);
    const extraFieldLength = view.getUint16(cursor + 30, true);
    const fileCommentLength = view.getUint16(cursor + 32, true);
    const externalAttrs = view.getUint32(cursor + 38, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);
    const fileName = new TextDecoder('utf-8').decode(
      zipBytes.subarray(cursor + 46, cursor + 46 + fileNameLength)
    );
    cursor += 46 + fileNameLength + extraFieldLength + fileCommentLength;
    parsed++;

    const normalized = normalize(fileName);
    const targetPath = resolve(destAbsolute, normalized);
    if (!targetPath.startsWith(destAbsolute + (destAbsolute.endsWith('/') ? '' : '/'))) {
      throw new Error(
        `Refusing to extract entry ${displayUntrustedValue(fileName)} — path escapes the destination directory`
      );
    }
    const unixMode = (externalAttrs >>> 16) & 0xffff;
    if ((unixMode & 0xf000) === 0xa000) {
      throw new Error(
        `Refusing to extract symlink entry ${displayUntrustedValue(fileName)} from layer ZIP (security)`
      );
    }

    if (fileName.endsWith('/')) {
      await mkdir(targetPath, { recursive: true });
      continue;
    }
    await mkdir(dirname(targetPath), { recursive: true });

    if (view.getUint32(localHeaderOffset, true) !== 0x04034b50) {
      throw new Error(
        `Corrupt ZIP: missing Local File Header for ${displayUntrustedValue(fileName)}`
      );
    }
    const lfhFileNameLength = view.getUint16(localHeaderOffset + 26, true);
    const lfhExtraFieldLength = view.getUint16(localHeaderOffset + 28, true);
    const dataOffset = localHeaderOffset + 30 + lfhFileNameLength + lfhExtraFieldLength;
    const compressedData = zipBytes.subarray(dataOffset, dataOffset + compressedSize);

    let payload: Uint8Array;
    if (compressionMethod === 0) {
      payload = compressedData;
    } else if (compressionMethod === 8) {
      payload = await inflateRaw(compressedData);
    } else {
      throw new Error(
        `Unsupported ZIP compression method ${compressionMethod} for entry ${displayUntrustedValue(fileName)} (only STORE and DEFLATE supported)`
      );
    }
    if (payload.length !== uncompressedSize && compressionMethod !== 0) {
      throw new Error(
        `ZIP entry ${displayUntrustedValue(fileName)}: inflate produced ${payload.length} bytes, expected ${uncompressedSize}`
      );
    }
    await pipeline(Readable.from(payload), createWriteStream(targetPath));
  }
}

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const { inflateRaw: inflate } = await import('node:zlib');
  return new Promise((resolveP, rejectP) => {
    inflate(data, (err, out) => {
      if (err) rejectP(err);
      else resolveP(out);
    });
  });
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function looksLikeAccessDenied(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const name = (err as { name?: string }).name ?? '';
  const code = (err as { Code?: string }).Code ?? '';
  const message = err.message ?? '';
  return (
    name === 'AccessDeniedException' ||
    code === 'AccessDeniedException' ||
    /access denied/i.test(message) ||
    /not authorized/i.test(message)
  );
}

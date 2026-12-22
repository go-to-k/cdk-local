import { getEmbedConfig } from './embed-config.js';
import { getLogger } from '../utils/logger.js';
import { workloadClientConfig } from '../utils/workload-identity.js';
import { isAwsServiceRoutedToEmulator } from '../utils/aws-proxy.js';
import { describeAwsFailureForWarn } from './credential-error.js';
import { displayUntrustedValue } from '../utils/assembly-path.js';
import {
  contentTypeForKey,
  resolveErrorResponseCandidates,
  uriToKey,
  type ResolvedCustomErrorResponse,
  type StaticOriginResult,
} from './cloudfront-static-origin.js';

export interface S3OriginCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export type S3FetchResult =
  | { kind: 'found'; body: Buffer }
  | { kind: 'not-found' }
  | { kind: 'denied' }
  | { kind: 'error'; message: string };

export type S3ObjectFetcher = (key: string) => Promise<S3FetchResult>;

export interface S3OriginReaderOptions {
  region?: string;
  credentials?: S3OriginCredentials;
  cache?: boolean;
  fetchObject?: S3ObjectFetcher;
}

export interface S3OriginReader {
  (input: {
    uri: string;
    defaultRootObject?: string;
    customErrorResponses?: readonly ResolvedCustomErrorResponse[];
  }): Promise<StaticOriginResult>;
  close(): Promise<void>;
  clearCache(): void;
}

export function createS3OriginReader(
  bucketName: string,
  options: S3OriginReaderOptions = {}
): S3OriginReader {
  const source = options.fetchObject
    ? { fetch: options.fetchObject, close: async (): Promise<void> => undefined }
    : defaultFetchObject(bucketName, options);
  let deniedWarned = false;
  const cache = options.cache ? new Map<string, Buffer>() : undefined;

  const fetchObject: S3ObjectFetcher = async (key) => {
    const hit = cache?.get(key);
    if (hit) return { kind: 'found', body: hit };
    const result = await source.fetch(key);
    if (result.kind === 'found') cache?.set(key, result.body);
    return result;
  };

  const reader = (async (input: {
    uri: string;
    defaultRootObject?: string;
    customErrorResponses?: readonly ResolvedCustomErrorResponse[];
  }): Promise<StaticOriginResult> => {
    const key = uriToKey(input.uri, input.defaultRootObject);
    if (key !== '') {
      const direct = await fetchObject(key);
      if (direct.kind === 'found') {
        return {
          statusCode: 200,
          headers: { 'content-type': contentTypeForKey(key) },
          body: direct.body,
        };
      }
      if (direct.kind === 'denied' && !deniedWarned) {
        deniedWarned = true;
        getLogger().warn(
          // key is request-derived and URL-decoded, so it can hold newlines: render it
          // display-safe to stop log forging.
          `S3 denied reading ${displayUntrustedValue(key)} from bucket ${displayUntrustedValue(bucketName)}. If this is an OAC-locked / private ` +
            `bucket your credentials cannot read, point the origin at a local directory with ` +
            `--origin <originId>=<dir> (or use credentials with s3:GetObject on the bucket). ` +
            `${getEmbedConfig().cliName} start-cloudfront reads the origin from real S3.`
        );
      }
      if (direct.kind === 'error') {
        getLogger().warn(
          `S3 read of ${displayUntrustedValue(key)} from bucket ${displayUntrustedValue(bucketName)} failed: ${direct.message}`
        );
      }
    }

    for (const candidate of resolveErrorResponseCandidates(input.customErrorResponses)) {
      const page = await fetchObject(candidate.errorKey);
      if (page.kind === 'found') {
        return {
          statusCode: candidate.responseCode,
          headers: { 'content-type': contentTypeForKey(candidate.errorKey) },
          body: page.body,
        };
      }
      if (page.kind === 'denied' || page.kind === 'error') {
        getLogger().warn(
          `S3 could not read custom-error page ${displayUntrustedValue(candidate.errorKey)} from bucket ${displayUntrustedValue(bucketName)} ` +
            `(${page.kind}); falling through.`
        );
      }
    }

    return {
      statusCode: 404,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      body: Buffer.from(`Not found: ${input.uri}\n`),
    };
  }) as unknown as S3OriginReader;

  reader.close = source.close;
  reader.clearCache = (): void => cache?.clear();
  return reader;
}

interface S3Access {
  client: { send(command: unknown): Promise<unknown>; destroy(): void };
  GetObjectCommand: new (input: { Bucket: string; Key: string }) => unknown;
}

function defaultFetchObject(
  bucketName: string,
  options: S3OriginReaderOptions
): { fetch: S3ObjectFetcher; close: () => Promise<void> } {
  let init: Promise<S3Access> | null = null;
  const getAccess = (): Promise<S3Access> => {
    if (!init) {
      init = (async () => {
        const { S3Client, GetObjectCommand } = await import('@aws-sdk/client-s3');
        const client = new S3Client({
          ...workloadClientConfig({ service: 'S3' }),
          ...(options.region && { region: options.region }),
          // Under AWS Emulator the emulator's keys are the only identity.
          ...(options.credentials &&
            !isAwsServiceRoutedToEmulator('S3') && {
              credentials: {
                accessKeyId: options.credentials.accessKeyId,
                secretAccessKey: options.credentials.secretAccessKey,
                ...(options.credentials.sessionToken && {
                  sessionToken: options.credentials.sessionToken,
                }),
              },
            }),
        });
        return {
          client: client as unknown as S3Access['client'],
          GetObjectCommand: GetObjectCommand as unknown as S3Access['GetObjectCommand'],
        };
      })();
    }
    return init;
  };

  const fetch: S3ObjectFetcher = async (key) => {
    try {
      const { client, GetObjectCommand } = await getAccess();
      const res = (await client.send(new GetObjectCommand({ Bucket: bucketName, Key: key }))) as {
        Body?: { transformToByteArray(): Promise<Uint8Array> };
      };
      if (!res.Body) return { kind: 'not-found' };
      const bytes = await res.Body.transformToByteArray();
      return { kind: 'found', body: Buffer.from(bytes) };
    } catch (err) {
      return classifyS3Error(err);
    }
  };

  const close = async (): Promise<void> => {
    if (!init) return;
    try {
      (await init).client.destroy();
    } catch {
      /** best-effort */
    }
  };

  return { fetch, close };
}

export function classifyS3Error(err: unknown): S3FetchResult {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } } | undefined;
  const status = e?.$metadata?.httpStatusCode;
  const name = e?.name;
  if (status === 404 || name === 'NoSuchKey' || name === 'NotFound') return { kind: 'not-found' };
  if (status === 403 || name === 'AccessDenied' || name === 'Forbidden') return { kind: 'denied' };
  return { kind: 'error', message: describeAwsFailureForWarn(err, 'S3 GetObject') };
}

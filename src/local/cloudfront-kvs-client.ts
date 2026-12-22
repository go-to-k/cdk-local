// cloudfront-keyvaluestore needs SigV4A, which the AWS SDK does not bundle: this import registers
// the signer.
import '@aws-sdk/signature-v4a';
import { CloudFrontClient, paginateListKeyValueStores } from '@aws-sdk/client-cloudfront';
import {
  CloudFrontKeyValueStoreClient,
  GetKeyCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-cloudfront-keyvaluestore';
import { getLogger } from '../utils/logger.js';
import { workloadClientConfig } from '../utils/workload-identity.js';
import { isAwsServiceRoutedToEmulator } from '../utils/aws-proxy.js';
import {
  describeAwsFailureForWarn,
  flattenToOneLine,
  stringifyThrown,
} from './credential-error.js';
import type { KvsDataSource } from './cloudfront-kvs.js';
import { displayIdent } from '../utils/ident-display.js';

export interface KvsClientCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export interface CreateDeployedKvsDataSourceOptions {
  kvsArn: string;
  kvsId?: string;
  region?: string;
  credentials?: KvsClientCredentials;
}

export function createDeployedKvsDataSource(
  options: CreateDeployedKvsDataSourceOptions
): KvsDataSource {
  const client = new CloudFrontKeyValueStoreClient({
    ...workloadClientConfig({ service: 'CLOUDFRONT_KEYVALUESTORE' }),
    region: options.region ?? 'us-east-1',
    // Under AWS Emulator the emulator's keys are the only identity.
    ...(options.credentials !== undefined &&
      !isAwsServiceRoutedToEmulator('CLOUDFRONT_KEYVALUESTORE') && {
        credentials: options.credentials,
      }),
  });
  return {
    label: `deployed:${options.kvsArn}`,
    ...(options.kvsId !== undefined && { kvsId: options.kvsId }),
    async getValue(key: string): Promise<string | undefined> {
      try {
        const out = await client.send(new GetKeyCommand({ KvsARN: options.kvsArn, Key: key }));
        return out.Value;
      } catch (err) {
        if (isKeyNotFound(err)) return undefined;
        throw new Error(
          // kvsArn is wire-derived and this error reaches a default-level log: keep it flattened
          // to one line.
          `cf.kvs().get(${displayIdent(key)}) against ${flattenToOneLine(options.kvsArn)} failed: ${describeAwsFailureForWarn(
            err,
            'CloudFront KeyValueStore GetKey'
          )}`
        );
      }
    },
  };
}

/** The CloudFormation physical id of a KeyValueStore is its name, not the ARN that GetKey needs. */
export async function resolveDeployedKvsArnByName(
  name: string,
  options: { region?: string; credentials?: KvsClientCredentials } = {}
): Promise<{ arn: string; id?: string } | undefined> {
  const client = new CloudFrontClient({
    ...workloadClientConfig({ service: 'CLOUDFRONT' }),
    region: options.region ?? 'us-east-1',
    ...(options.credentials !== undefined &&
      !isAwsServiceRoutedToEmulator('CLOUDFRONT') && { credentials: options.credentials }),
  });
  try {
    for await (const page of paginateListKeyValueStores({ client }, {})) {
      for (const item of page.KeyValueStoreList?.Items ?? []) {
        if (item.Name === name && item.ARN) {
          return { arn: item.ARN, ...(item.Id !== undefined && { id: item.Id }) };
        }
      }
    }
  } catch (err) {
    getLogger().debug(
      `ListKeyValueStores lookup for ${displayIdent(name)} failed: ${flattenToOneLine(stringifyThrown(err))}`
    );
  }
  return undefined;
}

function isKeyNotFound(err: unknown): boolean {
  if (err instanceof ResourceNotFoundException) return true;
  if (err && typeof err === 'object') {
    const name = (err as { name?: unknown }).name;
    if (name === 'ResourceNotFoundException') return true;
    const status = (err as { $metadata?: { httpStatusCode?: unknown } }).$metadata?.httpStatusCode;
    if (status === 404) return true;
  }
  return false;
}

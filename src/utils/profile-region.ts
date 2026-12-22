import { STSClient } from '@aws-sdk/client-sts';
import { firstUsableRegion } from '../local/dynamic-reference-resolver.js';
import { ambientDefaultRegion, namedEnvAwsRegion } from './ambient-default-region.js';
import { buildStsClientConfig } from './profile-resolver.js';

export async function resolveContainerRegion(sources: {
  region?: string | undefined;
  stackRegion?: string | undefined;
  stateRegion?: string | undefined;
  profile?: string | undefined;
}): Promise<string | undefined> {
  const named = firstUsableRegion(
    sources.region,
    namedEnvAwsRegion(),
    process.env['AWS_DEFAULT_REGION'],
    sources.stackRegion,
    sources.stateRegion,
    ambientDefaultRegion()
  );
  if (named) return named.toLowerCase();
  const fromProfile = firstUsableRegion(await resolveSdkDefaultRegion(sources.profile));
  return fromProfile?.toLowerCase();
}

/**
 * Set both: boto3 reads AWS_DEFAULT_REGION, which a forwarded host value could otherwise
 * contradict.
 */
export function setContainerRegion(env: Record<string, string>, region: string | undefined): void {
  if (!region) return;
  env['AWS_REGION'] = region;
  env['AWS_DEFAULT_REGION'] = region;
}

async function resolveSdkDefaultRegion(profile: string | undefined): Promise<string | undefined> {
  const sts = new STSClient(buildStsClientConfig({ profile }));
  try {
    const regionProvider = sts.config.region;
    const resolved = typeof regionProvider === 'function' ? await regionProvider() : regionProvider;
    return typeof resolved === 'string' && resolved.length > 0 ? resolved : undefined;
  } catch {
    return undefined;
  } finally {
    sts.destroy();
  }
}

export async function resolveProfileRegion(
  profile: string | undefined
): Promise<string | undefined> {
  if (profile === undefined || profile === '') return undefined;
  return resolveSdkDefaultRegion(profile);
}

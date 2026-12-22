import { workloadClientConfig } from '../utils/workload-identity.js';
import { isAwsServiceRoutedToEmulator } from '../utils/aws-proxy.js';
import { describeS3OriginDomain } from './cloudfront-resolver.js';

export interface CloudFrontClientCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export interface ResolveDeployedOriginBucketOptions {
  distributionId: string;
  originId: string;
  credentials?: CloudFrontClientCredentials;
  getOrigins?: (distributionId: string) => Promise<Array<{ Id?: string; DomainName?: string }>>;
}

export async function resolveDeployedOriginBucket(
  options: ResolveDeployedOriginBucketOptions
): Promise<string | undefined> {
  try {
    const origins = await (options.getOrigins
      ? options.getOrigins(options.distributionId)
      : defaultGetOrigins(options));
    const origin = origins.find((o) => o.Id === options.originId);
    if (!origin || typeof origin.DomainName !== 'string') return undefined;
    return describeS3OriginDomain(origin.DomainName).bucketName;
  } catch {
    return undefined;
  }
}

async function defaultGetOrigins(
  options: ResolveDeployedOriginBucketOptions
): Promise<Array<{ Id?: string; DomainName?: string }>> {
  const { CloudFrontClient, GetDistributionConfigCommand } =
    await import('@aws-sdk/client-cloudfront');
  const client = new CloudFrontClient({
    ...workloadClientConfig({ service: 'CLOUDFRONT' }),
    region: 'us-east-1',
    // Under AWS Emulator the emulator's keys are the only identity.
    ...(options.credentials &&
      !isAwsServiceRoutedToEmulator('CLOUDFRONT') && {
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
    const res = await client.send(new GetDistributionConfigCommand({ Id: options.distributionId }));
    return (res.DistributionConfig?.Origins?.Items ?? []) as Array<{
      Id?: string;
      DomainName?: string;
    }>;
  } finally {
    client.destroy();
  }
}

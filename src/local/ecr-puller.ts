import { ECRClient, GetAuthorizationTokenCommand } from '@aws-sdk/client-ecr';
import { AssumeRoleCommand, GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import {
  formatDockerLoginError,
  runDockerForeground,
  runDockerStreaming,
} from '../utils/docker-cmd.js';
import { dockerImageOperand } from '../utils/docker-image-operand.js';
import { displayIdent } from '../utils/ident-display.js';
import { LocalInvokeBuildError } from '../utils/error-handler.js';
import { getLogger } from '../utils/logger.js';
import { displayUntrustedValue } from '../utils/assembly-path.js';
import {
  awsEmulatorRealServices,
  deployArtifactClientConfig,
  deployArtifactsReadEmulator,
  type AwsEmulatorWorkload,
} from '../utils/aws-proxy.js';
import { workloadStsClientConfig } from '../utils/workload-identity.js';
import { buildStsClientConfig } from '../utils/profile-resolver.js';
import { dockerRegistryEnv } from '../utils/docker-registry-config.js';
import { getEmbedConfig } from './embed-config.js';
import { describeAwsFailureForWarn, flattenToOneLine } from './credential-error.js';
import { isIamRoleArn, refusedRoleArnMessage } from '../utils/role-arn.js';
import { canonicalizeImageUriHost, parseEcrRegistryHost } from './ecr-uri.js';

export interface ParsedEcrUri {
  accountId: string;
  region: string;
  repository: string;
  tag: string;
  /**
   * Every docker-facing use must use this spelling (lower-cased host): docker keys credentials on
   * the hostname verbatim.
   */
  canonicalUri: string;
  registryHost: string;
}

export function parseEcrUri(imageUri: string): ParsedEcrUri | undefined {
  const host = parseEcrRegistryHost(imageUri);
  if (!host) return undefined;
  const canonicalUri = canonicalizeImageUriHost(imageUri);
  const m = /^([^:]+):(.+)$/.exec(canonicalUri.slice(canonicalUri.indexOf('/') + 1));
  if (!m) return undefined;
  return {
    accountId: host.accountId,
    region: host.region,
    repository: m[1]!,
    tag: m[2]!,
    canonicalUri,
    registryHost: host.registryHost,
  };
}

export interface EcrPullOptions {
  skipPull: boolean;
  region?: string;
  ecrRoleArn?: string;
  profile?: string;
  workload?: AwsEmulatorWorkload;
  platform?: string;
}

const ECR_SERVICE_ID = 'ECR';

interface TempCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  expiration?: Date;
}

/** Key by profile, role ARN and caller region, so no identity reuses another's credentials. */
const ASSUMED_ROLE_CACHE = new Map<string, TempCredentials>();

const CALLER_IDENTITY_CACHE = new Map<string, string>();

const STS_CREDENTIAL_SAFETY_MARGIN_MS = 5 * 60 * 1000;

/** @internal */
export function __resetStsCachesForTesting(): void {
  ASSUMED_ROLE_CACHE.clear();
  CALLER_IDENTITY_CACHE.clear();
}

function isCredentialFresh(creds: TempCredentials): boolean {
  if (!creds.expiration) {
    return false;
  }
  return creds.expiration.getTime() - Date.now() > STS_CREDENTIAL_SAFETY_MARGIN_MS;
}

function workloadSubject(workload: AwsEmulatorWorkload | undefined): string | undefined {
  if (workload?.containerName) return `Container ${displayIdent(workload.containerName)}`;
  if (workload?.logicalId) return `Resource ${displayIdent(workload.logicalId)}`;
  return undefined;
}

export async function pullEcrImage(imageUri: string, options: EcrPullOptions): Promise<string> {
  const logger = getLogger().child('ecr-puller');

  const parsed = parseEcrUri(imageUri);
  if (!parsed) {
    throw new LocalInvokeBuildError(
      `Image URI ${displayUntrustedValue(imageUri)} is not an ECR URI. ` +
        `${getEmbedConfig().cliName} invoke v1 only authenticates against ECR for the deployed-image fallback path.`
    );
  }

  const subject = workloadSubject(options.workload);
  const canonicalUri = dockerImageOperand(parsed.canonicalUri, subject);

  const callerRegion =
    options.region ?? process.env['AWS_REGION'] ?? process.env['AWS_DEFAULT_REGION'];

  if (options.skipPull) {
    logger.info(`Skipping ECR pull (--no-pull). Verifying ${canonicalUri} is in local cache...`);
    await verifyImageInLocalCache(canonicalUri);
    return canonicalUri;
  }

  // ECR URIs always name the real registry, so under --aws-emulator refuse before any AWS call or
  // docker spawn unless "real-aws" names ECR.
  if (deployArtifactsReadEmulator(ECR_SERVICE_ID, options.workload)) {
    throw new LocalInvokeBuildError(
      `--aws-emulator: image ${displayUntrustedValue(canonicalUri)} is in a real ECR registry, and ECR is ` +
        'not excepted to real AWS for this workload, so it is not pulled (AWS Emulator serves no registry ' +
        'docker can pull from). To pull it from real ECR with your real identity, except ECR for the ' +
        'workload in the --env-vars file ("AWS_ENDPOINT_URL_ECR": "real-aws", under "Parameters" or the ' +
        "workload's own section); or pull the image yourself and pass --no-pull."
    );
  }

  const callerIdentityKey = `${options.profile ?? '_noprofile'}|${callerRegion ?? '_unset'}`;
  let callerAccount = CALLER_IDENTITY_CACHE.get(callerIdentityKey);
  if (callerAccount === undefined) {
    const sts = new STSClient(
      buildStsClientConfig({ region: callerRegion, profile: options.profile })
    );
    try {
      const identity = await sts.send(new GetCallerIdentityCommand({}));
      if (!identity.Account) {
        throw new LocalInvokeBuildError(
          'STS GetCallerIdentity returned no Account. Verify your AWS credentials.'
        );
      }
      callerAccount = identity.Account;
      CALLER_IDENTITY_CACHE.set(callerIdentityKey, callerAccount);
    } catch (err) {
      if (err instanceof LocalInvokeBuildError) throw err;
      throw new LocalInvokeBuildError(
        `STS GetCallerIdentity failed while preparing the ECR pull: ${describeAwsFailureForWarn(
          err,
          'STS GetCallerIdentity (ECR pull)'
        )}. Verify your AWS credentials.`
      );
    } finally {
      sts.destroy();
    }
  }

  const crossAccount = callerAccount !== parsed.accountId;
  const crossRegion = callerRegion !== undefined && callerRegion !== parsed.region;

  let assumed: TempCredentials | undefined;
  if (awsEmulatorRealServices(options.workload) !== undefined) {
    logger.info(
      `ECR is excepted to real AWS ("real-aws" on AWS_ENDPOINT_URL_ECR): pulling ${displayUntrustedValue(canonicalUri)} from real ECR ` +
        'with your real credentials.'
    );
  }
  if (options.ecrRoleArn) {
    const cacheKey = `${options.profile ?? '_noprofile'}|${options.ecrRoleArn}|${callerRegion ?? '_unset'}`;
    const cached = ASSUMED_ROLE_CACHE.get(cacheKey);
    if (cached && isCredentialFresh(cached)) {
      assumed = cached;
      logger.debug(`Reusing cached AssumeRole credentials for ${options.ecrRoleArn}`);
    } else {
      assumed = await assumeRoleForEcr(options.ecrRoleArn, callerRegion, options.profile, logger);
      ASSUMED_ROLE_CACHE.set(cacheKey, assumed);
      logger.info(
        `Assumed role ${options.ecrRoleArn} for ECR pull (account=${parsed.accountId}, region=${parsed.region})`
      );
    }
  } else if (crossAccount) {
    logger.info(
      `Cross-account ECR pull: image account ${parsed.accountId} != caller ${callerAccount}. ` +
        "Using the caller's credentials; pass --ecr-role-arn <arn> if AWS rejects with AccessDenied."
    );
  }

  if (crossRegion) {
    logger.info(
      `Cross-region ECR pull: image region ${parsed.region} != caller ${callerRegion ?? '(unset)'}. ` +
        'Authenticating against the image region directly.'
    );
  }

  const ecr = new ECRClient({
    ...deployArtifactClientConfig({
      service: 'ECR',
      profile: options.profile,
      workload: options.workload,
    }),
    region: parsed.region,
    ...(assumed ? { credentials: assumed } : options.profile ? { profile: options.profile } : {}),
  });
  // Host docker config on purpose: the default `runDocker*` env would withhold its credentials.
  const dockerEnv = dockerRegistryEnv(options.workload);
  try {
    await ecrLogin(ecr, dockerEnv, {
      accountId: parsed.accountId,
      region: parsed.region,
      registryHost: parsed.registryHost,
    });
  } finally {
    ecr.destroy();
  }

  logger.info(`Pulling ${canonicalUri}...`);
  const pullArgs = [
    'pull',
    ...(options.platform ? ['--platform', options.platform] : []),
    dockerImageOperand(canonicalUri, subject),
  ];
  try {
    await runDockerForeground(pullArgs, { env: dockerEnv });
  } catch (err) {
    const e = err as Error;
    throw new LocalInvokeBuildError(`docker pull ${canonicalUri} failed: ${e.message}`);
  }

  return canonicalUri;
}

async function assumeRoleForEcr(
  roleArn: string,
  callerRegion: string | undefined,
  profile: string | undefined,
  logger: ReturnType<ReturnType<typeof getLogger>['child']>
): Promise<TempCredentials> {
  if (!isIamRoleArn(roleArn)) {
    throw new LocalInvokeBuildError(refusedRoleArnMessage(roleArn));
  }

  logger.debug(`Assuming role ${roleArn} for ECR pull...`);
  // Deliberately signed by the workload identity, unlike GetCallerIdentity and the ECR client.
  const sts = new STSClient(workloadStsClientConfig({ region: callerRegion, profile }));
  try {
    const response = await sts.send(
      new AssumeRoleCommand({
        RoleArn: roleArn,
        RoleSessionName: `${getEmbedConfig().resourceNamePrefix}-ecr-${Date.now()}`,
        DurationSeconds: 3600,
      })
    );
    const creds = response.Credentials;
    if (!creds || !creds.AccessKeyId || !creds.SecretAccessKey || !creds.SessionToken) {
      throw new LocalInvokeBuildError(
        `AssumeRole(${roleArn}) returned no usable credentials. Verify the role's trust policy allows your identity to assume it.`
      );
    }
    return {
      accessKeyId: creds.AccessKeyId,
      secretAccessKey: creds.SecretAccessKey,
      sessionToken: creds.SessionToken,
      ...(creds.Expiration && { expiration: creds.Expiration }),
    };
  } catch (err) {
    if (err instanceof LocalInvokeBuildError) throw err;
    const reason = describeAwsFailureForWarn(err, 'STS AssumeRole (ECR pull)');
    throw new LocalInvokeBuildError(
      `Failed to assume role ${flattenToOneLine(roleArn)} for ECR pull: ${reason}. ` +
        "Verify the role exists and its trust policy permits the caller's identity to assume it."
    );
  } finally {
    sts.destroy();
  }
}

/**
 * Log in to the pull host, not `proxyEndpoint` (the caller's plain default registry); password
 * only via --password-stdin.
 */
async function ecrLogin(
  client: ECRClient,
  dockerEnv: Record<string, string | undefined>,
  target: { accountId: string; region: string; registryHost: string }
): Promise<void> {
  const { accountId, region, registryHost } = target;
  const logger = getLogger().child('ecr-puller');
  logger.debug(`ECR login (account=${accountId}, region=${region}, host=${registryHost})`);

  const response = await client
    .send(new GetAuthorizationTokenCommand({}))
    .catch((err: unknown): never => {
      throw new LocalInvokeBuildError(
        `ECR GetAuthorizationToken failed (account=${accountId}, region=${region}): ${describeAwsFailureForWarn(
          err,
          'ECR GetAuthorizationToken'
        )}. Verify the credentials can call ecr:GetAuthorizationToken.`
      );
    });
  const authData = response.authorizationData?.[0];
  if (!authData?.authorizationToken) {
    throw new LocalInvokeBuildError('Failed to get ECR authorization token');
  }

  const token = Buffer.from(authData.authorizationToken, 'base64').toString();
  const [username, password] = token.split(':');
  if (!username || password === undefined) {
    throw new LocalInvokeBuildError(
      'ECR authorization token has unexpected shape (missing username/password)'
    );
  }
  const endpoint = `https://${registryHost}`;

  try {
    await runDockerStreaming(['login', '--username', username, '--password-stdin', endpoint], {
      input: password,
      env: dockerEnv,
    });
  } catch (err) {
    const e = err as { stderr?: string; message?: string };
    throw new LocalInvokeBuildError(
      `ECR login failed: ${formatDockerLoginError(e.stderr || e.message || String(err), endpoint)}`
    );
  }
}

async function verifyImageInLocalCache(imageUri: string): Promise<void> {
  const args = ['image', 'inspect', dockerImageOperand(imageUri)];
  try {
    await runDockerStreaming(args);
  } catch {
    throw new LocalInvokeBuildError(
      `Image ${displayUntrustedValue(imageUri)} is not in the local docker cache and --no-pull was set. ` +
        `Either remove --no-pull (${getEmbedConfig().productName} will pull from ECR) or pre-pull the image manually with \`docker pull\`.`
    );
  }
}

export async function isImageInLocalCache(imageRef: string): Promise<boolean> {
  const args = ['image', 'inspect', dockerImageOperand(imageRef)];
  try {
    await runDockerStreaming(args);
    return true;
  } catch {
    return false;
  }
}

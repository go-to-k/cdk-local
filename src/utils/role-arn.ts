import { STSClient, AssumeRoleCommand, GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import type { AssumeRoleCommandOutput } from '@aws-sdk/client-sts';
import { getLogger } from './logger.js';
import { getEmbedConfig } from '../local/embed-config.js';
import { buildStsClientConfig } from './profile-resolver.js';
import { describeAwsFailureForWarn, flattenToOneLine } from '../local/credential-error.js';
import {
  SECOND_ASSUME_MESSAGE,
  workloadStsClientConfig,
  accountLookupStsClientConfig,
  assumedRoleRecorded,
  readEnvCallerCredentials,
  recordAssumedRole,
} from './workload-identity.js';
import { emulateRoleAfterDeniedAssume } from './role-permission-emulation.js';
import {
  getActiveWorkloadAwsWiring,
  keepEmulatorIssuedCredentials,
} from '../local/workload-aws-wiring.js';
import { getAwsEmulatorServiceRouting } from './aws-proxy.js';

export const IAM_ROLE_ARN_MAX_LENGTH = 2048;

const IAM_ROLE_ARN_PATTERN = /^arn:[A-Za-z0-9-]+:iam::[0-9]+:role\/[!-~]+$/;

export function isIamRoleArn(value: string): boolean;
export function isIamRoleArn(value: unknown): value is string;
export function isIamRoleArn(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  if (value.length > IAM_ROLE_ARN_MAX_LENGTH) return false;
  return IAM_ROLE_ARN_PATTERN.test(value);
}

const REJECTED_ARN_PREVIEW_MAX = 128;

export function describeRejectedRoleArn(value: unknown): string {
  if (typeof value !== 'string') return `a non-string ${typeof value} value`;
  // oxlint-disable-next-line typescript/no-misused-spread
  const points = [...flattenToOneLine(value)];
  const preview =
    points.length <= REJECTED_ARN_PREVIEW_MAX
      ? points.join('')
      : `${points.slice(0, REJECTED_ARN_PREVIEW_MAX).join('')}...`;
  return `"${preview}" (${points.length} characters)`;
}

export function refusedRoleArnMessage(value: unknown): string {
  return (
    `AssumeRole refused: the role ARN is not a well-formed IAM role ARN ` +
    `(expected arn:<partition>:iam::<account>:role/<name>, at most ` +
    `${IAM_ROLE_ARN_MAX_LENGTH} characters): ${describeRejectedRoleArn(value)}. ` +
    `Nothing was sent to STS.`
  );
}

/**
 * message is for unguarded callers; detail is already policy-rendered, so print it verbatim and
 * never re-render it.
 */
export class AssumeRoleFailure extends Error {
  readonly detail: string;

  constructor(message: string, detail: string) {
    super(message);
    this.name = 'AssumeRoleFailure';
    this.detail = detail;
    Object.setPrototypeOf(this, AssumeRoleFailure.prototype);
  }
}

export interface AssumedRoleCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
}

interface CallerIdentity {
  account: string;
  partition: string;
}

const callerIdentities = new Map<string, Promise<CallerIdentity | undefined>>();

function callerIdentity(
  key: string,
  makeClient: () => STSClient
): Promise<CallerIdentity | undefined> {
  let pending = callerIdentities.get(key);
  if (!pending) {
    pending = (async () => {
      const sts = makeClient();
      try {
        const id = await sts.send(new GetCallerIdentityCommand({}));
        const partition = /^arn:([^:]+):/.exec(id.Arn ?? '')?.[1];
        return id.Account && partition ? { account: id.Account, partition } : undefined;
      } catch {
        return undefined;
      } finally {
        sts.destroy();
      }
    })();
    callerIdentities.set(key, pending);
  }
  return pending;
}

export function resetCallerIdentitiesForTest(): void {
  callerIdentities.clear();
}

export async function mixedModeRoleRefusal(
  roleArn: string,
  region: string | undefined,
  profile: string | undefined
): Promise<string | undefined> {
  if (getActiveWorkloadAwsWiring()?.mixed === undefined) return undefined;
  const parsed = /^arn:([^:]+):iam::(\d{12}):role\//.exec(roleArn);
  if (!parsed) return undefined;
  const [, partition, account] = parsed;
  const real = await callerIdentity(
    `real\0${region ?? ''}\0${profile ?? ''}`,
    () => new STSClient(workloadStsClientConfig({ region, profile }))
  );
  if (!real || (account === real.account && partition === real.partition)) return undefined;
  if (partition !== real.partition) {
    return (
      `the role is in partition ${partition}, not the real AWS caller's (${real.partition}), so it was resolved ` +
      'from the AWS Emulator copy of the stack. Pass the real role ARN: --assume-role <arn>'
    );
  }
  if (!getAwsEmulatorServiceRouting()) return undefined;
  const emulator = await callerIdentity(
    `emulator\0${region ?? ''}`,
    () => new STSClient(accountLookupStsClientConfig({ region, emulatorAccount: true }))
  );
  if (emulator && emulator.account === account && emulator.account !== real.account) {
    return (
      "the role is in AWS Emulator's account, not the real AWS caller's, so it was resolved from the AWS Emulator " +
      'copy of the stack or its account. Pass the real role ARN: --assume-role <arn>'
    );
  }
  return undefined;
}

export async function assumeRoleCredentials(opts: {
  roleArn: string;
  region: string | undefined;
  profile: string | undefined;
  sessionNameSuffix: string;
  makeError?: (message: string) => Error;
  emulateRoleVia?: string | undefined;
  roleFlag?: string;
}): Promise<AssumedRoleCredentials> {
  // Guard before any client or log line; other AssumeRoleCommand sends are not covered here and
  // must guard themselves.
  if (!isIamRoleArn(opts.roleArn)) {
    const detail = `the role ARN is not well-formed: ${describeRejectedRoleArn(opts.roleArn)}`;
    const message = refusedRoleArnMessage(opts.roleArn);
    throw opts.makeError ? opts.makeError(message) : new AssumeRoleFailure(message, detail);
  }

  const shownArn = flattenToOneLine(opts.roleArn);
  const refusal = await mixedModeRoleRefusal(opts.roleArn, opts.region, opts.profile);
  if (refusal !== undefined) {
    const message = `AssumeRole(${shownArn}) not attempted: ${refusal}`;
    throw opts.makeError ? opts.makeError(message) : new AssumeRoleFailure(message, refusal);
  }

  const sts = new STSClient(
    workloadStsClientConfig({ region: opts.region, profile: opts.profile })
  );
  let response: AssumeRoleCommandOutput | undefined;
  let refused: { err: unknown } | undefined;
  try {
    response = await sts.send(
      new AssumeRoleCommand({
        RoleArn: opts.roleArn,
        RoleSessionName: `${getEmbedConfig().resourceNamePrefix}-${opts.sessionNameSuffix}-${Date.now()}`,
        DurationSeconds: 3600,
      })
    );
  } catch (err) {
    refused = { err };
  } finally {
    sts.destroy();
  }
  if (refused !== undefined) {
    const emulated = await emulateRoleAfterDeniedAssume(refused.err, {
      roleArn: opts.roleArn,
      region: opts.region,
      profile: opts.profile,
      emulateRoleVia: opts.emulateRoleVia,
      flag: opts.roleFlag ?? '--assume-role',
      sessionNameSuffix: opts.sessionNameSuffix,
    });
    if (emulated !== undefined) return keepEmulatorIssuedCredentials(emulated);
    const detail = describeAwsFailureForWarn(refused.err, 'STS AssumeRole');
    const message = `AssumeRole(${shownArn}) failed: ${detail}`;
    throw opts.makeError ? opts.makeError(message) : new AssumeRoleFailure(message, detail);
  }

  const creds = response?.Credentials;
  if (!creds?.AccessKeyId || !creds.SecretAccessKey || !creds.SessionToken) {
    // Keep the message text byte-identical; callers print it directly.
    const message = `AssumeRole(${shownArn}) returned no usable credentials.`;
    const detail = 'the response carried no usable credentials';
    throw opts.makeError ? opts.makeError(message) : new AssumeRoleFailure(message, detail);
  }
  return keepEmulatorIssuedCredentials({
    accessKeyId: creds.AccessKeyId,
    secretAccessKey: creds.SecretAccessKey,
    sessionToken: creds.SessionToken,
  });
}

export async function applyRoleArnIfSet(opts: {
  roleArn: string | undefined;
  region: string | undefined;
  profile: string | undefined;
}): Promise<void> {
  const roleArn = opts.roleArn || process.env[`${getEmbedConfig().envPrefix}_ROLE_ARN`];
  if (!roleArn) return;

  // Only guard for <envPrefix>_ROLE_ARN; check before any logging so a refused value is never
  // printed.
  if (!isIamRoleArn(roleArn)) {
    throw new Error(refusedRoleArnMessage(roleArn));
  }

  // Refuse before the hop: a second assume would snapshot the first role as "the caller".
  if (assumedRoleRecorded() && getEmbedConfig().workloadIdentity === 'caller') {
    throw new Error(SECOND_ASSUME_MESSAGE);
  }

  const logger = getLogger().child('role-arn');
  const shownArn = flattenToOneLine(roleArn);
  logger.debug(`Assuming role ${shownArn}...`);

  const sts = new STSClient(buildStsClientConfig({ region: opts.region, profile: opts.profile }));
  let response: AssumeRoleCommandOutput;
  try {
    response = await sts.send(
      new AssumeRoleCommand({
        RoleArn: roleArn,
        RoleSessionName: `${getEmbedConfig().binaryName}-${Date.now()}`,
        DurationSeconds: 3600,
      })
    );
  } catch (err) {
    throw new Error(
      `AssumeRole(${shownArn}) failed: ${describeAwsFailureForWarn(err, 'STS AssumeRole')}`
    );
  } finally {
    sts.destroy();
  }

  if (!response.Credentials) {
    throw new Error(`AssumeRole returned no credentials for role ${shownArn}`);
  }
  const { AccessKeyId, SecretAccessKey, SessionToken, Expiration } = response.Credentials;
  if (!AccessKeyId || !SecretAccessKey || !SessionToken) {
    throw new Error(`AssumeRole response missing credentials fields for role ${shownArn}`);
  }
  // Snapshot the caller's triple before the overwrite below destroys it.
  if (!assumedRoleRecorded()) {
    recordAssumedRole(readEnvCallerCredentials(), {
      accessKeyId: AccessKeyId,
      secretAccessKey: SecretAccessKey,
      sessionToken: SessionToken,
    });
  }
  process.env['AWS_ACCESS_KEY_ID'] = AccessKeyId;
  process.env['AWS_SECRET_ACCESS_KEY'] = SecretAccessKey;
  process.env['AWS_SESSION_TOKEN'] = SessionToken;
  logger.info(
    `Assumed role ${shownArn} (session expires ${Expiration?.toISOString() ?? 'unknown'})`
  );
}

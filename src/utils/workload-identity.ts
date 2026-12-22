/**
 * The process triple holds the role after an assume; workload inputs must use the pre-assume
 * caller identity in caller mode.
 */

import type { AwsCredentialIdentityProvider } from '@smithy/types';
import { getEmbedConfig } from '../local/embed-config.js';
import {
  awsEndpointOverrideClientConfig,
  buildProxyClientConfig,
  buildProxyRequestHandler,
  getAwsEmulatorServiceRouting,
  isAwsServiceRoutedToEmulator,
} from './aws-proxy.js';
// Import cycle: call these only at run time, never during module evaluation.
import { getActiveWorkloadAwsWiring } from '../local/workload-aws-wiring.js';
import type { AwsEmulatorWorkload, AwsProxyClientConfig } from './aws-proxy.js';
import { getLogger } from './logger.js';

export interface CallerCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

interface AssumedRoleRecord {
  caller: CallerCredentials | undefined;
  role: CallerCredentials | undefined;
}

function copyCredentials(c: CallerCredentials | undefined): CallerCredentials | undefined {
  return c
    ? {
        accessKeyId: c.accessKeyId,
        secretAccessKey: c.secretAccessKey,
        ...(c.sessionToken ? { sessionToken: c.sessionToken } : {}),
      }
    : undefined;
}

let record: AssumedRoleRecord | undefined;
let stripWarned = false;

export const SECOND_ASSUME_MESSAGE =
  'A role was already assumed in this process; refusing to assume a second one. ' +
  'Pass --role-arn once.';

/** Call before overwriting AWS_*; write-once. Copies both triples. */
export function recordAssumedRole(
  caller: CallerCredentials | undefined,
  role?: CallerCredentials
): void {
  if (record !== undefined) throw new Error(SECOND_ASSUME_MESSAGE);
  record = { caller: copyCredentials(caller), role: copyCredentials(role) };
}

export function assumedRoleRecorded(): boolean {
  return record !== undefined;
}

export function readEnvCallerCredentials(
  env: NodeJS.ProcessEnv = process.env
): CallerCredentials | undefined {
  const accessKeyId = env['AWS_ACCESS_KEY_ID'];
  const secretAccessKey = env['AWS_SECRET_ACCESS_KEY'];
  if (!accessKeyId || !secretAccessKey) return undefined;
  const sessionToken = env['AWS_SESSION_TOKEN'];
  return { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) };
}

export function resetWorkloadIdentity(): void {
  record = undefined;
  stripWarned = false;
}

function callerRecord(): AssumedRoleRecord | undefined {
  return getEmbedConfig().workloadIdentity === 'caller' ? record : undefined;
}

const MULTIPLE_CREDENTIAL_SOURCES_WARNING = 'Multiple credential sources detected';

const chainLogger = {
  debug: (): void => {},
  info: (): void => {},
  warn: (...args: unknown[]): void => {
    const text = args.map(String).join(' ');
    if (text.includes(MULTIPLE_CREDENTIAL_SOURCES_WARNING)) return;
    getLogger().warn(text);
  },
  error: (...args: unknown[]): void => {
    getLogger().error(args.map(String).join(' '));
  },
};

/** Naming profile `default` makes the SDK chain skip fromEnv, which now holds the role. */
function callerChainWithoutEnv(proxied: boolean): AwsCredentialIdentityProvider {
  let chain: Promise<AwsCredentialIdentityProvider> | undefined;
  return async (identityProperties) => {
    chain ??= (async () => {
      const { defaultProvider } = await import('@aws-sdk/credential-provider-node');
      return defaultProvider({
        profile: 'default',
        logger: chainLogger,
        ...(proxied ? { clientConfig: { requestHandler: buildProxyRequestHandler() } } : {}),
      });
    })().catch((err: unknown) => {
      chain = undefined;
      throw err;
    });
    return (await chain)(identityProperties);
  };
}

export function workloadClientConfig(
  opts: {
    profile?: string | undefined;
    service?: string | undefined;
    workload?: AwsEmulatorWorkload | undefined;
  } = {}
): AwsProxyClientConfig {
  const base = buildProxyClientConfig({
    profile: opts.profile,
    service: opts.service,
    workload: opts.workload,
  });
  const rec = callerRecord();
  if (!rec) return base;
  // Under an endpoint override the caller's real credentials must never reach the endpoint.
  if (base.endpoint !== undefined) return base;
  const profile = opts.profile || process.env['AWS_PROFILE'];
  if (profile) return base;
  if (rec.caller) {
    const caller = rec.caller;
    const credentials: AwsCredentialIdentityProvider = async () => ({
      accessKeyId: caller.accessKeyId,
      secretAccessKey: caller.secretAccessKey,
      ...(caller.sessionToken ? { sessionToken: caller.sessionToken } : {}),
    });
    return { ...base, credentials };
  }
  return { ...base, credentials: callerChainWithoutEnv(base.requestHandler !== undefined) };
}

export function workloadStsClientConfig(args: {
  region?: string | undefined;
  profile?: string | undefined;
}): { region?: string; profile?: string } & AwsProxyClientConfig {
  return {
    ...workloadClientConfig({ profile: args.profile }),
    ...(args.region && { region: args.region }),
    ...(args.profile && { profile: args.profile }),
  };
}

export function deployAccountStsClientConfig(args: {
  region?: string | undefined;
  profile?: string | undefined;
}): { region?: string; profile?: string } & AwsProxyClientConfig {
  const role = callerRecord()?.role;
  if (!role) {
    return {
      ...buildProxyClientConfig({ profile: args.profile }),
      ...(args.region && { region: args.region }),
      ...(args.profile && { profile: args.profile }),
    };
  }
  const credentials: AwsCredentialIdentityProvider = async () => ({
    accessKeyId: role.accessKeyId,
    secretAccessKey: role.secretAccessKey,
    ...(role.sessionToken ? { sessionToken: role.sessionToken } : {}),
  });
  return {
    ...buildProxyClientConfig(),
    ...(args.region && { region: args.region }),
    ...(args.profile && { profile: args.profile }),
    credentials,
  };
}

export function accountLookupStsClientConfig(args: {
  region?: string | undefined;
  profile?: string | undefined;
  readFromCfnStack?: boolean | undefined;
  forRole?: boolean | undefined;
  emulatorAccount?: boolean | undefined;
}): { region?: string; profile?: string } & AwsProxyClientConfig {
  const routing = getAwsEmulatorServiceRouting();
  if (args.emulatorAccount && routing) {
    return {
      ...awsEndpointOverrideClientConfig(routing.override),
      ...(args.region && { region: args.region }),
    };
  }
  if (!args.forRole && routing && isAwsServiceRoutedToEmulator('STS')) {
    return {
      ...buildProxyClientConfig({ service: 'STS' }),
      ...(args.region && { region: args.region }),
    };
  }
  return args.readFromCfnStack
    ? workloadStsClientConfig({ region: args.region, profile: args.profile })
    : deployAccountStsClientConfig({ region: args.region, profile: args.profile });
}

export function applyWorkloadEnvCredentials(
  env: Record<string, string | undefined>
): 'unchanged' | 'restored' | 'stripped' {
  const rec = callerRecord();
  if (!rec) return 'unchanged';
  if (rec.caller) {
    env['AWS_ACCESS_KEY_ID'] = rec.caller.accessKeyId;
    env['AWS_SECRET_ACCESS_KEY'] = rec.caller.secretAccessKey;
    if (rec.caller.sessionToken) env['AWS_SESSION_TOKEN'] = rec.caller.sessionToken;
    else delete env['AWS_SESSION_TOKEN'];
    return 'restored';
  }
  delete env['AWS_ACCESS_KEY_ID'];
  delete env['AWS_SECRET_ACCESS_KEY'];
  delete env['AWS_SESSION_TOKEN'];
  return 'stripped';
}

export function warnWorkloadCredentialsStripped(): void {
  const wiring = getActiveWorkloadAwsWiring();
  if (stripWarned || wiring?.mode === 'emulator') return;
  stripWarned = true;
  const gets = wiring
    ? 'the container gets what the host default credential chain resolves without the ' +
      'environment (the AWS_PROFILE or default profile in your shared config / credentials ' +
      'files, SSO included), or none when that resolves nothing'
    : 'the container receives none';
  getLogger().warn(
    'The --role-arn role is not handed to the emulated workload, and your shell had no ' +
      `static AWS credentials to hand it instead, so ${gets}. ` +
      'Pass --profile <name>, or export static credentials, to choose its identity.'
  );
}

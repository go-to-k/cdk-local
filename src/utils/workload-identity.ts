/**
 * The identity the emulated WORKLOAD's inputs resolve as once `--role-arn`
 * has assumed a role (go-to-k/cdk-local#783).
 *
 * `applyRoleArnIfSet` overwrites the process's `AWS_*` triple with the role,
 * so every client built afterwards from the default chain runs as the role.
 * That is standalone `cdkl`'s contract, and it stays the default. A host whose
 * `--role-arn` is a DEPLOY identity sets the embed config's
 * `workloadIdentity: 'caller'`; then the sites that resolve the workload's
 * inputs build their clients through {@link workloadClientConfig} /
 * {@link workloadStsClientConfig}, and the sites that copy the process triple
 * into a container go through {@link applyWorkloadEnvCredentials}. Both answer
 * with the identity the process had BEFORE the assume.
 *
 * Which sites are workload inputs is decided at each site, not here. The role
 * keeps synth, the ECR image pull and a fromS3 code bundle (the emulated
 * unit's own artifact, produced by this deploy); everything the workload READS
 * or RECEIVES — secrets, parameters, `{{resolve:...}}`, `--from-cfn-stack`,
 * a literal layer ARN (code the developer did not write),
 * the container's credential triple and every assume-role hop — is the
 * caller's. `${AWS::AccountId}` (and the placeholder task-role account) follows
 * WHERE THE STACK WAS READ ({@link accountLookupStsClientConfig}).
 *
 * The snapshot is module state, written once per process by the code that
 * performs the assume. A child process spawned after the assume inherits the
 * role's triple and no snapshot, so this mode does not reach it.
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
// A function-only import cycle (the wiring reads `assumedRoleRecorded`): both
// are called at run time, never during module evaluation.
import { getActiveWorkloadAwsWiring } from '../local/workload-aws-wiring.js';
import type { AwsEmulatorWorkload, AwsProxyClientConfig } from './aws-proxy.js';
import { getLogger } from './logger.js';

/** A static credential triple, as read from `AWS_*`. */
export interface CallerCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

interface AssumedRoleRecord {
  /** The pre-assume static triple, or `undefined` when the env carried none. */
  caller: CallerCredentials | undefined;
  /**
   * The assumed role's own credentials, when the recorder supplied them. Read
   * only by {@link deployAccountStsClientConfig}: `${AWS::AccountId}` names the
   * DEPLOY account, so its lookup runs as the role even in caller mode.
   */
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

/**
 * The refusal for a second assume in one process. Shared by
 * {@link recordAssumedRole} and `applyRoleArnIfSet`, which checks BEFORE its
 * `AssumeRole` hop: a second assume would snapshot the FIRST role's triple as
 * "the caller" and hand it to the workload.
 */
export const SECOND_ASSUME_MESSAGE =
  'A role was already assumed in this process; refusing to assume a second one. ' +
  'Pass --role-arn once.';

/**
 * Record that a role has been assumed, with the caller's pre-assume triple
 * (or `undefined` when the environment held none). Called by the code that
 * overwrites `AWS_*` — cdk-local's `applyRoleArnIfSet`, or a host's own
 * equivalent — BEFORE it overwrites them. Write-once: a second call throws.
 *
 * `role` is the assumed role's own credentials. Supply it so the
 * `${AWS::AccountId}` lookup resolves the deploy account; without it that
 * lookup falls back to `buildStsClientConfig`: the selected PROFILE's account
 * when a profile is set (the caller's account, the wrong one for a
 * cross-account role), else the default chain (the env, i.e. the role). A host
 * that records its own assume should always pass the role triple.
 *
 * Both triples are COPIED, so a holder of the original object cannot rewrite
 * the identity a caller-mode client runs as.
 */
export function recordAssumedRole(
  caller: CallerCredentials | undefined,
  role?: CallerCredentials
): void {
  if (record !== undefined) throw new Error(SECOND_ASSUME_MESSAGE);
  record = { caller: copyCredentials(caller), role: copyCredentials(role) };
}

/** Whether {@link recordAssumedRole} has run in this process. */
export function assumedRoleRecorded(): boolean {
  return record !== undefined;
}

/** Read the static `AWS_*` triple from the environment, if a complete one is set. */
export function readEnvCallerCredentials(
  env: NodeJS.ProcessEnv = process.env
): CallerCredentials | undefined {
  const accessKeyId = env['AWS_ACCESS_KEY_ID'];
  const secretAccessKey = env['AWS_SECRET_ACCESS_KEY'];
  if (!accessKeyId || !secretAccessKey) return undefined;
  const sessionToken = env['AWS_SESSION_TOKEN'];
  return { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) };
}

/** Test-isolation helper: forget the recorded assume. */
export function resetWorkloadIdentity(): void {
  record = undefined;
  stripWarned = false;
}

function callerRecord(): AssumedRoleRecord | undefined {
  return getEmbedConfig().workloadIdentity === 'caller' ? record : undefined;
}

/**
 * The single warning the SDK chain emits that is FALSE for the env-less chain
 * below: it names `default` as the profile only to subtract the env link, so
 * "Both AWS_PROFILE and the pair ... are set" is not what happened. Every
 * other chain warning still reaches the logger.
 */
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

/**
 * The caller's own chain with the env link (now holding the role) subtracted.
 * Naming a profile makes `credential-provider-node` skip `fromEnv`, and the
 * SDK's `default` profile is exactly what the chain reads when none is named,
 * so this is "the default chain minus env" expressed through the SDK's own
 * precedence. Bound: a `[default]` profile that itself sources the
 * environment (`credential_source = Environment`, or a `credential_process`
 * that echoes `AWS_*`) still resolves the role.
 */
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

/**
 * The client-config fragment for a site that resolves a WORKLOAD input. Spread
 * it FIRST, like {@link buildProxyClientConfig}, which it equals unless the
 * host chose `workloadIdentity: 'caller'` AND a role was assumed AND no
 * profile is selected (by `profile` or `AWS_PROFILE` — either makes the SDK
 * chain skip the env link, so it already answers as the caller). Then it
 * injects the caller's pre-assume triple, or the caller's chain minus env.
 *
 * `service` is the client's endpoint service id: in AWS Emulator mixed mode
 * every service gets the emulator's fragment unless a `"real-aws"` exception
 * names it (see `buildProxyClientConfig`). `workload` is the workload the read
 * is for: the routing then follows that workload's own exceptions, as its
 * runtime calls do.
 */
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
  // Under an endpoint override (`--aws-emulator`) the endpoint's own
  // credentials are the only identity; the caller's real triple must not reach it.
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

/** {@link workloadClientConfig} for an STS client, the `buildStsClientConfig` shape. */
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

/**
 * The STS client config for a `${AWS::AccountId}` lookup. The pseudo
 * parameter names the account the stack was DEPLOYED to, which is the
 * `--role-arn` role's account, so under caller mode the lookup runs as the
 * recorded role: a cross-account deploy role then yields the account where
 * the stack's resources and images actually live. The `profile` key is kept so
 * the client's REGION can still come from the profile's config; the explicit
 * `credentials` (the role) outrank the profile's credentials in SDK v3. Outside
 * caller mode, or when the recorder supplied no role credentials, it equals
 * `buildStsClientConfig`.
 */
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

/**
 * The STS client config for a `${AWS::AccountId}` / placeholder-account lookup
 * in caller mode: the account FOLLOWS WHERE THE STACK WAS READ.
 *
 * - `--from-cfn-stack` (`readFromCfnStack`): the stack is read as the CALLER
 *   ({@link workloadStsClientConfig}) and CloudFormation can only read the
 *   caller's own account, so a successful read means the stack lives there;
 *   resolving the account as the role would mix two accounts in ARNs / URIs.
 * - A host's extra state provider (`--from-state`-style) or no state source:
 *   the stack is the DEPLOY account's, so the lookup runs as the recorded
 *   role ({@link deployAccountStsClientConfig}).
 *
 * Outside caller mode (and standalone `cdkl`) both equal `buildStsClientConfig`.
 *
 * In AWS Emulator mixed mode the lookup follows the STS route instead: the
 * emulator's account (the stack was deployed there), unless the `--env-vars`
 * `Parameters` except STS to real AWS. The other STS hops (`--role-arn` /
 * `--assume-role` / `--ecr-role-arn` assumes, profile resolution) stay on real
 * AWS: they establish the real identity a mixed-mode workload holds for its
 * excepted services, and write nothing.
 */
export function accountLookupStsClientConfig(args: {
  region?: string | undefined;
  profile?: string | undefined;
  readFromCfnStack?: boolean | undefined;
  /**
   * The account fills a ROLE ARN, which is assumed in real AWS: in mixed mode
   * it is the real caller's, never the emulator's (go-to-k/cdk-local#1054).
   */
  forRole?: boolean | undefined;
  /**
   * AWS Emulator's OWN account, whatever the routing (the mixed-mode role
   * guard, #1054): the emulator's endpoint and keys. Only with an emulator
   * routing installed; the caller checks `getAwsEmulatorServiceRouting()`.
   */
  emulatorAccount?: boolean | undefined;
}): { region?: string; profile?: string } & AwsProxyClientConfig {
  const routing = getAwsEmulatorServiceRouting();
  if (args.emulatorAccount && routing) {
    return {
      ...awsEndpointOverrideClientConfig(routing.override),
      ...(args.region && { region: args.region }),
    };
  }
  // A role account is the real caller's (or the deploy account's), never the
  // emulator's: only the emulator branch is skipped.
  if (!args.forRole && routing && isAwsServiceRoutedToEmulator('STS')) {
    // The emulator's keys are the only identity: no profile, no role.
    return {
      ...buildProxyClientConfig({ service: 'STS' }),
      ...(args.region && { region: args.region }),
    };
  }
  return args.readFromCfnStack
    ? workloadStsClientConfig({ region: args.region, profile: args.profile })
    : deployAccountStsClientConfig({ region: args.region, profile: args.profile });
}

/**
 * Correct a container env that was built by copying the process's `AWS_*`
 * triple. Under caller mode after an assume, the copy holds the ROLE: restore
 * the caller's pre-assume triple, or STRIP the triple when the caller had no
 * static one (SSO / IMDS) — the container then receives exactly what it did
 * without `--role-arn`. No profile gate: a `--profile` overlay applied
 * afterwards still outranks this, as it does today. Returns what it did.
 *
 * It does not warn: a `--profile` overlay applied afterwards may still give
 * the container an identity, so the caller of a 'stripped' result warns with
 * {@link warnWorkloadCredentialsStripped} once the env is final and still empty.
 */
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

/**
 * Warn, once per process, what the container gets instead of the role, naming
 * the remedy: a long-running container's credential error otherwise lands far
 * from its cause. With an active forward-mode wiring that is the host's default
 * chain without its environment link (the docker-run layer's fill,
 * `workload-aws-wiring.ts`); with no active wiring it is nothing. Call it only
 * when {@link applyWorkloadEnvCredentials} returned 'stripped' AND the final
 * env (after any `--profile` overlay) still has no `AWS_ACCESS_KEY_ID`. Silent
 * under `--aws-emulator`: the container gets the endpoint's own credentials
 * there, whatever the shell holds.
 */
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

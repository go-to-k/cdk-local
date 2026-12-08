import { ECRClient, GetAuthorizationTokenCommand } from '@aws-sdk/client-ecr';
import { AssumeRoleCommand, GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import {
  formatDockerLoginError,
  runDockerForeground,
  runDockerStreaming,
} from '../utils/docker-cmd.js';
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

/**
 * ECR pull fallback for `cdkl invoke` / `cdkl start-api` /
 * `cdkl run-task`. When the image URI resolves to an ECR repo but
 * doesn't match any cdk.out asset (typical when invoking a stack
 * deployed elsewhere or sharing a centralized registry), cdk-local
 * authenticates against the target registry and runs `docker pull`.
 *
 * **Cross-account / cross-region** (#455):
 *   - Same-account, same-region: fast path. No STS hop. The default
 *     credential chain is used directly for `ecr:GetAuthorizationToken`.
 *   - `ecrRoleArn` is provided: `sts:AssumeRole` is issued via the
 *     default credential chain to obtain temporary credentials for the
 *     target account. The resulting credentials authenticate the ECR
 *     client (regardless of region — the ECR client is built for the
 *     URI's region, which can differ from the caller's profile region).
 *   - Cross-account, NO `ecrRoleArn`: cdk-local falls through to the
 *     default credential chain. This works when the caller has been
 *     granted cross-account `ecr:GetAuthorizationToken` +
 *     `ecr:BatchGetImage` permissions on the target repository via an
 *     IAM policy; otherwise AWS rejects the call with `AccessDenied`
 *     and the user is pointed at `--ecr-role-arn`.
 *
 * The `--no-pull` semantics (C3 in the design doc):
 *   - When NOT set: `ecrLogin` + `docker pull <uri>`.
 *   - When set: skip `docker pull`. If the image isn't in the local
 *     cache, the subsequent `docker run` will fail; we surface a clearer
 *     "image not in local cache" error here so the user knows to drop
 *     `--no-pull` or pre-pull manually.
 */

export interface ParsedEcrUri {
  accountId: string;
  region: string;
  repository: string;
  tag: string;
  /**
   * The input with its registry host ASCII-lower-cased and its repository path
   * and tag untouched — the ONE spelling every docker-facing use (login, pull,
   * inspect, the returned run reference) must use, because docker keys its
   * credential store on the hostname verbatim. See `canonicalizeImageUriHost`.
   */
  canonicalUri: string;
  /**
   * The canonical registry host `docker pull` targets — and therefore the host
   * `docker login` must target (issue #760).
   */
  registryHost: string;
}

/**
 * Parse an ECR image URI. Returns `undefined` for non-ECR URIs (typically:
 * Docker Hub, public.ecr.aws, gcr.io, ...) — those are user-managed
 * images we don't try to authenticate against.
 *
 * Recognizes every host form in `ECR_REGISTRY_HOST_FORMS` (plain, FIPS,
 * dual-stack, dual-stack FIPS) in every partition, each with the suffix that
 * form carries for its region (issue #760) — see `parseEcrRegistryHost`.
 */
export function parseEcrUri(imageUri: string): ParsedEcrUri | undefined {
  const host = parseEcrRegistryHost(imageUri);
  if (!host) return undefined;
  const canonicalUri = canonicalizeImageUriHost(imageUri);
  // The matched host carries no `/`, so the first one is the repository separator.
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
  /** When true, skip `docker pull` and require the image be in the local cache. */
  skipPull: boolean;
  /**
   * Caller's region (typically the CLI's resolved `--region`). Used only
   * to seed the STS client when `ecrRoleArn` is set — the ECR client is
   * always built for the URI's region (since cross-region pull is now
   * supported). When unset, env-var fallback applies via the SDK default
   * chain.
   */
  region?: string;
  /**
   * Optional role ARN to assume before authenticating against ECR
   * (#455). When set, `sts:AssumeRole` is issued via the default
   * credential chain and the resulting temporary credentials are used
   * for the ECR client. Required for cross-account pull when the
   * caller's identity does not already have `ecr:GetAuthorizationToken`
   * / `ecr:BatchGetImage` on the target repository.
   */
  ecrRoleArn?: string;
  /**
   * Optional AWS profile (the CLI's `--profile`). Threaded into the STS
   * caller-identity lookup and the ECR auth client so the pull
   * authenticates as the profile's account — for `--from-cfn-stack` the
   * image lives in the deployed (profile) account, and without this the
   * default credential chain authenticates as the wrong account and the
   * pull is denied / the auth token is rejected. Ignored on the
   * `ecrRoleArn` path, where the assumed-role credentials take over.
   */
  profile?: string;
  /**
   * The workload the image is pulled for. Under `--aws-emulator` the pull is
   * refused unless a `"real-aws"` exception names ECR (`AWS_ENDPOINT_URL_ECR`)
   * for this workload (`Parameters` plus its own section); then it comes from
   * real ECR with the real identity and the host's docker config. Without it,
   * the `Parameters` exceptions alone decide.
   */
  workload?: AwsEmulatorWorkload;
  /**
   * `docker pull --platform` (e.g. `linux/arm64`). Pass the same platform the
   * caller hands to `docker run`, so a multi-arch image pulls the variant
   * that runs (go-to-k/cdk-local#1037). Absent, docker picks the host's arch.
   */
  platform?: string;
}

/** The `AWS_ENDPOINT_URL_<ID>` suffix of the ECR client (its SDK `serviceId`, `ECR`). */
const ECR_SERVICE_ID = 'ECR';

/** STS-issued temporary credentials shape used to authenticate the ECR client. */
interface TempCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  /**
   * Expiration timestamp recorded by STS. Used by the module-level cache below
   * to evict stale credentials before AWS itself rejects them. Optional because
   * the AWS SDK declares `Credentials.Expiration` as optional, but in practice
   * `AssumeRole` always returns it.
   */
  expiration?: Date;
}

/**
 * Module-level cache for STS-issued AssumeRole credentials, keyed by
 * `(ecrRoleArn, callerRegion)`. Closes the reviewer's MAJOR finding: ECS
 * run-task with N containers under one `--ecr-role-arn` would otherwise issue
 * N× `AssumeRole` and N× `GetCallerIdentity` for identical credentials valid
 * for 3600s. The cache keeps a 5-minute safety margin against the recorded
 * `Expiration` so STS-side / local-clock skew never lets a stale entry through.
 *
 * Cache key is intentionally `(roleArn, region)` rather than full caller
 * identity — STS issues per-region session creds, and a switch of `--region`
 * between two `local invoke` calls in the same process must re-issue.
 *
 * NOT cleared on process exit — Node's module scope evaporates with the
 * process, and no inter-process sharing is desired (each `cdkl invoke`
 * is its own isolated runtime).
 */
const ASSUMED_ROLE_CACHE = new Map<string, TempCredentials>();

/**
 * Module-level cache for `STS:GetCallerIdentity`. The result is identity-only
 * (`Account`) and invariant for the lifetime of the process under one set of
 * default credentials. Keyed by `callerRegion` to avoid a cross-region leak
 * when the caller flips `AWS_REGION` mid-process (STS is global but the SDK
 * uses regional endpoints; the result is invariant in practice, but we key
 * on region for safety).
 */
const CALLER_IDENTITY_CACHE = new Map<string, string>();

/** 5-minute safety margin against the recorded STS expiration timestamp. */
const STS_CREDENTIAL_SAFETY_MARGIN_MS = 5 * 60 * 1000;

/**
 * Reset the STS credential caches. Exported for unit tests only — production
 * callers should never need this (the caches live for the process lifetime
 * and the per-`(roleArn, region)` keying already isolates concurrent runs).
 *
 * @internal
 */
export function __resetStsCachesForTesting(): void {
  ASSUMED_ROLE_CACHE.clear();
  CALLER_IDENTITY_CACHE.clear();
}

function isCredentialFresh(creds: TempCredentials): boolean {
  if (!creds.expiration) {
    // STS didn't return an Expiration — surface as stale rather than cache
    // forever. In practice AssumeRole always returns one.
    return false;
  }
  return creds.expiration.getTime() - Date.now() > STS_CREDENTIAL_SAFETY_MARGIN_MS;
}

/**
 * Pull (or verify locally cached) a container image from ECR.
 *
 * Auto-detects cross-account from `STS:GetCallerIdentity` and assumes
 * the supplied role when set. Returns the image URI the caller should
 * pass to `docker run`: the input with its registry host ASCII-lower-cased
 * (`ParsedEcrUri.canonicalUri`), so the run names the same spelling the pull
 * and the login used; the repository path and tag are unchanged.
 */
export async function pullEcrImage(imageUri: string, options: EcrPullOptions): Promise<string> {
  const logger = getLogger().child('ecr-puller');

  const parsed = parseEcrUri(imageUri);
  if (!parsed) {
    throw new LocalInvokeBuildError(
      `Image URI ${displayUntrustedValue(imageUri)} is not an ECR URI. ` +
        `${getEmbedConfig().cliName} invoke v1 only authenticates against ECR for the deployed-image fallback path.`
    );
  }

  // Every docker-facing use below goes through the canonical spelling, never
  // the raw input — see `canonicalizeImageUriHost`.
  const canonicalUri = parsed.canonicalUri;

  const callerRegion =
    options.region ?? process.env['AWS_REGION'] ?? process.env['AWS_DEFAULT_REGION'];

  // `--no-pull` short-circuits before any AWS calls — verifying the local
  // cache needs no STS / ECR authentication. Hoisting this above the
  // `GetCallerIdentity` block avoids a wasted STS round-trip on every
  // container in an ECS run-task that pre-pulled the image manually.
  if (options.skipPull) {
    logger.info(`Skipping ECR pull (--no-pull). Verifying ${canonicalUri} is in local cache...`);
    await verifyImageInLocalCache(canonicalUri);
    return canonicalUri;
  }

  // Under --aws-emulator, unless a "real-aws" exception names ECR for this
  // workload, refuse before any AWS call or docker spawn (go-to-k/cdk-local#917).
  // An ECR URI always names the REAL registry host (AWS Emulator's ECR hands out
  // repository URIs on `<account>.dkr.ecr.<region>.amazonaws.com` and serves no
  // registry docker can reach), so `docker login` / `docker pull` could only
  // reach real ECR: with the emulator's token it is refused there, and the
  // host's docker credential helper would answer the pull with the real
  // identity. A cached image still runs under --no-pull (above).
  if (deployArtifactsReadEmulator(ECR_SERVICE_ID, options.workload)) {
    throw new LocalInvokeBuildError(
      `--aws-emulator: image ${displayUntrustedValue(canonicalUri)} is in a real ECR registry, and ECR is ` +
        'not excepted to real AWS for this workload, so it is not pulled (AWS Emulator serves no registry ' +
        'docker can pull from). To pull it from real ECR with your real identity, except ECR for the ' +
        'workload in the --env-vars file ("AWS_ENDPOINT_URL_ECR": "real-aws", under "Parameters" or the ' +
        "workload's own section); or pull the image yourself and pass --no-pull."
    );
  }

  // Look up the caller's identity (cached per region — invariant for the
  // process's default credentials). Used both to log cross-account info AND
  // as the STS-AssumeRole source region. Failures here are fatal — without
  // an identity we cannot even tell whether this is a cross-account pull,
  // let alone authenticate.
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
      // Issue #579 review round 3 — the `try { send } finally { destroy }` with
      // NO `catch`, the same shape whose mis-triage is documented at length in
      // `agentcore-s3-bundle.ts`. `pullEcrImage` has six callers and none of
      // them catches, so the raw SDK error reached `withErrorHandling` ->
      // `formatError`, which prints `${error.name}: ${error.message}`
      // unflattened and unclamped at DEFAULT level.
      //
      // This is the SAME `GetCallerIdentity` call issue #570 guarded at five
      // sites under `src/cli/commands/**`, and it fires on the plain default
      // credential chain — no `--assume-role` and no `--ecr-role-arn` needed,
      // so it is the most reachable of the three sites this round adds.
      // cdk-local's own no-Account throw is re-raised intact.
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

  // Optionally assume a role to gain credentials for the target account.
  // When `ecrRoleArn` is not set but the pull is cross-account, we
  // proceed with the caller's credentials anyway — IAM resource policies
  // on the ECR repository can grant cross-account access without
  // requiring AssumeRole. AWS surfaces a clear `AccessDenied` if the
  // grant is missing, and the caller can re-run with `--ecr-role-arn`.
  //
  // AssumeRole result cached per `(roleArn, region)` so an ECS run-task
  // with N containers under one `--ecr-role-arn` issues only 1× AssumeRole
  // for all N (sessions are valid 3600s, far longer than any practical
  // image-pull loop).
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

  // Authenticate against the URI's region (NOT the caller region).
  // When `assumed` is set, the ECR client uses those temporary
  // credentials; otherwise the default credential chain.
  // Under --aws-emulator this is reached only when a "real-aws" exception
  // names ECR (refused above otherwise): real ECR, as the real identity.
  const ecr = new ECRClient({
    ...deployArtifactClientConfig({
      service: 'ECR',
      profile: options.profile,
      workload: options.workload,
    }),
    region: parsed.region,
    // Assumed-role creds (the `ecrRoleArn` path) take precedence; otherwise
    // authenticate as the supplied `--profile` rather than the default chain.
    ...(assumed ? { credentials: assumed } : options.profile ? { profile: options.profile } : {}),
  });
  // The host's own docker config for the login and the pull: this workload
  // excepts ECR (or there is no --aws-emulator), so the default `Parameters`
  // answer of `runDocker*` must not withhold its credentials (#917).
  const dockerEnv = dockerRegistryEnv(options.workload);
  try {
    await ecrLogin(ecr, dockerEnv, {
      accountId: parsed.accountId,
      region: parsed.region,
      // The host `docker pull` below targets, taken off the SAME parse
      // (issue #760). It passed `parseEcrRegistryHost`, so every segment is
      // charset-constrained and its suffix is the AWS-owned one its form
      // carries for the region.
      registryHost: parsed.registryHost,
    });
  } finally {
    ecr.destroy();
  }

  logger.info(`Pulling ${canonicalUri}...`);
  try {
    const platformArgs = options.platform ? ['--platform', options.platform] : [];
    await runDockerForeground(['pull', ...platformArgs, canonicalUri], { env: dockerEnv });
  } catch (err) {
    const e = err as Error;
    throw new LocalInvokeBuildError(`docker pull ${canonicalUri} failed: ${e.message}`);
  }

  return canonicalUri;
}

/**
 * Assume the supplied role via the SDK default credential chain and
 * return the resulting temporary credentials. The STS client is built
 * with the caller's profile region (or unset) — STS is a global
 * service so the region is informational, but threading it through
 * mirrors the convention used by `src/utils/role-arn.ts`.
 */
async function assumeRoleForEcr(
  roleArn: string,
  callerRegion: string | undefined,
  profile: string | undefined,
  logger: ReturnType<ReturnType<typeof getLogger>['child']>
): Promise<TempCredentials> {
  // GUARDED SEND (issue #607) — one of the two ARGV-SOURCED sends, the last of
  // the five `new AssumeRoleCommand(` sites in `src/` to be guarded. This one
  // is `--ecr-role-arn`; its twin is in the other file.
  //
  // The reason is CONSISTENCY and the LENGTH BOUND, explicitly NOT the threat
  // model. #607 is about a role ARN arriving off the WIRE — a hostile
  // `GetFunctionConfiguration` / `GetAgentRuntime` response or a compromised
  // CloudFormation state read — and that path does not reach here: this
  // function's ARN comes only from `--ecr-role-arn` on the user's own command
  // line. A comment implying otherwise would be the next false invariant, and
  // this lane already had to retract one ("one of the two places in the
  // process where a role ARN is handed to STS" — there are five).
  //
  // What guarding buys is that all five sends answer "is this a role ARN?" the
  // same way, and that an unbounded value cannot be sent or printed even when
  // the user is the one who typed it. `--layer-role-arn` / `--ecr-role-arn`
  // are declared as plain `new Option('<flag> <arn>', …)` with NO `argParser`
  // — `local-start-api.ts` holds the repo's only `parseAssumeRoleToken`
  // wiring — so nothing validated them before this.
  //
  // Thrown BEFORE the `debug` line and the client, and OUTSIDE the `try`, so a
  // refused value is never printed, never opens a socket pool, and never meets
  // the `catch`'s withholding policy — which would render cdk-local's own
  // sentence as `LocalInvokeBuildError; NNN-character message withheld`.
  if (!isIamRoleArn(roleArn)) {
    throw new LocalInvokeBuildError(refusedRoleArnMessage(roleArn));
  }

  logger.debug(`Assuming role ${roleArn} for ECR pull...`);
  // Thread `--profile` so the AssumeRole source identity is the profile's,
  // matching the rest of the pull path.
  // Deliberate: this hop is SIGNED by the workload identity (caller mode: the caller, as the
  // --ecr-role-arn docs promise "the CLI's resolved credentials"), while GetCallerIdentity and
  // the ECR client stay on the role. See utils/workload-identity.ts.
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
    // Issue #579. LEVEL: thrown, so the top-level error handler prints it at
    // default level. RECONSTRUCTION: the `catch` wraps
    // `sts.send(AssumeRoleCommand)`, so it sees the credential chain (a
    // `credential_process` command line is reachable here) as well as a modeled
    // STS exception whose message is the diagnosis. cdk-local's own
    // "returned no usable credentials" throw is re-raised on the line above, so
    // withholding never eats it.
    const reason = describeAwsFailureForWarn(err, 'STS AssumeRole (ECR pull)');
    throw new LocalInvokeBuildError(
      // `roleArn` flattened for parity with the four #570 sites and
      // `local-invoke-agentcore.ts`: it is usually the user's own
      // `--ecr-role-arn` value, but the bare `--assume-role` form resolves an
      // ARN from a live `GetFunctionConfiguration` / `GetAgentRuntime`
      // response behind only a `startsWith('arn:')` check.
      `Failed to assume role ${flattenToOneLine(roleArn)} for ECR pull: ${reason}. ` +
        "Verify the role exists and its trust policy permits the caller's identity to assume it."
    );
  } finally {
    sts.destroy();
  }
}

/**
 * Authenticate the local docker daemon against the target ECR registry.
 * Self-contained in this module so the local-invoke path stays
 * independent of any full asset-publish path's larger surface area.
 *
 * The login endpoint is ALWAYS the host the PULL targets (issue #760):
 * docker's credential store is keyed on the hostname verbatim, so a login to
 * any other host leaves the pull with no credentials (`no basic auth
 * credentials`). `GetAuthorizationToken`'s `proxyEndpoint` is therefore NOT
 * used: it names the CALLER's default registry on the plain host, which is the
 * wrong host for a FIPS / dual-stack pull and the wrong ACCOUNT for a
 * cross-account pull made on the caller's own credentials (a repository policy
 * grant, no `--ecr-role-arn`). The token is principal-scoped, not host-scoped:
 * measured on real ECR, one token authenticates the plain, FIPS and dual-stack
 * hosts alike. The password reaches docker only over `--password-stdin`, never
 * argv.
 */
async function ecrLogin(
  client: ECRClient,
  dockerEnv: Record<string, string | undefined>,
  target: { accountId: string; region: string; registryHost: string }
): Promise<void> {
  const { accountId, region, registryHost } = target;
  const logger = getLogger().child('ecr-puller');
  logger.debug(`ECR login (account=${accountId}, region=${region}, host=${registryHost})`);

  // Issue #579 review round 3 — same shape one level down: this `send` sat in
  // NO `try` at all, and its only caller wraps it in
  // `try { ecrLogin(...) } finally { ecr.destroy() }`, so nothing between here
  // and `formatError` could see it. `GetAuthorizationToken` runs on the
  // assumed-role credentials when `--ecr-role-arn` is set and on the default
  // chain otherwise, so both populations reach it.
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
  // `registryHost` passed `parseEcrRegistryHost`: every segment is
  // charset-constrained and its suffix is the AWS-owned one its form carries
  // for the region, so this never names a host AWS does not own.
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

/**
 * `docker image inspect <uri>` returns non-zero when the image is not in
 * the local cache. Surface a clearer error than docker's raw output so
 * the user knows the `--no-pull` path requires a pre-cached image.
 */
async function verifyImageInLocalCache(imageUri: string): Promise<void> {
  try {
    await runDockerStreaming(['image', 'inspect', imageUri]);
  } catch {
    throw new LocalInvokeBuildError(
      `Image ${displayUntrustedValue(imageUri)} is not in the local docker cache and --no-pull was set. ` +
        `Either remove --no-pull (${getEmbedConfig().productName} will pull from ECR) or pre-pull the image manually with \`docker pull\`.`
    );
  }
}

/**
 * Check whether a docker image is in the local registry. Pure boolean —
 * the caller decides what message to surface on miss. Reused by the
 * `docker-image-builder` `--no-build` path so both the ECR-pull verifier
 * (above) and the local-build verifier route through one `docker image
 * inspect` shape.
 */
export async function isImageInLocalCache(imageRef: string): Promise<boolean> {
  try {
    await runDockerStreaming(['image', 'inspect', imageRef]);
    return true;
  } catch {
    return false;
  }
}

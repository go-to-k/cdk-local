import { getLogger } from './logger.js';
import { getEmbedConfig } from '../local/embed-config.js';
import { describeAwsFailureForWarn, flattenToOneLine } from '../local/credential-error.js';
import { workloadClientConfig, workloadStsClientConfig } from './workload-identity.js';
import { getAwsEndpointOverride } from './aws-proxy.js';
import { describeRejectedRoleArn, isIamRoleArn } from './role-arn.js';

export interface EmulatedRoleCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
}

/** STS caps the plaintext of inline and managed session policies together. */
export const SESSION_POLICY_MAX_CHARS = 2048;
export const SESSION_POLICY_MAX_ARNS = 10;

/** With no session policy, AssumeRole grants the via role's FULL permissions. */
const DENY_ALL_POLICY =
  '{"Version":"2012-10-17","Statement":[{"Effect":"Deny","Action":"*","Resource":"*"}]}';

export interface RolePolicies {
  inline: unknown[];
  managedArns: string[];
  /**
   * Session policies are a union, so a boundary cannot be added as one; a role with a boundary
   * must be refused.
   */
  permissionsBoundaryArn?: string | undefined;
}

export type SessionPolicyPlan =
  | { ok: true; policy: string; policyArns: string[] }
  | { ok: false; reason: string };

export function buildSessionPolicy(policies: RolePolicies): SessionPolicyPlan {
  const { inline, managedArns } = policies;
  if (managedArns.length > SESSION_POLICY_MAX_ARNS) {
    return {
      ok: false,
      reason: `the role has ${managedArns.length} managed policies, more than the ${SESSION_POLICY_MAX_ARNS} STS accepts as session policies`,
    };
  }
  const versions = new Set<string>();
  const statements: unknown[] = [];
  for (const doc of inline) {
    if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
      return { ok: false, reason: 'an inline policy of the role is not a JSON object' };
    }
    const record = doc as Record<string, unknown>;
    versions.add(typeof record['Version'] === 'string' ? record['Version'] : '');
    const raw = record['Statement'];
    for (const statement of Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]) {
      if (statement !== null && typeof statement === 'object' && !Array.isArray(statement)) {
        const { Sid: _sid, ...rest } = statement as Record<string, unknown>;
        statements.push(rest);
      } else {
        statements.push(statement);
      }
    }
  }
  if (versions.size > 1) {
    return {
      ok: false,
      reason:
        'the inline policies of the role use different policy Version values and cannot be combined into one session policy',
    };
  }
  const [version] = [...versions];
  let policy: string;
  if (statements.length === 0) {
    // An empty Statement is refused, and no session policy at all means full permissions, so deny
    // all.
    policy = managedArns.length === 0 ? DENY_ALL_POLICY : '';
  } else {
    policy = JSON.stringify({
      ...(version !== undefined && version !== '' && { Version: version }),
      Statement: statements,
    });
  }
  const chars = policy.length + managedArns.reduce((sum, arn) => sum + arn.length, 0);
  if (chars > SESSION_POLICY_MAX_CHARS) {
    return {
      ok: false,
      reason: `the role's policies take ${chars} characters as session policies, more than the ${SESSION_POLICY_MAX_CHARS} STS accepts`,
    };
  }
  return { ok: true, policy, policyArns: managedArns };
}

export function isIamUserArn(arn: string | undefined): boolean {
  return arn !== undefined && /^arn:[^:]+:iam::\d{12}:user\//.test(arn);
}

/** Match by name only: a bare 403 also means broken caller credentials, which must not be hidden. */
export function isAssumeRoleAccessDenied(err: unknown): boolean {
  return (err as { name?: unknown } | null)?.name === 'AccessDenied';
}

function roleNameOf(roleArn: string): string {
  const resource = roleArn.split(':').slice(5).join(':');
  return resource.slice(resource.lastIndexOf('/') + 1);
}

const noticedRoles = new Set<string>();
const failedRoles = new Set<string>();

/** @internal — test-only: forget which roles were already warned about. */
export function __resetRoleEmulationWarnings(): void {
  noticedRoles.clear();
  failedRoles.clear();
}

export interface EmulateRoleArgs {
  roleArn: string;
  region: string | undefined;
  profile: string | undefined;
  emulateRoleVia?: string | undefined;
  flag: string;
  sessionNameSuffix: string;
}

/** Must never throw (the caller keeps the original refusal); never print credentials. */
export async function emulateRoleAfterDeniedAssume(
  err: unknown,
  args: EmulateRoleArgs
): Promise<EmulatedRoleCredentials | undefined> {
  if (!isAssumeRoleAccessDenied(err)) return undefined;
  try {
    return await emulate(args);
  } catch (unexpected) {
    const key = `${args.roleArn}\0unexpected`;
    if (failedRoles.has(key)) return undefined;
    failedRoles.add(key);
    getLogger().warn(
      `${args.flag}: emulating the role's permissions failed: ${describeAwsFailureForWarn(unexpected, 'role permission emulation')}.`
    );
    return undefined;
  }
}

async function emulate(args: EmulateRoleArgs): Promise<EmulatedRoleCredentials | undefined> {
  const logger = getLogger();
  const shownRole = flattenToOneLine(args.roleArn);
  const cannot = (reason: string): undefined => {
    const key = `${args.roleArn}\0${reason}`;
    if (failedRoles.has(key)) return undefined;
    failedRoles.add(key);
    logger.warn(
      `${args.flag}: AssumeRole(${shownRole}) was refused, and the role's permissions cannot be emulated instead: ${reason}.`
    );
    return undefined;
  };

  if (args.emulateRoleVia === undefined && getAwsEndpointOverride() !== undefined) {
    return cannot(
      "in AWS Emulator a sts:GetFederationToken session is allowed nothing (the emulator's own user has no " +
        "IAM policies). Let the role's trust policy allow the emulator's identity, for example the account " +
        'root (arn:aws:iam::000000000000:root), and redeploy, or pass --emulate-role-via <arn> naming an ' +
        'emulator role you can assume'
    );
  }

  const { STSClient, GetCallerIdentityCommand, GetFederationTokenCommand, AssumeRoleCommand } =
    await import('@aws-sdk/client-sts');
  const sts = new STSClient(
    workloadStsClientConfig({ region: args.region, profile: args.profile })
  );
  try {
    let callerArn: string | undefined;
    try {
      callerArn = (await sts.send(new GetCallerIdentityCommand({}))).Arn;
    } catch (idErr) {
      return cannot(describeAwsFailureForWarn(idErr, 'STS GetCallerIdentity'));
    }
    // IAM is read by role name in the caller's account: another account's role would resolve to a
    // same-named one.
    const roleAccount = args.roleArn.split(':')[4];
    if (roleAccount === undefined || roleAccount !== callerArn?.split(':')[4]) {
      return cannot("the role is not in your credentials' account, so its policies cannot be read");
    }
    if (args.emulateRoleVia !== undefined && !isIamRoleArn(args.emulateRoleVia)) {
      return cannot(
        `--emulate-role-via is not a well-formed IAM role ARN: ${describeRejectedRoleArn(args.emulateRoleVia)}`
      );
    }
    if (args.emulateRoleVia === undefined && !isIamUserArn(callerArn)) {
      return cannot(
        'your credentials are not an IAM user, and only an IAM user can call sts:GetFederationToken. ' +
          "Pass --emulate-role-via <arn> naming a role you can assume, and that role is assumed with the role's policies as session policies"
      );
    }

    let policies: RolePolicies;
    try {
      policies = await readRolePolicies(args);
    } catch (readErr) {
      return cannot(
        `reading the role's policies failed (it needs iam:GetRole, iam:ListRolePolicies, iam:GetRolePolicy and iam:ListAttachedRolePolicies): ${describeAwsFailureForWarn(readErr, 'IAM role policy read')}`
      );
    }
    if (policies.permissionsBoundaryArn !== undefined) {
      return cannot(
        `the role has a permissions boundary (${flattenToOneLine(policies.permissionsBoundaryArn)}), which session policies cannot reproduce, so the emulation could allow what the role cannot`
      );
    }
    const plan = buildSessionPolicy(policies);
    if (!plan.ok) return cannot(plan.reason);

    const sessionPolicies = {
      ...(plan.policy !== '' && { Policy: plan.policy }),
      ...(plan.policyArns.length > 0 && { PolicyArns: plan.policyArns.map((arn) => ({ arn })) }),
    };
    const prefix = getEmbedConfig().resourceNamePrefix;
    let via: string;
    let response;
    try {
      if (args.emulateRoleVia !== undefined) {
        via = `AssumeRole of --emulate-role-via ${flattenToOneLine(args.emulateRoleVia)}`;
        response = await sts.send(
          new AssumeRoleCommand({
            RoleArn: args.emulateRoleVia,
            RoleSessionName: `${prefix}-${args.sessionNameSuffix}-emulate-${Date.now()}`.slice(
              0,
              64
            ),
            DurationSeconds: 3600,
            ...sessionPolicies,
          })
        );
      } else {
        via = 'sts:GetFederationToken';
        response = await sts.send(
          new GetFederationTokenCommand({
            // Federated user Name: 2-32 characters of [\w+=,.@-].
            Name: `${prefix.replace(/[^\w+=,.@-]/g, '-')}-${Date.now()}`.slice(-32),
            DurationSeconds: 3600,
            ...sessionPolicies,
          })
        );
      }
    } catch (stsErr) {
      const stsName = (stsErr as { name?: unknown } | null)?.name;
      if (stsName === 'PackedPolicyTooLargeException' || stsName === 'PackedPolicyTooLarge') {
        return cannot(
          "the role's policies are larger than STS accepts as session policies (PackedPolicyTooLarge)"
        );
      }
      const rendered = describeAwsFailureForWarn(stsErr, 'STS session-policy credentials');
      return cannot(
        args.emulateRoleVia === undefined
          ? `${rendered}. Temporary IAM user credentials (GetSessionToken / MFA) cannot call sts:GetFederationToken; pass --emulate-role-via <arn> naming a role you can assume instead`
          : rendered
      );
    }
    const creds = response.Credentials;
    if (!creds?.AccessKeyId || !creds.SecretAccessKey || !creds.SessionToken) {
      return cannot('STS returned no usable credentials');
    }
    if (!noticedRoles.has(args.roleArn)) {
      noticedRoles.add(args.roleArn);
      const count = policies.inline.length + policies.managedArns.length;
      const who = args.emulateRoleVia !== undefined ? 'that role' : 'you';
      const federationNote =
        args.emulateRoleVia === undefined
          ? ' A GetFederationToken session cannot call IAM, nor STS except GetCallerIdentity.'
          : '';
      logger.warn(
        `${args.flag}: AssumeRole(${shownRole}) was refused (the role's trust policy does not allow you), so its permissions are EMULATED: credentials from ${via} with the role's ${policies.inline.length} inline and ${policies.managedArns.length} managed ${count === 1 ? 'policy' : 'policies'} as session policies, which allow only what both ${who} and the role allow. This is an APPROXIMATION: resource-based policies, KMS key policies and aws:PrincipalArn conditions that name the role see a different principal, and the role's session tags are not reproduced. Policy variables such as aws:username and aws:userid take this session's values, not the role's (a role session has no aws:username).${federationNote}`
      );
    }
    return {
      accessKeyId: creds.AccessKeyId,
      secretAccessKey: creds.SecretAccessKey,
      sessionToken: creds.SessionToken,
    };
  } finally {
    sts.destroy();
  }
}

export async function readRolePolicies(args: {
  roleArn: string;
  region: string | undefined;
  profile: string | undefined;
}): Promise<RolePolicies> {
  const {
    IAMClient,
    ListRolePoliciesCommand,
    GetRolePolicyCommand,
    ListAttachedRolePoliciesCommand,
    GetRoleCommand,
  } = await import('@aws-sdk/client-iam');
  const iam = new IAMClient({
    ...workloadClientConfig({ profile: args.profile }),
    ...(args.region && { region: args.region }),
    ...(args.profile && { profile: args.profile }),
  });
  const RoleName = roleNameOf(args.roleArn);
  try {
    const role = await iam.send(new GetRoleCommand({ RoleName }));
    const permissionsBoundaryArn = role.Role?.PermissionsBoundary?.PermissionsBoundaryArn;
    const names: string[] = [];
    let marker: string | undefined;
    do {
      const page = await iam.send(
        new ListRolePoliciesCommand({ RoleName, ...(marker && { Marker: marker }) })
      );
      names.push(...(page.PolicyNames ?? []));
      marker = page.IsTruncated ? page.Marker : undefined;
    } while (marker);
    const inline: unknown[] = [];
    for (const PolicyName of names) {
      const got = await iam.send(new GetRolePolicyCommand({ RoleName, PolicyName }));
      // IAM returns the document URL-encoded.
      let doc: unknown;
      try {
        doc = JSON.parse(decodeURIComponent(got.PolicyDocument ?? '{}'));
      } catch {
        // Fixed text: a SyntaxError message quotes part of the policy document.
        throw new Error('an inline policy document of the role is not valid JSON');
      }
      inline.push(doc);
    }
    const managedArns: string[] = [];
    let attachedMarker: string | undefined;
    do {
      const page = await iam.send(
        new ListAttachedRolePoliciesCommand({
          RoleName,
          ...(attachedMarker && { Marker: attachedMarker }),
        })
      );
      for (const attached of page.AttachedPolicies ?? []) {
        if (attached.PolicyArn) managedArns.push(attached.PolicyArn);
      }
      attachedMarker = page.IsTruncated ? page.Marker : undefined;
    } while (attachedMarker);
    return { inline, managedArns, ...(permissionsBoundaryArn && { permissionsBoundaryArn }) };
  } finally {
    iam.destroy();
  }
}

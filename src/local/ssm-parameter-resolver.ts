/**
 * Resolve CloudFormation template `Parameters` of the SSM-backed types
 * `AWS::SSM::Parameter::Value<String>` (what CDK synthesizes for
 * `ssm.StringParameter.valueForStringParameter(...)`), the list forms
 * (`Value<List<String>>` / `Value<CommaDelimitedList>`), and the
 * `Value<AWS-specific type>` / `Value<List<AWS-specific type>>` forms
 * (e.g. `Value<AWS::EC2::Image::Id>`) into their deployed values via SSM
 * Parameter Store.
 *
 * Motivation (issue #94): a container / Lambda env var that `Ref`s such a
 * parameter cannot be resolved from the `--from-cfn-stack` state source.
 * That source is built from `ListStackResources` (deployed RESOURCES); a
 * CloudFormation PARAMETER is not a resource, so the `Ref` misses
 * `context.resources[<id>]` in `state-resolver.ts` and the env var is
 * warn-and-dropped. The synthesized template, however, carries the SSM
 * parameter NAME in each entry's `Default`:
 *
 *   "Parameters": {
 *     "SsmParameterValue...Parameter": {
 *       "Type": "AWS::SSM::Parameter::Value<String>",
 *       "Default": "/path/to/the/parameter"
 *     }
 *   }
 *
 * and the run already has working AWS credentials / region (the same ones
 * `--from-cfn-stack` uses for `ListStackResources`). This module reads each
 * parameter NAME from `Default`, batch-resolves the values via SSM
 * `GetParameters`, and returns a `logicalId -> value` map the CLI feeds
 * into the substitution context so a `Ref` to the parameter's logical id
 * resolves to the value instead of being dropped.
 *
 * Best-effort by design: on any SSM failure (no credentials, access
 * denied, throttling) the helper logs a warn and returns whatever it
 * could resolve (possibly nothing) — the caller then falls back to the
 * existing warn-and-drop behavior on the affected `Ref`s. It NEVER throws
 * out of the substitution pass.
 */

import { SSMClient, GetParametersCommand } from '@aws-sdk/client-ssm';
import { getLogger } from '../utils/logger.js';
import { describeAwsFailureForWarn } from './credential-error.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import { displayIdent } from '../utils/ident-display.js';

/**
 * The AWS-specific parameter types CloudFormation accepts inside
 * `AWS::SSM::Parameter::Value<...>` (and, wrapped in `List<...>`, inside
 * `AWS::SSM::Parameter::Value<List<...>>`). Source: the CloudFormation
 * User Guide, "Supported AWS-specific parameter types". CDK synthesizes
 * `Value<AWS::EC2::Image::Id>` for `ec2.MachineImage.fromSsmParameter` and
 * `ssm.StringParameter.valueForTypedStringParameterV2(..., AWS_EC2_IMAGE_ID)`.
 */
const AWS_SPECIFIC_PARAMETER_TYPES: ReadonlySet<string> = new Set([
  'AWS::EC2::AvailabilityZone::Name',
  'AWS::EC2::Image::Id',
  'AWS::EC2::Instance::Id',
  'AWS::EC2::KeyPair::KeyName',
  'AWS::EC2::SecurityGroup::GroupName',
  'AWS::EC2::SecurityGroup::Id',
  'AWS::EC2::Subnet::Id',
  'AWS::EC2::Volume::Id',
  'AWS::EC2::VPC::Id',
  'AWS::Route53::HostedZone::Id',
]);

const SSM_VALUE_PREFIX = 'AWS::SSM::Parameter::Value<';

/**
 * Classify a template parameter `Type` as an SSM-backed value type
 * CloudFormation resolves from Parameter Store at deploy time:
 * `'scalar'` for `Value<String>` / `Value<AWS-specific type>`, `'list'` for
 * `Value<List<String>>` / `Value<CommaDelimitedList>` /
 * `Value<List<AWS-specific type>>`, `undefined` for anything else
 * (including `AWS::SSM::Parameter::Name`, whose `Ref` is the parameter
 * NAME, not its value).
 */
function classifySsmParameterType(type: unknown): 'scalar' | 'list' | undefined {
  if (typeof type !== 'string' || !type.startsWith(SSM_VALUE_PREFIX) || !type.endsWith('>')) {
    return undefined;
  }
  const inner = type.slice(SSM_VALUE_PREFIX.length, -1);
  if (inner === 'String' || AWS_SPECIFIC_PARAMETER_TYPES.has(inner)) return 'scalar';
  if (inner === 'CommaDelimitedList') return 'list';
  if (inner.startsWith('List<') && inner.endsWith('>')) {
    const member = inner.slice('List<'.length, -1);
    if (member === 'String' || AWS_SPECIFIC_PARAMETER_TYPES.has(member)) return 'list';
  }
  return undefined;
}

/**
 * A template `Parameters` entry that points at an SSM parameter and so
 * can be resolved from Parameter Store.
 */
export interface SsmParameterRef {
  /** Logical ID of the CFn parameter (the `Ref` target). */
  logicalId: string;
  /** SSM parameter name, read from the entry's `Default`. */
  ssmName: string;
  /**
   * `true` for the list variants (`Value<List<String>>`,
   * `Value<CommaDelimitedList>`, `Value<List<AWS-specific type>>`): the
   * resolved value is the SSM value split on `,`.
   */
  isList: boolean;
}

/**
 * Result of {@link resolveSsmParameters}: the resolved `logicalId -> value`
 * map plus the subset of logical IDs whose SSM parameter is a
 * `SecureString`. The decrypted SecureString values are routed through
 * docker's value-from-process-env form (`-e KEY`) downstream so they never
 * land on the `docker run` argv (issue #99); the caller threads
 * `secureStringLogicalIds` into the substitution context as
 * `sensitiveParameters` so the env-flag builder can pick the safe form.
 */
export interface ResolvedSsmParameters {
  /**
   * `parameterLogicalId -> resolved value`. A list-typed parameter maps to
   * a `string[]` (the SSM value split on `,`, what a CloudFormation `Ref`
   * to it yields); every other parameter maps to its string value.
   */
  values: Record<string, string | string[]>;
  /** Logical IDs whose SSM `Type` is `SecureString` (decrypted values). */
  secureStringLogicalIds: string[];
}

/**
 * Scan a synthesized template's `Parameters` block for entries whose
 * `Type` is one of the SSM-backed parameter types AND whose `Default`
 * carries a usable SSM parameter name. Pure — no AWS calls.
 *
 * Entries without a non-empty string `Default` are skipped (CDK always
 * synthesizes the parameter name into `Default` for the
 * `valueForStringParameter` shape; a parameter declared without a default
 * has no name we can resolve, so it stays warn-and-drop).
 *
 * Exported for unit testing.
 */
export function collectSsmParameterRefs(
  template: Pick<CloudFormationTemplate, 'Parameters'> | undefined
): SsmParameterRef[] {
  const params = template?.Parameters;
  if (!params) return [];
  const out: SsmParameterRef[] = [];
  for (const [logicalId, entry] of Object.entries(params)) {
    if (!entry || typeof entry !== 'object') continue;
    const kind = classifySsmParameterType(entry.Type);
    if (kind === undefined) continue;
    const isList = kind === 'list';
    const ssmName = entry.Default;
    if (typeof ssmName !== 'string' || ssmName.length === 0) continue;
    out.push({ logicalId, ssmName, isList });
  }
  return out;
}

/**
 * Batch-resolve a set of {@link SsmParameterRef}s via SSM `GetParameters`
 * and return a `logicalId -> resolved value` map. A list-typed parameter
 * resolves to the SSM value split on `,` (a CloudFormation `Ref` to a list
 * parameter yields a list, issue #976).
 *
 * `GetParameters` accepts up to 10 names per call, so the refs are
 * chunked. Names that SSM reports as invalid (`InvalidParameters`) are
 * left out of the result map so the caller falls back to warn-and-drop
 * on the corresponding `Ref`. `WithDecryption: true` is set so Secure
 * String parameters resolve too (matching how CloudFormation resolves
 * the `AWS::SSM::Parameter::Value<String>` type at deploy time).
 *
 * Security note (issue #99): a decrypted SecureString value resolved here
 * would otherwise be baked into the container's `Environment` like any
 * other resolved value and could appear on the `docker run -e KEY=VALUE`
 * argv (visible in host `ps`). To prevent that, the returned
 * {@link ResolvedSsmParameters.secureStringLogicalIds} flags every
 * SecureString parameter; downstream the consuming env keys are routed
 * through docker's value-from-process-env form (`-e KEY`, value supplied
 * via the spawned docker process's env) so the secret never lands on the
 * argv. The value still appears in `docker inspect` Config.Env, which is
 * inherent to container env and matches deployed behavior.
 *
 * Best-effort: a failed `GetParameters` chunk logs a warn and is skipped
 * (the other chunks still contribute their values); the function never
 * throws.
 *
 * `label` is the state-source label (e.g. `--from-cfn-stack`) used to
 * prefix warns so the user can tell which source produced them.
 *
 * Exported for unit testing.
 */
export async function resolveSsmParameters(
  client: SSMClient,
  refs: readonly SsmParameterRef[],
  label: string
): Promise<ResolvedSsmParameters> {
  const out: ResolvedSsmParameters = { values: {}, secureStringLogicalIds: [] };
  if (refs.length === 0) return out;

  const logger = getLogger();

  // GetParameters accepts at most 10 names per call.
  const CHUNK = 10;
  // Map SSM name -> the refs that requested it (multiple logical IDs may
  // point at the same SSM name).
  const byName = new Map<string, SsmParameterRef[]>();
  for (const ref of refs) {
    const list = byName.get(ref.ssmName);
    if (list) list.push(ref);
    else byName.set(ref.ssmName, [ref]);
  }
  // By-ARN requests go in their own batches: a parameter shared from another
  // account may share its plain name with one of this account's, and an entry
  // answers only the requests of the batch that asked for it.
  const byForm = [...byName.keys()];
  const arnNames = byForm.filter((n) => n.startsWith('arn:'));
  const plainNames = byForm.filter((n) => !n.startsWith('arn:'));
  const batches: string[][] = [];
  for (const group of [plainNames, arnNames]) {
    for (let i = 0; i < group.length; i += CHUNK) batches.push(group.slice(i, i + CHUNK));
  }

  for (const names of batches) {
    const asked = new Set(names);
    let resolved: Array<{
      Name?: string | undefined;
      ARN?: string | undefined;
      Selector?: string | undefined;
      Value?: string | undefined;
      Type?: string | undefined;
    }>;
    try {
      const resp = await client.send(
        new GetParametersCommand({ Names: names, WithDecryption: true })
      );
      resolved = resp.Parameters ?? [];
      const invalid = resp.InvalidParameters ?? [];
      if (invalid.length > 0) {
        logger.warn(
          `${label}: SSM GetParameters reported invalid parameter name(s): ${invalid.join(', ')}. ` +
            `Ref to the matching CloudFormation parameter(s) will warn-and-drop (was the SSM parameter created?).`
        );
      }
    } catch (err) {
      // Issue #579. LEVEL: a DEFAULT-level warn, mirrored into the studio log
      // ring. RECONSTRUCTION: this `catch` wraps `client.send(...)`, which
      // resolves the credential chain before the request goes out, so it sees
      // BOTH a `CredentialsProviderError` (whose message can be a
      // `credential_process` command line) and a modeled SSM exception
      // (`AccessDeniedException`, `ParameterNotFound`) whose message IS the
      // diagnosis -- the two-population split `describeAwsFailureForWarn`
      // exists for. It replaces the local `formatSsmError`, which interpolated
      // an UNCLAMPED wire-derived `err.name` and did not flatten.
      logger.warn(
        // The parameter NAMES come from the template's `Default` values, so
        // they land on this default-level warn the same way every other
        // wire-adjacent value does, so each renders through displayIdent (#761).
        `${label}: SSM GetParameters(${names.map((n) => displayIdent(n, { listMember: true, maxCodePoints: 1011 })).join(', ')}) failed: ${describeAwsFailureForWarn(
          err,
          'SSM GetParameters'
        )}. ` +
          `Ref to the matching CloudFormation parameter(s) will warn-and-drop (grant ssm:GetParameters or override via --env-vars).`
      );
      continue;
    }

    for (const p of resolved) {
      if (typeof p.Name !== 'string' || typeof p.Value !== 'string') continue;
      // The key a requester used is not always the response's `Name`: a
      // parameter shared from another account is requested by its full ARN
      // (CloudFormation accepts that as an SSM-typed parameter's Default) and
      // may come back named by `Name` or `ARN`, and a `name:version` /
      // `name:label` request comes back as `Name` plus `Selector`. Match every
      // key the entry answers, so the value lands whichever form comes back,
      // and a selected version never answers the unselected request
      // (go-to-k/cdkd#8411).
      const selector = typeof p.Selector === 'string' ? p.Selector : '';
      const keys = [p.Name, ...(typeof p.ARN === 'string' ? [p.ARN] : [])].map((k) => k + selector);
      const requesters = [
        ...new Set(keys.filter((k) => asked.has(k)).flatMap((k) => byName.get(k) ?? [])),
      ];
      if (requesters.length === 0) continue;
      const isSecure = p.Type === 'SecureString';
      for (const ref of requesters) {
        // A `Ref` to a list-typed SSM parameter yields a LIST in
        // CloudFormation (so `Fn::Select` / `Fn::Join` work over it). SSM
        // returns a StringList value comma-joined, so split it on `,` --
        // CloudFormation's own list delimiter (issue #976).
        out.values[ref.logicalId] = ref.isList ? p.Value.split(',') : p.Value;
        // SecureString values are decrypted (WithDecryption) — flag the
        // logical ID so downstream the consuming env key is kept off the
        // `docker run` argv (issue #99).
        if (isSecure) out.secureStringLogicalIds.push(ref.logicalId);
      }
    }
  }

  return out;
}

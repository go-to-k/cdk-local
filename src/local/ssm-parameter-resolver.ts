import { SSMClient, GetParametersCommand } from '@aws-sdk/client-ssm';
import { getLogger } from '../utils/logger.js';
import { describeAwsFailureForWarn } from './credential-error.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import { displayIdent } from '../utils/ident-display.js';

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

/** `AWS::SSM::Parameter::Name` is excluded: its `Ref` is the parameter name, not the value. */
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

export interface SsmParameterRef {
  logicalId: string;
  ssmName: string;
  isList: boolean;
}

export interface ResolvedSsmParameters {
  values: Record<string, string | string[]>;
  secureStringLogicalIds: string[];
}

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
  const byName = new Map<string, SsmParameterRef[]>();
  for (const ref of refs) {
    const list = byName.get(ref.ssmName);
    if (list) list.push(ref);
    else byName.set(ref.ssmName, [ref]);
  }
  // Batch ARNs apart from plain names: a shared parameter's plain name can collide with a local
  // one.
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
      logger.warn(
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
      // A response may carry the ARN instead of the requested name, and `name:version` /
      // `name:label` comes back as `Name` plus `Selector`.
      const selector = typeof p.Selector === 'string' ? p.Selector : '';
      const keys = [p.Name, ...(typeof p.ARN === 'string' ? [p.ARN] : [])].map((k) => k + selector);
      const requesters = [
        ...new Set(keys.filter((k) => asked.has(k)).flatMap((k) => byName.get(k) ?? [])),
      ];
      if (requesters.length === 0) continue;
      const isSecure = p.Type === 'SecureString';
      for (const ref of requesters) {
        out.values[ref.logicalId] = ref.isList ? p.Value.split(',') : p.Value;
        // SecureString ids are flagged so their decrypted values stay off the `docker run` argv.
        if (isSecure) out.secureStringLogicalIds.push(ref.logicalId);
      }
    }
  }

  return out;
}

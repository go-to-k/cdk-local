import type { ResourceState } from '../types/state.js';
import type { TemplateResource } from '../types/resource.js';
import type { PseudoParameters } from './state-resolver.js';

export interface ImageResolutionContext {
  pseudoParameters?: PseudoParameters;
  stateResources?: Record<string, ResourceState>;
  stateRegion?: string;
  /**
   * Set when the record's IAM roles are the emulator's but the role is assumed in real AWS (mixed
   * mode), so they must be ignored.
   */
  ignoreStateForRoles?: boolean;
  roleRecordRealSideUnread?: boolean;
  /**
   * In mixed mode, a role record not listed here is the emulator's and must not be used for a role
   * assumed in real AWS.
   */
  stateRealSideLogicalIds?: readonly string[];
  stateParameters?: Record<string, string | string[]>;
  /** SecureString parameter IDs: env values using them must be kept off the `docker run` argv. */
  stateSensitiveParameters?: readonly string[];
  stateLoadFailureMessage?: string;
  /**
   * Per container name; an entry replaces the state* resource, parameter and failure fields for
   * env/secrets only, never for Image.
   */
  containerStates?: Readonly<Record<string, ContainerStateContext>>;
}

export type ContainerStateContext = Pick<
  ImageResolutionContext,
  'stateResources' | 'stateParameters' | 'stateSensitiveParameters' | 'stateLoadFailureMessage'
>;

export function contextForContainer(
  context: ImageResolutionContext | undefined,
  containerName: string
): ImageResolutionContext | undefined {
  if (!context?.containerStates || !Object.hasOwn(context.containerStates, containerName)) {
    return context;
  }
  return {
    ...(context.pseudoParameters && { pseudoParameters: context.pseudoParameters }),
    ...context.containerStates[containerName],
  };
}

export function formatStateRemedy(context: ImageResolutionContext | undefined): string {
  if (context?.stateLoadFailureMessage) {
    return (
      `the state-source attempt failed: ${context.stateLoadFailureMessage}; ` +
      'verify the stack name (try --from-cfn-stack <deployed-name> if it differs ' +
      'from the synthesized name) and that --region / --profile target the right account'
    );
  }
  return 'pass --from-cfn-stack to load the deployed stack state';
}

export function formatSameStackRepoGap(
  context: ImageResolutionContext | undefined,
  repoLogicalId: string,
  cliName: string
): string {
  if (context?.stateResources && !Object.hasOwn(context.stateResources, repoLogicalId)) {
    return (
      'The loaded stack state has no record of the repository — deploy the stack if the ' +
      'repository is missing, or check that the selected state source reads it'
    );
  }
  return `${cliName} cannot resolve the repository URI without state — ${formatStateRemedy(context)}`;
}

/**
 * Most-specific prefix first. Commercial is deliberately the fallback, not a row, so new
 * commercial regions resolve.
 */
export const PARTITION_TABLE: ReadonlyArray<{
  regionPrefix: string;
  partition: string;
  urlSuffix: string;
}> = [
  { regionPrefix: 'cn-', partition: 'aws-cn', urlSuffix: 'amazonaws.com.cn' },
  { regionPrefix: 'us-gov-', partition: 'aws-us-gov', urlSuffix: 'amazonaws.com' },
  { regionPrefix: 'us-isob-', partition: 'aws-iso-b', urlSuffix: 'sc2s.sgov.gov' },
  { regionPrefix: 'us-isof-', partition: 'aws-iso-f', urlSuffix: 'csp.hci.ic.gov' },
  { regionPrefix: 'us-iso-', partition: 'aws-iso', urlSuffix: 'c2s.ic.gov' },
  { regionPrefix: 'eu-isoe-', partition: 'aws-iso-e', urlSuffix: 'cloud.adc-e.uk' },
  { regionPrefix: 'eusc-', partition: 'aws-eusc', urlSuffix: 'amazonaws.eu' },
];

export function derivePartitionAndUrlSuffix(region: string): {
  partition: string;
  urlSuffix: string;
} {
  const normalized = region.toLowerCase();
  for (const row of PARTITION_TABLE) {
    if (normalized.startsWith(row.regionPrefix)) {
      return { partition: row.partition, urlSuffix: row.urlSuffix };
    }
  }
  return { partition: 'aws', urlSuffix: 'amazonaws.com' };
}

export function derivePseudoParametersFromRegion(
  region: string | undefined,
  accountId?: string
): { accountId?: string; region: string; partition: string; urlSuffix: string } | undefined {
  if (!region || typeof region !== 'string' || region.length === 0) return undefined;
  const { partition, urlSuffix } = derivePartitionAndUrlSuffix(region);
  return {
    ...(accountId !== undefined && { accountId }),
    // Return region verbatim: lower-casing it would change what `${AWS::Region}` substitutes.
    region,
    partition,
    urlSuffix,
  };
}

export type FnJoinResolveOutcome =
  | { kind: 'not-applicable' }
  | { kind: 'resolved'; uri: string }
  | { kind: 'needs-state'; repoLogicalId: string }
  | { kind: 'unsupported-join'; reason: string };

export function tryResolveImageFnJoin(
  raw: unknown,
  resources: Record<string, TemplateResource>,
  context: ImageResolutionContext | undefined
): FnJoinResolveOutcome {
  if (!raw || typeof raw !== 'object') return { kind: 'not-applicable' };
  const obj = raw as Record<string, unknown>;
  const arg = obj['Fn::Join'];
  if (arg === undefined) return { kind: 'not-applicable' };

  if (!Array.isArray(arg) || arg.length !== 2 || !Array.isArray(arg[1])) {
    return { kind: 'unsupported-join', reason: 'Fn::Join must be [delimiter, [elements]]' };
  }
  const [delimiter, elements] = arg as [unknown, unknown[]];
  if (typeof delimiter !== 'string') {
    return {
      kind: 'unsupported-join',
      reason: `Fn::Join delimiter must be a string, got ${typeof delimiter}`,
    };
  }

  const repoLogicalId = findEcrRepositoryRefInTree(elements, resources);

  const stateResources = context?.stateResources;
  if (repoLogicalId && !stateResources) {
    return { kind: 'needs-state', repoLogicalId };
  }

  const parts: string[] = [];
  const missingRecords: string[] = [];
  for (const element of elements) {
    const r = resolveImageIntrinsic(element, resources, context, missingRecords);
    if (r === undefined) {
      if (!repoLogicalId) return { kind: 'not-applicable' };
      // Report only repos the walk actually evaluated: a join can resolve without a missing record
      // (Fn::Select picking a literal).
      const missing = missingRecords[0];
      if (missing !== undefined) return { kind: 'needs-state', repoLogicalId: missing };
      return {
        kind: 'unsupported-join',
        reason: 'one or more Fn::Join elements could not be resolved',
      };
    }
    parts.push(r);
  }

  return { kind: 'resolved', uri: parts.join(delimiter) };
}

function findEcrRepositoryRefInTree(
  node: unknown,
  resources: Record<string, TemplateResource>
): string | undefined {
  if (node === null || node === undefined) return undefined;
  if (typeof node === 'string' || typeof node === 'number' || typeof node === 'boolean') {
    return undefined;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findEcrRepositoryRefInTree(item, resources);
      if (hit) return hit;
    }
    return undefined;
  }
  if (typeof node !== 'object') return undefined;
  const obj = node as Record<string, unknown>;

  if (typeof obj['Ref'] === 'string') {
    const target = obj['Ref'];
    if (resources[target]?.Type === 'AWS::ECR::Repository') return target;
    return undefined;
  }

  const getAtt = obj['Fn::GetAtt'];
  if (getAtt !== undefined) {
    let lid: string | undefined;
    if (Array.isArray(getAtt) && typeof getAtt[0] === 'string') lid = getAtt[0];
    else if (typeof getAtt === 'string') lid = getAtt.split('.')[0];
    if (lid && resources[lid]?.Type === 'AWS::ECR::Repository') return lid;
    return undefined;
  }

  for (const value of Object.values(obj)) {
    const hit = findEcrRepositoryRefInTree(value, resources);
    if (hit) return hit;
  }
  return undefined;
}

function resolveImageIntrinsic(
  node: unknown,
  resources: Record<string, TemplateResource>,
  context: ImageResolutionContext | undefined,
  missingRecords?: string[]
): string | undefined {
  const v = resolveImageIntrinsicAny(node, resources, context, missingRecords);
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return undefined;
}

function resolveImageIntrinsicAny(
  node: unknown,
  resources: Record<string, TemplateResource>,
  context: ImageResolutionContext | undefined,
  missingRecords?: string[]
): string | number | boolean | string[] | undefined {
  if (node === null || node === undefined) return undefined;
  if (typeof node === 'string' || typeof node === 'number' || typeof node === 'boolean') {
    return node;
  }
  if (Array.isArray(node)) {
    return undefined;
  }
  if (typeof node !== 'object') return undefined;
  const obj = node as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== 1) return undefined;
  const intrinsic = keys[0]!;
  const arg = obj[intrinsic];

  if (intrinsic === 'Ref') {
    if (typeof arg !== 'string') return undefined;
    if (arg.startsWith('AWS::')) {
      const p = context?.pseudoParameters;
      if (!p) return undefined;
      if (arg === 'AWS::URLSuffix') return p.urlSuffix;
      if (arg === 'AWS::Partition') return p.partition;
      if (arg === 'AWS::Region') return p.region;
      if (arg === 'AWS::AccountId') return p.accountId;
      return undefined;
    }
    const refResource = resources[arg];
    if (refResource?.Type !== 'AWS::ECR::Repository') return undefined;
    const stateResources = context?.stateResources;
    if (!stateResources || !Object.hasOwn(stateResources, arg)) {
      if (stateResources) missingRecords?.push(arg);
      return undefined;
    }
    return stateResources[arg]!.physicalId;
  }

  if (intrinsic === 'Fn::GetAtt') {
    let logicalId: string | undefined;
    let attr: string | undefined;
    if (
      Array.isArray(arg) &&
      arg.length === 2 &&
      typeof arg[0] === 'string' &&
      typeof arg[1] === 'string'
    ) {
      logicalId = arg[0];
      attr = arg[1];
    } else if (typeof arg === 'string') {
      const dot = arg.indexOf('.');
      if (dot > 0 && dot < arg.length - 1) {
        logicalId = arg.slice(0, dot);
        attr = arg.slice(dot + 1);
      }
    }
    if (!logicalId || !attr) return undefined;
    if (resources[logicalId]?.Type !== 'AWS::ECR::Repository') return undefined;
    if (context?.stateResources && !Object.hasOwn(context.stateResources, logicalId)) {
      missingRecords?.push(logicalId);
      return undefined;
    }
    const cached = context?.stateResources?.[logicalId]?.attributes?.[attr];
    if (typeof cached === 'string' && cached.length > 0) return cached;
    // `--from-cfn-stack` state has physical IDs only (ListStackResources), so synthesize the
    // same-stack repo's Arn / RepositoryUri.
    const physicalId = context?.stateResources?.[logicalId]?.physicalId;
    const p = context?.pseudoParameters;
    if (physicalId && p?.region && p.accountId) {
      if (attr === 'Arn' && p.partition) {
        return `arn:${p.partition}:ecr:${p.region}:${p.accountId}:repository/${physicalId}`;
      }
      if (attr === 'RepositoryUri' && p.urlSuffix) {
        return `${p.accountId}.dkr.ecr.${p.region}.${p.urlSuffix}/${physicalId}`;
      }
    }
    return undefined;
  }

  if (intrinsic === 'Fn::Split') {
    if (!Array.isArray(arg) || arg.length !== 2) return undefined;
    const argArr = arg as unknown[];
    const delim = argArr[0];
    if (typeof delim !== 'string') return undefined;
    const src = resolveImageIntrinsicAny(argArr[1], resources, context, missingRecords);
    if (typeof src !== 'string') return undefined;
    return src.split(delim);
  }

  if (intrinsic === 'Fn::Select') {
    if (!Array.isArray(arg) || arg.length !== 2) return undefined;
    const argArr = arg as unknown[];
    const rawIndex = argArr[0];
    let index: number | undefined;
    if (typeof rawIndex === 'number') {
      index = rawIndex;
    } else if (typeof rawIndex === 'string' && /^-?\d+$/.test(rawIndex)) {
      index = Number.parseInt(rawIndex, 10);
    }
    if (index === undefined || !Number.isFinite(index)) return undefined;
    const list = resolveImageIntrinsicAny(argArr[1], resources, context, missingRecords);
    if (Array.isArray(list)) {
      if (index < 0 || index >= list.length) return undefined;
      const picked = list[index];
      if (typeof picked === 'string') return picked;
      return undefined;
    }
    if (Array.isArray(argArr[1])) {
      const listLiteral = argArr[1] as unknown[];
      if (index < 0 || index >= listLiteral.length) return undefined;
      return resolveImageIntrinsic(listLiteral[index], resources, context, missingRecords);
    }
    return undefined;
  }

  if (intrinsic === 'Fn::Join') {
    if (!Array.isArray(arg) || arg.length !== 2) return undefined;
    const [delim, parts] = arg as [unknown, unknown];
    if (typeof delim !== 'string' || !Array.isArray(parts)) return undefined;
    const resolved: string[] = [];
    for (const part of parts) {
      const r = resolveImageIntrinsic(part, resources, context, missingRecords);
      if (r === undefined) return undefined;
      resolved.push(r);
    }
    return resolved.join(delim);
  }

  if (intrinsic === 'Fn::Sub') {
    let template: string | undefined;
    if (typeof arg === 'string') template = arg;
    else if (Array.isArray(arg) && typeof arg[0] === 'string') template = arg[0];
    if (template === undefined) return undefined;
    const out = substituteImagePlaceholders(template, resources, context);
    if (out.includes('${')) return undefined;
    return out;
  }

  return undefined;
}

export function substituteImagePlaceholders(
  flat: string,
  resources: Record<string, TemplateResource>,
  context: ImageResolutionContext | undefined
): string {
  if (!flat.includes('${')) return flat;
  return flat.replace(/\$\{([^}]+)\}/g, (full, key: string) => {
    if (context?.pseudoParameters) {
      if (key === 'AWS::AccountId' && context.pseudoParameters.accountId) {
        return context.pseudoParameters.accountId;
      }
      if (key === 'AWS::Region' && context.pseudoParameters.region) {
        return context.pseudoParameters.region;
      }
      if (key === 'AWS::Partition' && context.pseudoParameters.partition) {
        return context.pseudoParameters.partition;
      }
      if (key === 'AWS::URLSuffix' && context.pseudoParameters.urlSuffix) {
        return context.pseudoParameters.urlSuffix;
      }
    }
    if (context?.stateResources) {
      const dot = key.indexOf('.');
      const logicalId = dot === -1 ? key : key.slice(0, dot);
      const refResource = resources[logicalId];
      const stateEntry = context.stateResources[logicalId];
      if (refResource?.Type === 'AWS::ECR::Repository' && stateEntry) {
        if (dot === -1) {
          return stateEntry.physicalId;
        }
        const attr = key.slice(dot + 1);
        const cached = stateEntry.attributes?.[attr];
        if (typeof cached === 'string') return cached;
      }
    }
    return full;
  });
}

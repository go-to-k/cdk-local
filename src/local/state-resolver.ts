import { describeAwsFailureForWarn } from './credential-error.js';
import { displayUntrustedValue } from '../utils/assembly-path.js';
import { displayIdent } from '../utils/ident-display.js';
import type { ResourceState } from '../types/state.js';
import { defineOwnKey } from '../utils/own-keys.js';
import { containsDynamicReference } from './dynamic-reference-resolver.js';
import type { AwsEmulatorWorkload } from '../utils/aws-proxy.js';
import { crossStackSecretCheckOf, watchResolved } from './cross-stack-secret-check.js';
import { readsCredentialAttribute, readsSecretCapableAttribute } from './secret-attributes.js';
import { attributeReadbackFailure } from './state-attribute-readback.js';

export type StateSubstitutionResult =
  | { kind: 'literal'; value: string | number | boolean }
  | { kind: 'unresolved'; reason: string };

export interface PseudoParameters {
  accountId?: string;
  region?: string;
  partition?: string;
  urlSuffix?: string;
  /**
   * The DEPLOYED stack name: `--from-cfn-stack <name>` if given, else the synthesized physical
   * stack name.
   */
  stackName?: string;
}

/** Implementations are best-effort: on an AWS failure, return undefined rather than throw. */
export interface CrossStackResolver {
  resolveImport(exportName: string): Promise<string | undefined>;
  resolveGetStackOutput(
    producerStack: string,
    producerRegion: string,
    outputName: string
  ): Promise<string | undefined>;
  /** The ECS cross-stack post-pass uses the judged variants only when the resolver has BOTH. */
  resolveImportJudged?(exportName: string): Promise<JudgedCrossStackValue>;
  resolveGetStackOutputJudged?(
    producerStack: string,
    producerRegion: string,
    outputName: string
  ): Promise<JudgedCrossStackValue>;
}

/**
 * Every verdict fails closed: `unreadable` and `stale` values are handled as secrets, like
 * `secret`.
 */
export type CrossStackSecretVerdict = 'secret' | 'unreadable' | 'stale';

export interface JudgedCrossStackValue {
  value: string | undefined;
  /** Absent: the value holds none of the producer's secrets. */
  verdict?: CrossStackSecretVerdict | undefined;
  /** Printed in the refusal: name stacks only, never a value. */
  detail?: string | undefined;
}

export interface SubstitutionContext {
  resources: Record<string, ResourceState>;
  parameters?: Record<string, string | string[]>;
  sensitiveParameters?: ReadonlySet<string>;
  onSensitiveParameterConsumed?: (logicalId: string) => void;
  onDynamicReferenceResolved?: () => void;
  pseudoParameters?: PseudoParameters;
  crossStackResolver?: CrossStackResolver;
  consumerRegion?: string;
  /**
   * Resolves `{{resolve:...}}` against the PRODUCER's region; must throw on failure, never fall
   * back to the token.
   */
  resolveDynamicReferences?: (
    value: string,
    producerRegion: string,
    workload?: AwsEmulatorWorkload
  ) => Promise<string>;
}

export function substituteAgainstState(
  value: unknown,
  contextOrResources: SubstitutionContext | Record<string, ResourceState>
): StateSubstitutionResult {
  const context: SubstitutionContext = isContext(contextOrResources)
    ? contextOrResources
    : { resources: contextOrResources };

  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return { kind: 'literal', value };
  }

  if (value === null || typeof value !== 'object') {
    return {
      kind: 'unresolved',
      reason: `unsupported value type: ${value === null ? 'null' : typeof value}`,
    };
  }

  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== 1) {
    return {
      kind: 'unresolved',
      reason: `expected an intrinsic with one key, got ${keys.length} keys`,
    };
  }

  const intrinsic = keys[0]!;
  const arg = obj[intrinsic];

  if (intrinsic === 'Ref') {
    return resolveRef(arg, context);
  }
  if (intrinsic === 'Fn::GetAtt') {
    return resolveGetAtt(arg, context);
  }
  if (intrinsic === 'Fn::Sub') {
    return resolveSub(arg, context);
  }
  if (intrinsic === 'Fn::Join') {
    return resolveJoin(arg, context);
  }
  if (intrinsic === 'Fn::Select') {
    return resolveSelect(arg, context);
  }
  if (intrinsic === 'Fn::Split') {
    return {
      kind: 'unresolved',
      reason: `Fn::Split returns an array, which is not a valid env-var value (use Fn::Select to pick one element)`,
    };
  }

  return {
    kind: 'unresolved',
    reason: `unsupported intrinsic ${displayIdent(intrinsic)} (supported: Ref, Fn::GetAtt, Fn::Sub, Fn::Join, Fn::Select, Fn::Split)`,
  };
}

function isContext(
  v: SubstitutionContext | Record<string, ResourceState>
): v is SubstitutionContext {
  if (typeof v !== 'object' || v === null) return false;
  const r = (v as Record<string, unknown>)['resources'];
  if (r === undefined) return false;
  if (typeof r !== 'object' || r === null) return false;
  // A bare resources map can have a logical ID `resources`; `physicalId` tells it apart from a
  // context.
  return !('physicalId' in r);
}

function resolveRef(arg: unknown, context: SubstitutionContext): StateSubstitutionResult {
  if (typeof arg !== 'string' || arg.length === 0) {
    return { kind: 'unresolved', reason: `Ref expects a non-empty logical ID, got ${typeof arg}` };
  }
  if (arg.startsWith('AWS::')) {
    return resolvePseudoParameter(arg, context.pseudoParameters);
  }
  const resource = context.resources[arg];
  if (resource) {
    return { kind: 'literal', value: resource.physicalId };
  }
  const parameterValue = context.parameters?.[arg];
  if (parameterValue !== undefined) {
    if (Array.isArray(parameterValue)) {
      return {
        kind: 'unresolved',
        reason:
          `Ref ${displayIdent(arg)}: the parameter is a list, which is not a valid string value ` +
          `(use Fn::Select to pick one element or Fn::Join to join it)`,
      };
    }
    if (context.sensitiveParameters?.has(arg)) {
      context.onSensitiveParameterConsumed?.(arg);
    }
    return { kind: 'literal', value: parameterValue };
  }
  return {
    kind: 'unresolved',
    reason:
      `Ref ${displayIdent(arg)}: no record in the state source ` +
      `(was the resource deployed, or is it a CloudFormation parameter that could not be resolved — ` +
      `e.g. an SSM-backed AWS::SSM::Parameter::Value parameter whose SSM value was not readable?)`,
  };
}

function resolvePseudoParameter(
  name: string,
  pseudo: PseudoParameters | undefined
): StateSubstitutionResult {
  if (!pseudo) {
    return {
      kind: 'unresolved',
      reason: `Ref ${displayIdent(name)}: pseudo parameter not supplied (need an active state source, e.g. --from-cfn-stack)`,
    };
  }
  switch (name) {
    case 'AWS::AccountId':
      if (pseudo.accountId !== undefined) return { kind: 'literal', value: pseudo.accountId };
      break;
    case 'AWS::Region':
      if (pseudo.region !== undefined) return { kind: 'literal', value: pseudo.region };
      break;
    case 'AWS::Partition':
      if (pseudo.partition !== undefined) return { kind: 'literal', value: pseudo.partition };
      break;
    case 'AWS::URLSuffix':
      if (pseudo.urlSuffix !== undefined) return { kind: 'literal', value: pseudo.urlSuffix };
      break;
    case 'AWS::StackName':
      if (pseudo.stackName !== undefined) return { kind: 'literal', value: pseudo.stackName };
      break;
    default:
      return {
        kind: 'unresolved',
        reason: `Ref ${displayIdent(name)}: pseudo parameter not supported (supported: AWS::AccountId, AWS::Region, AWS::Partition, AWS::URLSuffix, AWS::StackName)`,
      };
  }
  return {
    kind: 'unresolved',
    reason: `Ref ${displayIdent(name)}: pseudo parameter value not resolved`,
  };
}

function resolveGetAtt(arg: unknown, context: SubstitutionContext): StateSubstitutionResult {
  let logicalId: string;
  let attr: string;
  if (Array.isArray(arg) && arg.length === 2 && typeof arg[0] === 'string') {
    logicalId = arg[0];
    if (typeof arg[1] !== 'string') {
      return {
        kind: 'unresolved',
        reason: `Fn::GetAtt's second arg must be a string attribute name, got ${typeof arg[1]} (nested intrinsics in attribute names are not supported)`,
      };
    }
    attr = arg[1];
  } else if (typeof arg === 'string') {
    const dot = arg.indexOf('.');
    if (dot <= 0 || dot === arg.length - 1) {
      return {
        kind: 'unresolved',
        reason: `Fn::GetAtt string form must be '<LogicalId>.<Attribute>', got ${displayIdent(arg)}`,
      };
    }
    logicalId = arg.slice(0, dot);
    attr = arg.slice(dot + 1);
  } else {
    return {
      kind: 'unresolved',
      reason: `Fn::GetAtt expects [LogicalId, Attribute] or 'LogicalId.Attribute', got ${
        Array.isArray(arg) ? `array of length ${arg.length}` : typeof arg
      }`,
    };
  }

  const resource = context.resources[logicalId];
  if (!resource) {
    return {
      kind: 'unresolved',
      reason: `Fn::GetAtt ${displayIdent(`${logicalId}.${attr}`)}: no record in the state source`,
    };
  }
  const cached = resource.attributes?.[attr];
  if (cached === undefined) {
    const readback = attributeReadbackFailure(resource, attr);
    return {
      kind: 'unresolved',
      reason:
        `Fn::GetAtt ${displayIdent(`${logicalId}.${attr}`)}: attribute not captured in the state source at deploy time` +
        (readback === undefined
          ? ''
          : `, and reading it from the deployed resource failed: ${readback}`),
    };
  }
  if (typeof cached === 'string' || typeof cached === 'number' || typeof cached === 'boolean') {
    return { kind: 'literal', value: cached };
  }
  return { kind: 'literal', value: JSON.stringify(cached) };
}

function resolveSub(arg: unknown, context: SubstitutionContext): StateSubstitutionResult {
  let template: string;
  let bindings: Record<string, unknown> = {};

  if (typeof arg === 'string') {
    template = arg;
  } else if (
    Array.isArray(arg) &&
    arg.length === 2 &&
    typeof arg[0] === 'string' &&
    arg[1] !== null &&
    typeof arg[1] === 'object' &&
    !Array.isArray(arg[1])
  ) {
    template = arg[0];
    bindings = arg[1] as Record<string, unknown>;
  } else {
    return {
      kind: 'unresolved',
      reason: `Fn::Sub expects a string or [string, object], got ${
        Array.isArray(arg) ? 'malformed array' : typeof arg
      }`,
    };
  }

  const placeholderRegex = /\$\{([^}]+)\}/g;
  const placeholders: string[] = [];
  template.replace(placeholderRegex, (_, key: string) => {
    placeholders.push(key);
    return '';
  });

  const resolutions = new Map<string, string>();
  for (const placeholder of placeholders) {
    if (resolutions.has(placeholder)) continue;

    if (placeholder in bindings) {
      const sub = substituteAgainstState(bindings[placeholder], context);
      if (sub.kind !== 'literal') {
        return {
          kind: 'unresolved',
          reason: `Fn::Sub placeholder \${${displayIdent(placeholder)}}: ${sub.reason}`,
        };
      }
      resolutions.set(placeholder, String(sub.value));
      continue;
    }

    if (placeholder.startsWith('AWS::')) {
      const sub = resolvePseudoParameter(placeholder, context.pseudoParameters);
      if (sub.kind !== 'literal') {
        return {
          kind: 'unresolved',
          reason: `Fn::Sub placeholder \${${displayIdent(placeholder)}}: ${sub.reason}`,
        };
      }
      resolutions.set(placeholder, String(sub.value));
      continue;
    }

    const dot = placeholder.indexOf('.');
    if (dot === -1) {
      const sub = resolveRef(placeholder, context);
      if (sub.kind !== 'literal') {
        return {
          kind: 'unresolved',
          reason: `Fn::Sub placeholder \${${displayIdent(placeholder)}}: ${sub.reason}`,
        };
      }
      resolutions.set(placeholder, String(sub.value));
    } else {
      const sub = resolveGetAtt(placeholder, context);
      if (sub.kind !== 'literal') {
        return {
          kind: 'unresolved',
          reason: `Fn::Sub placeholder \${${displayIdent(placeholder)}}: ${sub.reason}`,
        };
      }
      resolutions.set(placeholder, String(sub.value));
    }
  }

  const out = template.replace(placeholderRegex, (_, key: string) => {
    return resolutions.get(key) ?? '';
  });
  return { kind: 'literal', value: out };
}

function resolveJoin(arg: unknown, context: SubstitutionContext): StateSubstitutionResult {
  if (!Array.isArray(arg) || arg.length !== 2) {
    return {
      kind: 'unresolved',
      reason: `Fn::Join expects [delimiter, [elements]], got ${
        Array.isArray(arg) ? `array of length ${arg.length}` : typeof arg
      }`,
    };
  }
  const [delimiterRaw, elementsArg] = arg as [unknown, unknown];
  if (typeof delimiterRaw !== 'string') {
    return {
      kind: 'unresolved',
      reason: `Fn::Join delimiter must be a string, got ${typeof delimiterRaw}`,
    };
  }

  if (!Array.isArray(elementsArg)) {
    const list = resolveAny(elementsArg, context);
    if (list.kind === 'unresolved') {
      return { kind: 'unresolved', reason: `Fn::Join list: ${list.reason}` };
    }
    if (!Array.isArray(list.value)) {
      return {
        kind: 'unresolved',
        reason: `Fn::Join list must resolve to an array, got ${typeof list.value}`,
      };
    }
    return { kind: 'literal', value: list.value.join(delimiterRaw) };
  }
  const elements = elementsArg;

  // Scalar resolver on purpose, not `resolveAny`: `Fn::Join` of arrays is not valid
  // CloudFormation.
  const parts: string[] = [];
  for (let i = 0; i < elements.length; i += 1) {
    const sub = substituteAgainstState(elements[i], context);
    if (sub.kind !== 'literal') {
      return {
        kind: 'unresolved',
        reason: `Fn::Join element [${i}]: ${sub.reason}`,
      };
    }
    parts.push(String(sub.value));
  }
  return { kind: 'literal', value: parts.join(delimiterRaw) };
}

function resolveSelect(arg: unknown, context: SubstitutionContext): StateSubstitutionResult {
  if (!Array.isArray(arg) || arg.length !== 2) {
    return {
      kind: 'unresolved',
      reason: `Fn::Select expects [index, list], got ${
        Array.isArray(arg) ? `array of length ${arg.length}` : typeof arg
      }`,
    };
  }
  const [rawIndex, listArg] = arg as [unknown, unknown];

  let index: number | undefined;
  if (typeof rawIndex === 'number') {
    index = rawIndex;
  } else if (typeof rawIndex === 'string' && /^-?\d+$/.test(rawIndex)) {
    index = Number.parseInt(rawIndex, 10);
  }
  if (index === undefined || !Number.isFinite(index)) {
    return {
      kind: 'unresolved',
      reason: `Fn::Select index must be a finite number (or numeric string), got ${typeof rawIndex}`,
    };
  }
  if (index < 0) {
    return {
      kind: 'unresolved',
      reason: `Fn::Select index must be non-negative, got ${index}`,
    };
  }

  const list = resolveAny(listArg, context);
  if (list.kind === 'unresolved') {
    return {
      kind: 'unresolved',
      reason: `Fn::Select list: ${list.reason}`,
    };
  }

  if (Array.isArray(list.value)) {
    if (index >= list.value.length) {
      return {
        kind: 'unresolved',
        reason: `Fn::Select index ${index} out of bounds (list length ${list.value.length})`,
      };
    }
    const picked = list.value[index]!;
    return { kind: 'literal', value: picked };
  }

  return {
    kind: 'unresolved',
    reason: `Fn::Select list must resolve to an array, got ${typeof list.value}`,
  };
}

function resolveSplitAsArray(
  arg: unknown,
  context: SubstitutionContext
): { kind: 'literal'; value: string[] } | { kind: 'unresolved'; reason: string } {
  if (!Array.isArray(arg) || arg.length !== 2) {
    return {
      kind: 'unresolved',
      reason: `Fn::Split expects [delimiter, string], got ${
        Array.isArray(arg) ? `array of length ${arg.length}` : typeof arg
      }`,
    };
  }
  const [delim, src] = arg as [unknown, unknown];
  if (typeof delim !== 'string') {
    return {
      kind: 'unresolved',
      reason: `Fn::Split delimiter must be a string, got ${typeof delim}`,
    };
  }
  const sub = substituteAgainstState(src, context);
  if (sub.kind !== 'literal') {
    return {
      kind: 'unresolved',
      reason: `Fn::Split string argument: ${sub.reason}`,
    };
  }
  if (typeof sub.value !== 'string') {
    return {
      kind: 'unresolved',
      reason: `Fn::Split string argument must resolve to a string, got ${typeof sub.value}`,
    };
  }
  return { kind: 'literal', value: sub.value.split(delim) };
}

function resolveAny(
  value: unknown,
  context: SubstitutionContext
):
  | { kind: 'literal'; value: string | number | boolean | string[] }
  | { kind: 'unresolved'; reason: string } {
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (let i = 0; i < value.length; i += 1) {
      const sub = substituteAgainstState(value[i], context);
      if (sub.kind !== 'literal') {
        return {
          kind: 'unresolved',
          reason: `list element [${i}]: ${sub.reason}`,
        };
      }
      out.push(String(sub.value));
    }
    return { kind: 'literal', value: out };
  }

  if (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value as Record<string, unknown>).length === 1 &&
    Object.prototype.hasOwnProperty.call(value, 'Fn::Split')
  ) {
    return resolveSplitAsArray((value as Record<string, unknown>)['Fn::Split'], context);
  }

  if (
    value !== null &&
    typeof value === 'object' &&
    Object.keys(value as Record<string, unknown>).length === 1 &&
    Object.prototype.hasOwnProperty.call(value, 'Ref')
  ) {
    const target = (value as Record<string, unknown>)['Ref'];
    if (typeof target === 'string' && !context.resources[target]) {
      const parameterValue = context.parameters?.[target];
      if (Array.isArray(parameterValue)) {
        if (context.sensitiveParameters?.has(target)) {
          context.onSensitiveParameterConsumed?.(target);
        }
        return { kind: 'literal', value: [...parameterValue] };
      }
    }
  }

  if (
    value !== null &&
    typeof value === 'object' &&
    Object.keys(value as Record<string, unknown>).length === 1 &&
    Object.prototype.hasOwnProperty.call(value, 'Fn::GetAtt')
  ) {
    const list = getAttList((value as Record<string, unknown>)['Fn::GetAtt'], context);
    if (list !== undefined) return { kind: 'literal', value: list };
  }

  return substituteAgainstState(value, context);
}

function getAttList(arg: unknown, context: SubstitutionContext): string[] | undefined {
  let logicalId: string | undefined;
  let attr: string | undefined;
  if (
    Array.isArray(arg) &&
    arg.length === 2 &&
    typeof arg[0] === 'string' &&
    typeof arg[1] === 'string'
  ) {
    [logicalId, attr] = [arg[0], arg[1]];
  } else if (typeof arg === 'string') {
    const dot = arg.indexOf('.');
    if (dot > 0 && dot < arg.length - 1)
      [logicalId, attr] = [arg.slice(0, dot), arg.slice(dot + 1)];
  }
  if (logicalId === undefined || attr === undefined) return undefined;
  const resource = Object.hasOwn(context.resources, logicalId)
    ? context.resources[logicalId]
    : undefined;
  const recorded = resource?.attributes;
  const value = recorded && Object.hasOwn(recorded, attr) ? recorded[attr] : undefined;
  if (!Array.isArray(value)) return undefined;
  if (
    !value.every((v) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')
  ) {
    return undefined;
  }
  return value.map(String);
}

export async function substituteAgainstStateAsync(
  value: unknown,
  contextOrResources: SubstitutionContext | Record<string, ResourceState>
): Promise<StateSubstitutionResult> {
  const context: SubstitutionContext = isContext(contextOrResources)
    ? contextOrResources
    : { resources: contextOrResources };

  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return { kind: 'literal', value };
  }

  if (value === null || typeof value !== 'object') {
    return {
      kind: 'unresolved',
      reason: `unsupported value type: ${value === null ? 'null' : typeof value}`,
    };
  }

  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== 1) {
    return {
      kind: 'unresolved',
      reason: `expected an intrinsic with one key, got ${keys.length} keys`,
    };
  }

  const intrinsic = keys[0]!;
  const arg = obj[intrinsic];

  if (
    intrinsic === 'Ref' ||
    intrinsic === 'Fn::GetAtt' ||
    intrinsic === 'Fn::Sub' ||
    intrinsic === 'Fn::Join' ||
    intrinsic === 'Fn::Select' ||
    intrinsic === 'Fn::Split'
  ) {
    if (!containsCrossStackIntrinsic(value)) return substituteAgainstState(value, context);
    const rewritten = await resolveNestedCrossStack(value, context);
    if ('reason' in rewritten) return { kind: 'unresolved', reason: rewritten.reason };
    return substituteAgainstState(rewritten.value, context);
  }

  if (intrinsic === 'Fn::ImportValue') {
    return resolveImportValueAsync(arg, context);
  }
  if (intrinsic === 'Fn::GetStackOutput') {
    return resolveGetStackOutputAsync(arg, context);
  }

  return {
    kind: 'unresolved',
    reason: `unsupported intrinsic ${displayIdent(intrinsic)} (supported: Ref, Fn::GetAtt, Fn::Sub, Fn::Join, Fn::Select, Fn::Split, Fn::ImportValue, Fn::GetStackOutput)`,
  };
}

function isCrossStackNode(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.hasOwn(value, 'Fn::ImportValue') || Object.hasOwn(value, 'Fn::GetStackOutput');
}

export function containsCrossStackIntrinsic(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(containsCrossStackIntrinsic);
  if (isCrossStackNode(value)) return true;
  return Object.values(value as Record<string, unknown>).some(containsCrossStackIntrinsic);
}

async function resolveNestedCrossStack(
  value: unknown,
  context: SubstitutionContext
): Promise<{ value: unknown } | { reason: string }> {
  if (!containsCrossStackIntrinsic(value)) return { value };
  if (isCrossStackNode(value)) {
    const sub = await substituteAgainstStateAsync(value, context);
    return sub.kind === 'literal' ? { value: sub.value } : { reason: sub.reason };
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const r = await resolveNestedCrossStack(item, context);
      if ('reason' in r) return r;
      out.push(r.value);
    }
    return { value: out };
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const r = await resolveNestedCrossStack(item, context);
    if ('reason' in r) return r;
    // Own-key write: a `__proto__` binding name must stay a binding.
    defineOwnKey(out, key, r.value);
  }
  return { value: out };
}

async function resolveImportValueAsync(
  arg: unknown,
  context: SubstitutionContext
): Promise<StateSubstitutionResult> {
  const inner = substituteAgainstState(arg, context);
  if (inner.kind !== 'literal') {
    return {
      kind: 'unresolved',
      reason: `Fn::ImportValue argument: ${inner.reason}`,
    };
  }
  if (typeof inner.value !== 'string' || inner.value.length === 0) {
    return {
      kind: 'unresolved',
      reason: `Fn::ImportValue argument must resolve to a non-empty string, got ${typeof inner.value}`,
    };
  }
  const exportName = inner.value;

  if (!context.crossStackResolver) {
    return {
      kind: 'unresolved',
      reason: `Fn::ImportValue ${displayUntrustedValue(exportName)}: no cross-stack resolver supplied (pass a state-source flag, e.g. --from-cfn-stack, and ensure the producer stack was deployed)`,
    };
  }

  let resolved: string | undefined;
  try {
    resolved = await context.crossStackResolver.resolveImport(exportName);
  } catch (err) {
    // A host resolver's error can come from its AWS credential chain: keep its text behind
    // describeAwsFailureForWarn.
    return {
      kind: 'unresolved',
      // `exportName` is template-derived and printed in default-level warns: keep
      // displayUntrustedValue.
      reason: `Fn::ImportValue ${displayUntrustedValue(exportName)}: lookup failed: ${describeAwsFailureForWarn(
        err,
        'CrossStackResolver.resolveImport (Fn::ImportValue)'
      )}`,
    };
  }
  if (resolved === undefined) {
    return {
      kind: 'unresolved',
      reason: `Fn::ImportValue ${displayUntrustedValue(exportName)}: export not found in any deployed stack in this region`,
    };
  }
  // An export is regional, so its producer shares the consumer's region.
  return crossStackLiteral(
    resolved,
    context.consumerRegion ?? context.pseudoParameters?.region,
    context
  );
}

async function crossStackLiteral(
  value: string,
  producerRegion: string | undefined,
  context: SubstitutionContext
): Promise<StateSubstitutionResult> {
  if (producerRegion && context.resolveDynamicReferences && containsDynamicReference(value)) {
    const plain = await context.resolveDynamicReferences(value, producerRegion);
    context.onDynamicReferenceResolved?.();
    return { kind: 'literal', value: plain };
  }
  return { kind: 'literal', value };
}

async function resolveGetStackOutputAsync(
  arg: unknown,
  context: SubstitutionContext
): Promise<StateSubstitutionResult> {
  if (!arg || typeof arg !== 'object' || Array.isArray(arg)) {
    return {
      kind: 'unresolved',
      reason: `Fn::GetStackOutput argument must be an object with StackName / OutputName / Region, got ${
        arg === null ? 'null' : Array.isArray(arg) ? 'array' : typeof arg
      }`,
    };
  }
  const args = arg as Record<string, unknown>;

  const stackNameSub = substituteAgainstState(args['StackName'], context);
  if (stackNameSub.kind !== 'literal') {
    return {
      kind: 'unresolved',
      reason: `Fn::GetStackOutput.StackName: ${stackNameSub.reason}`,
    };
  }
  if (typeof stackNameSub.value !== 'string' || stackNameSub.value.length === 0) {
    return {
      kind: 'unresolved',
      reason: `Fn::GetStackOutput.StackName must resolve to a non-empty string, got ${typeof stackNameSub.value}`,
    };
  }
  const stackName = stackNameSub.value;

  const outputNameSub = substituteAgainstState(args['OutputName'], context);
  if (outputNameSub.kind !== 'literal') {
    return {
      kind: 'unresolved',
      reason: `Fn::GetStackOutput.OutputName: ${outputNameSub.reason}`,
    };
  }
  if (typeof outputNameSub.value !== 'string' || outputNameSub.value.length === 0) {
    return {
      kind: 'unresolved',
      reason: `Fn::GetStackOutput.OutputName must resolve to a non-empty string, got ${typeof outputNameSub.value}`,
    };
  }
  const outputName = outputNameSub.value;

  let region: string | undefined;
  if (args['Region'] !== undefined && args['Region'] !== null) {
    const regionSub = substituteAgainstState(args['Region'], context);
    if (regionSub.kind !== 'literal') {
      return {
        kind: 'unresolved',
        reason: `Fn::GetStackOutput.Region: ${regionSub.reason}`,
      };
    }
    if (typeof regionSub.value !== 'string' || regionSub.value.length === 0) {
      return {
        kind: 'unresolved',
        reason: `Fn::GetStackOutput.Region must resolve to a non-empty string, got ${typeof regionSub.value}`,
      };
    }
    region = regionSub.value;
  } else {
    region = context.consumerRegion ?? context.pseudoParameters?.region;
  }
  if (!region) {
    return {
      kind: 'unresolved',
      reason: `Fn::GetStackOutput ${displayUntrustedValue(stackName)}.${displayUntrustedValue(outputName)}: no Region supplied and consumer region is unknown (set --region, AWS_REGION, or env.region on the CDK stack)`,
    };
  }

  if (args['RoleArn'] !== undefined && args['RoleArn'] !== null) {
    return {
      kind: 'unresolved',
      reason: `Fn::GetStackOutput ${displayUntrustedValue(stackName)}.${displayUntrustedValue(outputName)}: RoleArn (cross-account) is not yet supported by the state source — tracked under issue #449`,
    };
  }

  if (!context.crossStackResolver) {
    return {
      kind: 'unresolved',
      reason: `Fn::GetStackOutput ${displayUntrustedValue(stackName)}.${displayUntrustedValue(outputName)}: no cross-stack resolver supplied (pass a state-source flag, e.g. --from-cfn-stack, and ensure the producer stack was deployed)`,
    };
  }

  let resolved: string | undefined;
  try {
    resolved = await context.crossStackResolver.resolveGetStackOutput(
      stackName,
      region,
      outputName
    );
  } catch (err) {
    return {
      kind: 'unresolved',
      reason: `Fn::GetStackOutput ${displayUntrustedValue(stackName)}.${displayUntrustedValue(
        outputName
      )} (${displayUntrustedValue(region)}): lookup failed: ${describeAwsFailureForWarn(
        err,
        'CrossStackResolver.resolveGetStackOutput (Fn::GetStackOutput)'
      )}`,
    };
  }
  if (resolved === undefined) {
    return {
      kind: 'unresolved',
      reason: `Fn::GetStackOutput ${displayUntrustedValue(stackName)}.${displayUntrustedValue(outputName)} (${displayUntrustedValue(region)}): output not found in producer stack state`,
    };
  }
  return crossStackLiteral(resolved, region, context);
}

export interface StateEnvSubstitutionAudit {
  resolvedKeys: string[];
  unresolved: Array<{ key: string; reason: string }>;
  sensitiveKeys: string[];
}

export function substituteEnvVarsFromState(
  templateEnv: Record<string, unknown> | undefined,
  contextOrResources: SubstitutionContext | Record<string, ResourceState>
): { env: Record<string, unknown>; audit: StateEnvSubstitutionAudit } {
  const env: Record<string, unknown> = {};
  const audit: StateEnvSubstitutionAudit = { resolvedKeys: [], unresolved: [], sensitiveKeys: [] };

  if (!templateEnv) return { env, audit };

  const context: SubstitutionContext = isContext(contextOrResources)
    ? contextOrResources
    : { resources: contextOrResources };

  for (const [key, value] of Object.entries(templateEnv)) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      defineOwnKey(env, key, value);
      continue;
    }

    const { result, consumedSensitive } = resolveWithSensitivity(value, context);
    if (result.kind === 'literal') {
      defineOwnKey(env, key, result.value);
      audit.resolvedKeys.push(key);
      if (consumedSensitive) audit.sensitiveKeys.push(key);
    } else {
      audit.unresolved.push({ key, reason: result.reason });
    }
  }

  return { env, audit };
}

export function resolveWithSensitivity(
  value: unknown,
  context: SubstitutionContext
): { result: StateSubstitutionResult; consumedSensitive: boolean; parameterConsumed: boolean } {
  let consumedSensitive = readsSecretCapableAttribute(value, context.resources);
  let parameterConsumed = false;
  const keyContext: SubstitutionContext =
    !context.sensitiveParameters || context.sensitiveParameters.size === 0
      ? context
      : {
          ...context,
          onSensitiveParameterConsumed: () => {
            consumedSensitive = true;
            parameterConsumed = true;
          },
        };
  const sub = substituteAgainstState(value, keyContext);
  return {
    result: sensitiveBuiltReference(value, sub, consumedSensitive)
      ? SENSITIVE_BUILT_REFERENCE
      : sub,
    consumedSensitive,
    parameterConsumed,
  };
}

export function substituteWithSensitivity(
  value: unknown,
  context: SubstitutionContext
): {
  result: StateSubstitutionResult;
  sensitive: boolean;
  certainlySecret: boolean;
} {
  const { result, consumedSensitive, parameterConsumed } = resolveWithSensitivity(value, context);
  return {
    result,
    sensitive: consumedSensitive,
    certainlySecret: parameterConsumed || readsCredentialAttribute(value, context.resources),
  };
}

/**
 * Not resolved here: a failed resolution's error quotes the reference, whose parts may be the
 * secret.
 */
const SENSITIVE_BUILT_REFERENCE: StateSubstitutionResult = {
  kind: 'unresolved',
  reason:
    'it builds a CloudFormation dynamic reference ({{resolve:...}}) from a value that is or may be a ' +
    'secret, which is not resolved locally; override it via --env-vars',
};

/**
 * Fail closed: provenance through Join/Split/Select is untracked, so only one sensitive value
 * served whole is exempt.
 */
export function sensitiveBuiltReference(
  template: unknown,
  result: StateSubstitutionResult,
  sensitive: boolean
): boolean {
  return (
    sensitive &&
    result.kind === 'literal' &&
    typeof result.value === 'string' &&
    result.value.includes('{{resolve:') &&
    !servedWhole(template)
  );
}

function servedWhole(template: unknown): boolean {
  if (template === null || typeof template !== 'object' || Array.isArray(template)) return false;
  const keys = Object.keys(template as Record<string, unknown>);
  return (
    keys.length === 1 &&
    ['Ref', 'Fn::GetAtt', 'Fn::ImportValue', 'Fn::GetStackOutput'].includes(keys[0]!)
  );
}

export async function resolveWithSensitivityAsync(
  value: unknown,
  context: SubstitutionContext
): Promise<{ result: StateSubstitutionResult; consumedSensitive: boolean }> {
  // Cross-stack plaintext counts too: it can hold part of a `{{resolve:` that the template
  // completes.
  let consumedSensitive = readsSecretCapableAttribute(value, context.resources);
  const keyContext: SubstitutionContext =
    (!context.sensitiveParameters || context.sensitiveParameters.size === 0) &&
    !context.resolveDynamicReferences
      ? context
      : {
          ...context,
          onSensitiveParameterConsumed: () => {
            consumedSensitive = true;
          },
          onDynamicReferenceResolved: () => {
            consumedSensitive = true;
          },
        };
  const sub = await substituteAgainstStateAsync(value, keyContext);
  return {
    result: sensitiveBuiltReference(value, sub, consumedSensitive)
      ? SENSITIVE_BUILT_REFERENCE
      : sub,
    consumedSensitive,
  };
}

export async function substituteEnvVarsFromStateAsync(
  templateEnv: Record<string, unknown> | undefined,
  contextOrResources: SubstitutionContext | Record<string, ResourceState>
): Promise<{ env: Record<string, unknown>; audit: StateEnvSubstitutionAudit }> {
  const env: Record<string, unknown> = {};
  const audit: StateEnvSubstitutionAudit = { resolvedKeys: [], unresolved: [], sensitiveKeys: [] };

  if (!templateEnv) return { env, audit };

  const context: SubstitutionContext = isContext(contextOrResources)
    ? contextOrResources
    : { resources: contextOrResources };
  const producerSecrets = crossStackSecretCheckOf(context.crossStackResolver);

  for (const [key, value] of Object.entries(templateEnv)) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      defineOwnKey(env, key, value);
      continue;
    }

    const watched = watchResolved(context, producerSecrets);
    const { result, consumedSensitive } = await resolveWithSensitivityAsync(value, watched.context);
    if (result.kind === 'literal') {
      defineOwnKey(env, key, result.value);
      audit.resolvedKeys.push(key);
      if (consumedSensitive || watched.seen.producerSecret !== undefined) {
        audit.sensitiveKeys.push(key);
      }
    } else {
      audit.unresolved.push({ key, reason: result.reason });
    }
  }

  return { env, audit };
}

export function applyDeployedEnvFallback(
  resolvedEnv: Record<string, unknown>,
  unresolved: ReadonlyArray<{ key: string; reason: string }>,
  deployedEnv: Record<string, string> | undefined
): {
  env: Record<string, unknown>;
  filled: string[];
  stillUnresolved: Array<{ key: string; reason: string }>;
} {
  if (!deployedEnv) {
    return { env: resolvedEnv, filled: [], stillUnresolved: [...unresolved] };
  }
  const env = { ...resolvedEnv };
  const filled: string[] = [];
  const stillUnresolved: Array<{ key: string; reason: string }> = [];
  for (const item of unresolved) {
    // Own-key read and write: an env var can be named `__proto__`.
    const deployedValue = Object.hasOwn(deployedEnv, item.key) ? deployedEnv[item.key] : undefined;
    if (deployedValue !== undefined) {
      defineOwnKey(env, item.key, deployedValue);
      filled.push(item.key);
    } else {
      stillUnresolved.push({ key: item.key, reason: item.reason });
    }
  }
  return { env, filled, stillUnresolved };
}

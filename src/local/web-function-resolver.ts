import type { StackInfo } from '../synthesis/assembly-reader.js';
import type { TemplateResource } from '../types/resource.js';
import { buildCdkPathIndex, resolveCdkPathToLogicalIds } from '../cli/cdk-path.js';
import { describeStacks, selectTargetStack } from '../cli/stack-matcher.js';
import { parseTarget, type ParsedTarget } from './lambda-resolver.js';
import { getEmbedConfig } from './embed-config.js';
import { displayIdent, displayStackName } from '../utils/ident-display.js';

export const WEB_FUNCTION_TYPE = 'AWS::Lambda::WebFunction';
export const WEB_FUNCTION_REVISION_TYPE = 'AWS::Lambda::WebFunctionRevision';
export const WEB_FUNCTION_ENDPOINT_TYPE = 'AWS::Lambda::WebFunctionEndpoint';
/** Stands in for an `AuthType` that is not a literal, which is treated as IAM auth. */
export const NON_LITERAL_AUTH_TYPE = '(non-literal)';

const WEB_TYPES = [WEB_FUNCTION_ENDPOINT_TYPE, WEB_FUNCTION_TYPE, WEB_FUNCTION_REVISION_TYPE];

export class WebFunctionResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebFunctionResolutionError';
    Object.setPrototypeOf(this, WebFunctionResolutionError.prototype);
  }
}

export interface WebFunctionRevisionWeight {
  revisionLogicalId: string | undefined;
  weight: number;
}

export interface ResolvedWebFunctionEndpoint {
  logicalId: string;
  endpointType: string | undefined;
  authType: string | undefined;
  weights: WebFunctionRevisionWeight[];
}

export type WebFunctionRevisionSelection =
  | 'target-revision'
  | 'revision-flag'
  | 'endpoint-weight'
  | 'only-revision';

export interface ResolvedWebFunction {
  stack: StackInfo;
  functionLogicalId: string | undefined;
  functionName: string;
  revisionLogicalId: string;
  revision: TemplateResource;
  endpoint: ResolvedWebFunctionEndpoint | undefined;
  selection: WebFunctionRevisionSelection;
}

export function resolveWebFunctionTarget(
  target: string,
  stacks: StackInfo[],
  revisionFlag?: string
): ResolvedWebFunction {
  if (stacks.length === 0) {
    throw new WebFunctionResolutionError('No stacks found in the synthesized assembly.');
  }
  const parsed = parseTarget(target);
  const stack = pickStack(parsed, stacks, target);
  const resources = stack.template.Resources ?? {};
  const { logicalId, resource } = matchWebResource(parsed, target, stack, resources);

  const functions = logicalIdsOfType(resources, WEB_FUNCTION_TYPE);
  const linked = (value: unknown): string | undefined =>
    linkedFunctionLogicalId(value, resources, functions);

  let functionLogicalId: string | undefined;
  let endpoint: ResolvedWebFunctionEndpoint | undefined;
  let revisionLogicalId: string | undefined;
  let selection: WebFunctionRevisionSelection | undefined;

  if (resource.Type === WEB_FUNCTION_REVISION_TYPE) {
    functionLogicalId = linked(resource.Properties?.['FunctionName']);
    revisionLogicalId = logicalId;
    selection = 'target-revision';
  } else if (resource.Type === WEB_FUNCTION_ENDPOINT_TYPE) {
    functionLogicalId = linked(resource.Properties?.['FunctionName']);
    endpoint = readEndpoint(logicalId, resource, resources);
  } else {
    functionLogicalId = logicalId;
  }

  const revisionsOfFunction = (): string[] =>
    functionLogicalId === undefined
      ? []
      : logicalIdsOfType(resources, WEB_FUNCTION_REVISION_TYPE).filter(
          (id) => linked(resources[id]?.Properties?.['FunctionName']) === functionLogicalId
        );
  const endpointsOfFunction = (): string[] =>
    functionLogicalId === undefined
      ? []
      : logicalIdsOfType(resources, WEB_FUNCTION_ENDPOINT_TYPE).filter(
          (id) => linked(resources[id]?.Properties?.['FunctionName']) === functionLogicalId
        );

  if (revisionFlag !== undefined) {
    const flagged = resources[revisionFlag];
    if (!flagged || flagged.Type !== WEB_FUNCTION_REVISION_TYPE) {
      throw new WebFunctionResolutionError(
        `--revision ${displayIdent(revisionFlag)} is not an ${WEB_FUNCTION_REVISION_TYPE} logical id in ` +
          `${displayStackName(stack.stackName)}. ${describeRevisions(revisionsOfFunction(), stack)}`
      );
    }
    const owner = linked(flagged.Properties?.['FunctionName']);
    if (functionLogicalId !== undefined && owner !== functionLogicalId) {
      throw new WebFunctionResolutionError(
        `--revision ${displayIdent(revisionFlag)} belongs to a different web function than ` +
          `${displayIdent(logicalId)}. ${describeRevisions(revisionsOfFunction(), stack)}`
      );
    }
    functionLogicalId ??= owner;
    revisionLogicalId = revisionFlag;
    selection = 'revision-flag';
  }

  if (revisionLogicalId === undefined && endpoint !== undefined) {
    revisionLogicalId = pickHighestWeight(endpoint);
    if (revisionLogicalId !== undefined) selection = 'endpoint-weight';
  }

  if (revisionLogicalId === undefined) {
    const revisions = revisionsOfFunction();
    if (revisions.length === 1) {
      revisionLogicalId = revisions[0];
      selection = 'only-revision';
    } else if (endpoint === undefined && revisions.length > 1) {
      const endpoints = endpointsOfFunction();
      if (endpoints.length === 1) {
        endpoint = readEndpoint(endpoints[0]!, resources[endpoints[0]!]!, resources);
        revisionLogicalId = pickHighestWeight(endpoint);
        if (revisionLogicalId !== undefined) selection = 'endpoint-weight';
      }
    }
    if (revisionLogicalId === undefined) {
      throw new WebFunctionResolutionError(
        revisions.length === 0
          ? `${displayIdent(logicalId)} in ${displayStackName(stack.stackName)} resolves to no ` +
              `${WEB_FUNCTION_REVISION_TYPE} in this template, so there is no code to serve. ` +
              `Target the revision itself, or pass --revision <logicalId>.`
          : `${displayIdent(logicalId)} has ${revisions.length} revisions and no single endpoint ` +
              `that picks one. Pass --revision <logicalId>, or target one of the function's ` +
              `endpoints. ${describeRevisions(revisions, stack)}`
      );
    }
  }

  if (endpoint === undefined) {
    const endpoints = endpointsOfFunction().map((id) =>
      readEndpoint(id, resources[id]!, resources)
    );
    const routing = endpoints.filter((e) =>
      e.weights.some((w) => w.revisionLogicalId === revisionLogicalId)
    );
    if (routing.length === 1) endpoint = routing[0];
  }

  const fnResource = functionLogicalId !== undefined ? resources[functionLogicalId] : undefined;
  const fnName = fnResource?.Properties?.['FunctionName'];
  return {
    stack,
    functionLogicalId,
    functionName:
      typeof fnName === 'string' && fnName.length > 0
        ? fnName
        : (functionLogicalId ?? revisionLogicalId),
    revisionLogicalId,
    revision: resources[revisionLogicalId]!,
    endpoint,
    selection: selection ?? 'only-revision',
  };
}

function pickStack(parsed: ParsedTarget, stacks: StackInfo[], target: string): StackInfo {
  const selection = selectTargetStack(parsed, target, stacks);
  switch (selection.kind) {
    case 'found':
      return selection.stack;
    case 'no-prefix':
      throw new WebFunctionResolutionError(
        `Multiple stacks in app, target ${displayIdent(parsed.pathOrId)} is missing a stack prefix. ` +
          `Use StackName:<logicalId> or StackName/... (path form). Available stacks: ${describeStacks(stacks)}.`
      );
    case 'not-found':
      throw new WebFunctionResolutionError(
        `Stack ${displayStackName(selection.pattern)} not found. Available stacks: ${describeStacks(stacks)}.`
      );
    case 'ambiguous':
      throw new WebFunctionResolutionError(
        `Stack pattern ${displayStackName(selection.pattern)} matched ${selection.matched.length} stacks: ` +
          `${describeStacks(selection.matched)}. Use a more specific pattern, or the stack's display path.`
      );
  }
}

function matchWebResource(
  parsed: ParsedTarget,
  target: string,
  stack: StackInfo,
  resources: Record<string, TemplateResource>
): { logicalId: string; resource: TemplateResource } {
  if (parsed.isPath) {
    const matches = resolveCdkPathToLogicalIds(
      parsed.pathOrId,
      buildCdkPathIndex(stack.template)
    ).filter(({ logicalId }) => WEB_TYPES.includes(resources[logicalId]?.Type ?? ''));
    for (const type of WEB_TYPES) {
      const ofType = matches.filter(({ logicalId }) => resources[logicalId]!.Type === type);
      if (ofType.length === 1) {
        const id = ofType[0]!.logicalId;
        return { logicalId: id, resource: resources[id]! };
      }
      if (ofType.length > 1) {
        throw new WebFunctionResolutionError(
          `Target ${displayStackName(target)} matches ${ofType.length} ${type} resources: ` +
            `${ofType.map((m) => displayIdent(m.logicalId)).join(', ')}. Refine the path or use the ` +
            `StackName:<logicalId> form.`
        );
      }
    }
    throw notFoundError(target, stack, resources);
  }
  const resource = resources[parsed.pathOrId];
  if (!resource) throw notFoundError(target, stack, resources);
  if (!WEB_TYPES.includes(resource.Type)) {
    throw new WebFunctionResolutionError(
      `Resource ${displayIdent(parsed.pathOrId)} in ${displayStackName(stack.stackName)} is ` +
        `${displayIdent(resource.Type)}, not a Lambda web function. ` +
        `${getEmbedConfig().cliName} start-web-function serves ${WEB_TYPES.join(' / ')} targets.`
    );
  }
  return { logicalId: parsed.pathOrId, resource };
}

function notFoundError(
  target: string,
  stack: StackInfo,
  resources: Record<string, TemplateResource>
): WebFunctionResolutionError {
  const available = WEB_TYPES.flatMap((t) => logicalIdsOfType(resources, t));
  const hint =
    available.length > 0
      ? `Web function resources in ${displayStackName(stack.stackName)}: ` +
        `${available.map((id) => displayIdent(id)).join(', ')}.`
      : `No ${WEB_FUNCTION_TYPE} resources found in ${displayStackName(stack.stackName)}.`;
  return new WebFunctionResolutionError(`Target ${displayStackName(target)} not found. ${hint}`);
}

function logicalIdsOfType(resources: Record<string, TemplateResource>, type: string): string[] {
  return Object.keys(resources).filter((id) => resources[id]?.Type === type);
}

function linkedFunctionLogicalId(
  value: unknown,
  resources: Record<string, TemplateResource>,
  functions: string[]
): string | undefined {
  const ref = referencedLogicalId(value);
  if (ref !== undefined) return functions.includes(ref) ? ref : undefined;
  if (typeof value !== 'string') return undefined;
  const byName = functions.filter((id) => resources[id]?.Properties?.['FunctionName'] === value);
  return byName.length === 1 ? byName[0] : undefined;
}

function referencedLogicalId(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const obj = value as Record<string, unknown>;
  if (typeof obj['Ref'] === 'string') return obj['Ref'];
  const getAtt = obj['Fn::GetAtt'];
  if (Array.isArray(getAtt) && typeof getAtt[0] === 'string') return getAtt[0];
  if (typeof getAtt === 'string') return getAtt.split('.')[0];
  return undefined;
}

function readEndpoint(
  logicalId: string,
  resource: TemplateResource,
  resources: Record<string, TemplateResource>
): ResolvedWebFunctionEndpoint {
  const props = resource.Properties ?? {};
  const rawWeights = props['RevisionWeights'];
  const weights: WebFunctionRevisionWeight[] = [];
  if (Array.isArray(rawWeights)) {
    for (const entry of rawWeights) {
      if (!entry || typeof entry !== 'object') continue;
      const e = entry as Record<string, unknown>;
      const ref = referencedLogicalId(e['RevisionId']);
      weights.push({
        revisionLogicalId:
          ref !== undefined && resources[ref]?.Type === WEB_FUNCTION_REVISION_TYPE
            ? ref
            : undefined,
        weight: typeof e['Weight'] === 'number' ? e['Weight'] : 0,
      });
    }
  }
  const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
  return {
    logicalId,
    endpointType: str(props['EndpointType']),
    authType:
      props['AuthType'] === undefined || typeof props['AuthType'] === 'string'
        ? (props['AuthType'] as string | undefined)
        : NON_LITERAL_AUTH_TYPE,
    weights,
  };
}

function pickHighestWeight(endpoint: ResolvedWebFunctionEndpoint): string | undefined {
  let best: WebFunctionRevisionWeight | undefined;
  for (const w of endpoint.weights) {
    if (w.revisionLogicalId === undefined) continue;
    if (best === undefined || w.weight > best.weight) best = w;
  }
  return best?.revisionLogicalId;
}

function describeRevisions(revisions: string[], stack: StackInfo): string {
  return revisions.length > 0
    ? `Revisions: ${revisions.map((id) => displayIdent(id)).join(', ')}.`
    : `No ${WEB_FUNCTION_REVISION_TYPE} linked to it in ${displayStackName(stack.stackName)}.`;
}

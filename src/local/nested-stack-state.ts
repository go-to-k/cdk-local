import type { StackInfo } from '../synthesis/assembly-reader.js';
import { parentStackOf, registeredStackForTemplate } from '../synthesis/nested-stacks.js';
import type { TemplateResource } from '../types/resource.js';
import { getLogger } from '../utils/logger.js';
import { displayIdent, displayStackName } from '../utils/ident-display.js';
import type { LocalStateProvider } from './local-state-provider.js';
import { isSecretCapableGetAtt } from './secret-attributes.js';
import type { ResolvedSsmParameters } from './ssm-parameter-resolver.js';
import {
  substituteAgainstStateAsync,
  sensitiveBuiltReference,
  type SubstitutionContext,
} from './state-resolver.js';
import { deployedFillMayBeSecret } from './dynamic-reference-resolver.js';
import { prefetchStateAttributes } from './state-attribute-readback.js';

const READBACK_FAILED = 'reading it from the deployed resource failed: ';

/** How a state record spells a withheld (NoEcho) value. */
const STATE_SECRET_MASK = '***';

export function nestedStackChain(
  stack: StackInfo,
  lookup: (stackName: string) => StackInfo | undefined
): { root: string; path: string[] } {
  const path: string[] = [];
  let current: StackInfo | undefined = stack;
  let root = stack.stackName;
  while (current?.nestedStack) {
    path.unshift(current.nestedStack.logicalId);
    root = current.nestedStack.parentStackName;
    current = lookup(root);
  }
  return { root, path };
}

/** Secret-bearing values are still resolved but must be kept off the `docker run` argv. */
function carriesSecret(value: unknown, resources: Record<string, TemplateResource>): boolean {
  if (typeof value === 'string') return false;
  if (Array.isArray(value)) return value.some((v) => carriesSecret(v, resources));
  if (typeof value !== 'object' || value === null) return false;
  const obj = value as Record<string, unknown>;
  const getAtt = obj['Fn::GetAtt'];
  if (getAtt !== undefined) {
    const [target, ...rest] = Array.isArray(getAtt)
      ? (getAtt as unknown[])
      : typeof getAtt === 'string'
        ? getAtt.split('.')
        : [];
    if (typeof target !== 'string') return true;
    const attribute = rest.map(String).join('.');
    const type = resources[target]?.Type;
    if (isSecretCapableGetAtt(type, attribute) || type === 'AWS::CloudFormation::Stack') {
      return true;
    }
  }
  const ref = obj['Ref'];
  if (typeof ref === 'string' && resources[ref]?.Type === 'AWS::AppSync::ApiKey') return true;
  return Object.values(obj).some((v) => carriesSecret(v, resources));
}

export async function resolveNestedStackParameters(
  stack: StackInfo,
  parent: StackInfo,
  parentProvider: LocalStateProvider
): Promise<ResolvedSsmParameters> {
  const origin = stack.nestedStack;
  const out: ResolvedSsmParameters = { values: {}, secureStringLogicalIds: [] };
  if (!origin || Object.keys(origin.parameters).length === 0) return out;
  const loaded = await parentProvider.load(parent.stackName, parent.region);
  if (!loaded) return out;
  const context: SubstitutionContext = {
    resources: await prefetchStateAttributes(
      parentProvider,
      loaded.resources,
      Object.values(origin.parameters)
    ),
    consumerRegion: loaded.region,
  };
  let sensitiveParent = new Set<string>();
  if (parentProvider.resolveTemplateSsmParameters) {
    const parentParams = await parentProvider.resolveTemplateSsmParameters(parent.template);
    if (Object.keys(parentParams.values).length > 0) context.parameters = parentParams.values;
    sensitiveParent = new Set(parentParams.secureStringLogicalIds);
    if (sensitiveParent.size > 0) context.sensitiveParameters = sensitiveParent;
  }
  const parentResources = parent.template.Resources ?? {};
  const unresolved: string[] = [];
  const readbackCauses: string[] = [];
  for (const [name, value] of Object.entries(origin.parameters)) {
    let consumedSensitive = false;
    context.onSensitiveParameterConsumed = () => {
      consumedSensitive = true;
    };
    const result = await substituteAgainstStateAsync(value, context);
    if (result.kind !== 'literal') {
      unresolved.push(name);
      const at = result.reason.indexOf(READBACK_FAILED);
      if (at !== -1) {
        readbackCauses.push(
          `${displayIdent(name)}: ${result.reason.slice(at + READBACK_FAILED.length)}`
        );
      }
      continue;
    }
    if (result.value === STATE_SECRET_MASK) {
      unresolved.push(name);
      continue;
    }
    const sensitive = consumedSensitive || carriesSecret(value, parentResources);
    // A `{{resolve:...}}` built from a sensitive value would reach the child as an unresolved
    // token, so drop it.
    if (sensitiveBuiltReference(value, result, sensitive)) {
      unresolved.push(name);
      continue;
    }
    out.values[name] = String(result.value);
    if (sensitive || deployedFillMayBeSecret(value, parent.template)) {
      out.secureStringLogicalIds.push(name);
    }
  }
  if (unresolved.length > 0) {
    getLogger().warn(
      `${parentProvider.label}: nested stack ${displayStackName(stack.stackName)} gets ` +
        `${unresolved.map((n) => displayIdent(n, { listMember: true })).join(', ')} from ` +
        `${displayStackName(parent.stackName)}, which ${unresolved.length === 1 ? 'does' : 'do'} not ` +
        "resolve from the parent's deployed state; an environment variable reading one is filled " +
        "from the deployed function's own environment when the state source can read it, else dropped." +
        (readbackCauses.length > 0
          ? ` Reading the parent's attributes failed (${readbackCauses.join('; ')}).`
          : '')
    );
  }
  return out;
}

/**
 * Pick the stack by TEMPLATE, not name: clones can share a physical name, and reloads bring new
 * templates.
 */
export function withNestedStackParameters(
  provider: LocalStateProvider,
  stackName: string,
  parentProvider: (parent: StackInfo) => LocalStateProvider | undefined
): LocalStateProvider {
  const own = provider.resolveTemplateSsmParameters?.bind(provider);
  const dispose = provider.dispose.bind(provider);
  const parentInstances = new Map<string, LocalStateProvider | undefined>();
  const nestedParams = new WeakMap<object, Promise<ResolvedSsmParameters>>();
  provider.resolveTemplateSsmParameters = async (template) => {
    const ownResult = own
      ? await own(template)
      : { values: {}, secureStringLogicalIds: [] as string[] };
    const stack = registeredStackForTemplate(stackName, template);
    const parent = stack ? parentStackOf(stack) : undefined;
    if (!stack?.nestedStack || !parent) return ownResult;
    let pending = nestedParams.get(template);
    if (!pending) {
      pending = (async () => {
        if (!parentInstances.has(parent.stackName)) {
          parentInstances.set(parent.stackName, parentProvider(parent));
        }
        const instance = parentInstances.get(parent.stackName);
        if (!instance) return { values: {}, secureStringLogicalIds: [] };
        return resolveNestedStackParameters(stack, parent, instance);
      })();
      nestedParams.set(template, pending);
    }
    const nested = await pending;
    return {
      values: { ...nested.values, ...ownResult.values },
      secureStringLogicalIds: [
        ...new Set([...nested.secureStringLogicalIds, ...ownResult.secureStringLogicalIds]),
      ],
    };
  };
  provider.dispose = () => {
    for (const instance of parentInstances.values()) instance?.dispose();
    dispose();
  };
  return provider;
}

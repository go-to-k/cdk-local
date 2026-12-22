import { readFileSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import type { StackInfo } from './assembly-reader.js';
import type { CdkAppSynthesizer, SynthesisResult } from './synthesizer.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import { renderAssemblyPathEscape, resolveAssemblyPath } from '../utils/assembly-path.js';
import { displayIdent, displayStackName } from '../utils/ident-display.js';

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

export interface NestedStackOrigin {
  parentStackName: string;
  rootStackName: string;
  logicalId: string;
  parameters: Record<string, unknown>;
}

/** Refuse absolute or escaping paths: CDK never emits them. */
export function nestedTemplatePaths(
  template: CloudFormationTemplate,
  manifestDir: string,
  stackName: string
): Record<string, string> {
  const paths: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [logicalId, resource] of Object.entries(template.Resources ?? {})) {
    if (resource?.Type !== NESTED_STACK_TYPE) continue;
    const assetPath = resource.Metadata?.['aws:asset:path'];
    if (typeof assetPath !== 'string' || assetPath.length === 0) continue;
    const subject = `Stack ${displayStackName(stackName)} nested stack ${displayIdent(logicalId)}`;
    if (
      isAbsolute(assetPath) ||
      /^[a-zA-Z]:[\\/]/.test(assetPath) ||
      assetPath.startsWith('\\\\')
    ) {
      throw new Error(
        `${subject} has an absolute Metadata['aws:asset:path']. CDK emits a path relative to ` +
          'the assembly directory for a nested template; refusing to load it.'
      );
    }
    const resolved = resolveAssemblyPath(manifestDir, assetPath);
    if (!resolved.contained) {
      throw new Error(
        `${subject}: ${renderAssemblyPathEscape(resolved, manifestDir, 'Refusing to load the nested template.')}`
      );
    }
    paths[logicalId] = resolved.path;
  }
  return paths;
}

function nestedDisplayName(parentDisplayName: string, logicalId: string, cdkPath: unknown): string {
  if (typeof cdkPath === 'string') {
    const match = /^(.+)\.NestedStack\/[^/]+\.NestedStackResource$/.exec(cdkPath);
    if (match) return match[1]!;
  }
  return `${parentDisplayName}/${logicalId}`;
}

function readNestedTemplate(path: string, subject: string): CloudFormationTemplate {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf-8'));
  } catch (err) {
    throw new Error(
      `${subject}: cannot read its nested template: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${subject}: its nested template is not a JSON object.`);
  }
  const template = parsed as CloudFormationTemplate;
  if (typeof template.Resources !== 'object' || template.Resources === null) {
    return { ...template, Resources: {} };
  }
  return template;
}

export function expandNestedStacks<T extends StackInfo>(stacks: readonly T[]): T[] {
  if (stacks.some((s) => s.nestedStack !== undefined)) {
    registerNestedStacks(stacks);
    return [...stacks];
  }
  const out: T[] = [];
  const visit = (stack: T, manifestDir: string | undefined, depth: number): void => {
    out.push(stack);
    if (manifestDir === undefined) return;
    if (depth > 32) {
      throw new Error(
        `Stack ${displayStackName(stack.stackName)}: nested stacks are more than 32 levels deep; ` +
          'refusing to load them (does a nested template reference itself?).'
      );
    }
    const paths =
      depth === 0 && stack.nestedTemplates !== undefined
        ? stack.nestedTemplates
        : nestedTemplatePaths(stack.template, manifestDir, stack.stackName);
    for (const [logicalId, path] of Object.entries(paths)) {
      const resource = stack.template.Resources?.[logicalId];
      if (resource?.Type !== NESTED_STACK_TYPE) continue;
      const stackName = `${stack.stackName}~${logicalId}`;
      const subject = `Stack ${displayStackName(stack.stackName)} nested stack ${displayIdent(logicalId)}`;
      const rawParameters = resource.Properties?.['Parameters'];
      const { nestedTemplates: _parentNested, ...inherited } = stack;
      const child: T = {
        ...(inherited as T),
        stackName,
        displayName: nestedDisplayName(
          stack.displayName,
          logicalId,
          resource.Metadata?.['aws:cdk:path']
        ),
        artifactId: stack.artifactId,
        template: readNestedTemplate(path, subject),
        dependencyNames: stack.dependencyNames,
        ...(stack.assetManifestPath !== undefined && {
          assetManifestPath: stack.assetManifestPath,
        }),
        ...(stack.assetOutdir !== undefined && { assetOutdir: stack.assetOutdir }),
        ...(stack.region !== undefined && { region: stack.region }),
        ...(stack.account !== undefined && { account: stack.account }),
        nestedStack: {
          parentStackName: stack.stackName,
          rootStackName: stack.nestedStack?.rootStackName ?? stack.stackName,
          logicalId,
          parameters:
            typeof rawParameters === 'object' &&
            rawParameters !== null &&
            !Array.isArray(rawParameters)
              ? (rawParameters as Record<string, unknown>)
              : {},
        },
      };
      parentOf.set(child, stack);
      visit(child, dirname(path), depth + 1);
    }
  };
  for (const stack of stacks) {
    const manifestDir =
      stack.nestedTemplates !== undefined
        ? ''
        : stack.assetManifestPath !== undefined
          ? dirname(stack.assetManifestPath)
          : undefined;
    visit(stack, manifestDir, 0);
  }
  registerNestedStacks(out);
  return out;
}

export function topLevelStacks<T extends { nestedStack?: NestedStackOrigin | undefined }>(
  stacks: readonly T[]
): T[] {
  return stacks.filter((s) => s.nestedStack === undefined);
}

export function withNestedDescendants<
  T extends { stackName: string; nestedStack?: NestedStackOrigin | undefined },
>(selected: readonly T[], all: readonly T[]): T[] {
  // Match by identity: two stacks can share a physical name; name fallback is for host-built
  // StackInfos.
  const chosen = new Set<object>(selected);
  const chosenNames = new Set(selected.map((s) => s.stackName));
  for (const stack of all) {
    const parent = parentOf.get(stack);
    const isChild =
      parent !== undefined
        ? chosen.has(parent)
        : stack.nestedStack !== undefined && chosenNames.has(stack.nestedStack.parentStackName);
    if (isChild) {
      chosen.add(stack);
      chosenNames.add(stack.stackName);
    }
  }
  return all.filter((s) => chosen.has(s));
}

const parentOf = new WeakMap<object, object>();

export function resourcesWithNestedStacks<
  T extends {
    stackName: string;
    nestedStack?: NestedStackOrigin | undefined;
    template: CloudFormationTemplate;
  },
>(stack: T, stacks: readonly T[]): CloudFormationTemplate['Resources'] {
  const owners = new Map<string, T[]>();
  const descendants = withNestedDescendants([stack], stacks);
  for (const s of descendants) {
    for (const logicalId of Object.keys(s.template.Resources ?? {})) {
      const list = owners.get(logicalId);
      if (list) list.push(s);
      else owners.set(logicalId, [s]);
    }
  }
  const merged = Object.create(null) as CloudFormationTemplate['Resources'];
  for (const s of descendants) {
    for (const [logicalId, resource] of Object.entries(s.template.Resources ?? {})) {
      const shared = owners.get(logicalId)!;
      const bare = s === stack || (shared.length === 1 && !shared.includes(stack));
      merged[bare ? logicalId : `${s.stackName}:${logicalId}`] = resource;
    }
  }
  return merged;
}

export function rootStackName(stack: {
  stackName: string;
  nestedStack?: NestedStackOrigin | undefined;
}): string {
  return stack.nestedStack?.rootStackName ?? stack.stackName;
}

export function withNestedStacks(synthesizer: CdkAppSynthesizer): CdkAppSynthesizer {
  return {
    synthesize: async (opts) => {
      const result = await synthesizer.synthesize(opts);
      const stacks = expandNestedStacks(result.stacks);
      const check = result.checkSelectedStacks;
      const wrapped: SynthesisResult = { stacks };
      if (check) {
        wrapped.checkSelectedStacks = (names) => {
          const byName = new Map(stacks.map((s) => [s.stackName, s]));
          const roots = names.map((n) => {
            const s = byName.get(n);
            return s ? rootStackName(s) : n;
          });
          check([...new Set(roots)]);
        };
      }
      return wrapped;
    },
  };
}

const registry = new Map<string, StackInfo[]>();

export function registerNestedStacks(stacks: readonly StackInfo[]): void {
  const byName = new Map<string, StackInfo[]>();
  for (const stack of stacks) {
    const list = byName.get(stack.stackName);
    if (list) list.push(stack);
    else byName.set(stack.stackName, [stack]);
  }
  for (const [name, list] of byName) registry.set(name, list);
}

export function registeredStack(stackName: string): StackInfo | undefined {
  return registry.get(stackName)?.[0];
}

export function registeredStackForTemplate(
  stackName: string,
  template: unknown
): StackInfo | undefined {
  return registry.get(stackName)?.find((s) => s.template === template);
}

export function parentStackOf(stack: StackInfo): StackInfo | undefined {
  const linked = parentOf.get(stack);
  if (linked) return linked as StackInfo;
  return stack.nestedStack ? registeredStack(stack.nestedStack.parentStackName) : undefined;
}

export function nestedParameterSource(
  template: unknown
): { parameters: Record<string, unknown>; parentTemplate: CloudFormationTemplate } | undefined {
  for (const list of registry.values()) {
    const stack = list.find((s) => s.template === template && s.nestedStack !== undefined);
    if (!stack?.nestedStack) continue;
    const parent = parentStackOf(stack);
    if (!parent) return undefined;
    return { parameters: stack.nestedStack.parameters, parentTemplate: parent.template };
  }
  return undefined;
}

export function resetNestedStackRegistry(): void {
  registry.clear();
}

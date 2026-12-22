import {
  DescribeStacksCommand,
  GetTemplateCommand,
  type CloudFormationClient,
} from '@aws-sdk/client-cloudformation';
import { displayUntrustedValue } from '../utils/assembly-path.js';
import { describeAwsFailureForWarn } from './credential-error.js';
import type { CrossStackJudgement } from './cross-stack-secret-check.js';
import {
  isCustomResourceType,
  isSecretAttributeName,
  isSecretValuedAttribute,
} from './secret-attributes.js';

export interface CfnExportEntry {
  value: string;
  exportingStackId?: string | undefined;
}

/**
 * Shortest physical-id segment or typed secret matched inside a longer value; a shorter one
 * matches only whole. Mirrors cdkd's floor.
 */
const SEGMENT_SUBSTRING_FLOOR = 4;
const NAMED_LEAF_EXACT_FLOOR = 8;
const NAMED_LEAF_FLOOR = 16;
const MAX_DEPTH = 32;
const MAX_STACKS = 256;

const APPSYNC_ARN = /^arn:[^:]+:appsync:[^:]*:[^:]*:(.+)$/;
const APPSYNC_APIKEY_PATH = /^apis\/([^/|]+)\/apikeys?\/([^/|]+)$/;

export function secretPhysicalIdSegment(
  resourceType: unknown,
  physicalId: unknown
): string | undefined {
  if (resourceType !== 'AWS::AppSync::ApiKey') return undefined;
  if (typeof physicalId !== 'string' || physicalId === '') return undefined;
  const parts = physicalId.split('|');
  if (parts.length === 2 && parts[0] !== '' && parts[1] !== '') return parts[1];
  const arn = APPSYNC_ARN.exec(physicalId);
  const path = arn ? APPSYNC_APIKEY_PATH.exec(arn[1]!) : null;
  return path ? path[2] : physicalId;
}

function holds(value: string, needle: string, floor: number): boolean {
  return value === needle || (needle.length >= floor && value.includes(needle));
}

const isPlaintext = (v: string): boolean => v !== '' && v !== '***' && !v.includes('{{resolve:');

interface Summary {
  segments: Set<string>;
  typed: Set<string>;
  named: Set<string>;
  opaque: string | undefined;
  stale: boolean;
}

interface Walk {
  summary: Summary;
  stacks: Set<string>;
  exports: Set<string>;
}

type Read<T> = { ok: T } | { error: string };

type StackResources = {
  LogicalResourceId?: string | undefined;
  PhysicalResourceId?: string | undefined;
  ResourceType?: string | undefined;
}[];
type StackOutputs = { OutputKey?: string; OutputValue?: string; ExportName?: string }[];
type Template = Record<string, unknown>;

interface TraceStack {
  stackId: string;
  template: Template;
  /**
   * CDK passes a parent's `NoEcho` parameter down as a plain `String`, so nested `Ref`s are traced
   * through the parent.
   */
  parent?: { stack: TraceStack; bindings: Record<string, unknown> } | undefined;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

export class CfnProducerSecretJudge {
  private readonly client: CloudFormationClient;
  private readonly listResources: (
    client: CloudFormationClient,
    stackId: string
  ) => Promise<StackResources>;
  private readonly exports: () => Promise<Map<string, CfnExportEntry> | undefined>;
  private readonly label: string;
  private readonly resourceReads = new Map<string, Promise<Read<StackResources>>>();
  private readonly outputReads = new Map<string, Promise<Read<StackOutputs>>>();
  private readonly templateReads = new Map<string, Promise<Read<Template>>>();
  private readonly summaries = new Map<string, Promise<Summary>>();

  public constructor(
    client: CloudFormationClient,
    exports: () => Promise<Map<string, CfnExportEntry> | undefined>,
    label: string,
    listResources: (client: CloudFormationClient, stackId: string) => Promise<StackResources>
  ) {
    this.client = client;
    this.listResources = listResources;
    this.exports = exports;
    this.label = label;
  }

  public async judgeExport(
    exportName: string,
    served: string
  ): Promise<CrossStackJudgement | undefined> {
    let summary = this.summaries.get(exportName);
    if (summary === undefined) {
      summary = this.summarize(exportName);
      this.summaries.set(exportName, summary);
    }
    return verdictOf(await summary, served);
  }

  private async summarize(exportName: string): Promise<Summary> {
    const walk: Walk = {
      summary: {
        segments: new Set(),
        typed: new Set(),
        named: new Set(),
        opaque: undefined,
        stale: false,
      },
      stacks: new Set(),
      exports: new Set(),
    };
    await this.addExport(exportName, walk, 0, true);
    return walk.summary;
  }

  private static opaque(walk: Walk, why: string): void {
    walk.summary.opaque ??= why;
  }

  private async addExport(name: string, walk: Walk, depth: number, top: boolean): Promise<void> {
    if (walk.exports.has(name)) return;
    walk.exports.add(name);
    const shownExport = displayUntrustedValue(name);
    if (depth > MAX_DEPTH) {
      CfnProducerSecretJudge.opaque(walk, `the re-exports go past the ${MAX_DEPTH}-level bound`);
      return;
    }
    const exports = await this.exports();
    const entry = exports?.get(name);
    if (entry === undefined) {
      CfnProducerSecretJudge.opaque(
        walk,
        `the producer re-exports ${shownExport}, which ListExports does not list`
      );
      return;
    }
    const stackId = entry.exportingStackId;
    if (stackId === undefined || stackId === '') {
      CfnProducerSecretJudge.opaque(
        walk,
        `ListExports names no exporting stack for ${shownExport}`
      );
      return;
    }
    const shownStack = displayUntrustedValue(stackId);
    await this.addTree(stackId, walk, depth);
    const outputs = await this.readOutputs(stackId);
    if ('error' in outputs) {
      CfnProducerSecretJudge.opaque(walk, outputs.error);
      return;
    }
    const output = outputs.ok.find((o) => o.ExportName === name);
    if (output?.OutputKey === undefined || output.OutputValue !== entry.value) {
      if (top) walk.summary.stale = true;
      else {
        CfnProducerSecretJudge.opaque(
          walk,
          `the producer re-exports ${shownExport}, which ${shownStack} no longer declares`
        );
      }
      return;
    }
    const template = await this.readTemplate(stackId);
    if ('error' in template) {
      CfnProducerSecretJudge.opaque(walk, template.error);
      return;
    }
    await this.traceOutput(
      { stackId, template: template.ok },
      output.OutputKey,
      output.OutputValue,
      walk,
      depth
    );
  }

  private async addTree(stackId: string, walk: Walk, depth: number): Promise<void> {
    if (walk.stacks.has(stackId)) return;
    if (walk.stacks.size >= MAX_STACKS) {
      CfnProducerSecretJudge.opaque(walk, `the producer tree goes past ${MAX_STACKS} stacks`);
      return;
    }
    walk.stacks.add(stackId);
    const resources = await this.readResources(stackId);
    if ('error' in resources) {
      CfnProducerSecretJudge.opaque(walk, resources.error);
      return;
    }
    for (const r of resources.ok) {
      const segment = secretPhysicalIdSegment(r.ResourceType, r.PhysicalResourceId);
      if (segment !== undefined && isPlaintext(segment)) walk.summary.segments.add(segment);
      if (r.ResourceType === 'AWS::CloudFormation::Stack' && r.PhysicalResourceId) {
        if (depth + 1 > MAX_DEPTH) {
          CfnProducerSecretJudge.opaque(
            walk,
            `the nested stacks go past the ${MAX_DEPTH}-level bound`
          );
          continue;
        }
        await this.addTree(r.PhysicalResourceId, walk, depth + 1);
      }
    }
  }

  private async traceOutput(
    stack: TraceStack,
    key: string,
    value: string,
    walk: Walk,
    depth: number
  ): Promise<void> {
    const outputs = stack.template['Outputs'];
    const def = isRecord(outputs) && Object.hasOwn(outputs, key) ? outputs[key] : undefined;
    if (!isRecord(def) || !Object.hasOwn(def, 'Value')) {
      CfnProducerSecretJudge.opaque(
        walk,
        `the template of ${displayUntrustedValue(stack.stackId)} declares no output ${displayUntrustedValue(key)}`
      );
      return;
    }
    await this.trace(def['Value'], stack, value, walk, depth, new Set());
  }

  private async trace(
    node: unknown,
    stack: TraceStack,
    value: string,
    walk: Walk,
    depth: number,
    shadowed: ReadonlySet<string>
  ): Promise<void> {
    if (Array.isArray(node)) {
      for (const item of node) await this.trace(item, stack, value, walk, depth, shadowed);
      return;
    }
    if (!isRecord(node)) return;
    for (const [key, child] of Object.entries(node)) {
      if (key === 'Ref' && typeof child === 'string') {
        await this.readRef(child, stack, value, walk, depth);
      } else if (key === 'Fn::GetAtt') {
        const att = getAttOf(child);
        if (att === undefined) {
          CfnProducerSecretJudge.opaque(walk, 'an exported Fn::GetAtt is computed');
        } else {
          await this.readGetAtt(att[0], att[1], stack, value, walk, depth);
        }
      } else if (key === 'Fn::Sub') {
        const template = Array.isArray(child) ? child[0] : child;
        const vars = Array.isArray(child) && isRecord(child[1]) ? child[1] : {};
        const inScope = new Set([...shadowed, ...Object.keys(vars)]);
        if (typeof template === 'string') {
          for (const m of template.matchAll(/\$\{([^}!][^}]*)\}/g)) {
            const ref = m[1]!.trim();
            if (inScope.has(ref) || ref.startsWith('AWS::')) continue;
            const dot = ref.indexOf('.');
            if (dot > 0) {
              await this.readGetAtt(
                ref.slice(0, dot),
                ref.slice(dot + 1),
                stack,
                value,
                walk,
                depth
              );
            } else {
              await this.readRef(ref, stack, value, walk, depth);
            }
          }
        } else {
          await this.trace(template, stack, value, walk, depth, shadowed);
        }
        for (const v of Object.values(vars)) {
          await this.trace(v, stack, value, walk, depth, shadowed);
        }
        continue;
      } else if (key === 'Fn::ImportValue') {
        if (typeof child === 'string') await this.addExport(child, walk, depth + 1, false);
        else
          CfnProducerSecretJudge.opaque(
            walk,
            'the producer re-exports an Fn::ImportValue whose name is computed'
          );
        continue;
      }
      await this.trace(child, stack, value, walk, depth, shadowed);
    }
  }

  private async readRef(
    name: string,
    stack: TraceStack,
    value: string,
    walk: Walk,
    depth: number
  ): Promise<void> {
    const params = stack.template['Parameters'];
    const param = isRecord(params) && Object.hasOwn(params, name) ? params[name] : undefined;
    if (!isRecord(param)) return;
    const noEcho = param['NoEcho'];
    if ((noEcho === true || noEcho === 'true') && isPlaintext(value)) {
      walk.summary.typed.add(value);
      return;
    }
    const parent = stack.parent;
    if (parent !== undefined && Object.hasOwn(parent.bindings, name)) {
      await this.trace(parent.bindings[name], parent.stack, value, walk, depth, new Set());
    }
  }

  private async readGetAtt(
    logicalId: string,
    attribute: string,
    stack: TraceStack,
    value: string,
    walk: Walk,
    depth: number
  ): Promise<void> {
    const resources = stack.template['Resources'];
    const res =
      isRecord(resources) && Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined;
    const type = isRecord(res) ? res['Type'] : undefined;
    // Trace nested outputs, never judge them by name: CDK names a re-exported ARN
    // `...Secret...Ref`.
    if (type === 'AWS::CloudFormation::Stack' && attribute.startsWith('Outputs.')) {
      await this.traceNestedOutput(
        stack,
        logicalId,
        attribute.slice('Outputs.'.length),
        walk,
        depth
      );
      return;
    }
    if (!isPlaintext(value)) return;
    // A custom resource can return anything, including a SecureString.
    if (isSecretValuedAttribute(type, attribute) || isCustomResourceType(type)) {
      walk.summary.typed.add(value);
    } else if (isSecretAttributeName(attribute) && value.length >= NAMED_LEAF_EXACT_FLOOR) {
      walk.summary.named.add(value);
    }
  }

  private async traceNestedOutput(
    stack: TraceStack,
    logicalId: string,
    key: string,
    walk: Walk,
    depth: number
  ): Promise<void> {
    const shownParent = displayUntrustedValue(stack.stackId);
    if (depth + 1 > MAX_DEPTH) {
      CfnProducerSecretJudge.opaque(walk, `the nested stacks go past the ${MAX_DEPTH}-level bound`);
      return;
    }
    const resources = await this.readResources(stack.stackId);
    if ('error' in resources) {
      CfnProducerSecretJudge.opaque(walk, resources.error);
      return;
    }
    const nestedId = resources.ok.find(
      (r) => r.LogicalResourceId === logicalId
    )?.PhysicalResourceId;
    if (!nestedId) {
      CfnProducerSecretJudge.opaque(
        walk,
        `${shownParent} lists no nested stack ${displayUntrustedValue(logicalId)}`
      );
      return;
    }
    const outputs = await this.readOutputs(nestedId);
    if ('error' in outputs) {
      CfnProducerSecretJudge.opaque(walk, outputs.error);
      return;
    }
    const output = outputs.ok.find((o) => o.OutputKey === key);
    const template = await this.readTemplate(nestedId);
    if ('error' in template) {
      CfnProducerSecretJudge.opaque(walk, template.error);
      return;
    }
    if (output?.OutputValue === undefined) {
      CfnProducerSecretJudge.opaque(
        walk,
        `the nested stack ${displayUntrustedValue(nestedId)} has no output ${displayUntrustedValue(key)}`
      );
      return;
    }
    const nestedRes = (stack.template['Resources'] as Record<string, unknown> | undefined)?.[
      logicalId
    ];
    const props = isRecord(nestedRes) ? nestedRes['Properties'] : undefined;
    const bindings = isRecord(props) && isRecord(props['Parameters']) ? props['Parameters'] : {};
    await this.traceOutput(
      { stackId: nestedId, template: template.ok, parent: { stack, bindings } },
      key,
      output.OutputValue,
      walk,
      depth + 1
    );
  }

  private memo<T>(
    cache: Map<string, Promise<Read<T>>>,
    stackId: string,
    operation: string,
    read: () => Promise<T>
  ): Promise<Read<T>> {
    let got = cache.get(stackId);
    if (got === undefined) {
      got = Promise.resolve()
        .then(read)
        .then(
          (ok): Read<T> => ({ ok }),
          (err: unknown): Read<T> => {
            const why =
              err instanceof UnjudgeableStackError
                ? err.message
                : describeAwsFailureForWarn(
                    err,
                    `${this.label}: CloudFormation ${operation}(${displayUntrustedValue(stackId)})`
                  );
            return { error: `${operation} of ${displayUntrustedValue(stackId)} failed: ${why}` };
          }
        );
      cache.set(stackId, got);
    }
    return got;
  }

  private readResources(stackId: string): Promise<Read<StackResources>> {
    return this.memo(this.resourceReads, stackId, 'ListStackResources', async () => {
      return this.listResources(this.client, stackId);
    });
  }

  private readOutputs(stackId: string): Promise<Read<StackOutputs>> {
    return this.memo(this.outputReads, stackId, 'DescribeStacks', async () => {
      const resp = await this.client.send(new DescribeStacksCommand({ StackName: stackId }));
      const stack = resp.Stacks?.[0];
      if (!stack) throw new UnjudgeableStackError('it returned no stack');
      return (stack.Outputs ?? []) as StackOutputs;
    });
  }

  private readTemplate(stackId: string): Promise<Read<Template>> {
    return this.memo(this.templateReads, stackId, 'GetTemplate', async () => {
      const resp = await this.client.send(new GetTemplateCommand({ StackName: stackId }));
      const body = resp.TemplateBody;
      let parsed: unknown;
      try {
        parsed = typeof body === 'string' ? JSON.parse(body) : undefined;
      } catch {
        parsed = undefined;
      }
      if (!isRecord(parsed)) throw new UnjudgeableStackError('the template is not a JSON object');
      return parsed;
    });
  }
}

class UnjudgeableStackError extends Error {}

function getAttOf(node: unknown): [string, string] | undefined {
  if (Array.isArray(node) && typeof node[0] === 'string' && typeof node[1] === 'string') {
    return [node[0], node[1]];
  }
  if (typeof node === 'string') {
    const dot = node.indexOf('.');
    if (dot > 0) return [node.slice(0, dot), node.slice(dot + 1)];
  }
  return undefined;
}

function verdictOf(summary: Summary, served: string): CrossStackJudgement | undefined {
  for (const s of summary.segments) {
    if (holds(served, s, SEGMENT_SUBSTRING_FLOOR)) return { verdict: 'secret' };
  }
  for (const t of summary.typed) {
    if (holds(served, t, SEGMENT_SUBSTRING_FLOOR)) return { verdict: 'secret' };
  }
  for (const n of summary.named) {
    if (holds(served, n, NAMED_LEAF_FLOOR)) return { verdict: 'secret' };
  }
  if (summary.opaque !== undefined) return { verdict: 'unreadable', detail: summary.opaque };
  if (summary.stale) return { verdict: 'stale' };
  return undefined;
}

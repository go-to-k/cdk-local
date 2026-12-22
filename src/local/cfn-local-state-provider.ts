import {
  CloudFormationClient,
  DescribeStackResourceCommand,
  DescribeStacksCommand,
  DescribeTypeCommand,
  ListExportsCommand,
  ListStackResourcesCommand,
} from '@aws-sdk/client-cloudformation';
import { CloudControlClient, GetResourceCommand } from '@aws-sdk/client-cloudcontrol';
import { LambdaClient, GetFunctionConfigurationCommand } from '@aws-sdk/client-lambda';
import {
  BedrockAgentCoreControlClient,
  GetAgentRuntimeCommand,
} from '@aws-sdk/client-bedrock-agentcore-control';
import { SSMClient } from '@aws-sdk/client-ssm';
import { getLogger } from '../utils/logger.js';
import { displayUntrustedValue } from '../utils/assembly-path.js';
import { workloadClientConfig } from '../utils/workload-identity.js';
import { awsEndpointOverrideClientConfig, type AwsEmulatorWorkload } from '../utils/aws-proxy.js';
import type { AwsEndpointOverride, AwsProxyClientConfig } from '../utils/aws-proxy.js';
import { describeAwsFailureForWarn, flattenToOneLine } from './credential-error.js';
import { displayIdent, displayStackName } from '../utils/ident-display.js';
import { describeRejectedRoleArn, isIamRoleArn } from '../utils/role-arn.js';
import { collectSsmParameterRefs, resolveSsmParameters } from './ssm-parameter-resolver.js';
import type { ResolvedSsmParameters } from './ssm-parameter-resolver.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { ResourceState } from '../types/state.js';
import type { CrossStackResolver, JudgedCrossStackValue } from './state-resolver.js';
import type {
  AttributeReadback,
  LocalStateProvider,
  LocalStateRecord,
} from './local-state-provider.js';
import { isCustomResourceType } from './secret-attributes.js';
import { attributeFromModel, cloudControlIdentifierFor } from './state-attribute-readback.js';
import { CfnProducerSecretJudge, type CfnExportEntry } from './cfn-producer-secrets.js';

export interface CfnLocalStateProviderOptions {
  cfnStackName: string;
  nestedPath?: readonly string[] | undefined;
  region: string;
  profile?: string;
  endpointOverride?: AwsEndpointOverride;
  label?: string;
  workload?: AwsEmulatorWorkload | undefined;
  quietMiss?: boolean;
}

export class CfnLocalStateProvider implements LocalStateProvider {
  public readonly label: string;
  private readonly cfnStackName: string;
  private readonly nestedPath: readonly string[];
  private nestedStackName: Promise<string> | undefined;
  private readonly region: string;
  private client: CloudFormationClient | undefined;
  private lambdaClient: LambdaClient | undefined;
  private ssmClient: SSMClient | undefined;
  private agentCoreControlClient: BedrockAgentCoreControlClient | undefined;
  private cloudControlClient: CloudControlClient | undefined;
  private readonly typeIdentities = new Map<string, Promise<TypeIdentity | ReadFailure>>();
  private readonly resourceModels = new Map<string, Promise<ResourceModel | ReadFailure>>();
  private readonly nestedStackOutputs = new Map<
    string,
    Promise<{ outputs: Record<string, string> } | ReadFailure>
  >();
  private readonly clientOptions: { region: string; profile?: string };
  private readonly endpointOverride: AwsEndpointOverride | undefined;
  private readonly workload: AwsEmulatorWorkload | undefined;
  private readonly quietMiss: boolean;
  private disposed = false;
  private lastLoadError: string | undefined;

  constructor(opts: CfnLocalStateProviderOptions) {
    this.cfnStackName = opts.cfnStackName;
    this.nestedPath = opts.nestedPath ?? [];
    this.region = opts.region;
    this.clientOptions = { region: opts.region };
    this.endpointOverride = opts.endpointOverride;
    this.workload = opts.workload;
    this.quietMiss = opts.quietMiss ?? false;
    this.label = opts.label ?? '--from-cfn-stack';
    if (opts.profile !== undefined && !opts.endpointOverride) {
      this.clientOptions.profile = opts.profile;
    }
  }

  /** Spread after `workloadClientConfig(...)` so the endpoint override wins. */
  private overrideClientConfig(): AwsProxyClientConfig {
    return this.endpointOverride ? awsEndpointOverrideClientConfig(this.endpointOverride) : {};
  }

  private getClient(): CloudFormationClient {
    if (this.disposed) {
      throw new Error('CfnLocalStateProvider used after dispose()');
    }
    if (!this.client) {
      this.client = new CloudFormationClient({
        ...workloadClientConfig({ profile: this.clientOptions.profile }),
        ...this.overrideClientConfig(),
        region: this.region,
        ...(this.clientOptions.profile !== undefined && { profile: this.clientOptions.profile }),
      });
    }
    return this.client;
  }

  private getLambdaClient(): LambdaClient {
    if (this.disposed) {
      throw new Error('CfnLocalStateProvider used after dispose()');
    }
    if (!this.lambdaClient) {
      this.lambdaClient = new LambdaClient({
        ...workloadClientConfig({ profile: this.clientOptions.profile }),
        ...this.overrideClientConfig(),
        region: this.region,
        ...(this.clientOptions.profile !== undefined && { profile: this.clientOptions.profile }),
      });
    }
    return this.lambdaClient;
  }

  private getAgentCoreControlClient(): BedrockAgentCoreControlClient {
    if (this.disposed) {
      throw new Error('CfnLocalStateProvider used after dispose()');
    }
    if (!this.agentCoreControlClient) {
      this.agentCoreControlClient = new BedrockAgentCoreControlClient({
        ...workloadClientConfig({ profile: this.clientOptions.profile }),
        ...this.overrideClientConfig(),
        region: this.region,
        ...(this.clientOptions.profile !== undefined && { profile: this.clientOptions.profile }),
      });
    }
    return this.agentCoreControlClient;
  }

  private getSsmClient(): SSMClient {
    if (this.disposed) {
      throw new Error('CfnLocalStateProvider used after dispose()');
    }
    if (!this.ssmClient) {
      this.ssmClient = new SSMClient({
        ...workloadClientConfig({
          profile: this.clientOptions.profile,
          ...(this.endpointOverride ? {} : { service: 'SSM', workload: this.workload }),
        }),
        ...this.overrideClientConfig(),
        region: this.region,
        ...(this.clientOptions.profile !== undefined && { profile: this.clientOptions.profile }),
      });
    }
    return this.ssmClient;
  }

  private getCloudControlClient(): CloudControlClient {
    if (this.disposed) {
      throw new Error('CfnLocalStateProvider used after dispose()');
    }
    if (!this.cloudControlClient) {
      this.cloudControlClient = new CloudControlClient({
        ...workloadClientConfig({ profile: this.clientOptions.profile }),
        ...this.overrideClientConfig(),
        region: this.region,
        ...(this.clientOptions.profile !== undefined && { profile: this.clientOptions.profile }),
      });
    }
    return this.cloudControlClient;
  }

  public async resolveAttribute(
    logicalId: string,
    resourceType: string,
    physicalId: string,
    attribute: string
  ): Promise<AttributeReadback> {
    if (this.disposed) {
      throw new Error('CfnLocalStateProvider used after dispose()');
    }
    if (isCustomResourceType(resourceType)) {
      return {
        reason: "a custom resource's attributes come from its handler and cannot be read back",
      };
    }
    if (resourceType === 'AWS::CloudFormation::Stack' && attribute.startsWith('Outputs.')) {
      return this.nestedStackOutput(physicalId, attribute.slice('Outputs.'.length));
    }
    const key = `${logicalId}\0${resourceType}\0${physicalId}`;
    let pending = this.resourceModels.get(key);
    if (!pending) {
      pending = this.readResourceModel(resourceType, physicalId);
      this.cacheUnlessFailed(this.resourceModels, key, pending);
    }
    const read = await pending;
    if ('reason' in read) return { reason: read.reason };
    const value = attributeFromModel(read.model, attribute);
    if (value === undefined) {
      return {
        reason: `the Cloud Control model of ${displayIdent(resourceType)} has no ${displayIdent(attribute)}`,
      };
    }
    return { value };
  }

  private cacheUnlessFailed<T>(
    cache: Map<string, Promise<T | { reason: string; transient?: boolean }>>,
    key: string,
    pending: Promise<T | { reason: string; transient?: boolean }>
  ): void {
    cache.set(key, pending);
    void pending.then((result) => {
      if (
        typeof result === 'object' &&
        result !== null &&
        'transient' in result &&
        result.transient === true &&
        cache.get(key) === pending
      ) {
        cache.delete(key);
      }
    });
  }

  private async readResourceModel(
    resourceType: string,
    physicalId: string
  ): Promise<ResourceModel | ReadFailure> {
    const identity = await this.typeIdentity(resourceType);
    if ('reason' in identity) return identity;
    const decided = cloudControlIdentifierFor(resourceType, physicalId, identity);
    if ('reason' in decided) return decided;
    try {
      const resp = await retryThrottled(() =>
        this.getCloudControlClient().send(
          new GetResourceCommand({ TypeName: resourceType, Identifier: decided.identifier })
        )
      );
      const raw = resp.ResourceDescription?.Properties;
      const model: unknown = typeof raw === 'string' ? JSON.parse(raw) : undefined;
      if (model === null || typeof model !== 'object' || Array.isArray(model)) {
        return { reason: 'Cloud Control GetResource returned no resource model' };
      }
      getLogger().debug(
        `${this.label}: read ${displayIdent(resourceType)} ${flattenToOneLine(physicalId)} through Cloud Control`
      );
      return { model: model as Record<string, unknown> };
    } catch (err) {
      if (err instanceof SyntaxError) {
        return { reason: 'Cloud Control GetResource returned a model that is not JSON' };
      }
      return {
        reason: `Cloud Control GetResource failed: ${formatAwsErrorForWarn(err, 'Cloud Control GetResource')}`,
        transient: true,
      };
    }
  }

  private typeIdentity(resourceType: string): Promise<TypeIdentity | ReadFailure> {
    let pending = this.typeIdentities.get(resourceType);
    if (!pending) {
      pending = (async (): Promise<TypeIdentity | ReadFailure> => {
        try {
          const resp = await retryThrottled(() =>
            this.getClient().send(
              new DescribeTypeCommand({ Type: 'RESOURCE', TypeName: resourceType })
            )
          );
          let primaryIdentifier: string[] = [];
          if (typeof resp.Schema === 'string') {
            const schema = JSON.parse(resp.Schema) as { primaryIdentifier?: unknown };
            if (Array.isArray(schema.primaryIdentifier)) {
              primaryIdentifier = schema.primaryIdentifier.filter(
                (p): p is string => typeof p === 'string'
              );
            }
          }
          return { provisioningType: resp.ProvisioningType, primaryIdentifier };
        } catch (err) {
          if (err instanceof SyntaxError) {
            return { reason: `the ${displayIdent(resourceType)} schema is not JSON` };
          }
          return {
            reason: `CloudFormation DescribeType failed: ${formatAwsErrorForWarn(err, 'CloudFormation DescribeType')}`,
            transient: true,
          };
        }
      })();
      this.cacheUnlessFailed(this.typeIdentities, resourceType, pending);
    }
    return pending;
  }

  private async nestedStackOutput(stackArn: string, name: string): Promise<AttributeReadback> {
    let pending = this.nestedStackOutputs.get(stackArn);
    if (!pending) {
      pending = (async () => {
        try {
          const resp = await retryThrottled(() =>
            this.getClient().send(new DescribeStacksCommand({ StackName: stackArn }))
          );
          return { outputs: buildOutputsMap(resp.Stacks?.[0]?.Outputs ?? []) };
        } catch (err) {
          return {
            reason: `CloudFormation DescribeStacks failed: ${formatAwsErrorForWarn(err, 'CloudFormation DescribeStacks (nested stack outputs)')}`,
            transient: true,
          };
        }
      })();
      this.cacheUnlessFailed(this.nestedStackOutputs, stackArn, pending);
    }
    const read = await pending;
    if ('reason' in read) return { reason: read.reason };
    if (!Object.hasOwn(read.outputs, name)) {
      return { reason: `the nested stack has no output ${displayIdent(name)}` };
    }
    return { value: read.outputs[name] };
  }

  public async resolveTemplateSsmParameters(
    template: CloudFormationTemplate
  ): Promise<ResolvedSsmParameters> {
    if (this.disposed) {
      throw new Error('CfnLocalStateProvider used after dispose()');
    }
    const refs = collectSsmParameterRefs(template);
    if (refs.length === 0) return { values: {}, secureStringLogicalIds: [] };
    const client = this.getSsmClient();
    return resolveSsmParameters(client, refs, this.label);
  }

  public async resolveDeployedFunctionEnv(
    functionPhysicalId: string
  ): Promise<Record<string, string> | undefined> {
    if (this.disposed) {
      throw new Error('CfnLocalStateProvider used after dispose()');
    }
    const logger = getLogger();
    const client = this.getLambdaClient();
    try {
      const resp = await client.send(
        new GetFunctionConfigurationCommand({ FunctionName: functionPhysicalId })
      );
      return resp.Environment?.Variables ?? {};
    } catch (err) {
      logger.warn(
        `${this.label}: GetFunctionConfiguration(${flattenToOneLine(functionPhysicalId)}) failed: ${formatAwsErrorForWarn(err, 'Lambda GetFunctionConfiguration')}. ` +
          `Intrinsic-valued env vars that need the deployed value will warn-and-drop (grant lambda:GetFunctionConfiguration or override via --env-vars).`
      );
      return undefined;
    }
  }

  public async resolveLambdaExecutionRoleArn(
    functionPhysicalId: string
  ): Promise<string | undefined> {
    if (this.disposed) {
      throw new Error('CfnLocalStateProvider used after dispose()');
    }
    const logger = getLogger();
    const client = this.getLambdaClient();
    try {
      const resp = await client.send(
        new GetFunctionConfigurationCommand({ FunctionName: functionPhysicalId })
      );
      // Full shape check, not `startsWith('arn:')`: this value is sent as
      // `AssumeRoleCommand.RoleArn`.
      if (isIamRoleArn(resp.Role)) {
        return resp.Role;
      }
      if (resp.Role !== undefined) {
        logger.warn(
          `${this.label}: GetFunctionConfiguration(${flattenToOneLine(functionPhysicalId)}) returned a Role that is not a well-formed IAM role ARN: ${describeRejectedRoleArn(resp.Role)}. ` +
            `Ignoring it. Pass the ARN explicitly: --assume-role <arn>.`
        );
      }
      return undefined;
    } catch (err) {
      logger.warn(
        `${this.label}: GetFunctionConfiguration(${flattenToOneLine(functionPhysicalId)}) for --assume-role auto-resolve failed: ${formatAwsErrorForWarn(err, 'Lambda GetFunctionConfiguration (--assume-role auto-resolve)')}. ` +
          `Pass the ARN explicitly: --assume-role <arn>.`
      );
      return undefined;
    }
  }

  public async resolveAgentCoreRuntimeRoleArn(
    runtimePhysicalId: string
  ): Promise<string | undefined> {
    if (this.disposed) {
      throw new Error('CfnLocalStateProvider used after dispose()');
    }
    const logger = getLogger();
    const client = this.getAgentCoreControlClient();
    try {
      const resp = await client.send(
        new GetAgentRuntimeCommand({ agentRuntimeId: runtimePhysicalId })
      );
      if (isIamRoleArn(resp.roleArn)) {
        return resp.roleArn;
      }
      if (resp.roleArn !== undefined) {
        logger.warn(
          `${this.label}: GetAgentRuntime(${flattenToOneLine(runtimePhysicalId)}) returned a roleArn that is not a well-formed IAM role ARN: ${describeRejectedRoleArn(resp.roleArn)}. ` +
            `Ignoring it. Pass the ARN explicitly: --assume-role <arn>.`
        );
      }
      return undefined;
    } catch (err) {
      logger.warn(
        `${this.label}: GetAgentRuntime(${flattenToOneLine(runtimePhysicalId)}) for --assume-role auto-resolve failed: ${formatAwsErrorForWarn(err, 'bedrock-agentcore-control GetAgentRuntime (--assume-role auto-resolve)')}. ` +
          `Pass the ARN explicitly: --assume-role <arn>.`
      );
      return undefined;
    }
  }

  private targetStackName(client: CloudFormationClient): Promise<string> {
    if (this.nestedPath.length === 0) return Promise.resolve(this.cfnStackName);
    this.nestedStackName ??= (async () => {
      let current = this.cfnStackName;
      for (const logicalId of this.nestedPath) {
        const resp = await client.send(
          new DescribeStackResourceCommand({ StackName: current, LogicalResourceId: logicalId })
        );
        const physical = resp.StackResourceDetail?.PhysicalResourceId;
        if (typeof physical !== 'string' || physical.length === 0) {
          throw new Error(
            `nested stack ${displayIdent(logicalId)} of ${displayStackName(current)} has no physical ID (not deployed yet?)`
          );
        }
        current = physical;
      }
      return current;
    })();
    this.nestedStackName.catch(() => {
      this.nestedStackName = undefined;
    });
    return this.nestedStackName;
  }

  public async load(
    _stackName: string,
    _synthRegion: string | undefined
  ): Promise<LocalStateRecord | undefined> {
    if (this.disposed) {
      throw new Error('CfnLocalStateProvider used after dispose()');
    }
    const logger = getLogger();
    const client = this.getClient();
    this.lastLoadError = undefined;
    this.resourceModels.clear();
    this.nestedStackOutputs.clear();

    let stackName: string;
    try {
      stackName = await this.targetStackName(client);
    } catch (err) {
      const detail = formatAwsErrorForWarn(err, 'CloudFormation DescribeStackResource');
      this.lastLoadError = `DescribeStackResource(${displayStackName(this.cfnStackName)}, nested stack ${this.nestedPath.map((id) => displayIdent(id)).join(' > ')}) failed: ${detail} (region=${displayIdent(this.region)})`;
      this.warnMiss(`${this.label}: ${this.lastLoadError}. Falling back.`);
      return undefined;
    }

    let resourceMap: Record<string, ResourceState>;
    try {
      const summaries = await fetchAllStackResources(client, stackName);
      resourceMap = buildResourceStateMap(summaries);
    } catch (err) {
      // Call once per failure: `formatAwsErrorForWarn` emits a debug line each time.
      const detail = formatAwsErrorForWarn(err, 'CloudFormation ListStackResources');
      this.lastLoadError = `ListStackResources(${displayStackName(stackName)}) failed: ${detail} (region=${displayIdent(this.region)})`;
      this.warnMiss(
        `${this.label}: ListStackResources(${displayStackName(stackName)}) failed: ${detail}. ` +
          `Was the stack deployed in region ${displayIdent(this.region)}? Falling back.`
      );
      return undefined;
    }

    let outputs: Record<string, string>;
    try {
      const resp = await client.send(new DescribeStacksCommand({ StackName: stackName }));
      const stack = resp.Stacks?.[0];
      if (!stack) {
        logger.warn(
          `${this.label}: DescribeStacks(${displayStackName(stackName)}) returned no stack; outputs will be empty.`
        );
        outputs = {};
      } else {
        outputs = buildOutputsMap(stack.Outputs ?? []);
      }
    } catch (err) {
      logger.warn(
        `${this.label}: DescribeStacks(${displayStackName(stackName)}) failed: ${formatAwsErrorForWarn(err, 'CloudFormation DescribeStacks')}. ` +
          `Outputs will be empty (Fn::GetStackOutput cannot resolve).`
      );
      outputs = {};
    }

    return {
      resources: resourceMap,
      outputs,
      region: this.region,
    };
  }

  private warnMiss(message: string): void {
    if (this.quietMiss) getLogger().debug(message);
    else getLogger().warn(message);
  }

  public getLastLoadError(): string | undefined {
    if (this.disposed) {
      throw new Error('CfnLocalStateProvider used after dispose()');
    }
    return this.lastLoadError;
  }

  public async buildCrossStackResolver(
    _consumerRegion: string
  ): Promise<CrossStackResolver | undefined> {
    if (this.disposed) {
      throw new Error('CfnLocalStateProvider used after dispose()');
    }
    const logger = getLogger();
    const client = this.getClient();
    const label = this.label;
    const region = this.region;
    let exportsPromise: Promise<Map<string, CfnExportEntry> | undefined> | undefined;

    const ensureExports = (): Promise<Map<string, CfnExportEntry> | undefined> => {
      if (exportsPromise) return exportsPromise;
      exportsPromise = fetchAllExportEntries(client).catch((err: unknown) => {
        logger.warn(
          `${label}: ListExports (${region}) failed: ${formatAwsErrorForWarn(err, 'CloudFormation ListExports')}. ` +
            `Fn::ImportValue intrinsics will warn-and-drop.`
        );
        return undefined;
      });
      return exportsPromise;
    };

    const judge = new CfnProducerSecretJudge(client, ensureExports, label, fetchAllStackResources);
    const resolveImport = async (exportName: string): Promise<string | undefined> => {
      const map = await ensureExports();
      if (!map) return undefined;
      return map.get(exportName)?.value;
    };

    const resolveGetStackOutput = async (
      producerStack: string,
      producerRegion: string,
      outputName: string
    ): Promise<string | undefined> => {
      logger.warn(
        `${label}: Fn::GetStackOutput ${displayUntrustedValue(producerStack)}.${displayUntrustedValue(outputName)} (${displayUntrustedValue(producerRegion)}) has no CloudFormation equivalent and cannot be resolved when reading state from a CloudFormation stack. ` +
          `Use Fn::ImportValue against an exported output instead.`
      );
      return undefined;
    };

    return {
      resolveImport,
      resolveGetStackOutput,
      async resolveImportJudged(exportName: string): Promise<JudgedCrossStackValue> {
        const value = await resolveImport(exportName);
        if (value === undefined) return { value };
        const judgement = await judge.judgeExport(exportName, value);
        return judgement === undefined ? { value } : { value, ...judgement };
      },
      resolveGetStackOutputJudged: async (producerStack, producerRegion, outputName) => ({
        value: await resolveGetStackOutput(producerStack, producerRegion, outputName),
      }),
    };
  }

  public dispose(): void {
    this.disposed = true;
    if (this.client) {
      this.client.destroy();
      this.client = undefined;
    }
    if (this.lambdaClient) {
      this.lambdaClient.destroy();
      this.lambdaClient = undefined;
    }
    if (this.ssmClient) {
      this.ssmClient.destroy();
      this.ssmClient = undefined;
    }
    if (this.agentCoreControlClient) {
      this.agentCoreControlClient.destroy();
      this.agentCoreControlClient = undefined;
    }
    if (this.cloudControlClient) {
      this.cloudControlClient.destroy();
      this.cloudControlClient = undefined;
    }
  }
}

interface TypeIdentity {
  provisioningType?: string | undefined;
  primaryIdentifier: string[];
}

/**
 * `DescribeType` and Cloud Control have low, account-shared rates, so retry beyond the SDK's own
 * attempts.
 */
const THROTTLING_ERRORS = new Set([
  'Throttling',
  'ThrottlingException',
  'ThrottledException',
  'TooManyRequestsException',
  'RequestLimitExceeded',
  'RequestThrottled',
  'RequestThrottledException',
]);

function isThrottled(err: unknown): boolean {
  const e = err as { name?: unknown; $retryable?: { throttling?: unknown } } | undefined;
  return (
    (typeof e?.name === 'string' && THROTTLING_ERRORS.has(e.name)) ||
    e?.$retryable?.throttling === true
  );
}

export const READBACK_THROTTLE_BACKOFF_MS: readonly number[] = [500, 1000, 2000, 4000, 8000];

export async function retryThrottled<T>(
  call: () => Promise<T>,
  backoffMs: readonly number[] = READBACK_THROTTLE_BACKOFF_MS
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await call();
    } catch (err) {
      const wait = backoffMs[attempt];
      if (wait === undefined || !isThrottled(err)) throw err;
      await new Promise((r) => setTimeout(r, wait + Math.floor(Math.random() * wait)));
    }
  }
}

interface ReadFailure {
  reason: string;
  transient?: boolean;
}

interface ResourceModel {
  model: Record<string, unknown>;
}

export function buildResourceStateMap(
  stackResources: Array<{
    LogicalResourceId?: string | undefined;
    PhysicalResourceId?: string | undefined;
    ResourceType?: string | undefined;
  }>
): Record<string, ResourceState> {
  const out: Record<string, ResourceState> = {};
  for (const r of stackResources) {
    if (!r.LogicalResourceId || !r.PhysicalResourceId || !r.ResourceType) {
      continue;
    }
    // `physicalId` is unsanitized wire data kept exact for consumers; flatten it wherever it is
    // logged.
    out[r.LogicalResourceId] = {
      physicalId: r.PhysicalResourceId,
      resourceType: r.ResourceType,
      properties: {},
      attributes: {},
      dependencies: [],
    };
  }
  return out;
}

export function buildOutputsMap(
  outputs: Array<{ OutputKey?: string | undefined; OutputValue?: string | undefined }>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const o of outputs) {
    if (o.OutputKey === undefined || o.OutputValue === undefined) continue;
    out[o.OutputKey] = o.OutputValue;
  }
  return out;
}

/** Not `DescribeStackResources`: it returns only the first 100 resources, with no `NextToken`. */
export async function fetchAllStackResources(
  client: CloudFormationClient,
  stackName: string
): Promise<
  Array<{
    LogicalResourceId?: string | undefined;
    PhysicalResourceId?: string | undefined;
    ResourceType?: string | undefined;
  }>
> {
  const out: Array<{
    LogicalResourceId?: string | undefined;
    PhysicalResourceId?: string | undefined;
    ResourceType?: string | undefined;
  }> = [];
  let nextToken: string | undefined;
  let pages = 0;
  do {
    const resp = await client.send(
      new ListStackResourcesCommand({
        StackName: stackName,
        ...(nextToken !== undefined && { NextToken: nextToken }),
      })
    );
    for (const summary of resp.StackResourceSummaries ?? []) {
      out.push(summary);
    }
    nextToken = resp.NextToken;
    pages += 1;
    if (pages > 100) {
      throw new Error(
        'ListStackResources pagination exceeded 100 pages — likely a malformed NextToken loop.'
      );
    }
  } while (nextToken !== undefined && nextToken !== '');
  return out;
}

export async function fetchAllExports(client: CloudFormationClient): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const [name, entry] of await fetchAllExportEntries(client)) out.set(name, entry.value);
  return out;
}

export async function fetchAllExportEntries(
  client: CloudFormationClient
): Promise<Map<string, CfnExportEntry>> {
  const out = new Map<string, CfnExportEntry>();
  let nextToken: string | undefined;
  let pages = 0;
  do {
    const resp = await client.send(
      new ListExportsCommand({ ...(nextToken !== undefined && { NextToken: nextToken }) })
    );
    for (const exp of resp.Exports ?? []) {
      if (exp.Name === undefined || exp.Value === undefined) continue;
      out.set(exp.Name, { value: exp.Value, exportingStackId: exp.ExportingStackId });
    }
    nextToken = resp.NextToken;
    pages += 1;
    if (pages > 50) {
      throw new Error(
        'ListExports pagination exceeded 50 pages — likely a malformed NextToken loop.'
      );
    }
  } while (nextToken !== undefined && nextToken !== '');
  return out;
}

/**
 * Keep one line (studio splits on newlines) and never print raw `err.name`/`message`: credential
 * errors can carry secrets.
 */
export function formatAwsErrorForWarn(err: unknown, operation: string): string {
  const described = describeAwsFailureForWarn(err, operation);
  const status = (err as { $metadata?: { httpStatusCode?: unknown } } | undefined)?.$metadata
    ?.httpStatusCode;
  return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status < 600
    ? `${described} (HTTP ${status})`
    : described;
}

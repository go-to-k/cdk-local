/**
 * `CfnLocalStateProvider` — implementation of {@link LocalStateProvider}
 * backed by a deployed CloudFormation stack. Powers `cdkl *
 * --from-cfn-stack` (issue #606).
 *
 * The shape mirrors the SAM CLI's `sam local invoke --stack-name X`
 * behavior: reach into a deployed CFn stack via `ListStackResources`
 * to look up physical IDs of every same-stack resource, then make those
 * IDs available to the existing `state-resolver.ts` substitution engine.
 * This lets `cdkl *` substitute env vars / secrets / images that
 * reference deployed resources in a CDK app deployed via the upstream
 * CDK CLI (`cdk deploy` → CloudFormation) WITHOUT first migrating the
 * stack into a separate state store.
 *
 * Wire-format mapping:
 *
 *   - `Ref: <LogicalId>` → resolved via the synthetic `ResourceState`
 *     map built from `ListStackResources.StackResourceSummaries[]` (one
 *     entry per `(LogicalResourceId, PhysicalResourceId, ResourceType)`
 *     tuple).
 *   - `Fn::GetAtt: [<LogicalId>, <Attr>]` → not in `ListStackResources`
 *     (physical IDs only). A command reads each uncaptured attribute it
 *     substitutes back through {@link CfnLocalStateProvider.resolveAttribute}
 *     (Cloud Control `GetResource`, go-to-k/cdk-local#1063). A Lambda's own
 *     env var the read-back cannot answer falls back to
 *     {@link CfnLocalStateProvider.resolveDeployedFunctionEnv}
 *     (`lambda:GetFunctionConfiguration`): CloudFormation resolved every
 *     intrinsic into the deployed function's `Environment.Variables`. What
 *     neither answers warns and drops, overridable via `--env-vars`.
 *   - `Fn::ImportValue: <exportName>` → resolved via `ListExports`
 *     (paginated). Same-region only — CFn exports are region-scoped.
 *   - `Fn::GetStackOutput` → rejected with a clear pointer that the
 *     intrinsic has no CFn equivalent (exports + outputs are the only
 *     cross-stack vocabulary CFn understands).
 *   - Stack outputs (consumed by both `Fn::GetStackOutput` and the
 *     cross-stack-resolver's index-miss fallback) → sourced from
 *     `DescribeStacks.Outputs[]`.
 *
 * Region handling: the provider takes a single region at construction
 * time (the `cdkl *` commands resolve this from
 * `--stack-region` > `--region` > `AWS_REGION` > the synth-derived
 * region per the existing `--from-state` precedence). Cross-region
 * `Fn::ImportValue` is out of scope for v1 (CFn's `ListExports` is
 * region-scoped; a future PR can add a multi-region scan if real
 * usage justifies it).
 *
 * AWS API contract notes:
 *
 *   - `ListStackResources` is paginated and returns EVERY resource in
 *     the stack across pages. We deliberately do NOT use
 *     `DescribeStackResources` here: that API returns only the first
 *     100 resources (AWS-documented hard cap) with no `NextToken`, so a
 *     stack with > 100 resources silently loses its tail — every `Ref`
 *     to a dropped resource then warn-and-drops its env var. The
 *     provider walks `ListStackResources`'s `NextToken` until the page
 *     set is exhausted so all resources are mapped regardless of count.
 *   - `DescribeStacks` is unpaginated when called with `StackName`.
 *   - `ListExports` is paginated; the provider walks `NextToken` until
 *     the page set is exhausted.
 */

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
  /**
   * CFn stack name to read physical IDs / outputs from. Required; the
   * CLI layer resolves the bare-vs-explicit form (`--from-cfn-stack`
   * with no value → uses the host stack name) before calling the
   * provider.
   */
  cfnStackName: string;
  /**
   * For a CDK nested stack: the `AWS::CloudFormation::Stack` logical IDs
   * from `cfnStackName` (the top-level stack) down to it. Each hop's
   * physical ID (the nested stack's ARN) is read with
   * `DescribeStackResource` on first use, and every call then targets the
   * nested stack.
   */
  nestedPath?: readonly string[] | undefined;
  /**
   * AWS region the CFn stack lives in. Reused from `--stack-region`
   * per issue #606 recommendation (no separate `--cfn-stack-region` flag).
   */
  region: string;
  /**
   * Optional AWS profile name. When set, threaded through to the
   * `CloudFormationClient` config so the SDK reads credentials from the
   * named profile in `~/.aws/credentials` / `~/.aws/config`. When unset,
   * the SDK's default credential chain (env vars / `AWS_PROFILE` /
   * shared config / IAM role) picks the credentials.
   *
   * Issue #628: an earlier revision captured this option but did NOT
   * pass it to the client, so `cdkl start-api --from-cfn-stack
   * <stack> --profile <profile>` silently queried the default account
   * and failed with "Stack does not exist" when the stack lived
   * elsewhere. Matches the threading pattern in
   * `S3LocalStateProvider` / `S3StateBackend` /
   * `src/utils/aws-region-resolver.ts` — every other cdk-local command
   * already passes `profile` straight to the SDK client.
   */
  profile?: string;
  /**
   * Read a copy of the stack deployed somewhere else: every client this
   * provider builds goes to this endpoint with its credentials and CA instead
   * of the process's own AWS configuration (`profile` is then ignored). Mixed
   * mode uses it for the AWS Emulator side of per-service name resolution
   * (`createMixedModeStateProvider`).
   */
  endpointOverride?: AwsEndpointOverride;
  /**
   * The label its warnings start with (default `--from-cfn-stack`). Mixed
   * mode names the emulator side, so its misses do not read as real-AWS ones.
   */
  label?: string;
  /**
   * The one workload this provider resolves for. In AWS Emulator mixed mode
   * an SSM-backed template parameter is then read where THAT workload's SSM
   * calls go (its own `"real-aws"` exceptions); without it, by the
   * `Parameters` exceptions.
   */
  workload?: AwsEmulatorWorkload | undefined;
  /**
   * Log a stack this provider cannot read at debug level instead of warn: it
   * is one candidate of several for the AWS Emulator copy
   * (`createEmulatorStateDetector`), which reports the outcome itself and
   * names this reason when no candidate has the stack.
   */
  quietMiss?: boolean;
}

export class CfnLocalStateProvider implements LocalStateProvider {
  // erasableSyntaxOnly forbids parameter-property shorthand; declare
  // fields explicitly + assign in the body.
  public readonly label: string;
  private readonly cfnStackName: string;
  private readonly nestedPath: readonly string[];
  private nestedStackName: Promise<string> | undefined;
  private readonly region: string;
  // The CFn client is constructed lazily on the first `load` /
  // `buildCrossStackResolver` call so a CLI invocation that never
  // exercises the provider (e.g. when the synth template has no
  // intrinsic-valued env vars) doesn't open a needless client.
  private client: CloudFormationClient | undefined;
  // The Lambda client is constructed lazily on the first
  // `resolveDeployedFunctionEnv` call so invocations that never need the
  // deployed-env fallback (no unresolvable intrinsic in any consumer
  // Lambda's env) don't open a needless client.
  private lambdaClient: LambdaClient | undefined;
  // The SSM client is constructed lazily on the first
  // `resolveTemplateSsmParameters` call so invocations whose templates
  // declare no `AWS::SSM::Parameter::Value` parameters don't open a
  // needless client.
  private ssmClient: SSMClient | undefined;
  // The Bedrock AgentCore control client is constructed lazily on the
  // first `resolveAgentCoreRuntimeRoleArn` call so invocations that
  // never need the deployed-role fallback for an AgentCore Runtime
  // don't open a needless client.
  private agentCoreControlClient: BedrockAgentCoreControlClient | undefined;
  // The Cloud Control client is constructed lazily on the first
  // `resolveAttribute` call that reaches `GetResource`, so a run whose
  // `Fn::GetAtt`s all resolve (or that has none) opens no client.
  private cloudControlClient: CloudControlClient | undefined;
  // `resolveAttribute` caches (go-to-k/cdk-local#1063), single-flight: one
  // `DescribeType` per type for the run, one `GetResource` per resource and
  // one `DescribeStacks` per nested stack per `load()` (a reload re-reads, so
  // a changed attribute or nested output is not served stale). A failed AWS
  // call is not cached: the next ask retries it.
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
  // Issue #611 NIT 2: `dispose()` is terminal. The lazy `getClient()`
  // path would otherwise resurrect the client on a post-dispose
  // `load()` / `buildCrossStackResolver()` call, which violates the
  // interface contract (the CLI calls `dispose()` in its outer
  // `finally`, so any subsequent provider use is a programming bug).
  // Flip the flag in `dispose()` and throw on any operational entry
  // point so the bug surfaces loudly.
  private disposed = false;
  // Single-line failure message captured by the most recent failed
  // `load()` call, exposed via `getLastLoadError()` so downstream
  // resolvers can flip the "pass --from-cfn-stack" hint into a precise
  // "the state-source attempt failed: ..." remedy. Reset to undefined
  // on a successful `load()` so a stale failure from a previous call
  // is never reported. The recorded text intentionally excludes the
  // `--from-cfn-stack:` label prefix the warn-logger adds; the resolver
  // wraps it in its own framing.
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

  /**
   * Spread right after `workloadClientConfig(...)`: under an endpoint override
   * its endpoint, handler and credentials replace the process's own.
   */
  private overrideClientConfig(): AwsProxyClientConfig {
    return this.endpointOverride ? awsEndpointOverrideClientConfig(this.endpointOverride) : {};
  }

  private getClient(): CloudFormationClient {
    if (this.disposed) {
      throw new Error('CfnLocalStateProvider used after dispose()');
    }
    if (!this.client) {
      // Profile threading matches `S3LocalStateProvider` /
      // `S3StateBackend` / `src/utils/aws-region-resolver.ts` — every
      // other cdk-local command already passes the CLI's `--profile` through
      // to the SDK client constructor so the SDK's profile-aware
      // credential resolution picks up the named profile from
      // `~/.aws/credentials` / `~/.aws/config`. Issue #628.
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
      // Reuse the SAME region + profile threading as the CFn / Lambda
      // clients so the SSM read targets the same account / region the
      // `--from-cfn-stack` state load used (issue #628 / #94). A second
      // credential resolution path would risk reading SSM from the
      // default account while CFn read from the named profile's account.
      // In AWS Emulator mixed mode an SSM-backed parameter's value follows the
      // SSM route, like a `{{resolve:ssm:...}}`; the stack reads above stay on
      // the side this provider was built for (`createMixedModeStateProvider`
      // resolves names per service).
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
      // Same side, region and profile as the CloudFormation client: the
      // resource is read where the stack was (the emulator side of mixed mode
      // passes its endpoint override, the real side none).
      this.cloudControlClient = new CloudControlClient({
        ...workloadClientConfig({ profile: this.clientOptions.profile }),
        ...this.overrideClientConfig(),
        region: this.region,
        ...(this.clientOptions.profile !== undefined && { profile: this.clientOptions.profile }),
      });
    }
    return this.cloudControlClient;
  }

  /**
   * Read one `Fn::GetAtt` attribute of a deployed resource the
   * `ListStackResources` record does not carry (go-to-k/cdk-local#1063). See
   * {@link LocalStateProvider.resolveAttribute}.
   *
   * - A nested stack's `Outputs.<Name>`: `DescribeStacks` on the nested stack.
   * - A custom resource: not readable (its handler returned the attributes).
   * - Anything else: Cloud Control `GetResource`, the identifier picked by
   *   {@link cloudControlIdentifierFor} from the type's schema
   *   (`DescribeType`), the attribute read from the returned model.
   *
   * Every failure is a `{ reason }`; never throws (but after `dispose()`).
   */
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

  /**
   * Cache `pending` under `key`, and drop it again when it settles as a failed
   * AWS call (`{ reason, transient: true }`): a throttle or a network blip must
   * not stick for the run. A deterministic skip (a composite identifier, an
   * attribute the model lacks) stays cached.
   */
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

  /** The type's provisioning type and schema `primaryIdentifier`, once per type. */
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

  /** `Outputs.<name>` of a nested stack, from `DescribeStacks` on its ARN. */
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

  /**
   * Resolve the synthesized template's SSM-backed `Parameters`
   * (`AWS::SSM::Parameter::Value<...>`, list forms included) into a
   * `parameterLogicalId -> value` map via SSM Parameter Store. See
   * {@link LocalStateProvider.resolveTemplateSsmParameters}.
   *
   * Returns an empty map (and opens no SSM client) when the template
   * declares no SSM-backed parameters. Best-effort: SSM failures are
   * absorbed inside {@link resolveSsmParameters} with a per-chunk warn.
   */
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

  /**
   * Read a deployed Lambda function's already-resolved
   * `Environment.Variables` via `lambda:GetFunctionConfiguration`. See
   * {@link LocalStateProvider.resolveDeployedFunctionEnv} for why this
   * closes the `Fn::GetAtt`/`Fn::Sub`/cross-stack gap for a consumer
   * function's own env vars.
   *
   * Best-effort: on any expected miss (function not found, access
   * denied, throttling) logs a warn and returns `undefined` so the
   * caller falls back to warn-and-drop on the affected keys. Never
   * throws out of the substitution pass.
   */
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
      // `Environment.Variables` is the deploy-time-resolved map. Absent
      // when the function declares no env vars — treat as empty so the
      // caller's fallback simply fills nothing.
      return resp.Environment?.Variables ?? {};
    } catch (err) {
      logger.warn(
        `${this.label}: GetFunctionConfiguration(${flattenToOneLine(functionPhysicalId)}) failed: ${formatAwsErrorForWarn(err, 'Lambda GetFunctionConfiguration')}. ` +
          `Intrinsic-valued env vars that need the deployed value will warn-and-drop (grant lambda:GetFunctionConfiguration or override via --env-vars).`
      );
      return undefined;
    }
  }

  /**
   * Read a deployed Lambda function's execution-role ARN via
   * `lambda:GetFunctionConfiguration`'s `Configuration.Role` field.
   * See {@link LocalStateProvider.resolveLambdaExecutionRoleArn}.
   *
   * Best-effort: on any expected miss (function not found, access
   * denied, throttling) logs a warn and returns `undefined` so the
   * caller falls through to the existing "Pass the ARN explicitly:
   * --assume-role <arn>" path. Never throws.
   */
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
      // Issue #607: a SHAPE check, not `startsWith('arn:')`. This value is
      // not only printed — it is handed straight to
      // `AssumeRoleCommand.RoleArn`, so a bound at the log line would cover
      // only half of it.
      if (isIamRoleArn(resp.Role)) {
        return resp.Role;
      }
      // A field that is ABSENT stays silent: there is nothing to report and
      // the caller already warns that it could not resolve a role. A field
      // that is PRESENT and rejected is different — it is either a real
      // misconfiguration (a role name, an ARN of the wrong resource type) or
      // an endpoint returning something it should not, and the caller's
      // generic "could not resolve" says neither. So it warns HERE, where the
      // rejected value is still in hand, and still returns `undefined` so the
      // existing "pass the ARN explicitly" fallback is unchanged.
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

  /**
   * Read a deployed AgentCore Runtime's execution-role ARN via
   * `bedrock-agentcore-control:GetAgentRuntime`'s `roleArn` field.
   * See {@link LocalStateProvider.resolveAgentCoreRuntimeRoleArn}.
   *
   * Best-effort: on any expected miss (runtime not found, access
   * denied, throttling) logs a warn and returns `undefined` so the
   * caller falls through to the existing "Pass the ARN explicitly:
   * --assume-role <arn>" path. Never throws.
   */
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
      // Issue #607 — same shape check, same reason, as the Lambda sibling
      // above: this value is SENT as `AssumeRoleCommand.RoleArn`.
      if (isIamRoleArn(resp.roleArn)) {
        return resp.roleArn;
      }
      // Present-but-rejected warns; absent stays silent. See the sibling.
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

  /**
   * The stack every call targets: `cfnStackName`, or for a nested stack the
   * physical ID of the last hop of `nestedPath`. Resolved once.
   */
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
    // A failed lookup is retried on the next load.
    this.nestedStackName.catch(() => {
      this.nestedStackName = undefined;
    });
    return this.nestedStackName;
  }

  /**
   * Load the deployed CFn stack's resources + outputs and return them
   * as a synthetic `LocalStateRecord` (matching the shape the existing
   * S3-state-driven path produces). `synthRegion` is accepted for
   * interface parity with the S3 provider but ignored here — the
   * provider is region-bound at construction time.
   *
   * Best-effort: on any CFn API failure (stack not found, access
   * denied, throttling) the provider logs a warn and returns
   * `undefined`. The caller then falls back to the PR 1 warn-and-drop
   * behavior on every intrinsic-valued env var.
   */
  public async load(
    _stackName: string,
    _synthRegion: string | undefined
  ): Promise<LocalStateRecord | undefined> {
    if (this.disposed) {
      throw new Error('CfnLocalStateProvider used after dispose()');
    }
    const logger = getLogger();
    const client = this.getClient();
    // Clear any stale failure detail from a previous call so
    // `getLastLoadError()` only reflects this invocation's outcome.
    this.lastLoadError = undefined;
    // A new load is a new snapshot of the stack: attributes are read afresh.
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
      // Capture the same failure detail the warn emits so resolvers
      // downstream can surface it verbatim in their error. The recorded
      // text excludes the `--from-cfn-stack:` label prefix; the
      // resolver wraps it in its own framing.
      // Rendered ONCE and reused. Issue #579 -- `formatAwsErrorForWarn` now
      // EMITS the `debug` line carrying the withheld text, so calling it twice
      // for one failure prints that line twice.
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

  /** A stack this provider could not read: warn, or debug under `quietMiss`. */
  private warnMiss(message: string): void {
    if (this.quietMiss) getLogger().debug(message);
    else getLogger().warn(message);
  }

  /**
   * Return the failure detail captured by the most recent failed
   * `load()` call, or `undefined` when the latest call succeeded /
   * was never made. Surfaces the same `ListStackResources(<name>) failed: ...`
   * text the warn-logger emits so downstream resolvers can embed it
   * verbatim in their error and avoid the misleading "pass
   * --from-cfn-stack" hint when the user already passed it.
   *
   * Throws after `dispose()` to keep parity with the other operational
   * entry points on this class — a post-dispose caller is a programming
   * bug, and surfacing it loudly is cheaper than silently returning a
   * stale captured message after the provider's state is conceptually
   * gone.
   */
  public getLastLoadError(): string | undefined {
    if (this.disposed) {
      throw new Error('CfnLocalStateProvider used after dispose()');
    }
    return this.lastLoadError;
  }

  /**
   * Build a `CrossStackResolver` that resolves `Fn::ImportValue` via
   * `cloudformation:ListExports`. `Fn::GetStackOutput` is rejected here
   * — it has no CFn-side equivalent, and the user-visible error message
   * names the right intrinsic (`Fn::ImportValue`) for that use case.
   *
   * `consumerRegion` is accepted for interface parity with the S3
   * provider but the `CfnLocalStateProvider` only resolves exports in
   * the region the stack lives in (which is the same region the
   * consumer Lambda runs in for the common single-region use case).
   * A future PR can extend this to multi-region by walking the SDK's
   * partition-aware region list.
   */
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
    // Memoize the exports map across multiple `Fn::ImportValue` lookups
    // in one substitution pass so a multi-import env block doesn't pay
    // N round-trips to ListExports.
    //
    // Issue #611 fix: cache the in-flight Promise (not just the
    // resolved value) so parallel `resolveImport` callers single-flight
    // through ONE `ListExports` walk. Without this, two awaiting
    // callers both see `cachedExports === undefined` at entry, both
    // fire `fetchAllExports`, and the cache only "saves" later
    // sequential callers. The parallel race is realistic: a single
    // env block with two `Fn::ImportValue`s drives the substitution
    // engine through `Promise.all`-shaped concurrent resolver calls.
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

    // go-to-k/cdkd#6339: what each export's producer stack says is a secret,
    // read only when a judged variant is called (the ECS post-pass and the
    // async env helper), once per export; the plain methods read nothing more.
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
      // `Fn::GetStackOutput` has no CFn-side equivalent (CFn templates
      // use `Fn::ImportValue` + an explicit `Outputs.<name>.Export`);
      // rather than silently returning undefined we surface a
      // logger.warn naming the intrinsic and the producer so the user
      // sees why the env var dropped. The `state-resolver.ts` async
      // path turns the `undefined` into its own per-key warn with the
      // standard "output not found in producer stack state" message,
      // so skipping the warn here would mask the nature of the gap.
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
      // `Fn::GetStackOutput` never resolves here (above): nothing to judge.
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

/** What `DescribeType` says about a type's Cloud Control identifier. */
interface TypeIdentity {
  provisioningType?: string | undefined;
  primaryIdentifier: string[];
}

/**
 * Error names AWS uses for a throttled call. `DescribeType` and Cloud Control
 * have low per-account rates shared with every other session on the account,
 * so a read-back call that the SDK's own (standard, 3-attempt) retries could
 * not get through is retried here with a longer backoff before it fails.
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

/** Backoff before each retry of a throttled read-back call (ms; jittered up to 2x). */
export const READBACK_THROTTLE_BACKOFF_MS: readonly number[] = [500, 1000, 2000, 4000, 8000];

/**
 * `call()`, retried after {@link READBACK_THROTTLE_BACKOFF_MS} while it fails
 * throttled (go-to-k/cdk-local#1063). Any other error, or a throttle past the
 * last backoff, is thrown as it is.
 */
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

/** Why a read failed; `transient` for a failed AWS call, retried on the next ask. */
interface ReadFailure {
  reason: string;
  transient?: boolean;
}

/** A Cloud Control resource model (`GetResource`'s `Properties`, parsed). */
interface ResourceModel {
  model: Record<string, unknown>;
}

/**
 * Build the synthetic per-logical-id resource map from
 * `ListStackResources` output. Each `ResourceState` carries the
 * physical id (covers `Ref`) and the resource type; `attributes` is
 * left empty: `ListStackResources` returns none, and the attributes a
 * command substitutes are read back on demand
 * ({@link CfnLocalStateProvider.resolveAttribute}). The other
 * `ResourceState` fields (`properties`, `dependencies`, etc.) are
 * also left empty since the substituter doesn't read them.
 *
 * Exported for unit testing.
 */
export function buildResourceStateMap(
  stackResources: Array<{
    LogicalResourceId?: string | undefined;
    PhysicalResourceId?: string | undefined;
    ResourceType?: string | undefined;
  }>
): Record<string, ResourceState> {
  const out: Record<string, ResourceState> = {};
  for (const r of stackResources) {
    // CFn occasionally returns half-populated entries for mid-create
    // resources or sentinels like `AWS::CDK::Metadata`. Skip them —
    // they have no usable physical id, and the substituter would
    // report `Ref: <id>` as unresolved with a clearer error.
    if (!r.LogicalResourceId || !r.PhysicalResourceId || !r.ResourceType) {
      continue;
    }
    // Issue #579 — `PhysicalResourceId` is copied through with no validation,
    // and it is WIRE-DERIVED: `ListStackResources` returns whatever the
    // endpoint says. A physical id that reaches a `logger.warn` template is
    // therefore the same forging surface as an error message, and one that
    // fires on a path where the endpoint ALSO controls whether the follow-up
    // call fails. The flatten is applied at each of those templates
    // (`GetFunctionConfiguration` / `GetAgentRuntime`) rather than here,
    // because the id's OTHER consumers (the substitution engine, an
    // `AssumeRoleCommand.RoleArn`) want the value the endpoint actually sent,
    // not a space-substituted one.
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

/**
 * Build the outputs map from `DescribeStacks.Outputs[]`. CFn outputs
 * are stringly typed at the wire level (key + value, with the value
 * always a string), so the cast is safe.
 *
 * Exported for unit testing.
 */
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

/**
 * Walk `ListStackResources` until every page is consumed and return the
 * full `StackResourceSummary[]`. `ListStackResources` is paginated and
 * returns up to 100 resources per page; the provider must walk every
 * page so stacks with more than 100 resources are mapped completely.
 *
 * This is the reason the provider does not use `DescribeStackResources`:
 * that API caps its response at the first 100 resources with no
 * `NextToken`, so a > 100-resource stack silently loses its tail and the
 * dropped resources' `Ref`s become unresolvable. Exported for unit
 * testing.
 */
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
  // Safety bound — a CFn stack holds at most 500 resources by default
  // (raisable, but far below this ceiling) and ListStackResources returns
  // up to 100 per page, so a real stack needs only a handful of pages.
  // 100 pages defends against a hypothetical NextToken loop without ever
  // tripping on a legitimate stack.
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
    // Treat an empty-string NextToken as terminal (mirrors fetchAllExports):
    // the SDK types it as `string | undefined`; AWS should not return `''`
    // but if it does, looping on it would waste round-trips.
  } while (nextToken !== undefined && nextToken !== '');
  return out;
}

/**
 * Walk `ListExports` until every page is consumed and return the
 * `Name -> Value` map. Same-region only (CFn exports are
 * region-scoped); the caller picks the region at provider
 * construction time.
 *
 * Exported for unit testing.
 */
export async function fetchAllExports(client: CloudFormationClient): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const [name, entry] of await fetchAllExportEntries(client)) out.set(name, entry.value);
  return out;
}

/**
 * {@link fetchAllExports}, keeping each export's `ExportingStackId`, which
 * the producer-secret check reads its producer from (go-to-k/cdkd#6339).
 *
 * Exported for unit testing.
 */
export async function fetchAllExportEntries(
  client: CloudFormationClient
): Promise<Map<string, CfnExportEntry>> {
  const out = new Map<string, CfnExportEntry>();
  let nextToken: string | undefined;
  // Safety bound — CFn allows at most ~200 exports per account/region,
  // so 50 pages of 100 each is well above the realistic ceiling.
  // Defends against a hypothetical pagination bug returning the same
  // NextToken in a loop.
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
    // Issue #611 NIT 3: defend against an empty-string `NextToken`. The
    // SDK type allows `string | undefined`; AWS shouldn't return `''`
    // in practice, but if it ever does the loop would keep firing
    // `ListExports({ NextToken: '' })` until the 50-page bound — wasted
    // round-trips on an empty result page. Treat `''` as terminal.
  } while (nextToken !== undefined && nextToken !== '');
  return out;
}

/**
 * Format an AWS SDK error as `<name> (HTTP <status>): <message>` so the
 * surfaced warn name the error class (e.g. `ThrottlingException`,
 * `AccessDeniedException`, `ValidationError`) and HTTP status alongside
 * the human-readable message. Falls back to the bare message for
 * non-SDK errors (the existing pre-issue-#611 behavior) so non-AWS
 * thrown values still surface meaningfully. Exported for unit testing.
 *
 * Issue #611 NIT 4 — `normalizeAwsError` in `utils/error-handler.ts` is
 * S3-bucket-specific (it rewrites the synthetic `Unknown`/`UnknownError`
 * with bucket / region context), so the CFn provider extracts the
 * pieces directly here.
 *
 * Issue #578 flattened the result to ONE LINE, because this warn is relayed
 * onto a `cdkl studio` serve child's stdout where `studio-serve-manager`
 * splits on `\n`: an embedded newline puts line 2 on the stream with no
 * `WARN: ` prefix, so it clears the diagnostic bound and matches a ready
 * pattern at `^`.
 *
 * Issue #579 finished the job. Flattening closed the forged-LINE half while
 * leaving the OTHER two open: the wire-derived `err.name` was interpolated
 * UNCLAMPED (`@aws-sdk/core` builds it from `x-amzn-errortype` with no length
 * cap and no character class), and `err.message` printed verbatim whatever
 * population it came from. LEVEL: every caller below is a DEFAULT-level warn.
 * RECONSTRUCTION: each `catch` wraps a `client.send(...)` — CloudFormation,
 * Lambda, or bedrock-agentcore-control — which resolves the credential chain
 * before the request goes out, so the `catch` sees both a
 * `CredentialsProviderError` (whose message can be a `credential_process`
 * command line) and a modeled service exception whose message IS the
 * diagnosis. That is exactly {@link describeAwsFailureForWarn}'s split, so
 * this is now a thin decoration over it rather than a second spelling of the
 * policy: `operation` names the call for the `debug` line the helper emits on
 * the withheld branch.
 *
 * The HTTP status is KEPT and moved to a suffix. Unlike the name it is not
 * body-derived — the SDK reads it off the HTTP response line — but it is
 * still range-guarded to an integer status, since `$metadata` is a plain
 * object a hostile shape could carry anything on.
 */
export function formatAwsErrorForWarn(err: unknown, operation: string): string {
  const described = describeAwsFailureForWarn(err, operation);
  const status = (err as { $metadata?: { httpStatusCode?: unknown } } | undefined)?.$metadata
    ?.httpStatusCode;
  return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status < 600
    ? `${described} (HTTP ${status})`
    : described;
}

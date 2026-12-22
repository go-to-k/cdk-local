import type { StackInfo } from '../synthesis/assembly-reader.js';
import type { TemplateResource } from '../types/resource.js';
import { buildCdkPathIndex, resolveCdkPathToLogicalIds } from '../cli/cdk-path.js';
import { candidateTargetStack, describeStacks, selectTargetStack } from '../cli/stack-matcher.js';
import {
  derivePseudoParametersFromRegion,
  formatSameStackRepoGap,
  substituteImagePlaceholders,
  tryResolveImageFnJoin,
  type ImageResolutionContext,
} from './intrinsic-image.js';
import { parseTarget, type ParsedTarget } from './lambda-resolver.js';
import { getEmbedConfig } from './embed-config.js';
import { getLogger } from '../utils/logger.js';
import { displayIdent } from '../utils/ident-display.js';
import { substituteAgainstState, type SubstitutionContext } from './state-resolver.js';

export const AGENTCORE_RUNTIME_TYPE = 'AWS::BedrockAgentCore::Runtime';

export const AGENTCORE_HTTP_PROTOCOL = 'HTTP';
export const AGENTCORE_MCP_PROTOCOL = 'MCP';
export const AGENTCORE_A2A_PROTOCOL = 'A2A';
export const AGENTCORE_AGUI_PROTOCOL = 'AGUI';

const SUPPORTED_AGENTCORE_PROTOCOLS = [
  AGENTCORE_HTTP_PROTOCOL,
  AGENTCORE_MCP_PROTOCOL,
  AGENTCORE_A2A_PROTOCOL,
  AGENTCORE_AGUI_PROTOCOL,
] as const;

export interface ResolvedAgentCoreRuntime {
  stack: StackInfo;
  logicalId: string;
  resource: TemplateResource;
  /** May still carry `${AWS::*}` placeholders when the source was an `Fn::Sub`. */
  containerUri?: string;
  codeArtifact?: AgentCoreCodeArtifact;
  environmentVariables: Record<string, unknown>;
  roleArn?: string;
  protocol: string;
  jwtAuthorizer?: AgentCoreJwtAuthorizer;
}

export interface AgentCoreJwtAuthorizer {
  discoveryUrl: string;
  allowedAudience?: string[];
  allowedClients?: string[];
  allowedScopes?: string[];
  customClaims?: AgentCoreCustomClaim[];
}

export interface AgentCoreCustomClaim {
  name: string;
  valueType: 'STRING' | 'STRING_ARRAY';
  operator: 'EQUALS' | 'CONTAINS' | 'CONTAINS_ANY';
  value: string | string[];
}

/** The resolver returns exactly one of `bucket` / `bucketIntrinsic`. */
export interface AgentCoreCodeArtifact {
  runtime: string;
  entryPoint: string[];
  codeAssetHash: string;
  s3Source?: {
    bucket?: string;
    bucketIntrinsic?: unknown;
    /** The bucket may be a secret per its producer stack: use it, never print it. */
    bucketWithheld?: boolean;
    key: string;
    versionId?: string;
  };
}

export class AgentCoreResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentCoreResolutionError';
    Object.setPrototypeOf(this, AgentCoreResolutionError.prototype);
  }
}

export function resolveAgentCoreTarget(
  target: string,
  stacks: StackInfo[],
  imageContext?: ImageResolutionContext
): ResolvedAgentCoreRuntime {
  if (stacks.length === 0) {
    throw new AgentCoreResolutionError('No stacks found in the synthesized assembly.');
  }

  const parsed = parseTarget(target);
  const stack = pickStack(parsed, stacks, target);
  const resources = stack.template.Resources ?? {};

  const { logicalId, resource } = matchRuntime(parsed, target, stack, resources);

  if (resource.Type !== AGENTCORE_RUNTIME_TYPE) {
    throw new AgentCoreResolutionError(
      `Resource ${displayIdent(logicalId)} in ${stack.stackName} is ${resource.Type}, not ${AGENTCORE_RUNTIME_TYPE}. ` +
        `${getEmbedConfig().cliName} invoke-agentcore only runs Bedrock AgentCore Runtime resources.`
    );
  }

  return extractRuntimeProperties(stack, logicalId, resource, resources, imageContext);
}

export function agentCoreTargetWorkload(
  target: string,
  stacks: StackInfo[]
): { logicalId: string; cdkPath: string | undefined } | undefined {
  try {
    const parsed = parseTarget(target);
    const stack = pickStack(parsed, stacks, target);
    const { logicalId, resource } = matchRuntime(
      parsed,
      target,
      stack,
      stack.template.Resources ?? {}
    );
    const path = resource.Metadata?.['aws:cdk:path'];
    return { logicalId, cdkPath: typeof path === 'string' ? path : undefined };
  } catch {
    return undefined;
  }
}

export function pickAgentCoreCandidateStack(
  target: string,
  stacks: StackInfo[]
): StackInfo | undefined {
  return candidateTargetStack(parseTarget(target), target, stacks);
}

function pickStack(parsed: ParsedTarget, stacks: StackInfo[], target: string): StackInfo {
  const selection = selectTargetStack(parsed, target, stacks);
  switch (selection.kind) {
    case 'found':
      return selection.stack;
    case 'no-prefix':
      throw new AgentCoreResolutionError(
        `Multiple stacks in app, target '${parsed.pathOrId}' is missing a stack prefix. ` +
          `Use 'StackName:${parsed.pathOrId}' or 'StackName/...' (path form). ` +
          `Available stacks: ${describeStacks(stacks)}.`
      );
    case 'not-found':
      throw new AgentCoreResolutionError(
        `Stack '${selection.pattern}' not found. Available stacks: ${describeStacks(stacks)}.`
      );
    case 'ambiguous':
      throw new AgentCoreResolutionError(
        `Stack pattern '${selection.pattern}' matched ${selection.matched.length} stacks: ` +
          describeStacks(selection.matched) +
          ". Use a more specific pattern, or the stack's display path (path form)."
      );
  }
}

function matchRuntime(
  parsed: ParsedTarget,
  target: string,
  stack: StackInfo,
  resources: Record<string, TemplateResource>
): { logicalId: string; resource: TemplateResource } {
  if (parsed.isPath) {
    const index = buildCdkPathIndex(stack.template);
    const resolvedPaths = resolveCdkPathToLogicalIds(parsed.pathOrId, index);
    const runtimeMatches = resolvedPaths.filter(
      ({ logicalId }) => resources[logicalId]?.Type === AGENTCORE_RUNTIME_TYPE
    );
    if (runtimeMatches.length === 0) {
      throw notFoundError(target, stack, resources);
    }
    if (runtimeMatches.length > 1) {
      throw new AgentCoreResolutionError(
        `Target '${target}' matches ${runtimeMatches.length} AgentCore Runtimes in ${stack.stackName}: ` +
          runtimeMatches.map((m) => m.logicalId).join(', ') +
          '. Refine the path or use the stack:LogicalId form.'
      );
    }
    const m = runtimeMatches[0]!;
    return { logicalId: m.logicalId, resource: resources[m.logicalId]! };
  }

  const resource = resources[parsed.pathOrId];
  if (!resource) {
    throw notFoundError(target, stack, resources);
  }
  return { logicalId: parsed.pathOrId, resource };
}

function notFoundError(
  target: string,
  stack: StackInfo,
  resources: Record<string, TemplateResource>
): AgentCoreResolutionError {
  const available = Object.entries(resources)
    .filter(([, r]) => r.Type === AGENTCORE_RUNTIME_TYPE)
    .map(([id]) => id);
  const hint =
    available.length > 0
      ? `Available AgentCore Runtimes in ${stack.stackName}: ${available.join(', ')}.`
      : `No ${AGENTCORE_RUNTIME_TYPE} resources found in ${stack.stackName}.`;
  return new AgentCoreResolutionError(`Target '${target}' not found. ${hint}`);
}

function extractRuntimeProperties(
  stack: StackInfo,
  logicalId: string,
  resource: TemplateResource,
  resources: Record<string, TemplateResource>,
  imageContext: ImageResolutionContext | undefined
): ResolvedAgentCoreRuntime {
  const props = resource.Properties ?? {};

  const protocol = extractProtocol(props['ProtocolConfiguration'], logicalId, stack.stackName);
  const artifact = extractArtifact(
    props['AgentRuntimeArtifact'],
    logicalId,
    stack.stackName,
    resources,
    stack.region,
    imageContext
  );

  const environmentVariables =
    props['EnvironmentVariables'] &&
    typeof props['EnvironmentVariables'] === 'object' &&
    !Array.isArray(props['EnvironmentVariables'])
      ? (props['EnvironmentVariables'] as Record<string, unknown>)
      : {};

  const roleArn = typeof props['RoleArn'] === 'string' ? props['RoleArn'] : undefined;
  const jwtAuthorizer = extractJwtAuthorizer(
    props['AuthorizerConfiguration'],
    logicalId,
    authorizerSubstitutionContext(imageContext)
  );

  return {
    stack,
    logicalId,
    resource,
    ...(artifact.kind === 'container'
      ? { containerUri: artifact.containerUri }
      : { codeArtifact: artifact.codeArtifact }),
    environmentVariables,
    protocol,
    ...(roleArn !== undefined && { roleArn }),
    ...(jwtAuthorizer !== undefined && { jwtAuthorizer }),
  };
}

function authorizerSubstitutionContext(imageContext: ImageResolutionContext | undefined): {
  context?: SubstitutionContext;
  loadError?: string;
} {
  if (!imageContext?.stateResources) {
    return imageContext?.stateLoadFailureMessage
      ? { loadError: imageContext.stateLoadFailureMessage }
      : {};
  }
  return {
    context: {
      resources: imageContext.stateResources,
      ...(imageContext.pseudoParameters && { pseudoParameters: imageContext.pseudoParameters }),
      // Leave SecureStrings out: a DiscoveryUrl built from one would be printed.
      ...(imageContext.stateParameters && {
        parameters: withoutSensitive(
          imageContext.stateParameters,
          imageContext.stateSensitiveParameters
        ),
      }),
    },
  };
}

function withoutSensitive(
  parameters: Record<string, string | string[]>,
  sensitive: readonly string[] | undefined
): Record<string, string | string[]> {
  if (!sensitive || sensitive.length === 0) return parameters;
  const drop = new Set(sensitive);
  return Object.fromEntries(Object.entries(parameters).filter(([id]) => !drop.has(id)));
}

const AGENTCORE_INBOUND_ROUTES =
  'its inbound endpoints (/invocations, and the /ws bridge of a warm serve)';

/**
 * Unresolvable authorizer serves unauthenticated but must warn; unresolved aud/client drops only
 * that check.
 */
function extractJwtAuthorizer(
  authorizerConfig: unknown,
  logicalId: string,
  state: { context?: SubstitutionContext; loadError?: string }
): AgentCoreJwtAuthorizer | undefined {
  const label = `AgentCore Runtime ${displayIdent(logicalId)}`;
  const reasonFor = (detail: string | undefined): string =>
    detail ??
    (state.loadError
      ? `the stack's deployed state did not load: ${state.loadError}`
      : 'no deployed-state source is active');
  const hint = 'Deploy the stack and pass --from-cfn-stack for real JWT verification.';
  const unverified = (setting: string, detail: string | undefined): undefined => {
    getLogger().warn(
      `${label}: ${setting} could not be resolved (${reasonFor(detail)}), so ${AGENTCORE_INBOUND_ROUTES} ` +
        `are served WITHOUT inbound JWT verification. ${hint}`
    );
    return undefined;
  };
  const resolveString = (value: unknown): { value: string } | { reason: string | undefined } => {
    if (typeof value === 'string') {
      return value.length > 0 ? { value } : { reason: 'it is an empty string' };
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { reason: `it is not a string (got ${typeof value})` };
    }
    if (!state.context) return { reason: undefined };
    const result = substituteAgainstState(value, state.context);
    if (result.kind === 'literal' && typeof result.value === 'string' && result.value !== '') {
      return { value: result.value };
    }
    return { reason: result.kind === 'unresolved' ? result.reason : 'it resolved to a non-string' };
  };

  if (authorizerConfig === undefined || authorizerConfig === null) return undefined;
  if (typeof authorizerConfig !== 'object' || Array.isArray(authorizerConfig)) {
    return unverified('AuthorizerConfiguration is not an object', 'it is not a literal object');
  }
  const configObj = authorizerConfig as Record<string, unknown>;
  if (!('CustomJWTAuthorizer' in configObj)) {
    const keys = Object.keys(configObj);
    if (keys.length === 1 && (keys[0] === 'Ref' || keys[0]!.startsWith('Fn::'))) {
      return unverified(
        `AuthorizerConfiguration is an intrinsic (${displayIdent(keys[0]!)})`,
        'a whole-value intrinsic cannot be evaluated locally'
      );
    }
    if (keys.length > 0) {
      return unverified(
        `AuthorizerConfiguration declares no CustomJWTAuthorizer (keys: ${keys.map((k) => displayIdent(k, { listMember: true })).join(', ')})`,
        'only a CustomJWTAuthorizer is verified locally'
      );
    }
    return undefined;
  }
  const jwt = configObj['CustomJWTAuthorizer'];
  if (!jwt || typeof jwt !== 'object' || Array.isArray(jwt)) {
    return unverified(
      'AuthorizerConfiguration.CustomJWTAuthorizer is not an object',
      'it is not a literal object'
    );
  }
  const cfg = jwt as Record<string, unknown>;
  const jwtKeys = Object.keys(cfg);
  if (jwtKeys.length === 1 && (jwtKeys[0] === 'Ref' || jwtKeys[0]!.startsWith('Fn::'))) {
    return unverified(
      `CustomJWTAuthorizer is an intrinsic (${displayIdent(jwtKeys[0]!)})`,
      'a whole-value intrinsic cannot be evaluated locally'
    );
  }

  const discovery = resolveString(cfg['DiscoveryUrl']);
  if (!('value' in discovery)) {
    return unverified('CustomJWTAuthorizer.DiscoveryUrl', discovery.reason);
  }
  const discoveryUrl = discovery.value;

  const resolveList = (
    v: unknown
  ): { values: string[] | undefined; unresolved: number[]; reason?: string } => {
    if (v === undefined || v === null) return { values: undefined, unresolved: [] };
    if (!Array.isArray(v)) {
      const r = resolveString(v);
      return 'value' in r
        ? { values: [r.value], unresolved: [] }
        : { values: [], unresolved: [-1], reason: reasonFor(r.reason) };
    }
    const values: string[] = [];
    const unresolved: number[] = [];
    let reason: string | undefined;
    v.forEach((entry, idx) => {
      const r = resolveString(entry);
      if ('value' in r) values.push(r.value);
      else {
        unresolved.push(idx);
        reason ??= reasonFor(r.reason);
      }
    });
    return { values, unresolved, ...(reason !== undefined && { reason }) };
  };
  const describeUnresolved = (field: string, idxs: number[]): string =>
    idxs.includes(-1) ? field : `${field} ${idxs.map((i) => `[${i}]`).join(', ')}`;

  const audience = resolveList(cfg['AllowedAudience']);
  const clients = resolveList(cfg['AllowedClients']);
  let allowedAudience = audience.values;
  let allowedClients = clients.values;
  if (audience.unresolved.length > 0 || clients.unresolved.length > 0) {
    // Audience and client allowlists are one union: a partial check rejects valid tokens, so drop
    // both.
    const fields = [
      ...(audience.unresolved.length > 0
        ? [describeUnresolved('AllowedAudience', audience.unresolved)]
        : []),
      ...(clients.unresolved.length > 0
        ? [describeUnresolved('AllowedClients', clients.unresolved)]
        : []),
    ].join(' and ');
    getLogger().warn(
      `${label}: CustomJWTAuthorizer ${fields} could not be resolved (${audience.reason ?? clients.reason}), ` +
        `so on ${AGENTCORE_INBOUND_ROUTES} the token audience / client is NOT checked (signature, issuer and expiry still are). ${hint}`
    );
    allowedAudience = undefined;
    allowedClients = undefined;
  }
  const scopes = resolveList(cfg['AllowedScopes']);
  if (scopes.unresolved.length > 0) {
    getLogger().warn(
      `${label}: CustomJWTAuthorizer ${describeUnresolved('AllowedScopes', scopes.unresolved)} could not be resolved ` +
        `(${scopes.reason}), so on ${AGENTCORE_INBOUND_ROUTES} those scopes are NOT required (the resolved ones still are). ${hint}`
    );
  }
  const allowedScopes = scopes.values;
  const customClaims = extractCustomClaims(cfg['CustomClaims'], logicalId);

  return {
    discoveryUrl,
    ...(allowedAudience && allowedAudience.length > 0 && { allowedAudience }),
    ...(allowedClients && allowedClients.length > 0 && { allowedClients }),
    ...(allowedScopes && allowedScopes.length > 0 && { allowedScopes }),
    ...(customClaims && customClaims.length > 0 && { customClaims }),
  };
}

function extractCustomClaims(raw: unknown, logicalId: string): AgentCoreCustomClaim[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: AgentCoreCustomClaim[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const e = entry as Record<string, unknown>;
    const name = e['InboundTokenClaimName'];
    const valueType = e['InboundTokenClaimValueType'];
    const matchObj = e['AuthorizingClaimMatchValue'];
    if (typeof name !== 'string' || name.length === 0) continue;
    if (valueType !== 'STRING' && valueType !== 'STRING_ARRAY') {
      getLogger().warn(
        `AgentCore Runtime ${displayIdent(logicalId)} CustomClaims entry ${displayIdent(name)} has unsupported ` +
          `InboundTokenClaimValueType ${displayIdent(String(valueType))} (expected STRING / STRING_ARRAY); skipping.`
      );
      continue;
    }
    if (!matchObj || typeof matchObj !== 'object' || Array.isArray(matchObj)) continue;
    const m = matchObj as Record<string, unknown>;
    const operator = m['ClaimMatchOperator'];
    const matchValue = m['ClaimMatchValue'];
    if (operator !== 'EQUALS' && operator !== 'CONTAINS' && operator !== 'CONTAINS_ANY') {
      getLogger().warn(
        `AgentCore Runtime ${displayIdent(logicalId)} CustomClaims entry ${displayIdent(name)} has unsupported ` +
          `ClaimMatchOperator ${displayIdent(String(operator))} (expected EQUALS / CONTAINS / CONTAINS_ANY); skipping.`
      );
      continue;
    }
    if (!matchValue || typeof matchValue !== 'object' || Array.isArray(matchValue)) continue;
    const mv = matchValue as Record<string, unknown>;
    let value: string | string[] | undefined;
    if (operator === 'CONTAINS_ANY') {
      const list = mv['MatchValueStringList'];
      if (Array.isArray(list)) {
        value = list.filter((x): x is string => typeof x === 'string');
        if ((value as string[]).length === 0) value = undefined;
      }
    } else {
      const s = mv['MatchValueString'];
      if (typeof s === 'string' && s.length > 0) value = s;
    }
    if (value === undefined) {
      getLogger().warn(
        `AgentCore Runtime ${displayIdent(logicalId)} CustomClaims entry ${displayIdent(name)} has no usable ` +
          `MatchValueString / MatchValueStringList for operator ${operator}; skipping.`
      );
      continue;
    }
    out.push({ name, valueType, operator, value });
  }
  return out;
}

function extractProtocol(value: unknown, logicalId: string, stackName: string): string {
  if (value === undefined || value === null) return AGENTCORE_HTTP_PROTOCOL;
  if (typeof value !== 'string') {
    throw new AgentCoreResolutionError(
      `AgentCore Runtime ${displayIdent(logicalId)} in ${stackName} has a non-string ProtocolConfiguration. ` +
        `${getEmbedConfig().cliName} invoke-agentcore supports the ${SUPPORTED_AGENTCORE_PROTOCOLS.join(' / ')} protocols.`
    );
  }
  if (!(SUPPORTED_AGENTCORE_PROTOCOLS as readonly string[]).includes(value)) {
    throw new AgentCoreResolutionError(
      `AgentCore Runtime ${displayIdent(logicalId)} in ${stackName} uses the ${value} protocol. ` +
        `${getEmbedConfig().cliName} invoke-agentcore supports the ${SUPPORTED_AGENTCORE_PROTOCOLS.join(' / ')} protocols.`
    );
  }
  return value;
}

type ExtractedArtifact =
  | { kind: 'container'; containerUri: string }
  | { kind: 'code'; codeArtifact: AgentCoreCodeArtifact };

function extractArtifact(
  artifact: unknown,
  logicalId: string,
  stackName: string,
  resources: Record<string, TemplateResource>,
  region: string | undefined,
  imageContext: ImageResolutionContext | undefined
): ExtractedArtifact {
  if (!artifact || typeof artifact !== 'object' || Array.isArray(artifact)) {
    throw new AgentCoreResolutionError(
      `AgentCore Runtime ${displayIdent(logicalId)} in ${stackName} has no AgentRuntimeArtifact.`
    );
  }
  const art = artifact as Record<string, unknown>;

  if (art['CodeConfiguration'] && !art['ContainerConfiguration']) {
    return {
      kind: 'code',
      codeArtifact: extractCodeArtifact(art['CodeConfiguration'], logicalId, stackName),
    };
  }

  const container = art['ContainerConfiguration'];
  if (!container || typeof container !== 'object' || Array.isArray(container)) {
    throw new AgentCoreResolutionError(
      `AgentCore Runtime ${displayIdent(logicalId)} in ${stackName} has no ContainerConfiguration in its AgentRuntimeArtifact.`
    );
  }

  const uri = resolveImageUri(
    (container as Record<string, unknown>)['ContainerUri'],
    logicalId,
    stackName,
    resources,
    region,
    imageContext
  );
  if (uri === undefined) {
    throw new AgentCoreResolutionError(
      `AgentCore Runtime ${displayIdent(logicalId)} in ${stackName} has a ContainerConfiguration.ContainerUri that ${getEmbedConfig().cliName} invoke-agentcore cannot resolve. ` +
        `v1 resolves a literal image URI, an Fn::Sub asset URI (the fromAsset / Dockerfile path), an imported-ECR Fn::Join, ` +
        `and a same-stack AWS::ECR::Repository Fn::Join under --from-cfn-stack — build the agent as a fromAsset image, or pin a literal / imported ECR image URI.`
    );
  }
  return { kind: 'container', containerUri: uri };
}

function extractCodeArtifact(
  codeConfig: unknown,
  logicalId: string,
  stackName: string
): AgentCoreCodeArtifact {
  const cfg =
    codeConfig && typeof codeConfig === 'object' && !Array.isArray(codeConfig)
      ? (codeConfig as Record<string, unknown>)
      : {};

  const runtime = cfg['Runtime'];
  if (typeof runtime !== 'string' || runtime.length === 0) {
    throw new AgentCoreResolutionError(
      `AgentCore Runtime ${displayIdent(logicalId)} in ${stackName} has a CodeConfiguration with no string Runtime.`
    );
  }

  const entryPointRaw = cfg['EntryPoint'];
  const entryPoint = Array.isArray(entryPointRaw)
    ? entryPointRaw.filter((x): x is string => typeof x === 'string')
    : [];
  if (entryPoint.length === 0) {
    throw new AgentCoreResolutionError(
      `AgentCore Runtime ${displayIdent(logicalId)} in ${stackName} has a CodeConfiguration with no EntryPoint.`
    );
  }

  const s3 =
    cfg['Code'] && typeof cfg['Code'] === 'object'
      ? (cfg['Code'] as Record<string, unknown>)['S3']
      : undefined;
  const s3Obj =
    s3 && typeof s3 === 'object' && !Array.isArray(s3) ? (s3 as Record<string, unknown>) : {};
  const prefix = s3Obj['Prefix'];
  if (typeof prefix !== 'string' || prefix.length === 0) {
    throw new AgentCoreResolutionError(
      `AgentCore Runtime ${displayIdent(logicalId)} in ${stackName} has a CodeConfiguration whose Code.S3.Prefix is not a literal string. ` +
        `${getEmbedConfig().cliName} invoke-agentcore needs a literal object key — re-synthesize a fromCodeAsset bundle, ` +
        `or pass a literal bucket + key for a fromS3 bundle.`
    );
  }

  const codeAssetHash = prefix.replace(/^.*\//, '').replace(/\.zip$/, '');

  const bucket = s3Obj['Bucket'];
  const versionId = s3Obj['VersionId'];
  const versionIdField = typeof versionId === 'string' && versionId.length > 0 ? { versionId } : {};
  let s3Source: AgentCoreCodeArtifact['s3Source'] | undefined;
  if (typeof bucket === 'string' && bucket.length > 0) {
    s3Source = { bucket, key: prefix, ...versionIdField };
  } else if (isFromS3BucketIntrinsic(bucket)) {
    s3Source = { bucketIntrinsic: bucket, key: prefix, ...versionIdField };
  }

  return { runtime, entryPoint, codeAssetHash, ...(s3Source && { s3Source }) };
}

/**
 * Exclude `Fn::Sub`: it is the fromCodeAsset staging bucket, which must use the cdk.out asset
 * path.
 */
function isFromS3BucketIntrinsic(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return 'Ref' in obj || 'Fn::ImportValue' in obj || 'Fn::GetStackOutput' in obj;
}

function resolveImageUri(
  value: unknown,
  logicalId: string,
  stackName: string,
  resources: Record<string, TemplateResource>,
  region: string | undefined,
  imageContext: ImageResolutionContext | undefined
): string | undefined {
  if (typeof value === 'string' && value.length > 0) return value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;

  const obj = value as Record<string, unknown>;

  const sub = obj['Fn::Sub'];
  if (typeof sub === 'string' && sub.length > 0) {
    return imageContext ? substituteImagePlaceholders(sub, resources, imageContext) : sub;
  }
  if (Array.isArray(sub) && typeof sub[0] === 'string') {
    return imageContext ? substituteImagePlaceholders(sub[0], resources, imageContext) : sub[0];
  }

  if ('Fn::Join' in obj) {
    const context: ImageResolutionContext | undefined =
      imageContext ??
      (() => {
        const pseudoParameters = derivePseudoParametersFromRegion(region);
        return pseudoParameters ? { pseudoParameters } : undefined;
      })();
    const joinResolved = tryResolveImageFnJoin(value, resources, context);
    if (joinResolved.kind === 'resolved') return joinResolved.uri;
    if (joinResolved.kind === 'needs-state') {
      throw new AgentCoreResolutionError(
        `AgentCore Runtime ${displayIdent(logicalId)} in ${stackName} references same-stack ECR repository ${displayIdent(joinResolved.repoLogicalId)} via Fn::Join. ` +
          formatSameStackRepoGap(context, joinResolved.repoLogicalId, getEmbedConfig().cliName) +
          ', build via Runtime.fromAsset, or pin a literal / imported ECR image URI.'
      );
    }
  }

  return undefined;
}

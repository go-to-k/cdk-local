import { readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { StackInfo } from '../synthesis/assembly-reader.js';
import type { AssetManifest } from '../types/assets.js';
import type { CloudFormationTemplate, TemplateResource } from '../types/resource.js';
import { getLogger } from '../utils/logger.js';
import { webFunctionEndpointRequiresIam } from './web-function-iam-gate.js';
import { resolveAssetSourcePath } from '../assets/asset-source-path.js';
import { assetPathDirs } from './lambda-resolver.js';
import {
  bucketDeploymentSourceObjectKeys,
  findFileAssetForObjectKey,
  isBucketDeploymentResource,
} from './s3-object-asset.js';
import { absoluteAssemblyPathEscape, displayUntrustedValue } from '../utils/assembly-path.js';
import {
  compileCloudFrontFunction,
  type CloudFrontKvsAssociation,
  type CompiledCloudFrontFunction,
} from './cloudfront-function-runtime.js';
import type { ResolvedCustomErrorResponse } from './cloudfront-static-origin.js';
import { resolveResponseHeadersPolicyCors, type CorsConfig } from './cors-handler.js';
import {
  resolveResponseHeadersPolicyHeaders,
  type ResponseHeadersPolicyHeaders,
} from './response-headers-policy.js';
import { displayIdent, displayStackName } from '../utils/ident-display.js';
import { WEB_FUNCTION_ENDPOINT_TYPE } from './web-function-resolver.js';

export interface ResolvedCloudFrontFunction extends CompiledCloudFrontFunction {}

export interface ResolvedLambdaEdgeAssoc {
  functionLogicalId: string;
  includeBody: boolean;
}

export interface ResolvedLambdaEdge {
  viewerRequest?: ResolvedLambdaEdgeAssoc;
  originRequest?: ResolvedLambdaEdgeAssoc;
  originResponse?: ResolvedLambdaEdgeAssoc;
  viewerResponse?: ResolvedLambdaEdgeAssoc;
}

export interface ResolvedBehavior {
  pathPattern?: string;
  targetOriginId: string;
  viewerProtocolPolicy?: string;
  /** `TrustedKeyGroups` / `TrustedSigners` is set: signed URLs and cookies are not verified locally, so every request is denied. */
  restrictedViewerAccess?: true;
  viewerRequest?: ResolvedCloudFrontFunction;
  viewerResponse?: ResolvedCloudFrontFunction;
  lambdaEdge?: ResolvedLambdaEdge;
  cors?: CorsConfig;
  responseHeaders?: ResponseHeadersPolicyHeaders;
}

export type ResolvedOrigin =
  | {
      kind: 's3';
      originId: string;
      localDirs: string[];
      hideDotfilesIn?: string[];
      /**
       * True for asset-manifest dirs: served files must resolve inside them through symlinks.
       * Unset for --origin.
       */
      fromAssembly?: boolean;
    }
  | {
      kind: 's3-unresolved';
      originId: string;
      bucketLogicalId?: string;
      bucketName?: string;
      deployedConfigOnly?: boolean;
    }
  | {
      kind: 's3-deployed';
      originId: string;
      bucketName: string;
    }
  | {
      kind: 'lambda-url';
      originId: string;
      functionLogicalId: string;
      functionUrlLogicalId: string;
      /**
       * `AuthType: AWS_IAM` on the Function URL: `deny` (no OAC signs for CloudFront, so Lambda
       * answers 403) or `oac-no-override` (OAC signs only a request without `Authorization`).
       */
      iamAuth?: 'deny' | 'oac-no-override';
    }
  | {
      kind: 'web-function';
      originId: string;
      endpointLogicalId: string;
      /** The endpoint requires IAM auth and no OAC signs for CloudFront, so Lambda answers 403. */
      iamAuth?: 'deny';
      readTimeoutSeconds?: number;
    }
  | { kind: 'custom'; originId: string; domainName: string };

export interface ResolvedDistribution {
  logicalId: string;
  stackName: string;
  defaultRootObject?: string;
  /** Default behavior first, then CacheBehaviors[] in declared order. */
  behaviors: ResolvedBehavior[];
  origins: Map<string, ResolvedOrigin>;
  customErrorResponses: ResolvedCustomErrorResponse[];
}

export const CLOUDFRONT_DISTRIBUTION_TYPE = 'AWS::CloudFront::Distribution';
const CLOUDFRONT_FUNCTION_TYPE = 'AWS::CloudFront::Function';
const S3_BUCKET_TYPE = 'AWS::S3::Bucket';
const LAMBDA_URL_TYPE = 'AWS::Lambda::Url';
const LAMBDA_FUNCTION_TYPE = 'AWS::Lambda::Function';
const LAMBDA_VERSION_TYPE = 'AWS::Lambda::Version';

export function resolveCloudFrontDistribution(args: {
  stack: StackInfo;
  logicalId: string;
  originOverrides?: Map<string, string>;
}): ResolvedDistribution {
  const { stack, logicalId } = args;
  const template = stack.template;
  const resource = (template.Resources ?? {})[logicalId];
  if (!resource || resource.Type !== CLOUDFRONT_DISTRIBUTION_TYPE) {
    throw new Error(
      `Resource ${displayIdent(logicalId)} in stack ${displayStackName(stack.stackName)} is not an ${CLOUDFRONT_DISTRIBUTION_TYPE}.`
    );
  }
  const distConfig = (resource.Properties ?? {})['DistributionConfig'];
  if (!distConfig || typeof distConfig !== 'object') {
    throw new Error(`Distribution ${displayIdent(logicalId)} has no DistributionConfig.`);
  }
  const dc = distConfig as Record<string, unknown>;

  const functionsByLogicalId = compileDistributionFunctions(template);
  const behaviors = resolveBehaviors(dc, functionsByLogicalId, logicalId, template);
  const origins = resolveOrigins(dc, template, stack, args.originOverrides ?? new Map());
  const customErrorResponses = resolveCustomErrorResponses(dc);

  const result: ResolvedDistribution = {
    logicalId,
    stackName: stack.stackName,
    behaviors,
    origins,
    customErrorResponses,
  };
  if (typeof dc['DefaultRootObject'] === 'string' && dc['DefaultRootObject'] !== '') {
    result.defaultRootObject = dc['DefaultRootObject'];
  }
  return result;
}

function compileDistributionFunctions(
  template: CloudFormationTemplate
): Map<string, CompiledCloudFrontFunction> {
  const out = new Map<string, CompiledCloudFrontFunction>();
  for (const [logicalId, resource] of Object.entries(template.Resources ?? {})) {
    if (resource.Type !== CLOUDFRONT_FUNCTION_TYPE) continue;
    const props = resource.Properties ?? {};
    const code = props['FunctionCode'];
    if (typeof code !== 'string') {
      getLogger().warn(
        `CloudFront Function ${displayIdent(logicalId)} has a non-inline FunctionCode; cdk-local can only run inline function code. Skipping.`
      );
      continue;
    }
    const config = props['FunctionConfig'];
    const configObj =
      config && typeof config === 'object' ? (config as Record<string, unknown>) : {};
    const runtime =
      typeof configObj['Runtime'] === 'string'
        ? (configObj['Runtime'] as string)
        : 'cloudfront-js-1.0';
    const compiled = compileCloudFrontFunction(logicalId, code, runtime);
    const kvsAssociations = extractKvsAssociations(configObj);
    if (kvsAssociations.length > 0) compiled.kvsAssociations = kvsAssociations;
    out.set(logicalId, compiled);
  }
  return out;
}

export function extractKvsAssociations(
  functionConfig: Record<string, unknown>
): CloudFrontKvsAssociation[] {
  const raw = Array.isArray(functionConfig['KeyValueStoreAssociations'])
    ? (functionConfig['KeyValueStoreAssociations'] as unknown[])
    : [];
  const out: CloudFrontKvsAssociation[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const arnValue = (entry as Record<string, unknown>)['KeyValueStoreARN'];
    if (arnValue === undefined) continue;
    const kvsLogicalId = pickKvsLogicalIdFromArn(arnValue);
    out.push({ arnValue, ...(kvsLogicalId !== undefined && { kvsLogicalId }) });
  }
  return out;
}

export function pickKvsLogicalIdFromArn(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const obj = value as Record<string, unknown>;
  const getAtt = obj['Fn::GetAtt'];
  if (Array.isArray(getAtt) && getAtt.length === 2 && typeof getAtt[0] === 'string') {
    return getAtt[0];
  }
  if (typeof obj['Ref'] === 'string') return obj['Ref'];
  const sub = obj['Fn::Sub'];
  const subTemplate = typeof sub === 'string' ? sub : Array.isArray(sub) ? sub[0] : undefined;
  if (typeof subTemplate === 'string') {
    const match = /^\$\{([A-Za-z0-9]+)(?:\.[A-Za-z0-9]+)?\}$/.exec(subTemplate.trim());
    if (match) return match[1]!;
  }
  return undefined;
}

function resolveBehaviors(
  dc: Record<string, unknown>,
  functions: Map<string, CompiledCloudFrontFunction>,
  distLogicalId: string,
  template: CloudFormationTemplate
): ResolvedBehavior[] {
  const behaviors: ResolvedBehavior[] = [];
  const def = dc['DefaultCacheBehavior'];
  if (def && typeof def === 'object') {
    behaviors.push(
      resolveBehavior(def as Record<string, unknown>, undefined, functions, distLogicalId, template)
    );
  }
  const extra = Array.isArray(dc['CacheBehaviors']) ? (dc['CacheBehaviors'] as unknown[]) : [];
  extra.forEach((b, idx) => {
    if (!b || typeof b !== 'object') return;
    const behavior = b as Record<string, unknown>;
    // Skip a non-literal PathPattern: defaulting it to `*` would shadow the default behavior for
    // all requests.
    if (typeof behavior['PathPattern'] !== 'string') {
      const guards = describeBehaviorGuards(behavior);
      const origin =
        typeof behavior['TargetOriginId'] === 'string'
          ? ` (TargetOriginId ${displayIdent(behavior['TargetOriginId'])})`
          : '';
      getLogger().warn(
        `Distribution ${displayIdent(distLogicalId)}: CacheBehaviors[${idx}]${origin} has no literal PathPattern, so cdk-local cannot route it; ` +
          `its requests are served by the default behavior instead` +
          (guards.length > 0
            ? `, WITHOUT this behavior's ${guards.join(', ')}.`
            : ' (this behavior declares no function association).')
      );
      return;
    }
    behaviors.push(
      resolveBehavior(behavior, behavior['PathPattern'], functions, distLogicalId, template)
    );
  });
  return behaviors;
}

function describeBehaviorGuards(behavior: Record<string, unknown>): string[] {
  const out: string[] = [];
  const list = (key: string, kind: string): void => {
    const assocs = Array.isArray(behavior[key]) ? (behavior[key] as unknown[]) : [];
    for (const a of assocs) {
      if (!a || typeof a !== 'object') continue;
      const eventType = (a as Record<string, unknown>)['EventType'];
      out.push(
        `${kind} ${typeof eventType === 'string' ? displayIdent(eventType) : '(non-literal EventType)'}`
      );
    }
  };
  list('FunctionAssociations', 'CloudFront Function');
  list('LambdaFunctionAssociations', 'Lambda@Edge');
  return out;
}

function restrictsViewerAccess(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  return !Array.isArray(value) || value.length > 0;
}

function resolveBehavior(
  behavior: Record<string, unknown>,
  pathPattern: string | undefined,
  functions: Map<string, CompiledCloudFrontFunction>,
  distLogicalId: string,
  template: CloudFormationTemplate
): ResolvedBehavior {
  const resolved: ResolvedBehavior = {
    targetOriginId:
      typeof behavior['TargetOriginId'] === 'string' ? (behavior['TargetOriginId'] as string) : '',
  };
  const lambdaEdge = resolveLambdaEdgeAssociations(behavior, template, distLogicalId);
  if (lambdaEdge) resolved.lambdaEdge = lambdaEdge;
  if (pathPattern !== undefined) resolved.pathPattern = pathPattern;
  const cors = resolveResponseHeadersPolicyCors(template, behavior['ResponseHeadersPolicyId']);
  if (cors) resolved.cors = cors;
  const responseHeaders = resolveResponseHeadersPolicyHeaders(
    template,
    behavior['ResponseHeadersPolicyId']
  );
  if (responseHeaders) {
    resolved.responseHeaders = responseHeaders;
    if (responseHeaders.skipped.length > 0) {
      getLogger().warn(
        `Cache behavior ${displayIdent(pathPattern ?? 'default')} of distribution ${displayIdent(distLogicalId)}: response headers policy entr(y/ies) ${responseHeaders.skipped.map((h) => displayIdent(h)).join(', ')} are not literals in the template (a CDK token); cdk-local does not apply them (the header is neither sent nor removed).`
      );
    }
  }
  if (typeof behavior['ViewerProtocolPolicy'] === 'string') {
    resolved.viewerProtocolPolicy = behavior['ViewerProtocolPolicy'] as string;
  }
  const restrictedBy = ['TrustedKeyGroups', 'TrustedSigners'].filter((key) =>
    restrictsViewerAccess(behavior[key])
  );
  if (restrictedBy.length > 0) {
    resolved.restrictedViewerAccess = true;
    getLogger().warn(
      `Cache behavior ${displayIdent(pathPattern ?? 'default')} of distribution ${displayIdent(distLogicalId)} sets ${restrictedBy.join(' / ')} (restricted viewer access). cdk-local does not verify CloudFront signed URLs or signed cookies, so it answers every request to this behavior with 403 MissingKey.`
    );
  }
  const assocs = Array.isArray(behavior['FunctionAssociations'])
    ? (behavior['FunctionAssociations'] as unknown[])
    : [];
  for (const a of assocs) {
    if (!a || typeof a !== 'object') continue;
    const assoc = a as Record<string, unknown>;
    const eventType = assoc['EventType'];
    const fnLogicalId = pickFunctionLogicalIdFromArn(assoc['FunctionARN'] ?? assoc['FunctionArn']);
    if (!fnLogicalId) {
      getLogger().warn(
        `Distribution ${displayIdent(distLogicalId)}: a FunctionAssociation references a function ARN cdk-local could not resolve to a local AWS::CloudFront::Function; it will not run.`
      );
      continue;
    }
    const fn = functions.get(fnLogicalId);
    if (!fn) {
      if (template.Resources?.[fnLogicalId]?.Type !== CLOUDFRONT_FUNCTION_TYPE) {
        getLogger().warn(
          `Cache behavior ${displayIdent(pathPattern ?? 'default')} of distribution ${displayIdent(distLogicalId)}: a FunctionAssociation names ` +
            `${displayIdent(fnLogicalId)}, which is not an AWS::CloudFront::Function in the template; it will not run.`
        );
      }
      continue;
    }
    if (eventType === 'viewer-request') resolved.viewerRequest = fn;
    else if (eventType === 'viewer-response') resolved.viewerResponse = fn;
    else {
      getLogger().warn(
        `Cache behavior ${displayIdent(pathPattern ?? 'default')} of distribution ${displayIdent(distLogicalId)}: CloudFront Function ` +
          `${displayIdent(fnLogicalId)} has EventType ${typeof eventType === 'string' ? displayIdent(eventType) : '(not a literal)'} ` +
          '(expected viewer-request / viewer-response); it will not run.'
      );
    }
  }
  return resolved;
}

export function pickFunctionLogicalIdFromArn(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const getAtt = (value as Record<string, unknown>)['Fn::GetAtt'];
  if (Array.isArray(getAtt) && getAtt.length === 2 && typeof getAtt[0] === 'string') {
    return getAtt[0];
  }
  return undefined;
}

function resolveLambdaEdgeAssociations(
  behavior: Record<string, unknown>,
  template: CloudFormationTemplate,
  distLogicalId: string
): ResolvedLambdaEdge | undefined {
  const assocs = Array.isArray(behavior['LambdaFunctionAssociations'])
    ? (behavior['LambdaFunctionAssociations'] as unknown[])
    : [];
  const out: ResolvedLambdaEdge = {};
  for (const a of assocs) {
    if (!a || typeof a !== 'object') continue;
    const assoc = a as Record<string, unknown>;
    const eventType = assoc['EventType'];
    const functionLogicalId = pickLambdaEdgeFunctionLogicalId(assoc['LambdaFunctionARN'], template);
    if (!functionLogicalId) {
      getLogger().warn(
        `Distribution ${displayIdent(distLogicalId)}: a Lambda@Edge association references a LambdaFunctionARN ` +
          'cdk-local could not resolve to a local AWS::Lambda::Function; it will not run.'
      );
      continue;
    }
    const entry: ResolvedLambdaEdgeAssoc = {
      functionLogicalId,
      includeBody: assoc['IncludeBody'] === true,
    };
    if (eventType === 'viewer-request') out.viewerRequest = entry;
    else if (eventType === 'origin-request') out.originRequest = entry;
    else if (eventType === 'origin-response') out.originResponse = entry;
    else if (eventType === 'viewer-response') out.viewerResponse = entry;
    else {
      getLogger().warn(
        `Distribution ${displayIdent(distLogicalId)}: Lambda@Edge function ${displayIdent(functionLogicalId)} has EventType ` +
          `${typeof eventType === 'string' ? displayIdent(eventType) : '(not a literal)'} (expected viewer-request / origin-request / ` +
          'origin-response / viewer-response); it will not run.'
      );
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function pickLambdaEdgeFunctionLogicalId(
  value: unknown,
  template: CloudFormationTemplate
): string | undefined {
  const candidate = refLogicalId(value) ?? getAttLogicalId(value);
  if (!candidate) return undefined;
  const resources = template.Resources ?? {};
  const resource = resources[candidate];
  if (!resource) return undefined;
  if (resource.Type === LAMBDA_FUNCTION_TYPE) return candidate;
  if (resource.Type === LAMBDA_VERSION_TYPE) {
    const fnName = (resource.Properties ?? {})['FunctionName'];
    const fnId = refLogicalId(fnName) ?? getAttLogicalId(fnName);
    if (fnId && resources[fnId]?.Type === LAMBDA_FUNCTION_TYPE) return fnId;
  }
  return undefined;
}

function resolveOrigins(
  dc: Record<string, unknown>,
  template: CloudFormationTemplate,
  stack: StackInfo,
  overrides: Map<string, string>
): Map<string, ResolvedOrigin> {
  const out = new Map<string, ResolvedOrigin>();
  const origins = Array.isArray(dc['Origins']) ? (dc['Origins'] as unknown[]) : [];
  const manifest = loadStackManifest(stack);
  for (const o of origins) {
    if (!o || typeof o !== 'object') continue;
    const origin = o as Record<string, unknown>;
    const originId = typeof origin['Id'] === 'string' ? (origin['Id'] as string) : undefined;
    if (!originId) continue;

    const overrideDir = overrides.get(originId);
    if (overrideDir) {
      out.set(originId, { kind: 's3', originId, localDirs: [resolveDir(overrideDir)] });
      continue;
    }

    const bucketLogicalId = pickBucketLogicalIdFromOrigin(origin, template);
    const s3Domain = describeS3OriginDomain(origin['DomainName']);
    const isS3 =
      origin['S3OriginConfig'] !== undefined || bucketLogicalId !== undefined || s3Domain.isS3;
    if (!isS3) {
      const lambdaUrl = resolveLambdaUrlOrigin(origin, template, originId);
      if (lambdaUrl) {
        out.set(originId, lambdaUrl);
        continue;
      }
      const endpointLogicalId = pickWebFunctionEndpointLogicalIdFromOrigin(
        origin['DomainName'],
        template
      );
      if (endpointLogicalId) {
        const customConfig = origin['CustomOriginConfig'];
        const readTimeout =
          customConfig && typeof customConfig === 'object'
            ? (customConfig as Record<string, unknown>)['OriginReadTimeout']
            : undefined;
        const deny = webFunctionOriginDenied(origin, template, originId, endpointLogicalId);
        out.set(originId, {
          kind: 'web-function',
          originId,
          endpointLogicalId,
          ...(typeof readTimeout === 'number' &&
            readTimeout > 0 && { readTimeoutSeconds: readTimeout }),
          ...(deny && { iamAuth: 'deny' as const }),
        });
        continue;
      }
      out.set(originId, {
        kind: 'custom',
        originId,
        domainName: describeDomainName(origin['DomainName']),
      });
      continue;
    }

    const localDirs =
      bucketLogicalId && manifest
        ? resolveBucketDeploymentDirs(template, manifest, stack, bucketLogicalId)
        : [];
    if (localDirs.length > 0) {
      const { assetOutdir } = assetPathDirs(stack);
      const hideDotfilesIn = localDirs.filter(
        (d) => absoluteAssemblyPathEscape(assetOutdir, d) !== undefined
      );
      out.set(originId, {
        kind: 's3',
        originId,
        localDirs,
        fromAssembly: true,
        ...(hideDotfilesIn.length > 0 && { hideDotfilesIn }),
      });
    } else {
      const literalBucket = bucketLogicalId === undefined ? s3Domain.bucketName : undefined;
      out.set(originId, {
        kind: 's3-unresolved',
        originId,
        ...(bucketLogicalId !== undefined && { bucketLogicalId }),
        ...(literalBucket !== undefined && { bucketName: literalBucket }),
        ...(bucketLogicalId === undefined && literalBucket === undefined && s3Domain.isS3
          ? { deployedConfigOnly: true }
          : {}),
      });
    }
  }
  return out;
}

export function describeS3OriginDomain(value: unknown): {
  isS3: boolean;
  bucketName?: string;
} {
  const flat = flattenDomainTemplate(value);
  if (flat === undefined) return { isS3: false };
  const normalized = flat
    .replace(/\$\{AWS::Region\}/g, 'region')
    .replace(/\$\{AWS::URLSuffix\}/g, 'amazonaws.com')
    .replace(/\$\{AWS::Partition\}/g, 'aws');
  const match = /^(.+?)\.s3(?:[.-][A-Za-z0-9$.{}_-]+)*\.amazonaws\.com$/.exec(normalized);
  if (!match) return { isS3: false };
  const label = match[1]!;
  if (label.includes('${') || label.includes('{Fn')) return { isS3: true };
  return { isS3: true, bucketName: label };
}

function flattenDomainTemplate(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return undefined;
  const obj = value as Record<string, unknown>;
  const sub = obj['Fn::Sub'];
  if (typeof sub === 'string') return sub;
  if (Array.isArray(sub) && typeof sub[0] === 'string') return sub[0];
  const join = obj['Fn::Join'];
  if (Array.isArray(join) && join[0] === '' && Array.isArray(join[1])) {
    return (join[1] as unknown[])
      .map((part) => (typeof part === 'string' ? part : '${x}'))
      .join('');
  }
  return undefined;
}

function loadStackManifest(stack: StackInfo): AssetManifest | undefined {
  if (!stack.assetManifestPath) return undefined;
  try {
    return JSON.parse(readFileSync(stack.assetManifestPath, 'utf-8')) as AssetManifest;
  } catch (err) {
    getLogger().warn(
      `Could not read asset manifest at ${stack.assetManifestPath}: ${err instanceof Error ? err.message : String(err)}`
    );
    return undefined;
  }
}

export function resolveBucketDeploymentDirs(
  template: CloudFormationTemplate,
  manifest: AssetManifest,
  stack: StackInfo,
  bucketLogicalId: string
): string[] {
  if (!stack.assetManifestPath) return [];
  const { manifestDir, assetOutdir } = assetPathDirs(stack);
  const dirs: string[] = [];
  for (const resource of Object.values(template.Resources ?? {})) {
    if (!isBucketDeploymentResource(resource)) continue;
    const props = resource.Properties ?? {};
    if (refLogicalId(props['DestinationBucketName']) !== bucketLogicalId) continue;
    for (const key of bucketDeploymentSourceObjectKeys(resource)) {
      if (typeof key !== 'string') continue;
      const asset = findFileAssetForObjectKey(manifest, key)?.asset;
      if (!asset) continue;
      // These dirs are served over HTTP: resolve source.path only through resolveAssetSourcePath
      // for containment.
      dirs.push(
        resolveAssetSourcePath({
          manifestDir,
          value: asset.source.path,
          assetOutdir,
          absolute: 'honour-warn',
          field: 'source.path',
          subject: `BucketDeployment source asset for bucket ${displayUntrustedValue(bucketLogicalId)}`,
          action: 'serve it',
          sink: "serve every file under that directory as this bucket's local S3 origin",
          wrapError: (message) => new Error(message),
        })
      );
    }
  }
  return dirs;
}

export function pickBucketLogicalIdFromOrigin(
  origin: Record<string, unknown>,
  template: CloudFormationTemplate
): string | undefined {
  const candidate = getAttLogicalId(origin['DomainName']);
  if (!candidate) return undefined;
  const resource = (template.Resources ?? {})[candidate];
  if (resource && resource.Type === S3_BUCKET_TYPE) return candidate;
  return undefined;
}

function getAttLogicalId(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const getAtt = (value as Record<string, unknown>)['Fn::GetAtt'];
  if (Array.isArray(getAtt) && getAtt.length === 2 && typeof getAtt[0] === 'string') {
    return getAtt[0];
  }
  return undefined;
}

function resolveLambdaUrlOrigin(
  origin: Record<string, unknown>,
  template: CloudFormationTemplate,
  originId: string
): Extract<ResolvedOrigin, { kind: 'lambda-url' }> | undefined {
  const urlLogicalId = pickFunctionUrlLogicalIdFromOrigin(origin['DomainName']);
  if (!urlLogicalId) return undefined;
  const urlResource = (template.Resources ?? {})[urlLogicalId];
  if (!urlResource || urlResource.Type !== LAMBDA_URL_TYPE) return undefined;
  const functionLogicalId = pickTargetFunctionLogicalId(
    (urlResource.Properties ?? {})['TargetFunctionArn']
  );
  if (!functionLogicalId) return undefined;
  const fnResource = (template.Resources ?? {})[functionLogicalId];
  if (!fnResource || fnResource.Type !== LAMBDA_FUNCTION_TYPE) return undefined;
  const resolved: Extract<ResolvedOrigin, { kind: 'lambda-url' }> = {
    kind: 'lambda-url',
    originId,
    functionLogicalId,
    functionUrlLogicalId: urlLogicalId,
  };
  // A non-literal AuthType may be AWS_IAM, so only a literal NONE is served unauthenticated.
  if ((urlResource.Properties ?? {})['AuthType'] !== 'NONE') {
    const signing = originOacSigning(origin, template);
    if (signing === 'never') {
      resolved.iamAuth = 'deny';
      getLogger().warn(
        `Origin ${displayIdent(originId)}: Function URL ${displayIdent(urlLogicalId)} has AuthType AWS_IAM (or a non-literal AuthType) and no Origin Access Control signs CloudFront's request to it, so cdk-local answers every request to this origin 403, as Lambda does.`
      );
    } else if (signing !== 'always') {
      resolved.iamAuth = 'oac-no-override';
      getLogger().warn(
        `Origin ${displayIdent(originId)}: Function URL ${displayIdent(urlLogicalId)} has AuthType AWS_IAM (or a non-literal AuthType) behind an Origin Access Control (an imported one is assumed to sign) that may forward a viewer's own Authorization header unsigned; cdk-local cannot verify that signature, so it answers 403 to any request to this origin that carries Authorization (stricter than AWS when the behavior does not forward Authorization).`
      );
    }
  }
  return resolved;
}

/**
 * An IAM-authenticated endpoint is reachable through CloudFront only via an OAC signing
 * `always-amz-auth`, the one behavior Lambda Web Function origins support.
 */
function webFunctionOriginDenied(
  origin: Record<string, unknown>,
  template: CloudFormationTemplate,
  originId: string,
  endpointLogicalId: string
): boolean {
  const authType = (template.Resources?.[endpointLogicalId]?.Properties ?? {})['AuthType'];
  if (!webFunctionEndpointRequiresIam(authType)) return false;
  const signing = originOacSigning(origin, template);
  if (signing === 'always-amz-auth') return false;
  if (signing === 'unknown') {
    getLogger().warn(
      `Origin ${displayIdent(originId)}: Web Function endpoint ${displayIdent(endpointLogicalId)} requires IAM auth behind an Origin Access Control that is not in the template; cdk-local assumes it signs (always-amz-auth) and serves the origin.`
    );
    return false;
  }
  getLogger().warn(
    `Origin ${displayIdent(originId)}: Web Function endpoint ${displayIdent(endpointLogicalId)} requires IAM auth (AuthType is not ApplicationManaged) and no Origin Access Control signs CloudFront's request with always-amz-auth, so cdk-local answers every request to this origin 403, as Lambda does.`
  );
  return true;
}

/** What CloudFront does to the origin request: `unknown` is an OAC whose config is not in the template. */
function originOacSigning(
  origin: Record<string, unknown>,
  template: CloudFormationTemplate
): 'always' | 'always-amz-auth' | 'no-override' | 'never' | 'unknown' {
  const ref = origin['OriginAccessControlId'];
  if (ref === undefined || ref === '') return 'never';
  const id = refOrGetAttLogicalId(ref);
  const oac = id ? template.Resources?.[id] : undefined;
  if (!oac || oac.Type !== 'AWS::CloudFront::OriginAccessControl') return 'unknown';
  const cfg = (oac.Properties ?? {})['OriginAccessControlConfig'];
  const behavior =
    cfg && typeof cfg === 'object'
      ? (cfg as Record<string, unknown>)['SigningBehavior']
      : undefined;
  if (
    behavior === 'always' ||
    behavior === 'always-amz-auth' ||
    behavior === 'no-override' ||
    behavior === 'never'
  ) {
    return behavior;
  }
  return 'unknown';
}

function refOrGetAttLogicalId(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const ref = (value as Record<string, unknown>)['Ref'];
  if (typeof ref === 'string') return ref;
  return getAttLogicalId(value);
}

export function pickWebFunctionEndpointLogicalIdFromOrigin(
  value: unknown,
  template: CloudFormationTemplate
): string | undefined {
  const getAtt = asIntrinsic(value, 'Fn::GetAtt');
  if (
    !Array.isArray(getAtt) ||
    getAtt.length !== 2 ||
    typeof getAtt[0] !== 'string' ||
    getAtt[1] !== 'DomainName'
  ) {
    return undefined;
  }
  const resource = (template.Resources ?? {})[getAtt[0]];
  return resource?.Type === WEB_FUNCTION_ENDPOINT_TYPE ? getAtt[0] : undefined;
}

export function pickFunctionUrlLogicalIdFromOrigin(value: unknown): string | undefined {
  const select = asIntrinsic(value, 'Fn::Select');
  if (!Array.isArray(select) || select.length !== 2 || select[0] !== 2) return undefined;
  const split = asIntrinsic(select[1], 'Fn::Split');
  if (!Array.isArray(split) || split.length !== 2 || split[0] !== '/') return undefined;
  const getAtt = asIntrinsic(split[1], 'Fn::GetAtt');
  if (
    Array.isArray(getAtt) &&
    getAtt.length === 2 &&
    typeof getAtt[0] === 'string' &&
    getAtt[1] === 'FunctionUrl'
  ) {
    return getAtt[0];
  }
  return undefined;
}

export function pickTargetFunctionLogicalId(value: unknown): string | undefined {
  return refLogicalId(value) ?? getAttLogicalId(value);
}

function asIntrinsic(value: unknown, key: string): unknown {
  if (!value || typeof value !== 'object') return undefined;
  return (value as Record<string, unknown>)[key];
}

function refLogicalId(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const ref = (value as Record<string, unknown>)['Ref'];
  return typeof ref === 'string' ? ref : undefined;
}

function resolveCustomErrorResponses(dc: Record<string, unknown>): ResolvedCustomErrorResponse[] {
  const raw = Array.isArray(dc['CustomErrorResponses'])
    ? (dc['CustomErrorResponses'] as unknown[])
    : [];
  const out: ResolvedCustomErrorResponse[] = [];
  for (const e of raw) {
    if (!e || typeof e !== 'object') continue;
    const entry = e as Record<string, unknown>;
    if (typeof entry['ErrorCode'] !== 'number') continue;
    const resolved: ResolvedCustomErrorResponse = { errorCode: entry['ErrorCode'] as number };
    if (typeof entry['ResponsePagePath'] === 'string')
      resolved.responsePagePath = entry['ResponsePagePath'];
    if (typeof entry['ResponseCode'] === 'number')
      resolved.responseCode = entry['ResponseCode'] as number;
    out.push(resolved);
  }
  return out;
}

function describeDomainName(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') return JSON.stringify(value);
  return '<unknown>';
}

function resolveDir(dir: string): string {
  return isAbsolute(dir) ? dir : resolve(process.cwd(), dir);
}

export function isCloudFrontDistribution(resource: TemplateResource): boolean {
  return resource.Type === CLOUDFRONT_DISTRIBUTION_TYPE;
}

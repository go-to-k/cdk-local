import { readCdkPath } from '../cli/cdk-path.js';
import type { StackInfo } from '../synthesis/assembly-reader.js';
import type { CloudFormationTemplate, TemplateResource } from '../types/resource.js';
import { RouteDiscoveryError } from '../utils/error-handler.js';
import { displayIdent, displayStackName } from '../utils/ident-display.js';
import { stringifyValue } from '../utils/stringify.js';
import {
  invokeArnMarkerKind,
  resolveLambdaArnIntrinsic as resolveLambdaArnShared,
  type LambdaArnResolveOutcome,
} from './intrinsic-lambda-arn.js';
import { pickRefLogicalId } from './intrinsic-utils.js';
import { isSupportedSubtype, type SupportedSubtype } from './httpv2-service-integration.js';
import type {
  AwsLambdaIntegrationConfig,
  HttpIntegrationConfig,
  HttpProxyIntegrationConfig,
  MockIntegrationConfig,
} from './rest-v1-integrations.js';
import type { IntegrationResponseEntry } from './integration-response-selector.js';
import { getEmbedConfig } from './embed-config.js';

export type RestV1IntegrationConfig =
  | MockIntegrationConfig
  | HttpProxyIntegrationConfig
  | HttpIntegrationConfig
  | AwsLambdaIntegrationConfig;

export interface DiscoveredRoute {
  method: string;
  pathPattern: string;
  lambdaLogicalId: string;
  source: 'http-api' | 'rest-v1' | 'function-url';
  apiVersion: 'v1' | 'v2';
  stage: string;
  /** The resource holding CORS/stage config; for Function URLs that is the AWS::Lambda::Url itself. */
  apiLogicalId?: string;
  apiStackName?: string;
  /** The deployed API's physical id, when a state source supplied it. */
  deployedApiId?: string;
  apiCdkPath?: string;
  stageVariables?: Record<string, string> | null;
  invokeMode?: 'BUFFERED' | 'RESPONSE_STREAM';
  /** `lambdaLogicalId` may be '' on these routes. */
  unsupported?: { reason: string };
  /** `lambdaLogicalId` is '' on these routes. */
  mockCors?: { statusCode: number; headers: Record<string, string> };
  /** `lambdaLogicalId` is '' on these routes. */
  serviceIntegration?: {
    subtype: SupportedSubtype;
    requestParameters: Readonly<Record<string, unknown>>;
    responseParameters?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  };
  restV1Integration?: RestV1IntegrationConfig;
  declaredAt: string;
}

export function discoverRoutes(stacks: readonly StackInfo[]): DiscoveredRoute[] {
  const routes: DiscoveredRoute[] = [];
  const errors: string[] = [];

  for (const stack of stacks) {
    const template = stack.template;
    const resources = template.Resources ?? {};

    for (const [logicalId, resource] of Object.entries(resources)) {
      try {
        switch (resource.Type) {
          case 'AWS::ApiGateway::Method':
            routes.push(...discoverRestV1Method(logicalId, resource, template, stack.stackName));
            break;
          case 'AWS::ApiGatewayV2::Route':
            routes.push(...discoverHttpApiRoute(logicalId, resource, template, stack.stackName));
            break;
          case 'AWS::Lambda::Url':
            routes.push(...discoverFunctionUrl(logicalId, resource, template, stack.stackName));
            break;
          default:
            break;
        }
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
  }

  if (errors.length > 0) {
    throw new RouteDiscoveryError(
      `${getEmbedConfig().cliName} start-api: ${errors.length} malformed route(s) in the synthesized template:\n` +
        errors.map((e) => `  - ${e}`).join('\n')
    );
  }

  return routes;
}

function discoverRestV1Method(
  logicalId: string,
  resource: TemplateResource,
  template: CloudFormationTemplate,
  stackName: string
): DiscoveredRoute[] {
  const props = resource.Properties ?? {};
  const integration = props['Integration'] as Record<string, unknown> | undefined;
  if (!integration) {
    throw new Error(
      `${displayStackName(`${stackName}/${logicalId}`)} (AWS::ApiGateway::Method): missing Integration property`
    );
  }

  const restApiId = props['RestApiId'];
  const restApiLogicalId = pickRefLogicalId(restApiId);
  if (!restApiLogicalId) {
    throw new Error(
      `${displayStackName(`${stackName}/${logicalId}`)} (AWS::ApiGateway::Method): RestApiId must be a { Ref: '...' } reference (got ${shortJson(
        restApiId
      )}).`
    );
  }

  const resourceId = props['ResourceId'];
  const path = buildRestV1Path(resourceId, restApiLogicalId, template, stackName, logicalId);

  const httpMethod = stringifyValue(props['HttpMethod'] ?? 'ANY');
  const stage = pickRestV1Stage(restApiLogicalId, template);
  const restApiCdkPath = readApiCdkPath(restApiLogicalId, template);
  const baseRoute: Omit<DiscoveredRoute, 'method' | 'pathPattern' | 'lambdaLogicalId'> = {
    source: 'rest-v1',
    apiVersion: 'v1',
    stage,
    apiLogicalId: restApiLogicalId,
    apiStackName: stackName,
    ...(restApiCdkPath !== undefined && { apiCdkPath: restApiCdkPath }),
    declaredAt: `${stackName}/${logicalId}`,
  };

  const integrationType = integration['Type'];

  if (integrationType === 'MOCK') {
    if (httpMethod === 'OPTIONS') {
      const preflight = extractRestV1MockCorsConfig(integration);
      if (preflight) {
        return [
          {
            ...baseRoute,
            method: 'OPTIONS',
            pathPattern: path,
            lambdaLogicalId: '',
            mockCors: preflight,
          },
        ];
      }
    }
    const config = buildMockIntegrationConfig(integration);
    return [
      {
        ...baseRoute,
        method: httpMethod,
        pathPattern: path,
        lambdaLogicalId: '',
        restV1Integration: config,
      },
    ];
  }
  if (integrationType === 'HTTP_PROXY') {
    const config = buildHttpProxyIntegrationConfig(integration, stackName, logicalId);
    if (config.kind === 'unsupported') {
      return [
        {
          ...baseRoute,
          method: httpMethod,
          pathPattern: path,
          lambdaLogicalId: '',
          unsupported: { reason: config.reason },
        },
      ];
    }
    return [
      {
        ...baseRoute,
        method: httpMethod,
        pathPattern: path,
        lambdaLogicalId: '',
        restV1Integration: config.config,
      },
    ];
  }
  if (integrationType === 'HTTP') {
    const config = buildHttpIntegrationConfig(integration, stackName, logicalId);
    if (config.kind === 'unsupported') {
      return [
        {
          ...baseRoute,
          method: httpMethod,
          pathPattern: path,
          lambdaLogicalId: '',
          unsupported: { reason: config.reason },
        },
      ];
    }
    return [
      {
        ...baseRoute,
        method: httpMethod,
        pathPattern: path,
        lambdaLogicalId: '',
        restV1Integration: config.config,
      },
    ];
  }
  if (integrationType === 'AWS') {
    const config = buildAwsIntegrationConfig(integration, stackName, logicalId);
    if (config.kind === 'unsupported') {
      return [
        {
          ...baseRoute,
          method: httpMethod,
          pathPattern: path,
          lambdaLogicalId: '',
          unsupported: { reason: config.reason },
        },
      ];
    }
    return [
      {
        ...baseRoute,
        method: httpMethod,
        pathPattern: path,
        lambdaLogicalId: config.config.lambdaLogicalId,
        restV1Integration: config.config,
      },
    ];
  }
  if (integrationType !== 'AWS_PROXY') {
    return [
      {
        ...baseRoute,
        method: httpMethod,
        pathPattern: path,
        lambdaLogicalId: '',
        unsupported: {
          reason: `${displayStackName(`${stackName}/${logicalId}`)}: unknown REST v1 integration type ${displayIdent(String(integrationType))} (expected AWS_PROXY / AWS / HTTP / HTTP_PROXY / MOCK).`,
        },
      },
    ];
  }

  const integrationUri = integration['Uri'];
  const arnOutcome = resolveLambdaArnOutcome(integrationUri);
  if (arnOutcome.kind === 'unsupported') {
    return [
      {
        ...baseRoute,
        method: httpMethod,
        pathPattern: path,
        lambdaLogicalId: '',
        unsupported: {
          reason: `${displayStackName(`${stackName}/${logicalId}`)}.Integration.Uri: ${arnOutcome.detail} (got ${shortJson(
            integrationUri
          )}). ${unresolvedLambdaArnHint(integrationUri, true)}`,
        },
      },
    ];
  }

  const transferMode = integration['ResponseTransferMode'];
  const wantsStream = transferMode === 'STREAM';
  const streamingUri = arnOutcome.streaming === true;
  if (transferMode !== undefined && transferMode !== 'STREAM' && transferMode !== 'BUFFERED') {
    return [
      {
        ...baseRoute,
        method: httpMethod,
        pathPattern: path,
        lambdaLogicalId: arnOutcome.logicalId,
        unsupported: {
          reason: `${displayStackName(`${stackName}/${logicalId}`)}.Integration.ResponseTransferMode: ${shortJson(
            transferMode
          )} is not a recognized value (expected 'BUFFERED' or 'STREAM').`,
        },
      },
    ];
  }
  if (wantsStream !== streamingUri) {
    return [
      {
        ...baseRoute,
        method: httpMethod,
        pathPattern: path,
        lambdaLogicalId: arnOutcome.logicalId,
        unsupported: {
          reason: wantsStream
            ? `${displayStackName(`${stackName}/${logicalId}`)}: Integration.ResponseTransferMode is 'STREAM' but Integration.Uri is the buffered '2015-03-31/functions/<fn>/invocations' wrapper; API Gateway requires the '2021-11-15/functions/<fn>/response-streaming-invocations' URI for response streaming.`
            : `${displayStackName(`${stackName}/${logicalId}`)}: Integration.Uri is the response-streaming '2021-11-15/functions/<fn>/response-streaming-invocations' wrapper but Integration.ResponseTransferMode is not 'STREAM'; API Gateway does not support that combination.`,
        },
      },
    ];
  }

  return [
    {
      ...baseRoute,
      method: httpMethod,
      pathPattern: path,
      lambdaLogicalId: arnOutcome.logicalId,
      ...(streamingUri && { invokeMode: 'RESPONSE_STREAM' as const }),
    },
  ];
}

function unresolvedLambdaArnHint(value: unknown, suggestFromState: boolean): string {
  if (crossesNestedStack(value)) {
    return (
      'The function is in another stack of a CDK NestedStack chain (a nested stack output, or a ' +
      `parameter its parent passes in), and ${getEmbedConfig().binaryName} resolves an integration ` +
      'only within its own template; declare the function in the same stack as the API to serve it locally.'
    );
  }
  if (typeof value === 'string' || containsImportValue(value)) {
    return `Lambda Arn intrinsics on cross-stack / imported references are not resolvable locally${
      suggestFromState
        ? `; deploy the producer stack and use \`${getEmbedConfig().cliName} invoke --from-state\` shapes if you need it`
        : ''
    }.`;
  }
  return `${getEmbedConfig().binaryName} does not recognise this Lambda Arn shape; please report it with the synthesized value at https://github.com/go-to-k/cdk-local/issues.`;
}

function crossesNestedStack(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(crossesNestedStack);
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  const getAtt = obj['Fn::GetAtt'];
  const attribute = Array.isArray(getAtt)
    ? getAtt[1]
    : typeof getAtt === 'string'
      ? getAtt.slice(getAtt.indexOf('.') + 1)
      : undefined;
  if (typeof attribute === 'string' && attribute.startsWith('Outputs.')) return true;
  if (typeof obj['Ref'] === 'string' && obj['Ref'].startsWith('referenceto')) return true;
  return Object.values(obj).some(crossesNestedStack);
}

function containsImportValue(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsImportValue);
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === 'Fn::ImportValue' || containsImportValue(v)) return true;
    }
  }
  return false;
}

/** All-or-nothing: a partial preflight passes in the browser, then the actual request fails CORS. */
function extractRestV1MockCorsConfig(
  integration: Record<string, unknown>
): { statusCode: number; headers: Record<string, string> } | undefined {
  const responses = integration['IntegrationResponses'];
  if (!Array.isArray(responses) || responses.length === 0) return undefined;
  const first = responses[0];
  if (!first || typeof first !== 'object') return undefined;
  const entry = first as Record<string, unknown>;
  const responseParameters = entry['ResponseParameters'];
  if (
    !responseParameters ||
    typeof responseParameters !== 'object' ||
    Array.isArray(responseParameters)
  ) {
    return undefined;
  }

  const headers: Record<string, string> = {};
  let sawAnyHeader = false;
  for (const [key, raw] of Object.entries(responseParameters as Record<string, unknown>)) {
    const m = /^method\.response\.header\.(.+)$/.exec(key);
    if (!m) continue;
    sawAnyHeader = true;
    const headerName = m[1]!;
    if (typeof raw !== 'string') return undefined;
    if (raw.length < 2 || raw[0] !== "'" || raw[raw.length - 1] !== "'") return undefined;
    headers[headerName] = raw.slice(1, -1);
  }
  if (!sawAnyHeader) return undefined;

  const statusCodeRaw = entry['StatusCode'];
  const parsed = typeof statusCodeRaw === 'string' ? Number.parseInt(statusCodeRaw, 10) : NaN;
  const statusCode = Number.isFinite(parsed) ? parsed : 204;

  return { statusCode, headers };
}

type ConfigOrUnsupported<T> =
  | { kind: 'config'; config: T }
  | { kind: 'unsupported'; reason: string };

function buildMockIntegrationConfig(integration: Record<string, unknown>): MockIntegrationConfig {
  const requestTemplate = pickStringFromRecord(integration['RequestTemplates'], 'application/json');
  const responses = readIntegrationResponses(integration);
  return {
    kind: 'mock',
    requestTemplate: requestTemplate ?? undefined,
    responses,
  };
}

function buildHttpProxyIntegrationConfig(
  integration: Record<string, unknown>,
  stackName: string,
  logicalId: string
): ConfigOrUnsupported<HttpProxyIntegrationConfig> {
  const uri = integration['Uri'];
  if (typeof uri !== 'string' || uri.length === 0) {
    return {
      kind: 'unsupported',
      reason: `${displayStackName(`${stackName}/${logicalId}`)}: HTTP_PROXY Integration.Uri must be a literal string in v1 (${getEmbedConfig().cliName} start-api does not resolve Fn::Sub / Fn::Join in HTTP_PROXY Uris); got ${shortJson(uri)}.`,
    };
  }
  const integrationHttpMethod = pickStringField(integration, 'IntegrationHttpMethod');
  const requestParameters = pickStringRecord(integration['RequestParameters']);
  const responses = readIntegrationResponses(integration);
  return {
    kind: 'config',
    config: {
      kind: 'http-proxy',
      uri,
      ...(integrationHttpMethod !== undefined && { integrationHttpMethod }),
      ...(requestParameters !== undefined && { requestParameters }),
      responses,
    },
  };
}

function buildHttpIntegrationConfig(
  integration: Record<string, unknown>,
  stackName: string,
  logicalId: string
): ConfigOrUnsupported<HttpIntegrationConfig> {
  const uri = integration['Uri'];
  if (typeof uri !== 'string' || uri.length === 0) {
    return {
      kind: 'unsupported',
      reason: `${displayStackName(`${stackName}/${logicalId}`)}: HTTP Integration.Uri must be a literal string in v1 (${getEmbedConfig().cliName} start-api does not resolve Fn::Sub / Fn::Join in HTTP Uris); got ${shortJson(uri)}.`,
    };
  }
  const integrationHttpMethod = pickStringField(integration, 'IntegrationHttpMethod');
  const requestParameters = pickStringRecord(integration['RequestParameters']);
  const requestTemplates = pickStringRecord(integration['RequestTemplates']);
  const responses = readIntegrationResponses(integration);
  return {
    kind: 'config',
    config: {
      kind: 'http',
      uri,
      ...(integrationHttpMethod !== undefined && { integrationHttpMethod }),
      ...(requestParameters !== undefined && { requestParameters }),
      ...(requestTemplates !== undefined && { requestTemplates }),
      responses,
    },
  };
}

function buildAwsIntegrationConfig(
  integration: Record<string, unknown>,
  stackName: string,
  logicalId: string
): ConfigOrUnsupported<AwsLambdaIntegrationConfig> {
  const uri = integration['Uri'];
  const isLambda = uriContainsLambdaMarker(uri);
  if (!isLambda) {
    return {
      kind: 'unsupported',
      reason: `${displayStackName(`${stackName}/${logicalId}`)}: REST v1 AWS integration targeting a non-Lambda service (Uri ${shortJson(uri)}) is not emulated locally in ${getEmbedConfig().binaryName} v1. Lambda non-proxy AWS integrations are supported; direct AWS service integrations (S3 / SQS / SNS / DynamoDB) require deploying to AWS. See https://github.com/go-to-k/cdk-local/blob/main/docs/local-emulation.md.`,
    };
  }
  const arnOutcome = resolveLambdaArnOutcome(uri);
  if (arnOutcome.kind === 'unsupported') {
    return {
      kind: 'unsupported',
      reason: `${displayStackName(`${stackName}/${logicalId}`)}.Integration.Uri: ${arnOutcome.detail} (got ${shortJson(uri)}). ${unresolvedLambdaArnHint(uri, false)}`,
    };
  }
  if (arnOutcome.streaming === true) {
    return {
      kind: 'unsupported',
      reason: `${displayStackName(`${stackName}/${logicalId}`)}: the response-streaming Lambda URI ('2021-11-15/functions/<fn>/response-streaming-invocations') is only supported on an AWS_PROXY integration, not on a Lambda non-proxy (AWS) integration.`,
    };
  }
  const requestTemplates = pickStringRecord(integration['RequestTemplates']);
  const responses = readIntegrationResponses(integration);
  return {
    kind: 'config',
    config: {
      kind: 'aws-lambda',
      lambdaLogicalId: arnOutcome.logicalId,
      ...(requestTemplates !== undefined && { requestTemplates }),
      responses,
    },
  };
}

function uriContainsLambdaMarker(uri: unknown): boolean {
  const isLambdaPath = (text: string): boolean => invokeArnMarkerKind(text) !== undefined;
  if (typeof uri === 'string') return isLambdaPath(uri);
  if (uri && typeof uri === 'object' && !Array.isArray(uri)) {
    const obj = uri as Record<string, unknown>;
    if ('Fn::Sub' in obj) {
      const v = obj['Fn::Sub'];
      if (typeof v === 'string') return isLambdaPath(v);
      if (Array.isArray(v) && typeof v[0] === 'string') return isLambdaPath(v[0]);
    }
    if ('Fn::Join' in obj) {
      const join = obj['Fn::Join'];
      if (Array.isArray(join) && join.length === 2 && Array.isArray(join[1])) {
        for (const piece of join[1]) {
          if (typeof piece === 'string' && isLambdaPath(piece)) return true;
        }
      }
    }
    if ('Ref' in obj || 'Fn::GetAtt' in obj) return true;
  }
  return false;
}

function readIntegrationResponses(
  integration: Record<string, unknown>
): IntegrationResponseEntry[] {
  const raw = integration['IntegrationResponses'];
  if (!Array.isArray(raw)) return [];
  const out: IntegrationResponseEntry[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const statusCode = obj['StatusCode'];
    if (statusCode === undefined) continue;
    if (typeof statusCode !== 'string' && typeof statusCode !== 'number') continue;
    const e: IntegrationResponseEntry = { StatusCode: String(statusCode) };
    if (typeof obj['SelectionPattern'] === 'string') e.SelectionPattern = obj['SelectionPattern'];
    const responseParameters = pickStringRecord(obj['ResponseParameters']);
    if (responseParameters !== undefined) e.ResponseParameters = responseParameters;
    const responseTemplates = pickStringRecord(obj['ResponseTemplates']);
    if (responseTemplates !== undefined) e.ResponseTemplates = responseTemplates;
    if (typeof obj['ContentHandling'] === 'string') e.ContentHandling = obj['ContentHandling'];
    out.push(e);
  }
  return out;
}

function pickStringField(props: Record<string, unknown>, key: string): string | undefined {
  const v = props[key];
  return typeof v === 'string' ? v : undefined;
}

function pickStringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  let any = false;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === 'string') {
      out[k] = v;
      any = true;
    }
  }
  return any ? out : undefined;
}

function pickStringFromRecord(value: unknown, key: string): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const v = (value as Record<string, unknown>)[key];
  return typeof v === 'string' ? v : undefined;
}

function buildRestV1Path(
  resourceIdIntrinsic: unknown,
  restApiLogicalId: string,
  template: CloudFormationTemplate,
  stackName: string,
  methodLogicalId: string
): string {
  if (
    resourceIdIntrinsic &&
    typeof resourceIdIntrinsic === 'object' &&
    !Array.isArray(resourceIdIntrinsic)
  ) {
    const obj = resourceIdIntrinsic as Record<string, unknown>;
    if ('Fn::GetAtt' in obj) {
      const arg = obj['Fn::GetAtt'];
      if (Array.isArray(arg) && arg.length === 2 && arg[1] === 'RootResourceId') {
        return '/';
      }
    }
  }

  const resourceLogicalId = pickRefLogicalId(resourceIdIntrinsic);
  if (!resourceLogicalId) {
    throw new Error(
      `${displayStackName(`${stackName}/${methodLogicalId}`)}: ResourceId must be { Ref: '...' } or { 'Fn::GetAtt': [..., 'RootResourceId'] } (got ${shortJson(
        resourceIdIntrinsic
      )}).`
    );
  }

  const segments: string[] = [];
  const visited = new Set<string>();
  let cursor: string | undefined = resourceLogicalId;

  while (cursor && cursor !== restApiLogicalId) {
    if (visited.has(cursor)) {
      throw new Error(
        `${displayStackName(`${stackName}/${methodLogicalId}`)}: cycle detected in AWS::ApiGateway::Resource ParentId chain at ${displayIdent(cursor)}`
      );
    }
    visited.add(cursor);
    const node: TemplateResource | undefined = template.Resources?.[cursor];
    if (!node) {
      throw new Error(
        `${displayStackName(`${stackName}/${methodLogicalId}`)}: ParentId chain references missing resource ${displayIdent(cursor)}`
      );
    }
    if (node.Type !== 'AWS::ApiGateway::Resource') {
      throw new Error(
        `${displayStackName(`${stackName}/${methodLogicalId}`)}: ParentId chain hit ${node.Type} (expected AWS::ApiGateway::Resource or RestApi root)`
      );
    }
    const nodeProps: Record<string, unknown> = node.Properties ?? {};
    const pathPart = nodeProps['PathPart'];
    if (typeof pathPart !== 'string') {
      throw new Error(
        `${displayStackName(`${stackName}/${methodLogicalId}`)}: AWS::ApiGateway::Resource ${displayIdent(cursor)} missing PathPart`
      );
    }
    segments.unshift(pathPart);

    const parentId: unknown = nodeProps['ParentId'];
    if (
      parentId &&
      typeof parentId === 'object' &&
      !Array.isArray(parentId) &&
      'Fn::GetAtt' in (parentId as Record<string, unknown>)
    ) {
      const arg = (parentId as Record<string, unknown>)['Fn::GetAtt'];
      if (Array.isArray(arg) && arg[1] === 'RootResourceId') break;
    }
    cursor = pickRefLogicalId(parentId) ?? undefined;
  }

  return '/' + segments.join('/');
}

function pickRestV1Stage(restApiLogicalId: string, template: CloudFormationTemplate): string {
  const resources = template.Resources ?? {};
  for (const [, resource] of Object.entries(resources)) {
    if (resource.Type !== 'AWS::ApiGateway::Stage') continue;
    const props = resource.Properties ?? {};
    const ref = pickRefLogicalId(props['RestApiId']);
    if (ref === restApiLogicalId) {
      const stageName = props['StageName'];
      if (typeof stageName === 'string') return stageName;
    }
  }
  return '$default';
}

function discoverHttpApiRoute(
  logicalId: string,
  resource: TemplateResource,
  template: CloudFormationTemplate,
  stackName: string
): DiscoveredRoute[] {
  const props = resource.Properties ?? {};

  const apiId = props['ApiId'];
  const apiLogicalId = pickRefLogicalId(apiId);
  if (!apiLogicalId) {
    throw new Error(
      `${displayStackName(`${stackName}/${logicalId}`)} (AWS::ApiGatewayV2::Route): ApiId must be { Ref: '...' } (got ${shortJson(
        apiId
      )}).`
    );
  }

  const routeKey = props['RouteKey'];
  if (typeof routeKey !== 'string' || routeKey.length === 0) {
    throw new Error(
      `${displayStackName(`${stackName}/${logicalId}`)} (AWS::ApiGatewayV2::Route): RouteKey must be a string`
    );
  }
  const apiCdkPath = readApiCdkPath(apiLogicalId, template);

  // WebSocket routes belong to `discoverWebSocketApis`; emit no HTTP entry, not even an
  // unsupported one.
  const apiResource = template.Resources?.[apiLogicalId];
  if (apiResource?.Type === 'AWS::ApiGatewayV2::Api') {
    const protocolType = (apiResource.Properties ?? {})['ProtocolType'];
    if (protocolType === 'WEBSOCKET') {
      return [];
    }
  }

  const { method, pathPattern } = parseRouteKey(routeKey);
  const baseRoute: Omit<DiscoveredRoute, 'lambdaLogicalId'> = {
    method,
    pathPattern,
    source: 'http-api',
    apiVersion: 'v2',
    stage: '$default',
    apiLogicalId,
    apiStackName: stackName,
    ...(apiCdkPath !== undefined && { apiCdkPath }),
    declaredAt: `${stackName}/${logicalId}`,
  };

  const target = props['Target'];
  const integrationLogicalId = parseHttpApiTargetIntegration(
    target,
    `${displayStackName(`${stackName}/${logicalId}`)}.Target`
  );

  const integration = template.Resources?.[integrationLogicalId];
  if (!integration || integration.Type !== 'AWS::ApiGatewayV2::Integration') {
    throw new Error(
      `${displayStackName(`${stackName}/${logicalId}`)} (AWS::ApiGatewayV2::Route): Target points at ${displayIdent(integrationLogicalId)} which is not an AWS::ApiGatewayV2::Integration`
    );
  }
  const integrationProps = integration.Properties ?? {};

  const integrationType = integrationProps['IntegrationType'];
  if (integrationType !== 'AWS_PROXY') {
    return [
      {
        ...baseRoute,
        lambdaLogicalId: '',
        unsupported: {
          reason: `${displayStackName(`${stackName}/${logicalId}`)}: HTTP API v2 integration type ${displayIdent(String(integrationType))} is not supported (only AWS_PROXY).`,
        },
      },
    ];
  }
  if (integrationProps['IntegrationSubtype'] !== undefined) {
    return [
      classifyServiceIntegrationRoute(
        baseRoute,
        integrationProps,
        stackName,
        logicalId,
        integrationLogicalId
      ),
    ];
  }

  const arnOutcome = resolveLambdaArnOutcome(integrationProps['IntegrationUri']);
  if (arnOutcome.kind === 'unsupported') {
    return [
      {
        ...baseRoute,
        lambdaLogicalId: '',
        unsupported: {
          reason: `${displayStackName(`${stackName}/${integrationLogicalId}`)}.IntegrationUri: ${arnOutcome.detail} (got ${shortJson(
            integrationProps['IntegrationUri']
          )}). ${unresolvedLambdaArnHint(integrationProps['IntegrationUri'], false)}`,
        },
      },
    ];
  }
  if (arnOutcome.streaming === true) {
    return [
      {
        ...baseRoute,
        lambdaLogicalId: arnOutcome.logicalId,
        unsupported: {
          reason: `${displayStackName(`${stackName}/${integrationLogicalId}`)}.IntegrationUri: the response-streaming Lambda URI ('2021-11-15/functions/<fn>/response-streaming-invocations') is only supported on REST API (v1) Lambda proxy integrations, not on HTTP API (v2).`,
        },
      },
    ];
  }

  return [
    {
      ...baseRoute,
      lambdaLogicalId: arnOutcome.logicalId,
    },
  ];
}

function classifyServiceIntegrationRoute(
  baseRoute: Omit<DiscoveredRoute, 'lambdaLogicalId'>,
  integrationProps: Record<string, unknown>,
  stackName: string,
  routeLogicalId: string,
  integrationLogicalId: string
): DiscoveredRoute {
  const subtypeRaw = integrationProps['IntegrationSubtype'];
  const declaredAt = `${stackName}/${routeLogicalId}`;

  if (!isSupportedSubtype(subtypeRaw)) {
    return {
      ...baseRoute,
      lambdaLogicalId: '',
      unsupported: {
        reason: `${displayStackName(declaredAt)}: HTTP API v2 service integration subtype ${displayIdent(stringifyValue(subtypeRaw))} is not supported by ${getEmbedConfig().cliName} start-api (see https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-develop-integrations-aws-services-reference.html for the supported list).`,
      },
    };
  }

  const requestParameters = integrationProps['RequestParameters'];
  if (
    !requestParameters ||
    typeof requestParameters !== 'object' ||
    Array.isArray(requestParameters)
  ) {
    return {
      ...baseRoute,
      lambdaLogicalId: '',
      unsupported: {
        reason: `${displayStackName(`${stackName}/${integrationLogicalId}`)}: HTTP API v2 service integration ${displayIdent(subtypeRaw)} is missing RequestParameters or it is not an object — cannot dispatch to the SDK without input mapping.`,
      },
    };
  }

  const responseParameters = integrationProps['ResponseParameters'];
  const validatedResponseParameters =
    responseParameters &&
    typeof responseParameters === 'object' &&
    !Array.isArray(responseParameters)
      ? (responseParameters as Record<string, Record<string, string>>)
      : undefined;

  return {
    ...baseRoute,
    lambdaLogicalId: '',
    serviceIntegration: {
      subtype: subtypeRaw as SupportedSubtype,
      requestParameters: requestParameters as Record<string, unknown>,
      ...(validatedResponseParameters && { responseParameters: validatedResponseParameters }),
    },
  };
}

function discoverFunctionUrl(
  logicalId: string,
  resource: TemplateResource,
  template: CloudFormationTemplate,
  stackName: string
): DiscoveredRoute[] {
  const props = resource.Properties ?? {};

  const targetArn = props['TargetFunctionArn'];
  const arnOutcome = resolveLambdaArnOutcome(targetArn);
  if (arnOutcome.kind === 'unsupported') {
    throw new Error(
      `${displayStackName(`${stackName}/${logicalId}`)}.TargetFunctionArn: ${arnOutcome.detail} (got ${shortJson(targetArn)}).`
    );
  }
  const lambdaLogicalId = arnOutcome.logicalId;
  const lambdaCdkPath = readApiCdkPath(lambdaLogicalId, template);
  const baseRoute: Omit<DiscoveredRoute, 'lambdaLogicalId'> = {
    method: 'ANY',
    pathPattern: '/{proxy+}',
    source: 'function-url',
    apiVersion: 'v2',
    stage: '$default',
    apiStackName: stackName,
    apiLogicalId: logicalId,
    ...(lambdaCdkPath !== undefined && { apiCdkPath: lambdaCdkPath }),
    declaredAt: `${stackName}/${logicalId}`,
  };

  const authType = props['AuthType'];
  if (authType !== 'NONE' && authType !== 'AWS_IAM') {
    return [
      {
        ...baseRoute,
        lambdaLogicalId,
        unsupported: {
          reason: `${displayStackName(`${stackName}/${logicalId}`)}: AuthType ${shortJson(
            authType
          )} is not a recognized Function URL auth type (expected 'NONE' or 'AWS_IAM').`,
        },
      },
    ];
  }
  const invokeModeRaw = props['InvokeMode'];
  let invokeMode: 'BUFFERED' | 'RESPONSE_STREAM' = 'BUFFERED';
  if (invokeModeRaw === 'RESPONSE_STREAM') {
    invokeMode = 'RESPONSE_STREAM';
  } else if (invokeModeRaw !== undefined && invokeModeRaw !== 'BUFFERED') {
    return [
      {
        ...baseRoute,
        lambdaLogicalId,
        unsupported: {
          reason: `${displayStackName(`${stackName}/${logicalId}`)}: InvokeMode ${shortJson(
            invokeModeRaw
          )} is not a recognized value (expected 'BUFFERED' or 'RESPONSE_STREAM').`,
        },
      },
    ];
  }

  return [
    {
      ...baseRoute,
      lambdaLogicalId,
      invokeMode,
    },
  ];
}

function readApiCdkPath(logicalId: string, template: CloudFormationTemplate): string | undefined {
  const resource = template.Resources?.[logicalId];
  if (!resource) return undefined;
  const path = readCdkPath(resource);
  return path || undefined;
}

function resolveLambdaArnOutcome(value: unknown): LambdaArnResolveOutcome {
  return resolveLambdaArnShared(value);
}

const TARGET_INTEGRATIONS_PREFIX = 'integrations/';

function parseHttpApiTargetIntegration(target: unknown, location: string): string {
  if (typeof target === 'string') {
    const m = /^integrations\/(.+)$/.exec(target);
    if (m) return m[1]!;
    throw new Error(
      `${location}: literal Target ${displayIdent(target)} must start with 'integrations/'`
    );
  }
  if (target && typeof target === 'object' && !Array.isArray(target)) {
    const obj = target as Record<string, unknown>;

    const join = obj['Fn::Join'];
    if (Array.isArray(join) && join.length === 2 && Array.isArray(join[1])) {
      const sep: unknown = join[0];
      const parts = join[1] as unknown[];

      if (sep === '/' && parts.length === 2 && parts[0] === 'integrations') {
        const ref = pickRefLogicalId(parts[1]);
        if (ref) return ref;
      }

      if (sep === '' && parts.length === 2 && parts[0] === 'integrations/') {
        const ref = pickRefLogicalId(parts[1]);
        if (ref) return ref;
      }
    }

    if ('Fn::Sub' in obj) {
      const sub = obj['Fn::Sub'];

      if (typeof sub === 'string') {
        const m = new RegExp(`^${TARGET_INTEGRATIONS_PREFIX}\\$\\{([^}]+)\\}$`).exec(sub);
        if (m) {
          const placeholder = m[1]!;
          if (!placeholder.includes('.')) return placeholder;
        }
      }

      if (
        Array.isArray(sub) &&
        sub.length === 2 &&
        typeof sub[0] === 'string' &&
        sub[1] !== null &&
        typeof sub[1] === 'object' &&
        !Array.isArray(sub[1])
      ) {
        const template = sub[0];
        const bindings = sub[1] as Record<string, unknown>;
        const m = new RegExp(`^${TARGET_INTEGRATIONS_PREFIX}\\$\\{([^}]+)\\}$`).exec(template);
        if (m) {
          const placeholder = m[1]!;
          const bound = bindings[placeholder];
          if (bound !== undefined) {
            const ref = pickRefLogicalId(bound);
            if (ref) return ref;
          }
        }
      }
    }
  }
  throw new Error(
    `${location}: Target must be 'integrations/<id>', Fn::Join with one of the documented shapes, or Fn::Sub with an 'integrations/\${...}' template (got ${shortJson(
      target
    )}).`
  );
}

function parseRouteKey(routeKey: string): { method: string; pathPattern: string } {
  if (routeKey === '$default') {
    return { method: 'ANY', pathPattern: '$default' };
  }
  const m = /^([A-Za-z]+)\s+(\S+)$/.exec(routeKey);
  if (!m) {
    throw new Error(
      `RouteKey ${displayIdent(routeKey)} is malformed: expected '<METHOD> <path>' (e.g. 'GET /items/{id}') or '$default'.`
    );
  }
  return { method: m[1]!.toUpperCase(), pathPattern: m[2]! };
}

function shortJson(value: unknown): string {
  try {
    const s = JSON.stringify(value);
    return s.length > 200 ? `${s.slice(0, 200)}…` : s;
  } catch {
    return stringifyValue(value);
  }
}

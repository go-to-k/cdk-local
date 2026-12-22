import { readCdkPath } from '../cli/cdk-path.js';
import type { StackInfo } from '../synthesis/assembly-reader.js';
import type { CloudFormationTemplate, TemplateResource } from '../types/resource.js';
import { RouteDiscoveryError } from '../utils/error-handler.js';
import { displayIdent, displayStackName } from '../utils/ident-display.js';
import { resolveLambdaArnIntrinsic } from './intrinsic-lambda-arn.js';
import { pickRefLogicalId } from './intrinsic-utils.js';
import { getEmbedConfig } from './embed-config.js';
import { getLogger } from '../utils/logger.js';

export interface DiscoveredWebSocketApi {
  apiLogicalId: string;
  apiStackName: string;
  declaredAt: string;
  apiCdkPath?: string;
  routeSelectionExpression: string;
  stage: string;
  routes: WebSocketRouteEntry[];
  /**
   * Set when any route's AuthorizationType is not NONE: authorizers are not emulated, so the API
   * must not be served.
   */
  unsupported?: { reason: string };
}

export interface WebSocketRouteEntry {
  routeKey: string;
  targetLambdaLogicalId: string;
  lambdaStackName: string;
  declaredAt: string;
}

const DEFAULT_ROUTE_SELECTION_EXPRESSION = '$request.body.action';
const DEFAULT_STAGE = 'local';

export function discoverWebSocketApis(stacks: readonly StackInfo[]): {
  apis: DiscoveredWebSocketApi[];
  errors: string[];
} {
  const apis: DiscoveredWebSocketApi[] = [];
  const errors: string[] = [];

  for (const stack of stacks) {
    const template = stack.template;
    const resources = template.Resources ?? {};

    for (const [logicalId, resource] of Object.entries(resources)) {
      if (resource.Type !== 'AWS::ApiGatewayV2::Api') continue;
      const props = resource.Properties ?? {};
      if (props['ProtocolType'] !== 'WEBSOCKET') continue;

      try {
        apis.push(discoverOneApi(logicalId, resource, template, stack.stackName));
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
  }

  return { apis, errors };
}

export function discoverWebSocketApisOrThrow(
  stacks: readonly StackInfo[]
): DiscoveredWebSocketApi[] {
  const { apis, errors } = discoverWebSocketApis(stacks);
  if (errors.length > 0) {
    throw new RouteDiscoveryError(
      `${getEmbedConfig().cliName} start-api: ${errors.length} malformed WebSocket API(s) in the synthesized template:\n` +
        errors.map((e) => `  - ${e}`).join('\n')
    );
  }
  return apis;
}

function discoverOneApi(
  logicalId: string,
  resource: TemplateResource,
  template: CloudFormationTemplate,
  stackName: string
): DiscoveredWebSocketApi {
  const props = resource.Properties ?? {};
  const declaredAt = `${stackName}/${logicalId}`;

  const rawSelection = props['RouteSelectionExpression'];
  const routeSelectionExpression =
    typeof rawSelection === 'string' && rawSelection.length > 0
      ? rawSelection
      : DEFAULT_ROUTE_SELECTION_EXPRESSION;

  assertSupportedSelectionExpression(routeSelectionExpression, declaredAt);

  const stage = pickStage(logicalId, template);
  const apiCdkPath = readApiCdkPath(logicalId, template);
  const routes = collectRoutesForApi(logicalId, template, stackName);

  if (routes.length === 0) {
    throw new Error(
      `${displayStackName(declaredAt)}: WebSocket API has no AWS::ApiGatewayV2::Route children — at least one route (typically '$connect') is required to dispatch.`
    );
  }

  const authRoutes = collectAuthRoutesForApi(logicalId, template, stackName);
  const unsupported =
    authRoutes.length > 0
      ? {
          reason: `WebSocket API requires authorizer support, which ${getEmbedConfig().binaryName} v1 does not emulate. Affected route(s): ${authRoutes
            .map((r) => `${r.routeKey} [AuthorizationType=${r.authorizationType}]`)
            .join(
              ', '
            )}. The API will be discovered but no upgrade requests will be accepted on this server.`,
        }
      : undefined;

  return {
    apiLogicalId: logicalId,
    apiStackName: stackName,
    declaredAt,
    ...(apiCdkPath !== undefined && { apiCdkPath }),
    routeSelectionExpression,
    stage,
    routes,
    ...(unsupported !== undefined && { unsupported }),
  };
}

function collectAuthRoutesForApi(
  apiLogicalId: string,
  template: CloudFormationTemplate,
  _stackName: string
): { routeKey: string; authorizationType: string }[] {
  const resources = template.Resources ?? {};
  const result: { routeKey: string; authorizationType: string }[] = [];
  for (const [, resource] of Object.entries(resources)) {
    if (resource.Type !== 'AWS::ApiGatewayV2::Route') continue;
    const props = resource.Properties ?? {};
    const parentRef = pickRefLogicalId(props['ApiId']);
    if (parentRef !== apiLogicalId) continue;
    const authType = props['AuthorizationType'];
    if (authType === undefined) continue;
    const routeKey = props['RouteKey'];
    const routeKeyForReport = typeof routeKey === 'string' ? routeKey : '<unknown>';
    // Fail closed: anything but the string 'NONE' (including intrinsics or empty) counts as auth.
    if (typeof authType !== 'string' || authType.length === 0) {
      result.push({
        routeKey: routeKeyForReport,
        authorizationType: '<intrinsic-or-malformed>',
      });
      continue;
    }
    if (authType === 'NONE') continue;
    result.push({
      routeKey: routeKeyForReport,
      authorizationType: authType,
    });
  }
  return result;
}

function assertSupportedSelectionExpression(expr: string, declaredAt: string): void {
  if (!/^\$request\.body(?:\.[A-Za-z_][A-Za-z0-9_]*)+$/.test(expr)) {
    throw new Error(
      `${displayStackName(declaredAt)}: RouteSelectionExpression ${displayIdent(expr)} is not supported in ${getEmbedConfig().cliName} start-api v1 — only '$request.body.<key>' shapes (optionally nested via dots) are recognized. File a follow-up issue if you need '$request.header.X' / '$context.X' / array-index access.`
    );
  }
}

export function parseSelectionExpressionPath(expr: string): string[] {
  const m = /^\$request\.body\.(.+)$/.exec(expr);
  if (!m) return [];
  return m[1]!.split('.');
}

function pickStage(apiLogicalId: string, template: CloudFormationTemplate): string {
  const resources = template.Resources ?? {};
  for (const [, resource] of Object.entries(resources)) {
    if (resource.Type !== 'AWS::ApiGatewayV2::Stage') continue;
    const props = resource.Properties ?? {};
    const ref = pickRefLogicalId(props['ApiId']);
    if (ref === apiLogicalId) {
      const stageName = props['StageName'];
      if (typeof stageName === 'string' && stageName.length > 0) return stageName;
    }
  }
  return DEFAULT_STAGE;
}

function collectRoutesForApi(
  apiLogicalId: string,
  template: CloudFormationTemplate,
  stackName: string
): WebSocketRouteEntry[] {
  const resources = template.Resources ?? {};
  const result: WebSocketRouteEntry[] = [];
  const seenKeys = new Set<string>();

  for (const [routeLogicalId, resource] of Object.entries(resources)) {
    if (resource.Type !== 'AWS::ApiGatewayV2::Route') continue;
    const props = resource.Properties ?? {};
    const parentRef = pickRefLogicalId(props['ApiId']);
    if (parentRef !== apiLogicalId) continue;

    const declaredAt = `${stackName}/${routeLogicalId}`;
    const routeKey = props['RouteKey'];
    if (typeof routeKey !== 'string' || routeKey.length === 0) {
      throw new Error(`${displayStackName(declaredAt)}: RouteKey must be a non-empty string.`);
    }
    if (seenKeys.has(routeKey)) {
      throw new Error(
        `${displayStackName(declaredAt)}: WebSocket API has duplicate RouteKey ${displayIdent(routeKey)} — each RouteKey may appear at most once per API.`
      );
    }
    seenKeys.add(routeKey);

    const apiKeyRequired = props['ApiKeyRequired'];
    if (apiKeyRequired !== undefined && apiKeyRequired !== false && apiKeyRequired !== 'false') {
      getLogger().warn(
        `${displayStackName(declaredAt)}: ApiKeyRequired is not enforced by ${getEmbedConfig().cliName} start-api, ` +
          `so WebSocket route ${displayIdent(routeKey)} is served without an x-api-key check.`
      );
    }

    const targetLogicalId = parseRouteTarget(props['Target'], declaredAt);
    const integration = resources[targetLogicalId];
    if (!integration || integration.Type !== 'AWS::ApiGatewayV2::Integration') {
      throw new Error(
        `${displayStackName(declaredAt)}: Target points at ${displayIdent(targetLogicalId)} which is not an AWS::ApiGatewayV2::Integration.`
      );
    }
    const integrationProps = integration.Properties ?? {};
    const integrationType = integrationProps['IntegrationType'];
    if (integrationType !== 'AWS_PROXY') {
      throw new Error(
        `${displayStackName(declaredAt)}: WebSocket route IntegrationType ${displayIdent(String(integrationType))} is not supported in ${getEmbedConfig().cliName} start-api v1 — only AWS_PROXY (Lambda) integrations are emulated.`
      );
    }

    const arnOutcome = resolveLambdaArnIntrinsic(integrationProps['IntegrationUri']);
    if (arnOutcome.kind === 'unsupported') {
      throw new Error(
        `${displayStackName(`${stackName}/${targetLogicalId}`)}.IntegrationUri: ${arnOutcome.detail} — WebSocket routes must point at a same-template Lambda.`
      );
    }

    result.push({
      routeKey,
      targetLambdaLogicalId: arnOutcome.logicalId,
      lambdaStackName: stackName,
      declaredAt,
    });
  }

  return result;
}

function parseRouteTarget(target: unknown, location: string): string {
  if (typeof target === 'string') {
    const m = /^integrations\/(.+)$/.exec(target);
    if (m) return m[1]!;
    throw new Error(
      `${displayStackName(location)}: literal Target ${displayIdent(target)} must start with 'integrations/'.`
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
      const prefix = 'integrations/';
      if (typeof sub === 'string') {
        const m = new RegExp(`^${prefix}\\$\\{([^}]+)\\}$`).exec(sub);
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
        const m = new RegExp(`^${prefix}\\$\\{([^}]+)\\}$`).exec(template);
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
    `${displayStackName(location)}: Target must be 'integrations/<id>' literal, Fn::Join with the documented shapes, or Fn::Sub with an 'integrations/\${...}' template.`
  );
}

function readApiCdkPath(logicalId: string, template: CloudFormationTemplate): string | undefined {
  const resource = template.Resources?.[logicalId];
  if (!resource) return undefined;
  const path = readCdkPath(resource);
  return path === '' ? undefined : path;
}

/** Must accept the same id forms as routeMatchesIdentifier. */
export function webSocketApiMatchesIdentifier(
  api: DiscoveredWebSocketApi,
  identifier: string
): boolean {
  if (api.apiLogicalId === identifier) return true;
  if (api.apiStackName && identifier === `${api.apiStackName}:${api.apiLogicalId}`) return true;
  if (api.apiCdkPath) {
    if (identifier === api.apiCdkPath) return true;
    if (api.apiCdkPath.startsWith(`${identifier}/`)) return true;
  }
  return false;
}

export function filterWebSocketApisByIdentifiers(
  apis: readonly DiscoveredWebSocketApi[],
  identifiers: readonly string[]
): DiscoveredWebSocketApi[] {
  if (identifiers.length === 0) return [...apis];
  return apis.filter((api) => identifiers.some((id) => webSocketApiMatchesIdentifier(api, id)));
}

export function availableWebSocketApiIdentifiers(
  apis: readonly DiscoveredWebSocketApi[]
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const api of apis) {
    const primary = api.apiCdkPath ?? api.apiLogicalId;
    if (!seen.has(primary)) {
      seen.add(primary);
      out.push(primary);
    }
  }
  return out;
}

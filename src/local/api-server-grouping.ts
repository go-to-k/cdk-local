import type { RouteWithAuth } from './authorizer-resolver.js';
import { displayIdent } from '../utils/ident-display.js';

export interface ApiServerGroup {
  /**
   * Must stay stable across reloads; the stack prefix keeps same-id APIs in two stacks on separate
   * servers.
   */
  readonly serverKey: string;
  readonly displayName: string;
  readonly kind: 'rest-v1' | 'http-api' | 'function-url' | 'websocket';
  readonly identifier: string;
  readonly routes: readonly RouteWithAuth[];
}

export function groupRoutesByServer(routes: readonly RouteWithAuth[]): ApiServerGroup[] {
  const order: string[] = [];
  const byKey = new Map<
    string,
    {
      displayName: string;
      kind: ApiServerGroup['kind'];
      identifier: string;
      routes: RouteWithAuth[];
    }
  >();

  for (const rwa of routes) {
    const r = rwa.route;
    let serverKey: string;
    let kind: ApiServerGroup['kind'];
    let identifier: string;
    let displayName: string;

    const stackPrefix = r.apiStackName ? `${r.apiStackName}:` : '';

    if (r.source === 'function-url') {
      identifier = r.lambdaLogicalId;
      serverKey = `function-url:${stackPrefix}${identifier}`;
      kind = 'function-url';
      displayName = `${displayIdent(identifier)} (Function URL)`;
    } else if (r.source === 'http-api') {
      identifier = r.apiLogicalId ?? '<unknown>';
      serverKey = `http-api:${stackPrefix}${identifier}`;
      kind = 'http-api';
      displayName = `${displayIdent(identifier)} (HTTP API v2)`;
    } else {
      identifier = r.apiLogicalId ?? '<unknown>';
      serverKey = `rest-v1:${stackPrefix}${identifier}`;
      kind = 'rest-v1';
      displayName = `${displayIdent(identifier)} (REST API v1)`;
    }

    const existing = byKey.get(serverKey);
    if (existing) {
      existing.routes.push(rwa);
    } else {
      byKey.set(serverKey, { displayName, kind, identifier, routes: [rwa] });
      order.push(serverKey);
    }
  }

  return order.map((key) => {
    const entry = byKey.get(key)!;
    return {
      serverKey: key,
      displayName: entry.displayName,
      kind: entry.kind,
      identifier: entry.identifier,
      routes: entry.routes,
    };
  });
}

export function filterRoutesByApiIdentifier(
  routes: readonly RouteWithAuth[],
  identifier: string
): RouteWithAuth[] {
  return routes.filter((rwa) => routeMatchesIdentifier(rwa.route, identifier));
}

export function filterRoutesByApiIdentifiers(
  routes: readonly RouteWithAuth[],
  identifiers: readonly string[]
): RouteWithAuth[] {
  if (identifiers.length === 0) return [...routes];
  return routes.filter((rwa) => identifiers.some((id) => routeMatchesIdentifier(rwa.route, id)));
}

export function routeMatchesIdentifier(route: RouteWithAuth['route'], identifier: string): boolean {
  const bareId = route.source === 'function-url' ? route.lambdaLogicalId : route.apiLogicalId;
  if (bareId && bareId === identifier) return true;
  if (route.apiStackName) {
    if (bareId && identifier === `${route.apiStackName}:${bareId}`) return true;
  }
  if (route.apiCdkPath) {
    if (identifier === route.apiCdkPath) return true;
    if (route.apiCdkPath.startsWith(`${identifier}/`)) return true;
  }
  return false;
}

export function availableApiIdentifiers(routes: readonly RouteWithAuth[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const rwa of routes) {
    const r = rwa.route;
    const bareId =
      r.source === 'function-url' ? r.lambdaLogicalId : (r.apiLogicalId ?? '<unknown>');
    const primary = r.apiCdkPath ?? bareId;
    if (!seen.has(primary)) {
      seen.add(primary);
      out.push(primary);
    }
  }
  return out;
}

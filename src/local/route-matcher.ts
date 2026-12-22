import type { DiscoveredRoute } from './route-discovery.js';

export interface RouteMatchResult {
  route: DiscoveredRoute;
  pathParameters: Record<string, string>;
}

export function matchRoute(
  method: string,
  requestPath: string,
  routes: readonly DiscoveredRoute[]
): RouteMatchResult | null {
  const methodUpper = method.toUpperCase();

  const normalizedPath = requestPath.length > 1 ? requestPath.replace(/\/+$/, '') : requestPath;

  const requestSegments = splitPath(normalizedPath);

  let bestFull: {
    route: DiscoveredRoute;
    pathParameters: Record<string, string>;
    literalCount: number;
  } | null = null;
  for (const route of routes) {
    if (!methodMatches(route.method, methodUpper)) continue;
    if (route.pathPattern === '$default') continue;
    if (isProxyRoute(route.pathPattern)) continue;
    const result = matchFullPattern(requestSegments, route.pathPattern);
    if (!result) continue;
    if (!bestFull || result.literalCount > bestFull.literalCount) {
      bestFull = {
        route,
        pathParameters: result.pathParameters,
        literalCount: result.literalCount,
      };
    }
  }
  if (bestFull) return { route: bestFull.route, pathParameters: bestFull.pathParameters };

  let bestProxy: {
    route: DiscoveredRoute;
    pathParameters: Record<string, string>;
    literalCount: number;
  } | null = null;
  for (const route of routes) {
    if (!methodMatches(route.method, methodUpper)) continue;
    if (route.pathPattern === '$default') continue;
    if (!isProxyRoute(route.pathPattern)) continue;
    const result = matchProxyPattern(requestSegments, route.pathPattern);
    if (!result) continue;
    if (!bestProxy || result.literalCount > bestProxy.literalCount) {
      bestProxy = {
        route,
        pathParameters: result.pathParameters,
        literalCount: result.literalCount,
      };
    }
  }
  if (bestProxy) return { route: bestProxy.route, pathParameters: bestProxy.pathParameters };

  for (const route of routes) {
    if (!methodMatches(route.method, methodUpper)) continue;
    if (route.pathPattern === '$default') return { route, pathParameters: {} };
  }

  return null;
}

function splitPath(path: string): string[] {
  return path.split('/').filter((s) => s.length > 0);
}

function methodMatches(routeMethod: string, requestMethodUpper: string): boolean {
  if (routeMethod === 'ANY') return true;
  return routeMethod.toUpperCase() === requestMethodUpper;
}

function isProxyRoute(pattern: string): boolean {
  return /\/\{[^/{}]+\+\}$/.test(pattern) || pattern === '/{proxy+}';
}

function matchFullPattern(
  requestSegments: readonly string[],
  pattern: string
): { pathParameters: Record<string, string>; literalCount: number } | null {
  const patternSegments = splitPath(pattern);
  if (patternSegments.length !== requestSegments.length) return null;

  const pathParameters: Record<string, string> = {};
  let literalCount = 0;

  for (let i = 0; i < patternSegments.length; i++) {
    const ps = patternSegments[i]!;
    const rs = requestSegments[i]!;
    if (isPlaceholder(ps)) {
      const name = ps.slice(1, -1);
      pathParameters[name] = rs;
    } else if (ps === rs) {
      literalCount++;
    } else {
      return null;
    }
  }
  return { pathParameters, literalCount };
}

function matchProxyPattern(
  requestSegments: readonly string[],
  pattern: string
): { pathParameters: Record<string, string>; literalCount: number } | null {
  const patternSegments = splitPath(pattern);
  if (patternSegments.length === 0) return null;

  const tail = patternSegments[patternSegments.length - 1]!;
  if (!/^\{[^/{}]+\+\}$/.test(tail)) return null;
  const proxyName = tail.slice(1, -2);

  const fixedPrefixLen = patternSegments.length - 1;
  if (requestSegments.length < fixedPrefixLen) return null;

  const pathParameters: Record<string, string> = {};
  let literalCount = 0;
  for (let i = 0; i < fixedPrefixLen; i++) {
    const ps = patternSegments[i]!;
    const rs = requestSegments[i]!;
    if (isPlaceholder(ps)) {
      pathParameters[ps.slice(1, -1)] = rs;
    } else if (ps === rs) {
      literalCount++;
    } else {
      return null;
    }
  }

  pathParameters[proxyName] = requestSegments.slice(fixedPrefixLen).join('/');
  return { pathParameters, literalCount };
}

function isPlaceholder(segment: string): boolean {
  return /^\{[^/{}+]+\}$/.test(segment);
}

import { getLogger } from '../utils/logger.js';
import type { RouteWithAuth } from './authorizer-resolver.js';
import type { ContainerPool, ContainerSpec } from './container-pool.js';
import type { CorsConfig } from './cors-handler.js';
import type { DiscoveredRoute } from './route-discovery.js';
import type { ServerState } from './http-server.js';

export interface ReloadResult {
  ok: boolean;
  reason?: string;
  added: RouteWithAuth[];
  removed: RouteWithAuth[];
  rebuiltLambdas: string[];
  newState?: ServerState;
}

export interface NextStateMaterial {
  routes: RouteWithAuth[];
  specs: Map<string, ContainerSpec>;
  corsConfigByApiId: Map<string, CorsConfig>;
  /** `specs` must also carry the WebSocket Lambdas so the container pool can dispatch them. */
  webSocketApis?: readonly import('./websocket-route-discovery.js').DiscoveredWebSocketApi[];
  stacks?: readonly import('../synthesis/assembly-reader.js').StackInfo[];
}

export interface OrchestratorDeps {
  synthesizeAndBuild: () => Promise<NextStateMaterial>;
  buildPool: (specs: Map<string, ContainerSpec>) => ContainerPool;
  setServerState: (next: ServerState) => ServerState;
  getServerState: () => ServerState;
}

export interface Orchestrator {
  reload(): Promise<ReloadResult>;
}

export function createReloadOrchestrator(deps: OrchestratorDeps): Orchestrator {
  const logger = getLogger().child('start-api-reload');

  let chain: Promise<unknown> = Promise.resolve();

  return {
    reload(): Promise<ReloadResult> {
      const next = chain.then(() => runOneReload(deps, logger));
      chain = next.catch(() => undefined);
      return next;
    },
  };
}

async function runOneReload(
  deps: OrchestratorDeps,
  logger: ReturnType<typeof getLogger>
): Promise<ReloadResult> {
  const previousState = deps.getServerState();
  const start = Date.now();

  let material: NextStateMaterial;
  try {
    material = await deps.synthesizeAndBuild();
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    logger.warn(`cdk synth failed during reload; keeping previous version. (${reason})`);
    return { ok: false, reason, added: [], removed: [], rebuiltLambdas: [] };
  }

  const oldRoutes = previousState.routes;
  const newRoutes = material.routes;
  const oldKeys = new Set(oldRoutes.map((r) => routeKey(r.route)));
  const newKeys = new Set(newRoutes.map((r) => routeKey(r.route)));
  const added = newRoutes.filter((r) => !oldKeys.has(routeKey(r.route)));
  const removed = oldRoutes.filter((r) => !newKeys.has(routeKey(r.route)));

  const previousSpecs = pickSpecsFromState(previousState);
  const rebuiltLambdas: string[] = [];
  for (const [logicalId, newSpec] of material.specs) {
    const oldSpec = previousSpecs.get(logicalId);
    if (!oldSpec) continue;
    if (specSignature(oldSpec) !== specSignature(newSpec)) {
      rebuiltLambdas.push(logicalId);
    }
  }

  const newPool = deps.buildPool(material.specs);
  Object.defineProperty(newPool, '__cdklSpecs', {
    value: material.specs,
    enumerable: false,
    configurable: true,
  });
  const newState: ServerState = {
    routes: material.routes,
    pool: newPool,
    corsConfigByApiId: material.corsConfigByApiId,
  };
  deps.setServerState(newState);

  void previousState.pool
    .dispose()
    .catch((err) =>
      logger.debug(
        `Previous pool dispose() failed: ${err instanceof Error ? err.message : String(err)}`
      )
    );

  const elapsed = Date.now() - start;
  logger.info(
    `Reloaded in ${elapsed}ms: +${added.length} route(s), -${removed.length} route(s), ${rebuiltLambdas.length} Lambda(s) rebuilt.`
  );

  return {
    ok: true,
    added,
    removed,
    rebuiltLambdas,
    newState,
  };
}

function routeKey(route: DiscoveredRoute): string {
  return [route.method, route.pathPattern, route.lambdaLogicalId, route.source, route.apiVersion]
    .map((s) => String(s))
    .join('|');
}

export function specSignature(spec: ContainerSpec): string {
  if (spec.kind === 'zip') {
    return JSON.stringify({
      kind: 'zip',
      codeDir: spec.codeDir,
      optDir: spec.optDir ?? null,
      env: spec.env,
      handler: spec.lambda.handler,
      runtime: spec.lambda.runtime,
      containerHost: spec.containerHost,
      debugPort: spec.debugPort ?? null,
      tmpfs: spec.tmpfs ?? null,
    });
  }
  return JSON.stringify({
    kind: 'image',
    image: spec.image,
    platform: spec.platform,
    command: spec.command,
    entryPoint: spec.entryPoint ?? null,
    rieMount: spec.rieMount?.hostPath ?? null,
    workingDir: spec.workingDir ?? null,
    env: spec.env,
    containerHost: spec.containerHost,
    debugPort: spec.debugPort ?? null,
    tmpfs: spec.tmpfs ?? null,
  });
}

/**
 * The CLI must also tag the initial pool with `__cdklSpecs`, or the first reload has no spec
 * baseline.
 */
function pickSpecsFromState(state: ServerState): Map<string, ContainerSpec> {
  const tagged = (state.pool as unknown as { __cdklSpecs?: Map<string, ContainerSpec> })
    .__cdklSpecs;
  return tagged ?? new Map<string, ContainerSpec>();
}

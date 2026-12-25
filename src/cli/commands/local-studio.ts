import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { Command, Option } from 'commander';
import { addAwsEndpointOptions, collectRepeated } from '../options.js';
import {
  activateWorkloadAwsWiring,
  type WorkloadAwsWiring,
} from '../../local/workload-aws-wiring.js';
import {
  appOptions,
  commonOptions,
  contextOptions,
  regionOption,
  parseContextOptions,
} from '../options.js';
import { getLogger } from '../../utils/logger.js';
import { signalExitCode, type StopSignal } from '../../utils/shutdown-signal.js';
import { displayStackName } from '../../utils/ident-display.js';
import { describeAwsFailureForWarn } from '../../local/credential-error.js';
import { applyRoleArnIfSet } from '../../utils/role-arn.js';
import { withErrorHandling } from '../../utils/error-handler.js';
import { Synthesizer, type SynthesisOptions } from '../../synthesis/synthesizer.js';
import { rootStackName, withNestedStacks } from '../../synthesis/nested-stacks.js';
import { resolveApp } from '../config-loader.js';
import {
  getEmbedConfig,
  setEmbedConfig,
  type CdkLocalEmbedConfig,
} from '../../local/embed-config.js';
import { listTargets } from '../../local/target-lister.js';
import { StudioEventBus, type StudioTargetKind } from '../../local/studio-events.js';
import { createStudioStore, type StudioStore } from '../../local/studio-store.js';
import {
  startStudioServer,
  toStudioTargetGroups,
  filterStudioTargetGroups,
  annotatePinnedEcsTargets,
  annotateEcsTaskPinnedTargets,
  annotateAlbPinnedBackingServices,
  type RunningStudioServer,
  type StudioTargetGroup,
} from '../../local/studio-server.js';
import { resolveAlbFrontDoor } from '../../local/elb-front-door-resolver.js';
import { resolveAlbTarget } from './local-start-alb.js';
import { filterStudioCustomResources } from '../../local/studio-custom-resource-filter.js';
import {
  createStudioDispatcher,
  type StudioDispatcher,
  type StudioRunRequest,
} from '../../local/studio-dispatch.js';
import { reinvoke } from '../../local/studio-reinvoke.js';
import {
  buildPerRunArgs,
  resolveEnvVars,
  type OptionValues,
} from '../../local/studio-option-specs.js';
import {
  buildCatalogArgs,
  tokenizeRawArgs,
  type CatalogValues,
} from '../../local/studio-option-catalog.js';
import { relayServeRequest, type ServeRequestResult } from '../../local/studio-request-relay.js';
import { resolveEcsServiceTarget } from '../../local/ecs-service-resolver.js';
import { isLocalCdkAssetImage } from '../../local/image-pin-detector.js';
import { discoverDockerfiles } from '../../local/image-override-engine.js';
import {
  parseEcsTarget,
  resolveEcsTaskTarget,
  type EcsImageResolutionContext,
} from '../../local/ecs-task-resolver.js';
import { candidateTargetStack } from '../stack-matcher.js';
import {
  createLocalStateProvider,
  UNNAMED_WORKLOAD,
  resolveCfnFallbackRegion,
  isCfnFlagPresent,
  rejectExplicitCfnStackWithMultipleStacks,
} from './local-state-source.js';
import { buildEcsImageResolutionContext } from './local-run-task.js';
import type { StackInfo } from '../../synthesis/assembly-reader.js';
import {
  createStudioServeManager,
  type StudioServeManager,
  type StudioStopRequest,
  type StudioServeState,
} from '../../local/studio-serve-manager.js';

const STUDIO_TARGET_KINDS: readonly StudioTargetKind[] = [
  'lambda',
  'api',
  'alb',
  'ecs',
  'ecs-task',
  'cloudfront',
  'agentcore',
  'agentcore-ws',
];

/** studio binds loopback only: it relays requests (and signs some) as the local identity. */
export const STUDIO_HOST = '127.0.0.1';

export function coerceRunRequest(body: unknown): StudioRunRequest {
  if (typeof body !== 'object' || body === null) {
    throw new Error('Request body must be a JSON object.');
  }
  const { targetId, kind, event, options, catalogArgs, rawArgs, imageOverride, imageOverrides } =
    body as Record<string, unknown>;
  if (typeof targetId !== 'string' || targetId.trim() === '') {
    throw new Error('Request body must include a non-empty "targetId" string.');
  }
  if (typeof kind !== 'string' || !STUDIO_TARGET_KINDS.includes(kind as StudioTargetKind)) {
    throw new Error(`Request body "kind" must be one of: ${STUDIO_TARGET_KINDS.join(', ')}.`);
  }
  let runOptions: OptionValues | undefined;
  if (options !== undefined) {
    if (typeof options !== 'object' || options === null || Array.isArray(options)) {
      throw new Error('Request body "options" must be a JSON object keyed by option flag.');
    }
    runOptions = options as OptionValues;
    // These results are discarded: the calls only make bad options fail as a 400 here, not
    // mid-spawn.
    buildPerRunArgs(kind as StudioTargetKind, runOptions);
    resolveEnvVars(kind as StudioTargetKind, runOptions);
  }
  let runCatalogArgs: CatalogValues | undefined;
  if (catalogArgs !== undefined) {
    if (typeof catalogArgs !== 'object' || catalogArgs === null || Array.isArray(catalogArgs)) {
      throw new Error('Request body "catalogArgs" must be a JSON object keyed by flag.');
    }
    runCatalogArgs = catalogArgs as CatalogValues;
    buildCatalogArgs(kind as StudioTargetKind, runCatalogArgs);
  }
  let runRawArgs: string | undefined;
  if (rawArgs !== undefined) {
    if (typeof rawArgs !== 'string') {
      throw new Error('Request body "rawArgs" must be a string.');
    }
    tokenizeRawArgs(rawArgs);
    runRawArgs = rawArgs;
  }
  let runImageOverride: string | undefined;
  if (imageOverride !== undefined) {
    if (typeof imageOverride !== 'string') {
      throw new Error('Request body "imageOverride" must be a string.');
    }
    if (imageOverride.trim() !== '') runImageOverride = imageOverride;
  }
  let runImageOverrides: Record<string, string> | undefined;
  if (imageOverrides !== undefined) {
    if (
      typeof imageOverrides !== 'object' ||
      imageOverrides === null ||
      Array.isArray(imageOverrides)
    ) {
      throw new Error('Request body "imageOverrides" must be a JSON object keyed by service id.');
    }
    const collected: Record<string, string> = {};
    for (const [svc, df] of Object.entries(imageOverrides as Record<string, unknown>)) {
      if (typeof df !== 'string') {
        throw new Error(`Request body "imageOverrides.${svc}" must be a string.`);
      }
      if (df.trim() !== '') collected[svc] = df.trim();
    }
    if (Object.keys(collected).length > 0) runImageOverrides = collected;
  }
  return {
    targetId,
    kind: kind as StudioTargetKind,
    event,
    ...(runOptions !== undefined ? { options: runOptions } : {}),
    ...(runCatalogArgs !== undefined ? { catalogArgs: runCatalogArgs } : {}),
    ...(runRawArgs !== undefined ? { rawArgs: runRawArgs } : {}),
    ...(runImageOverride !== undefined ? { imageOverride: runImageOverride } : {}),
    ...(runImageOverrides !== undefined ? { imageOverrides: runImageOverrides } : {}),
  };
}

export function coerceStopRequest(body: unknown): StudioStopRequest {
  if (typeof body !== 'object' || body === null) {
    throw new Error('Request body must be a JSON object.');
  }
  const { targetId } = body as Record<string, unknown>;
  if (typeof targetId !== 'string' || targetId.trim() === '') {
    throw new Error('Request body must include a non-empty "targetId" string.');
  }
  return { targetId };
}

export interface StudioRunRouterDeps {
  dispatcher: Pick<StudioDispatcher, 'run'>;
  serveManager: Pick<StudioServeManager, 'start'>;
  servableEcs: ReadonlySet<string>;
}

export function routeStudioRun(req: StudioRunRequest, deps: StudioRunRouterDeps): Promise<unknown> {
  if (req.kind === 'lambda' || req.kind === 'agentcore') return deps.dispatcher.run(req);
  if (req.kind === 'ecs' && !deps.servableEcs.has(req.targetId)) {
    return Promise.reject(
      new Error(
        `'${req.targetId}' is not a servable ECS service (an ECS task definition runs via run-task, not start-service).`
      )
    );
  }
  return deps.serveManager.start(req);
}

export interface StudioServeRequestPayload {
  targetId: string;
  method: string;
  path?: string;
  headers?: Record<string, string>;
  body?: string;
}

const SERVE_REQUEST_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

export function resolveServeBaseUrl(state: StudioServeState): string | undefined {
  const http = (state.endpoints || []).find((u) => /^https?:/.test(u));
  return http ?? state.hostUrl;
}

export function serveRelayIsCaptured(state: StudioServeState): boolean {
  return (state.endpoints || []).some((u) => /^https?:/.test(u));
}

let serveRelayIdCounter = 0;

export async function relayAndCaptureServeRequest(
  deps: {
    bus: StudioEventBus;
    state: StudioServeState;
    req: StudioServeRequestPayload;
    baseUrl: string;
  },
  relay: typeof relayServeRequest = relayServeRequest,
  clock: () => number = Date.now,
  idFactory: () => string = () => {
    serveRelayIdCounter += 1;
    return `req-${Date.now()}-${serveRelayIdCounter}`;
  }
): Promise<ServeRequestResult> {
  const { bus, state, req, baseUrl } = deps;
  const id = idFactory();
  const startedAt = clock();
  const pathStr = req.path ?? '/';
  const label = `${req.method} ${pathStr.split('?')[0]}`;
  const headers = req.headers ?? {};
  const base = { id, ts: startedAt, target: state.targetId, kind: state.kind, label };

  bus.emit('invocation', { ...base, request: { method: req.method, path: pathStr, headers } });

  const reqShape = { method: req.method, path: pathStr, headers, body: req.body };
  try {
    const result = await relay({
      baseUrl,
      method: req.method,
      ...(req.path !== undefined ? { path: req.path } : {}),
      ...(req.headers !== undefined ? { headers: req.headers } : {}),
      ...(req.body !== undefined ? { body: req.body } : {}),
    });
    bus.emit('invocation', {
      ...base,
      request: reqShape,
      response: { status: result.status, headers: result.headers, body: result.body },
      status: result.status,
      durationMs: result.durationMs,
    });
    return result;
  } catch (err) {
    bus.emit('invocation', {
      ...base,
      request: reqShape,
      response: `relay error: ${err instanceof Error ? err.message : String(err)}`,
      status: 502,
      durationMs: clock() - startedAt,
    });
    throw err;
  }
}

export function coerceServeRequest(body: unknown): StudioServeRequestPayload {
  if (typeof body !== 'object' || body === null) {
    throw new Error('Request body must be a JSON object.');
  }
  const { targetId, method, path, headers, body: reqBody } = body as Record<string, unknown>;
  if (typeof targetId !== 'string' || targetId.trim() === '') {
    throw new Error('Request body must include a non-empty "targetId" string.');
  }
  if (typeof method !== 'string' || !SERVE_REQUEST_METHODS.has(method.toUpperCase())) {
    throw new Error(
      `Request body "method" must be one of: ${[...SERVE_REQUEST_METHODS].join(', ')}.`
    );
  }
  const out: StudioServeRequestPayload = { targetId, method: method.toUpperCase() };
  if (path !== undefined) {
    if (typeof path !== 'string') throw new Error('Request body "path" must be a string.');
    out.path = path;
  }
  if (headers !== undefined) {
    if (typeof headers !== 'object' || headers === null || Array.isArray(headers)) {
      throw new Error('Request body "headers" must be a JSON object of string values.');
    }
    const h: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
      if (typeof v !== 'string') throw new Error(`Request header "${k}" must be a string.`);
      if (k.trim() !== '') h[k] = v;
    }
    out.headers = h;
  }
  if (reqBody !== undefined) {
    if (typeof reqBody !== 'string') throw new Error('Request body "body" must be a string.');
    out.body = reqBody;
  }
  return out;
}

export interface StudioReinvokePayload {
  invocationId: string;
  payload: unknown;
}

export function coerceReinvokeRequest(body: unknown): StudioReinvokePayload {
  if (typeof body !== 'object' || body === null) {
    throw new Error('Request body must be a JSON object.');
  }
  const record = body as Record<string, unknown>;
  const { invocationId } = record;
  if (typeof invocationId !== 'string' || invocationId.trim() === '') {
    throw new Error('Request body must include a non-empty "invocationId" string.');
  }
  if (!('payload' in record)) {
    throw new Error('Request body must include a "payload" (the edited event).');
  }
  return { invocationId, payload: record['payload'] };
}

export interface SessionConfigSnapshot {
  synth: { profile?: string | undefined; region?: string | undefined; app?: string | undefined };
  fromCfnStack?: string | boolean | undefined;
  assumeRole?: string | undefined;
  watch?: boolean | undefined;
}

export interface EditableSessionBindings {
  fromCfnStack?: string | boolean;
  assumeRole?: string;
  watch?: boolean;
}

export function applyConfigPatch(body: unknown, target: EditableSessionBindings): void {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new Error('Request body must be a JSON object.');
  }
  const b = body as Record<string, unknown>;
  if ('fromCfnStack' in b) {
    const v = b['fromCfnStack'];
    if (v === null || v === false || v === '') delete target.fromCfnStack;
    else if (v === true || typeof v === 'string') target.fromCfnStack = v;
    else throw new Error('"fromCfnStack" must be a string, boolean, or null.');
  }
  if ('assumeRole' in b) {
    const v = b['assumeRole'];
    if (v === null || v === '') delete target.assumeRole;
    else if (typeof v === 'string') target.assumeRole = v;
    else throw new Error('"assumeRole" must be a string or null.');
  }
  if ('watch' in b) {
    const v = b['watch'];
    if (v === null || v === false) delete target.watch;
    else if (v === true) target.watch = true;
    else throw new Error('"watch" must be a boolean or null.');
  }
}

export function describeWatchToggle(before: boolean, after: boolean): string | undefined {
  if (before === after) return undefined;
  return after
    ? 'Watch mode: ON — serves started from now on hot-reload on CDK source changes ' +
        '(already-running serves keep their launch setting; restart them to pick it up).'
    : 'Watch mode: OFF — serves started from now on do not hot-reload ' +
        '(already-running serves keep their launch setting; restart them to apply).';
}

export function describeAssumeRoleToggle(
  before: string | undefined,
  after: string | undefined
): string | undefined {
  const b = before ?? '';
  const a = after ?? '';
  if (b === a) return undefined;
  return a === ''
    ? 'Assume-role binding cleared — invokes / serves started from now on use the default ' +
        'credential chain (already-running serves keep their launch setting).'
    : `Assume-role binding set to ${a} — applied to invokes / serves started from now on ` +
        '(already-running serves keep their launch setting).';
}

const DEFAULT_STUDIO_PORT = 9999;

export function parseStudioPort(raw: string): number {
  // Number('') and Number(' ') are 0, which would pass the range check.
  const port = raw.trim() === '' ? NaN : Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`--studio-port must be 0..65535 (got ${raw}).`);
  }
  return port;
}

export function resolveBootAssemblyDir(appCmd: string, output: string): string | undefined {
  const isDir = (p: string): boolean => {
    try {
      return existsSync(p) && statSync(p).isDirectory();
    } catch {
      return false;
    }
  };
  const appPath = resolve(appCmd);
  if (isDir(appPath)) return appPath;
  const outPath = resolve(output);
  if (isDir(outPath)) return outPath;
  return undefined;
}

export function resolveEcsServiceStack(
  targetId: string,
  stacks: StackInfo[]
): StackInfo | undefined {
  return candidateTargetStack(parseEcsTarget(targetId), targetId, stacks);
}

export type LocalStateSourceLikeOptions = {
  fromCfnStack?: string | boolean;
  region?: string;
  profile?: string;
  stackRegion?: string;
  [key: string]: unknown;
};

/**
 * The CFn state provider is bound to a stack at construction (load() ignores its stack-name
 * argument): build one per stack.
 */
export async function prepareEcsImageContexts(args: {
  serviceIds: string[];
  stacks: StackInfo[];
  options: LocalStateSourceLikeOptions;
  logger: ReturnType<typeof getLogger>;
}): Promise<Map<string, EcsImageResolutionContext | undefined>> {
  const { serviceIds, stacks, options, logger } = args;
  const contextByStack = new Map<string, EcsImageResolutionContext | undefined>();
  if (!isCfnFlagPresent(options)) return contextByStack;

  const owningStacks: StackInfo[] = [];
  const seen = new Set<string>();
  for (const id of serviceIds) {
    let stack: StackInfo | undefined;
    try {
      stack = resolveEcsServiceStack(id, stacks);
    } catch {
      continue;
    }
    if (stack && !seen.has(stack.stackName)) {
      seen.add(stack.stackName);
      owningStacks.push(stack);
    }
  }
  rejectExplicitCfnStackWithMultipleStacks(options, new Set(owningStacks.map(rootStackName)).size);

  for (const stack of owningStacks) {
    const stateProvider = createLocalStateProvider(
      options,
      stack.stackName,
      await resolveCfnFallbackRegion(options, stack.region),
      undefined,
      { workload: UNNAMED_WORKLOAD }
    );
    try {
      const ctx = await buildEcsImageResolutionContext(
        stack,
        stateProvider,
        options as unknown as Parameters<typeof buildEcsImageResolutionContext>[2]
      );
      contextByStack.set(stack.stackName, ctx);
    } catch (err) {
      // This warn reaches the log ring studio serves over HTTP, and a CredentialsProviderError can
      // land here.
      logger.warn(
        `studio: could not build deployed-state image context for stack ${displayStackName(stack.stackName)}; ` +
          `ECS services in it resolve against the synthed template only. ${describeAwsFailureForWarn(
            err,
            'deployed-state image context (CloudFormation + SSM)'
          )}`
      );
      contextByStack.set(stack.stackName, undefined);
    } finally {
      stateProvider?.dispose();
    }
  }
  return contextByStack;
}

export function makePinClassifier(args: {
  stacks: StackInfo[];
  contextByStack: Map<string, EcsImageResolutionContext | undefined>;
  logger: ReturnType<typeof getLogger>;
  stateBound?: boolean;
  onUnresolved?: (id: string) => void;
}): (id: string) => boolean {
  const { stacks, contextByStack, logger, stateBound, onUnresolved } = args;
  return (id: string): boolean => {
    try {
      const stack = resolveEcsServiceStack(id, stacks);
      const context = stack ? contextByStack.get(stack.stackName) : undefined;
      return !isLocalCdkAssetImage(resolveEcsServiceTarget(id, stacks, context));
    } catch (err) {
      logger.warn(
        `studio: could not classify image-pin status for ECS service ${displayStackName(id)}; leaving it unmarked ` +
          `(the image-override picker will not be offered).${pinClassifyStateHint(stateBound)} ${
            err instanceof Error ? err.message : String(err)
          }`
      );
      if (stateBound === false) onUnresolved?.(id);
      return false;
    }
  };
}

function pinClassifyStateHint(stateBound: boolean | undefined): string {
  if (stateBound !== false) return '';
  return (
    ' If this image is pinned to a deployed registry (e.g.' +
    ' ContainerImage.fromEcrRepository), set --from-cfn-stack in the Session bar so studio can' +
    ' resolve it and offer the image-override picker.'
  );
}

export function makeTaskPinClassifier(args: {
  stacks: StackInfo[];
  contextByStack: Map<string, EcsImageResolutionContext | undefined>;
  logger: ReturnType<typeof getLogger>;
  stateBound?: boolean;
  onUnresolved?: (id: string) => void;
}): (id: string) => boolean {
  const { stacks, contextByStack, logger, stateBound, onUnresolved } = args;
  return (id: string): boolean => {
    try {
      const stack = resolveEcsServiceStack(id, stacks);
      const context = stack ? contextByStack.get(stack.stackName) : undefined;
      const task = resolveEcsTaskTarget(id, stacks, context);
      const representative = task.containers.find((c) => c.essential) ?? task.containers[0];
      return representative !== undefined && representative.image.kind !== 'cdk-asset';
    } catch (err) {
      logger.warn(
        `studio: could not classify image-pin status for ECS task definition ${displayStackName(id)}; leaving it ` +
          `unmarked (the image-override picker will not be offered).${pinClassifyStateHint(
            stateBound
          )} ${err instanceof Error ? err.message : String(err)}`
      );
      if (stateBound === false) onUnresolved?.(id);
      return false;
    }
  };
}

export function makeAlbBackingPinnedResolver(args: {
  stacks: StackInfo[];
  pinnedEcsByQualifiedId: Map<string, string>;
  logger: ReturnType<typeof getLogger>;
}): (albEntry: { id: string; qualifiedId: string }) => { id: string; label: string }[] {
  const { stacks, pinnedEcsByQualifiedId, logger } = args;
  return (albEntry) => {
    if (pinnedEcsByQualifiedId.size === 0) return [];
    try {
      const { stack, albLogicalId } = resolveAlbTarget(albEntry.id, stacks);
      const resolution = resolveAlbFrontDoor(stack, albLogicalId);
      const serviceQualifiedIds = new Set<string>();
      for (const listener of resolution.listeners) {
        const actions = [
          ...(listener.defaultAction ? [listener.defaultAction] : []),
          ...listener.rules.map((r) => r.action),
        ];
        for (const action of actions) {
          if (action.kind !== 'forward') continue;
          for (const t of action.targets) {
            if (t.kind === 'ecs') {
              serviceQualifiedIds.add(`${stack.stackName}:${t.serviceLogicalId}`);
            }
          }
        }
      }
      const out: { id: string; label: string }[] = [];
      for (const qid of serviceQualifiedIds) {
        const label = pinnedEcsByQualifiedId.get(qid);
        if (label !== undefined) out.push({ id: qid, label });
      }
      return out;
    } catch (err) {
      logger.warn(
        `studio: could not resolve ALB ${displayStackName(albEntry.id)} backing services for the image-override ` +
          `picker; the alb composer will not offer one. ${
            err instanceof Error ? err.message : String(err)
          }`
      );
      return [];
    }
  };
}

export async function classifyStudioTargets(args: {
  baseGroups: StudioTargetGroup[];
  stacks: StackInfo[];
  servableEcs: ReadonlySet<string>;
  options: LocalStateSourceLikeOptions;
  fromCfnStack: string | boolean | undefined;
  logger: ReturnType<typeof getLogger>;
}): Promise<{ groups: StudioTargetGroup[]; dockerfiles: string[] }> {
  const { baseGroups, stacks, servableEcs, options, fromCfnStack, logger } = args;
  const groups = structuredClone(baseGroups) as StudioTargetGroup[];
  const classifyOptions = { ...options, fromCfnStack } as LocalStateSourceLikeOptions;
  const taskDefIds = (baseGroups.find((g) => g.kind === 'ecs-task')?.entries ?? []).map(
    (e) => e.id
  );
  const contextByStack = await prepareEcsImageContexts({
    serviceIds: [...servableEcs, ...taskDefIds],
    stacks,
    options: classifyOptions,
    logger,
  });
  const stateBound = isCfnFlagPresent(classifyOptions);
  const unresolvedPinIds = new Set<string>();
  const onUnresolved = (id: string): void => {
    unresolvedPinIds.add(id);
  };
  const anyPinned = annotatePinnedEcsTargets(
    groups,
    makePinClassifier({ stacks, contextByStack, logger, stateBound, onUnresolved })
  );
  const anyTaskPinned = annotateEcsTaskPinnedTargets(
    groups,
    makeTaskPinClassifier({ stacks, contextByStack, logger, stateBound, onUnresolved })
  );
  if (unresolvedPinIds.size > 0) {
    for (const g of groups) {
      if (g.kind !== 'ecs' && g.kind !== 'ecs-task') continue;
      for (const e of g.entries) {
        if (!e.pinned && unresolvedPinIds.has(e.id)) e.pinUnresolved = true;
      }
    }
  }
  const pinnedEcsByQualifiedId = new Map<string, string>();
  for (const g of groups) {
    if (g.kind !== 'ecs') continue;
    for (const e of g.entries) {
      if (e.pinned) pinnedEcsByQualifiedId.set(e.qualifiedId, e.id);
    }
  }
  const anyAlbBackingPinned = annotateAlbPinnedBackingServices(
    groups,
    makeAlbBackingPinnedResolver({ stacks, pinnedEcsByQualifiedId, logger })
  );
  const dockerfiles =
    anyPinned || anyTaskPinned || anyAlbBackingPinned ? discoverDockerfiles(process.cwd()) : [];
  return { groups, dockerfiles };
}

export async function reclassifyTargetsOnBindingChange(args: {
  before: string | boolean | undefined;
  after: string | boolean | undefined;
  classify: (
    fromCfnStack: string | boolean | undefined
  ) => Promise<{ groups: StudioTargetGroup[]; dockerfiles: string[] }>;
  applyTargets: (groups: StudioTargetGroup[], dockerfiles: string[]) => void;
  tokenRef: { current: number };
  logger: ReturnType<typeof getLogger>;
}): Promise<void> {
  const { before, after, classify, applyTargets, tokenRef, logger } = args;
  if (after === before) return;
  logger.info('--from-cfn-stack binding changed; re-classifying targets...');
  const myToken = ++tokenRef.current;
  try {
    const { groups, dockerfiles } = await classify(after);
    if (myToken === tokenRef.current) applyTargets(groups, dockerfiles);
  } catch (err) {
    logger.warn(
      'studio: could not re-classify targets after a --from-cfn-stack change; the target ' +
        `list keeps its previous pins (restart studio to retry). ${
          err instanceof Error ? err.message : String(err)
        }`
    );
  }
}

interface LocalStudioOptions {
  app?: string;
  output: string;
  verbose: boolean;
  profile?: string;
  roleArn?: string;
  context?: string[];
  region?: string;
  studioPort: string;
  open: boolean;
  fromCfnStack?: string | boolean;
  assumeRole?: string;
  awsEmulator?: string | boolean;
  caBundle?: string;
  stack?: string[];
  watch?: boolean;
  includeCustomResources?: boolean;
  [key: string]: unknown;
}

export interface CreateLocalStudioCommandOptions {
  embedConfig?: CdkLocalEmbedConfig;
}

export function studioEndpointChildConfig(
  wiring: Pick<WorkloadAwsWiring, 'mode' | 'emulatorEndpoint'>,
  caBundle: string | undefined
): { awsEmulator?: string; caBundle?: string } {
  const url = wiring.mode === 'emulator' ? wiring.emulatorEndpoint?.url : undefined;
  return {
    ...(url ? { awsEmulator: url } : {}),
    ...(caBundle
      ? {
          caBundle: resolve(
            caBundle.startsWith('~/') ? join(homedir(), caBundle.slice(2)) : caBundle
          ),
        }
      : {}),
  };
}

async function localStudioCommand(options: LocalStudioOptions): Promise<void> {
  const logger = getLogger();
  if (options.verbose) logger.setLevel('debug');

  const port = parseStudioPort(options.studioPort);

  const wiring = await activateWorkloadAwsWiring(options);
  const endpointChildConfig = studioEndpointChildConfig(wiring, options.caBundle);

  await applyRoleArnIfSet({
    roleArn: options.roleArn,
    region: undefined,
    profile: options.profile,
  });

  const appCmd = resolveApp(options.app);
  if (!appCmd) {
    throw new Error(
      `No CDK app specified. Pass --app, set ${getEmbedConfig().envPrefix}_APP, or add "app" to cdk.json.`
    );
  }

  logger.info('Synthesizing CDK app...');
  const synthesizer = withNestedStacks(new Synthesizer());
  const context = parseContextOptions(options.context);
  const synthOpts: SynthesisOptions = {
    app: appCmd,
    output: options.output,
    ...(options.profile && { profile: options.profile }),
    ...(Object.keys(context).length > 0 && { context }),
  };
  const { stacks } = await synthesizer.synthesize(synthOpts);

  const assemblyDir = resolveBootAssemblyDir(appCmd, options.output);

  const listing = listTargets(stacks);
  const stackFiltered = filterStudioTargetGroups(toStudioTargetGroups(listing), options.stack);
  const lambdasBefore = stackFiltered.find((g) => g.kind === 'lambda')?.entries.length ?? 0;
  const targetGroups = filterStudioCustomResources(stackFiltered, {
    include: options.includeCustomResources === true,
  });
  if (!options.includeCustomResources) {
    const lambdasAfter = targetGroups.find((g) => g.kind === 'lambda')?.entries.length ?? 0;
    const hidden = lambdasBefore - lambdasAfter;
    if (hidden > 0) {
      logger.info(
        `Hid ${hidden} CDK custom-resource / provider Lambda(s); pass --include-custom-resources to show them.`
      );
    }
  }
  if (options.stack && options.stack.length > 0) {
    const shown = targetGroups.reduce((n, g) => n + g.entries.length, 0);
    if (shown === 0) {
      logger.warn(`--stack ${options.stack.join(' ')} matched no targets; the UI list is empty.`);
    } else {
      logger.info(
        `--stack filter: showing ${shown} target(s) matching ${options.stack.join(' ')}.`
      );
    }
  }
  const appLabel = stacks.map((s) => s.stackName).join(', ') || appCmd;

  const servableEcs = new Set(
    targetGroups
      .filter((g) => g.kind === 'ecs')
      .flatMap((g) => g.entries.filter((e) => e.servable).map((e) => e.id))
  );

  const baseTargetGroups = targetGroups;
  const classifyTargets = (
    fromCfnStack: string | boolean | undefined
  ): Promise<{ groups: StudioTargetGroup[]; dockerfiles: string[] }> =>
    classifyStudioTargets({
      baseGroups: baseTargetGroups,
      stacks,
      servableEcs,
      options,
      fromCfnStack,
      logger,
    });

  const { groups: initialGroups, dockerfiles: initialDockerfiles } = await classifyTargets(
    options.fromCfnStack
  );

  const bus = new StudioEventBus();
  const cliEntry = process.argv[1] ?? '';
  // Shared by reference with the dispatcher and serve manager, which read it per run: mutate in
  // place.
  const childConfig: {
    cliEntry: string;
    bus: StudioEventBus;
    cwd: string;
    app?: string;
    assemblyDir?: string;
    profile?: string;
    region?: string;
    context?: Record<string, string>;
    fromCfnStack?: string | boolean;
    assumeRole?: string;
    awsEmulator?: string;
    caBundle?: string;
    watch?: boolean;
    studioHost: string;
  } = {
    cliEntry,
    bus,
    // The serve manager signs for a SigV4-gated child only while the studio server binds loopback.
    studioHost: STUDIO_HOST,
    cwd: process.cwd(),
    ...(appCmd ? { app: appCmd } : {}),
    ...(assemblyDir ? { assemblyDir } : {}),
    ...(options.profile ? { profile: options.profile } : {}),
    ...(options.region ? { region: options.region } : {}),
    ...(Object.keys(context).length > 0 ? { context } : {}),
    ...(options.fromCfnStack !== undefined ? { fromCfnStack: options.fromCfnStack } : {}),
    ...(options.assumeRole ? { assumeRole: options.assumeRole } : {}),
    ...endpointChildConfig,
    ...(options.watch ? { watch: true } : {}),
  };
  const dispatcher = createStudioDispatcher(childConfig);
  const serveManager = createStudioServeManager(childConfig);

  const sessionConfigSnapshot = (): SessionConfigSnapshot => ({
    synth: { profile: childConfig.profile, region: childConfig.region, app: childConfig.app },
    fromCfnStack: childConfig.fromCfnStack,
    assumeRole: childConfig.assumeRole,
    watch: childConfig.watch,
  });
  const store = createStudioStore(bus);

  let serverRef: RunningStudioServer | undefined;
  const reclassifyToken = { current: 0 };

  const server = await startStudioServer({
    host: STUDIO_HOST,
    port,
    bus,
    targetGroups: initialGroups,
    dockerfiles: initialDockerfiles,
    appLabel,
    cliName: getEmbedConfig().cliName,
    store,
    onRun: (body) =>
      routeStudioRun(coerceRunRequest(body), { dispatcher, serveManager, servableEcs }),
    onStop: async (body) => {
      const req = coerceStopRequest(body);
      await serveManager.stop(req);
      return { stopped: req.targetId };
    },
    onServeRequest: async (body) => {
      const req = coerceServeRequest(body);
      const state = serveManager.list().find((s) => s.targetId === req.targetId);
      if (!state || state.status !== 'running') {
        throw new Error(`'${req.targetId}' is not a running serve target.`);
      }
      const baseUrl = resolveServeBaseUrl(state);
      if (!baseUrl) {
        throw new Error(
          `'${req.targetId}' has no reachable HTTP endpoint (an ecs service needs --host-port).`
        );
      }
      if (serveRelayIsCaptured(state)) {
        return relayServeRequest({
          baseUrl,
          method: req.method,
          ...(req.path !== undefined ? { path: req.path } : {}),
          ...(req.headers !== undefined ? { headers: req.headers } : {}),
          ...(req.body !== undefined ? { body: req.body } : {}),
        });
      }
      return relayAndCaptureServeRequest({ bus, state, req, baseUrl });
    },
    onReinvoke: (body) => {
      const { invocationId, payload } = coerceReinvokeRequest(body);
      return reinvoke({ invocationId, payload }, { store, dispatcher });
    },
    getRunning: () => ({ running: serveManager.list() }),
    getConfig: () => sessionConfigSnapshot(),
    patchConfig: async (body) => {
      const beforeFromCfn = childConfig.fromCfnStack;
      const beforeWatch = childConfig.watch === true;
      const beforeAssumeRole = childConfig.assumeRole;
      applyConfigPatch(body, childConfig);
      const watchLog = describeWatchToggle(beforeWatch, childConfig.watch === true);
      if (watchLog) logger.info(watchLog);
      const assumeRoleLog = describeAssumeRoleToggle(beforeAssumeRole, childConfig.assumeRole);
      if (assumeRoleLog) logger.info(assumeRoleLog);
      await reclassifyTargetsOnBindingChange({
        before: beforeFromCfn,
        after: childConfig.fromCfnStack,
        classify: classifyTargets,
        applyTargets: (groups, dockerfiles) => serverRef?.setTargets(groups, dockerfiles),
        tokenRef: reclassifyToken,
        logger,
      });
      return sessionConfigSnapshot();
    },
  });
  serverRef = server;

  const cliName = getEmbedConfig().cliName;
  logger.info(`${cliName} studio is running at ${server.url}`);
  if (childConfig.watch) {
    logger.info('Watch mode: ON — serves started from the UI hot-reload on CDK source changes.');
  }
  logger.info('Press Ctrl-C to stop.');

  if (options.open && process.stdout.isTTY) {
    openBrowser(server.url);
  }

  // Install only after the server is listening, so startup and bind errors still propagate.
  const uninstallGuard = installStudioResilienceGuard(logger);
  try {
    await blockUntilShutdown(server, serveManager, store, cliName);
  } finally {
    uninstallGuard();
  }
}

export function installStudioResilienceGuard(logger: ReturnType<typeof getLogger>): () => void {
  const describe = (e: unknown): string => (e instanceof Error ? e.stack || e.message : String(e));
  const onUncaught = (err: unknown): void => {
    logger.warn(`studio caught an unexpected error and is continuing: ${describe(err)}`);
  };
  const onRejection = (reason: unknown): void => {
    logger.warn(
      `studio caught an unhandled promise rejection and is continuing: ${describe(reason)}`
    );
  };
  process.on('uncaughtException', onUncaught);
  process.on('unhandledRejection', onRejection);
  return (): void => {
    process.off('uncaughtException', onUncaught);
    process.off('unhandledRejection', onRejection);
  };
}

function openBrowser(url: string): void {
  const cmd =
    process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
  try {
    const child = spawn(cmd, [url], {
      stdio: 'ignore',
      detached: true,
      shell: process.platform === 'win32',
    });
    child.on('error', () => undefined);
    child.unref();
  } catch {
    // Opening the browser is a convenience; ignore any failure.
  }
}

/**
 * Stop serve children BEFORE closing the server, so their RIE containers are torn down, not
 * orphaned.
 */
function blockUntilShutdown(
  server: RunningStudioServer,
  serveManager: StudioServeManager,
  store: StudioStore,
  cliName: string
): Promise<void> {
  return new Promise<void>((resolveShutdown) => {
    let shuttingDown = false;
    const shutdown = (signal: StopSignal): void => {
      if (shuttingDown) return;
      shuttingDown = true;
      // Not process.exit: a host CLI may embed studio in a longer-lived process.
      process.exitCode = signalExitCode(signal);
      getLogger().info(`Received ${signal}; stopping ${cliName} studio...`);
      store.dispose();
      void serveManager
        .stopAll()
        .catch((err: unknown) => getLogger().warn(`Error stopping serve targets: ${String(err)}`))
        .then(() => server.close())
        .catch((err: unknown) => getLogger().warn(`Error stopping studio server: ${String(err)}`))
        .finally(() => resolveShutdown());
    };
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
  });
}

export function createLocalStudioCommand(opts: CreateLocalStudioCommandOptions = {}): Command {
  setEmbedConfig(opts.embedConfig);
  const cmd = new Command('studio')
    .description(
      "Open the local studio: a web console that lists the synthesized CDK app's runnable " +
        'targets and lets you invoke / serve them from the browser while watching all activity ' +
        'in one timeline. The interactive counterpart to the headless invoke / start-* commands.'
    )
    .action(
      withErrorHandling(async (options: LocalStudioOptions) => {
        await localStudioCommand(options);
      })
    );

  addStudioSpecificOptions(cmd);
  [...commonOptions(), ...appOptions(), ...contextOptions].forEach((opt) => cmd.addOption(opt));
  cmd.addOption(regionOption);
  return cmd;
}

export function addStudioSpecificOptions(cmd: Command): Command {
  cmd.addOption(
    new Option(
      '--studio-port <port>',
      'Preferred port for the studio web server (bumps to the next free port on collision)'
    ).default(String(DEFAULT_STUDIO_PORT))
  );
  cmd.addOption(
    new Option('--no-open', 'Do not auto-open the browser when studio starts (TTY only)')
  );
  cmd.addOption(
    new Option(
      '--from-cfn-stack [cfn-stack-name]',
      'Bind the whole studio session to a deployed CloudFormation stack: every invoke / serve ' +
        'started from the UI runs against the deployed stack real ARNs / Secret values. Bare flag ' +
        'auto-resolves a single-stack app; pass a name to pick the stack. Forwarded to each child command.'
    )
  );
  cmd.addOption(
    new Option(
      '--assume-role <arn>',
      'IAM role ARN to assume for every invoke / serve started from the UI (temp credentials ' +
        'forwarded into the containers). Forwarded to each child command.'
    )
  );
  addAwsEndpointOptions(cmd);
  cmd.addOption(
    new Option(
      '--stack <glob>',
      'Filter the DISPLAYED targets by stack glob (e.g. "dev/*"); a target id is ' +
        '"Stack/Construct". Display-only — does NOT scope synth (the whole app is still ' +
        "synthesized; gate synth with the app's own -c context or a committed cdk.context.json). " +
        'Repeat the flag for several globs (--stack "dev/*" --stack "qa/*"); a target matching ANY glob ' +
        'is shown.'
    ).argParser(collectRepeated)
  );
  cmd.addOption(
    new Option(
      '--watch',
      'Spawn serves started from the UI (start-api / start-alb / start-service) with --watch, so ' +
        'they re-synth + rolling-reload on CDK source changes. Toggleable from the Session bar. No ' +
        'effect on single-shot invokes (each invoke re-synths anyway); the target list is not ' +
        're-synthed (restart studio to pick up newly-added resources).'
    )
  );
  cmd.addOption(
    new Option(
      '--include-custom-resources',
      'Show CDK custom-resource / provider-framework Lambdas in the target list (provider ' +
        'framework onEvent/onTimeout/isComplete handlers, log-retention, bucket-notifications, ' +
        'AwsCustomResource, BucketDeployment, etc.). Hidden by default so the list shows only ' +
        'your own functions.'
    )
  );
  return cmd;
}

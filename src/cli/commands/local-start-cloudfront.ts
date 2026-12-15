import { Command, Option } from 'commander';
import {
  addAwsEndpointOptions,
  collectRepeated,
  emulateRoleViaOption,
  warnIfEmulateRoleViaUnused,
} from '../options.js';
import { activateWorkloadAwsWiring } from '../../local/workload-aws-wiring.js';
import {
  getEmbedConfig,
  setEmbedConfig,
  type CdkLocalEmbedConfig,
} from '../../local/embed-config.js';
import {
  resolveCloudFrontDistribution,
  type ResolvedDistribution,
} from '../../local/cloudfront-resolver.js';
import {
  startCloudFrontServer,
  type StartedCloudFrontServer,
  type LambdaUrlInvokerMap,
} from '../../local/cloudfront-server.js';
import { createS3OriginReader, type S3OriginReader } from '../../local/cloudfront-s3-origin.js';
import { resolveDeployedOriginBucket } from '../../local/cloudfront-distribution-config.js';
import {
  createFrontDoorLambdaRunner,
  type FrontDoorLambdaRunner,
} from '../../local/front-door-lambda-runner.js';
import {
  resolveLambdaContainerEnv,
  type LambdaContainerEnvOptions,
  type ResolvedProfileCredentials,
} from './local-invoke.js';
import {
  activeStateSourceFlag,
  createLocalStateProvider,
  hostStateSourceFields,
  isStateSourceActive,
  resolveCfnFallbackRegion,
  stateSourceFlagNames,
  type LocalStateSourceOptions,
  type ExtraStateProviders,
} from './local-state-source.js';
import {
  resolveKvsModulesForDistribution,
  idFromArn,
  type DeployedKvsRef,
  type ResolveKvsModulesOptions,
} from '../../local/cloudfront-kvs-binding.js';
import { resolveDeployedKvsArnByName } from '../../local/cloudfront-kvs-client.js';
import { resolveProfileCredentials } from '../../utils/profile-resolver.js';
import { resolveLambdaTarget } from '../../local/lambda-resolver.js';
import { createFileWatcher, type FileWatcher } from '../../local/file-watcher.js';
import {
  createShutdownSignalHandler,
  signalExitCode,
  type StopSignal,
} from '../../utils/shutdown-signal.js';
import { createReloadQueue, stopWatchReloads, type ReloadQueue } from '../../local/reload-queue.js';
import {
  resolveFrontDoorTlsMaterials,
  type FrontDoorTlsMaterials,
} from '../../local/front-door-tls.js';
import { parseEcsTarget, type ParsedEcsTarget } from '../../local/ecs-task-resolver.js';
import { listTargets } from '../../local/target-lister.js';
import { resolveSingleTarget } from '../../local/target-picker.js';
import { buildCdkPathIndex, readCdkPath, resolveCdkPathToLogicalIds } from '../cdk-path.js';
import { describeStacks, selectTargetStack } from '../stack-matcher.js';
import { resolveApp, resolveWatchConfig } from '../config-loader.js';
import {
  appOptions,
  commonOptions,
  contextOptions,
  parseContextOptions,
  regionOption,
} from '../options.js';
import { CdkLocalError, withErrorHandling } from '../../utils/error-handler.js';
import { applyRoleArnIfSet } from '../../utils/role-arn.js';
import { getLogger } from '../../utils/logger.js';
import { displayIdent, displayStackName } from '../../utils/ident-display.js';
import { displayUntrustedValue } from '../../utils/assembly-path.js';
import {
  Synthesizer,
  type CdkAppSynthesizer,
  type SynthesisOptions,
} from '../../synthesis/synthesizer.js';
import { topLevelStacks, withNestedStacks } from '../../synthesis/nested-stacks.js';
import type { StackInfo } from '../../synthesis/assembly-reader.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import { CLOUDFRONT_DISTRIBUTION_TYPE } from '../../local/cloudfront-resolver.js';
import { createWatchPredicates } from './local-start-api.js';
import { ensureDockerAvailable } from '../../local/docker-runner.js';
import { resolveWebFunctionTarget } from '../../local/web-function-resolver.js';
import { webFunctionFidelityWarnings } from '../../local/web-function-service-config.js';
import type { WebFunctionOriginTarget } from '../../local/cloudfront-web-function-origin.js';
import { WebFunctionServe, prepareWebFunctionServe } from './web-function-serve.js';

/** Error thrown by `cdkl start-cloudfront` for target / option problems. */
export class LocalStartCloudFrontError extends CdkLocalError {
  constructor(message: string, cause?: Error) {
    super(message, 'LOCAL_START_CLOUDFRONT_ERROR', cause);
  }
}

interface LocalStartCloudFrontOptions {
  app?: string;
  output: string;
  verbose: boolean;
  region?: string;
  profile?: string;
  roleArn?: string;
  context?: string[];
  /** Bind port (default 0 = auto-allocate). */
  port: string;
  /** Bind host (default 127.0.0.1). */
  host: string;
  /** Repeatable `--origin <id>=<dir>` override. */
  origin?: string[];
  /** Repeatable `--kvs-file <kvsLogicalId>=<file.json>` local KeyValueStore map. */
  kvsFile?: string[];
  /**
   * `--cache-origin` — keep a deployed-S3 origin's fetched objects in memory
   * for the session (a read-through cache) instead of re-`GetObject`-ing on
   * every request (issue #405 follow-up). Cleared on each `--watch` reload.
   */
  cacheOrigin?: boolean;
  /** Opt-in to real TLS termination. */
  tls?: boolean;
  tlsCert?: string;
  tlsKey?: string;
  /** Hot-reload on CDK source changes. */
  watch: boolean;
  /**
   * Commander resolves `--no-pull` to `pull = false` (default `true`); when
   * false, skip `docker pull` for a Lambda Function URL origin's base image.
   */
  pull?: boolean;
  /**
   * `--from-cfn-stack [name]` — bind a Lambda Function URL origin's backing
   * Lambda to a deployed CloudFormation stack so its intrinsic env vars
   * resolve to deployed physical IDs (issue #380). Off for a pure-S3
   * distribution (no AWS call).
   */
  fromCfnStack?: string | boolean;
  /** `--stack-region <region>` — CFn client region for `--from-cfn-stack`. */
  stackRegion?: string;
  /**
   * `--assume-role [arn]` — assume the Function URL origin Lambda's deployed
   * execution role and inject the STS creds into its container.
   */
  assumeRole?: string | boolean;
  /**
   * `--emulate-role-via <arn>`: when the role flag's AssumeRole is refused with
   * AccessDenied, emulate the role's permissions by assuming THIS role with the
   * execution role's policies as session policies (go-to-k/cdk-local#929).
   */
  emulateRoleVia?: string;
  /**
   * `--env-vars <file>` — SAM-shape env overrides for the Lambda Function URL
   * and Web Function endpoint origins' containers (go-to-k/cdk-local#863).
   */
  envVars?: string;
}

/** Factory options for {@link createLocalStartCloudFrontCommand}. */
export interface CreateLocalStartCloudFrontCommandOptions {
  /** Embed-time branding overrides for a host wrapping this factory. */
  embedConfig?: CdkLocalEmbedConfig;
  /** Synthesizes the CDK app in place of the built-in toolkit-lib one. */
  synthesizer?: CdkAppSynthesizer;
  /**
   * Additional state-source factories a host CLI can inject so its own
   * `--from-state`-style source is picked up by the deployed-state resolution
   * paths (the KVS resolver, the deployed-S3 origin resolver, and the Function
   * URL origin / Lambda@Edge container env). Absent =>
   * cdk-local's built-in `--from-cfn-stack` only.
   */
  extraStateProviders?: ExtraStateProviders;
}

/**
 * Parse the repeatable `--origin <originId>=<dir>` overrides into a map. Each
 * value points one of the distribution's origins at a local directory — the
 * escape hatch for when cdk-local cannot resolve the BucketDeployment source
 * automatically (content uploaded out of band, or a non-CDK bucket).
 */
export function parseOriginOverrides(values: string[] | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of values ?? []) {
    const eq = raw.indexOf('=');
    if (eq <= 0 || eq === raw.length - 1) {
      throw new LocalStartCloudFrontError(
        `Invalid --origin '${raw}'. Expected <originId>=<dir> (e.g. MyOrigin=./site).`
      );
    }
    out.set(raw.slice(0, eq).trim(), raw.slice(eq + 1).trim());
  }
  return out;
}

/**
 * Parse the repeatable `--kvs-file <key>=<file.json>` overrides into a
 * map. Each entry backs a CloudFront Function's `cf.kvs()` reads with a local
 * JSON map instead of the deployed store — the AWS-free escape hatch for KVS,
 * symmetric with `--origin <id>=<dir>`. The key is a KeyValueStore handle —
 * its `AWS::CloudFront::KeyValueStore` resource logical id, its construct path,
 * or its bare construct id — resolved to a logical id by
 * {@link normalizeKvsFileKeys} once the template is known.
 */
export function parseKvsFileOverrides(values: string[] | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of values ?? []) {
    const eq = raw.indexOf('=');
    if (eq <= 0 || eq === raw.length - 1) {
      throw new LocalStartCloudFrontError(
        `Invalid --kvs-file '${raw}'. Expected <key>=<file.json> (e.g. RoutesKvs=./kvs.json).`
      );
    }
    out.set(raw.slice(0, eq).trim(), raw.slice(eq + 1).trim());
  }
  return out;
}

/** A KeyValueStore resource identity, indexed for `--kvs-file` key matching. */
interface KvsStoreIdentity {
  logicalId: string;
  /** The L1 `aws:cdk:path`, e.g. `App/RoutesKvs/Resource` (absent if unsynthed). */
  cdkPath?: string;
  /** The construct path the user thinks in, e.g. `App/RoutesKvs` (no `/Resource`). */
  constructPath?: string;
  /** The bare construct id, the last `constructPath` segment, e.g. `RoutesKvs`. */
  constructId?: string;
}

/** Index every `AWS::CloudFront::KeyValueStore` in a template for key matching. */
function collectKvsStoreIdentities(template: CloudFormationTemplate): KvsStoreIdentity[] {
  const out: KvsStoreIdentity[] = [];
  for (const [logicalId, resource] of Object.entries(template.Resources ?? {})) {
    if (resource.Type !== 'AWS::CloudFront::KeyValueStore') continue;
    const cdkPath = readCdkPath(resource) || undefined;
    // CDK synthesizes the L1 path as `<...>/<construct>/Resource`; strip the
    // trailing `/Resource` so the construct path is what the user wrote in CDK.
    const constructPath = cdkPath?.endsWith('/Resource')
      ? cdkPath.slice(0, -'/Resource'.length)
      : cdkPath;
    const constructId = constructPath?.split('/').pop();
    out.push({
      logicalId,
      ...(cdkPath !== undefined && { cdkPath }),
      ...(constructPath !== undefined && { constructPath }),
      ...(constructId !== undefined && constructId !== '' && { constructId }),
    });
  }
  return out;
}

/**
 * Resolve the `--kvs-file` keys (a logical id, a construct path, or a bare
 * construct id) to `AWS::CloudFront::KeyValueStore` resource logical ids, so the
 * binding layer — which matches strictly by logical id — finds them. Mirrors the
 * construct-path ergonomics the `start-cloudfront` target argument already has,
 * removing the need to synth + grep the template for the hash-suffixed logical
 * id (issue #465).
 *
 * Match priority per key: exact logical id, then exact construct path (the
 * `aws:cdk:path` with or without the synthesized `/Resource` leaf), then bare
 * construct id. A key matching no store, or a bare id matching more than one,
 * throws a {@link LocalStartCloudFrontError} listing the candidates.
 */
export function normalizeKvsFileKeys(
  kvsFiles: Map<string, string>,
  template: CloudFormationTemplate
): Map<string, string> {
  if (kvsFiles.size === 0) return kvsFiles;
  const stores = collectKvsStoreIdentities(template);
  const candidates = (): string =>
    stores
      .map((s) =>
        s.constructPath
          ? `${displayIdent(s.logicalId, { listMember: true })} (${displayStackName(s.constructPath)})`
          : displayIdent(s.logicalId, { listMember: true })
      )
      .join(', ') || '(none in this distribution)';

  const out = new Map<string, string>();
  for (const [key, filePath] of kvsFiles) {
    // Priority order: exact logical id -> exact construct path -> bare id.
    const tiers: KvsStoreIdentity[][] = [
      stores.filter((s) => s.logicalId === key),
      stores.filter((s) => s.constructPath === key || s.cdkPath === key),
      stores.filter((s) => s.constructId === key),
    ];
    const matched = tiers.find((t) => t.length > 0) ?? [];
    if (matched.length === 0) {
      throw new LocalStartCloudFrontError(
        `--kvs-file key '${key}' matched no AWS::CloudFront::KeyValueStore in the distribution. ` +
          `Pass a store's logical id, construct path, or bare construct id. Candidates: ${candidates()}.`
      );
    }
    if (matched.length > 1) {
      throw new LocalStartCloudFrontError(
        `--kvs-file key '${key}' is ambiguous — it matched ${matched.length} KeyValueStores ` +
          `(${matched.map((s) => displayIdent(s.logicalId, { listMember: true })).join(', ')}). Use the logical id or full construct path.`
      );
    }
    out.set(matched[0]!.logicalId, filePath);
  }
  return out;
}

/**
 * Resolve + attach the `cf` KeyValueStore module to every KVS-reading
 * CloudFront Function in the distribution (run after each synth, initial +
 * `--watch` reload). A `--kvs-file` map wins; otherwise `--from-cfn-stack`
 * resolves the deployed store's ARN from state and `cf.kvs().get()` reads it
 * via the `GetKey` API. Unresolved associations log an actionable WARN (the
 * runtime then fails the read with the same guidance).
 */
export async function attachKvsModules(
  distribution: ResolvedDistribution,
  stacks: StackInfo[],
  options: LocalStartCloudFrontOptions,
  profileCredentials: ResolvedProfileCredentials | undefined,
  logger: ReturnType<typeof getLogger>,
  extraStateProviders: ExtraStateProviders | undefined
): Promise<void> {
  const stack = stacks.find((s) => s.stackName === distribution.stackName);
  const synthRegion = stack?.region;
  // Accept a logical id, construct path, or bare construct id for the --kvs-file
  // key; normalize to the logical id the binding layer matches on (issue #465).
  const kvsFiles = stack
    ? normalizeKvsFileKeys(parseKvsFileOverrides(options.kvsFile), stack.template)
    : parseKvsFileOverrides(options.kvsFile);

  const resolveDeployedKvs = isStateSourceActive(options, extraStateProviders)
    ? async (kvsLogicalId: string): Promise<DeployedKvsRef | undefined> => {
        const provider = createLocalStateProvider(
          options as unknown as LocalStateSourceOptions,
          distribution.stackName,
          // The --profile's region when nothing else names one, as every
          // other command resolves it.
          await resolveCfnFallbackRegion(
            options as unknown as LocalStateSourceOptions,
            synthRegion
          ),
          extraStateProviders
        );
        if (!provider) return undefined;
        let record;
        try {
          record = await provider.load(distribution.stackName, synthRegion);
        } finally {
          provider.dispose();
        }
        const physicalId = record?.resources[kvsLogicalId]?.physicalId;
        if (!physicalId) return undefined;
        // `ListStackResources` returns the store's NAME (the `Ref` value) as its
        // physical id, NOT the ARN. The data-plane `GetKey` needs the ARN (which
        // embeds the store's UUID), so look the name up via the CloudFront
        // control plane. A literal-ARN physical id (defensive) is used directly.
        if (physicalId.startsWith('arn:')) {
          const id = idFromArn(physicalId);
          return { arn: physicalId, ...(id !== undefined && { id }) };
        }
        return resolveDeployedKvsArnByName(physicalId, {
          ...(profileCredentials !== undefined && { credentials: profileCredentials }),
        });
      }
    : undefined;

  const resolution: ResolveKvsModulesOptions = {
    ...(kvsFiles.size > 0 && { kvsFiles }),
    ...(resolveDeployedKvs !== undefined && { resolveDeployedKvs }),
    ...(profileCredentials !== undefined && { credentials: profileCredentials }),
  };
  const { warnings } = await resolveKvsModulesForDistribution(distribution, resolution);
  for (const warning of warnings) logger.warn(warning);
}

/**
 * Resolve a CloudFront target string (`Stack/Path` display path or
 * `Stack:LogicalId`) to its stack + `AWS::CloudFront::Distribution` logical id.
 * Mirrors the ALB / ECS resolver target grammar.
 */
export function resolveCloudFrontTarget(
  target: string,
  stacks: StackInfo[]
): { stack: StackInfo; logicalId: string } {
  if (stacks.length === 0) {
    throw new LocalStartCloudFrontError('No stacks found in the synthesized assembly.');
  }
  const parsed = parseEcsTarget(target);
  const stack = pickStack(parsed, stacks, target);
  const resources = stack.template.Resources ?? {};

  if (parsed.isPath) {
    const index = buildCdkPathIndex(stack.template);
    const resolved = resolveCdkPathToLogicalIds(parsed.pathOrId, index);
    const dists = resolved.filter(({ logicalId }) => {
      const r = resources[logicalId];
      return r !== undefined && r.Type === CLOUDFRONT_DISTRIBUTION_TYPE;
    });
    if (dists.length === 0) throw notFound(target, stack, resources);
    if (dists.length > 1) {
      throw new LocalStartCloudFrontError(
        `Target '${target}' matches ${dists.length} distributions in ${stack.stackName}: ` +
          `${dists.map((d) => d.logicalId).join(', ')}. Refine the path or use the stack:LogicalId form.`
      );
    }
    return { stack, logicalId: dists[0]!.logicalId };
  }

  const res = resources[parsed.pathOrId];
  if (!res || res.Type !== CLOUDFRONT_DISTRIBUTION_TYPE) throw notFound(target, stack, resources);
  return { stack, logicalId: parsed.pathOrId };
}

function pickStack(parsed: ParsedEcsTarget, stacks: StackInfo[], target: string): StackInfo {
  const selection = selectTargetStack(parsed, target, stacks);
  switch (selection.kind) {
    case 'found':
      return selection.stack;
    case 'no-prefix':
      throw new LocalStartCloudFrontError(
        `Target '${target}' has no stack prefix, and the assembly contains ${topLevelStacks(stacks).length} stacks: ` +
          `${describeStacks(topLevelStacks(stacks))}. Pass it as 'Stack/Path' or 'Stack:LogicalId'.`
      );
    case 'not-found':
      throw new LocalStartCloudFrontError(
        `No stack matches '${selection.pattern}'. Available stacks: ${describeStacks(stacks)}.`
      );
    case 'ambiguous':
      throw new LocalStartCloudFrontError(
        `Multiple stacks match '${selection.pattern}': ${describeStacks(selection.matched)}. ` +
          "Refine the pattern, or use the stack's display path (path form)."
      );
  }
}

function notFound(
  target: string,
  stack: StackInfo,
  resources: Record<string, { Type: string }>
): LocalStartCloudFrontError {
  const dists = Object.entries(resources)
    .filter(([, r]) => r.Type === CLOUDFRONT_DISTRIBUTION_TYPE)
    .map(([logicalId]) => logicalId);
  const available =
    dists.length > 0
      ? ` Available distributions in ${stack.stackName}: ${dists.join(', ')}.`
      : ` ${stack.stackName} declares no ${CLOUDFRONT_DISTRIBUTION_TYPE} resources.`;
  return new LocalStartCloudFrontError(
    `Target '${target}' did not match a CloudFront distribution in ${stack.stackName}.${available}`
  );
}

/**
 * Boot one warm RIE container per unique Lambda Function URL origin in the
 * distribution (issue #376), returning the runners + an invoker map keyed by
 * backing-function logical id for {@link startCloudFrontServer}. Returns empty
 * collections when the distribution has no Function URL origin — start-cloudfront
 * then stays pure-local (no Docker). Booted once at start-up; NOT re-run on a
 * `--watch` reload (the warm containers keep their boot-time image).
 */
export async function bootLambdaUrlOrigins(
  distribution: ResolvedDistribution,
  stacks: StackInfo[],
  opts: {
    containerHost: string;
    skipPull: boolean;
    /**
     * State-source + assume-role + profile options threaded into the shared
     * {@link resolveLambdaContainerEnv} so a Function URL origin Lambda gets
     * its declared env vars + `--from-cfn-stack` deployed values + an
     * `--assume-role` execution role, exactly like `cdkl invoke` (issue #380).
     */
    envOptions: LambdaContainerEnvOptions;
    profileCredentials?: ResolvedProfileCredentials;
    /** The host's extra state providers, so a host flag (e.g. `--from-state`) reaches the env (#699). */
    extraStateProviders?: ExtraStateProviders;
    /**
     * Receives each runner as soon as it is created, before its `start()`
     * (go-to-k/cdk-local#973), so a start-up signal stops a runner whose boot
     * is still in flight.
     */
    runnerSink?: FrontDoorLambdaRunner[];
  }
): Promise<{ invokers: LambdaUrlInvokerMap; runners: FrontDoorLambdaRunner[] }> {
  const logger = getLogger();
  const invokers: LambdaUrlInvokerMap = new Map();
  const runners: FrontDoorLambdaRunner[] = [];
  // Unique backing functions across all lambda-url origins.
  const functionLogicalIds = new Set<string>();
  for (const origin of distribution.origins.values()) {
    if (origin.kind === 'lambda-url') functionLogicalIds.add(origin.functionLogicalId);
  }
  for (const functionLogicalId of functionLogicalIds) {
    let runner: FrontDoorLambdaRunner;
    try {
      // Qualify with the distribution's own stack: a bare logical id is refused
      // as soon as the assembly holds a second stack (#798).
      const lambda = resolveLambdaTarget(`${distribution.stackName}:${functionLogicalId}`, stacks);
      // Resolve the container env (declared env vars + --from-cfn-stack state
      // substitution + --assume-role / shell creds) the same way `cdkl invoke`
      // does, so the Function URL Lambda reaches its deployed resources.
      const containerEnv = await resolveLambdaContainerEnv(
        lambda,
        opts.envOptions,
        opts.profileCredentials,
        opts.extraStateProviders
      );
      runner = createFrontDoorLambdaRunner(lambda, {
        containerHost: opts.containerHost,
        skipPull: opts.skipPull,
        ...(opts.envOptions.region !== undefined && { region: opts.envOptions.region }),
        containerEnv: containerEnv.env,
        ...(containerEnv.sensitiveEnvKeys.length > 0 && {
          sensitiveEnvKeys: new Set(containerEnv.sensitiveEnvKeys),
        }),
      });
      opts.runnerSink?.push(runner);
      logger.info(
        `Booting Lambda Function URL origin container for ${functionLogicalId} (the backing Lambda runs locally via RIE)...`
      );
      await runner.start();
    } catch (err) {
      // A lambda-url origin is essential to the distribution; if its backing
      // Lambda cannot be booted, stop the runners already started and fail.
      await Promise.all(runners.map((r) => r.stop().catch(() => undefined)));
      throw new LocalStartCloudFrontError(
        `Failed to boot the Lambda Function URL origin's backing function ${displayIdent(functionLogicalId)}: ` +
          `${err instanceof Error ? err.message : String(err)}`,
        err instanceof Error ? err : undefined
      );
    }
    runners.push(runner);
    invokers.set(functionLogicalId, (event) => runner.invoke(event));
  }
  return { invokers, runners };
}

/**
 * Tear down every serve in `serves`, including any appended while the
 * teardowns run (a boot loop that went on to the next endpoint), so a start-up
 * signal leaves no web function container behind.
 */
export async function drainWebFunctionServes(serves: WebFunctionServe[]): Promise<void> {
  let done = 0;
  while (done < serves.length) {
    const batch = serves.slice(done);
    done = serves.length;
    await Promise.all(batch.map((s) => s.teardown().catch(() => undefined)));
  }
}

/**
 * {@link drainWebFunctionServes} for the Function URL / Lambda@Edge runners:
 * stops every runner in `runners`, including any appended while the stops run
 * (go-to-k/cdk-local#973). `stop()` waits for a `docker run` in flight.
 */
export async function drainLambdaRunners(runners: FrontDoorLambdaRunner[]): Promise<void> {
  let done = 0;
  while (done < runners.length) {
    const batch = runners.slice(done);
    done = runners.length;
    await Promise.all(batch.map((r) => r.stop().catch(() => undefined)));
  }
}

/** CloudFront's readiness deadline for a Web Function endpoint origin's server, in ms. */
const WEB_FUNCTION_ORIGIN_READY_TIMEOUT_MS = 60_000;

/**
 * Boot one server container per unique Lambda Web Function endpoint origin in
 * the distribution (go-to-k/cdkd#5516): the revision the endpoint's weights
 * pick, run exactly as `start-web-function` runs it (its `ServiceConfig`
 * environment, its code from cdk.out, the same credential / state-source env
 * resolution) on an OS-assigned port. Returns the serves + a target map keyed
 * by endpoint logical id for {@link startCloudFrontServer}; empty when the
 * distribution has no such origin. A server that cannot be booted stops the
 * ones already started and fails start-up, like a Function URL origin. Booted
 * once at start-up; NOT re-run on a `--watch` reload.
 */
export async function bootWebFunctionOrigins(
  distribution: ResolvedDistribution,
  stacks: StackInfo[],
  opts: {
    containerHost: string;
    skipPull: boolean;
    envOptions: LambdaContainerEnvOptions;
    profileCredentials?: ResolvedProfileCredentials;
    extraStateProviders?: ExtraStateProviders;
    /** Readiness deadline per server; default 60s. */
    timeoutMs?: number;
    /**
     * Receives each serve BEFORE it starts, so a caller's signal handler can
     * tear down a boot still in progress (the container is not `--rm`).
     */
    sink?: WebFunctionServe[];
  }
): Promise<{ targets: Map<string, WebFunctionOriginTarget>; serves: WebFunctionServe[] }> {
  const logger = getLogger();
  const targets = new Map<string, WebFunctionOriginTarget>();
  const serves: WebFunctionServe[] = opts.sink ?? [];
  const endpointLogicalIds = new Set<string>();
  for (const origin of distribution.origins.values()) {
    if (origin.kind === 'web-function') endpointLogicalIds.add(origin.endpointLogicalId);
  }
  if (endpointLogicalIds.size === 0) return { targets, serves };
  for (const endpointLogicalId of endpointLogicalIds) {
    try {
      if (serves.length === 0) await ensureDockerAvailable();
      // Qualify with the distribution's own stack, as for a Function URL origin (#798).
      const resolved = resolveWebFunctionTarget(
        `${distribution.stackName}:${endpointLogicalId}`,
        stacks
      );
      const prepared = prepareWebFunctionServe(resolved);
      for (const line of webFunctionFidelityWarnings(resolved, prepared.serviceConfig)) {
        logger.warn(line);
      }
      logger.info(
        `Booting Lambda Web Function endpoint origin server for ${displayIdent(endpointLogicalId)} ` +
          `(revision ${displayIdent(resolved.revisionLogicalId)}, ${prepared.spec.runtime})...`
      );
      const serve = new WebFunctionServe(prepared, {
        envOptions: opts.envOptions,
        ...(opts.profileCredentials !== undefined && {
          profileCredentials: opts.profileCredentials,
        }),
        ...(opts.extraStateProviders !== undefined && {
          extraStateProviders: opts.extraStateProviders,
        }),
        host: opts.containerHost,
        port: 0,
        skipPull: opts.skipPull,
        timeoutMs: opts.timeoutMs ?? WEB_FUNCTION_ORIGIN_READY_TIMEOUT_MS,
      });
      serves.push(serve);
      const address = await serve.start();
      if (!address) throw new Error('the server was stopped while starting');
      targets.set(endpointLogicalId, address);
      // A server that exits on its own leaves its routes answering 502; say why.
      void serve.exited?.then((code) => {
        if (serve.tornDown) return;
        logger.warn(
          `The Lambda Web Function endpoint origin server for ${displayIdent(endpointLogicalId)} ` +
            `exited (exit code ${code ?? 'unknown'}); requests routed to it return 502. Restart start-cloudfront.`
        );
      });
    } catch (err) {
      // An endpoint origin is essential to the distribution, as a Function URL
      // origin is: stop the servers already started and fail.
      await Promise.all(serves.map((s) => s.teardown().catch(() => undefined)));
      throw new LocalStartCloudFrontError(
        `Failed to boot the Lambda Web Function endpoint origin ${displayIdent(endpointLogicalId)}: ` +
          `${err instanceof Error ? err.message : String(err)}`,
        err instanceof Error ? err : undefined
      );
    }
  }
  return { targets, serves };
}

/**
 * Boot one warm RIE container per unique Lambda@Edge function across the
 * distribution's behaviors (issue #400), returning the runners + an invoker map
 * keyed by backing-function logical id for {@link startCloudFrontServer}. Each
 * function gets the SAME container env as a direct `cdkl invoke` (declared env
 * vars + `--from-cfn-stack` substitution + `--assume-role` creds) via the shared
 * {@link resolveLambdaContainerEnv}. A function that cannot be booted is
 * warn-and-skipped (its edge stage will not run); booted once at start-up, NOT
 * rebuilt on a `--watch` reload.
 */
export async function bootLambdaEdgeFunctions(
  distribution: ResolvedDistribution,
  stacks: StackInfo[],
  opts: {
    containerHost: string;
    skipPull: boolean;
    envOptions: LambdaContainerEnvOptions;
    profileCredentials?: ResolvedProfileCredentials;
    /** The host's extra state providers, so a host flag (e.g. `--from-state`) reaches the env (#699). */
    extraStateProviders?: ExtraStateProviders;
    /**
     * Receives each runner as soon as it is created, before its `start()`
     * (go-to-k/cdk-local#973), so a start-up signal stops a runner whose boot
     * is still in flight.
     */
    runnerSink?: FrontDoorLambdaRunner[];
  }
): Promise<{ invokers: LambdaUrlInvokerMap; runners: FrontDoorLambdaRunner[] }> {
  const logger = getLogger();
  const invokers: LambdaUrlInvokerMap = new Map();
  const runners: FrontDoorLambdaRunner[] = [];
  const functionLogicalIds = new Set<string>();
  for (const behavior of distribution.behaviors) {
    const edge = behavior.lambdaEdge;
    if (!edge) continue;
    for (const assoc of [
      edge.viewerRequest,
      edge.originRequest,
      edge.originResponse,
      edge.viewerResponse,
    ]) {
      if (assoc) functionLogicalIds.add(assoc.functionLogicalId);
    }
  }
  for (const functionLogicalId of functionLogicalIds) {
    try {
      // Qualify with the distribution's own stack: a bare logical id is refused
      // as soon as the assembly holds a second stack (#798).
      const lambda = resolveLambdaTarget(`${distribution.stackName}:${functionLogicalId}`, stacks);
      const containerEnv = await resolveLambdaContainerEnv(
        lambda,
        lambdaEdgeEnvOptions(opts.envOptions),
        opts.profileCredentials,
        opts.extraStateProviders
      );
      const runner = createFrontDoorLambdaRunner(lambda, {
        containerHost: opts.containerHost,
        skipPull: opts.skipPull,
        ...(opts.envOptions.region !== undefined && { region: opts.envOptions.region }),
        containerEnv: containerEnv.env,
        ...(containerEnv.sensitiveEnvKeys.length > 0 && {
          sensitiveEnvKeys: new Set(containerEnv.sensitiveEnvKeys),
        }),
      });
      opts.runnerSink?.push(runner);
      logger.info(
        `Booting Lambda@Edge container for ${functionLogicalId} (the function runs locally via RIE)...`
      );
      await runner.start();
      runners.push(runner);
      invokers.set(functionLogicalId, (event) => runner.invoke(event));
    } catch (err) {
      // Non-fatal: the distribution can still serve without this edge stage.
      logger.warn(
        `Could not boot Lambda@Edge function ${displayIdent(functionLogicalId)}; its stage will be skipped: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
  }
  return { invokers, runners };
}

/**
 * The options bag a Function URL origin / Lambda@Edge container's env is
 * resolved from: cdk-local's own state-source + assume-role keys, plus every
 * host-injected field when the host registered extra state providers — the
 * provider's activation key (a host's `--from-state`) and the companion
 * fields its factory reads would otherwise be dropped by the allow-list, and
 * the host's provider would never be selected (go-to-k/cdk-local#699).
 */
export function buildLambdaEnvOptions(
  options: LocalStartCloudFrontOptions,
  extraStateProviders: ExtraStateProviders | undefined
): LambdaContainerEnvOptions {
  return {
    ...hostStateSourceFields(options, extraStateProviders),
    ...(options.fromCfnStack !== undefined && { fromCfnStack: options.fromCfnStack }),
    ...(options.assumeRole !== undefined && { assumeRole: options.assumeRole }),
    ...(options.region !== undefined && { region: options.region }),
    ...(options.profile !== undefined && { profile: options.profile }),
    ...(options.stackRegion !== undefined && { stackRegion: options.stackRegion }),
    ...(options.envVars !== undefined && { envVars: options.envVars }),
    ...(options.emulateRoleVia !== undefined && { emulateRoleVia: options.emulateRoleVia }),
  };
}

/**
 * The env options a Lambda@Edge container is resolved from: the shared ones
 * minus `--env-vars`. Lambda@Edge functions cannot carry environment variables
 * in AWS (CloudFront refuses the association), so an override would run the
 * edge stage in a state the deployed distribution never has.
 */
export function lambdaEdgeEnvOptions(
  envOptions: LambdaContainerEnvOptions
): LambdaContainerEnvOptions {
  const out = { ...envOptions };
  delete out.envVars;
  return out;
}

/**
 * The options both Lambda boot paths ({@link bootLambdaUrlOrigins},
 * {@link bootLambdaEdgeFunctions}) take: container host, pull policy, the env
 * options from {@link buildLambdaEnvOptions}, and the host's extra state
 * providers so a host flag reaches the container env (go-to-k/cdk-local#699).
 */
export function buildLambdaBootOptions(
  options: LocalStartCloudFrontOptions,
  profileCredentials: ResolvedProfileCredentials | undefined,
  extraStateProviders: ExtraStateProviders | undefined
): {
  containerHost: string;
  skipPull: boolean;
  envOptions: LambdaContainerEnvOptions;
  profileCredentials?: ResolvedProfileCredentials;
  extraStateProviders?: ExtraStateProviders;
} {
  return {
    containerHost: options.host,
    skipPull: options.pull === false,
    envOptions: buildLambdaEnvOptions(options, extraStateProviders),
    ...(profileCredentials !== undefined && { profileCredentials }),
    ...(extraStateProviders !== undefined && { extraStateProviders }),
  };
}

/** Emit boot-time WARNs for parts of the distribution cdk-local does not serve. */
export function warnUnsupported(
  distribution: ResolvedDistribution,
  extraStateProviders?: ExtraStateProviders
): void {
  const logger = getLogger();
  for (const origin of distribution.origins.values()) {
    if (origin.kind === 'custom') {
      logger.warn(
        `Origin ${displayIdent(origin.originId)} is a custom (non-S3, non-Lambda) origin (${displayUntrustedValue(String(origin.domainName))}); ` +
          `${getEmbedConfig().cliName} start-cloudfront serves S3, Lambda Function URL and Lambda Web Function endpoint origins only. Requests routed to it return 502.`
      );
    } else if (origin.kind === 's3-unresolved') {
      logger.warn(
        `Origin ${displayIdent(origin.originId)} is an S3 origin with no resolvable local source (no BucketDeployment found, or its source could not be located in the cloud assembly). ` +
          // Name the host's state flags too: under a host CLI, its own
          // `--from-state` is a remedy as well (go-to-k/cdkd#4967).
          `Pass ${stateSourceFlagNames(extraStateProviders).join(' or ')} to serve the deployed bucket from real S3 on demand, or point it at a local directory with --origin ${origin.originId}=<dir>. Requests routed to it return 502.`
      );
    }
  }
}

/**
 * WARN once at boot when `--cache-origin` is set but `--from-cfn-stack` is not.
 * `--cache-origin` only feeds the deployed-S3 read-through reader, which is built
 * exclusively under `--from-cfn-stack` (see {@link resolveDeployedS3Origins}); a
 * local-BucketDeployment / `--origin <id>=<dir>` distribution serves from disk and
 * never caches. So without the state flag the flag is a silent no-op — surface that
 * (loud-but-non-fatal, like the ECR-pin / intrinsic-env-drop WARNs) so the user is
 * not misled into thinking caching is active. Not an error: `--cache-origin` is
 * harmless on its own, and in `cdkl studio` the `--from-cfn-stack` binding is
 * editable per-session, so a hard failure here would be brittle.
 */
export function warnUnusedCacheOrigin(
  options: LocalStartCloudFrontOptions,
  extraStateProviders?: ExtraStateProviders
): void {
  if (options.cacheOrigin === true && !isStateSourceActive(options, extraStateProviders)) {
    const flags = stateSourceFlagNames(extraStateProviders).join(' or ');
    getLogger().warn(
      `--cache-origin has no effect without ${flags}: it caches a deployed-S3 ` +
        `read-through origin, which is only built under a state source. A local ` +
        'BucketDeployment / --origin <id>=<dir> origin serves from disk and is not cached. ' +
        `Pass ${flags} to enable the deployed-S3 origin (then --cache-origin applies), ` +
        'or drop --cache-origin.'
    );
  }
}

/**
 * Warn that `--env-vars` does nothing when the distribution has no origin it
 * applies to (a Lambda Function URL or Web Function endpoint origin), rather
 * than dropping the file silently (go-to-k/cdk-local#863).
 */
export function warnUnusedEnvVars(
  distribution: ResolvedDistribution,
  options: LocalStartCloudFrontOptions
): void {
  if (options.envVars === undefined) return;
  const applies = [...distribution.origins.values()].some(
    (o) => o.kind === 'lambda-url' || o.kind === 'web-function'
  );
  if (!applies) {
    getLogger().warn(
      '--env-vars has no effect: the distribution has no Lambda Function URL or Lambda Web ' +
        'Function endpoint origin (CloudFront Functions and Lambda@Edge take no environment ' +
        'variables).'
    );
  }
}

/**
 * Promote each S3 origin with no local BucketDeployment source (`s3-unresolved`)
 * to a deployed-S3 read-through origin (issue #405), building one
 * {@link S3OriginReader} per origin. This is the front/back-split path: the CDK
 * repo defines the distribution + bucket but the static files were uploaded out
 * of band, so there is nothing in the cloud assembly to serve locally. Under
 * `--from-cfn-stack` (or a host's extra state provider), the bucket's physical NAME is resolved from deployed state
 * (`ListStackResources`) and the reader serves it from real S3 on demand.
 *
 * Returns the readers (keyed by origin id, handed to the server) + the
 * origin-id -> bucket-name map (re-applied on each `--watch` reload via
 * {@link annotateDeployedS3Origins}, since the pure resolver re-emits the origin
 * as `s3-unresolved`). A no-op without an active state source or when the bucket's
 * physical id is not in state (the origin stays `s3-unresolved` -> the existing
 * boot WARN + 502, with `--origin <id>=<dir>` as the escape hatch).
 */
export async function resolveDeployedS3Origins(
  distribution: ResolvedDistribution,
  stacks: StackInfo[],
  options: LocalStartCloudFrontOptions,
  profileCredentials: ResolvedProfileCredentials | undefined,
  logger: ReturnType<typeof getLogger>,
  extraStateProviders?: ExtraStateProviders
): Promise<{ readers: Map<string, S3OriginReader>; buckets: Map<string, string> }> {
  const readers = new Map<string, S3OriginReader>();
  const buckets = new Map<string, string>();
  const stateFlag = activeStateSourceFlag(options, extraStateProviders);
  if (stateFlag === undefined) return { readers, buckets };

  const stack = stacks.find((s) => s.stackName === distribution.stackName);
  const synthRegion = stack?.region;
  // The S3 origins are read on the host with clients routed per service
  // (`service: 'S3'`), so in AWS Emulator mixed mode their names resolve per
  // service too: from real AWS when S3 is excepted, else from the emulator.
  const provider = createLocalStateProvider(
    options as unknown as LocalStateSourceOptions,
    distribution.stackName,
    await resolveCfnFallbackRegion(options as unknown as LocalStateSourceOptions, synthRegion),
    extraStateProviders
  );
  let record;
  try {
    record = provider ? await provider.load(distribution.stackName, synthRegion) : undefined;
  } finally {
    provider?.dispose();
  }
  // The bucket's region for the S3 client: explicit --stack-region / --region
  // wins, else the synth region, else the region the state record was found
  // in (an env-agnostic stack has no synth region).
  const region = options.stackRegion ?? options.region ?? synthRegion ?? record?.region;
  // The deployed distribution's physical id (for the GetDistributionConfig
  // fallback) — `ListStackResources` records it under the distribution's
  // logical id.
  const distributionId = record?.resources[distribution.logicalId]?.physicalId;

  for (const origin of [...distribution.origins.values()]) {
    if (origin.kind !== 's3-unresolved') continue;

    // Resolve the bucket NAME in priority order (issue #405 + follow-up):
    let bucketName: string | undefined;
    let via: string;
    if (origin.bucketLogicalId !== undefined) {
      // Same-stack CDK bucket: ListStackResources records the NAME as its physical id.
      bucketName = record?.resources[origin.bucketLogicalId]?.physicalId;
      via = 'deployed state';
    } else if (origin.bucketName !== undefined) {
      // External / imported bucket whose name is literal in the DomainName.
      bucketName = origin.bucketName;
      via = "the origin's DomainName";
    } else if (origin.deployedConfigOnly && distributionId) {
      // Bucket name is a pure intrinsic -> read the deployed distribution config.
      bucketName = await resolveDeployedOriginBucket({
        distributionId,
        originId: origin.originId,
        ...(profileCredentials !== undefined && { credentials: profileCredentials }),
      });
      via = 'GetDistributionConfig';
    } else {
      continue; // nothing to resolve from
    }
    if (!bucketName) continue; // unresolved -> leave as-is (warnUnsupported handles it)

    readers.set(
      origin.originId,
      createS3OriginReader(bucketName, {
        ...(region !== undefined && { region }),
        ...(profileCredentials !== undefined && { credentials: profileCredentials }),
        ...(options.cacheOrigin === true && { cache: true }),
      })
    );
    buckets.set(origin.originId, bucketName);
    distribution.origins.set(origin.originId, {
      kind: 's3-deployed',
      originId: origin.originId,
      bucketName,
    });
    logger.info(
      `Origin ${displayIdent(origin.originId)}: no local BucketDeployment source; serving from deployed S3 ` +
        `(bucket=${bucketName}, resolved via ${via}) on demand under ${stateFlag}.`
    );
  }
  return { readers, buckets };
}

/**
 * Re-apply the boot-time deployed-S3 promotion to a freshly re-synthed
 * distribution on a `--watch` reload: the pure resolver re-emits the origin as
 * `s3-unresolved`, so rewrite it back to `s3-deployed` (same bucket name) so it
 * dispatches to the boot-time reader. The S3 readers themselves are boot-time
 * only (like the Function URL origin containers), so nothing is rebuilt here.
 */
export function annotateDeployedS3Origins(
  distribution: ResolvedDistribution,
  buckets: Map<string, string>
): void {
  for (const [originId, bucketName] of buckets) {
    const origin = distribution.origins.get(originId);
    if (origin && origin.kind === 's3-unresolved') {
      distribution.origins.set(originId, { kind: 's3-deployed', originId, bucketName });
    }
  }
}

async function localStartCloudFrontCommand(
  target: string | undefined,
  options: LocalStartCloudFrontOptions,
  extraStateProviders?: ExtraStateProviders,
  hostSynthesizer?: CdkAppSynthesizer
): Promise<void> {
  const logger = getLogger();
  if (options.verbose) logger.setLevel('debug');

  const originOverrides = parseOriginOverrides(options.origin);
  const tlsRequested =
    options.tls === true || options.tlsCert !== undefined || options.tlsKey !== undefined;

  await activateWorkloadAwsWiring(options);
  warnIfEmulateRoleViaUnused(options.emulateRoleVia, {
    roleFlag: '--assume-role',
    roleRequested: options.assumeRole !== undefined && options.assumeRole !== false,
  });
  await applyRoleArnIfSet({
    roleArn: options.roleArn,
    region: options.region,
    profile: options.profile,
  });

  const appCmd = resolveApp(options.app);
  if (!appCmd) {
    throw new LocalStartCloudFrontError(
      `No CDK app specified. Pass --app, set ${getEmbedConfig().envPrefix}_APP, or add "app" to cdk.json.`
    );
  }

  const basePort = parseInt(options.port, 10);
  if (!Number.isFinite(basePort) || basePort < 0 || basePort > 65535) {
    throw new LocalStartCloudFrontError(`--port must be 0..65535 (got ${options.port}).`);
  }

  // One synth + resolve pass; reused on the initial boot and every reload. The
  // backing stacks ride along so the boot path can resolve a Lambda Function
  // URL origin's backing function.
  const synthAndResolve = async (): Promise<{
    distribution: ResolvedDistribution;
    stacks: StackInfo[];
  }> => {
    logger.info('Synthesizing CDK app...');
    const synthesizer: CdkAppSynthesizer = withNestedStacks(hostSynthesizer ?? new Synthesizer());
    const context = parseContextOptions(options.context);
    const synthOpts: SynthesisOptions = {
      app: appCmd,
      output: options.output,
      ...(options.region && { region: options.region }),
      ...(options.profile && { profile: options.profile }),
      ...(Object.keys(context).length > 0 && { context }),
    };
    const { stacks, checkSelectedStacks } = await synthesizer.synthesize(synthOpts);

    const chosen = await resolveSingleTarget(target, {
      entries: listTargets(stacks).cloudFrontDistributions,
      message: 'Select a CloudFront distribution to serve',
      noun: 'CloudFront distributions',
      onMissing: () =>
        new LocalStartCloudFrontError(
          `${getEmbedConfig().cliName} start-cloudfront requires a <target>. ` +
            "Pass a distribution path like 'Stack/MyDist', or run it in a TTY to pick interactively."
        ),
    });
    // Pin the resolved target so reloads don't re-prompt.
    target = chosen;

    const { stack, logicalId } = resolveCloudFrontTarget(chosen, stacks);
    // Boot and every reload; the origins resolved below come from this stack.
    checkSelectedStacks?.([stack.stackName]);
    return {
      distribution: resolveCloudFrontDistribution({ stack, logicalId, originOverrides }),
      stacks,
    };
  };

  const initial = await synthAndResolve();

  // `--profile`-resolved static credentials, forwarded into a Function URL
  // origin Lambda's container (the front-door Lambda path has no profile
  // credentials-file bind-mount; the env overlay carries the creds) AND used by
  // the deployed-S3 origin reader below. Resolved before the origin promotion.
  const profileCredentials = options.profile
    ? await resolveProfileCredentials(options.profile)
    : undefined;

  // Promote any S3 origin with no local BucketDeployment source to a deployed-S3
  // read-through origin (issue #405), building one S3 reader per origin. No-op
  // without a state source (--from-cfn-stack or a host provider). Run BEFORE warnUnsupported so a promoted origin
  // does not also emit the unresolved-source WARN.
  const deployedS3 = await resolveDeployedS3Origins(
    initial.distribution,
    initial.stacks,
    options,
    profileCredentials,
    logger,
    extraStateProviders
  );

  warnUnsupported(initial.distribution, extraStateProviders);
  warnUnusedCacheOrigin(options, extraStateProviders);
  warnUnusedEnvVars(initial.distribution, options);

  // Resolve + attach the cf KeyValueStore module to every KVS-reading function
  // (--kvs-file local map / state-source deployed GetKey). Independent of
  // the Lambda-origin boot; re-run on every --watch reload below.
  await attachKvsModules(
    initial.distribution,
    initial.stacks,
    options,
    profileCredentials,
    logger,
    extraStateProviders
  );

  // Boot a warm RIE container per Lambda Function URL origin (issue #376).
  // No Function URL origin -> empty map -> start-cloudfront stays pure-local.
  // State-source + assume-role options threaded into the shared container-env
  // resolver so a Function URL origin Lambda gets its env vars + deployed
  // values + execution role, exactly like `cdkl invoke` (issue #380).
  const bootOpts = buildLambdaBootOptions(options, profileCredentials, extraStateProviders);

  // A Web Function origin's server container is not `--rm` and its env holds
  // the forwarded credentials, and a Function URL / Lambda@Edge RIE container
  // holds them too while it runs, so a signal during start-up must remove the
  // ones booted so far (and any `docker run` in flight) before exiting
  // (go-to-k/cdk-local#973). Replaced by the serving shutdown handler below.
  const webFunctionServes: WebFunctionServe[] = [];
  const bootRunners: FrontDoorLambdaRunner[] = [];
  let bootAborted = false;
  const onBootSignal = (signal: StopSignal): void => {
    if (bootAborted) return;
    bootAborted = true;
    logger.info(
      `Received ${signal} during start-up; removing the web function containers and the Lambda containers started so far...`
    );
    void Promise.all([
      drainWebFunctionServes(webFunctionServes),
      drainLambdaRunners(bootRunners),
    ]).then(() => process.exit(signalExitCode(signal)));
  };
  const bootSigint = (): void => onBootSignal('SIGINT');
  const bootSigterm = (): void => onBootSignal('SIGTERM');
  const disarmBootSignals = (): void => {
    process.off('SIGINT', bootSigint);
    process.off('SIGTERM', bootSigterm);
  };
  process.on('SIGINT', bootSigint);
  process.on('SIGTERM', bootSigterm);

  // A Lambda boot failure, or one a start-up signal caused (its `stop()`
  // refuses the run), lands in the catch below too, so it never races the
  // signal's exit with this error's.
  let server: StartedCloudFrontServer;
  try {
    const { invokers: lambdaInvokers } = await bootLambdaUrlOrigins(
      initial.distribution,
      initial.stacks,
      { ...bootOpts, runnerSink: bootRunners }
    );
    // Boot a warm RIE container per Lambda@Edge function (issue #400). No
    // associations -> empty map -> no Docker for an all-S3 distribution.
    const { invokers: edgeInvokers } = await bootLambdaEdgeFunctions(
      initial.distribution,
      initial.stacks,
      { ...bootOpts, runnerSink: bootRunners }
    );

    // Boot a server container per Lambda Web Function endpoint origin
    // (go-to-k/cdkd#5516), run as `start-web-function` runs it.
    const webFunctions = await bootWebFunctionOrigins(initial.distribution, initial.stacks, {
      ...bootOpts,
      sink: webFunctionServes,
    });

    // TLS resolution (real termination opt-in). Resolved once at boot.
    let tls: FrontDoorTlsMaterials | undefined;
    if (tlsRequested) {
      tls = await resolveFrontDoorTlsMaterials({
        certPath: options.tlsCert,
        keyPath: options.tlsKey,
      });
    }

    server = await startCloudFrontServer({
      distribution: initial.distribution,
      host: options.host,
      port: basePort,
      ...(tls && { tls }),
      ...(lambdaInvokers.size > 0 && { lambdaInvokers }),
      ...(edgeInvokers.size > 0 && { edgeInvokers }),
      ...(deployedS3.readers.size > 0 && { s3OriginReaders: deployedS3.readers }),
      ...(webFunctions.targets.size > 0 && { webFunctionOrigins: webFunctions.targets }),
    });
  } catch (err) {
    await Promise.all([
      ...bootRunners.map((r) => r.stop().catch(() => undefined)),
      ...webFunctionServes.map((s) => s.teardown().catch(() => undefined)),
    ]);
    // A start-up signal: its handler owns the teardown and the exit code.
    if (bootAborted) return await new Promise<never>(() => undefined);
    disarmBootSignals();
    throw err;
  }

  // The serving shutdown handler below takes over from the start-up one.
  disarmBootSignals();
  if (bootAborted) return await new Promise<never>(() => undefined);

  // D8.4-style load-bearing banner: verify.sh greps for this exact prefix.
  process.stdout.write(
    `CloudFront distribution serving on ${server.url}  (${displayIdent(initial.distribution.logicalId)})\n`
  );
  process.stdout.write('^C to stop.\n');

  // `--watch`: re-synth + swap the in-memory routing model on source change.
  // The viewer functions + S3 origins reload; a Lambda Function URL origin's
  // warm container is boot-time only and is NOT rebuilt here (consistent with
  // start-alb's Lambda targets), so a reload is just re-synth + re-resolve +
  // `server.update()` — the listening socket and the RIE containers are never
  // recreated.
  let watcher: FileWatcher | undefined;
  // Serializes + coalesces reloads; shutdown cancels the pending one (#882).
  let reloadQueue: ReloadQueue | undefined;
  if (options.watch) {
    const watchRoot = process.cwd();
    const { ignored, shouldTrigger, excludePatterns } = createWatchPredicates({
      watchRoot,
      output: options.output,
      watchConfig: resolveWatchConfig(),
    });
    const queue = createReloadQueue({
      run: async (_changedPaths, signal) => {
        try {
          const reloaded = await synthAndResolve();
          if (signal.aborted) return;
          // Re-apply the boot-time deployed-S3 promotion (the pure resolver
          // re-emits the origin as s3-unresolved). Before warnUnsupported so a
          // promoted origin does not re-emit the unresolved-source WARN.
          annotateDeployedS3Origins(reloaded.distribution, deployedS3.buckets);
          // Drop any read-through cache so the reload reflects fresh S3 content.
          for (const reader of deployedS3.readers.values()) reader.clearCache();
          warnUnsupported(reloaded.distribution, extraStateProviders);
          await attachKvsModules(
            reloaded.distribution,
            reloaded.stacks,
            options,
            profileCredentials,
            logger,
            extraStateProviders
          );
          server.update(reloaded.distribution);
          logger.info('Reload complete.');
        } catch (err) {
          logger.warn(
            `Reload failed; keeping the previous version serving: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      },
    });
    reloadQueue = queue;
    watcher = createFileWatcher({
      paths: [watchRoot],
      ignored,
      shouldTrigger,
      onChange: (changedPaths) => {
        logger.info('Detected source change; reloading...');
        queue.schedule(changedPaths);
      },
    });
    logger.info(
      `Watching ${watchRoot} for source changes (excluding ${excludePatterns.join(', ')}).`
    );
  }

  // Graceful shutdown.
  // #882: a second signal waits for the teardown; a third force-exits.
  const teardown = async (): Promise<void> => {
    // #882: close the watcher, cancel the pending reload, and wait for the
    // in-flight one before closing the server and stopping the containers.
    await stopWatchReloads({ watcher, queue: reloadQueue });
    try {
      await server.close();
    } catch {
      /* best-effort */
    }
    // Tear down any Lambda Function URL origin + Lambda@Edge containers, and
    // any Web Function endpoint origin server (container + extracted bundle).
    await Promise.all([
      ...bootRunners.map((r) =>
        r.stop().catch((err) => {
          logger.debug(
            `Lambda runner stop failed: ${err instanceof Error ? err.message : String(err)}`
          );
        })
      ),
      ...webFunctionServes.map((s) =>
        s.teardown().catch((err) => {
          logger.debug(
            `Web function server teardown failed: ${err instanceof Error ? err.message : String(err)}`
          );
        })
      ),
    ]);
    // Release any deployed-S3 origin reader's S3 client socket pool.
    await Promise.all([...deployedS3.readers.values()].map((reader) => reader.close()));
  };
  const shutdown = createShutdownSignalHandler({
    cleanup: () => teardown().catch(() => undefined),
    stoppingMessage: (signal) => `Received ${signal}, shutting down...`,
    forceExitHint: `Run 'docker ps -a --filter name=${getEmbedConfig().resourceNamePrefix}-' to find what is left.`,
    info: (m) => logger.info(m),
    warn: (m) => logger.warn(m),
  });
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  // Block forever — signal handlers exit the process.
  await new Promise<never>(() => undefined);
}

export function createLocalStartCloudFrontCommand(
  opts: CreateLocalStartCloudFrontCommandOptions = {}
): Command {
  setEmbedConfig(opts.embedConfig);
  const cmd = new Command('start-cloudfront')
    .description(
      'Run a long-running local server that serves a CloudFront distribution: its S3 origin content (resolved ' +
        'from the BucketDeployment source in the cloud assembly), its Lambda Function URL origins (the backing ' +
        'Lambda is run locally via RIE) and its Lambda Web Function endpoint origins (the revision the endpoint ' +
        'weights pick, run as start-web-function runs it), plus its viewer-request / viewer-response CloudFront Functions, ' +
        'reproducing the distribution routing locally so a rewrite / routing change is verifiable in seconds. ' +
        'Serves S3, Lambda Function URL and Web Function endpoint origins, and runs Lambda@Edge functions in local ' +
        'RIE containers. The Lambda kinds need Docker: a Function URL origin that fails to boot stops start-up (as does a Web Function origin), while a Lambda@Edge ' +
        'function that fails to boot is warn-and-skipped (its stage does not run). ' +
        'Other custom origins are not run (warn-and-skip; requests routed to one return 502). ' +
        'Tip: omit the target in a terminal to pick interactively.'
    )
    .argument(
      '[target]',
      "CloudFront distribution to serve. Accepts the CDK Construct path ('MyStack/MyDist'), an ancestor prefix, " +
        "or the stack-qualified logical id ('MyStack:MyDist'). When omitted in a TTY, an interactive picker opens."
    )
    .action(
      withErrorHandling(
        async (target: string | undefined, options: LocalStartCloudFrontOptions) => {
          await localStartCloudFrontCommand(
            target,
            options,
            opts.extraStateProviders,
            opts.synthesizer
          );
        }
      )
    );

  addStartCloudFrontSpecificOptions(cmd);
  [...commonOptions(), ...appOptions(), ...contextOptions].forEach((opt) => cmd.addOption(opt));
  cmd.addOption(regionOption);
  return cmd;
}

/**
 * Register the `cdkl start-cloudfront`-only option block on top of the shared
 * common / app / context helpers. Shared between `cdkl start-cloudfront` and
 * any host CLI (e.g. cdkd) that wraps the distribution-serving command, so
 * adding or renaming a `start-cloudfront` flag here propagates to every
 * embedder without duplicate `.addOption(...)` blocks. Chainable: returns
 * `cmd`.
 */
export function addStartCloudFrontSpecificOptions(cmd: Command): Command {
  addAwsEndpointOptions(cmd);
  return cmd
    .addOption(
      new Option('--port <port>', 'HTTP server port (default: auto-allocate)').default('0')
    )
    .addOption(new Option('--host <host>', 'Bind address').default('127.0.0.1'))
    .addOption(
      new Option(
        '--origin <originId=dir>',
        'Point a distribution origin at a local directory (repeatable). Use when cdk-local cannot resolve the ' +
          "origin's BucketDeployment source automatically (content uploaded out of band, or a non-CDK bucket)."
      ).argParser(collectRepeated)
    )
    .addOption(
      new Option(
        '--kvs-file <key=file.json>',
        "Back a CloudFront Function's KeyValueStore reads (cf.kvs().get()) with a local JSON map " +
          '(repeatable). The key is a KeyValueStore handle — its AWS::CloudFront::KeyValueStore resource ' +
          'logical id, its construct path, or its bare construct id; the file is a flat ' +
          '{ "key": "value" } object. The AWS-free alternative to --from-cfn-stack, which instead reads the ' +
          'deployed store via the GetKey API.'
      ).argParser(collectRepeated)
    )
    .addOption(
      new Option(
        '--tls',
        'Terminate real TLS (HTTPS). Uses --tls-cert / --tls-key when supplied, else an auto-generated self-signed cert.'
      ).default(false)
    )
    .addOption(new Option('--tls-cert <path>', 'PEM server certificate for --tls (implies --tls).'))
    .addOption(new Option('--tls-key <path>', 'PEM server private key for --tls (implies --tls).'))
    .addOption(
      new Option(
        '--no-pull',
        "Skip 'docker pull' for a Lambda Function URL / Web Function origin's base image (use the locally cached image)."
      )
    )
    .addOption(
      new Option(
        '--from-cfn-stack [cfn-stack-name]',
        'Bind to a deployed CloudFormation stack (ListStackResources). Resolves an S3 origin that has no local ' +
          'BucketDeployment source to its deployed bucket and serves it from real S3 on demand (the ' +
          'front/back-split case: files uploaded out of band), and resolves a Lambda Function URL / Lambda@Edge ' +
          "function's or a Web Function origin revision's env vars to the deployed physical IDs / exports. Use for CDK apps deployed via the upstream " +
          'CDK CLI (`cdk deploy`). Bare form uses the resolved stack name; pass a value when the CFn stack name differs.'
      )
    )
    .addOption(
      new Option(
        '--cache-origin',
        'For a deployed-S3 origin (served from real S3 under --from-cfn-stack): keep fetched objects in memory ' +
          'for the session instead of re-reading on every request. Faster repeat reads / fewer S3 GETs, but an ' +
          'out-of-band S3 content change is not reflected until a --watch reload (which clears the cache) or a ' +
          'restart. Off by default (every request re-reads, always current). Not CloudFront CDN caching.'
      ).default(false)
    )
    .addOption(
      new Option(
        '--stack-region <region>',
        'Region of the state record to read. Used with --from-cfn-stack as the CFn client region.'
      )
    )
    .addOption(
      new Option(
        '--assume-role [arn]',
        "Assume a Lambda Function URL origin's (or a Web Function origin revision's) execution role and forward STS-issued temp " +
          'credentials into its container so the handler runs with the deployed permissions. Three forms: ' +
          '`--assume-role <arn>` (explicit ARN); `--assume-role` (bare, auto-resolves from state — requires ' +
          '--from-cfn-stack); `--no-assume-role` (opt out). Off by default (the dev shell credentials are forwarded).'
      )
    )
    .addOption(emulateRoleViaOption('--assume-role'))
    .addOption(
      new Option(
        '--env-vars <file>',
        'JSON env-var overrides for the Lambda Function URL and Lambda Web Function endpoint origins ' +
          '(SAM-compatible, the same file as the other commands: {"Parameters": {...}} for every origin, ' +
          '{"<LogicalId or construct path>": {"KEY": "VALUE"}} for one — the backing function, or the ' +
          'Web Function revision the endpoint serves; a null value removes the variable). Not applied ' +
          'to Lambda@Edge functions, which cannot carry environment variables in AWS.'
      )
    )
    .addOption(
      new Option(
        '--watch',
        "Hot-reload: re-synth + re-resolve the distribution when the CDK app's source changes (honors cdk.json " +
          'watch.include/exclude; cdk.out, cdk.context.json, node_modules, .git are always excluded). The server keeps the previous ' +
          'version serving when synth fails mid-reload.'
      ).default(false)
    );
}

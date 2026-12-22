import { getLogger } from '../../utils/logger.js';
import { getEmbedConfig } from '../../local/embed-config.js';
import { pickFreePort, pullImage, removeContainer, streamLogs } from '../../local/docker-runner.js';
import {
  resolveLambdaContainerEnv,
  type LambdaContainerEnvOptions,
  type ResolvedProfileCredentials,
} from './local-invoke.js';
import type { ExtraStateProviders } from './local-state-source.js';
import type { ResolvedWebFunction } from '../../local/web-function-resolver.js';
import {
  disposeWebFunctionArtifact,
  parseWebFunctionBuildConfig,
  resolveWebFunctionArtifact,
  type WebFunctionArtifact,
  type WebFunctionCodeConfig,
} from '../../local/web-function-artifact.js';
import {
  defaultWebFunctionPlatform,
  resolveWebFunctionRuntime,
  type WebFunctionRuntimeSpec,
} from '../../local/web-function-runtime.js';
import {
  WEB_FUNCTION_HTTP_ENDPOINT_ENV,
  buildWebFunctionLambdaView,
  finalizeWebFunctionEnv,
  readWebFunctionServiceConfig,
  webFunctionAssumeRole,
  type WebFunctionServiceConfig,
} from '../../local/web-function-service-config.js';
import {
  RecentOutput,
  WEB_FUNCTION_CONTAINER_PORT,
  containerFailure,
  planWebFunctionContainer,
  startWebFunctionContainer,
  waitForWebFunctionReady,
  watchContainerExit,
} from '../../local/web-function-runner.js';
import type { CdkLocalError } from '../../utils/error-handler.js';

export interface PreparedWebFunction {
  resolved: ResolvedWebFunction;
  code: WebFunctionCodeConfig;
  spec: WebFunctionRuntimeSpec;
  serviceConfig: WebFunctionServiceConfig;
}

export function prepareWebFunctionServe(resolved: ResolvedWebFunction): PreparedWebFunction {
  const code = parseWebFunctionBuildConfig(
    resolved.revisionLogicalId,
    resolved.revision.Properties?.['BuildConfig'],
    resolved.stack.template
  );
  return {
    resolved,
    code,
    spec: resolveWebFunctionRuntime(code.runtime),
    serviceConfig: readWebFunctionServiceConfig(resolved.revision),
  };
}

export function webFunctionConnectHost(host: string): string {
  if (host === '0.0.0.0') return '127.0.0.1';
  if (host === '::' || host === '[::]') return '::1';
  return host;
}

export interface WebFunctionServeOptions {
  envOptions: LambdaContainerEnvOptions;
  profileCredentials?: ResolvedProfileCredentials;
  extraStateProviders?: ExtraStateProviders;
  host: string;
  port: number;
  platform?: string;
  skipPull: boolean;
  timeoutMs: number;
}

export interface WebFunctionServeAddress {
  host: string;
  port: number;
}

export class WebFunctionServe {
  private artifact: WebFunctionArtifact | undefined;
  private artifactInFlight: Promise<WebFunctionArtifact> | undefined;
  private runInFlight: Promise<string> | undefined;
  private id: string | undefined;
  private name: string | undefined;
  private stopLogs: (() => void) | undefined;
  private exitWatch: ReturnType<typeof watchContainerExit> | undefined;
  private teardownPromise: Promise<void> | undefined;
  private waitingOnRunFlag = false;
  private readonly recent = new RecentOutput();
  private readonly prepared: PreparedWebFunction;
  private readonly options: WebFunctionServeOptions;

  constructor(prepared: PreparedWebFunction, options: WebFunctionServeOptions) {
    this.prepared = prepared;
    this.options = options;
  }

  get waitingOnRun(): boolean {
    return this.waitingOnRunFlag;
  }

  get containerName(): string | undefined {
    return this.name;
  }

  get tornDown(): boolean {
    return this.teardownPromise !== undefined;
  }

  get exited(): Promise<number | undefined> | undefined {
    return this.exitWatch?.exited;
  }

  async start(): Promise<WebFunctionServeAddress | undefined> {
    const logger = getLogger();
    const { resolved, code, spec, serviceConfig } = this.prepared;
    const opts = this.options;

    this.artifactInFlight = resolveWebFunctionArtifact(
      resolved.stack,
      resolved.revisionLogicalId,
      code
    );
    this.artifact = await this.artifactInFlight;
    if (this.tornDown) return undefined;

    const assumeRole = webFunctionAssumeRole(opts.envOptions.assumeRole, serviceConfig);
    const containerEnv = await resolveLambdaContainerEnv(
      buildWebFunctionLambdaView(resolved, serviceConfig, spec.runtime),
      {
        ...opts.envOptions,
        ...(assumeRole !== undefined && { assumeRole }),
        deployedFunctionLookups: false,
      },
      opts.profileCredentials,
      opts.extraStateProviders
    );
    const { env, replacedHttpEndpoint } = finalizeWebFunctionEnv(containerEnv.env, {
      functionName: resolved.functionName,
      containerPort: WEB_FUNCTION_CONTAINER_PORT,
      timeoutSeconds: serviceConfig.timeoutSeconds,
      logGroup: serviceConfig.logGroup,
    });
    if (replacedHttpEndpoint) {
      logger.warn(
        `The revision's ${WEB_FUNCTION_HTTP_ENDPOINT_ENV} is replaced with 0.0.0.0:` +
          `${WEB_FUNCTION_CONTAINER_PORT}: the runtime owns that variable, and the local port ` +
          `is published to it.`
      );
    }
    const plan = planWebFunctionContainer(this.artifact, spec, env);
    const platform = opts.platform ?? defaultWebFunctionPlatform(spec);

    await pullImage(plan.image, opts.skipPull, platform);
    if (this.tornDown) return undefined;
    const hostPort = opts.port === 0 ? await pickFreePort() : opts.port;
    // Re-check after the await: a `docker run` issued after teardown began would never be removed.
    if (this.tornDown) return undefined;
    const name =
      (this.name = `${getEmbedConfig().resourceNamePrefix}-webfn-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
    logger.info(
      `Starting web function container (image=${plan.image}, start=${plan.label}, ` +
        `port=${hostPort} -> ${WEB_FUNCTION_CONTAINER_PORT})...`
    );
    this.runInFlight = startWebFunctionContainer({
      plan,
      env,
      sensitiveEnvKeys: new Set(containerEnv.sensitiveEnvKeys),
      host: opts.host,
      hostPort,
      platform,
      name,
    });
    const id = await this.runInFlight;
    if (this.tornDown) return undefined;
    this.id = id;
    this.stopLogs = streamLogs(id, { onOutput: (chunk) => this.recent.push(chunk) });
    this.exitWatch = watchContainerExit(id);

    const host = webFunctionConnectHost(opts.host);
    await waitForWebFunctionReady({
      containerId: id,
      host,
      port: hostPort,
      timeoutMs: opts.timeoutMs,
      recent: this.recent,
      label: plan.label,
    });
    if (this.tornDown) return undefined;
    return { host, port: hostPort };
  }

  exitFailure(message: string): Promise<CdkLocalError> {
    return containerFailure(
      message,
      this.id ?? '',
      this.recent,
      undefined,
      'LOCAL_START_WEB_FUNCTION_EXITED'
    );
  }

  disposeArtifactNow(): void {
    disposeWebFunctionArtifact(this.artifact);
  }

  teardown(): Promise<void> {
    return (this.teardownPromise ??= this.doTeardown());
  }

  private async doTeardown(): Promise<void> {
    const logger = getLogger();
    this.exitWatch?.stop();
    if (this.artifact === undefined && this.artifactInFlight !== undefined) {
      try {
        this.artifact = await this.artifactInFlight;
      } catch {
        /** the extraction failed: nothing to dispose */
      }
    }
    if (this.id === undefined && this.runInFlight !== undefined) {
      this.waitingOnRunFlag = true;
      try {
        this.id = await this.runInFlight;
      } catch {
        /** docker run failed: no container */
      } finally {
        this.waitingOnRunFlag = false;
      }
    }
    if (this.stopLogs) {
      try {
        this.stopLogs();
      } catch (err) {
        logger.debug(`streamLogs stop failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // The container runs without `--rm`, so this is its only removal.
    if (this.id) await removeContainer(this.id);
    disposeWebFunctionArtifact(this.artifact);
  }
}

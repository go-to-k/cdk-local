import type { ResolvedZipLambda } from './lambda-resolver.js';
import type { ResolvedWebFunction } from './web-function-resolver.js';
import { displayIdent } from '../utils/ident-display.js';
import { isIamRoleArn } from '../utils/role-arn.js';

export const WEB_FUNCTION_HTTP_ENDPOINT_ENV = 'AWS_LAMBDA_HTTP_ENDPOINT';

export const APPLICATION_MANAGED_AUTH = 'ApplicationManaged';

export const HOME_REGION_ENDPOINT = 'HomeRegion';

export interface WebFunctionServiceConfig {
  environmentVariables: Record<string, unknown> | undefined;
  environmentUnreadable: boolean;
  executionRoleArn: unknown;
  egressNetworkConnectorArn: unknown;
  timeoutSeconds: number | undefined;
  logGroup: string | undefined;
}

export function readWebFunctionServiceConfig(
  revision: ResolvedWebFunction['revision']
): WebFunctionServiceConfig {
  const sc = asObject(revision.Properties?.['ServiceConfig']) ?? {};
  const envRaw = sc['EnvironmentVariables'];
  const envObj = asObject(envRaw);
  // A whole-map intrinsic (e.g. Fn::If) is not a variable named `Fn::If`.
  const envKeys = envObj ? Object.keys(envObj) : [];
  const env =
    envKeys.length === 1 && (envKeys[0] === 'Ref' || envKeys[0]!.startsWith('Fn::'))
      ? undefined
      : envObj;
  const logGroup = asObject(asObject(sc['TelemetryConfig'])?.['LoggingConfig'])?.['LogGroup'];
  return {
    environmentVariables: env,
    environmentUnreadable: envRaw !== undefined && env === undefined,
    executionRoleArn: sc['ExecutionRoleArn'],
    egressNetworkConnectorArn: sc['EgressNetworkConnectorArn'],
    timeoutSeconds: typeof sc['TimeoutSeconds'] === 'number' ? sc['TimeoutSeconds'] : undefined,
    logGroup: typeof logGroup === 'string' && logGroup.length > 0 ? logGroup : undefined,
  };
}

export function buildWebFunctionLambdaView(
  resolved: ResolvedWebFunction,
  config: WebFunctionServiceConfig,
  runtime: string
): ResolvedZipLambda {
  return {
    kind: 'zip',
    stack: resolved.stack,
    logicalId: resolved.revisionLogicalId,
    resource: {
      Type: resolved.revision.Type,
      Properties: {
        ...(config.environmentVariables !== undefined && {
          Environment: { Variables: config.environmentVariables },
        }),
        // Role lets a bare --assume-role resolve an intrinsic ExecutionRoleArn from deployed
        // state.
        ...(config.executionRoleArn !== undefined && { Role: config.executionRoleArn }),
      },
      ...(resolved.revision.Metadata !== undefined && { Metadata: resolved.revision.Metadata }),
    },
    memoryMb: 128,
    timeoutSec: config.timeoutSeconds ?? 0,
    layers: [],
    runtime,
    handler: '',
    codePath: null,
    architecture: 'arm64',
  };
}

export function webFunctionAssumeRole(
  assumeRole: string | boolean | undefined,
  config: WebFunctionServiceConfig
): string | boolean | undefined {
  if (assumeRole === true && isIamRoleArn(config.executionRoleArn)) {
    return config.executionRoleArn;
  }
  return assumeRole;
}

/**
 * AWS_LAMBDA_HTTP_ENDPOINT is set last: a declared value must not move the server off the
 * published port.
 */
export function finalizeWebFunctionEnv(
  lambdaEnv: Readonly<Record<string, string>>,
  opts: {
    functionName: string;
    containerPort: number;
    timeoutSeconds: number | undefined;
    logGroup: string | undefined;
  }
): { env: Record<string, string>; replacedHttpEndpoint: boolean } {
  const env: Record<string, string> = { ...lambdaEnv };
  delete env['AWS_LAMBDA_FUNCTION_MEMORY_SIZE'];
  delete env['AWS_LAMBDA_FUNCTION_VERSION'];
  delete env['AWS_LAMBDA_FUNCTION_TIMEOUT'];
  env['AWS_LAMBDA_FUNCTION_NAME'] = opts.functionName;
  env['AWS_LAMBDA_LOG_GROUP_NAME'] = opts.logGroup ?? `/aws/lambda/${opts.functionName}`;
  if (opts.timeoutSeconds !== undefined) {
    env['AWS_LAMBDA_FUNCTION_TIMEOUT'] = String(opts.timeoutSeconds);
  }
  const replacedHttpEndpoint = Object.hasOwn(lambdaEnv, WEB_FUNCTION_HTTP_ENDPOINT_ENV);
  env[WEB_FUNCTION_HTTP_ENDPOINT_ENV] = `0.0.0.0:${opts.containerPort}`;
  return { env, replacedHttpEndpoint };
}

export function webFunctionFidelityWarnings(
  resolved: ResolvedWebFunction,
  config: WebFunctionServiceConfig
): string[] {
  const out: string[] = [];
  const rev = displayIdent(resolved.revisionLogicalId);
  if (config.egressNetworkConnectorArn !== undefined) {
    out.push(
      `Revision ${rev} sets ServiceConfig.EgressNetworkConnectorArn; the network connector is ` +
        `not emulated, so the container reaches the network through Docker's default bridge.`
    );
  }
  if (config.environmentUnreadable) {
    out.push(
      `Revision ${rev} declares ServiceConfig.EnvironmentVariables as an intrinsic rather than a ` +
        `map; none of its variables reach the container. Supply them with --env-vars.`
    );
  }
  const endpoint = resolved.endpoint;
  if (endpoint) {
    const ep = displayIdent(endpoint.logicalId);
    if (endpoint.endpointType !== undefined && endpoint.endpointType !== HOME_REGION_ENDPOINT) {
      out.push(
        `Endpoint ${ep} has EndpointType ${displayIdent(endpoint.endpointType)}; only a single ` +
          `${HOME_REGION_ENDPOINT} endpoint is reproduced, on one local port.`
      );
    }
    const routed = endpoint.weights.filter((w) => w.weight > 0);
    if (routed.length > 1) {
      out.push(
        `Endpoint ${ep} splits traffic across ${routed.length} revisions; weighted routing is ` +
          `not emulated — every request goes to revision ${rev}.`
      );
    }
  }
  return out;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** For `start-web-function`, which fronts such an endpoint with the SigV4 gate. */
export function webFunctionIamGateWarning(endpoint: {
  logicalId: string;
  authType?: string | undefined;
}): string {
  return (
    `Endpoint ${displayIdent(endpoint.logicalId)} has AuthType ${displayIdent(endpoint.authType ?? '(none)')}, so Lambda ` +
    `authenticates every request with IAM: locally a request reaches the server only when ` +
    `it is SigV4-signed with the AWS credentials cdk-local resolves and carries ` +
    `X-Amz-Content-SHA256; anything else answers 403. IAM policies are not evaluated.`
  );
}

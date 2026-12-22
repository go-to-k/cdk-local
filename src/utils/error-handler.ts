import { getLogger } from './logger.js';
import { displayIdent } from './ident-display.js';

export class CdkLocalError extends Error {
  public readonly code: string;
  public readonly cause: Error | undefined;

  constructor(message: string, code: string, cause?: Error) {
    super(message);
    this.code = code;
    this.cause = cause;
    this.name = 'CdkLocalError';
    Object.setPrototypeOf(this, CdkLocalError.prototype);
  }
}

export class LocalInvokeBuildError extends CdkLocalError {
  constructor(message: string, cause?: Error) {
    super(message, 'LOCAL_INVOKE_BUILD_ERROR', cause);
    this.name = 'LocalInvokeBuildError';
    Object.setPrototypeOf(this, LocalInvokeBuildError.prototype);
  }
}

export class RouteDiscoveryError extends CdkLocalError {
  constructor(message: string, cause?: Error) {
    super(message, 'ROUTE_DISCOVERY_ERROR', cause);
    this.name = 'RouteDiscoveryError';
    Object.setPrototypeOf(this, RouteDiscoveryError.prototype);
  }
}

export class LocalStartServiceError extends CdkLocalError {
  constructor(message: string, cause?: Error) {
    super(message, 'LOCAL_START_SERVICE_ERROR', cause);
    this.name = 'LocalStartServiceError';
    Object.setPrototypeOf(this, LocalStartServiceError.prototype);
  }
}

export class TargetSelectionCancelledError extends CdkLocalError {
  public readonly silent = true;
  public readonly exitCode = 130;
  constructor() {
    super('Target selection cancelled.', 'TARGET_SELECTION_CANCELLED');
    this.name = 'TargetSelectionCancelledError';
    Object.setPrototypeOf(this, TargetSelectionCancelledError.prototype);
  }
}

export class InteractiveTtyRequiredError extends CdkLocalError {
  constructor(message: string) {
    super(message, 'INTERACTIVE_TTY_REQUIRED');
    this.name = 'InteractiveTtyRequiredError';
    Object.setPrototypeOf(this, InteractiveTtyRequiredError.prototype);
  }
}

export function isCdkLocalError(error: unknown): error is CdkLocalError {
  return error instanceof CdkLocalError;
}

export function formatError(error: unknown): string {
  if (isCdkLocalError(error)) {
    let message = `${error.name}: ${error.message}`;
    if (error.cause) {
      message += `\nCaused by: ${error.cause.message}`;
    }
    return message;
  }

  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }

  return String(error);
}

export function handleError(error: unknown): never {
  const logger = getLogger();
  const silent =
    error instanceof CdkLocalError && (error as CdkLocalError & { silent?: boolean }).silent;
  if (!silent) {
    logger.error(formatError(error));
  }

  if (error instanceof Error && error.stack) {
    logger.debug('Stack trace:', error.stack);
  }

  const customExitCode =
    error instanceof CdkLocalError
      ? (error as CdkLocalError & { exitCode?: number }).exitCode
      : undefined;
  const exitCode = typeof customExitCode === 'number' ? customExitCode : 1;
  process.exit(exitCode);
}

export function withErrorHandling<Args extends unknown[], Return extends Promise<void> | void>(
  fn: (...args: Args) => Return
): (...args: Args) => Promise<void> {
  return async (...args: Args): Promise<void> => {
    try {
      await fn(...args);
    } catch (error) {
      handleError(error);
    }
  };
}

export interface NormalizeAwsErrorContext {
  bucket?: string;
  operation?: string;
}

export function normalizeAwsError(err: unknown, context: NormalizeAwsErrorContext = {}): Error {
  if (!(err instanceof Error)) {
    return new Error(String(err));
  }

  const isUnknown = err.name === 'Unknown' || err.message === 'UnknownError';
  if (!isUnknown) return err;

  const meta = (err as { $metadata?: { httpStatusCode?: number } }).$metadata;
  const status = meta?.httpStatusCode;
  const bucket = context.bucket === undefined ? '<unknown bucket>' : displayIdent(context.bucket);
  const operation = context.operation ?? 'operation';

  switch (status) {
    case 301: {
      const responseHeaders = (err as { $response?: { headers?: Record<string, string> } })
        .$response?.headers;
      const region =
        responseHeaders?.['x-amz-bucket-region'] ?? responseHeaders?.['X-Amz-Bucket-Region'];
      const where = region ? ` (in ${region})` : '';
      return new Error(
        `Bucket ${bucket}${where} is in a different region than the client. ` +
          `cdk-local resolves this automatically; if you see this message, please report it.`
      );
    }
    case 403:
      return new Error(`Access denied to bucket ${bucket}. Verify credentials and bucket policy.`);
    case 404:
      return new Error(`Bucket ${bucket} does not exist.`);
    default: {
      const statusStr = status !== undefined ? `HTTP ${status}` : 'unknown HTTP status';
      return new Error(
        `S3 error during ${operation} on ${bucket} (${statusStr}). ` + `See CloudTrail for details.`
      );
    }
  }
}

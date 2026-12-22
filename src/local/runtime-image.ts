import { getEmbedConfig } from './embed-config.js';
import { displayIdent } from '../utils/ident-display.js';

interface RuntimeSpec {
  readonly image: string;
  /** `null`: the runtime cannot run from a single inline source file. */
  readonly fileExtension: string | null;
}

const SUPPORTED_RUNTIMES: Readonly<Record<string, RuntimeSpec>> = {
  'nodejs18.x': { image: 'public.ecr.aws/lambda/nodejs:18', fileExtension: '.js' },
  'nodejs20.x': { image: 'public.ecr.aws/lambda/nodejs:20', fileExtension: '.js' },
  'nodejs22.x': { image: 'public.ecr.aws/lambda/nodejs:22', fileExtension: '.js' },
  'nodejs24.x': { image: 'public.ecr.aws/lambda/nodejs:24', fileExtension: '.js' },
  'python3.11': { image: 'public.ecr.aws/lambda/python:3.11', fileExtension: '.py' },
  'python3.12': { image: 'public.ecr.aws/lambda/python:3.12', fileExtension: '.py' },
  'python3.13': { image: 'public.ecr.aws/lambda/python:3.13', fileExtension: '.py' },
  'python3.14': { image: 'public.ecr.aws/lambda/python:3.14', fileExtension: '.py' },
  'ruby3.2': { image: 'public.ecr.aws/lambda/ruby:3.2', fileExtension: '.rb' },
  'ruby3.3': { image: 'public.ecr.aws/lambda/ruby:3.3', fileExtension: '.rb' },
  'java8.al2': { image: 'public.ecr.aws/lambda/java:8.al2', fileExtension: null },
  java11: { image: 'public.ecr.aws/lambda/java:11', fileExtension: null },
  java17: { image: 'public.ecr.aws/lambda/java:17', fileExtension: null },
  java21: { image: 'public.ecr.aws/lambda/java:21', fileExtension: null },
  dotnet6: { image: 'public.ecr.aws/lambda/dotnet:6', fileExtension: null },
  dotnet8: { image: 'public.ecr.aws/lambda/dotnet:8', fileExtension: null },
  'provided.al2': { image: 'public.ecr.aws/lambda/provided:al2', fileExtension: null },
  'provided.al2023': { image: 'public.ecr.aws/lambda/provided:al2023', fileExtension: null },
};

export class UnsupportedRuntimeError extends Error {
  public readonly runtime: string;

  constructor(runtime: string, message: string) {
    super(message);
    this.runtime = runtime;
    this.name = 'UnsupportedRuntimeError';
    Object.setPrototypeOf(this, UnsupportedRuntimeError.prototype);
  }
}

export function resolveRuntimeImage(runtime: string): string {
  return resolveRuntimeSpec(runtime).image;
}

export function resolveRuntimeFileExtension(runtime: string): string {
  const spec = resolveRuntimeSpec(runtime);
  if (spec.fileExtension === null) {
    throw new UnsupportedRuntimeError(
      runtime,
      `Inline 'Code.ZipFile' is not supported for runtime ${displayIdent(runtime)}. ` +
        'The Lambda Handler shape for this runtime names a compiled artifact (a JVM class, a .NET assembly, or — for the OS-only `provided.*` runtimes — an arbitrary `bootstrap` binary) that cannot be expressed as a single inline source file. ' +
        'Use `lambda.Code.fromAsset(<dir>)` with a directory containing the compiled output (.class hierarchy / JAR / DLL / native binary).'
    );
  }
  return spec.fileExtension;
}

export function resolveRuntimeSpec(runtime: string): RuntimeSpec {
  if (typeof runtime !== 'string' || runtime.length === 0) {
    throw new UnsupportedRuntimeError(
      String(runtime),
      'Lambda function has no Runtime property. This branch is only reached for ZIP Lambdas; container-image Lambdas (Code.ImageUri) take a different code path that does not consult the Runtime property.'
    );
  }

  const spec = SUPPORTED_RUNTIMES[runtime];
  if (spec) return spec;

  if (runtime === 'go1.x') {
    throw new UnsupportedRuntimeError(
      runtime,
      `Runtime 'go1.x' was deprecated by AWS Lambda on 2024-01-08 and is no longer available. ` +
        'Migrate to the OS-only runtime: build your Go program as a `bootstrap` binary and set the CDK runtime to `lambda.Runtime.PROVIDED_AL2023` (or `lambda.Runtime.PROVIDED_AL2`). ' +
        'See https://docs.aws.amazon.com/lambda/latest/dg/lambda-golang.html'
    );
  }

  throw new UnsupportedRuntimeError(
    runtime,
    `Unknown runtime ${displayIdent(runtime)}. ${getEmbedConfig().cliName} invoke supports nodejs18.x / nodejs20.x / nodejs22.x / nodejs24.x / python3.11 / python3.12 / python3.13 / python3.14 / ruby3.2 / ruby3.3 / java8.al2 / java11 / java17 / java21 / dotnet6 / dotnet8 / provided.al2 / provided.al2023.`
  );
}

export function isSupportedRuntime(runtime: string): boolean {
  return runtime in SUPPORTED_RUNTIMES;
}

/**
 * `provided.*` images run `/var/runtime/bootstrap` and RIE does not stage it there, so mount at
 * `/var/runtime`, not `/var/task`.
 */
export function resolveRuntimeCodeMountPath(runtime: string): string {
  resolveRuntimeSpec(runtime);
  if (runtime === 'provided.al2' || runtime === 'provided.al2023') {
    return '/var/runtime';
  }
  return '/var/task';
}

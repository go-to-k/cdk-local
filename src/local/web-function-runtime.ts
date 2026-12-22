import { existsSync } from 'fs';
import { isAbsolute, posix, relative, resolve, sep } from 'path';
import { CdkLocalError } from '../utils/error-handler.js';
import { displayIdent } from '../utils/ident-display.js';
import { displayUntrustedValue } from '../utils/assembly-path.js';
import { getEmbedConfig } from './embed-config.js';

/**
 * The Lambda base image's entrypoint is the Runtime Interface Emulator, so each row must override
 * `--entrypoint`.
 */
export interface WebFunctionRuntimeSpec {
  runtime: string;
  baseImage: string;
  codeMountPath: string;
  architectures: readonly ('arm64' | 'x86_64')[];
  buildStart(
    env: Readonly<Record<string, string>>,
    codeDir: string,
    deps?: { fileExists?: (path: string) => boolean }
  ): WebFunctionStartCommand;
}

export interface WebFunctionStartCommand {
  entryPoint: string[];
  cmd: string[];
  label: string;
}

const NODE_CODE_MOUNT = '/var/task';
const NODE_ENTRYPOINT_ENV = 'AWS_LAMBDA_NODEJS_ENTRYPOINT';
const NODE_DEFAULT_ENTRY = 'index.js';

export function buildNodeEntryFileStart(
  runtime: string,
  env: Readonly<Record<string, string>>,
  codeDir: string,
  fileExists: (path: string) => boolean = existsSync
): WebFunctionStartCommand {
  const configured = env[NODE_ENTRYPOINT_ENV];
  const entryFile =
    configured !== undefined && configured.length > 0 ? configured : NODE_DEFAULT_ENTRY;
  const hostPath = resolve(codeDir, entryFile);
  const rel = relative(codeDir, hostPath);
  if (
    isAbsolute(entryFile) ||
    rel === '' ||
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel)
  ) {
    throw new CdkLocalError(
      `${NODE_ENTRYPOINT_ENV}=${displayUntrustedValue(entryFile)} must name a file inside the ` +
        `code bundle, relative to its root.`,
      'LOCAL_START_WEB_FUNCTION_ENTRYPOINT_OUTSIDE_BUNDLE'
    );
  }
  if (!fileExists(hostPath)) {
    throw new CdkLocalError(
      `The ${runtime} web function entry file ${displayUntrustedValue(entryFile)} was not ` +
        `found in the code bundle ${displayUntrustedValue(codeDir)}. The runtime loads ` +
        `${NODE_DEFAULT_ENTRY} from the package root unless ${NODE_ENTRYPOINT_ENV} names ` +
        `another file.`,
      'LOCAL_START_WEB_FUNCTION_ENTRYPOINT_MISSING'
    );
  }
  const posixRel = sep === '\\' ? rel.split('\\').join('/') : rel;
  return {
    entryPoint: ['/var/lang/bin/node'],
    cmd: [posix.join(NODE_CODE_MOUNT, posixRel)],
    label: entryFile,
  };
}

export const WEB_FUNCTION_RUNTIMES: Readonly<Record<string, WebFunctionRuntimeSpec>> = {
  'nodejs24.x': {
    runtime: 'nodejs24.x',
    baseImage: 'public.ecr.aws/lambda/nodejs:24',
    codeMountPath: NODE_CODE_MOUNT,
    architectures: ['arm64'],
    buildStart: (env, codeDir, deps) =>
      buildNodeEntryFileStart('nodejs24.x', env, codeDir, deps?.fileExists),
  },
};

export function supportedWebFunctionRuntimes(
  table: Readonly<Record<string, WebFunctionRuntimeSpec>> = WEB_FUNCTION_RUNTIMES
): string[] {
  return Object.keys(table).sort();
}

export function resolveWebFunctionRuntime(
  runtime: string,
  table: Readonly<Record<string, WebFunctionRuntimeSpec>> = WEB_FUNCTION_RUNTIMES
): WebFunctionRuntimeSpec {
  const spec = Object.hasOwn(table, runtime) ? table[runtime] : undefined;
  if (!spec) {
    throw new CdkLocalError(
      `Web function runtime ${displayIdent(runtime)} is not supported by ` +
        `${getEmbedConfig().cliName} start-web-function yet. Supported: ` +
        `${supportedWebFunctionRuntimes(table).join(', ')}.`,
      'LOCAL_START_WEB_FUNCTION_UNSUPPORTED_RUNTIME'
    );
  }
  return spec;
}

export function defaultWebFunctionPlatform(spec: WebFunctionRuntimeSpec): string {
  return spec.architectures[0] === 'x86_64' ? 'linux/amd64' : 'linux/arm64';
}

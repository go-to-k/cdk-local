import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDockerStreaming } from '../utils/docker-cmd.js';
import { LocalInvokeBuildError } from '../utils/error-handler.js';
import { getLogger } from '../utils/logger.js';
import { displayUntrustedValue } from '../utils/assembly-path.js';
import { isImageInLocalCache } from './ecr-puller.js';
import { getEmbedConfig } from './embed-config.js';
import { displayIdent, displayToolOutput } from '../utils/ident-display.js';

const RUNTIME_BASE_IMAGES: Record<string, string> = {
  PYTHON_3_10: 'public.ecr.aws/docker/library/python:3.10-slim',
  PYTHON_3_11: 'public.ecr.aws/docker/library/python:3.11-slim',
  PYTHON_3_12: 'public.ecr.aws/docker/library/python:3.12-slim',
  PYTHON_3_13: 'public.ecr.aws/docker/library/python:3.13-slim',
  PYTHON_3_14: 'public.ecr.aws/docker/library/python:3.14-slim',
  NODE_22: 'public.ecr.aws/docker/library/node:22-slim',
};

export const SUPPORTED_CODE_RUNTIMES = Object.keys(RUNTIME_BASE_IMAGES);

export interface BuildAgentCoreCodeImageOptions {
  sourceDir: string;
  runtime: string;
  entryPoint: string[];
  architecture: 'x86_64' | 'arm64';
  noBuild?: boolean;
}

/** The source dir is the cdk.out asset: never write into it. */
export async function buildAgentCoreCodeImage(
  options: BuildAgentCoreCodeImageOptions
): Promise<string> {
  const logger = getLogger();
  const base = RUNTIME_BASE_IMAGES[options.runtime];
  if (!base) {
    throw new LocalInvokeBuildError(
      `AgentCore CodeConfiguration runtime ${displayIdent(options.runtime)} is not supported for local execution. ` +
        `Supported runtimes: ${SUPPORTED_CODE_RUNTIMES.join(', ')}.`
    );
  }

  const isNode = options.runtime.startsWith('NODE');
  await warnIfDependenciesNotVendored(options.sourceDir, options.runtime, isNode, logger);
  const dockerfile = renderCodeDockerfile(base, options.entryPoint, isNode);
  const tag = computeCodeImageTag(
    options.sourceDir,
    options.runtime,
    options.entryPoint,
    dockerfile,
    options.architecture
  );
  const platform = options.architecture === 'x86_64' ? 'linux/amd64' : 'linux/arm64';

  if (options.noBuild === true) {
    logger.info(`Skipping docker build (--no-build). Verifying ${tag} is in local registry...`);
    if (!(await isImageInLocalCache(tag))) {
      throw new LocalInvokeBuildError(
        `image ${displayIdent(tag)} not in local registry and --no-build is set; ` +
          'remove --no-build or run the build manually first.'
      );
    }
    return tag;
  }

  logger.info(
    `Building agent image from source (runtime=${options.runtime}, platform=${platform})...`
  );
  logger.debug(`Local tag: ${tag}`);

  const buildDir = await mkdtemp(
    join(tmpdir(), `${getEmbedConfig().resourceNamePrefix}-agentcore-code-`)
  );
  const dockerfilePath = join(buildDir, 'Dockerfile');
  try {
    await writeFile(dockerfilePath, dockerfile, 'utf-8');
    await runDockerStreaming(
      ['build', '--platform', platform, '--tag', tag, '--file', dockerfilePath, options.sourceDir],
      { progressLabel: `Building agent image (runtime=${options.runtime})` }
    );
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr?.trim();
    throw new LocalInvokeBuildError(
      `docker build failed for AgentCore code artifact (${displayUntrustedValue(options.sourceDir)})${stderr ? `: ${displayToolOutput(stderr)}` : ''}`
    );
  } finally {
    await rm(buildDir, { recursive: true, force: true }).catch(() => undefined);
  }
  return tag;
}

/** Never install deps: the managed runtime resolves them only from the bundle, so match deploy. */
export function renderCodeDockerfile(base: string, entryPoint: string[], isNode: boolean): string {
  return (
    [
      `FROM ${base}`,
      'WORKDIR /app',
      'COPY . /app',
      'EXPOSE 8080',
      `CMD ${JSON.stringify(toCmdArgv(entryPoint, isNode))}`,
    ].join('\n') + '\n'
  );
}

async function warnIfDependenciesNotVendored(
  sourceDir: string,
  runtime: string,
  isNode: boolean,
  logger: ReturnType<typeof getLogger>
): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(sourceDir);
  } catch {
    return;
  }
  const has = (name: string): boolean => entries.includes(name);

  if (isNode) {
    if (has('package.json') && !has('node_modules')) {
      logger.warn(
        `AgentCore code bundle ${displayUntrustedValue(sourceDir)} declares package.json but does not vendor node_modules. ` +
          'The AgentCore managed runtime does NOT install dependencies at runtime, so the deployed agent ' +
          "will fail to resolve them. Vendor dependencies into the bundle (e.g. 'npm install --omit=dev' " +
          'in the bundle dir) so the deploy artifact is self-contained. cdk-local runs the bundle as-is to ' +
          'match the deployed runtime.'
      );
    }
    return;
  }

  const manifest = await pythonManifestDeclaringDeps(sourceDir, entries);
  const vendored = entries.some((e) => e.endsWith('.dist-info'));
  if (manifest && !vendored) {
    const pyVersion = runtime.replace('PYTHON_', '').replace('_', '.');
    logger.warn(
      `AgentCore code bundle ${displayUntrustedValue(sourceDir)} declares ${manifest} but does not vendor its dependencies. ` +
        'The AgentCore managed runtime does NOT install dependencies at runtime, so the deployed agent will ' +
        'fail with ModuleNotFoundError. Vendor arm64 wheels into the bundle, e.g.:\n' +
        `  uv pip install --python-platform aarch64-manylinux2014 --python-version ${pyVersion} --target <bundle-dir> -r requirements.txt\n` +
        'cdk-local runs the bundle as-is to match the deployed runtime.'
    );
  }
}

export function toCmdArgv(entryPoint: string[], isNode: boolean): string[] {
  const first = entryPoint[0] ?? '';
  const isScript = isNode ? /\.[cm]?js$/.test(first) : /\.py$/.test(first);
  if (!isScript) return entryPoint;
  return [isNode ? 'node' : 'python', ...entryPoint];
}

async function pythonManifestDeclaringDeps(
  sourceDir: string,
  entries: string[]
): Promise<string | undefined> {
  if (entries.includes('requirements.txt')) {
    const content = await readFile(join(sourceDir, 'requirements.txt'), 'utf-8').catch(() => '');
    const declares = content.split(/\r?\n/).some((line) => {
      const t = line.trim();
      return t.length > 0 && !t.startsWith('#') && !t.startsWith('-');
    });
    if (declares) return 'requirements.txt';
  }
  if (entries.includes('pyproject.toml')) {
    const content = await readFile(join(sourceDir, 'pyproject.toml'), 'utf-8').catch(() => '');
    const declares =
      /dependencies\s*=\s*\[\s*["']/.test(content) ||
      content.includes('[tool.poetry.dependencies]');
    if (declares) return 'pyproject.toml';
  }
  return undefined;
}

/**
 * Always pass `architecture` so an image built for one is never reused for the other; it is
 * optional only to keep the exported signature source-compatible.
 */
export function computeCodeImageTag(
  sourceDir: string,
  runtime: string,
  entryPoint: string[],
  dockerfile: string,
  architecture?: 'x86_64' | 'arm64'
): string {
  const parts = [sourceDir, runtime, entryPoint.join(' '), dockerfile];
  if (architecture !== undefined) parts.push(`architecture=${architecture}`);
  const hash = createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 16);
  return `${getEmbedConfig().resourceNamePrefix}-agentcore-code-${hash}`;
}

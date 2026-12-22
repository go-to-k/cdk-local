import {
  existsSync,
  statSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  chmodSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';
import { unzipSync } from 'fflate';
import type { StackInfo } from '../synthesis/assembly-reader.js';
import type { TemplateResource } from '../types/resource.js';
import { buildCdkPathIndex, resolveCdkPathToLogicalIds } from '../cli/cdk-path.js';
import { describeStacks, selectTargetStack } from '../cli/stack-matcher.js';
import {
  derivePartitionAndUrlSuffix,
  derivePseudoParametersFromRegion,
  tryResolveImageFnJoin,
} from './intrinsic-image.js';
import { stringifyValue } from '../utils/stringify.js';
import {
  absoluteAssemblyPathEscape,
  displayUntrustedValue,
  renderAssemblyPathEscape,
  resolveAssemblyPath,
} from '../utils/assembly-path.js';
import { getLogger } from '../utils/logger.js';
import { getEmbedConfig } from './embed-config.js';
import { displayIdent, displayStackName } from '../utils/ident-display.js';
import { withNestedDescendants } from '../synthesis/nested-stacks.js';

export type ResolvedLambda = ResolvedZipLambda | ResolvedImageLambda;

interface ResolvedLambdaBase {
  stack: StackInfo;
  logicalId: string;
  resource: TemplateResource;
  memoryMb: number;
  timeoutSec: number;
  /** Template order matters: on file collisions the last layer wins. */
  layers: ResolvedLambdaLayer[];
  /** `/tmp` size in MiB. */
  ephemeralStorageMb?: number;
}

export type ResolvedLambdaLayer = ResolvedAssetLambdaLayer | ResolvedArnLambdaLayer;

export interface ResolvedAssetLambdaLayer {
  kind: 'asset';
  logicalId: string;
  assetPath: string;
}

export interface ResolvedArnLambdaLayer {
  kind: 'arn';
  logicalId: string;
  arn: string;
  region: string;
  accountId: string;
  name: string;
  version: string;
}

export interface ResolvedZipLambda extends ResolvedLambdaBase {
  kind: 'zip';
  runtime: string;
  handler: string;
  /** null for inline `Code.ZipFile` functions; the command layer materializes a temp dir. */
  codePath: string | null;
  inlineCode?: string;
  architecture: 'x86_64' | 'arm64';
}

export interface ResolvedImageLambda extends ResolvedLambdaBase {
  kind: 'image';
  /** May still contain `${AWS::*}` placeholders, substituted at the lookup site. */
  imageUri: string;
  /** An empty `entryPoint` array means the image's default entrypoint. */
  imageConfig: {
    command?: string[];
    entryPoint?: string[];
    workingDirectory?: string;
  };
  architecture: 'x86_64' | 'arm64';
}

export function resolveLambdaArchitecture(
  props: Record<string, unknown>,
  logicalId: string
): 'x86_64' | 'arm64' {
  const arches = props['Architectures'];
  if (Array.isArray(arches) && arches.length > 0) {
    const first: unknown = arches[0];
    if (first === 'arm64') return 'arm64';
    if (first === 'x86_64') return 'x86_64';
    throw new LocalInvokeResolutionError(
      `Lambda ${displayIdent(logicalId)} has unsupported Architectures value ${displayIdent(String(first))}. ` +
        `${getEmbedConfig().cliName} supports x86_64 and arm64.`
    );
  }
  return 'x86_64';
}

export class LocalInvokeResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocalInvokeResolutionError';
    Object.setPrototypeOf(this, LocalInvokeResolutionError.prototype);
  }
}

export interface ParsedTarget {
  stackPattern: string | null;
  pathOrId: string;
  isPath: boolean;
}

export function parseTarget(target: string): ParsedTarget {
  if (typeof target !== 'string' || target.length === 0) {
    throw new LocalInvokeResolutionError(
      "Empty target. Pass a CDK display path (e.g. 'MyStack/MyApi/Handler') or stack-qualified logical ID (e.g. 'MyStack:MyApiHandler1234ABCD')."
    );
  }

  const colonIdx = target.indexOf(':');
  const slashIdx = target.indexOf('/');
  if (colonIdx > 0 && (slashIdx === -1 || colonIdx < slashIdx)) {
    const stackPattern = target.substring(0, colonIdx);
    const pathOrId = target.substring(colonIdx + 1);
    if (pathOrId.length === 0) {
      throw new LocalInvokeResolutionError(`Target '${target}' has no logical ID after ':'.`);
    }
    return { stackPattern, pathOrId, isPath: pathOrId.includes('/') };
  }

  if (slashIdx > 0) {
    return { stackPattern: target.substring(0, slashIdx), pathOrId: target, isPath: true };
  }

  return { stackPattern: null, pathOrId: target, isPath: false };
}

export function resolveLambdaTarget(target: string, stacks: StackInfo[]): ResolvedLambda {
  if (stacks.length === 0) {
    throw new LocalInvokeResolutionError('No stacks found in the synthesized assembly.');
  }

  const parsed = parseTarget(target);
  const stack = pickStack(parsed, stacks, target);

  const template = stack.template;
  const resources = template.Resources ?? {};

  let match: { logicalId: string; resource: TemplateResource } | undefined;

  if (parsed.isPath) {
    const index = buildCdkPathIndex(template);
    const resolvedPaths = resolveCdkPathToLogicalIds(parsed.pathOrId, index);

    const lambdaMatches = resolvedPaths.filter(
      ({ logicalId }) => resources[logicalId]?.Type === 'AWS::Lambda::Function'
    );

    if (lambdaMatches.length === 0) {
      throw notFoundError(target, stack, withNestedDescendants([stack], stacks));
    }
    if (lambdaMatches.length > 1) {
      throw new LocalInvokeResolutionError(
        `Target '${target}' matches ${lambdaMatches.length} Lambda functions in ${displayStackName(stack.stackName)}: ` +
          lambdaMatches.map((m) => displayIdent(m.logicalId, { listMember: true })).join(', ') +
          '. Refine the path or use the stack:LogicalId form.'
      );
    }
    const m = lambdaMatches[0]!;
    match = { logicalId: m.logicalId, resource: resources[m.logicalId]! };
  } else {
    const resource = resources[parsed.pathOrId];
    if (!resource) {
      throw notFoundError(target, stack, withNestedDescendants([stack], stacks));
    }
    match = { logicalId: parsed.pathOrId, resource };
  }

  const { logicalId, resource } = match;

  if (resource.Type !== 'AWS::Lambda::Function') {
    if (resource.Type.startsWith('Custom::')) {
      throw new LocalInvokeResolutionError(
        `Resource ${displayIdent(logicalId)} in ${displayStackName(stack.stackName)} is a Custom Resource (${displayIdent(resource.Type)}), not a Lambda function. ` +
          `Custom Resources are invoked by the deploy framework, not by users. ` +
          `If you want to test the underlying handler, target the ServiceToken Lambda directly.`
      );
    }
    throw new LocalInvokeResolutionError(
      `Resource ${displayIdent(logicalId)} in ${displayStackName(stack.stackName)} is ${displayIdent(resource.Type)}, not a Lambda function. ` +
        `${getEmbedConfig().cliName} only invokes AWS::Lambda::Function resources.`
    );
  }

  return extractLambdaProperties(stack, logicalId, resource, resources);
}

function pickStack(parsed: ParsedTarget, stacks: StackInfo[], target: string): StackInfo {
  const selection = selectTargetStack(parsed, target, stacks);
  switch (selection.kind) {
    case 'found':
      return selection.stack;
    case 'no-prefix':
      throw new LocalInvokeResolutionError(
        `Multiple stacks in app, target '${parsed.pathOrId}' is missing a stack prefix. ` +
          `Use 'StackName:${parsed.pathOrId}' or 'StackName/...' (path form). ` +
          `Available stacks: ${describeStacks(stacks)}.`
      );
    case 'not-found':
      throw new LocalInvokeResolutionError(
        `Stack '${selection.pattern}' not found. Available stacks: ${describeStacks(stacks)}.`
      );
    case 'ambiguous':
      throw new LocalInvokeResolutionError(
        `Stack pattern '${selection.pattern}' matched ${selection.matched.length} stacks: ` +
          describeStacks(selection.matched) +
          ". Use a more specific pattern, or the stack's display path (path form)."
      );
  }
}

function extractLambdaProperties(
  stack: StackInfo,
  logicalId: string,
  resource: TemplateResource,
  resources: Record<string, TemplateResource>
): ResolvedLambda {
  const props = resource.Properties ?? {};
  const memoryMb = typeof props['MemorySize'] === 'number' ? props['MemorySize'] : 128;
  const timeoutSec = typeof props['Timeout'] === 'number' ? props['Timeout'] : 3;
  const ephemeralStorageMb = extractEphemeralStorageMb(props, logicalId);

  const code = (props['Code'] ?? {}) as Record<string, unknown>;
  const imageUri = extractImageUri(
    code['ImageUri'],
    logicalId,
    stack.stackName,
    resources,
    stack.region
  );

  if (imageUri !== undefined) {
    return extractImageLambdaProperties({
      stack,
      logicalId,
      resource,
      memoryMb,
      timeoutSec,
      props,
      imageUri,
      ...(ephemeralStorageMb !== undefined && { ephemeralStorageMb }),
    });
  }

  const runtime = typeof props['Runtime'] === 'string' ? props['Runtime'] : '';
  const handler = typeof props['Handler'] === 'string' ? props['Handler'] : '';

  if (!runtime) {
    throw new LocalInvokeResolutionError(
      `Lambda ${displayIdent(logicalId)} has no Runtime property and no Code.ImageUri. ` +
        `${getEmbedConfig().productName} cannot tell if this is a ZIP or a container Lambda.`
    );
  }
  if (!handler) {
    throw new LocalInvokeResolutionError(
      `Lambda ${displayIdent(logicalId)} has no Handler property.`
    );
  }

  const inlineCode = typeof code['ZipFile'] === 'string' ? code['ZipFile'] : undefined;

  let codePath: string | null = null;
  if (!inlineCode) {
    codePath = resolveAssetCodePath(stack, logicalId, resource, { allowZip: true });
  }

  const layers = resolveLambdaLayers(stack, logicalId, props);
  const architecture = resolveLambdaArchitecture(props, logicalId);

  return {
    kind: 'zip',
    stack,
    logicalId,
    resource,
    runtime,
    handler,
    memoryMb,
    timeoutSec,
    codePath,
    layers,
    architecture,
    ...(ephemeralStorageMb !== undefined && { ephemeralStorageMb }),
    ...(inlineCode !== undefined && { inlineCode }),
  };
}

/** Values below AWS's 512 MiB minimum are deliberately accepted, for local testing. */
export function extractEphemeralStorageMb(
  props: Record<string, unknown>,
  logicalId: string
): number | undefined {
  const raw = props['EphemeralStorage'];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const size = (raw as Record<string, unknown>)['Size'];
  if (typeof size !== 'number') {
    void logicalId;
    return undefined;
  }
  if (!Number.isFinite(size) || size < 1) return undefined;
  if (size > 10240) {
    throw new LocalInvokeResolutionError(
      `Lambda ${displayIdent(logicalId)} has Properties.EphemeralStorage.Size = ${size} MiB, ` +
        'which exceeds the AWS limit of 10240 MiB. AWS would reject the function at deploy time; ' +
        'cap the value to <= 10240 (10 GiB) and retry.'
    );
  }
  // docker's `--tmpfs size=` accepts integers only.
  return Math.floor(size);
}

function extractImageUri(
  value: unknown,
  logicalId: string,
  stackName: string,
  resources: Record<string, TemplateResource>,
  region: string | undefined
): string | undefined {
  if (typeof value === 'string' && value.length > 0) return value;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const sub = obj['Fn::Sub'];
    if (typeof sub === 'string' && sub.length > 0) return sub;
    if (Array.isArray(sub) && typeof sub[0] === 'string') return sub[0];

    if ('Fn::Join' in obj) {
      const pseudoParameters = derivePseudoParametersFromRegion(region);
      const joinResolved = tryResolveImageFnJoin(
        value,
        resources,
        pseudoParameters ? { pseudoParameters } : undefined
      );
      if (joinResolved.kind === 'resolved') return joinResolved.uri;
      if (joinResolved.kind === 'needs-state') {
        throw new LocalInvokeResolutionError(
          `Lambda ${displayIdent(logicalId)} in ${displayStackName(stackName)} references same-stack ECR repository ${displayIdent(joinResolved.repoLogicalId)} via Fn::Join. ` +
            `${getEmbedConfig().cliName} cannot resolve the repository URI without state — ` +
            `deploy the stack first (so ${getEmbedConfig().productName} records the repository physical id), ` +
            'rebuild via lambda.DockerImageCode.fromImageAsset, or pin a public image.'
        );
      }
      if (joinResolved.kind === 'unsupported-join') {
        throw new LocalInvokeResolutionError(
          `Lambda ${displayIdent(logicalId)} in ${displayStackName(stackName)} has an unsupported Fn::Join Code.ImageUri shape: ${joinResolved.reason}. ` +
            `${getEmbedConfig().cliName} recognizes the canonical CDK 2.x lambda.DockerImageCode.fromEcr Fn::Join shape ` +
            '(delimiter "" with nested Fn::Select/Fn::Split over an ECR Repository Arn GetAtt + Ref to the repo).'
        );
      }
      const accountIdHint = pseudoParameters
        ? ` (likely \${AWS::AccountId}, which ${getEmbedConfig().productName} cannot derive without --from-state or STS)`
        : ` (${getEmbedConfig().productName} could not derive AWS pseudo parameters because stack.region was undefined)`;
      throw new LocalInvokeResolutionError(
        `Lambda ${displayIdent(logicalId)} in ${displayStackName(stackName)} has an Fn::Join Code.ImageUri that ${getEmbedConfig().cliName} cannot resolve${accountIdHint}. ` +
          'Workarounds: deploy first and run with --from-state, or pin a fully-literal public image URI.'
      );
    }
  }
  return undefined;
}

function extractImageLambdaProperties(args: {
  stack: StackInfo;
  logicalId: string;
  resource: TemplateResource;
  memoryMb: number;
  timeoutSec: number;
  ephemeralStorageMb?: number;
  props: Record<string, unknown>;
  imageUri: string;
}): ResolvedImageLambda {
  const { stack, logicalId, resource, memoryMb, timeoutSec, ephemeralStorageMb, props, imageUri } =
    args;

  const rawImageConfig = (props['ImageConfig'] ?? {}) as Record<string, unknown>;
  const imageConfig: ResolvedImageLambda['imageConfig'] = {};
  if (Array.isArray(rawImageConfig['Command'])) {
    imageConfig.command = rawImageConfig['Command'].filter(
      (s): s is string => typeof s === 'string'
    );
  }
  if (Array.isArray(rawImageConfig['EntryPoint'])) {
    imageConfig.entryPoint = rawImageConfig['EntryPoint'].filter(
      (s): s is string => typeof s === 'string'
    );
  }
  if (typeof rawImageConfig['WorkingDirectory'] === 'string') {
    imageConfig.workingDirectory = rawImageConfig['WorkingDirectory'];
  }

  const architecture = resolveLambdaArchitecture(props, logicalId);

  // AWS rejects `Layers` on container Lambdas, so they are ignored here.
  return {
    kind: 'image',
    stack,
    logicalId,
    resource,
    memoryMb,
    timeoutSec,
    imageUri,
    imageConfig,
    architecture,
    layers: [],
    ...(ephemeralStorageMb !== undefined && { ephemeralStorageMb }),
  };
}

/**
 * Accept absolute paths with a warning (`cdk synth --no-staging` emits them). Contain relative
 * ones in assetOutdir: Stage assets use `../asset.*`.
 */
export function resolveAssetCodeDirectory(
  manifestDir: string,
  assetPath: string,
  wrapError: (message: string) => Error,
  /** Keep assetOutdir required: defaulting it to manifestDir refuses every legitimate Stage asset. */
  assetOutdir: string,
  logicalId: string
): string {
  if (isAbsolute(assetPath)) {
    const absolute = resolve(assetPath);
    const escape = absoluteAssemblyPathEscape(assetOutdir, absolute);
    if (escape !== undefined) {
      getLogger().warn(
        `Lambda ${displayUntrustedValue(logicalId)} has an absolute ` +
          `Metadata['aws:asset:path'] pointing outside the assembly: ` +
          `${displayUntrustedValue(absolute)}` +
          (escape.escape === 'symlink'
            ? ` (through a symbolic link to ${displayUntrustedValue(escape.realPath)})`
            : '') +
          `. ${getEmbedConfig().productName} will read that directory and expose its ` +
          `contents to the container — bind-mounted read-only, or copied when the asset is ` +
          `a .zip or one of several merged layers — where the code in this assembly can ` +
          `read it. This is what cdk synth --no-staging emits, and is expected for it; if ` +
          `you did not synthesize with that flag, treat this assembly as untrusted.`
      );
    }
    warnOutsideNamedDirectory(assetOutdir, absolute);
    return absolute;
  }
  const resolved = resolveAssemblyPath(manifestDir, assetPath, {
    containWithin: assetOutdir,
  });
  // The bound itself is allowed: `resolveAssemblyPath` reports it as outside, but it is a valid
  // directory to mount.
  if (
    !resolved.contained &&
    resolved.escape === 'lexical' &&
    resolved.path === resolve(assetOutdir)
  ) {
    warnOutsideNamedDirectory(assetOutdir, resolved.path);
    return resolved.path;
  }
  if (!resolved.contained) {
    // Assembly paths are `/`-separated even on Windows, so test `/` as well as `sep`.
    const climbsOut =
      assetPath === '..' || assetPath.startsWith(`..${sep}`) || assetPath.startsWith('../');
    const stageHint =
      basename(assetOutdir).startsWith('assembly-') && climbsOut
        ? ` This directory is named like a cdk.Stage sub-assembly, but its parent ` +
          `is not an assembly (no manifest.json), so it was treated as the assembly ` +
          `root. If you meant to point --app at a Stage inside an app's output ` +
          `directory, point it at that output directory.`
        : '';
    throw wrapError(
      `Lambda ${displayUntrustedValue(logicalId)} has ` +
        `Metadata['aws:asset:path']=${displayUntrustedValue(assetPath)} which ` +
        `${renderAssemblyPathEscape(resolved, assetOutdir, 'mount it')}${stageHint}`
    );
  }
  warnOutsideNamedDirectory(assetOutdir, resolved.path);
  return resolved.path;
}

/**
 * Security: never replace a present assetOutdir with manifestDir, which the assembly controls.
 * Empty means absent (`resolve('')` is the cwd).
 */
export function assetPathDirs(stack: StackInfo): {
  manifestDir: string;
  assetOutdir: string;
} {
  const bound = stack.assetOutdir === '' ? undefined : stack.assetOutdir;
  const manifestDir = stack.assetManifestPath
    ? dirname(stack.assetManifestPath)
    : (bound ?? process.cwd());
  return {
    manifestDir,
    assetOutdir: bound === undefined ? manifestDir : assemblyRootOf(bound),
  };
}

/** Do not use the `assetPathDirs` fallback here: it can be the cwd, which refuses every path. */
export function outputAssetBound(stack: StackInfo, outputDir: string): string {
  return stack.assetOutdir === undefined || stack.assetOutdir === ''
    ? outputDir
    : assetPathDirs(stack).assetOutdir;
}

export function watchManifestDir(stack: StackInfo, outputDir: string): string {
  return stack.assetManifestPath ? dirname(stack.assetManifestPath) : outputDir;
}

/**
 * Security: a planted tree can widen the bound, so climb only if the parent manifest declares the
 * child, and always warn.
 */
function assemblyRootOf(outdir: string): string {
  const cached = derivedRootCache.get(outdir);
  if (cached !== undefined) return cached;
  const root = climbToAssemblyRoot(outdir);
  derivedRootCache.set(outdir, root);
  return root;
}

function climbToAssemblyRoot(outdir: string): string {
  let dir = resolve(outdir);
  let climbed = false;
  for (;;) {
    if (!basename(dir).startsWith('assembly-')) break;
    const parent = dirname(dir);
    if (parent === dir || !parentDeclaresNestedAssembly(parent, basename(dir))) break;
    dir = parent;
    climbed = true;
  }
  if (!climbed) return outdir;
  derivedRootOrigins.set(dir, outdir);
  warnDerivedAssemblyRoot(outdir, dir);
  return dir;
}

function parentDeclaresNestedAssembly(parent: string, child: string): boolean {
  try {
    const raw = readFileSync(join(parent, 'manifest.json'), 'utf-8');
    const artifacts = (JSON.parse(raw) as { artifacts?: Record<string, unknown> }).artifacts;
    if (artifacts === null || typeof artifacts !== 'object') return false;
    return Object.values(artifacts).some((a) => {
      const art = a as { type?: unknown; properties?: { directoryName?: unknown } };
      return art?.type === 'cdk:cloud-assembly' && art.properties?.directoryName === child;
    });
  } catch {
    return false;
  }
}

const derivedRootCache = new Map<string, string>();
const derivedRootOrigins = new Map<string, string>();
const warnedDerivedRoots = new Set<string>();
const warnedOutsideNamed = new Set<string>();

export function resetDerivedRootWarnings(): void {
  derivedRootCache.clear();
  derivedRootOrigins.clear();
  warnedDerivedRoots.clear();
  warnedOutsideNamed.clear();
}

function warnOutsideNamedDirectory(assetOutdir: string, resolved: string): void {
  const named = derivedRootOrigins.get(assetOutdir);
  if (named === undefined) return;
  if (absoluteAssemblyPathEscape(named, resolved) === undefined) return;
  if (warnedOutsideNamed.has(resolved)) return;
  warnedOutsideNamed.add(resolved);
  getLogger().warn(
    `${displayUntrustedValue(resolved)} is outside ` +
      `${displayUntrustedValue(named)}, the directory --app named. It is ` +
      `inside the assembly root derived from it, so ${getEmbedConfig().productName} is ` +
      `using it.`
  );
}

function warnDerivedAssemblyRoot(named: string, derived: string): void {
  if (warnedDerivedRoots.has(derived)) return;
  warnedDerivedRoots.add(derived);
  getLogger().warn(
    `${displayUntrustedValue(named)} is a cdk.Stage sub-assembly, so ` +
      `${getEmbedConfig().productName} is treating its parent ` +
      `${displayUntrustedValue(derived)} as the assembly root — that is ` +
      `where cdk synth stages a Stage's assets. Everything under that parent is now ` +
      `inside the containment bound, including siblings of the directory you named. ` +
      `If you did not expect the wider directory, point --app at the app's own output ` +
      `directory instead.`
  );
}

function resolveAssetCodePath(
  stack: StackInfo,
  logicalId: string,
  resource: TemplateResource,
  options: { allowZip?: boolean } = {}
): string {
  const meta = resource.Metadata;
  const assetPath = meta?.['aws:asset:path'];
  if (typeof assetPath !== 'string' || assetPath.length === 0) {
    throw new LocalInvokeResolutionError(
      `Lambda ${displayUntrustedValue(logicalId)} has no ` +
        `Metadata['aws:asset:path']. ` +
        `${getEmbedConfig().cliName} invoke needs this hint to find the local asset directory. ` +
        'Re-synthesize the app (without `--output <stale-dir>`) and retry.'
    );
  }

  const { manifestDir, assetOutdir } = assetPathDirs(stack);
  const abs = resolveAssetCodeDirectory(
    manifestDir,
    assetPath,
    (message) => new LocalInvokeResolutionError(message),
    assetOutdir,
    logicalId
  );
  if (!existsSync(abs)) {
    throw new LocalInvokeResolutionError(
      `Lambda ${displayUntrustedValue(logicalId)} asset path ` +
        `${displayUntrustedValue(abs)} does not exist. ` +
        'Re-synthesize the app and retry.'
    );
  }
  const stat = statSync(abs);
  if (stat.isDirectory()) {
    return abs;
  }
  if (options.allowZip && stat.isFile() && abs.toLowerCase().endsWith('.zip')) {
    return abs;
  }
  throw new LocalInvokeResolutionError(
    `Lambda ${displayUntrustedValue(logicalId)} asset path ` +
      `${displayUntrustedValue(abs)} is not a directory` +
      (options.allowZip ? ' or a .zip archive' : '') +
      '. Re-synthesize the app and retry.'
  );
}

export interface MaterializedAssetCode {
  dir: string;
  /**
   * Set only for an extracted `.zip`; the caller must remove it. Never remove an original asset
   * directory.
   */
  tmpDir?: string;
}

export function materializeAssetCodeDir(codePath: string): MaterializedAssetCode {
  if (!existsSync(codePath)) {
    throw new LocalInvokeResolutionError(
      `Lambda asset path ${displayUntrustedValue(codePath)} does not exist. ` +
        'Re-synthesize the app and retry.'
    );
  }
  if (statSync(codePath).isDirectory()) {
    return { dir: codePath };
  }
  const zipBytes = readFileSync(codePath);
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(zipBytes);
  } catch (err) {
    throw new LocalInvokeResolutionError(
      `Lambda asset ${displayUntrustedValue(codePath)} is a file but could not ` +
        `be read as a ZIP archive: ` +
        `${err instanceof Error ? err.message : String(err)}. Re-synthesize the app and retry.`
    );
  }
  // `unzipSync` drops unix modes and returns a symlink as a file holding its target, so both are
  // restored from the central directory.
  const modes = parseZipUnixModes(zipBytes);
  const S_IFMT = 0o170000;
  const S_IFLNK = 0o120000;
  const dir = mkdtempSync(join(tmpdir(), `${getEmbedConfig().resourceNamePrefix}-lambda-zip-`));
  // Create symlinks after all regular files, so no write can follow a link out of the extraction
  // dir.
  const symlinks: Array<{ dest: string; target: string }> = [];
  for (const [name, content] of Object.entries(files)) {
    if (name.endsWith('/')) continue;
    const dest = resolveSafeZipEntryPath(dir, name);
    mkdirSync(dirname(dest), { recursive: true });
    const mode = modes.get(name) ?? 0;
    if ((mode & S_IFMT) === S_IFLNK) {
      symlinks.push({ dest, target: new TextDecoder().decode(content) });
      continue;
    }
    writeFileSync(dest, content);
    const perm = mode & 0o777;
    chmodSync(dest, perm || 0o755);
  }
  for (const { dest, target } of symlinks) {
    symlinkSync(target, dest);
  }
  return { dir, tmpDir: dir };
}

function parseZipUnixModes(bytes: Uint8Array): Map<string, number> {
  const modes = new Map<string, number>();
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const EOCD_SIG = 0x06054b50;
  const CDH_SIG = 0x02014b50;
  let eocd = -1;
  for (let i = bytes.length - 22; i >= 0; i--) {
    if (dv.getUint32(i, true) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return modes;
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const decoder = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (p + 46 > bytes.length || dv.getUint32(p, true) !== CDH_SIG) break;
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const externalAttrs = dv.getUint32(p + 38, true);
    const unixMode = externalAttrs >>> 16;
    const name = decoder.decode(bytes.subarray(p + 46, p + 46 + nameLen));
    if (unixMode !== 0) modes.set(name, unixMode);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return modes;
}

function resolveSafeZipEntryPath(root: string, entry: string): string {
  const dest = normalize(join(root, entry));
  const rootWithSep = root.endsWith(sep) ? root : root + sep;
  if (dest !== root && !dest.startsWith(rootWithSep)) {
    throw new LocalInvokeResolutionError(
      `Refusing to extract a Lambda ZIP asset entry that escapes the target dir: ${displayUntrustedValue(entry)}.`
    );
  }
  return dest;
}

export function resolveLambdaLayers(
  stack: StackInfo,
  logicalId: string,
  props: Record<string, unknown>
): ResolvedLambdaLayer[] {
  const layers = props['Layers'];
  if (layers === undefined) return [];
  if (!Array.isArray(layers)) {
    throw new LocalInvokeResolutionError(
      `Lambda ${displayIdent(logicalId)} has a non-array Layers property. Expected an array of LayerVersion references.`
    );
  }
  if (layers.length === 0) return [];

  const resources = stack.template.Resources ?? {};
  const out: ResolvedLambdaLayer[] = [];
  for (let i = 0; i < layers.length; i++) {
    const entry: unknown = layers[i];

    if (typeof entry === 'string') {
      const parsed = parseLayerVersionArn(entry);
      if (!parsed) {
        throw new LocalInvokeResolutionError(
          `Lambda ${displayIdent(logicalId)} has a Layers entry [${i}] ${getEmbedConfig().productName} cannot resolve locally: literal string ${displayUntrustedValue(entry)}. ` +
            'Expected a same-stack Ref / Fn::GetAtt to an AWS::Lambda::LayerVersion ' +
            'OR a literal layer-version ARN of the form ' +
            'arn:<partition>:lambda:<region>:<account>:layer:<name>:<version>, ' +
            'whose partition agrees with its region.'
        );
      }
      out.push({ kind: 'arn', logicalId: parsed.arn, ...parsed });
      continue;
    }

    const layerLogicalId = pickLayerLogicalId(entry);
    if (!layerLogicalId) {
      throw new LocalInvokeResolutionError(
        `Lambda ${displayIdent(logicalId)} has a Layers entry [${i}] ${getEmbedConfig().productName} cannot resolve locally: ${describeLayerEntry(entry)}. ` +
          'Expected a same-stack Ref / Fn::GetAtt to an AWS::Lambda::LayerVersion ' +
          'OR a literal layer-version ARN of the form ' +
          'arn:<partition>:lambda:<region>:<account>:layer:<name>:<version>, ' +
          'whose partition agrees with its region.'
      );
    }

    const layerResource = resources[layerLogicalId];
    if (!layerResource) {
      throw new LocalInvokeResolutionError(
        `Lambda ${displayIdent(logicalId)} Layers entry [${i}] references ${displayIdent(layerLogicalId)}, ` +
          `but no resource with that logical ID exists in stack ${displayStackName(stack.stackName)}.`
      );
    }
    if (layerResource.Type !== 'AWS::Lambda::LayerVersion') {
      throw new LocalInvokeResolutionError(
        `Lambda ${displayIdent(logicalId)} Layers entry [${i}] references ${displayIdent(layerLogicalId)} (${displayIdent(layerResource.Type)}), ` +
          'which is not an AWS::Lambda::LayerVersion.'
      );
    }

    const assetPath = resolveAssetCodePath(stack, layerLogicalId, layerResource);
    out.push({ kind: 'asset', logicalId: layerLogicalId, assetPath });
  }
  return out;
}

export function parseLayerVersionArn(
  input: string
): { arn: string; region: string; accountId: string; name: string; version: string } | undefined {
  // Keep the region shape-based: unknown regions fall back to partition `aws`, so a loose charset
  // would accept garbage.
  const m =
    /^arn:(aws(?:-[a-z]+)*):lambda:([a-z]{2,}(?:-[a-z]+)+-\d+):(\d{12}):layer:([A-Za-z0-9_-]+):(\d+)$/.exec(
      input
    );
  if (!m) return undefined;
  const partition = m[1]!;
  const region = m[2]!;
  if (derivePartitionAndUrlSuffix(region).partition !== partition) return undefined;
  return {
    arn: input,
    region,
    accountId: m[3]!,
    name: m[4]!,
    version: m[5]!,
  };
}

function pickLayerLogicalId(entry: unknown): string | undefined {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
  const obj = entry as Record<string, unknown>;
  if (typeof obj['Ref'] === 'string') return obj['Ref'];
  if ('Fn::GetAtt' in obj) {
    const arg = obj['Fn::GetAtt'];
    if (Array.isArray(arg) && typeof arg[0] === 'string') return arg[0];
    // The string form `Fn::GetAtt: 'Id.attr'` is deliberately rejected: it is YAML-only, and CDK
    // emits JSON.
  }
  return undefined;
}

function describeLayerEntry(entry: unknown): string {
  if (typeof entry === 'string') return `literal ARN ${displayUntrustedValue(entry)}`;
  if (entry === null) return 'null';
  if (typeof entry !== 'object') return stringifyValue(entry);
  try {
    const json = JSON.stringify(entry);
    return json.length > 120 ? json.substring(0, 117) + '...' : json;
  } catch {
    return Object.prototype.toString.call(entry);
  }
}

function notFoundError(
  target: string,
  stack: StackInfo,
  searched: readonly StackInfo[]
): LocalInvokeResolutionError {
  const lambdas: { displayPath: string; logicalId: string }[] = [];
  for (const s of searched) {
    for (const [logicalId, resource] of Object.entries(s.template.Resources ?? {})) {
      if (resource.Type !== 'AWS::Lambda::Function') continue;
      const meta = resource.Metadata;
      const cdkPath = typeof meta?.['aws:cdk:path'] === 'string' ? meta['aws:cdk:path'] : '';
      lambdas.push({ displayPath: cdkPath || logicalId, logicalId });
    }
  }

  let msg = `target '${target}' did not match any Lambda function in ${displayStackName(stack.stackName)}.\n\n`;
  if (lambdas.length === 0) {
    msg += `Stack ${displayStackName(stack.stackName)} has no Lambda functions.`;
  } else {
    const rendered = lambdas.map((l) => displayStackName(l.displayPath));
    const width = Math.max(...rendered.map((p) => p.length));
    msg += `Available Lambda functions in ${displayStackName(stack.stackName)}:\n`;
    for (const [idx, l] of lambdas.entries()) {
      msg += `  ${rendered[idx]!.padEnd(width)}  (${displayIdent(l.logicalId)})\n`;
    }
  }
  return new LocalInvokeResolutionError(msg.trimEnd());
}

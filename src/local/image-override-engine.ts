import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve as resolvePath } from 'node:path';
import { isCancel, multiselect, select, text } from '@clack/prompts';
import { CdkLocalError, LocalStartServiceError } from '../utils/error-handler.js';
import { getLogger } from '../utils/logger.js';
import { runDockerStreaming } from '../utils/docker-cmd.js';
import { dockerImageOperand } from '../utils/docker-image-operand.js';
import { getEmbedConfig } from './embed-config.js';
import { isInteractive } from './target-picker.js';
import { displayIdent, displayStackName, displayToolOutput } from '../utils/ident-display.js';
import { displayUntrustedValue } from '../utils/assembly-path.js';

export function expandTilde(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  return p;
}

/**
 * Issue #238 — `--image-override` family for `cdkl start-service` /
 * `cdkl start-alb`. Turns "image pinned to a deployed registry" into
 * "image built locally from a supplied Dockerfile" on a per-service-
 * target basis, so a `--from-cfn-stack` boot can still iterate on
 * local source for the application container while real DynamoDB /
 * Secrets / SSM stay wired in.
 *
 * This module is pure orchestration: it parses the flag forms
 * (`<svc>=<dockerfile>` explicit, `<dockerfile>` picker-form, mixed),
 * fires `@clack/prompts` multi-selects to resolve picker-form entries
 * against uncovered pinned targets, optionally walks an interactive
 * boot prompt against the still-uncovered targets, runs `docker build`
 * once per covered target tagging a deterministic local-only tag, and
 * surfaces the resolved map back to the emulator. The emulator then
 * mutates the resolved ECS service's representative container image
 * to that tag (via the runner's `imageOverrideByContainer` hook) so
 * `docker run` boots the locally-built image instead of pulling the
 * deployed registry pin.
 *
 * The override goes through the rebuild rolling primitive on `--watch`
 * reload (Phase 2/3 of issue #214) — the classifier sees a CDK-asset-
 * like image (kind injected as `cdk-asset`-equivalent), so source-only
 * edits trigger the rolling rebuild rather than the no-op-reload skip
 * (#234's guard). The boot WARN that #237 introduced still fires for
 * uncovered pinned targets, but its `--watch` gate is dropped here so
 * the warning surfaces on any cold start when an ECR pin is detected
 * (per #238's "WARN broadening" line in the behavior matrix).
 *
 * Host-side use case: cdkd and other shim hosts that wrap
 * `runEcsServiceEmulator` re-export {@link resolveImageOverrides} +
 * {@link buildImageOverrideTag} via `cdk-local/internal` so their
 * `local start-service` / `local start-alb` ports inherit the override
 * pipeline 1:1 (and the deterministic local-tag naming) without a
 * byte-identical copy.
 *
 * @internal — not part of the semver-covered public surface; exposed
 * via `cdk-local/internal` only.
 */

export interface ImageOverrideEntry {
  dockerfile: string;
  contextDir: string;
  buildArgs: Map<string, string>;
  buildSecrets: Map<string, string>;
  targetStage?: string;
}

export type ImageOverrideMap = Map<string, ImageOverrideEntry>;

export class ImageOverrideError extends CdkLocalError {
  constructor(message: string, cause?: Error) {
    super(message, 'IMAGE_OVERRIDE_ERROR', cause);
    this.name = 'ImageOverrideError';
    Object.setPrototypeOf(this, ImageOverrideError.prototype);
  }
}

export interface ImageOverrideGlobals {
  buildArgs: Map<string, string>;
  buildSecrets: Map<string, string>;
  targetStage?: string;
  contextDir?: string;
}

export interface PerServiceBuildInputs {
  buildArgs: Map<string, string>;
  buildSecrets: Map<string, string>;
  targetStage?: string;
  contextDir?: string;
}

export interface RawImageOverrideFlags {
  explicit: Map<string, string>;
  pickerPaths: string[];
  globals: ImageOverrideGlobals;
  perService: Map<string, PerServiceBuildInputs>;
}

export function parseImageOverrideFlags(input: {
  imageOverride?: string[];
  imageBuildArg?: string[];
  imageBuildSecret?: string[];
  imageTarget?: string | string[];
  imageContext?: string | string[];
}): RawImageOverrideFlags {
  const explicit = new Map<string, string>();
  const pickerPaths: string[] = [];
  const perService = new Map<string, PerServiceBuildInputs>();
  const getPerSvc = (svc: string): PerServiceBuildInputs => {
    let entry = perService.get(svc);
    if (!entry) {
      entry = { buildArgs: new Map(), buildSecrets: new Map() };
      perService.set(svc, entry);
    }
    return entry;
  };
  const splitPerServicePrefix = (raw: string): { svc: string; rest: string } | null => {
    const colon = raw.indexOf(':');
    const eq = raw.indexOf('=');
    if (colon < 0) return null;
    if (eq >= 0 && eq < colon) return null;
    const svc = raw.slice(0, colon).trim();
    if (!svc) return null;
    return { svc, rest: raw.slice(colon + 1) };
  };
  for (const raw of input.imageOverride ?? []) {
    const eq = raw.indexOf('=');
    if (eq < 0) {
      if (!raw) {
        throw new ImageOverrideError(
          'Invalid --image-override value: empty string. Pass <service>=<dockerfile> or just <dockerfile>.'
        );
      }
      pickerPaths.push(raw);
      continue;
    }
    const svc = raw.slice(0, eq).trim();
    const dockerfile = raw.slice(eq + 1).trim();
    if (!svc) {
      throw new ImageOverrideError(
        `Invalid --image-override value "${raw}": left side (service target) is empty.`
      );
    }
    if (!dockerfile) {
      throw new ImageOverrideError(
        `Invalid --image-override value "${raw}": right side (Dockerfile path) is empty.`
      );
    }
    if (explicit.has(svc)) {
      throw new ImageOverrideError(
        `Duplicate --image-override for service '${svc}': already mapped to '${explicit.get(svc)}'. ` +
          'Pass each service target at most once in explicit form.'
      );
    }
    explicit.set(svc, dockerfile);
  }

  const buildArgs = new Map<string, string>();
  for (const raw of input.imageBuildArg ?? []) {
    const prefix = splitPerServicePrefix(raw);
    if (prefix) {
      const eq = prefix.rest.indexOf('=');
      if (eq <= 0) {
        throw new ImageOverrideError(
          `Invalid --image-build-arg value "${raw}": expected <service>:KEY=VAL.`
        );
      }
      const key = prefix.rest.slice(0, eq).trim();
      const value = prefix.rest.slice(eq + 1);
      if (!key) {
        throw new ImageOverrideError(
          `Invalid --image-build-arg value "${raw}": empty key (after service prefix).`
        );
      }
      getPerSvc(prefix.svc).buildArgs.set(key, value);
      continue;
    }
    const eq = raw.indexOf('=');
    if (eq <= 0) {
      throw new ImageOverrideError(`Invalid --image-build-arg value "${raw}": expected KEY=VAL.`);
    }
    const key = raw.slice(0, eq).trim();
    const value = raw.slice(eq + 1);
    if (!key) {
      throw new ImageOverrideError(`Invalid --image-build-arg value "${raw}": empty key.`);
    }
    buildArgs.set(key, value);
  }

  const buildSecrets = new Map<string, string>();
  for (const raw of input.imageBuildSecret ?? []) {
    const prefix = splitPerServicePrefix(raw);
    if (prefix) {
      const eq = prefix.rest.indexOf('=');
      if (eq <= 0) {
        throw new ImageOverrideError(
          `Invalid --image-build-secret value "${raw}": expected <service>:id=src (e.g. AppService:npmrc=./.npmrc).`
        );
      }
      const id = prefix.rest.slice(0, eq).trim();
      const src = prefix.rest.slice(eq + 1).trim();
      if (!id || !src) {
        throw new ImageOverrideError(
          `Invalid --image-build-secret value "${raw}": id and src must both be non-empty (after service prefix).`
        );
      }
      const expandedPS = expandTilde(src);
      const absSrcPS = isAbsolute(expandedPS) ? expandedPS : resolvePath(process.cwd(), expandedPS);
      getPerSvc(prefix.svc).buildSecrets.set(id, absSrcPS);
      continue;
    }
    const eq = raw.indexOf('=');
    if (eq <= 0) {
      throw new ImageOverrideError(
        `Invalid --image-build-secret value "${raw}": expected id=src (e.g. npmrc=./.npmrc).`
      );
    }
    const id = raw.slice(0, eq).trim();
    const src = raw.slice(eq + 1).trim();
    if (!id || !src) {
      throw new ImageOverrideError(
        `Invalid --image-build-secret value "${raw}": id and src must both be non-empty.`
      );
    }
    // A relative secret `src` resolves against cwd, not the build context as `docker build` would.
    const expanded = expandTilde(src);
    const absSrc = isAbsolute(expanded) ? expanded : resolvePath(process.cwd(), expanded);
    buildSecrets.set(id, absSrc);
  }

  const globals: ImageOverrideGlobals = { buildArgs, buildSecrets };
  const imageTargetList: string[] =
    input.imageTarget === undefined
      ? []
      : Array.isArray(input.imageTarget)
        ? input.imageTarget
        : [input.imageTarget];
  for (const raw of imageTargetList) {
    if (raw === undefined || raw === null) continue;
    if (!raw) {
      throw new ImageOverrideError('Invalid --image-target value: empty string.');
    }
    const eq = raw.indexOf('=');
    if (eq < 0) {
      globals.targetStage = raw.trim();
      continue;
    }
    const svc = raw.slice(0, eq).trim();
    const stage = raw.slice(eq + 1).trim();
    if (!svc) {
      throw new ImageOverrideError(
        `Invalid --image-target value "${raw}": left side (service target) is empty.`
      );
    }
    if (!stage) {
      throw new ImageOverrideError(
        `Invalid --image-target value "${raw}": right side (stage) is empty.`
      );
    }
    getPerSvc(svc).targetStage = stage;
  }

  const imageContextList: string[] =
    input.imageContext === undefined
      ? []
      : Array.isArray(input.imageContext)
        ? input.imageContext
        : [input.imageContext];
  for (const raw of imageContextList) {
    if (!raw || !raw.trim()) {
      throw new ImageOverrideError('Invalid --image-context value: empty string.');
    }
    const eq = raw.indexOf('=');
    if (eq < 0) {
      globals.contextDir = raw.trim();
      continue;
    }
    const svc = raw.slice(0, eq).trim();
    const dir = raw.slice(eq + 1).trim();
    if (!svc) {
      throw new ImageOverrideError(
        `Invalid --image-context value "${raw}": left side (service target) is empty.`
      );
    }
    if (!dir) {
      throw new ImageOverrideError(
        `Invalid --image-context value "${raw}": right side (build context directory) is empty.`
      );
    }
    getPerSvc(svc).contextDir = dir;
  }

  return { explicit, pickerPaths, globals, perService };
}

export function canonicalizeImageOverrideKeys(
  rawFlags: RawImageOverrideFlags,
  pinnedAliases: ReadonlyMap<string, ReadonlyArray<string>>,
  /** Includes unpinned targets so a pinned alias never captures a sibling target's exact name. */
  knownTargets: Iterable<string> = []
): RawImageOverrideFlags {
  const exact = new Set<string>([...pinnedAliases.keys(), ...knownTargets]);
  const targetsByAlias = new Map<string, Set<string>>();
  for (const [target, aliases] of pinnedAliases) {
    for (const alias of aliases) {
      let set = targetsByAlias.get(alias);
      if (!set) {
        set = new Set();
        targetsByAlias.set(alias, set);
      }
      set.add(target);
    }
  }
  const logger = getLogger();
  const canonical = (key: string, flag: string): string => {
    if (exact.has(key)) return key;
    const matches = targetsByAlias.get(key);
    if (!matches) return key;
    if (matches.size > 1) {
      throw new ImageOverrideError(
        `${flag} key '${key}' matches more than one pinned target ` +
          `(${[...matches].map((m) => displayIdent(m, { listMember: true })).join(', ')}). Name the target in full instead.`
      );
    }
    const target = [...matches][0] as string;
    logger.debug(`${flag} key '${key}' resolved to pinned target ${displayStackName(target)}.`);
    return target;
  };

  const explicit = new Map<string, string>();
  const explicitKeyByTarget = new Map<string, string>();
  for (const [key, dockerfile] of rawFlags.explicit) {
    const target = canonical(key, '--image-override');
    const earlier = explicitKeyByTarget.get(target);
    if (earlier !== undefined) {
      throw new ImageOverrideError(
        `--image-override keys '${earlier}' and '${key}' both name the pinned target ` +
          `${displayStackName(target)}. Name each service target at most once.`
      );
    }
    explicitKeyByTarget.set(target, key);
    explicit.set(target, dockerfile);
  }

  const perService = new Map<string, PerServiceBuildInputs>();
  for (const [key, overlay] of rawFlags.perService) {
    const target = canonical(key, 'Per-service image-override flag');
    const into = perService.get(target);
    if (!into) {
      perService.set(target, {
        buildArgs: new Map(overlay.buildArgs),
        buildSecrets: new Map(overlay.buildSecrets),
        ...(overlay.targetStage !== undefined && { targetStage: overlay.targetStage }),
        ...(overlay.contextDir !== undefined && { contextDir: overlay.contextDir }),
      });
      continue;
    }
    const conflict = (what: string): never => {
      throw new ImageOverrideError(
        `Per-service image-override flags give ${what} two different values for the pinned ` +
          `target ${displayStackName(target)} (one of them keyed '${key}'). Pass it once.`
      );
    };
    for (const [k, v] of overlay.buildArgs) {
      if (into.buildArgs.has(k) && into.buildArgs.get(k) !== v) conflict(`build arg '${k}'`);
      into.buildArgs.set(k, v);
    }
    for (const [id, src] of overlay.buildSecrets) {
      if (into.buildSecrets.has(id) && into.buildSecrets.get(id) !== src) {
        conflict(`build secret '${id}'`);
      }
      into.buildSecrets.set(id, src);
    }
    if (overlay.targetStage !== undefined) {
      if (into.targetStage !== undefined && into.targetStage !== overlay.targetStage) {
        conflict('the target stage');
      }
      into.targetStage = overlay.targetStage;
    }
    if (overlay.contextDir !== undefined) {
      if (
        into.contextDir !== undefined &&
        resolvePath(expandTilde(into.contextDir)) !== resolvePath(expandTilde(overlay.contextDir))
      ) {
        conflict('the build context');
      }
      into.contextDir = overlay.contextDir;
    }
  }

  return { ...rawFlags, explicit, perService };
}

export async function resolveImageOverrides(args: {
  rawFlags: RawImageOverrideFlags;
  pinnedTargets: ReadonlyArray<string>;
  pinnedLabels?: ReadonlyMap<string, string>;
  interactiveBootPrompt?: boolean;
  noInteractive?: boolean;
  cwd?: string;
}): Promise<ImageOverrideMap> {
  const logger = getLogger();
  const { rawFlags, pinnedTargets, noInteractive } = args;
  const cwd = args.cwd ?? process.cwd();
  const pinnedSet = new Set(pinnedTargets);
  const labels = args.pinnedLabels ?? new Map();

  const out = new Map<string, ImageOverrideEntry>();
  for (const [svc, dockerfileRaw] of rawFlags.explicit.entries()) {
    if (!pinnedSet.has(svc)) {
      logger.warn(
        `--image-override: service '${svc}' is not in the pinned-target set ` +
          '(no deployed-registry pin detected for it). Mapping ignored.'
      );
      continue;
    }
    out.set(svc, makeEntryFromPath(dockerfileRaw, svc, rawFlags, cwd));
  }

  if (rawFlags.pickerPaths.length > 0) {
    const canPrompt = isInteractive() && noInteractive !== true;
    if (!canPrompt) {
      logger.warn(
        `--image-override <dockerfile> (picker form) requires an interactive TTY ` +
          'and --no-interactive-overrides not to be set. Skipping picker-form mapping(s).'
      );
    } else {
      for (const dockerfileRaw of rawFlags.pickerPaths) {
        const uncovered = pinnedTargets.filter((t) => !out.has(t));
        if (uncovered.length === 0) {
          logger.warn(
            `--image-override ${dockerfileRaw}: no uncovered pinned targets left to bind to. Skipped.`
          );
          continue;
        }
        const options = uncovered.map((t) => ({
          value: t,
          label: t,
          ...(labels.get(t) ? { hint: displayUntrustedValue(labels.get(t) as string) } : {}),
        }));
        const picked = await multiselect({
          message:
            `Pick the pinned target(s) to bind to ` +
            `'${dockerfileRaw}' (space to toggle, enter to confirm; empty cancels):`,
          options,
          required: false,
        });
        if (isCancel(picked)) {
          throw new ImageOverrideError(
            'Image-override picker cancelled. Re-run without picker-form or with --no-interactive-overrides.'
          );
        }
        const chosen = (picked as string[] | undefined) ?? [];
        if (chosen.length === 0) {
          logger.warn(`--image-override ${dockerfileRaw}: empty selection. Skipped.`);
          continue;
        }
        for (const t of chosen) out.set(t, makeEntryFromPath(dockerfileRaw, t, rawFlags, cwd));
      }
    }
  }

  if (args.interactiveBootPrompt === true && isInteractive() && noInteractive !== true) {
    const discoveredDockerfiles = discoverDockerfiles(cwd);
    let introShown = false;
    for (const target of pinnedTargets) {
      if (out.has(target)) continue;
      if (!introShown) {
        logger.info(IMAGE_OVERRIDE_BOOT_PROMPT_INTRO);
        introShown = true;
      }
      const label = labels.get(target);
      const headline =
        `Detected pinned image on ${displayStackName(target)}` +
        (label ? ` (${displayUntrustedValue(String(label))})` : '') +
        '.';
      const value = await promptForOverridePath({
        headline,
        discoveredDockerfiles,
      });
      if (!value) continue;
      const lower = value.toLowerCase();
      if (lower === 'n' || lower === 'no') continue;
      out.set(target, makeEntryFromPath(value, target, rawFlags, cwd));
    }
  }

  return out;
}

export const IMAGE_OVERRIDE_BOOT_PROMPT_INTRO =
  'The following ECS service(s) reference a deployed container image ' +
  '(ContainerImage.fromEcrRepository / fromRegistry). Local source edits ' +
  "won't reflect against a deployed image — cdk-local can substitute a " +
  'local `docker build` instead so you can iterate.\n\n' +
  'For each pinned service below, enter a Dockerfile path to use a local ' +
  'build, leave blank or type N to keep the deployed image (--watch ' +
  "reload + source edits won't take effect for that service), or pass " +
  '--no-interactive-overrides next time to skip this prompt.';

const PROMPT_SENTINEL_CUSTOM = '\0custom\0';
const PROMPT_SENTINEL_SKIP = '\0skip\0';

async function promptForOverridePath(args: {
  headline: string;
  discoveredDockerfiles: string[];
}): Promise<string> {
  const { headline, discoveredDockerfiles } = args;
  if (discoveredDockerfiles.length > 0) {
    const options = [
      ...discoveredDockerfiles.map((p) => ({ value: p, label: p })),
      { value: PROMPT_SENTINEL_CUSTOM, label: '(Enter custom path)' },
      { value: PROMPT_SENTINEL_SKIP, label: '(Skip — use ECR pin)' },
    ];
    const picked = await select({
      message: `${headline} Override with a local build?`,
      options,
    });
    if (isCancel(picked)) {
      throw new ImageOverrideError(
        'Image-override boot prompt cancelled. Re-run with --no-interactive-overrides to suppress, or pass --image-override explicitly.'
      );
    }
    if (picked === PROMPT_SENTINEL_SKIP) return '';
    if (picked !== PROMPT_SENTINEL_CUSTOM) return picked as string;
  }
  const message = `${headline} Override with a local build? [Dockerfile path / N / blank=skip]:`;
  const answer = await text({
    message,
    placeholder: '',
  });
  if (isCancel(answer)) {
    throw new ImageOverrideError(
      'Image-override boot prompt cancelled. Re-run with --no-interactive-overrides to suppress, or pass --image-override explicitly.'
    );
  }
  return ((answer as string | undefined) ?? '').trim();
}

const DOCKERFILE_SCAN_IGNORED_DIRS = new Set<string>([
  'node_modules',
  '.git',
  'cdk.out',
  'dist',
  '.next',
  '.cache',
  'build',
  'coverage',
  '.turbo',
  '.vite',
]);

const DOCKERFILE_SCAN_CAP = 10;

export function discoverDockerfiles(cwd: string): string[] {
  const found: { abs: string; rel: string; mtime: number }[] = [];
  const MAX_DEPTH = 8;
  const visit = (dir: string, depth: number): void => {
    if (depth > MAX_DEPTH) return;
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true, encoding: 'utf-8' });
    } catch {
      return;
    }
    for (const entry of entries) {
      const name = entry.name;
      if (entry.isDirectory()) {
        if (DOCKERFILE_SCAN_IGNORED_DIRS.has(name)) continue;
        if (name.startsWith('.') && name !== '.') continue;
        visit(join(dir, name), depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      if (name === 'Dockerfile' || name.startsWith('Dockerfile.')) {
        const abs = join(dir, name);
        let mtime = 0;
        try {
          mtime = statSync(abs).mtimeMs;
        } catch {
          /** best-effort — leave mtime=0 so it sorts last */
        }
        const rel = relative(cwd, abs);
        const display = rel.startsWith('.') ? rel : `./${rel}`;
        found.push({ abs, rel: display, mtime });
      }
    }
  };
  try {
    visit(cwd, 0);
  } catch {
    return [];
  }
  found.sort((a, b) => b.mtime - a.mtime);
  return found.slice(0, DOCKERFILE_SCAN_CAP).map((f) => f.rel);
}

export function mergeForService(
  serviceTarget: string,
  globals: ImageOverrideGlobals,
  perService: ReadonlyMap<string, PerServiceBuildInputs>
): {
  buildArgs: Map<string, string>;
  buildSecrets: Map<string, string>;
  targetStage?: string;
  contextDir?: string;
} {
  const buildArgs = new Map<string, string>(globals.buildArgs);
  const buildSecrets = new Map<string, string>(globals.buildSecrets);
  let targetStage = globals.targetStage;
  let contextDir = globals.contextDir;
  const overlay = perService.get(serviceTarget);
  if (overlay) {
    for (const [k, v] of overlay.buildArgs.entries()) buildArgs.set(k, v);
    for (const [k, v] of overlay.buildSecrets.entries()) buildSecrets.set(k, v);
    if (overlay.targetStage !== undefined) targetStage = overlay.targetStage;
    if (overlay.contextDir !== undefined) contextDir = overlay.contextDir;
  }
  return {
    buildArgs,
    buildSecrets,
    ...(targetStage !== undefined && { targetStage }),
    ...(contextDir !== undefined && { contextDir }),
  };
}

function makeEntryFromPath(
  raw: string,
  serviceTarget: string,
  rawFlags: RawImageOverrideFlags,
  cwd: string
): ImageOverrideEntry {
  const expanded = expandTilde(raw);
  const abs = isAbsolute(expanded) ? expanded : resolvePath(cwd, expanded);
  if (!existsSync(abs)) {
    throw new ImageOverrideError(
      `--image-override: Dockerfile '${raw}' does not exist (resolved to '${abs}').`
    );
  }
  const st = statSync(abs);
  if (!st.isFile()) {
    throw new ImageOverrideError(
      `--image-override: '${raw}' is not a regular file (resolved to '${abs}').`
    );
  }
  const merged = mergeForService(serviceTarget, rawFlags.globals, rawFlags.perService);
  let contextDir = dirname(abs);
  if (merged.contextDir !== undefined) {
    const expandedCtx = expandTilde(merged.contextDir);
    // `resolvePath` also normalizes absolute paths, so a context equal to the Dockerfile's
    // directory keeps the same image tag.
    contextDir = resolvePath(cwd, expandedCtx);
    if (!existsSync(contextDir) || !statSync(contextDir).isDirectory()) {
      throw new ImageOverrideError(
        `--image-context: '${merged.contextDir}' is not an existing directory (resolved to '${contextDir}').`
      );
    }
  }
  return {
    dockerfile: abs,
    contextDir,
    buildArgs: merged.buildArgs,
    buildSecrets: merged.buildSecrets,
    ...(merged.targetStage !== undefined && { targetStage: merged.targetStage }),
  };
}

export function buildImageOverrideTag(
  serviceTarget: string,
  entry: ImageOverrideEntry,
  platform?: string
): string {
  const hash = createHash('sha256');
  hash.update('dockerfile=');
  hash.update(entry.dockerfile);
  hash.update('\0dockerfile-bytes-sha256=');
  const dockerfileBytesDigest = createHash('sha256')
    .update(readFileSync(entry.dockerfile))
    .digest('hex');
  hash.update(dockerfileBytesDigest);
  hash.update('\0target=');
  hash.update(serviceTarget);
  hash.update('\0stage=');
  hash.update(entry.targetStage ?? '');
  hash.update('\0args={');
  for (const [k, v] of entry.buildArgs.entries()) {
    hash.update(k);
    hash.update('=');
    hash.update(v);
    hash.update(';');
  }
  hash.update('}\0secrets={');
  for (const [k, v] of entry.buildSecrets.entries()) {
    hash.update(k);
    hash.update('=');
    hash.update(v);
    hash.update(';');
  }
  hash.update('}');
  // Hash the context only when it is not the Dockerfile's directory, so default-context tags stay
  // unchanged.
  if (entry.contextDir !== dirname(entry.dockerfile)) {
    hash.update('\0context=');
    hash.update(entry.contextDir);
  }
  // Hash the platform only when set, so host-arch tags stay unchanged.
  if (platform !== undefined) {
    hash.update('\0platform=');
    hash.update(platform);
  }
  const svcSlug = serviceTarget
    .replace(/[^A-Za-z0-9]+/g, '-')
    .slice(0, 24)
    .toLowerCase();
  return `${getEmbedConfig().resourceNamePrefix}-override-${svcSlug}-${hash
    .digest('hex')
    .slice(0, 16)}:local`;
}

export async function runImageOverrideBuilds(
  overrides: ImageOverrideMap,
  platformByTarget?: ReadonlyMap<string, string | undefined>
): Promise<Map<string, string>> {
  const logger = getLogger();
  const out = new Map<string, string>();
  const builtTags: string[] = [];
  for (const [target, entry] of overrides.entries()) {
    const platform = platformByTarget?.get(target);
    const tag = buildImageOverrideTag(target, entry, platform);
    const args: string[] = ['build', '--tag', tag, '--file', entry.dockerfile];
    if (platform !== undefined) args.push('--platform', platform);
    for (const [k, v] of entry.buildArgs.entries()) {
      args.push('--build-arg', `${k}=${v}`);
    }
    for (const [id, src] of entry.buildSecrets.entries()) {
      args.push('--secret', `id=${id},src=${src}`);
    }
    if (entry.targetStage !== undefined) {
      args.push('--target', entry.targetStage);
    }
    args.push('.');
    logger.info(
      `Building override image for ${displayStackName(target)} from '${entry.dockerfile}' (tag=${tag})...`
    );
    try {
      await runDockerStreaming(args, {
        cwd: entry.contextDir,
        env: { BUILDX_NO_DEFAULT_ATTESTATIONS: '1' },
        progressLabel: `Building override image for ${displayStackName(target)}`,
      });
    } catch (err) {
      const e = err as { stderr?: string; message?: string };
      const wrapped = new ImageOverrideError(
        `docker build failed for --image-override ${displayStackName(target)} (Dockerfile=${entry.dockerfile}): ` +
          displayToolOutput(e.stderr?.trim() || e.message || String(err))
      );
      for (const priorTag of builtTags) {
        try {
          await runDockerStreaming(['image', 'rm', dockerImageOperand(priorTag)], {});
        } catch (rmErr) {
          logger.debug(
            `Image-override rollback: \`docker image rm ${priorTag}\` failed: ` +
              `${rmErr instanceof Error ? rmErr.message : String(rmErr)}.`
          );
        }
      }
      throw wrapped;
    }
    out.set(target, tag);
    builtTags.push(tag);
  }
  return out;
}

/** Must run after resolveImageOverrides, so services added at the boot prompt count as covered. */
export function enforceImageOverrideOrphans(
  rawFlags: RawImageOverrideFlags,
  resolvedOverrides: ImageOverrideMap
): void {
  if (rawFlags.perService.size === 0) return;
  const offenders: string[] = [];
  for (const [svc, overlay] of rawFlags.perService.entries()) {
    if (resolvedOverrides.has(svc)) continue;
    if (overlay.buildArgs.size > 0) {
      const keys = Array.from(overlay.buildArgs.keys()).join(', ');
      offenders.push(
        `--image-build-arg ${svc}:${keys} references a service with no --image-override mapping.`
      );
    }
    if (overlay.buildSecrets.size > 0) {
      const ids = Array.from(overlay.buildSecrets.keys()).join(', ');
      offenders.push(
        `--image-build-secret ${svc}:${ids} references a service with no --image-override mapping.`
      );
    }
    if (overlay.targetStage !== undefined) {
      offenders.push(
        `--image-target ${svc}=${overlay.targetStage} references a service with no --image-override mapping.`
      );
    }
    if (overlay.contextDir !== undefined) {
      offenders.push(
        `--image-context ${svc}=${overlay.contextDir} references a service with no --image-override mapping.`
      );
    }
  }
  if (offenders.length === 0) return;
  throw new LocalStartServiceError(
    `Per-service image-override flag(s) target a service with no --image-override ` +
      `coverage. Add the matching --image-override <service>=<dockerfile>, drop the ` +
      `per-service flag, or fix the service name:\n  ${offenders.join('\n  ')}`
  );
}

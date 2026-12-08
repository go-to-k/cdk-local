import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve as resolvePath } from 'node:path';
import { isCancel, multiselect, select, text } from '@clack/prompts';
import { CdkLocalError, LocalStartServiceError } from '../utils/error-handler.js';
import { getLogger } from '../utils/logger.js';
import { runDockerStreaming } from '../utils/docker-cmd.js';
import { getEmbedConfig } from './embed-config.js';
import { isInteractive } from './target-picker.js';
import { displayIdent, displayStackName, displayToolOutput } from '../utils/ident-display.js';
import { displayUntrustedValue } from '../utils/assembly-path.js';

/**
 * Issue #260 — expand a leading `~` / `~/` to the user's home directory
 * so the canonical npm-secret recipe
 * (`--image-build-secret npmrc=~/.npmrc`) and the analogous
 * `--image-override <svc>=~/Dockerfile` form work without the shell
 * pre-expanding (e.g. when the user wrapped the value in single quotes
 * to escape a shell-interpolation concern, or when the value came from
 * a config file that Node parses directly without shell involvement).
 *
 * Only the `~/` and bare `~` shapes are supported — `~user/foo` (named
 * user) is intentionally NOT expanded because Node has no built-in
 * for resolving an arbitrary username to its home directory; passing
 * the literal through preserves the user's input and lets `docker
 * build` surface a clear "no such file" error if they meant a real
 * tilde-prefixed file.
 */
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

/**
 * Per-target build inputs the engine collects from the CLI flags + boot
 * prompt + picker, then hands off to {@link runImageOverrideBuilds}.
 *
 * `buildArgs` / `buildSecrets` / `targetStage` are the EFFECTIVE inputs
 * for THIS target's `docker build` — already a merge of the global
 * (`--image-build-arg KEY=VAL` etc.) AND the per-service
 * (`<svc>:KEY=VAL` etc.) flag forms (issue #240). The per-service form
 * overrides the global per key when both match the target.
 */
export interface ImageOverrideEntry {
  /** Absolute path to the Dockerfile to build from. */
  dockerfile: string;
  /**
   * Absolute path to the build context directory: the `--image-context` value
   * for this target when one is given (issue #847 — a monorepo Dockerfile
   * below the context), else the Dockerfile's parent directory.
   */
  contextDir: string;
  /**
   * Effective build args for this target — global + per-service merged
   * (per-service wins on key collision). Order: globals first, then
   * per-service entries (Map iteration order = insertion order, so a
   * per-service override on a globally-set key keeps its own position
   * because the merge re-assigns the key in place).
   */
  buildArgs: Map<string, string>;
  /**
   * Effective build secrets for this target — global + per-service
   * merged (per-service wins on id collision).
   */
  buildSecrets: Map<string, string>;
  /**
   * Effective `--target <stage>` value. Per-service `<svc>=<stage>`
   * wins over the global `--image-target <stage>` when both are set.
   */
  targetStage?: string;
}

/** The fully resolved override map: service target string -> build inputs. */
export type ImageOverrideMap = Map<string, ImageOverrideEntry>;

/**
 * Errors surfaced by the engine. Used so the emulator can render a
 * consistent error class to the user (the global error handler maps
 * `CdkLocalError` subclasses to a clean stack-trace-free message).
 */
export class ImageOverrideError extends CdkLocalError {
  constructor(message: string, cause?: Error) {
    super(message, 'IMAGE_OVERRIDE_ERROR', cause);
    this.name = 'ImageOverrideError';
    Object.setPrototypeOf(this, ImageOverrideError.prototype);
  }
}

/**
 * Global build options that apply to EVERY overridden target. Issue
 * #240 added per-service variants (see {@link PerServiceBuildInputs}
 * on {@link RawImageOverrideFlags}); the global form remains the
 * baseline that per-service entries layer on top of (per-service wins
 * on key collision).
 */
export interface ImageOverrideGlobals {
  buildArgs: Map<string, string>;
  buildSecrets: Map<string, string>;
  targetStage?: string;
  /**
   * Issue #847 — global `--image-context <dir>`: the build context for every
   * overridden target, as typed (resolved against cwd when the entry is made).
   */
  contextDir?: string;
}

/**
 * Issue #240 — per-service build inputs collected from the prefixed
 * flag forms (`<svc>:KEY=VAL` for build-arg / build-secret;
 * `<svc>=stage` for target). One entry per named service; missing
 * fields fall through to the corresponding {@link ImageOverrideGlobals}
 * value at merge time.
 *
 * Service-name validation happens in {@link enforceImageOverrideOrphans}
 * AFTER picker + boot-prompt resolve — a per-service flag that names a
 * service with no `--image-override` mapping (and no boot-prompt-
 * injected mapping) is a hard error so the user can't silently get
 * "my AppService:KEY=val flag was ignored because I forgot to add
 * --image-override AppService".
 */
export interface PerServiceBuildInputs {
  buildArgs: Map<string, string>;
  buildSecrets: Map<string, string>;
  targetStage?: string;
  /** Issue #847 — per-service `--image-context <svc>=<dir>`, as typed. */
  contextDir?: string;
}

/**
 * Raw flag-parse outcome. Per-target dockerfile assignments split into
 * two buckets: explicit `<svc>=<dockerfile>` and picker-form
 * `<dockerfile>` (a bare path with no `=`, resolved against uncovered
 * pinned targets via a multi-select prompt). Both forms may appear in
 * one invocation; the emulator's resolver collapses them into a single
 * {@link ImageOverrideMap}.
 *
 * Issue #240 added the `perService` bucket: prefixed forms of the
 * build-input flags (`<svc>:KEY=VAL`, `<svc>:id=src`, `<svc>=stage`)
 * land here keyed by service name. The global counterparts stay in
 * {@link ImageOverrideGlobals}; the resolver merges global + per-service
 * per-target when promoting into {@link ImageOverrideEntry}.
 */
export interface RawImageOverrideFlags {
  /** Service target -> Dockerfile path (explicit mapping). */
  explicit: Map<string, string>;
  /**
   * Picker-form Dockerfile paths, in CLI argv order. Each fires its
   * own multi-select against the un-picked-so-far pinned targets;
   * earlier-occurrence picks are excluded from later pickers so one
   * service is never bound to two Dockerfiles.
   */
  pickerPaths: string[];
  globals: ImageOverrideGlobals;
  /**
   * Issue #240 — per-service overlay on top of {@link globals}. Keyed
   * by service name (the part LEFT of the leading `:` for build-arg /
   * build-secret; LEFT of `=` for target). Empty when no per-service
   * flag form appears in the invocation.
   */
  perService: Map<string, PerServiceBuildInputs>;
}

/**
 * Parse the raw `--image-override` / `--image-build-arg` /
 * `--image-build-secret` / `--image-target` flag arrays Commander
 * surfaces into the structured {@link RawImageOverrideFlags} shape.
 * Pure (no docker / filesystem calls); throws
 * {@link ImageOverrideError} on a malformed token so the emulator can
 * surface a clean error before any container is touched.
 *
 * - `--image-override <svc>=<dockerfile>` -> `explicit.set(svc, dockerfile)`
 * - `--image-override <dockerfile>` (no `=`) -> `pickerPaths.push(...)`
 * - `--image-build-arg KEY=VAL` -> `globals.buildArgs.set('KEY', 'VAL')`
 * - `--image-build-arg <svc>:KEY=VAL` -> `perService(svc).buildArgs.set('KEY', 'VAL')` (issue #240)
 * - `--image-build-secret id=src` -> `globals.buildSecrets.set('id', 'src')`
 * - `--image-build-secret <svc>:id=src` -> `perService(svc).buildSecrets.set('id', 'src')` (issue #240)
 * - `--image-target <stage>` -> `globals.targetStage = '<stage>'`
 * - `--image-target <svc>=<stage>` -> `perService(svc).targetStage = '<stage>'` (issue #240)
 * - `--image-context <dir>` -> `globals.contextDir = '<dir>'` (issue #847)
 * - `--image-context <svc>=<dir>` -> `perService(svc).contextDir = '<dir>'` (issue #847)
 *
 * Per-service syntax convention (issue #240):
 * - Flags whose payload already contains `=` (build-arg, build-secret)
 *   use `:` to separate the service prefix from the `<key>=<value>`
 *   payload — `<svc>:KEY=VAL`. The FIRST `:` before the FIRST `=` (if
 *   any) is treated as the prefix delimiter.
 * - Flags whose payload is a single token (target) use `=` to separate
 *   the service prefix from the stage — `<svc>=stage`. Matches the
 *   `--image-override <svc>=<dockerfile>` convention.
 * - Per-service entries override the global entry per-key when both
 *   forms set the same key on the same target. Globals still apply to
 *   every OTHER overridden target.
 *
 * Collision detection: a service target named more than once in
 * `--image-override <svc>=...` is an error (last-write-wins would
 * silently drop the earlier mapping; explicit error is clearer).
 * Repeated per-service `--image-build-arg <svc>:KEY=...` entries on
 * the same `<svc>:KEY` pair are last-write-wins (the same shape the
 * global form already uses for repeated `KEY=...` entries — both
 * forms behave identically inside their respective bucket).
 *
 * Empty-value semantics:
 * - `--image-build-arg KEY=` (empty value) is ACCEPTED. The empty
 *   string is forwarded verbatim to `docker build --build-arg KEY=`,
 *   which docker itself accepts (the canonical way to unset a
 *   Dockerfile `ARG`'s default). `KEY=` (empty key) is rejected.
 *   Per-service form `<svc>:KEY=` is similarly accepted (same empty-
 *   value semantics applied to the per-service entry).
 * - `--image-target ""` (empty value) is REJECTED — an empty
 *   `--target` is meaningless to `docker build` (`--target` is a
 *   single stage name, not a list). Per-service `<svc>=` is similarly
 *   rejected (empty stage).
 * - `--image-override <svc>=` and `--image-override =<dockerfile>`
 *   are REJECTED — both halves must be non-empty.
 * - `--image-build-secret id=` and `--image-build-secret =src` are
 *   REJECTED — both halves must be non-empty. Per-service form
 *   `<svc>:id=` and `<svc>:=src` are similarly rejected.
 */
export function parseImageOverrideFlags(input: {
  imageOverride?: string[];
  imageBuildArg?: string[];
  imageBuildSecret?: string[];
  /**
   * `--image-target` may now be repeated to support per-service forms
   * alongside a global. Accepts the legacy single-string shape too,
   * so existing call sites that pass a scalar don't break.
   */
  imageTarget?: string | string[];
  /**
   * Issue #847 — `--image-context <dir>` (global) or `<svc>=<dir>`
   * (per-service): the `docker build` context, for a Dockerfile that lives
   * below it (a monorepo whose apps share code). Same shape as `imageTarget`.
   */
  imageContext?: string | string[];
}): RawImageOverrideFlags {
  const explicit = new Map<string, string>();
  const pickerPaths: string[] = [];
  const perService = new Map<string, PerServiceBuildInputs>();
  // Lazily fetch / create a per-service bucket. Centralized so we don't
  // forget to initialize a new `PerServiceBuildInputs` on the first
  // touch of a service name.
  const getPerSvc = (svc: string): PerServiceBuildInputs => {
    let entry = perService.get(svc);
    if (!entry) {
      entry = { buildArgs: new Map(), buildSecrets: new Map() };
      perService.set(svc, entry);
    }
    return entry;
  };
  // Split a `<svc>:<rest>` raw token at the FIRST `:` BEFORE the FIRST
  // `=` (if any). Returns null when the raw value carries no leading
  // service prefix (i.e. the value is the legacy global form).
  // The `:` MUST precede the `=` to count as a per-service prefix —
  // otherwise a `KEY=val:with:colons` value would be misparsed.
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
    // No `=` -> picker form. An absolute path or a relative one both
    // pass through verbatim; existence is checked downstream when the
    // engine resolves which target this path binds to.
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
      // Per-service form `<svc>:KEY=VAL`. Validate KEY=VAL inside the
      // post-prefix `rest` portion under the same rules the global
      // form uses (empty VAL OK, empty KEY rejected).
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
      // Per-service form `<svc>:id=src`. Validate id=src inside `rest`
      // under the same rules as global (both halves non-empty).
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
      // Issue #260: tilde-expand BEFORE the absolute check + cwd-join
      // so `~/.npmrc` resolves to `<HOME>/.npmrc` instead of
      // `<cwd>/~/.npmrc`. Absolute paths after expansion pass through.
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
    // Resolve `src` against `process.cwd()` (not the build context
    // dir = Dockerfile parent, which is where `docker build`
    // resolves a relative `--secret src=...` against). Users type
    // these from the repo root (e.g. `--image-build-secret
    // npmrc=./.npmrc`), expecting the path to mean what every other
    // CLI flag means — relative to where they ran the command.
    // Mirrors the absolute-resolution behavior of
    // `--image-override <path>` in {@link makeEntryFromPath}.
    //
    // Issue #260: tilde-expand BEFORE the absolute check + cwd-join
    // so `--image-build-secret npmrc=~/.npmrc` resolves to
    // `<HOME>/.npmrc` (the canonical npm-secret recipe documented in
    // the README) instead of literally appending `~/.npmrc` to cwd.
    const expanded = expandTilde(src);
    const absSrc = isAbsolute(expanded) ? expanded : resolvePath(process.cwd(), expanded);
    buildSecrets.set(id, absSrc);
  }

  const globals: ImageOverrideGlobals = { buildArgs, buildSecrets };
  // `--image-target` accepts either a single scalar (legacy / global)
  // or an array (per-service variants + an optional global). Coerce
  // to an array up-front so the loop body handles both shapes.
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
      // Global form: a bare stage name. Last write wins when the user
      // repeated the flag with multiple bare values (parser is liberal
      // so an accidental `--image-target a --image-target b` doesn't
      // hard-error; the latter overrides). Trim mirrors the per-service
      // branch below so `--image-target ' builder '` is treated the same
      // way regardless of which form the user picked.
      globals.targetStage = raw.trim();
      continue;
    }
    // Per-service form: `<svc>=<stage>`. Both halves must be non-empty.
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

  // Issue #847 — `--image-context`: same `<dir>` / `<svc>=<dir>` shape as
  // `--image-target`. A global directory whose name contains `=` must use the
  // per-service form. Existence is checked when the entry is made.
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

/**
 * Issue #659 — rewrite the `<service>` keys of the explicit
 * `--image-override <service>=<dockerfile>` mappings and of the per-service
 * build-input flags from a user-facing ALIAS to the pinned TARGET STRING the
 * rest of the engine is keyed by.
 *
 * The pinned set holds the target string the boot resolved (the user's own
 * positional argument for `start-service` / `run-task`, `Stack:LogicalId` for
 * each service `start-alb` expands from the ALB), while the documented key is
 * the short service name (`--image-override AppService=./Dockerfile`). Without
 * this step such a mapping matched no pinned target and was dropped with a
 * warning, so the deployed-registry image was pulled instead.
 *
 * `pinnedAliases` maps each pinned target to the other names it answers to.
 * A key that IS a pinned target is kept as-is (exact match wins over any
 * alias); a key matching exactly one target's alias is rewritten to it; a key
 * matching NO alias is kept unchanged, so Stage 1's "not in the pinned-target
 * set" warning and {@link enforceImageOverrideOrphans} still report it. Throws
 * {@link ImageOverrideError} when a key matches the aliases of more than one
 * pinned target, when two explicit keys resolve to the same target, or when
 * two per-service overlays merged onto one target disagree on a value — each
 * would otherwise silently drop a mapping. Pure; returns a new
 * {@link RawImageOverrideFlags} sharing the picker paths and globals.
 *
 * Host-side use case: a host CLI that calls {@link parseImageOverrideFlags} +
 * {@link resolveImageOverrides} itself runs this between them (feeding
 * `listPinnedTargets`' `aliases`) so its `--image-override` accepts the same
 * service keys, and passes the RESULT to {@link enforceImageOverrideOrphans}.
 */
export function canonicalizeImageOverrideKeys(
  rawFlags: RawImageOverrideFlags,
  pinnedAliases: ReadonlyMap<string, ReadonlyArray<string>>,
  /**
   * Every target string this run booted, pinned or not. A key equal to one
   * of them is kept as-is, so a pinned target's alias never captures the
   * exact name of a sibling CDK-asset target (which Stage 1 then warns about).
   */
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

  // Per-service overlays spelled two ways for one target (e.g. a build-arg
  // keyed `AppService` beside a target stage keyed `Stack:AppService`) are
  // MERGED; only a genuine conflict — one key / id / stage given two
  // different values — is refused.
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

/**
 * Resolve `--image-override` flag inputs (raw) + a list of pinned
 * service targets into the final {@link ImageOverrideMap}. Walks four
 * stages:
 *
 *   1. Apply every explicit `<svc>=<dockerfile>` mapping. A service in
 *      `explicit` but NOT in `pinnedTargets` is a no-op warning
 *      (logged at warn) — the user named a non-pinned target, which
 *      probably indicates a typo or a CDK app change; we don't fail.
 *   2. For each picker-form Dockerfile path, fire a multi-select against
 *      the still-uncovered pinned targets. A single picker-form path
 *      may bind to multiple targets (one Dockerfile shared across N
 *      services); already-bound targets are excluded from later pickers.
 *      Skipped when not in a TTY OR `noInteractive` is true — those
 *      contexts emit a warning and skip the picker path (treated as
 *      "no override for any target").
 *   3. Optional boot prompt: when `interactiveBootPrompt` is true AND
 *      we're in a TTY, walk each remaining uncovered pinned target
 *      and ask "Override with a local build? [path / N]" via clack's
 *      `text` prompt. A non-empty answer is treated as an additional
 *      explicit mapping; `N` / empty / Esc skips the target.
 *
 * Returns the resolved override map. Throws
 * {@link ImageOverrideError} on a malformed picker response or a
 * Dockerfile path that doesn't exist (caught up-front before any
 * docker build runs).
 */
export async function resolveImageOverrides(args: {
  rawFlags: RawImageOverrideFlags;
  /**
   * Service target strings whose representative image is pinned to a
   * deployed registry (the engine only needs the names, not the full
   * resolved services).
   */
  pinnedTargets: ReadonlyArray<string>;
  /**
   * Display label per pinned target (typically the deployed-registry
   * URI from {@link describePinnedImageUri}). Surfaced in the boot
   * prompt + picker hint so the user knows which image they're
   * overriding. Optional — falls back to the target name.
   */
  pinnedLabels?: ReadonlyMap<string, string>;
  /**
   * When true and a TTY is present AND a picker-form Dockerfile or a
   * boot-prompt path was supplied, the engine prompts. When false /
   * non-TTY, prompts are skipped and the resolver returns whatever
   * the explicit map covers (possibly empty).
   */
  interactiveBootPrompt?: boolean;
  /**
   * When true, every interactive prompt is suppressed (boot prompt
   * AND picker-form). Mirrors `--no-interactive-overrides`.
   */
  noInteractive?: boolean;
  /**
   * Working directory used to resolve relative `--image-override`
   * paths. Defaults to `process.cwd()`. Passed in so tests can inject
   * a tmp dir.
   */
  cwd?: string;
}): Promise<ImageOverrideMap> {
  const logger = getLogger();
  const { rawFlags, pinnedTargets, noInteractive } = args;
  const cwd = args.cwd ?? process.cwd();
  const pinnedSet = new Set(pinnedTargets);
  const labels = args.pinnedLabels ?? new Map();

  // Stage 1: explicit mappings.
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

  // Stage 2: picker-form Dockerfile paths.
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
        // Picker form may bind one Dockerfile to MULTIPLE targets. Each
        // target merges its own per-service overlay (no cross-talk),
        // so the entries differ per target whenever a per-service flag
        // touches one of the picked services.
        for (const t of chosen) out.set(t, makeEntryFromPath(dockerfileRaw, t, rawFlags, cwd));
      }
    }
  }

  // Stage 3: interactive boot prompt for the still-uncovered pinned
  // targets. Gated on TTY + the caller's opt-in flag + the user not
  // having passed --no-interactive-overrides.
  if (args.interactiveBootPrompt === true && isInteractive() && noInteractive !== true) {
    // Issue #259 — auto-detect Dockerfiles under cwd ONCE per session
    // so each per-target prompt can offer them as a picker. The scan
    // is best-effort (filesystem errors fall through silently), but a
    // populated list flips the per-target prompt from a free-text
    // input to a `select` with the discovered Dockerfiles + an
    // "Enter custom path" + "Skip" pair of sentinels. When the scan
    // turns up nothing, fall back to the existing text prompt.
    const discoveredDockerfiles = discoverDockerfiles(cwd);
    // Issue #258 — fire the intro copy ONCE per session (right before
    // the first per-target prompt) so the user sees what's happening
    // without it being repeated for every pinned target.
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
      // Accept any case variant of `n` / `no` as a skip sentinel
      // (matches the [Dockerfile path / N / blank=skip] hint shown to
      // the user on the text-fallback path). Empty input also skips.
      if (!value) continue;
      const lower = value.toLowerCase();
      if (lower === 'n' || lower === 'no') continue;
      out.set(target, makeEntryFromPath(value, target, rawFlags, cwd));
    }
  }

  return out;
}

/**
 * Issue #258 — one-shot intro copy surfaced ONCE per session right before
 * the first Stage 3 per-target boot prompt. Explains WHAT the prompt is
 * doing (cdk-local can substitute a local `docker build` for a deployed
 * ECR pin so source iteration still works), what the user's options are
 * (Dockerfile path / blank-or-N to skip), and how to opt out
 * (`--no-interactive-overrides`). Exported so binding tests can pin the
 * exact copy.
 */
export const IMAGE_OVERRIDE_BOOT_PROMPT_INTRO =
  'The following ECS service(s) reference a deployed container image ' +
  '(ContainerImage.fromEcrRepository / fromRegistry). Local source edits ' +
  "won't reflect against a deployed image — cdk-local can substitute a " +
  'local `docker build` instead so you can iterate.\n\n' +
  'For each pinned service below, enter a Dockerfile path to use a local ' +
  'build, leave blank or type N to keep the deployed image (--watch ' +
  "reload + source edits won't take effect for that service), or pass " +
  '--no-interactive-overrides next time to skip this prompt.';

/**
 * Issue #259 — sentinel values returned from the Stage 3 `select` picker
 * when the user picks the "Enter custom path" or "Skip" option. Distinct
 * from any possible Dockerfile path so the caller can switch on them
 * without ambiguity.
 */
const PROMPT_SENTINEL_CUSTOM = '\0custom\0';
const PROMPT_SENTINEL_SKIP = '\0skip\0';

/**
 * Issue #259 — fire one per-target prompt. When at least one Dockerfile
 * was auto-detected under cwd the prompt is a `select` with the
 * discovered paths + an "Enter custom path" + "Skip" pair; otherwise it
 * falls back to a free-text input (the legacy shape). Returns the raw
 * answer string the caller passes to {@link makeEntryFromPath}, or an
 * empty string for skip / cancel-by-empty. Cancel (Ctrl+C / Esc) throws
 * {@link ImageOverrideError}.
 */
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
    // Custom path — fall through to a text prompt so the user can
    // type one not surfaced by the auto-detect scan (e.g. outside
    // cwd, or inside an excluded directory).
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

/**
 * Issue #259 — directories the Dockerfile auto-detect scan skips. These
 * are dirs where Dockerfiles, if any, are build artifacts or vendored
 * dependencies, not the user's iteration target. Kept top-level only so
 * a `dist/` somewhere in a sub-tree (e.g. `packages/foo/dist/`) is also
 * skipped by name match.
 */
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

/** Cap the auto-detected Dockerfile list so the picker stays usable in large monorepos. */
const DOCKERFILE_SCAN_CAP = 10;

/**
 * Issue #259 — depth-limited recursive scan for `Dockerfile` /
 * `Dockerfile.*` files under `cwd`. Excludes the build-artifact /
 * dependency directories listed in {@link DOCKERFILE_SCAN_IGNORED_DIRS}
 * (by name match, at any depth) and caps the result at
 * {@link DOCKERFILE_SCAN_CAP} entries selected by mtime (newest first)
 * so a monorepo with hundreds of Dockerfiles stays manageable in the
 * picker. Returned paths are relative to `cwd` and prefixed with `./`
 * so they round-trip cleanly through `resolvePath(cwd, ...)`.
 *
 * Best-effort: a per-directory read failure (permission denied,
 * unreadable symlink target, race with a concurrent rm -rf) is logged
 * at debug and the offending directory is skipped — the scan does not
 * propagate filesystem errors up because the Stage 3 prompt must
 * still fire even if the auto-detect helper hits a snag.
 *
 * Hard depth cap of 8 segments below `cwd` keeps the scan bounded even
 * when an excluded directory is named differently than the default
 * set (the user's monorepo has its own conventions); pathological
 * cases hit the cap before the response becomes annoying.
 *
 * Exported for unit-testing the scan logic directly against a tmp
 * fixture tree.
 */
export function discoverDockerfiles(cwd: string): string[] {
  const found: { abs: string; rel: string; mtime: number }[] = [];
  const MAX_DEPTH = 8;
  const visit = (dir: string, depth: number): void => {
    if (depth > MAX_DEPTH) return;
    // Pass `encoding: 'utf-8'` alongside `withFileTypes: true` so the
    // overload resolves to `Dirent<string>` rather than the buffer-typed
    // variant TypeScript otherwise picks here.
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true, encoding: 'utf-8' });
    } catch {
      return;
    }
    for (const entry of entries) {
      const name = entry.name;
      // Skip dot-files at root level (e.g. `.DS_Store`) but allow
      // explicit Dockerfile.* matches (which never start with a dot).
      if (entry.isDirectory()) {
        if (DOCKERFILE_SCAN_IGNORED_DIRS.has(name)) continue;
        if (name.startsWith('.') && name !== '.') continue;
        visit(join(dir, name), depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      // `Dockerfile` exact, OR `Dockerfile.<anything>`. Case-sensitive
      // by design — `dockerfile` lowercase is not the conventional
      // filename and Docker itself doesn't auto-pick it up.
      if (name === 'Dockerfile' || name.startsWith('Dockerfile.')) {
        const abs = join(dir, name);
        let mtime = 0;
        try {
          mtime = statSync(abs).mtimeMs;
        } catch {
          /* best-effort — leave mtime=0 so it sorts last */
        }
        const rel = relative(cwd, abs);
        // Prefix `./` so the resolved path round-trips through
        // resolvePath(cwd, ...) without ambiguity vs a bare basename
        // that could be mistaken for a $PATH lookup elsewhere.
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

/**
 * Issue #240 — produce the EFFECTIVE per-target build inputs by layering
 * a per-service overlay on top of the global baseline. Per-service
 * entries override the global per-key (and per-service `targetStage`
 * overrides the global `targetStage`).
 *
 * The returned Maps are fresh copies — the caller may mutate the
 * resulting {@link ImageOverrideEntry}'s Maps without bleeding back
 * into the shared global Maps inside {@link RawImageOverrideFlags}.
 * Per-service entries are merged AFTER globals so a key shared between
 * the two ends up with the per-service value (Map's `set` overwrites
 * on duplicate key).
 */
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

/**
 * Promote a per-target Dockerfile path + raw flags into a full
 * {@link ImageOverrideEntry}. Resolves the path against `cwd`, asserts
 * the Dockerfile exists and is a regular file (so the user sees
 * "file not found" up-front rather than mid-`docker build`), and
 * derives the build context: the target's `--image-context` directory when
 * one is given (issue #847; resolved against `cwd` and asserted to be an
 * existing directory), else the Dockerfile's parent directory.
 *
 * Issue #240 — `serviceTarget` is now part of the entry-construction
 * input so the global + per-service merge runs per target.
 */
function makeEntryFromPath(
  raw: string,
  serviceTarget: string,
  rawFlags: RawImageOverrideFlags,
  cwd: string
): ImageOverrideEntry {
  // Issue #260: tilde-expand BEFORE the absolute check + cwd-join so
  // `--image-override Svc=~/Dockerfile` and a boot-prompt answer of
  // `~/Dockerfile` resolve to `<HOME>/Dockerfile` instead of
  // `<cwd>/~/Dockerfile`. Mirrors the build-secret `src` resolution.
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
    // `resolvePath` also normalizes an absolute value (`/a/../b`, a trailing
    // `/`), so a context equal to the Dockerfile's directory keeps its tag.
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

/**
 * Deterministic local-only image tag for one override entry. Fingerprints
 * the Dockerfile path + its CONTENTS (sha256 of the bytes) + service
 * target + build args / secrets / stage. Including the Dockerfile bytes
 * means an edit to the Dockerfile flips the tag — the rebuild rolling
 * primitive then boots a new container under the bumped tag instead of
 * reusing the old build's cached layers under a stale tag. Two
 * back-to-back runs against an unchanged Dockerfile + flags still hit
 * the same tag so docker's layer cache works.
 *
 * Tag shape: `<resourceNamePrefix>-override-<svcSlug>-<hash>:local`.
 * `:local` is intentionally NOT `:latest` so a `docker pull` on it fails
 * fast (these images are local-build-only by design).
 *
 * Throws on a missing Dockerfile — the caller has already asserted
 * existence in {@link makeEntryFromPath}, so a throw here is a
 * programming error (or the Dockerfile vanished between resolve and
 * build, which is a race the user wants to know about).
 */
export function buildImageOverrideTag(
  serviceTarget: string,
  entry: ImageOverrideEntry,
  platform?: string
): string {
  const hash = createHash('sha256');
  hash.update('dockerfile=');
  hash.update(entry.dockerfile);
  hash.update('\0dockerfile-bytes-sha256=');
  // Hash the Dockerfile contents so an edit to the file flips the tag.
  // sha256 the file (small text, sync read is fine) and feed the digest
  // into the outer hash. existsSync was already asserted up-front by
  // `makeEntryFromPath`; a vanished-since-resolve race surfaces here
  // as an exception with a clear path in the message.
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
  // Issue #847 — a non-default build context changes what is built. Hashed
  // only when it differs from the Dockerfile's parent, so every tag built
  // before `--image-context` existed stays the same.
  if (entry.contextDir !== dirname(entry.dockerfile)) {
    hash.update('\0context=');
    hash.update(entry.contextDir);
  }
  // #1038 — the `--platform` the image is built for, so `docker run` never
  // reuses an override built for another architecture. Hashed only when
  // set, so a host-arch build keeps the tag it had before.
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

/**
 * Build every overridden image via `docker build`. Returns a per-target
 * `serviceTarget -> localTag` map the emulator threads into each
 * runner's `imageOverrideByContainer` (mutating the resolved service's
 * representative container's image to this tag).
 *
 * Each build runs sequentially (parallelism is left to docker's own
 * BuildKit cache — most overrides share a base image, so a sequential
 * order maximizes cache reuse). On any failure the function rejects
 * with {@link ImageOverrideError}; the emulator surfaces this before
 * any container is started.
 *
 * Partial-failure rollback (issue #242 / N3): when build N (1-indexed)
 * fails, the 1..(N-1) successfully built local-only tags from THIS run
 * are best-effort `docker image rm`'d before re-throwing. Not a leak
 * (the tags are deterministic per
 * {@link buildImageOverrideTag} so a re-run collides safely with any
 * leftover), but the cleanup keeps the local Docker daemon tidy after
 * a failed boot — disk-pressure scenarios that occasionally surface
 * on dev laptops never accumulate orphan override images across a
 * day of iterations. Cleanup failures are logged at `debug` (another
 * container could be using the image, the image could already have
 * been removed by a parallel `docker system prune`, etc.) and the
 * loop continues so one un-removable tag doesn't shadow the others.
 * The originating {@link ImageOverrideError} is always the thrown
 * value — a cleanup-step error never replaces it.
 */
export async function runImageOverrideBuilds(
  overrides: ImageOverrideMap,
  /**
   * #1038 — per target, the docker platform its task RUNS as (resolved by
   * `resolveEcsTaskPlatform`: `--platform` > `RuntimePlatform`). The build
   * uses the same value and keys the tag by it. Absent / `undefined` for a
   * target: no `--platform` (the host's architecture), as before.
   */
  platformByTarget?: ReadonlyMap<string, string | undefined>
): Promise<Map<string, string>> {
  const logger = getLogger();
  const out = new Map<string, string>();
  // Track every successfully built tag from THIS invocation so a
  // mid-run failure can `docker image rm` them (N3). Distinct from
  // `out` for clarity — `out` is the success-path return value;
  // `builtTags` is the rollback bookkeeping.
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
        // The pre-spawn `logger.info` line above explains WHAT is being
        // built (which target, which Dockerfile, which tag). The spinner's
        // job is just to show MOTION so a multi-minute BuildKit build
        // doesn't look like cdk-local hung. The shorter label keeps the
        // spinner line readable on narrow terminals — the (tag=...) detail
        // already shipped via the info log line and is in the scrollback.
        progressLabel: `Building override image for ${displayStackName(target)}`,
      });
    } catch (err) {
      const e = err as { stderr?: string; message?: string };
      const wrapped = new ImageOverrideError(
        `docker build failed for --image-override ${displayStackName(target)} (Dockerfile=${entry.dockerfile}): ` +
          displayToolOutput(e.stderr?.trim() || e.message || String(err))
      );
      // Best-effort rollback: remove every tag built earlier in this
      // run. Per-tag failures are logged at debug + swallowed so the
      // originating build error stays the surfaced one.
      for (const priorTag of builtTags) {
        try {
          await runDockerStreaming(['image', 'rm', priorTag], {});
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

/**
 * Issue #240 — orphan validation. A per-service build-input flag
 * (`--image-build-arg <svc>:KEY=VAL`, `--image-build-secret
 * <svc>:id=src`, or `--image-target <svc>=stage`) names a service that
 * MUST appear in the resolved override map — otherwise the per-service
 * value silently gets discarded because no `docker build` runs for
 * that service.
 *
 * Called AFTER {@link resolveImageOverrides} (Stage 3 boot prompt
 * complete) so a service the user added via the prompt counts as
 * covered. A still-orphan per-service flag at this point means the
 * user typo'd the service name OR forgot a corresponding
 * `--image-override <svc>=<dockerfile>` mapping (and either chose `N`
 * in the boot prompt or ran with `--no-interactive-overrides`).
 *
 * Throws {@link LocalStartServiceError} naming every offending
 * `<flag>` + `<service>` pair so the user can fix all in one go
 * (matches the `enforceStrictOverrides` pattern). Mutates nothing.
 *
 * Host-side use case: cdkd and other shim hosts that wrap the engine
 * re-export this via `cdk-local/internal` and call it right after
 * their own `resolveImageOverrides` invocation to inherit the same
 * orphan-detection semantics.
 *
 * @param rawFlags Output of {@link parseImageOverrideFlags}.
 * @param resolvedOverrides Output of {@link resolveImageOverrides}
 *   (after the boot prompt has run).
 */
export function enforceImageOverrideOrphans(
  rawFlags: RawImageOverrideFlags,
  resolvedOverrides: ImageOverrideMap
): void {
  if (rawFlags.perService.size === 0) return;
  const offenders: string[] = [];
  for (const [svc, overlay] of rawFlags.perService.entries()) {
    if (resolvedOverrides.has(svc)) continue;
    // Surface one line per offending FLAG kind so the user sees every
    // piece they need to fix, not just the first.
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

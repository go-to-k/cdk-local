import { readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { sanitizeServiceExceptionMessage } from '../local/credential-error.js';

/** Assembly paths are untrusted: render them in messages only through displayUntrustedValue. */

export type ResolvedAssemblyPath =
  | {
      readonly contained: true;
      readonly path: string;
    }
  | {
      readonly contained: false;
      readonly escape: 'lexical';
      readonly path: string;
    }
  | {
      readonly contained: false;
      readonly escape: 'symlink';
      readonly path: string;
      readonly realPath: string;
    };

export type AssemblyPathEscape = Extract<ResolvedAssemblyPath, { contained: false }>;

function isInside(base: string, candidate: string): boolean {
  const rel = relative(base, candidate);
  if (rel === '' || rel === '..') return false;
  if (rel.startsWith(`..${sep}`)) return false;
  // False only on win32, where paths on different roots give an absolute `relative` result; keep
  // the check even though POSIX never needs it.
  return !isAbsolute(rel);
}

/** Must stay `.native`: plain realpathSync folds `..` lexically and disagrees with the kernel. */
function tryRealpath(p: string): string | undefined {
  try {
    return realpathSync.native(p);
  } catch {
    return undefined;
  }
}

function tryReadlink(p: string): string | undefined {
  try {
    return readlinkSync(p);
  } catch {
    return undefined;
  }
}

const MAX_LINK_HOPS = 40;

/** Bounds recursion. Exhaustion fails open, so consumers must check existence or mount the path. */
const MAX_PATH_COMPONENTS = 1000;

/**
 * Best-effort for nonexistent paths; a caller that creates files through the path needs its own
 * `lstat`.
 */
function resolveThroughLinks(target: string, hops = 0, climbs = 0): string | undefined {
  const direct = tryRealpath(target);
  if (direct !== undefined) return direct;
  if (hops >= MAX_LINK_HOPS) return undefined;
  if (climbs >= MAX_PATH_COMPONENTS) return undefined;

  const parent = dirname(target);
  if (parent === target) return undefined;

  const realParent = resolveThroughLinks(parent, hops, climbs + 1);
  if (realParent === undefined) return undefined;

  const link = tryReadlink(target);
  if (link === undefined) {
    return join(realParent, basename(target));
  }
  // Resolve against realParent, not dirname(target), or a leading `..` can make an escape look
  // contained.
  return resolveThroughLinks(resolve(realParent, link), hops + 1, climbs);
}

/**
 * Uses `join`, not `resolve`, to match the path callers open. Not safe against concurrent rewrites
 * of the directory.
 */
export function resolveAssemblyPath(
  dir: string,
  candidate: string,
  options?: {
    /**
     * Widens only the containment root. Never pass an assembly-supplied value: an ancestor such as
     * '/' admits everything.
     */
    containWithin?: string;
  }
): ResolvedAssemblyPath {
  const base = resolve(dir);
  const bound = options?.containWithin === undefined ? base : resolve(options.containWithin);
  const joined = resolve(join(base, candidate));

  if (!isInside(bound, joined)) {
    return { contained: false, escape: 'lexical', path: joined };
  }

  const realBound = resolveThroughLinks(bound);
  if (realBound !== undefined) {
    const realTarget = resolveThroughLinks(joined);
    if (realTarget !== undefined && !isInside(realBound, realTarget)) {
      return { contained: false, escape: 'symlink', path: joined, realPath: realTarget };
    }
  }

  return { contained: true, path: joined };
}

export function absoluteAssemblyPathEscape(
  bound: string,
  absolutePath: string
): AssemblyPathEscape | undefined {
  const resolvedBound = resolve(bound);
  const target = resolve(absolutePath);
  const lexicallyOutside = !isInside(resolvedBound, target) && target !== resolvedBound;

  const realBound = resolveThroughLinks(resolvedBound);
  const realTarget = resolveThroughLinks(target);
  const reallyOutside =
    realBound === undefined || realTarget === undefined
      ? undefined
      : !isInside(realBound, realTarget) && realTarget !== realBound;

  if (lexicallyOutside) {
    // Only `false` (same place by real path) exonerates; `undefined` (could not look) must stay an
    // escape.
    if (reallyOutside === false) return undefined;
    return { contained: false, escape: 'lexical', path: target };
  }
  if (reallyOutside === true) {
    return { contained: false, escape: 'symlink', path: target, realPath: realTarget! };
  }
  return undefined;
}

export function namesTheSameDirectory(bound: string, candidate: string): boolean {
  const resolvedBound = resolve(bound);
  const target = resolve(candidate);
  if (target === resolvedBound) return true;
  const realBound = resolveThroughLinks(resolvedBound);
  const realTarget = resolveThroughLinks(target);
  return realBound !== undefined && realTarget !== undefined && realBound === realTarget;
}

export function assemblyPathEscape(
  base: string,
  bound: string,
  candidate: string
): AssemblyPathEscape | undefined {
  if (isAbsolute(candidate)) return absoluteAssemblyPathEscape(bound, candidate);
  const resolved = resolveAssemblyPath(base, candidate, { containWithin: bound });
  if (resolved.contained || namesTheSameDirectory(bound, resolved.path)) return undefined;
  return resolved;
}

export function renderAssemblyPathEscape(
  escape: AssemblyPathEscape,
  dir: string,
  action: string,
  provenanceOverride?: string
): string {
  const provenance =
    provenanceOverride ??
    `CDK emits assembly paths that stay inside the assembly directory; one that leaves it ` +
      `indicates the synth output was hand-modified or generated by a non-CDK toolchain. ` +
      `Refusing to ${action}.`;
  const base = resolve(dir);
  const realBase = resolveThroughLinks(base) ?? base;
  const shownPath = displayUntrustedValue(escape.path);
  const shownBase = displayUntrustedValue(base);
  if (escape.escape === 'symlink') {
    if (escape.realPath === realBase) {
      return (
        `resolves to ${shownPath}, a symbolic link to the directory ` +
        `${shownBase} itself rather than to a path inside it. ${provenance}`
      );
    }
    return (
      `resolves to ${shownPath}, which leads through a symbolic link to ` +
      `${displayUntrustedValue(escape.realPath)}, outside ${shownBase}. ${provenance}`
    );
  }
  if (escape.path === base) {
    return `names the directory ${shownBase} itself rather than a path inside it. ${provenance}`;
  }
  return `resolves to ${shownPath}, outside ${shownBase}. ${provenance}`;
}

/**
 * Excludes blank-drawing and quote-shaped letters; not all of `\p{Lm}`, since U+30FC is common in
 * Japanese names.
 */
const VISIBLE_LETTER = new RegExp(
  String.raw`^(?![\p{Default_Ignorable_Code_Point}\u02b0-\u02ff\u0374\u0559\u07f4\u07f5\ua78b\ua78c\uff9e\uff9f])[\p{L}\p{N}]$`,
  'u'
);

const COMBINING_MARK = /^\p{M}$/u;

/** Test before the mark rule: some default-ignorables are combining marks and draw as nothing. */
const DEFAULT_IGNORABLE = /^\p{Default_Ignorable_Code_Point}$/u;

const BARE_PUNCTUATION = /^[/\\._~+@:=-]$/;

/**
 * Test one character at a time: a `^(...)+$` regex over the whole value can backtrack
 * exponentially.
 */
function classify(chars: readonly string[]): Array<'bare' | 'shown' | 'escaped'> {
  let afterLetter = false;
  return chars.map((ch) => {
    if (DEFAULT_IGNORABLE.test(ch)) {
      afterLetter = false;
      return 'escaped';
    }
    if (COMBINING_MARK.test(ch)) return afterLetter ? 'bare' : 'escaped';
    afterLetter = VISIBLE_LETTER.test(ch);
    if (afterLetter || BARE_PUNCTUATION.test(ch)) return 'bare';
    return ch >= ' ' && ch <= '~' ? 'shown' : 'escaped';
  });
}

/** Render untrusted values with this; add no quotes around the result, it supplies its own. */
export function displayUntrustedValue(value: string): string {
  const clean = sanitizeServiceExceptionMessage(value);
  const chars = Array.from(clean);
  const kinds = classify(chars);
  if (clean === value && chars.length > 0 && kinds.every((k) => k === 'bare')) return clean;
  let body = '';
  chars.forEach((ch, i) => {
    if (ch === '"' || ch === '\\') body += `\\${ch}`;
    else if (kinds[i] !== 'escaped') body += ch;
    else {
      for (let u = 0; u < ch.length; u++) {
        body += `\\u${ch.charCodeAt(u).toString(16).padStart(4, '0')}`;
      }
    }
  });
  return `"${body}"`;
}

/**
 * Leading letter or digit rules out option-like values and `~` expansion; the other characters
 * need no shell quoting.
 */
const PASTEABLE_COMMAND_ARG = /^[A-Za-z0-9][A-Za-z0-9~_.-]*$/;

/** If this fails, omit the value from the command; quoting does not stop `'--x'` being an option. */
export function isPasteableCommandArg(value: string): boolean {
  return PASTEABLE_COMMAND_ARG.test(value) && displayUntrustedValue(value) === value;
}

import { existsSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { getEmbedConfig } from '../local/embed-config.js';
import {
  type AssemblyPathEscape,
  absoluteAssemblyPathEscape,
  displayUntrustedValue,
  namesTheSameDirectory,
  renderAssemblyPathEscape,
  resolveAssemblyPath,
} from '../utils/assembly-path.js';
import { getLogger } from '../utils/logger.js';

export interface AssetSourcePathOptions {
  manifestDir: string;
  value: string;
  assetOutdir: string;
  /**
   * 'fold': leading / is ignored; 'honour': used as written, refused outside the outdir;
   * 'honour-warn': same, but a project folder is accepted with a warning.
   */
  absolute: 'fold' | 'honour' | 'honour-warn';
  field: 'source.path' | 'source.directory';
  /**
   * `subject` must already be safe to print: wrap assembly-chosen values in displayUntrustedValue,
   * without extra quotes.
   */
  subject: string;
  action: string;
  sink: string;
  wrapError: (message: string) => Error;
}

/**
 * Callers must open the returned path, not re-join the raw value: the OS applies `..` after
 * following a symlink.
 */
export function resolveAssetSourcePath(opts: AssetSourcePathOptions): string {
  const { manifestDir, value, assetOutdir, field, subject, action, wrapError } = opts;
  const shownValue = displayUntrustedValue(value);

  if (isAbsolute(value) && opts.absolute !== 'fold') {
    const absolute = resolve(value);
    const escape = absoluteAssemblyPathEscape(assetOutdir, absolute);
    if (escape !== undefined && opts.absolute === 'honour') {
      throw wrapError(
        `${subject} has an absolute ${field}=${shownValue} which ` +
          renderAssemblyPathEscape(escape, assetOutdir, action)
      );
    }
    if (escape !== undefined) {
      const refusal = originScopeRefusal(absolute, assetOutdir);
      if (refusal !== undefined) {
        throw wrapError(
          `${subject} has an absolute ${field}=${shownValue} which ${refusal}. ` +
            `An absolute ${field} is accepted only as a cdk synth --no-staging source ` +
            `folder: a directory inside your project (the git work tree holding the ` +
            `output directory, or the current directory when it contains the output ` +
            `directory or is a git work-tree root), not under a credential or ` +
            `version-control directory. Refusing to ${action}.`
        );
      }
      warnAbsoluteOutsideAssembly(opts, absolute, escape);
      return absolute;
    }
    if (namesTheSameDirectory(assetOutdir, absolute)) {
      warnWholeAssemblyAsSource(opts, absolute);
    }
    return absolute;
  }

  const resolved = resolveAssemblyPath(manifestDir, value, { containWithin: assetOutdir });
  if (resolved.contained) return resolved.path;
  if (namesTheSameDirectory(assetOutdir, resolved.path)) {
    warnWholeAssemblyAsSource(opts, resolved.path);
    return resolved.path;
  }
  throw wrapError(
    `${subject} has ${field}=${shownValue} which ` +
      renderAssemblyPathEscape(resolved, assetOutdir, action)
  );
}

/**
 * `root` must be a real path, and the other side resolved likewise, so links to `/` or $HOME are
 * caught.
 */
function broadRootReason(root: string, assetOutdir: string): string | undefined {
  if (root === resolve('/')) return 'names the filesystem root';
  if (containsOrIs(root, realPath(homedir()))) {
    return 'names your home directory or a directory containing it';
  }
  if (containsOrIs(root, realPath(assetOutdir))) {
    return "names a directory containing the app's output directory";
  }
  return undefined;
}

function originScopeRefusal(absolute: string, assetOutdir: string): string | undefined {
  const root = realPath(absolute);
  const broad = broadRootReason(root, assetOutdir);
  if (broad !== undefined) return broad;
  const projects = projectRoots(assetOutdir);
  let hidden: string | undefined;
  let isProjectRoot = false;
  for (const project of projects) {
    const rel = relative(project, root);
    if (rel === '') isProjectRoot = true;
    if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
    const dotted = rel.split(sep).find((c) => CREDENTIAL_DIR_NAMES.has(c.toLowerCase()));
    if (dotted === undefined) return undefined;
    hidden = dotted;
  }
  if (isProjectRoot) {
    return 'is your project root itself; name a folder inside it';
  }
  if (hidden !== undefined) {
    return `passes through the credential / version-control directory ${displayUntrustedValue(hidden)} inside your project`;
  }
  const shown = projects.map((p) => displayUntrustedValue(p)).join(' or ');
  return projects.length === 0
    ? 'is outside any usable project root (the current directory and the git work tree are too broad to scope it)'
    : `resolves to ${displayUntrustedValue(root)}, outside your project (${shown})`;
}

/** Compared lower-cased, so every entry must be lower-case. */
const CREDENTIAL_DIR_NAMES: ReadonlySet<string> = new Set([
  '.git',
  '.hg',
  '.svn',
  '.ssh',
  '.aws',
  '.gnupg',
  '.docker',
  '.kube',
  '.config',
  '.azure',
  '.gcloud',
  '.terraform',
  '.npm',
  '.pnpm-store',
  '.yarn',
  '.cache',
  '.local',
]);

/**
 * Never use `/`, home or a home ancestor as a project root; cwd counts only if it holds the outdir
 * or `.git`. `.git` may be a file (worktree).
 */
function projectRoots(assetOutdir: string): string[] {
  const roots: string[] = [];
  const usable = (p: string): boolean =>
    p !== resolve('/') && !containsOrIs(p, realPath(homedir()));
  const cwd = realPath(process.cwd());
  const outdir = realPath(assetOutdir);
  if (usable(cwd) && (containsOrIs(cwd, outdir) || existsSync(join(cwd, '.git')))) {
    roots.push(cwd);
  }
  let dir = outdir;
  for (;;) {
    if (existsSync(join(dir, '.git'))) {
      if (usable(dir) && !roots.includes(dir)) roots.push(dir);
      break;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return roots;
}

function containsOrIs(outer: string, inner: string): boolean {
  const rel = relative(outer, inner);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function realPath(p: string, hops = 0): string {
  const abs = resolve(p);
  try {
    return realpathSync.native(abs);
  } catch {
    const parent = dirname(abs);
    if (parent === abs) return abs;
    const realParent = realPath(parent, hops);
    let link: string | undefined;
    try {
      link = readlinkSync(abs);
    } catch {
      link = undefined;
    }
    if (link !== undefined && hops < 40) return realPath(resolve(realParent, link), hops + 1);
    return join(realParent, basename(abs));
  }
}

const warnedAbsoluteOutside = new Set<string>();

function warnAbsoluteOutsideAssembly(
  opts: AssetSourcePathOptions,
  absolute: string,
  escape: AssemblyPathEscape
): void {
  const logger = getLogger().child('assets');
  const line =
    `${opts.subject} has an absolute ${opts.field} pointing outside the assembly: ` +
    displayUntrustedValue(absolute) +
    (escape.escape === 'symlink'
      ? ` (through a symbolic link to ${displayUntrustedValue(escape.realPath)})`
      : '') +
    `. ${getEmbedConfig().productName} will ${opts.sink}. ` +
    (escape.escape === 'lexical'
      ? `This is what cdk synth --no-staging emits, and is expected for it; if you ` +
        `did not synthesize with that flag, treat this assembly as untrusted.`
      : `No CDK synth writes this, so treat this assembly as untrusted unless you ` +
        `made that link yourself.`);
  if (warnedAbsoluteOutside.has(line)) {
    logger.debug(line);
    return;
  }
  warnedAbsoluteOutside.add(line);
  logger.warn(line);
}

const warnedWholeAssembly = new Set<string>();

export function resetWholeAssemblyWarnings(): void {
  warnedWholeAssembly.clear();
  warnedAbsoluteOutside.clear();
}

function warnWholeAssemblyAsSource(opts: AssetSourcePathOptions, outdir: string): void {
  const logger = getLogger().child('assets');
  const line =
    `${opts.subject} has ${opts.field} naming the assembly's output directory ITSELF: ` +
    `${displayUntrustedValue(outdir)}. ${getEmbedConfig().productName} will ` +
    `${opts.sink} — that is the WHOLE assembly, every template and every staged asset, ` +
    `not one asset directory. No CDK synth emits this, so treat this assembly as ` +
    `untrusted unless you wrote that path yourself.`;
  if (warnedWholeAssembly.has(line)) {
    logger.debug(line);
    return;
  }
  warnedWholeAssembly.add(line);
  logger.warn(line);
}

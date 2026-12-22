import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, normalize, relative, sep } from 'node:path';
import { getLogger } from '../utils/logger.js';
import { displayUntrustedValue } from '../utils/assembly-path.js';

export interface ResolvedCustomErrorResponse {
  errorCode: number;
  responsePagePath?: string;
  responseCode?: number;
}

export interface StaticOriginResult {
  statusCode: number;
  headers: Record<string, string>;
  body: Buffer;
}

// CloudFront appends DefaultRootObject only at `/`, never to sub-paths; an OAC private bucket
// without ListBucket returns 403, not 404, for a missing key.
export function serveFromStaticOrigin(input: {
  localDirs: readonly string[];
  /**
   * Set containLinks only for manifest-named directories; an `--origin` override is served as-is,
   * symlinks included.
   */
  containLinks?: boolean;
  hideDotfilesIn?: readonly string[];
  uri: string;
  defaultRootObject?: string;
  customErrorResponses?: readonly ResolvedCustomErrorResponse[];
}): StaticOriginResult {
  const key = uriToKey(input.uri, input.defaultRootObject);
  const containLinks = input.containLinks === true;
  const hideIn = new Set(input.hideDotfilesIn ?? []);
  const direct = readKey(input.localDirs, key, containLinks, hideIn);
  if (direct) {
    return { statusCode: 200, headers: { 'content-type': contentTypeForKey(key) }, body: direct };
  }

  for (const candidate of resolveErrorResponseCandidates(input.customErrorResponses)) {
    const body = readKey(input.localDirs, candidate.errorKey, containLinks, hideIn);
    if (body) {
      return {
        statusCode: candidate.responseCode,
        headers: { 'content-type': contentTypeForKey(candidate.errorKey) },
        body,
      };
    }
  }

  return {
    statusCode: 404,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
    body: Buffer.from(`Not found: ${input.uri}\n`),
  };
}

export interface ErrorResponseCandidate {
  errorKey: string;
  responseCode: number;
}

export function resolveErrorResponseCandidates(
  customErrorResponses?: readonly ResolvedCustomErrorResponse[]
): ErrorResponseCandidate[] {
  const errorResponses = customErrorResponses ?? [];
  const out: ErrorResponseCandidate[] = [];
  for (const code of [403, 404]) {
    const match = errorResponses.find((e) => e.errorCode === code);
    if (!match || !match.responsePagePath) continue;
    out.push({
      errorKey: stripLeadingSlash(match.responsePagePath),
      responseCode: match.responseCode ?? code,
    });
  }
  return out;
}

export function uriToKey(uri: string, defaultRootObject?: string): string {
  let path = uri;
  const q = path.indexOf('?');
  if (q !== -1) path = path.slice(0, q);
  const h = path.indexOf('#');
  if (h !== -1) path = path.slice(0, h);
  path = decodeURIComponentSafe(path);
  const stripped = stripLeadingSlash(path);
  if (stripped === '') return defaultRootObject ? stripLeadingSlash(defaultRootObject) : '';
  return stripped;
}

function readKey(
  localDirs: readonly string[],
  key: string,
  containLinks: boolean,
  hideDotfilesIn: ReadonlySet<string>
): Buffer | undefined {
  if (key === '') return undefined;
  for (const dir of localDirs) {
    const joined = safeJoin(dir, key);
    if (!joined) continue;
    let resolved = joined;
    if (containLinks) {
      const real = realPathInsideRoot(dir, joined);
      if (real === false) continue;
      // Read the judged REAL path so the final symlink is not re-followed.
      if (real !== undefined) resolved = real;
    }
    if (hideDotfilesIn.has(dir) && isHiddenKey(dir, key, resolved)) {
      // Warn only for existing files: any browser page can reach this loopback server and grow the
      // dedupe set and log.
      if (isExistingFile(resolved)) warnHiddenKey(dir, key, resolved);
      continue;
    }
    try {
      const st = statSync(resolved);
      if (st.isFile()) return readFileSync(resolved);
    } catch {
      // Missing in this dir — try the next.
    }
  }
  return undefined;
}

export function safeJoin(dir: string, key: string): string | undefined {
  const candidate = normalize(join(dir, key));
  const root = normalize(dir);
  const rootWithSep = root.endsWith(sep) ? root : root + sep;
  if (candidate !== root && !candidate.startsWith(rootWithSep)) return undefined;
  return candidate;
}

function realPathInsideRoot(root: string, file: string): string | false | undefined {
  let realFile: string;
  let realRoot: string;
  try {
    realFile = realpathSync.native(file);
    realRoot = realpathSync.native(root);
  } catch {
    return undefined;
  }
  const rel = relative(realRoot, realFile);
  if (rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) {
    return realFile;
  }
  if (!warnedEscapes.has(file)) {
    warnedEscapes.add(file);
    getLogger().warn(
      `Not serving ${displayUntrustedValue(file)}: it is a symbolic link to ` +
        `${displayUntrustedValue(realFile)}, outside the origin directory ` +
        `${displayUntrustedValue(root)} the asset manifest named. ` +
        `Answering as if the key did not exist.`
    );
  }
  return false;
}

const warnedEscapes = new Set<string>();

function isHiddenKey(dir: string, key: string, resolved: string): boolean {
  const hidden = (rel: string): boolean =>
    rel
      .split(/[\\/]/)
      .some((c) => c.startsWith('.') && c !== '.' && c !== '..' && c !== '.well-known');
  // Only for existing entries: a lexical path vs a realpath'd folder can contain `..` and flag
  // every 404 as hidden.
  let realRel = '';
  try {
    realRel = relative(realpathSync.native(dir), realpathSync.native(resolved));
  } catch {
    realRel = '';
  }
  return hidden(key) || hidden(realRel);
}

function isExistingFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Key on the resolved path, not the request key: one file has unbounded spellings (log/set
 * growth).
 */
function warnHiddenKey(dir: string, key: string, resolved: string): void {
  if (warnedHiddenKeys.has(resolved)) return;
  warnedHiddenKeys.add(resolved);
  getLogger().warn(
    `Not serving ${displayUntrustedValue(key)} from ${displayUntrustedValue(dir)}: it is a hidden ` +
      `entry in a cdk synth --no-staging source folder (your own tree, not a staged asset). ` +
      `Answering as if the key did not exist.`
  );
}

const warnedHiddenKeys = new Set<string>();

function stripLeadingSlash(s: string): string {
  return s.startsWith('/') ? s.replace(/^\/+/, '') : s;
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

const MIME_BY_EXT: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  map: 'application/json; charset=utf-8',
  xml: 'application/xml; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  eot: 'application/vnd.ms-fontobject',
  pdf: 'application/pdf',
  wasm: 'application/wasm',
  webmanifest: 'application/manifest+json',
};

export function contentTypeForKey(key: string): string {
  const dot = key.lastIndexOf('.');
  if (dot === -1 || dot === key.length - 1) return 'application/octet-stream';
  const ext = key.slice(dot + 1).toLowerCase();
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

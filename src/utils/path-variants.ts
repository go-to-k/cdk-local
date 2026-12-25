/**
 * The spellings of one request path an auth decision must hold for: as sent, with repeated and
 * trailing slashes collapsed, and percent-decoded with dot segments resolved. A routing layer may
 * read any of them, so a policy that denies one spelling must deny them all.
 */
export function pathAuthVariants(rawPath: string): string[] {
  const out = new Set<string>([rawPath, collapseSlashes(rawPath)]);
  const decoded = safeDecode(rawPath);
  if (decoded !== undefined) out.add(collapseSlashes(resolveDotSegments(decoded)));
  out.add(collapseSlashes(resolveDotSegments(rawPath)));
  return [...out];
}

/** `//a//b/` → `/a/b`; the root stays `/`. */
export function collapseSlashes(path: string): string {
  const segments = path.split('/').filter((s) => s.length > 0);
  return `/${segments.join('/')}`;
}

/** True when the path has an empty segment between two slashes (`/a//b`). */
export function hasEmptyInteriorSegment(path: string): boolean {
  return /\/\/+[^/]/.test(path);
}

function resolveDotSegments(path: string): string {
  const out: string[] = [];
  for (const seg of path.split('/')) {
    if (seg === '.' || seg === '') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return `/${out.join('/')}`;
}

function safeDecode(path: string): string | undefined {
  try {
    return decodeURIComponent(path);
  } catch {
    return undefined;
  }
}

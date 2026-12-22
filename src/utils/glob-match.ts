export type GlobMatcher = (relPath: string) => boolean;

function compilePattern(glob: string): string[] | null {
  const g = glob.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (g === '') return null;
  if (!g.includes('/')) return ['**', g];
  return g.split('/');
}

function matchSegment(pat: string, str: string): boolean {
  let s = 0;
  let p = 0;
  let starP = -1;
  let starS = 0;
  while (s < str.length) {
    const pc = pat[p];
    if (p < pat.length && (pc === str[s] || pc === '?')) {
      s++;
      p++;
    } else if (pc === '*') {
      starP = p;
      starS = s;
      p++;
    } else if (starP !== -1) {
      p = starP + 1;
      starS++;
      s = starS;
    } else {
      return false;
    }
  }
  while (pat[p] === '*') p++;
  return p === pat.length;
}

function matchSegments(pat: readonly string[], path: readonly string[]): boolean {
  let pi = 0;
  let si = 0;
  let starPi = -1;
  let starSi = 0;
  while (si < path.length) {
    if (pi === pat.length) return true;
    if (pat[pi] === '**') {
      starPi = pi;
      starSi = si;
      pi++;
    } else if (matchSegment(pat[pi] as string, path[si] as string)) {
      pi++;
      si++;
    } else if (starPi !== -1) {
      pi = starPi + 1;
      starSi++;
      si = starSi;
    } else {
      return false;
    }
  }
  if (pi === pat.length) return true;
  while (pi < pat.length && pat[pi] === '**') pi++;
  return pi === pat.length;
}

export function createGlobMatcher(patterns: readonly string[]): GlobMatcher {
  const compiled: string[][] = [];
  for (const p of patterns) {
    const segs = compilePattern(p);
    if (segs) compiled.push(segs);
  }
  return (relPath: string): boolean => {
    const pathSegs = relPath.replace(/\\/g, '/').split('/');
    return compiled.some((pat) => matchSegments(pat, pathSegs));
  };
}

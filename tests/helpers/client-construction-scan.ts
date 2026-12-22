import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

export function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const abs = join(dir, entry);
    const s = statSync(abs);
    if (s.isDirectory()) {
      out.push(...collectTsFiles(abs));
    } else if (entry.endsWith('.ts') && !entry.endsWith('.d.ts')) {
      out.push(abs);
    }
  }
  return out;
}

export function blankLiterals(source: string): string {
  const out = source.split('');
  let i = 0;
  const blankUntil = (end: number) => {
    for (let k = i; k < end && k < out.length; k++) if (out[k] !== '\n') out[k] = ' ';
  };
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      const end = source.indexOf('\n', i);
      blankUntil(end === -1 ? source.length : end);
      i = end === -1 ? source.length : end;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end === -1 ? source.length : end + 2;
      blankUntil(stop);
      i = stop;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      let k = i + 1;
      while (k < source.length) {
        if (source[k] === '\\') k += 2;
        else if (source[k] === ch) break;
        else k++;
      }
      i += 1;
      blankUntil(k);
      i = Math.min(k + 1, source.length);
      continue;
    }
    i++;
  }
  return out.join('');
}

export function argumentText(source: string, open: number): string | null {
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    const ch = source[i];
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return source.slice(open + 1, i);
    }
  }
  return null;
}

/** Parsed, not regex-matched, so `new (await import(...)).X(` is also caught. */
export function constructionAt(
  code: string,
  newIndex: number
): { name: string; argOpen: number } | null {
  let i = newIndex + 'new'.length;
  let name = '';
  const skipSpace = () => {
    while (i < code.length && /\s/.test(code[i]!)) i++;
  };
  const skipBalanced = () => {
    let depth = 0;
    for (; i < code.length; i++) {
      if (code[i] === '(') depth++;
      else if (code[i] === ')') {
        depth--;
        if (depth === 0) {
          i++;
          return true;
        }
      }
    }
    return false;
  };
  skipSpace();
  while (i < code.length) {
    if (code[i] === '(') {
      if (name) return { name, argOpen: i };
      if (!skipBalanced()) return null;
      skipSpace();
      continue;
    }
    if (/[\w$]/.test(code[i]!)) {
      let j = i;
      while (j < code.length && /[\w$]/.test(code[j]!)) j++;
      name = code.slice(i, j);
      i = j;
      skipSpace();
      continue;
    }
    if (code[i] === '.') {
      i++;
      name = '';
      skipSpace();
      continue;
    }
    return null;
  }
  return null;
}

export function hasOptOutMarker(lines: string[], lineNo: number, marker: string): boolean {
  for (let k = lineNo - 2; k >= 0 && k >= lineNo - 7; k--) {
    const prev = (lines[k] ?? '').trim();
    if (prev.length === 0) break;
    if (!prev.startsWith('//')) break;
    if (prev.includes(marker)) return new RegExp(`${marker}\\s*\\S`).test(prev);
  }
  return false;
}

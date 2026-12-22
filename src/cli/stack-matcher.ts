/**
 * Selection must match cdkd's rule. De-duplicate by identity, not stackName: two Stage stacks may
 * share a physical name.
 */
import { stackForPathFormTarget } from './cdk-path.js';
import { displayUntrustedValue } from '../utils/assembly-path.js';
import {
  topLevelStacks,
  withNestedDescendants,
  type NestedStackOrigin,
} from '../synthesis/nested-stacks.js';

export interface StackLike {
  stackName: string;
  displayName?: string;
  nestedStack?: NestedStackOrigin | undefined;
  template?: { Resources?: Record<string, unknown> } | undefined;
}

export function matchStacks<T extends StackLike>(stacks: T[], patterns: string[]): T[] {
  if (patterns.length === 0) return [];
  return withNestedDescendants(matchStackPatterns(stacks, patterns), stacks);
}

function matchStackPatterns<T extends StackLike>(stacks: readonly T[], patterns: string[]): T[] {
  const top = topLevelStacks(stacks);
  const nested = stacks.filter((s) => s.nestedStack !== undefined);
  const selected = new Set<T>();
  for (const pattern of patterns) {
    const matched = stacksForPattern(top, pattern);
    for (const stack of matched.length > 0 ? matched : stacksForPattern(nested, pattern)) {
      selected.add(stack);
    }
  }
  return stacks.filter((s) => selected.has(s));
}

function stacksForPattern<T extends StackLike>(stacks: readonly T[], pattern: string): T[] {
  const byId = stacks.filter((s) => pathGlobMatches(pattern, s.displayName ?? s.stackName));
  return byId.length > 0 ? byId : stacks.filter((s) => s.stackName === pattern);
}

export function stackMatchesPattern(stack: StackLike, pattern: string): boolean {
  return (
    pathGlobMatches(pattern, stack.displayName ?? stack.stackName) || pattern === stack.stackName
  );
}

export function describeStack(stack: StackLike): string {
  const name = displayUntrustedValue(stack.stackName);
  if (stack.displayName && stack.displayName !== stack.stackName) {
    return `${name} (${displayUntrustedValue(stack.displayName)})`;
  }
  return name;
}

export function describeStacks(stacks: readonly StackLike[]): string {
  return stacks.map(describeStack).join(', ');
}

export type TargetStackSelection<T> =
  | { kind: 'found'; stack: T }
  | { kind: 'no-prefix' }
  | { kind: 'not-found'; pattern: string }
  | { kind: 'ambiguous'; pattern: string; matched: T[] };

export function selectTargetStack<T extends StackLike>(
  parsed: { stackPattern: string | null; pathOrId: string; isPath: boolean },
  target: string,
  stacks: readonly T[]
): TargetStackSelection<T> {
  const selection = selectNamedStack(parsed, target, stacks);
  if (selection.kind !== 'found' || parsed.isPath) return selection;
  const has = (s: T): boolean =>
    s.template?.Resources !== undefined && Object.hasOwn(s.template.Resources, parsed.pathOrId);
  if (selection.stack.template === undefined || has(selection.stack)) return selection;
  const owners = withNestedDescendants([selection.stack], stacks).filter(
    (s) => s !== selection.stack && has(s)
  );
  return owners.length === 1 ? { kind: 'found', stack: owners[0]! } : selection;
}

function selectNamedStack<T extends StackLike>(
  parsed: { stackPattern: string | null; pathOrId: string; isPath: boolean },
  target: string,
  stacks: readonly T[]
): TargetStackSelection<T> {
  if (parsed.stackPattern === null) {
    const top = topLevelStacks(stacks);
    return top.length === 1 ? { kind: 'found', stack: top[0]! } : { kind: 'no-prefix' };
  }
  const byPrefix = stackForPathFormTarget(parsed, target, stacks);
  if (byPrefix) return { kind: 'found', stack: byPrefix };
  const matched = matchStackPatterns(stacks, [parsed.stackPattern]);
  if (matched.length === 1) return { kind: 'found', stack: matched[0]! };
  if (matched.length === 0) return { kind: 'not-found', pattern: parsed.stackPattern };
  return { kind: 'ambiguous', pattern: parsed.stackPattern, matched };
}

export function candidateTargetStack<T extends StackLike>(
  parsed: { stackPattern: string | null; pathOrId: string; isPath: boolean },
  target: string,
  stacks: readonly T[]
): T | undefined {
  const selection = selectTargetStack(parsed, target, stacks);
  return selection.kind === 'found' ? selection.stack : undefined;
}

/**
 * No RegExp: `*`-to-`.*` backtracks exponentially and leaves other characters as live regex
 * syntax.
 */
export function globMatches(pattern: string, subject: string): boolean {
  const segments = pattern.split('*');
  if (segments.length === 1) return pattern === subject;

  const head = segments[0]!;
  const tail = segments[segments.length - 1]!;
  if (subject.length < head.length + tail.length) return false;
  if (!subject.startsWith(head) || !subject.endsWith(tail)) return false;

  const end = subject.length - tail.length;
  let cursor = head.length;
  for (let i = 1; i < segments.length - 1; i++) {
    const segment = segments[i]!;
    if (segment === '') continue;
    const at = subject.indexOf(segment, cursor);
    if (at === -1 || at + segment.length > end) return false;
    cursor = at + segment.length;
  }
  return true;
}

export function pathGlobMatches(pattern: string, subject: string): boolean {
  const p = pattern.split('/');
  const s = subject.split('/');
  let can: boolean[] = s.map(() => false).concat(true);
  for (let i = p.length - 1; i >= 0; i--) {
    const next: boolean[] = new Array<boolean>(s.length + 1).fill(false);
    if (p[i] === '**') {
      for (let j = s.length; j >= 0; j--) next[j] = can[j]! || (j < s.length && next[j + 1]!);
    } else {
      for (let j = 0; j < s.length; j++) next[j] = can[j + 1]! && globMatches(p[i]!, s[j]!);
    }
    can = next;
  }
  return can[0]!;
}

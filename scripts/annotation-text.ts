export const LINE_BREAKING_CHARS = /[\r\n\u2028\u2029\u0085\v\f]/g;

// Folds line breaks in attacker-controlled text so it cannot start a `::` workflow command on a
// new Actions output line.
export function foldAnnotationText(text: string): string {
  return text.replace(LINE_BREAKING_CHARS, ' ');
}

/** Do not fold per character then collapse spaces: that re-indents code inside the preserved fence. */
export function foldAnnotationRuns(text: string): string {
  return text.replace(new RegExp(`(?:${LINE_BREAKING_CHARS.source})+`, 'g'), ' ');
}

/**
 * INTEG_STACK_SUFFIX is derived only in stack-name.sh; verify.sh and the app must build the same
 * names.
 */
export function integStackName(base: string): string {
  const lane = process.env.INTEG_STACK_SUFFIX;
  return lane ? `${base}-${lane}` : base;
}

export function integScopedName(base: string): string {
  const lane = process.env.INTEG_STACK_SUFFIX;
  return lane ? `${base}-${lane}` : base;
}

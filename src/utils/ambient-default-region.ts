/**
 * A host-written default AWS_REGION ranks below stack and state regions; keep semantics in sync
 * with cdkd's emulator-default-region.ts.
 */

let recorded: string | undefined;

export function setAmbientDefaultRegion(region: string | undefined): void {
  recorded = region === '' ? undefined : region;
}

export function ambientDefaultRegion(): string | undefined {
  return recorded !== undefined && process.env['AWS_REGION'] === recorded ? recorded : undefined;
}

export function namedEnvAwsRegion(): string | undefined {
  return ambientDefaultRegion() === undefined ? process.env['AWS_REGION'] : undefined;
}

export function regionOrAmbientDefault(stackRegion: string | undefined): string | undefined {
  const ambient = ambientDefaultRegion();
  if (ambient === undefined) return stackRegion;
  return stackRegion === undefined || stackRegion === '' || stackRegion === 'unknown-region'
    ? ambient
    : stackRegion;
}

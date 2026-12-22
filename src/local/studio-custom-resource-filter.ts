import type { StudioTarget, StudioTargetGroup } from './studio-server.js';

/** Entries must be lowercase: they are matched against a lowercased string. */
const CUSTOM_RESOURCE_PATTERNS: readonly string[] = [
  'framework-onevent',
  'framework-ontimeout',
  'framework-iscomplete',
  '/provider/',
  'logretention',
  'bucketnotificationshandler',
  'awscustomresource',
  'aws679f53fac002430cb0da5b7982bd2287',
  'customresourceprovider',
  'cdkbucketdeployment',
  'cdkmetadata',
  'custom::',
];

export function isCustomResourceLambdaTarget(entry: StudioTarget): boolean {
  const haystack = `${entry.id} ${entry.qualifiedId}`.toLowerCase();
  return CUSTOM_RESOURCE_PATTERNS.some((p) => haystack.includes(p));
}

export interface FilterStudioCustomResourcesOptions {
  include?: boolean;
}

export function filterStudioCustomResources(
  groups: StudioTargetGroup[],
  opts: FilterStudioCustomResourcesOptions = {}
): StudioTargetGroup[] {
  if (opts.include) return groups;
  return groups.map((g) => {
    if (g.kind !== 'lambda') return g;
    return { ...g, entries: g.entries.filter((e) => !isCustomResourceLambdaTarget(e)) };
  });
}

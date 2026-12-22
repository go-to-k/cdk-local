// SDK v3 sends SQS calls to the QueueUrl's host, not `AWS_ENDPOINT_URL`. Rewrite or block real
// queue URLs unless SQS is excepted to real AWS.

export const REAL_SQS_QUEUE_URL =
  /^https?:\/\/(?:sqs\.[a-z0-9-]+|[a-z0-9-]+\.queue|queue)\.amazonaws\.com(?:\.cn)?\/([0-9]{12}\/[A-Za-z0-9_-]{1,80}(?:\.fifo)?)$/;

export const SQS_BLOCKED_REGIONS: readonly string[] = [
  'af-south-1',
  'ap-east-1',
  'ap-east-2',
  'ap-northeast-1',
  'ap-northeast-2',
  'ap-northeast-3',
  'ap-south-1',
  'ap-south-2',
  'ap-southeast-1',
  'ap-southeast-2',
  'ap-southeast-3',
  'ap-southeast-4',
  'ap-southeast-5',
  'ap-southeast-6',
  'ap-southeast-7',
  'ca-central-1',
  'ca-west-1',
  'cn-north-1',
  'cn-northwest-1',
  'eu-central-1',
  'eu-central-2',
  'eu-north-1',
  'eu-south-1',
  'eu-south-2',
  'eu-west-1',
  'eu-west-2',
  'eu-west-3',
  'il-central-1',
  'me-central-1',
  'me-south-1',
  'me-west-1',
  'mx-central-1',
  'sa-east-1',
  'sa-west-1',
  'us-east-1',
  'us-east-2',
  'us-gov-east-1',
  'us-gov-west-1',
  'us-west-1',
  'us-west-2',
];

const REGION_SHAPE = /^[a-z]{2}(-[a-z]+)+-\d+$/;

export function isRealAwsHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, '');
  return /(^|\.)amazonaws\.com(\.cn)?$/.test(h) || /(^|\.)api\.aws$/.test(h);
}

export function sqsEmulatorOriginOf(env: Readonly<Record<string, string>>): string | undefined {
  // `||`, not `??`: the SDKs also skip an empty `AWS_ENDPOINT_URL_SQS`.
  const endpoint = env['AWS_ENDPOINT_URL_SQS'] || env['AWS_ENDPOINT_URL'];
  if (!endpoint) return undefined;
  let url: URL;
  try {
    url = new URL(endpoint.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
  if (isRealAwsHost(url.hostname)) return undefined;
  return url.origin;
}

export function rewriteSqsQueueUrlsInEnv(env: Record<string, string>, origin: string): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (typeof v !== 'string') continue;
    const m = REAL_SQS_QUEUE_URL.exec(v.trim());
    if (!m) continue;
    env[k] = `${origin}/${m[1]}`;
    keys.push(k);
  }
  return keys;
}

export function repointLocalSqsQueueUrlsInEnv(
  env: Record<string, string>,
  fromOrigin: string,
  toOrigin: string
): void {
  const from = new URL(fromOrigin).origin;
  for (const [k, v] of Object.entries(env)) {
    if (typeof v !== 'string' || !v.startsWith(`${from}/`)) continue;
    const rest = v.slice(from.length + 1);
    if (/^[0-9]{12}\/[A-Za-z0-9_-]{1,80}(?:\.fifo)?$/.test(rest)) env[k] = `${toOrigin}/${rest}`;
  }
}

function regionOfSqsHost(hostname: string): string | undefined {
  const m = /^(?:sqs\.([a-z0-9-]+)|([a-z0-9-]+)\.queue)\.amazonaws\.com(?:\.cn)?$/.exec(hostname);
  const region = m?.[1] ?? m?.[2];
  return region && REGION_SHAPE.test(region) ? region : undefined;
}

export function realSqsHostnames(regions: Iterable<string>): string[] {
  const out = new Set<string>(['queue.amazonaws.com']);
  for (const r of regions) {
    if (!REGION_SHAPE.test(r)) continue;
    const suffix = r.startsWith('cn-') ? 'amazonaws.com.cn' : 'amazonaws.com';
    out.add(`sqs.${r}.${suffix}`);
    out.add(`${r}.queue.${suffix}`);
  }
  return [...out].sort();
}

export function sqsBlockedRegionsFor(env: Readonly<Record<string, string>>): string[] {
  const regions = new Set<string>(SQS_BLOCKED_REGIONS);
  for (const k of ['AWS_REGION', 'AWS_DEFAULT_REGION']) {
    const r = env[k]?.trim();
    if (r && REGION_SHAPE.test(r)) regions.add(r);
  }
  for (const v of Object.values(env)) {
    if (typeof v !== 'string') continue;
    for (const m of v.matchAll(/https?:\/\/([a-z0-9.-]+)\//gi)) {
      const r = regionOfSqsHost(m[1]!.toLowerCase());
      if (r) regions.add(r);
    }
  }
  return [...regions];
}

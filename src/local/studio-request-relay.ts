export interface ServeRequestInput {
  baseUrl: string;
  method: string;
  path?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxBodyChars?: number;
}

export interface ServeRequestResult {
  status: number;
  headers: Record<string, string>;
  body: string;
  truncated: boolean;
  durationMs: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BODY = 512 * 1024;
const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function joinUrl(baseUrl: string, path: string | undefined): string {
  const base = baseUrl.replace(/\/+$/, '');
  if (!path || path === '') return base + '/';
  return base + (path.startsWith('/') ? path : '/' + path);
}

export async function relayServeRequest(
  input: ServeRequestInput,
  fetchFn: typeof fetch = fetch,
  clock: () => number = Date.now
): Promise<ServeRequestResult> {
  const method = input.method.toUpperCase();
  const url = joinUrl(input.baseUrl, input.path);
  const maxBody = input.maxBodyChars ?? DEFAULT_MAX_BODY;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const startedAt = clock();
  try {
    const res = await fetchFn(url, {
      method,
      headers: input.headers ?? {},
      ...(BODY_METHODS.has(method) && input.body !== undefined ? { body: input.body } : {}),
      signal: controller.signal,
      redirect: 'manual',
    });
    const headers: Record<string, string> = {};
    res.headers.forEach((value, key) => {
      headers[key] = value;
    });
    const full = await res.text();
    const truncated = full.length > maxBody;
    const body = truncated ? full.slice(0, maxBody) + '\n…[truncated]' : full;
    return { status: res.status, headers, body, truncated, durationMs: clock() - startedAt };
  } finally {
    clearTimeout(timer);
  }
}

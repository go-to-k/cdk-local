import { setTimeout as delay } from 'node:timers/promises';
import { formatAuthority } from '../utils/url-authority.js';

export const A2A_CONTAINER_PORT = 9000;
export const A2A_PATH = '/';

export interface A2aJsonRpcRequest {
  method: string;
  params?: unknown;
}

export interface A2aInvokeResult {
  ok: boolean;
  raw: string;
}

export interface A2aInvokeOptions {
  readyTimeoutMs?: number;
  requestTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export async function a2aInvokeOnce(
  host: string,
  port: number,
  request: A2aJsonRpcRequest,
  options: A2aInvokeOptions = {}
): Promise<A2aInvokeResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = `http://${formatAuthority(host, port)}${A2A_PATH}`;
  const requestTimeoutMs = options.requestTimeoutMs ?? 120_000;
  const readyTimeoutMs = options.readyTimeoutMs ?? 30_000;

  const body = {
    jsonrpc: '2.0',
    id: 1,
    method: request.method,
    ...(request.params !== undefined && { params: request.params }),
  };

  const message = await postWithReadyRetry(fetchImpl, url, body, requestTimeoutMs, readyTimeoutMs);
  const ok = !(message !== null && typeof message === 'object' && 'error' in message);
  return { ok, raw: JSON.stringify(message ?? null, null, 2) };
}

async function postWithReadyRetry(
  fetchImpl: typeof fetch,
  url: string,
  body: { jsonrpc: string; id: number; method: string; params?: unknown },
  requestTimeoutMs: number,
  readyTimeoutMs: number
): Promise<unknown> {
  const deadline = Date.now() + readyTimeoutMs;
  let lastDetail = '';

  while (Date.now() < deadline) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await response.text();
      if (response.status >= 200 && response.status < 300) {
        if (!text) return undefined;
        const parsed = safeJsonParse(text);
        if (parsed === undefined) {
          throw new Error(
            `A2A POST at ${url} returned HTTP ${response.status} with a non-JSON body: ${text.slice(0, 200)}`
          );
        }
        return parsed;
      }
      lastDetail = `A2A POST returned HTTP ${response.status}`;
    } catch (err) {
      if (!isTransientNetworkError(err)) throw err;
      lastDetail = err instanceof Error ? err.message : String(err);
    } finally {
      clearTimeout(timer);
    }
    await delay(150);
  }

  throw new Error(
    `A2A server did not become ready on ${url} within ${readyTimeoutMs}ms` +
      `${lastDetail ? `: ${lastDetail}` : ''}. ` +
      `The container may have exited early or may not serve POST ${A2A_PATH} — check 'docker logs'.`
  );
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isTransientNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'AbortError') return true;
  if (err.name === 'TypeError' && err.message === 'fetch failed') return true;
  const cause = (err as { cause?: { code?: string } }).cause;
  if (cause?.code === 'ECONNRESET') return true;
  if (cause?.code === 'ECONNREFUSED') return true;
  if (cause?.code === 'UND_ERR_SOCKET') return true;
  return false;
}

import { setTimeout as delay } from 'node:timers/promises';
import { formatAuthority } from '../utils/url-authority.js';

export const MCP_CONTAINER_PORT = 8000;
export const MCP_PATH = '/mcp';
export const MCP_PROTOCOL_VERSION = '2025-06-18';

const SESSION_ID_HEADER = 'mcp-session-id';
const PROTOCOL_VERSION_HEADER = 'MCP-Protocol-Version';

export interface McpJsonRpcRequest {
  method: string;
  params?: unknown;
}

export interface McpInvokeResult {
  ok: boolean;
  raw: string;
}

export interface McpInvokeOptions {
  readyTimeoutMs?: number;
  requestTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export async function mcpInvokeOnce(
  host: string,
  port: number,
  request: McpJsonRpcRequest,
  options: McpInvokeOptions = {}
): Promise<McpInvokeResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = `http://${formatAuthority(host, port)}${MCP_PATH}`;
  const requestTimeoutMs = options.requestTimeoutMs ?? 120_000;

  const sessionId = await initializeWithRetry(fetchImpl, url, options.readyTimeoutMs ?? 30_000);

  await postMcp(
    fetchImpl,
    url,
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    sessionId,
    requestTimeoutMs
  );

  const result = await postMcp(
    fetchImpl,
    url,
    {
      jsonrpc: '2.0',
      id: 1,
      method: request.method,
      ...(request.params !== undefined && { params: request.params }),
    },
    sessionId,
    requestTimeoutMs
  );

  const message = result.message;
  const ok = !(message !== null && typeof message === 'object' && 'error' in message);
  return { ok, raw: JSON.stringify(message ?? null, null, 2) };
}

async function initializeWithRetry(
  fetchImpl: typeof fetch,
  url: string,
  readyTimeoutMs: number
): Promise<string | undefined> {
  const deadline = Date.now() + readyTimeoutMs;
  const body = {
    jsonrpc: '2.0',
    id: 0,
    method: 'initialize',
    params: {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'cdkl', version: '1' },
    },
  };
  let lastDetail = '';

  while (Date.now() < deadline) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      await response.text().catch(() => undefined);
      if (response.status >= 200 && response.status < 300) {
        return response.headers.get(SESSION_ID_HEADER) ?? undefined;
      }
      lastDetail = `initialize returned HTTP ${response.status}`;
      throw new Error(lastDetail);
    } catch (err) {
      if (!isTransientNetworkError(err)) {
        if (lastDetail) {
          throw new Error(
            `MCP initialize at ${url} failed: ${lastDetail}. Check 'docker logs' output.`
          );
        }
        throw err;
      }
      lastDetail = err instanceof Error ? err.message : String(err);
    } finally {
      clearTimeout(timer);
    }
    await delay(150);
  }

  throw new Error(
    `MCP server did not become ready on ${url} within ${readyTimeoutMs}ms` +
      `${lastDetail ? `: ${lastDetail}` : ''}. ` +
      `The container may have exited early or may not serve POST ${MCP_PATH} — check 'docker logs'.`
  );
}

async function postMcp(
  fetchImpl: typeof fetch,
  url: string,
  body: { jsonrpc: string; id?: number; method: string; params?: unknown },
  sessionId: string | undefined,
  timeoutMs: number
): Promise<{ status: number; message?: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        [PROTOCOL_VERSION_HEADER]: MCP_PROTOCOL_VERSION,
        ...(sessionId && { 'Mcp-Session-Id': sessionId }),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    const text = await response.text();
    if (body.id === undefined) return { status: response.status };

    const contentType = response.headers.get('content-type') ?? '';
    const message = contentType.includes('text/event-stream')
      ? parseSseForJsonRpc(text, body.id)
      : text
        ? safeJsonParse(text)
        : undefined;
    return { status: response.status, message };
  } catch (err) {
    if ((err as { name?: string }).name === 'AbortError') {
      throw new Error(
        `MCP request '${body.method}' at ${url} timed out after ${timeoutMs}ms. ` +
          `The server may be hung; check container logs.`
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export function parseSseForJsonRpc(text: string, id: number): unknown {
  let last: unknown;
  for (const frame of text.split(/\r?\n\r?\n/)) {
    const data = frame
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice('data:'.length).trimStart())
      .join('\n');
    if (!data) continue;
    const parsed = safeJsonParse(data);
    if (parsed === undefined) continue;
    last = parsed;
    if (parsed !== null && typeof parsed === 'object' && (parsed as { id?: unknown }).id === id) {
      return parsed;
    }
  }
  return last;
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
  if (err.message.startsWith('initialize returned HTTP')) return true;
  const cause = (err as { cause?: { code?: string } }).cause;
  if (cause?.code === 'ECONNRESET') return true;
  if (cause?.code === 'ECONNREFUSED') return true;
  if (cause?.code === 'UND_ERR_SOCKET') return true;
  return false;
}

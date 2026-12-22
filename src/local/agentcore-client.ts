import { setTimeout as delay } from 'node:timers/promises';
import { formatAuthority } from '../utils/url-authority.js';

const PING_PATH = '/ping';
const INVOCATIONS_PATH = '/invocations';

export const AGENTCORE_SESSION_ID_HEADER = 'X-Amzn-Bedrock-AgentCore-Runtime-Session-Id';

export interface AgentCoreInvokeResult {
  status: number;
  contentType: string | null;
  raw: string;
  streamed: boolean;
}

/**
 * Probe /ping, not TCP: Docker accepts connections at `-p` bind, before the agent's HTTP server is
 * up.
 */
export async function waitForAgentCorePing(
  host: string,
  port: number,
  timeoutMs = 30_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastDetail = '';

  while (Date.now() < deadline) {
    try {
      const status = await pingProbe(host, port, 1000);
      if (status !== undefined) {
        if (status >= 200 && status < 300) {
          // Even after a 200, the next request can race a cold server.
          await delay(150);
          return;
        }
        lastDetail = `last /ping status ${status}`;
      }
    } catch (err) {
      lastDetail = err instanceof Error ? err.message : String(err);
    }
    await delay(150);
  }

  const tail = lastDetail ? `: ${lastDetail}` : '';
  throw new Error(
    `AgentCore agent did not become ready on ${formatAuthority(host, port)} within ${timeoutMs}ms${tail}. ` +
      `The container may have exited early or may not serve GET ${PING_PATH} — check 'docker logs' output.`
  );
}

async function pingProbe(
  host: string,
  port: number,
  timeoutMs: number
): Promise<number | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // proxy-audit: ignore: a loopback Docker container on this host — routing it
    // through the developer's forward proxy would break the local run, not fix it.
    const response = await fetch(`http://${formatAuthority(host, port)}${PING_PATH}`, {
      method: 'GET',
      signal: controller.signal,
    });
    await response.text().catch(() => undefined);
    return response.status;
  } catch (err) {
    if (isTransientNetworkError(err)) return undefined;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * MCP / A2A have no /ping: any HTTP status, even 4xx, means ready. TCP accepts before the app is
 * up.
 */
export async function waitForAgentCoreHttpReady(
  host: string,
  port: number,
  path: string,
  timeoutMs = 30_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastDetail = '';

  while (Date.now() < deadline) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1000);
    try {
      // proxy-audit: ignore: a loopback Docker container on this host — routing it
      // through the developer's forward proxy would break the local run, not fix it.
      const response = await fetch(`http://${formatAuthority(host, port)}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        signal: controller.signal,
      });
      await response.text().catch(() => undefined);
      return;
    } catch (err) {
      if (!isTransientNetworkError(err)) throw err;
      lastDetail = err instanceof Error ? err.message : String(err);
    } finally {
      clearTimeout(timer);
    }
    await delay(150);
  }

  const tail = lastDetail ? `: ${lastDetail}` : '';
  throw new Error(
    `AgentCore agent did not become ready on ${formatAuthority(host, port)} within ${timeoutMs}ms${tail}. ` +
      `The container may have exited early or may not serve POST ${path} — check 'docker logs' output.`
  );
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

export interface InvokeAgentCoreOptions {
  sessionId: string;
  timeoutMs: number;
  authorization?: string;
  additionalHeaders?: Record<string, string>;
  onChunk?: (text: string) => void;
}

export async function invokeAgentCore(
  host: string,
  port: number,
  event: unknown,
  options: InvokeAgentCoreOptions
): Promise<AgentCoreInvokeResult> {
  const url = `http://${formatAuthority(host, port)}${INVOCATIONS_PATH}`;
  const body = JSON.stringify(event ?? {});

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);

  try {
    // proxy-audit: ignore: a loopback Docker container on this host — routing it
    // through the developer's forward proxy would break the local run, not fix it.
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        [AGENTCORE_SESSION_ID_HEADER]: options.sessionId,
        ...(options.authorization && { Authorization: options.authorization }),
        ...(options.additionalHeaders ?? {}),
      },
      body,
      signal: controller.signal,
    });

    const contentType = response.headers.get('content-type');
    const isSse = (contentType ?? '').includes('text/event-stream');

    if (isSse && options.onChunk && response.body) {
      await streamBody(response.body, options.onChunk);
      return { status: response.status, contentType, raw: '', streamed: true };
    }

    // `fetch` resolves on headers, so the abort signal must also cover the body read.
    const raw = await response.text();
    return { status: response.status, contentType, raw, streamed: false };
  } catch (err) {
    if ((err as { name?: string }).name === 'AbortError') {
      throw new Error(
        `AgentCore invoke at ${url} timed out after ${options.timeoutMs}ms. ` +
          `The agent may be hung; check container logs.`
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function streamBody(
  body: ReadableStream<Uint8Array>,
  onChunk: (text: string) => void
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        const text = decoder.decode(value, { stream: true });
        if (text) onChunk(text);
      }
    }
    const tail = decoder.decode();
    if (tail) onChunk(tail);
  } finally {
    reader.releaseLock();
  }
}

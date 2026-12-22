import { request as httpRequest } from 'node:http';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { formatAuthority } from '../utils/url-authority.js';

const INVOKE_PATH = '/2015-03-31/functions/function/invocations';

/**
 * RIE never answers 404/405 on INVOKE_PATH, so those mean another server; other statuses may come
 * from the runtime.
 */
const NOT_AN_RIE_STATUS: ReadonlySet<number> = new Set([404, 405]);

function notAnRieError(url: string, status: number): Error {
  return new Error(
    `The container answered the invoke at ${url} with HTTP ${status}, which the Lambda ` +
      'Runtime Interface Emulator never sends for that path: something else is listening on the ' +
      "container's port 8080 (the function's own server?). Check the container logs."
  );
}

export interface InvokeResult {
  payload: unknown;
  raw: string;
}

/** Probe over HTTP, not TCP: Docker's port forwarder accepts connections before RIE is listening. */
export async function waitForRieReady(host: string, port: number, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;

  while (Date.now() < deadline) {
    try {
      const ok = await httpProbe(host, port, 500);
      if (ok) {
        // Settle delay: the first fetch after a successful probe can still fail on a cold Docker
        // daemon.
        await delay(250);
        return;
      }
    } catch (err) {
      lastError = err;
    }
    await delay(100);
  }

  const tail = lastError instanceof Error ? `: ${lastError.message}` : '';
  throw new Error(
    `RIE did not become ready on ${formatAuthority(host, port)} within ${timeoutMs}ms${tail}. ` +
      `The container may have exited early — check 'docker logs' output.`
  );
}

async function httpProbe(host: string, port: number, timeoutMs: number): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // proxy-audit: ignore: a loopback Docker container on this host — routing it
    // through the developer's forward proxy would break the local run, not fix it.
    const response = await fetch(`http://${formatAuthority(host, port)}/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: controller.signal,
    });
    await response.text().catch(() => undefined);
    return true;
  } catch (err) {
    if (isTransientNetworkError(err)) return false;
    throw err;
  } finally {
    clearTimeout(timer);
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

export async function invokeRie(
  host: string,
  port: number,
  event: unknown,
  timeoutMs: number
): Promise<InvokeResult> {
  const url = `http://${formatAuthority(host, port)}${INVOKE_PATH}`;
  const body = JSON.stringify(event ?? {});

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await fetchWithStartupRetry(url, body, controller.signal, undefined, timeoutMs);
  } catch (err) {
    if ((err as { name?: string }).name === 'AbortError') {
      throw new Error(
        `RIE invoke at ${url} timed out after ${timeoutMs}ms. The handler may be hung; check container logs.`
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }

  const raw = await response.text();
  if (NOT_AN_RIE_STATUS.has(response.status)) throw notAnRieError(url, response.status);
  let payload: unknown = raw;
  try {
    payload = JSON.parse(raw);
  } catch {
    // Non-JSON body: keep the raw string.
  }
  return { payload, raw };
}

async function fetchWithStartupRetry(
  url: string,
  body: string,
  signal: AbortSignal,
  extraHeaders?: Record<string, string>,
  timeoutMs?: number
): Promise<Response> {
  const maxAttempts = 3;
  const headers = { 'Content-Type': 'application/json', ...extraHeaders };
  // Global fetch gives up after 300 s with a non-Abort error, which would re-invoke; longer waits
  // use node:http.
  const longWait = timeoutMs !== undefined && timeoutMs > UNDICI_DEFAULT_TIMEOUT_MS;
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      if (longWait) return await postWithoutClientTimeout(url, body, headers, signal);
      // proxy-audit: ignore: a loopback Docker container on this host — routing it
      // through the developer's forward proxy would break the local run, not fix it.
      return await fetch(url, {
        method: 'POST',
        headers,
        body,
        signal,
      });
    } catch (err) {
      const name = (err as { name?: string }).name;
      if (name === 'AbortError') throw err;
      lastError = err;
      if (attempt === maxAttempts) break;
      await delay(200);
    }
  }
  throw lastError;
}

const UNDICI_DEFAULT_TIMEOUT_MS = 300_000;

function postWithoutClientTimeout(
  url: string,
  body: string,
  headers: Record<string, string>,
  signal: AbortSignal
): Promise<Response> {
  return new Promise((resolve, reject) => {
    // proxy-audit: ignore: a loopback Docker container on this host — routing it
    // through the developer's forward proxy would break the local run, not fix it.
    const req = httpRequest(
      url,
      {
        method: 'POST',
        headers: { ...headers, 'Content-Length': String(Buffer.byteLength(body)) },
        signal,
      },
      (res) => {
        const responseHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (v === undefined) continue;
          for (const one of Array.isArray(v) ? v : [v]) responseHeaders.append(k, one);
        }
        const status = res.statusCode ?? 502;
        // `Response` refuses a body on a null-body status.
        const nullBody = status === 204 || status === 205 || status === 304;
        if (nullBody) res.resume();
        resolve(
          new Response(nullBody ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>), {
            status,
            headers: responseHeaders,
          })
        );
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}

/** Streaming response format: JSON prelude, 8 NUL bytes, then the raw body. */
export interface StreamingPrelude {
  statusCode: number;
  headers: Record<string, string>;
  cookies?: string[];
  /** For a key also in `headers`, API Gateway keeps only the `multiValueHeaders` values. */
  multiValueHeaders?: Record<string, string[]>;
}

export interface StreamingInvokeResult {
  prelude: StreamingPrelude;
  body: Readable;
  /**
   * True when no prelude delimiter was found: Function URLs serve the bytes, REST STREAM routes
   * must return 500.
   */
  preludeSynthesized: boolean;
}

export class StreamingPreludeLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StreamingPreludeLimitError';
    Object.setPrototypeOf(this, StreamingPreludeLimitError.prototype);
  }
}

const STREAM_PRELUDE_SEPARATOR = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0]);

export const STREAM_PRELUDE_MAX_BYTES = 1024 * 1024;

export const STREAM_BODY_MAX_BYTES = 100 * 1024 * 1024;

/** `timeoutMs` bounds the whole streaming exchange, not just the time to first byte. */
export async function invokeRieStreaming(
  host: string,
  port: number,
  event: unknown,
  timeoutMs: number,
  options: { preludeMaxBytes?: number } = {}
): Promise<StreamingInvokeResult> {
  const preludeMaxBytes = options.preludeMaxBytes ?? STREAM_PRELUDE_MAX_BYTES;
  const url = `http://${formatAuthority(host, port)}${INVOKE_PATH}`;
  const body = JSON.stringify(event ?? {});

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await fetchWithStartupRetry(
      url,
      body,
      controller.signal,
      { 'Lambda-Runtime-Function-Response-Mode': 'streaming' },
      timeoutMs
    );
  } catch (err) {
    clearTimeout(timer);
    if ((err as { name?: string }).name === 'AbortError') {
      throw new Error(
        `RIE streaming invoke at ${url} timed out after ${timeoutMs}ms. The handler may be hung; check container logs.`
      );
    }
    throw err;
  }

  if (NOT_AN_RIE_STATUS.has(response.status)) {
    clearTimeout(timer);
    await response.body?.cancel().catch(() => undefined);
    throw notAnRieError(url, response.status);
  }

  if (!response.body) {
    clearTimeout(timer);
    throw new Error(`RIE streaming invoke at ${url} returned no response body.`);
  }

  const reader = response.body.getReader();
  let preludeBytes = Buffer.alloc(0);
  let bodyTail: Buffer | undefined;
  let separatorIdx = -1;

  while (separatorIdx < 0) {
    const { value, done } = await reader.read();
    if (done) break;
    const chunk = Buffer.from(value);
    preludeBytes = Buffer.concat([preludeBytes, chunk]);
    separatorIdx = preludeBytes.indexOf(STREAM_PRELUDE_SEPARATOR);
    if (separatorIdx >= 0) {
      bodyTail = preludeBytes.subarray(separatorIdx + STREAM_PRELUDE_SEPARATOR.length);
      preludeBytes = preludeBytes.subarray(0, separatorIdx);
      break;
    }
    if (preludeBytes.length > preludeMaxBytes) {
      clearTimeout(timer);
      reader.cancel().catch(() => undefined);
      throw new StreamingPreludeLimitError(
        `RIE streaming response did not emit the prelude/body separator within ${preludeMaxBytes} bytes. ` +
          `The handler likely did not call awslambda.HttpResponseStream.from(stream, metadata).`
      );
    }
  }

  let preludeSynthesized = false;

  if (separatorIdx < 0) {
    // RIE emits no framing if the handler skips `HttpResponseStream.from`, so serve the raw bytes
    // instead of rejecting.
    if (preludeBytes.length === 0) {
      clearTimeout(timer);
      throw new Error(
        `RIE streaming response ended with zero bytes. The handler likely threw before any write — check container logs.`
      );
    }
    preludeSynthesized = true;
    bodyTail = preludeBytes;
    preludeBytes = Buffer.alloc(0);
  }

  let prelude: StreamingPrelude;
  if (preludeSynthesized) {
    prelude = {
      statusCode: 200,
      headers: { 'Content-Type': 'application/octet-stream' },
    };
  } else {
    try {
      prelude = parseStreamingPrelude(preludeBytes.toString('utf8'));
    } catch (err) {
      clearTimeout(timer);
      reader.cancel().catch(() => undefined);
      // Never surface SyntaxError.message: it quotes the input, which can be raw function output
      // rather than a prelude.
      if (err instanceof SyntaxError) {
        throw new Error(
          `RIE streaming response prelude is not valid JSON (SyntaxError; ${preludeBytes.length} bytes before the 8-NUL separator). ` +
            'The 8-NUL run in this response was taken as the prelude/body separator, and the bytes before it as the prelude. ' +
            'A handler that does not call awslambda.HttpResponseStream.from(stream, metadata) sends no framing at all, so such a ' +
            'run can occur by coincidence inside binary output and those bytes are then raw function output -- which is why the ' +
            'parser detail is withheld here instead of echoed. ' +
            'Check the container logs; calling HttpResponseStream.from(...) frames the response explicitly and rules the misread out.'
        );
      }
      throw new Error(
        `RIE streaming response prelude is invalid: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  const stream = new Readable({
    read() {
      // No-op: chunks are pushed below.
    },
  });

  let bodyBytesPushed = 0;
  const exceedsCap = (added: number): boolean => {
    bodyBytesPushed += added;
    return bodyBytesPushed > STREAM_BODY_MAX_BYTES;
  };

  void (async () => {
    try {
      if (bodyTail && bodyTail.length > 0) {
        if (exceedsCap(bodyTail.length)) {
          reader.cancel().catch(() => undefined);
          stream.destroy(
            new Error(
              `RIE streaming body exceeded ${STREAM_BODY_MAX_BYTES} bytes — destroying stream.`
            )
          );
          return;
        }
        stream.push(bodyTail);
      }
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        if (exceedsCap(chunk.length)) {
          reader.cancel().catch(() => undefined);
          stream.destroy(
            new Error(
              `RIE streaming body exceeded ${STREAM_BODY_MAX_BYTES} bytes — destroying stream.`
            )
          );
          return;
        }
        stream.push(chunk);
      }
      stream.push(null);
    } catch (err) {
      stream.destroy(err instanceof Error ? err : new Error(String(err)));
    } finally {
      clearTimeout(timer);
    }
  })();

  return { prelude, body: stream, preludeSynthesized };
}

export function parseStreamingPrelude(text: string): StreamingPrelude {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    throw new Error('empty prelude');
  }
  const raw = JSON.parse(trimmed) as unknown;
  if (!raw || typeof raw !== 'object') {
    throw new Error('prelude is not a JSON object');
  }
  const obj = raw as Record<string, unknown>;

  const statusRaw = obj['statusCode'];
  let statusCode: number;
  if (statusRaw === undefined) {
    statusCode = 200;
  } else if (typeof statusRaw === 'number' && Number.isFinite(statusRaw)) {
    statusCode = Math.trunc(statusRaw);
  } else if (typeof statusRaw === 'string' && /^[0-9]+$/.test(statusRaw)) {
    statusCode = Number.parseInt(statusRaw, 10);
  } else {
    throw new Error(`statusCode must be a number (got ${typeof statusRaw})`);
  }

  const headers: Record<string, string> = {};
  const headersRaw = obj['headers'];
  if (headersRaw && typeof headersRaw === 'object') {
    for (const [k, v] of Object.entries(headersRaw as Record<string, unknown>)) {
      if (v === null || v === undefined) continue;
      if (typeof v === 'string') {
        headers[k] = v;
      } else if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') {
        headers[k] = String(v);
      } else {
        headers[k] = JSON.stringify(v) ?? '';
      }
    }
  }

  const result: StreamingPrelude = { statusCode, headers };
  const cookiesRaw = obj['cookies'];
  if (Array.isArray(cookiesRaw)) {
    result.cookies = cookiesRaw.map((c) => String(c));
  }
  const mvhRaw = obj['multiValueHeaders'];
  if (mvhRaw && typeof mvhRaw === 'object' && !Array.isArray(mvhRaw)) {
    const mvh: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(mvhRaw as Record<string, unknown>)) {
      if (!Array.isArray(v)) continue;
      mvh[k] = v.filter((x) => x !== null && x !== undefined).map((x) => String(x));
    }
    if (Object.keys(mvh).length > 0) result.multiValueHeaders = mvh;
  }
  return result;
}

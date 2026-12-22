import { WebSocket, type RawData } from 'ws';
import { AGENTCORE_SESSION_ID_HEADER } from './agentcore-client.js';
import { formatAuthority } from '../utils/url-authority.js';

const WS_PATH = '/ws';

export interface InvokeAgentCoreWsOptions {
  sessionId: string;
  onMessage: (text: string) => void;
  timeoutMs: number;
  authorization?: string;
  frameSource?: AsyncIterable<string>;
  abortSignal?: AbortSignal;
  webSocketImpl?: typeof WebSocket;
}

export interface AgentCoreWsResult {
  frames: number;
}

function decodeWsFrame(data: RawData): string {
  const buf = Buffer.isBuffer(data)
    ? data
    : Array.isArray(data)
      ? Buffer.concat(data)
      : Buffer.from(data);
  return buf.toString('utf-8');
}

export interface BridgeAgentCoreWsOptions {
  sessionId: string;
  authorization?: string;
  onMessage: (text: string) => void;
  onOpen?: () => void;
  onClose?: (code?: number) => void;
  onError?: (err: Error) => void;
  abortSignal?: AbortSignal;
  webSocketImpl?: typeof WebSocket;
}

export interface AgentCoreWsBridgeHandle {
  send: (text: string) => void;
  close: () => void;
}

export function bridgeAgentCoreWs(
  host: string,
  port: number,
  options: BridgeAgentCoreWsOptions
): AgentCoreWsBridgeHandle {
  const Impl = options.webSocketImpl ?? WebSocket;
  const url = `ws://${formatAuthority(host, port)}${WS_PATH}`;
  const ws = new Impl(url, {
    headers: {
      [AGENTCORE_SESSION_ID_HEADER]: options.sessionId,
      ...(options.authorization && { Authorization: options.authorization }),
    },
  });

  let open = false;
  let closed = false;
  const pending: string[] = [];

  const close = (): void => {
    if (closed) return;
    closed = true;
    options.abortSignal?.removeEventListener('abort', close);
    try {
      ws.close();
    } catch {
      /** already closing */
    }
  };

  if (options.abortSignal) {
    if (options.abortSignal.aborted) {
      close();
    } else {
      options.abortSignal.addEventListener('abort', close, { once: true });
    }
  }

  const sendFrame = (text: string): void => {
    try {
      ws.send(text);
    } catch (err) {
      options.onError?.(err instanceof Error ? err : new Error(String(err)));
    }
  };

  ws.on('open', () => {
    open = true;
    if (closed) {
      try {
        ws.close();
      } catch {
        /** already closing */
      }
      return;
    }
    options.onOpen?.();
    for (const frame of pending.splice(0)) sendFrame(frame);
  });
  ws.on('message', (data: RawData) => options.onMessage(decodeWsFrame(data)));
  ws.on('close', (code?: number) => {
    closed = true;
    options.abortSignal?.removeEventListener('abort', close);
    options.onClose?.(code);
  });
  ws.on('error', (err: Error) => options.onError?.(err));

  return {
    send: (text: string): void => {
      // Post-close sends are dropped on purpose: browser messages can still arrive after the
      // container closes.
      if (closed) return;
      if (!open) {
        pending.push(text);
        return;
      }
      sendFrame(text);
    },
    close,
  };
}

export async function invokeAgentCoreWs(
  host: string,
  port: number,
  event: unknown,
  options: InvokeAgentCoreWsOptions
): Promise<AgentCoreWsResult> {
  const Impl = options.webSocketImpl ?? WebSocket;
  const url = `ws://${formatAuthority(host, port)}${WS_PATH}`;
  const body = JSON.stringify(event ?? {});

  return new Promise<AgentCoreWsResult>((resolve, reject) => {
    const ws = new Impl(url, {
      headers: {
        [AGENTCORE_SESSION_ID_HEADER]: options.sessionId,
        ...(options.authorization && { Authorization: options.authorization }),
      },
    });
    let frames = 0;
    let settled = false;

    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    const timer = setTimeout(() => {
      finish(() => {
        stopIterator();
        try {
          ws.terminate();
        } catch {
          /** already closing */
        }
        reject(
          new Error(
            `AgentCore /ws at ${url} timed out after ${options.timeoutMs}ms. ` +
              `The agent may be hung or may not close the stream; check container logs.`
          )
        );
      });
    }, options.timeoutMs);

    // Abort resolves rather than rejects, so the --watch reload loop can re-open against the
    // rebuilt container.
    const onAbort = (): void => {
      finish(() => {
        stopIterator();
        try {
          ws.close();
        } catch {
          /** already closing */
        }
        resolve({ frames });
      });
    };
    if (options.abortSignal) {
      if (options.abortSignal.aborted) {
        onAbort();
      } else {
        options.abortSignal.addEventListener('abort', onAbort, { once: true });
      }
    }

    let iterator: AsyncIterator<string> | undefined;
    const stopIterator = (): void => {
      if (iterator?.return) {
        try {
          void iterator.return();
        } catch {
          /** iterator already exhausted */
        }
      }
      iterator = undefined;
    };

    ws.on('open', () => {
      ws.send(body);
      if (!options.frameSource) return;
      void (async (): Promise<void> => {
        try {
          iterator = options.frameSource![Symbol.asyncIterator]();
          while (!settled) {
            const next = await iterator.next();
            if (settled || next.done) break;
            await new Promise<void>((res, rej) => {
              ws.send(next.value, (err) => (err ? rej(err) : res()));
            });
          }
          if (!settled) ws.close();
        } catch (err) {
          finish(() => {
            try {
              ws.terminate();
            } catch {
              /** already closing */
            }
            reject(err instanceof Error ? err : new Error(String(err)));
          });
        }
      })();
    });
    ws.on('message', (data: RawData) => {
      frames += 1;
      const buf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data);
      options.onMessage(buf.toString('utf-8'));
    });
    ws.on('close', () => {
      finish(() => {
        stopIterator();
        resolve({ frames });
      });
    });
    ws.on('error', (err: Error) => {
      finish(() => {
        stopIterator();
        reject(err);
      });
    });
  });
}

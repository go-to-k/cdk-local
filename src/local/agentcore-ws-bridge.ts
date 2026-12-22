import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket, type RawData } from 'ws';
import { bridgeAgentCoreWs } from './agentcore-ws-client.js';
import { getLogger } from '../utils/logger.js';
import { formatAuthority } from '../utils/url-authority.js';

const DEFAULT_PATH = '/ws';

export interface AgentCoreWsBridgeServerConfig {
  containerHost: string;
  containerPort: number | (() => number);
  host?: string;
  port?: number;
  sessionId?: string;
  authorization?: string;
  path?: string;
  webSocketImpl?: typeof WebSocket;
}

export interface RunningAgentCoreWsBridge {
  url: string;
  port: number;
  close(): Promise<void>;
}

function decodeBrowserFrame(data: RawData, isBinary: boolean): string {
  if (typeof data === 'string') return data;
  const buf = Buffer.isBuffer(data)
    ? data
    : Array.isArray(data)
      ? Buffer.concat(data)
      : Buffer.from(data);
  void isBinary;
  return buf.toString('utf-8');
}

export interface AttachedAgentCoreWsBridge {
  path: string;
  close(): Promise<void>;
}

export function attachAgentCoreWsBridge(
  httpServer: Server,
  config: Omit<AgentCoreWsBridgeServerConfig, 'host' | 'port'>
): AttachedAgentCoreWsBridge {
  const path = config.path ?? DEFAULT_PATH;
  const wss = new WebSocketServer({ server: httpServer, path });
  const liveCloses = new Set<() => void>();

  wss.on('connection', (browser: WebSocket) => {
    const sessionId = config.sessionId ?? randomUUID();
    // Resolve the port per connection: a --watch rebuild moves the container to a new port.
    const containerPort =
      typeof config.containerPort === 'function' ? config.containerPort() : config.containerPort;
    const handle = bridgeAgentCoreWs(config.containerHost, containerPort, {
      sessionId,
      ...(config.authorization && { authorization: config.authorization }),
      ...(config.webSocketImpl && { webSocketImpl: config.webSocketImpl }),
      onMessage: (text) => {
        if (browser.readyState === browser.OPEN) browser.send(text);
      },
      onClose: () => {
        try {
          browser.close();
        } catch {
          /** already closing */
        }
      },
      onError: (err) => {
        if (browser.readyState === browser.OPEN) {
          try {
            browser.send(`[bridge error] ${err.message}`);
          } catch {
            /** best effort */
          }
        }
        try {
          browser.close();
        } catch {
          /** already closing */
        }
      },
    });
    liveCloses.add(handle.close);

    browser.on('message', (data: RawData, isBinary: boolean) => {
      handle.send(decodeBrowserFrame(data, isBinary));
    });
    browser.on('close', () => {
      liveCloses.delete(handle.close);
      handle.close();
    });
    browser.on('error', () => {
      liveCloses.delete(handle.close);
      handle.close();
    });
  });

  return {
    path,
    close: () =>
      new Promise<void>((res) => {
        for (const closeLeg of liveCloses) closeLeg();
        liveCloses.clear();
        wss.close(() => res());
      }),
  };
}

export function startAgentCoreWsBridge(
  config: AgentCoreWsBridgeServerConfig
): Promise<RunningAgentCoreWsBridge> {
  const host = config.host ?? '127.0.0.1';
  const httpServer: Server = createServer((_req, res) => {
    res.writeHead(426, { 'Content-Type': 'text/plain' });
    res.end('Upgrade required: connect over WebSocket.\n');
  });
  const attached = attachAgentCoreWsBridge(httpServer, config);

  return new Promise<RunningAgentCoreWsBridge>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(config.port ?? 0, host, () => {
      httpServer.removeListener('error', reject);
      // A post-listen server error must not become an uncaught exception that kills this
      // long-running process.
      httpServer.on('error', (err) =>
        getLogger().debug(`agentcore-ws bridge server error: ${err.message}`)
      );
      const port = (httpServer.address() as AddressInfo).port;
      resolve({
        url: `ws://${formatAuthority(host, port)}${attached.path}`,
        port,
        close: () =>
          new Promise<void>((res) => {
            void attached.close().then(() => httpServer.close(() => res()));
          }),
      });
    });
  });
}

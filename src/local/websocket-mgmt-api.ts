import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WebSocket } from 'ws';
import { formatAuthority } from '../utils/url-authority.js';

/**
 * SigV4 on inbound requests is deliberately not verified: the local dev loop is not a security
 * boundary.
 */

export interface ConnectionRegistryEntry {
  connectionId: string;
  socket: WebSocket;
  connectedAt: number;
  apiLogicalId: string;
  stage: string;
}

export class ConnectionRegistry {
  private readonly entries = new Map<string, ConnectionRegistryEntry>();

  register(entry: ConnectionRegistryEntry): void {
    this.entries.set(entry.connectionId, entry);
  }

  unregister(connectionId: string): ConnectionRegistryEntry | undefined {
    const entry = this.entries.get(connectionId);
    if (entry) this.entries.delete(connectionId);
    return entry;
  }

  get(connectionId: string): ConnectionRegistryEntry | undefined {
    return this.entries.get(connectionId);
  }

  size(): number {
    return this.entries.size;
  }

  list(): ConnectionRegistryEntry[] {
    return Array.from(this.entries.values());
  }

  clear(): void {
    this.entries.clear();
  }
}

/**
 * SDK clients call /<stage>/@connections/<id>; the stage is optional and deliberately not
 * validated.
 */
export function parseConnectionsPath(url: string): {
  connectionId: string;
} | null {
  const pathOnly = url.split('?', 1)[0]!;
  const m = /^\/(?:[^/]+\/)?@connections\/([^/]+)\/?$/.exec(pathOnly);
  if (!m) return null;
  const decoded = safeDecodeURIComponent(m[1]!);
  if (decoded === null) return null;
  return { connectionId: decoded };
}

/** The URL must include /<stage>, as deployed; parseConnectionsPath must stay in step. */
export function buildMgmtEndpointEnvUrl(host: string, port: number, stage: string): string {
  return `http://${formatAuthority(host, port)}/${stage}`;
}

function safeDecodeURIComponent(s: string): string | null {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}

export function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer | string) => {
      if (Buffer.isBuffer(chunk)) chunks.push(chunk);
      else chunks.push(Buffer.from(chunk, 'utf-8'));
    });
    req.on('end', () => {
      resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

export async function handleConnectionsRequest(opts: {
  req: IncomingMessage;
  res: ServerResponse;
  registry: ConnectionRegistry;
}): Promise<void> {
  const { req, res, registry } = opts;
  const url = req.url ?? '';
  const parsed = parseConnectionsPath(url);
  if (!parsed) {
    writeJson(res, 404, { message: 'Not Found' });
    return;
  }

  const { connectionId } = parsed;
  const entry = registry.get(connectionId);
  const method = (req.method ?? '').toUpperCase();

  if (!entry) {
    writeJson(res, 410, { message: 'GoneException' });
    return;
  }

  if (method === 'POST') {
    let body: Buffer;
    try {
      body = await readRequestBody(req);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      writeJson(res, 500, { message: `Failed to read request body: ${reason}` });
      return;
    }

    if (entry.socket.readyState !== entry.socket.OPEN) {
      writeJson(res, 410, { message: 'GoneException' });
      return;
    }
    try {
      entry.socket.send(body);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      writeJson(res, 500, { message: `Failed to deliver to socket: ${reason}` });
      return;
    }
    res.writeHead(200);
    res.end();
    return;
  }

  if (method === 'DELETE') {
    // Unregistering and $disconnect dispatch are left to the server's close listener.
    try {
      entry.socket.close(1000, 'DeleteConnection');
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      writeJson(res, 500, { message: `Failed to close socket: ${reason}` });
      return;
    }
    res.writeHead(204);
    res.end();
    return;
  }

  if (method === 'GET') {
    writeJson(res, 200, {
      ConnectedAt: new Date(entry.connectedAt).toISOString(),
      Identity: { SourceIp: '127.0.0.1' },
      LastActiveAt: new Date().toISOString(),
    });
    return;
  }

  res.setHeader('Allow', 'POST, GET, DELETE');
  writeJson(res, 405, { message: 'MethodNotAllowedException' });
}

function writeJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(json),
  });
  res.end(json);
}

import { request as httpRequest } from 'node:http';

/**
 * Not `fetch`: undici pools sockets, and server.closeAllConnections() then causes an unhandled
 * rejection that crashes vitest.
 */
export interface AgentlessResponse {
  status: number;
  headers: { get: (k: string) => string | null; getSetCookie: () => string[] };
  json: () => Promise<unknown>;
  text: () => Promise<string>;
}

export function http(
  url: string,
  opts: { method?: string; body?: string; headers?: Record<string, string> } = {}
): Promise<AgentlessResponse> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const headers: Record<string, string> =
      opts.body != null ? { 'content-type': 'application/json', ...opts.headers } : { ...opts.headers };
    const req = httpRequest(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method: opts.method ?? 'GET',
        agent: false,
        headers,
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (data += c));
        const finish = (): void =>
          resolve({
            status: res.statusCode ?? 0,
            headers: {
              get: (k) => {
                const v = res.headers[k.toLowerCase()];
                if (v === undefined) return null;
                return Array.isArray(v) ? v.join(', ') : v;
              },
              getSetCookie: () => {
                const v = res.headers['set-cookie'];
                return Array.isArray(v) ? v : v ? [v] : [];
              },
            },
            json: () => Promise.resolve(JSON.parse(data)),
            text: () => Promise.resolve(data),
          });
        res.on('end', finish);
        res.on('error', finish);
      }
    );
    req.on('error', reject);
    if (opts.body != null) req.write(opts.body);
    req.end();
  });
}

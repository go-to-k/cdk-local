import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { WebSocket, WebSocketServer } from 'ws';
import { startSigV4Gate, type StartedSigV4Gate } from '../../../src/local/sigv4-gate.js';
import { startStudioProxy, type RunningStudioProxy } from '../../../src/local/studio-proxy.js';
import { StudioEventBus } from '../../../src/local/studio-events.js';
import { createUpstreamSigner } from '../../../src/local/studio-upstream-signer.js';
import type { ResolvedCredentials } from '../../../src/local/sigv4-verify.js';
import { getLogger } from '../../../src/utils/logger.js';

const CREDS: ResolvedCredentials = { accessKeyId: 'AKIALOCALEXAMPLE', secretAccessKey: 'local-secret' };
const OTHER: ResolvedCredentials = { accessKeyId: 'AKIAOTHEREXAMPLE', secretAccessKey: 'x' };

let agent: Server | undefined;
let gate: StartedSigV4Gate | undefined;
let proxy: RunningStudioProxy | undefined;
const hits: string[] = [];

afterEach(async () => {
  await proxy?.close();
  await gate?.close();
  await new Promise<void>((r) => (agent ? agent.close(() => r()) : r()));
  proxy = undefined;
  gate = undefined;
  agent = undefined;
  hits.length = 0;
});

async function boot(opts: { sign?: ResolvedCredentials; proxyHost?: string; region?: string }): Promise<string> {
  agent = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      hits.push(`${req.method} ${req.url}`);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  new WebSocketServer({ server: agent }).on('connection', (s) => s.on('message', (m) => s.send(`echo:${String(m)}`)));
  await new Promise<void>((r) => agent!.listen(0, '127.0.0.1', () => r()));
  gate = await startSigV4Gate({
    host: '127.0.0.1',
    port: 0,
    upstreamHost: '127.0.0.1',
    upstreamPort: (agent.address() as AddressInfo).port,
    service: 'bedrock-agentcore',
    signingRegion: 'us-east-1',
    requireBodyDigest: false,
    tunnelUpgrades: true,
    loadCredentials: async () => CREDS,
  });
  const signerCreds = opts.sign;
  proxy = await startStudioProxy({
    bus: new StudioEventBus(),
    target: 'IamAgent',
    kind: 'agentcore-ws',
    upstream: `http://127.0.0.1:${gate.port}`,
    ...(opts.proxyHost !== undefined && { host: opts.proxyHost }),
    ...(signerCreds && {
      signer: createUpstreamSigner({
        service: 'bedrock-agentcore',
        region: opts.region ?? 'us-east-1',
        loadCredentials: async () => signerCreds,
      }),
    }),
  });
  return `127.0.0.1:${proxy.port}`;
}

function post(authority: string, path: string, body: string): Promise<number> {
  const [host, port] = authority.split(':');
  return new Promise((resolve, reject) => {
    const req = request({ host, port: Number(port), method: 'POST', path, headers: { 'content-type': 'application/json' } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end(body);
  });
}

function ws(authority: string): Promise<string> {
  return new Promise((resolve) => {
    const sock = new WebSocket(`ws://${authority}/ws`);
    sock.on('open', () => sock.send('hi'));
    sock.on('message', (m) => {
      resolve(String(m));
      sock.close();
    });
    sock.on('unexpected-response', (_q, res) => resolve(`status:${res.statusCode}`));
    sock.on('error', () => resolve('error'));
  });
}

describe('studio proxy signing for a SigV4-gated child', () => {
  it('signs HTTP and the ws upgrade server-side, so an unsigned browser request is served', async () => {
    const authority = await boot({ sign: CREDS });
    expect(await post(authority, '/invocations', '{"q":1}')).toBe(200);
    expect(hits).toEqual(['POST /invocations']);
    expect(await ws(authority)).toBe('echo:hi');
  });

  it('answers 502 and never forwards unsigned when the signer fails', async () => {
    await boot({});
    await proxy!.close();
    const bus = new StudioEventBus();
    const ends: unknown[] = [];
    bus.on('invocation', (e: { status?: number }) => {
      if (e.status !== undefined) ends.push(e.status);
    });
    proxy = await startStudioProxy({
      bus,
      target: 'IamAgent',
      kind: 'agentcore-ws',
      upstream: `http://127.0.0.1:${gate!.port}`,
      signer: async () => {
        throw new Error('no credentials');
      },
    });
    expect(await post(`127.0.0.1:${proxy.port}`, '/invocations', '{}')).toBe(502);
    await new Promise((r) => setTimeout(r, 20));
    expect(hits).toEqual([]);
    expect(ends).toEqual([502]);
  });

  it('refuses to sign for a non-loopback Host header (DNS rebinding)', async () => {
    const authority = await boot({ sign: CREDS });
    const [host, port] = authority.split(':');
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(
        { host, port: Number(port), method: 'POST', path: '/invocations', headers: { host: 'attacker.example:80' } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }
      );
      req.on('error', reject);
      req.end('{}');
    });
    expect(status).toBe(403);
    expect(hits).toEqual([]);
  });

  it('without a signer the gate answers 403 for HTTP and the upgrade', async () => {
    const authority = await boot({});
    expect(await post(authority, '/invocations', '{}')).toBe(403);
    expect(await ws(authority)).toBe('status:403');
    expect(hits).toEqual([]);
  });

  it('a signature for the wrong region or other credentials is still refused', async () => {
    expect(await post(await boot({ sign: CREDS, region: 'eu-west-1' }), '/invocations', '{}')).toBe(403);
  });

  it('other credentials are refused', async () => {
    expect(await post(await boot({ sign: OTHER }), '/invocations', '{}')).toBe(403);
  });

  it('a proxy bound to a non-loopback host does not sign and warns', async () => {
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
    const authority = await boot({ sign: CREDS, proxyHost: '0.0.0.0' });
    expect(await post(authority, '/invocations', '{}')).toBe(403);
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/does not sign requests for IamAgent/);
    warn.mockRestore();
  });
});

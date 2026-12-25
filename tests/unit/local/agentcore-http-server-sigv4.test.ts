import { createServer, request, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Sha256 } from '@aws-crypto/sha256-js';
import { SignatureV4 } from '@smithy/signature-v4';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { WebSocket, WebSocketServer } from 'ws';
import {
  AGENTCORE_SIGNING_SERVICE,
  startAgentCoreHttpServer,
  type RunningAgentCoreHttpServer,
} from '../../../src/local/agentcore-http-server.js';
import { startSigV4Gate, type StartedSigV4Gate } from '../../../src/local/sigv4-gate.js';
import type { ResolvedCredentials } from '../../../src/local/sigv4-verify.js';

const CREDS: ResolvedCredentials = { accessKeyId: 'AKIALOCALEXAMPLE', secretAccessKey: 'local-secret' };

let container: Server | undefined;
let serve: RunningAgentCoreHttpServer | undefined;
const hits: string[] = [];

afterEach(async () => {
  await serve?.close();
  await new Promise<void>((r) => (container ? container.close(() => r()) : r()));
  serve = undefined;
  container = undefined;
  hits.length = 0;
});

async function boot(region?: string): Promise<number> {
  container = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      hits.push(`${req.method} ${req.url}`);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((r) => container!.listen(0, '127.0.0.1', () => r()));
  serve = await startAgentCoreHttpServer({
    containerHost: '127.0.0.1',
    containerPort: (container.address() as AddressInfo).port,
    host: '127.0.0.1',
    port: 0,
    attachWs: false,
    inboundSigV4: { ...(region !== undefined && { region }), loadCredentials: async () => CREDS },
  });
  return serve.port;
}

async function signed(
  port: number,
  path: string,
  body: string,
  scope: { service?: string; region?: string } = {}
): Promise<Record<string, string>> {
  const signer = new SignatureV4({
    credentials: CREDS,
    region: scope.region ?? 'us-east-1',
    service: scope.service ?? AGENTCORE_SIGNING_SERVICE,
    sha256: Sha256,
  });
  const out = await signer.sign({
    method: 'POST',
    protocol: 'http:',
    hostname: '127.0.0.1',
    port,
    path,
    headers: { host: `127.0.0.1:${port}` },
    body,
  } as never);
  return out.headers as Record<string, string>;
}

function post(port: number, path: string, headers: Record<string, string>, body: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method: 'POST', path, headers }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('startAgentCoreHttpServer — IAM (SigV4) inbound auth', () => {
  it('answers an unsigned invocation 403 without reaching the agent', async () => {
    const port = await boot();
    expect(await post(port, '/invocations', {}, '{}')).toBe(403);
    expect(hits).toEqual([]);
  });

  it('forwards an invocation signed for bedrock-agentcore with the local credentials', async () => {
    const port = await boot();
    expect(await post(port, '/invocations', await signed(port, '/invocations', '{}'), '{}')).toBe(200);
    expect(hits).toEqual(['POST /invocations']);
  });

  it.each([
    ['another service', { service: 'lambda' }, undefined],
    ['another region than the stack', { region: 'eu-west-1' }, 'us-east-1'],
  ])('answers a request signed for %s 403', async (_n, scope, region) => {
    const port = await boot(region);
    expect(await post(port, '/invocations', await signed(port, '/invocations', '{}', scope), '{}')).toBe(403);
    expect(hits).toEqual([]);
  });
});

describe('startSigV4Gate — upgrade tunnelling', () => {
  let upstream: Server | undefined;
  let gate: StartedSigV4Gate | undefined;
  afterEach(async () => {
    await gate?.close();
    await new Promise<void>((r) => (upstream ? upstream.close(() => r()) : r()));
    gate = undefined;
    upstream = undefined;
  });

  async function bootWs(): Promise<number> {
    upstream = createServer();
    const wss = new WebSocketServer({ server: upstream });
    wss.on('connection', (sock) => sock.on('message', (m) => sock.send(`echo:${String(m)}`)));
    await new Promise<void>((r) => upstream!.listen(0, '127.0.0.1', () => r()));
    gate = await startSigV4Gate({
      host: '127.0.0.1',
      port: 0,
      upstreamHost: '127.0.0.1',
      upstreamPort: (upstream.address() as AddressInfo).port,
      service: AGENTCORE_SIGNING_SERVICE,
      requireBodyDigest: false,
      tunnelUpgrades: true,
      loadCredentials: async () => CREDS,
    });
    return gate.port;
  }

  function connect(port: number, headers: Record<string, string>): Promise<string> {
    return new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
      ws.on('open', () => ws.send('hi'));
      ws.on('message', (m) => {
        resolve(String(m));
        ws.close();
      });
      ws.on('unexpected-response', (_req, res) => resolve(`status:${res.statusCode}`));
      ws.on('error', () => resolve('error'));
    });
  }

  it('refuses an unsigned upgrade 403', async () => {
    const port = await bootWs();
    expect(await connect(port, {})).toBe('status:403');
  });

  it('tunnels an upgrade signed for the service', async () => {
    const port = await bootWs();
    const signer = new SignatureV4({ credentials: CREDS, region: 'us-east-1', service: AGENTCORE_SIGNING_SERVICE, sha256: Sha256 });
    const out = await signer.sign({
      method: 'GET',
      protocol: 'http:',
      hostname: '127.0.0.1',
      port,
      path: '/ws',
      headers: { host: `127.0.0.1:${port}` },
    } as never);
    const headers = Object.fromEntries(
      Object.entries(out.headers as Record<string, string>).filter(([k]) => k.toLowerCase() !== 'host')
    );
    expect(await connect(port, headers)).toBe('echo:hi');
  });
});

describe('startAgentCoreHttpServer — gate start failure', () => {
  it('closes the inner loopback server when the gate cannot bind', async () => {
    const blocker = createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', () => r()));
    const busy = (blocker.address() as AddressInfo).port;
    try {
      await expect(
        startAgentCoreHttpServer({
          containerHost: '127.0.0.1',
          containerPort: 1,
          host: '127.0.0.1',
          port: busy,
          attachWs: false,
          inboundSigV4: { loadCredentials: async () => CREDS },
        })
      ).rejects.toThrow(/EADDRINUSE/);
      const handles = (process as unknown as { _getActiveHandles(): unknown[] })._getActiveHandles();
      const listening = handles.filter(
        (h) => h instanceof Server && (h as Server).listening && h !== blocker
      );
      expect(listening).toEqual([]);
    } finally {
      await new Promise<void>((r) => blocker.close(() => r()));
    }
  });
});

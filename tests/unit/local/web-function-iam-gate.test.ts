import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Sha256 } from '@aws-crypto/sha256-js';
import { SignatureV4 } from '@smithy/signature-v4';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import {
  startWebFunctionIamGate,
  webFunctionEndpointRequiresIam,
  type StartedWebFunctionIamGate,
} from '../../../src/local/web-function-iam-gate.js';
import type { ResolvedCredentials } from '../../../src/local/sigv4-verify.js';

const CREDS: ResolvedCredentials = { accessKeyId: 'AKIALOCALEXAMPLE', secretAccessKey: 'local-secret' };

let upstream: Server | undefined;
let gate: StartedWebFunctionIamGate | undefined;
const seen: string[] = [];

afterEach(async () => {
  await gate?.close();
  await new Promise<void>((r) => (upstream ? upstream.close(() => r()) : r()));
  upstream = undefined;
  gate = undefined;
  seen.length = 0;
});

async function boot(creds: ResolvedCredentials = CREDS, signingRegion?: string): Promise<number> {
  upstream = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push(`${req.method} ${req.url} ${body}`);
      res.writeHead(201, { 'x-up': '1' });
      res.end('from-upstream');
    });
  });
  await new Promise<void>((r) => upstream!.listen(0, '127.0.0.1', () => r()));
  gate = await startWebFunctionIamGate({
    host: '127.0.0.1',
    port: 0,
    upstreamHost: '127.0.0.1',
    upstreamPort: (upstream.address() as AddressInfo).port,
    loadCredentials: async () => creds,
    ...(signingRegion !== undefined && { signingRegion }),
  });
  return gate.port;
}

async function signedHeaders(
  port: number,
  body: string,
  opts: { checksum: boolean; creds?: ResolvedCredentials; service?: string; region?: string }
): Promise<Record<string, string>> {
  const signer = new SignatureV4({
    applyChecksum: opts.checksum,
    credentials: opts.creds ?? CREDS,
    region: opts.region ?? 'us-east-1',
    service: opts.service ?? 'lambda',
    sha256: Sha256,
  });
  const signed = await signer.sign({
    method: 'POST',
    protocol: 'http:',
    hostname: '127.0.0.1',
    port,
    path: '/items',
    headers: { host: `127.0.0.1:${port}` },
    body,
  } as never);
  return signed.headers as Record<string, string>;
}

function post(port: number, headers: Record<string, string>, body: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method: 'POST', path: '/items', headers }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('webFunctionEndpointRequiresIam', () => {
  it('treats only a literal ApplicationManaged as public', () => {
    expect(webFunctionEndpointRequiresIam('ApplicationManaged')).toBe(false);
    expect(webFunctionEndpointRequiresIam('IamAuth')).toBe(true);
    expect(webFunctionEndpointRequiresIam({ Ref: 'X' })).toBe(true);
    expect(webFunctionEndpointRequiresIam(undefined)).toBe(true);
  });
});

describe('startWebFunctionIamGate', () => {
  it('forwards a request signed with the local credentials and carrying X-Amz-Content-SHA256', async () => {
    const port = await boot();
    const res = await post(port, await signedHeaders(port, 'hello', { checksum: true }), 'hello');
    expect(res).toEqual({ status: 201, text: 'from-upstream' });
    expect(seen).toEqual(['POST /items hello']);
  });

  it('answers an unsigned request 403 without reaching the server', async () => {
    const port = await boot();
    const res = await post(port, {}, 'hello');
    expect(res).toEqual({ status: 403, text: '{"Message":"Forbidden"}' });
    expect(seen).toEqual([]);
  });

  it('answers a signed request without X-Amz-Content-SHA256 403', async () => {
    const port = await boot();
    const headers = await signedHeaders(port, 'hello', { checksum: false });
    expect(Object.keys(headers).map((k) => k.toLowerCase())).not.toContain('x-amz-content-sha256');
    expect((await post(port, headers, 'hello')).status).toBe(403);
    expect(seen).toEqual([]);
  });

  it('answers a request signed with UNSIGNED-PAYLOAD 403', async () => {
    const port = await boot();
    const signer = new SignatureV4({ credentials: CREDS, region: 'us-east-1', service: 'lambda', sha256: Sha256 });
    const signed = await signer.sign({
      method: 'POST',
      protocol: 'http:',
      hostname: '127.0.0.1',
      port,
      path: '/items',
      headers: { host: `127.0.0.1:${port}`, 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD' },
      body: 'hello',
    } as never);
    expect((await post(port, signed.headers as Record<string, string>, 'hello')).status).toBe(403);
    expect(seen).toEqual([]);
  });

  it('answers a request whose body changed after signing 403', async () => {
    const port = await boot();
    const res = await post(port, await signedHeaders(port, 'hello', { checksum: true }), 'tampered');
    expect(res.status).toBe(403);
    expect(seen).toEqual([]);
  });

  it('answers a request signed with other credentials 403 (no warn-and-pass)', async () => {
    const port = await boot();
    const other = { accessKeyId: 'AKIAOTHEREXAMPLE', secretAccessKey: 'x' };
    const res = await post(port, await signedHeaders(port, 'hello', { checksum: true, creds: other }), 'hello');
    expect(res.status).toBe(403);
    expect(seen).toEqual([]);
  });

  it('denies a signed request when local credentials cannot be resolved (no warn-and-pass)', async () => {
    const port = await boot();
    await gate!.close();
    gate = await startWebFunctionIamGate({
      host: '127.0.0.1',
      port: 0,
      upstreamHost: '127.0.0.1',
      upstreamPort: (upstream!.address() as AddressInfo).port,
      loadCredentials: async () => {
        throw new Error('no credentials');
      },
    });
    const res = await post(gate.port, await signedHeaders(gate.port, 'hello', { checksum: true }), 'hello');
    expect(port).toBeGreaterThan(0);
    expect(res.status).toBe(403);
    expect(seen).toEqual([]);
  });

  it('answers 502 when the upstream server is unreachable after a verified request', async () => {
    await boot();
    const deadPort = (upstream!.address() as AddressInfo).port;
    await new Promise<void>((r) => upstream!.close(() => r()));
    upstream = undefined;
    await gate!.close();
    gate = await startWebFunctionIamGate({
      host: '127.0.0.1',
      port: 0,
      upstreamHost: '127.0.0.1',
      upstreamPort: deadPort,
      loadCredentials: async () => CREDS,
    });
    const res = await post(gate.port, await signedHeaders(gate.port, 'hello', { checksum: true }), 'hello');
    expect(res.status).toBe(502);
  });

  it.each([
    ['another service', { service: 's3' }, undefined, 403],
    ['execute-api', { service: 'execute-api' }, undefined, 403],
    ['another region than the endpoint', { region: 'eu-west-1' }, 'us-east-1', 403],
    ['the endpoint region', { region: 'us-east-1' }, 'us-east-1', 201],
    ['any region when the endpoint region is unknown', { region: 'eu-west-1' }, undefined, 201],
  ] as const)('a request signed for %s answers %i', async (_name, scope, signingRegion, status) => {
    const port = await boot(CREDS, signingRegion);
    const res = await post(port, await signedHeaders(port, 'hi', { checksum: true, ...scope }), 'hi');
    expect(res.status).toBe(status);
    expect(seen.length).toBe(status === 201 ? 1 : 0);
  });

  it('refuses an upgrade request with 403', async () => {
    const port = await boot();
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({
        host: '127.0.0.1',
        port,
        path: '/ws',
        headers: { connection: 'upgrade', upgrade: 'websocket' },
      });
      req.on('response', (res) => resolve(res.statusCode ?? 0));
      req.on('upgrade', () => resolve(101));
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(403);
    expect(seen).toEqual([]);
  });
});

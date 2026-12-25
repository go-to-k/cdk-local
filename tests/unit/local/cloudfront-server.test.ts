import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import { getLogger } from '../../../src/utils/logger.js';
import { compileCloudFrontFunction } from '../../../src/local/cloudfront-function-runtime.js';
import type {
  ResolvedBehavior,
  ResolvedDistribution,
} from '../../../src/local/cloudfront-resolver.js';
import {
  matchBehavior,
  startCloudFrontServer,
  type StartedCloudFrontServer,
} from '../../../src/local/cloudfront-server.js';
import { createS3OriginReader } from '../../../src/local/cloudfront-s3-origin.js';

let dir: string;
let server: StartedCloudFrontServer;

const rewriteFn = compileCloudFrontFunction(
  'RewriteFn',
  "function handler(event){var r=event.request; if(r.uri.endsWith('/')) r.uri+='index.html'; return r;}",
  'cloudfront-js-2.0'
);
const headerFn = compileCloudFrontFunction(
  'HeaderFn',
  "function handler(event){var r=event.response; r.headers['x-cdkl']={value:'1'}; return r;}",
  'cloudfront-js-2.0'
);

function distribution(): ResolvedDistribution {
  const def: ResolvedBehavior = {
    targetOriginId: 'o1',
    viewerRequest: rewriteFn,
    viewerResponse: headerFn,
  };
  return {
    logicalId: 'Dist',
    stackName: 'Stack',
    defaultRootObject: 'index.html',
    behaviors: [def],
    origins: new Map([['o1', { kind: 's3', originId: 'o1', localDirs: [dir] }]]),
    customErrorResponses: [{ errorCode: 403, responseCode: 200, responsePagePath: '/index.html' }],
  };
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'cdkl-cf-server-'));
  writeFileSync(join(dir, 'index.html'), '<h1>root</h1>');
  mkdirSync(join(dir, 'foo'), { recursive: true });
  writeFileSync(join(dir, 'foo', 'index.html'), '<h1>foo</h1>');
  server = await startCloudFrontServer({ distribution: distribution(), host: '127.0.0.1', port: 0 });
});

afterAll(async () => {
  await server.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('startCloudFrontServer — pipeline', () => {
  it('serves the default root object at / with the viewer-response header applied', async () => {
    const res = await fetch(`${server.url}/`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('root');
    expect(res.headers.get('x-cdkl')).toBe('1');
  });

  it('runs the viewer-request rewrite (/foo/ -> /foo/index.html)', async () => {
    const res = await fetch(`${server.url}/foo/`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('foo');
  });

  it('applies the custom-error SPA fallback for a missing key', async () => {
    const res = await fetch(`${server.url}/missing-key`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('root');
  });

  it('update() swaps the served distribution (a --watch reload)', async () => {
    const second = mkdtempSync(join(tmpdir(), 'cdkl-cf-server2-'));
    writeFileSync(join(second, 'index.html'), '<h1>reloaded</h1>');
    try {
      const next = distribution();
      next.origins = new Map([['o1', { kind: 's3', originId: 'o1', localDirs: [second] }]]);
      server.update(next);
      const res = await fetch(`${server.url}/`);
      expect(await res.text()).toContain('reloaded');
    } finally {
      // Restore for sibling test isolation, then remove.
      server.update(distribution());
      rmSync(second, { recursive: true, force: true });
    }
  });

  it('returns 502 for an unresolved S3 origin', async () => {
    const unresolved = distribution();
    unresolved.origins = new Map([['o1', { kind: 's3-unresolved', originId: 'o1' }]]);
    server.update(unresolved);
    try {
      const res = await fetch(`${server.url}/`);
      expect(res.status).toBe(502);
    } finally {
      server.update(distribution());
    }
  });

  it('skips an invalid function-returned header instead of 500-ing the response', async () => {
    const badHeaderFn = compileCloudFrontFunction(
      'BadHeaderFn',
      "function handler(event){ var r=event.response; r.headers['x-bad'] = { value: 'a\\r\\nInjected: 1' }; r.headers['x-good'] = { value: 'ok' }; return r; }",
      'cloudfront-js-2.0'
    );
    const withBad = distribution();
    withBad.behaviors = [
      { targetOriginId: 'o1', viewerResponse: badHeaderFn },
    ];
    server.update(withBad);
    try {
      const res = await fetch(`${server.url}/`);
      expect(res.status).toBe(200);
      expect(res.headers.get('x-good')).toBe('ok');
      // The CRLF in the bad value is stripped, never reflected as a real header.
      expect(res.headers.get('injected')).toBeNull();
    } finally {
      server.update(distribution());
    }
  });
});

describe('startCloudFrontServer — Lambda Function URL origin', () => {
  let lambdaServer: StartedCloudFrontServer;
  const invoked: Array<Record<string, unknown>> = [];

  function lambdaDistribution(): ResolvedDistribution {
    return {
      logicalId: 'Dist',
      stackName: 'Stack',
      behaviors: [{ targetOriginId: 'fn', viewerResponse: headerFn }],
      origins: new Map([
        [
          'fn',
          { kind: 'lambda-url', originId: 'fn', functionLogicalId: 'Handler', functionUrlLogicalId: 'HandlerUrl' },
        ],
      ]),
      customErrorResponses: [],
    };
  }

  beforeAll(async () => {
    const invokers = new Map<string, (event: Record<string, unknown>) => Promise<unknown>>([
      [
        'Handler',
        async (event) => {
          invoked.push(event);
          return {
            statusCode: 201,
            headers: { 'content-type': 'text/plain' },
            body: `method=${(event['requestContext'] as Record<string, Record<string, unknown>>)['http']!['method']}`,
            cookies: ['sid=xyz; Path=/'],
          };
        },
      ],
    ]);
    lambdaServer = await startCloudFrontServer({
      distribution: lambdaDistribution(),
      host: '127.0.0.1',
      port: 0,
      lambdaInvokers: invokers,
    });
  });

  afterAll(async () => {
    await lambdaServer.close();
  });

  it('invokes the backing Lambda and serves its response (viewer-response applied)', async () => {
    const res = await fetch(`${lambdaServer.url}/api/items?q=1`, {
      method: 'POST',
      body: 'payload',
    });
    expect(res.status).toBe(201);
    expect(await res.text()).toBe('method=POST');
    // The viewer-response header function still runs over the Lambda response.
    expect(res.headers.get('x-cdkl')).toBe('1');
    // The v2 cookies array is emitted as a Set-Cookie header.
    expect(res.headers.get('set-cookie')).toContain('sid=xyz');
    // The Lambda received the request body + path.
    const last = invoked.at(-1)!;
    expect(last['body']).toBe('payload');
    expect(last['rawPath']).toBe('/api/items');
  });

  it.each([
    ['deny', undefined, 403],
    ['deny', 'AWS4-HMAC-SHA256 Credential=x', 403],
    ['oac-no-override', 'AWS4-HMAC-SHA256 Credential=x', 403],
    ['oac-no-override', undefined, 201],
  ] as const)('AWS_IAM origin %s with Authorization=%s answers %i', async (iamAuth, authorization, status) => {
    const next = lambdaDistribution();
    next.origins = new Map([
      [
        'fn',
        { kind: 'lambda-url', originId: 'fn', functionLogicalId: 'Handler', functionUrlLogicalId: 'HandlerUrl', iamAuth },
      ],
    ]);
    lambdaServer.update(next);
    const before = invoked.length;
    try {
      const res = await fetch(`${lambdaServer.url}/x`, {
        ...(authorization !== undefined && { headers: { authorization } }),
      });
      expect(res.status).toBe(status);
      const body = await res.text();
      if (status === 403) {
        expect(body).toBe('{"Message":"Forbidden"}');
        expect(invoked.length).toBe(before);
      } else {
        expect(invoked.length).toBe(before + 1);
      }
    } finally {
      lambdaServer.update(lambdaDistribution());
    }
  });

  it('warns at start-up for each behavior whose ViewerProtocolPolicy is not applied over HTTP', async () => {
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
    const server = await startCloudFrontServer({
      distribution: {
        ...lambdaDistribution(),
        behaviors: [
          { targetOriginId: 'fn', pathPattern: '/secure/*', viewerProtocolPolicy: 'https-only' },
          { targetOriginId: 'fn', viewerProtocolPolicy: 'allow-all' },
        ],
      },
      host: '127.0.0.1',
      port: 0,
    });
    await server.close();
    const lines = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(lines).toContain('/secure/*');
    expect(lines).toContain('ViewerProtocolPolicy https-only');
    expect(lines).not.toContain('ViewerProtocolPolicy allow-all');
    warn.mockRestore();
  });

  it('returns 502 when no invoker is booted for the lambda-url origin (added post-startup)', async () => {
    const next = lambdaDistribution();
    next.origins = new Map([
      [
        'fn',
        { kind: 'lambda-url', originId: 'fn', functionLogicalId: 'Unbooted', functionUrlLogicalId: 'U' },
      ],
    ]);
    lambdaServer.update(next);
    try {
      const res = await fetch(`${lambdaServer.url}/`);
      expect(res.status).toBe(502);
      expect(await res.text()).toContain('was not booted');
    } finally {
      lambdaServer.update(lambdaDistribution());
    }
  });
});

describe('startCloudFrontServer — Lambda Web Function endpoint origin', () => {
  let webServer: StartedCloudFrontServer;
  let upstream: Server;
  let upstreamPort: number;
  const seen: { url?: string; host?: string; body: string }[] = [];

  function webDistribution(endpointLogicalId = 'Endpoint'): ResolvedDistribution {
    return {
      logicalId: 'Dist',
      stackName: 'Stack',
      behaviors: [
        {
          targetOriginId: 'web',
          viewerResponse: headerFn,
          cors: {
            AllowOrigins: ['http://app.local'],
            AllowMethods: ['GET'],
            AllowHeaders: [],
            ExposeHeaders: [],
          },
        },
      ],
      origins: new Map([['web', { kind: 'web-function', originId: 'web', endpointLogicalId }]]),
      customErrorResponses: [],
    };
  }

  beforeAll(async () => {
    upstream = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        seen.push({ url: req.url, host: req.headers.host, body: Buffer.concat(chunks).toString() });
        if (req.url === '/slow') return; // never answers
        res.statusCode = 202;
        res.setHeader('content-type', 'text/plain');
        res.setHeader('set-cookie', 'sid=web; Path=/');
        res.end(`web:${req.method}`);
      });
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
    const addr = upstream.address();
    upstreamPort = typeof addr === 'object' && addr ? addr.port : 0;
    webServer = await startCloudFrontServer({
      distribution: webDistribution(),
      host: '127.0.0.1',
      port: 0,
      webFunctionOrigins: new Map([['Endpoint', { host: '127.0.0.1', port: upstreamPort }]]),
    });
  });

  afterAll(async () => {
    await webServer.close();
    upstream.closeAllConnections();
    await new Promise<void>((r) => upstream.close(() => r()));
  });

  it('forwards to the booted server; viewer-response and the policy CORS headers apply', async () => {
    const u = new URL(`${webServer.url}/page?x=1`);
    const res = await new Promise<{ status: number; headers: Record<string, unknown>; body: string }>(
      (resolvePromise, rejectPromise) => {
        const req = httpRequest(
          {
            hostname: u.hostname,
            port: u.port,
            path: u.pathname + u.search,
            method: 'POST',
            headers: { origin: 'http://app.local' },
            agent: false,
          },
          (r) => {
            const chunks: Buffer[] = [];
            r.on('data', (c: Buffer) => chunks.push(c));
            r.on('end', () =>
              resolvePromise({
                status: r.statusCode ?? 0,
                headers: r.headers,
                body: Buffer.concat(chunks).toString(),
              })
            );
          }
        );
        req.on('error', rejectPromise);
        req.end('hello');
      }
    );
    expect(res.status).toBe(202);
    expect(res.body).toBe('web:POST');
    expect(res.headers['x-cdkl']).toBe('1');
    expect(res.headers['access-control-allow-origin']).toBe('http://app.local');
    expect(res.headers['set-cookie']).toEqual(['sid=web; Path=/']);
    const last = seen.at(-1)!;
    expect(last.url).toBe('/page?x=1');
    expect(last.body).toBe('hello');
    expect(last.host).toBe(`127.0.0.1:${upstreamPort}`);
  });

  it.each([
    ['deny', 403],
    [undefined, 202],
  ] as const)('an IAM endpoint origin with iamAuth %s answers %i', async (iamAuth, status) => {
    const next = webDistribution();
    next.origins = new Map([
      [
        'web',
        { kind: 'web-function', originId: 'web', endpointLogicalId: 'Endpoint', ...(iamAuth && { iamAuth }) },
      ],
    ]);
    webServer.update(next);
    const before = seen.length;
    try {
      const res = await fetch(`${webServer.url}/iam`);
      expect(res.status).toBe(status);
      const body = await res.text();
      if (status === 403) {
        expect(body).toBe('{"Message":"Forbidden"}');
        expect(seen.length).toBe(before);
      } else {
        expect(seen.length).toBe(before + 1);
      }
    } finally {
      webServer.update(webDistribution());
    }
  });

  it("applies the origin's OriginReadTimeout (504 past it)", async () => {
    const next = webDistribution();
    next.origins = new Map([
      [
        'web',
        { kind: 'web-function', originId: 'web', endpointLogicalId: 'Endpoint', readTimeoutSeconds: 0.2 },
      ],
    ]);
    webServer.update(next);
    try {
      const res = await fetch(`${webServer.url}/slow`);
      expect(res.status).toBe(504);
      expect(await res.text()).toContain('origin read timeout (0.2s)');
    } finally {
      webServer.update(webDistribution());
    }
  });

  it('returns 502 naming the endpoint when its server was not booted (added post-startup)', async () => {
    webServer.update(webDistribution('LaterEndpoint'));
    try {
      const res = await fetch(`${webServer.url}/`);
      expect(res.status).toBe(502);
      const body = await res.text();
      expect(body).toContain('Web Function endpoint origin');
      expect(body).toContain('LaterEndpoint');
    } finally {
      webServer.update(webDistribution());
    }
  });
});

describe('startCloudFrontServer — ResponseHeadersPolicy CORS', () => {
  let corsServer: StartedCloudFrontServer;

  function corsDistribution(): ResolvedDistribution {
    const def: ResolvedBehavior = {
      targetOriginId: 'o1',
      cors: {
        AllowOrigins: ['http://127.0.0.1:5050'],
        AllowMethods: ['POST'],
        AllowHeaders: ['*', 'Authorization'],
        ExposeHeaders: [],
      },
    };
    return {
      logicalId: 'Dist',
      stackName: 'Stack',
      defaultRootObject: 'index.html',
      behaviors: [def],
      origins: new Map([['o1', { kind: 's3', originId: 'o1', localDirs: [dir] }]]),
      customErrorResponses: [],
    };
  }

  // Drive requests with raw http.request — undici's fetch strips the
  // forbidden `Origin` / `Access-Control-Request-*` headers a preflight needs.
  function raw(
    path: string,
    method: string,
    headers: Record<string, string>
  ): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
    return new Promise((resolvePromise, rejectPromise) => {
      const u = new URL(`${corsServer.url}${path}`);
      const req = httpRequest(
        // agent: false -> a one-off connection closed on response end, so no
        // keep-alive socket lingers in the pool past server.close() (which
        // would otherwise risk a vitest worker-teardown crash).
        { hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers, agent: false },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () =>
            resolvePromise({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks).toString('utf8'),
            })
          );
        }
      );
      req.on('error', rejectPromise);
      req.end();
    });
  }

  beforeAll(async () => {
    corsServer = await startCloudFrontServer({
      distribution: corsDistribution(),
      host: '127.0.0.1',
      port: 0,
    });
  });

  afterAll(async () => {
    await corsServer.close();
  });

  it('answers a matching OPTIONS preflight with 204 + CORS headers (at the edge, no origin hit)', async () => {
    const res = await raw('/', 'OPTIONS', {
      origin: 'http://127.0.0.1:5050',
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'authorization',
    });
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe('http://127.0.0.1:5050');
    expect(res.headers['access-control-allow-methods']).toBe('POST');
    expect(res.headers['access-control-allow-headers']).toBe('authorization');
    expect(res.body).toBe('');
  });

  it('adds Access-Control-Allow-Origin to an actual (non-preflight) response', async () => {
    const res = await raw('/', 'GET', { origin: 'http://127.0.0.1:5050' });
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe('http://127.0.0.1:5050');
    expect(res.headers['vary']).toContain('Origin');
    expect(res.body).toBe('<h1>root</h1>');
  });

  it('omits CORS headers for a request without an Origin (non-CORS)', async () => {
    const res = await raw('/', 'GET', {});
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('does not short-circuit a preflight from a disallowed origin (falls through, no ACAO)', async () => {
    const res = await raw('/', 'OPTIONS', {
      origin: 'https://evil.example.com',
      'access-control-request-method': 'POST',
    });
    // matchPreflight returned null -> the request fell through to the static
    // origin, which serves the URI regardless of method; the disallowed origin
    // gets no Access-Control-Allow-Origin.
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('does not short-circuit a preflight requesting a disallowed method (falls through)', async () => {
    const res = await raw('/', 'OPTIONS', {
      origin: 'http://127.0.0.1:5050',
      'access-control-request-method': 'DELETE', // policy allows GET only
    });
    // No canonical 204 preflight + no preflight-only Access-Control-Allow-Methods:
    // matchPreflight returned null (DELETE not allowed), so it fell through to the
    // static origin. The actual-response applier still echoes ACAO for the allowed
    // origin, but without Allow-Methods the browser preflight still fails.
    expect(res.status).not.toBe(204);
    expect(res.headers['access-control-allow-methods']).toBeUndefined();
  });
});

describe('startCloudFrontServer — ResponseHeadersPolicy security / custom / remove headers', () => {
  let policyServer: StartedCloudFrontServer;

  // Stands in for the origin's own headers: the policy is applied after it.
  const originHeadersFn = compileCloudFrontFunction(
    'OriginHeadersFn',
    "function handler(event){var r=event.response; r.headers['x-frame-options']={value:'SAMEORIGIN'}; r.headers['referrer-policy']={value:'origin'}; r.headers['x-powered-by']={value:'Express'}; r.headers['x-replaced']={value:'origin'}; return r;}",
    'cloudfront-js-2.0'
  );

  function policyDistribution(): ResolvedDistribution {
    const def: ResolvedBehavior = {
      targetOriginId: 'o1',
      viewerResponse: originHeadersFn,
      responseHeaders: {
        remove: ['x-powered-by', 'x-replaced'],
        skipped: [],
        set: [
          { name: 'strict-transport-security', value: 'max-age=63072000; includeSubDomains', override: true },
          { name: 'x-frame-options', value: 'DENY', override: true },
          { name: 'referrer-policy', value: 'no-referrer', override: false },
          { name: 'x-replaced', value: 'policy', override: false },
          { name: 'x-custom', value: 'hello', override: false },
          { name: 'bad header', value: 'x', override: true },
        ],
      },
    };
    return {
      logicalId: 'Dist',
      stackName: 'Stack',
      defaultRootObject: 'index.html',
      behaviors: [def],
      origins: new Map([['o1', { kind: 's3', originId: 'o1', localDirs: [dir] }]]),
      customErrorResponses: [],
    };
  }

  beforeAll(async () => {
    policyServer = await startCloudFrontServer({
      distribution: policyDistribution(),
      host: '127.0.0.1',
      port: 0,
    });
  });

  afterAll(async () => {
    await policyServer.close();
  });

  it('applies the policy over the origin headers, honoring Override and the remove list', async () => {
    const res = await fetch(`${policyServer.url}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get('strict-transport-security')).toBe('max-age=63072000; includeSubDomains');
    // Override: true replaces the origin's header.
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    // Override: false keeps the origin's header.
    expect(res.headers.get('referrer-policy')).toBe('origin');
    // Removed first, then added: the policy's value is sent even with Override: false.
    expect(res.headers.get('x-replaced')).toBe('policy');
    expect(res.headers.get('x-powered-by')).toBeNull();
    expect(res.headers.get('x-custom')).toBe('hello');
    // An invalid header is skipped without failing the response.
    expect(await res.text()).toBe('<h1>root</h1>');
  });
});

describe('startCloudFrontServer — ResponseHeadersPolicy CORS (credentials + expose + Vary append)', () => {
  let credsServer: StartedCloudFrontServer;

  // A viewer-response function that sets a Vary header, so the actual-response
  // CORS apply must APPEND `, Origin` to it rather than overwrite.
  const varyFn = compileCloudFrontFunction(
    'VaryFn',
    "function handler(event){var r=event.response; r.headers['vary']={value:'Accept-Encoding'}; return r;}",
    'cloudfront-js-2.0'
  );

  function credsDistribution(): ResolvedDistribution {
    const def: ResolvedBehavior = {
      targetOriginId: 'o1',
      viewerResponse: varyFn,
      cors: {
        AllowOrigins: ['*'],
        AllowMethods: ['GET'],
        AllowHeaders: [],
        ExposeHeaders: ['X-Trace-Id'],
        AllowCredentials: true,
      },
    };
    return {
      logicalId: 'Dist',
      stackName: 'Stack',
      defaultRootObject: 'index.html',
      behaviors: [def],
      origins: new Map([['o1', { kind: 's3', originId: 'o1', localDirs: [dir] }]]),
      customErrorResponses: [],
    };
  }

  function raw(
    headers: Record<string, string>
  ): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
    return new Promise((resolvePromise, rejectPromise) => {
      const u = new URL(`${credsServer.url}/`);
      const req = httpRequest(
        { hostname: u.hostname, port: u.port, path: '/', method: 'GET', headers, agent: false },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () =>
            resolvePromise({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks).toString('utf8'),
            })
          );
        }
      );
      req.on('error', rejectPromise);
      req.end();
    });
  }

  beforeAll(async () => {
    credsServer = await startCloudFrontServer({
      distribution: credsDistribution(),
      host: '127.0.0.1',
      port: 0,
    });
  });

  afterAll(async () => {
    await credsServer.close();
  });

  it('echoes Origin (not *) + Allow-Credentials + Expose-Headers, and appends Origin to an existing Vary', async () => {
    const res = await raw({ origin: 'https://app.example.com' });
    expect(res.status).toBe(200);
    // AllowCredentials:true -> echo the literal Origin, never `*`.
    expect(res.headers['access-control-allow-origin']).toBe('https://app.example.com');
    expect(res.headers['access-control-allow-credentials']).toBe('true');
    expect(res.headers['access-control-expose-headers']).toBe('X-Trace-Id');
    // The viewer-response function set `Vary: Accept-Encoding`; CORS appends
    // `, Origin` rather than overwriting it.
    expect(res.headers['vary']).toBe('Accept-Encoding, Origin');
  });
});

describe('matchBehavior', () => {
  const def: ResolvedBehavior = { targetOriginId: 'o' };
  const api: ResolvedBehavior = { pathPattern: '/api/*', targetOriginId: 'o' };

  it('prefers a matching path pattern over the default', () => {
    expect(matchBehavior([def, api], '/api/x')).toBe(api);
  });
  it('falls back to the default behavior when no pattern matches', () => {
    expect(matchBehavior([def, api], '/other')).toBe(def);
  });
  it('returns undefined when there is no default and nothing matches', () => {
    expect(matchBehavior([api], '/other')).toBeUndefined();
  });
});

describe('startCloudFrontServer — Lambda@Edge', () => {
  let edgeDir: string;
  let edgeServer: StartedCloudFrontServer;

  beforeAll(async () => {
    edgeDir = mkdtempSync(join(tmpdir(), 'cdkl-cf-edge-'));
    writeFileSync(join(edgeDir, 'index.html'), '<h1>origin</h1>');

    // viewer-request L@E: 401 unless the request carries x-auth; else continue.
    const authInvoke = async (event: Record<string, unknown>): Promise<unknown> => {
      const cf = (event as { Records: Array<{ cf: { request: { headers: Record<string, unknown> } } }> })
        .Records[0]!.cf;
      if (cf.request.headers['x-auth']) return cf.request;
      return {
        status: '401',
        statusDescription: 'Unauthorized',
        headers: { 'content-type': [{ key: 'Content-Type', value: 'text/plain' }] },
        body: 'denied',
      };
    };
    // origin-response L@E: stamp an x-edge header onto the response.
    const stampInvoke = async (event: Record<string, unknown>): Promise<unknown> => {
      const cf = (event as { Records: Array<{ cf: { response: { headers: Record<string, unknown> } } }> })
        .Records[0]!.cf;
      const headers = cf.response.headers;
      headers['x-edge'] = [{ key: 'X-Edge', value: 'stamped' }];
      return { ...cf.response, headers };
    };

    const behavior: ResolvedBehavior = {
      targetOriginId: 'o1',
      lambdaEdge: {
        viewerRequest: { functionLogicalId: 'AuthFn', includeBody: false },
        originResponse: { functionLogicalId: 'StampFn', includeBody: false },
      },
    };
    const dist: ResolvedDistribution = {
      logicalId: 'EdgeDist',
      stackName: 'Stack',
      defaultRootObject: 'index.html',
      behaviors: [behavior],
      origins: new Map([['o1', { kind: 's3', originId: 'o1', localDirs: [edgeDir] }]]),
      customErrorResponses: [],
    };
    edgeServer = await startCloudFrontServer({
      distribution: dist,
      host: '127.0.0.1',
      port: 0,
      edgeInvokers: new Map([
        ['AuthFn', authInvoke],
        ['StampFn', stampInvoke],
      ]),
    });
  });

  afterAll(async () => {
    await edgeServer.close();
    rmSync(edgeDir, { recursive: true, force: true });
  });

  it('viewer-request Lambda@Edge short-circuits with a generated response', async () => {
    const res = await fetch(`${edgeServer.url}/`);
    expect(res.status).toBe(401);
    expect(await res.text()).toBe('denied');
  });

  it('continues to the origin when the request passes the edge auth, with origin-response stamp', async () => {
    const res = await fetch(`${edgeServer.url}/`, { headers: { 'x-auth': 'yes' } });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('origin');
    expect(res.headers.get('x-edge')).toBe('stamped');
  });

  // Start a one-off server for a specific behavior + invoker map, reusing edgeDir.
  async function startEdge(
    behavior: ResolvedBehavior,
    invokers: Array<[string, (e: Record<string, unknown>) => Promise<unknown>]>
  ): Promise<StartedCloudFrontServer> {
    return startCloudFrontServer({
      distribution: {
        logicalId: 'D',
        stackName: 'S',
        defaultRootObject: 'index.html',
        behaviors: [behavior],
        origins: new Map([['o1', { kind: 's3', originId: 'o1', localDirs: [edgeDir] }]]),
        customErrorResponses: [],
      },
      host: '127.0.0.1',
      port: 0,
      edgeInvokers: new Map(invokers),
    });
  }

  it('origin-request Lambda@Edge rewrites the request URI before the origin fetch', async () => {
    const rewrite = async (event: Record<string, unknown>): Promise<unknown> => {
      const req = (event as { Records: Array<{ cf: { request: { uri: string } } }> }).Records[0]!.cf
        .request;
      return { ...req, uri: '/' };
    };
    const s = await startEdge(
      {
        targetOriginId: 'o1',
        lambdaEdge: { originRequest: { functionLogicalId: 'R', includeBody: false } },
      },
      [['R', rewrite]]
    );
    const res = await fetch(`${s.url}/whatever`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('origin');
    await s.close();
  });

  it('skips an edge stage (serving the origin) when its function was not booted', async () => {
    const s = await startEdge(
      {
        targetOriginId: 'o1',
        lambdaEdge: { viewerRequest: { functionLogicalId: 'Ghost', includeBody: false } },
      },
      []
    );
    const res = await fetch(`${s.url}/`);
    expect(res.status).toBe(200); // skipped, NOT a 502
    expect(await res.text()).toContain('origin');
    await s.close();
  });

  it('surfaces the request body to an includeBody origin-request function', async () => {
    const echoLen = async (event: Record<string, unknown>): Promise<unknown> => {
      const req = (event as { Records: Array<{ cf: { request: { body?: { data: string } } } }> })
        .Records[0]!.cf.request;
      const decoded = Buffer.from(req.body?.data ?? '', 'base64').toString();
      return {
        status: '200',
        statusDescription: 'OK',
        headers: { 'content-type': [{ key: 'Content-Type', value: 'text/plain' }] },
        body: `got:${decoded}`,
      };
    };
    const s = await startEdge(
      {
        targetOriginId: 'o1',
        lambdaEdge: { originRequest: { functionLogicalId: 'B', includeBody: true } },
      },
      [['B', echoLen]]
    );
    const res = await fetch(`${s.url}/api`, { method: 'POST', body: 'hello' });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('got:hello');
    await s.close();
  });

  it('runs BOTH a CloudFront-Function and a Lambda@Edge viewer-response (not mutually exclusive)', async () => {
    const stamp = async (event: Record<string, unknown>): Promise<unknown> => {
      const cf = (event as { Records: Array<{ cf: { response: { headers: Record<string, unknown> } } }> })
        .Records[0]!.cf;
      cf.response.headers['x-edge-vr'] = [{ key: 'X-Edge-Vr', value: '1' }];
      return cf.response;
    };
    const s = await startEdge(
      {
        targetOriginId: 'o1',
        viewerResponse: headerFn,
        lambdaEdge: { viewerResponse: { functionLogicalId: 'V', includeBody: false } },
      },
      [['V', stamp]]
    );
    const res = await fetch(`${s.url}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-cdkl')).toBe('1'); // CloudFront Function ran
    expect(res.headers.get('x-edge-vr')).toBe('1'); // Lambda@Edge ran too
    await s.close();
  });
});

describe('startCloudFrontServer — deployed-S3 origin (issue #405)', () => {
  it('dispatches an s3-deployed origin to its S3 reader and serves the fetched bytes', async () => {
    const reader = createS3OriginReader('deployed-bucket', {
      fetchObject: async (key) =>
        key === 'index.html'
          ? { kind: 'found', body: Buffer.from('<h1>from-s3</h1>') }
          : { kind: 'not-found' },
    });
    const s = await startCloudFrontServer({
      distribution: {
        logicalId: 'Dist',
        stackName: 'Stack',
        defaultRootObject: 'index.html',
        behaviors: [{ targetOriginId: 'o1' }],
        origins: new Map([
          ['o1', { kind: 's3-deployed', originId: 'o1', bucketName: 'deployed-bucket' }],
        ]),
        customErrorResponses: [],
      },
      host: '127.0.0.1',
      port: 0,
      s3OriginReaders: new Map([['o1', reader]]),
    });
    const res = await fetch(`${s.url}/`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('from-s3');
    await s.close();
  });

  it('returns 502 when an s3-deployed origin has no booted reader', async () => {
    const s = await startCloudFrontServer({
      distribution: {
        logicalId: 'Dist',
        stackName: 'Stack',
        behaviors: [{ targetOriginId: 'o1' }],
        origins: new Map([
          ['o1', { kind: 's3-deployed', originId: 'o1', bucketName: 'deployed-bucket' }],
        ]),
        customErrorResponses: [],
      },
      host: '127.0.0.1',
      port: 0,
    });
    const res = await fetch(`${s.url}/`);
    expect(res.status).toBe(502);
    await s.close();
  });
});

// go-to-k/cdk-local#745: an origin whose directories the asset manifest named
// (`fromAssembly`) must not serve a symlinked file that leads outside them.
describe('startCloudFrontServer — manifest-named origin symlinks (#745)', () => {
  it('does not serve a symlink out of a fromAssembly origin directory', async () => {
    const origin = mkdtempSync(join(tmpdir(), 'cdkl-cf-srv-link-'));
    const outside = mkdtempSync(join(tmpdir(), 'cdkl-cf-srv-victim-'));
    writeFileSync(join(outside, 'secret.txt'), 'SECRET');
    symlinkSync(join(outside, 'secret.txt'), join(origin, 'leak.txt'));
    const srv = await startCloudFrontServer({
      distribution: {
        logicalId: 'Dist',
        stackName: 'Stack',
        behaviors: [{ targetOriginId: 'o1' }],
        origins: new Map([
          ['o1', { kind: 's3', originId: 'o1', localDirs: [origin], fromAssembly: true }],
        ]),
        customErrorResponses: [],
      },
      host: '127.0.0.1',
      port: 0,
    });
    try {
      const res = await fetch(`${srv.url}/leak.txt`);
      expect(await res.text()).not.toContain('SECRET');
    } finally {
      await srv.close();
      rmSync(origin, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('startCloudFrontServer — hidden entries under an accepted absolute origin (#757)', () => {
  it('passes hideDotfilesIn through, so /.env is not served', async () => {
    const origin = mkdtempSync(join(tmpdir(), 'cdkl-cf-srv-hidden-'));
    writeFileSync(join(origin, '.env'), 'SECRET');
    const srv = await startCloudFrontServer({
      distribution: {
        logicalId: 'Dist',
        stackName: 'Stack',
        behaviors: [{ targetOriginId: 'o1' }],
        origins: new Map([
          [
            'o1',
            { kind: 's3', originId: 'o1', localDirs: [origin], fromAssembly: true, hideDotfilesIn: [origin] },
          ],
        ]),
        customErrorResponses: [],
      },
      host: '127.0.0.1',
      port: 0,
    });
    try {
      const res = await fetch(`${srv.url}/.env`);
      expect(await res.text()).not.toContain('SECRET');
    } finally {
      await srv.close();
      rmSync(origin, { recursive: true, force: true });
    }
  });
});

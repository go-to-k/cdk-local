import { describe, expect, it, vi, beforeEach } from 'vite-plus/test';
import { http } from '../../helpers/agentless-http.js';

const { dispatchSpy, verifyJwtAuthorizerSpy } = vi.hoisted(() => ({
  dispatchSpy: vi.fn(),
  verifyJwtAuthorizerSpy: vi.fn(),
}));

vi.mock('../../../src/local/httpv2-service-integration.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/local/httpv2-service-integration.js')>(
    '../../../src/local/httpv2-service-integration.js'
  );
  return {
    ...actual,
    dispatchServiceIntegration: dispatchSpy,
  };
});

vi.mock('../../../src/local/rie-client.js', () => ({
  invokeRie: vi.fn(),
  invokeRieStreaming: vi.fn(),
}));

vi.mock('../../../src/local/cognito-jwt.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/local/cognito-jwt.js')>(
    '../../../src/local/cognito-jwt.js'
  );
  return {
    ...actual,
    verifyJwtAuthorizer: verifyJwtAuthorizerSpy,
  };
});

import { startApiServer } from '../../../src/local/http-server.js';
import type { RouteWithAuth } from '../../../src/local/authorizer-resolver.js';
import type { ContainerPool } from '../../../src/local/container-pool.js';
import { createAuthorizerCache } from '../../../src/local/authorizer-cache.js';
import { createJwksCache } from '../../../src/local/cognito-jwt.js';
import * as rieClient from '../../../src/local/rie-client.js';

const invokeRieMock = rieClient.invokeRie as unknown as ReturnType<typeof vi.fn>;

function makePool(): ContainerPool {
  const acquire = vi.fn(async () => ({
    containerId: 'c1',
    containerHost: '127.0.0.1',
    hostPort: 1234,
    logicalId: 'AuthFn',
    release: vi.fn(),
  }));
  const release = vi.fn();
  return {
    acquire,
    release,
    dispose: vi.fn(async () => undefined),
  } as unknown as ContainerPool;
}

function makeServiceRoute(): RouteWithAuth {
  return {
    route: {
      method: 'POST',
      pathPattern: '/protected-sqs',
      lambdaLogicalId: '',
      source: 'http-api',
      apiVersion: 'v2',
      stage: '$default',
      declaredAt: 'S/Route-ProtectedSqs',
      serviceIntegration: {
        subtype: 'SQS-SendMessage',
        requestParameters: {
          QueueUrl: 'https://sqs.us-east-1.amazonaws.com/123456789012/queue',
          MessageBody: '$request.body',
        },
      },
    },
    authorizer: {
      kind: 'lambda-request',
      logicalId: 'ReqAuth',
      lambdaLogicalId: 'AuthFn',
      identitySources: [{ kind: 'header', name: 'authorization' }],
      resultTtlSeconds: 0,
      apiVersion: 'v2',
      declaredAt: 'S/Route-ProtectedSqs',
    },
  };
}

function makeJwtServiceRoute(): RouteWithAuth {
  return {
    route: {
      method: 'POST',
      pathPattern: '/protected-sqs',
      lambdaLogicalId: '',
      source: 'http-api',
      apiVersion: 'v2',
      stage: '$default',
      declaredAt: 'S/Route-ProtectedSqs',
      serviceIntegration: {
        subtype: 'SQS-SendMessage',
        requestParameters: {
          QueueUrl: 'https://sqs.us-east-1.amazonaws.com/123456789012/queue',
          MessageBody: '$request.body',
        },
      },
    },
    authorizer: {
      kind: 'jwt',
      logicalId: 'JwtAuth',
      issuer: 'https://issuer.example.com',
      audience: ['my-client-id'],
      declaredAt: 'S/Route-ProtectedSqs',
    },
  };
}

describe('PR #515 item 8: service-integration route + authorizer-deny → SDK never fires', () => {
  beforeEach(() => {
    invokeRieMock.mockReset();
    dispatchSpy.mockReset();
    verifyJwtAuthorizerSpy.mockReset();
  });

  it('Lambda REQUEST authorizer denies → HTTP 401 + dispatchServiceIntegration NOT called', async () => {
    invokeRieMock.mockImplementation(async (_h, _p, event) => {
      const isAuthorizer = (event as { type?: string }).type === 'REQUEST';
      if (isAuthorizer) {
        return {
          raw: '',
          payload: { isAuthorized: false },
        };
      }
      throw new Error('handler must never be invoked on deny');
    });

    const route = makeServiceRoute();
    const cache = createAuthorizerCache();
    const server = await startApiServer({
      state: { routes: [route], pool: makePool(), corsConfigByApiId: new Map() },
      rieTimeoutMs: 1000,
      host: '127.0.0.1',
      port: 0,
      authorizerCache: cache,
      defaultRegion: 'us-east-1',
    });

    try {
      const url = `http://${server.host}:${server.port}/protected-sqs`;
      const resp = await http(url, {
        method: 'POST',
        body: 'message-body',
        headers: { authorization: 'Bearer wrong-token', 'content-type': 'text/plain' },
      });
      expect(resp.status).toBe(401);
      expect(dispatchSpy).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  it('Lambda REQUEST authorizer missing identity → 401 + dispatch never invoked', async () => {
    invokeRieMock.mockImplementation(async (_h, _p, _event) => {
      throw new Error('authorizer Lambda must not run on missing-identity');
    });

    const route = makeServiceRoute();
    const cache = createAuthorizerCache();
    const server = await startApiServer({
      state: { routes: [route], pool: makePool(), corsConfigByApiId: new Map() },
      rieTimeoutMs: 1000,
      host: '127.0.0.1',
      port: 0,
      authorizerCache: cache,
      defaultRegion: 'us-east-1',
    });

    try {
      const url = `http://${server.host}:${server.port}/protected-sqs`;
      const resp = await http(url, {
        method: 'POST',
        body: 'message-body',
        headers: { 'content-type': 'text/plain' },
      });
      expect(resp.status).toBe(401);
      expect(dispatchSpy).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  it('Lambda REQUEST authorizer throws → 401 + dispatch never invoked', async () => {
    invokeRieMock.mockImplementation(async (_h, _p, event) => {
      const isAuthorizer = (event as { type?: string }).type === 'REQUEST';
      if (isAuthorizer) {
        throw new Error('authorizer Lambda crashed');
      }
      throw new Error('handler must never be invoked');
    });

    const route = makeServiceRoute();
    const cache = createAuthorizerCache();
    const server = await startApiServer({
      state: { routes: [route], pool: makePool(), corsConfigByApiId: new Map() },
      rieTimeoutMs: 1000,
      host: '127.0.0.1',
      port: 0,
      authorizerCache: cache,
      defaultRegion: 'us-east-1',
    });

    try {
      const url = `http://${server.host}:${server.port}/protected-sqs`;
      const resp = await http(url, {
        method: 'POST',
        body: 'message-body',
        headers: { authorization: 'Bearer xyz', 'content-type': 'text/plain' },
      });
      expect(resp.status).toBe(401);
      expect(dispatchSpy).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  it('JWT authorizer rejects forged signature → 401 + dispatch never invoked', async () => {
    verifyJwtAuthorizerSpy.mockResolvedValue({
      allow: false,
      identityHash: undefined,
      ttlSeconds: 0,
    });

    const route = makeJwtServiceRoute();
    const cache = createAuthorizerCache();
    const jwksCache = createJwksCache();
    const server = await startApiServer({
      state: { routes: [route], pool: makePool(), corsConfigByApiId: new Map() },
      rieTimeoutMs: 1000,
      host: '127.0.0.1',
      port: 0,
      authorizerCache: cache,
      jwksCache,
      defaultRegion: 'us-east-1',
    });

    try {
      const url = `http://${server.host}:${server.port}/protected-sqs`;
      const forgedJwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjMifQ.bogus';
      const resp = await http(url, {
        method: 'POST',
        body: 'message-body',
        headers: { authorization: `Bearer ${forgedJwt}`, 'content-type': 'text/plain' },
      });
      expect(resp.status).toBe(401);
      expect(dispatchSpy).not.toHaveBeenCalled();
      expect(verifyJwtAuthorizerSpy).toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });
});

import { describe, expect, it } from 'vite-plus/test';
import { withDeployedApiIds, type StackStateBundle } from '../../../src/cli/commands/local-start-api.js';
import type { RouteWithAuth } from '../../../src/local/authorizer-resolver.js';

const route = (kind: string, apiLogicalId = 'Api'): RouteWithAuth =>
  ({
    route: {
      method: 'GET',
      pathPattern: '/x',
      lambdaLogicalId: 'Fn',
      source: 'rest-v1',
      apiVersion: 'v1',
      stage: 'prod',
      apiStackName: 'S',
      apiLogicalId,
      declaredAt: 'S/M',
    },
    authorizer: { kind, logicalId: 'A' },
  }) as unknown as RouteWithAuth;

const state = new Map<string, StackStateBundle>([
  ['S', { state: { resources: { Api: { physicalId: 'a1b2c3' } } } } as unknown as StackStateBundle],
]);

describe('withDeployedApiIds', () => {
  it('carries the deployed API id onto Lambda-authorized routes', () => {
    const [token, request] = withDeployedApiIds([route('lambda-token'), route('lambda-request')], state);
    expect(token!.route.deployedApiId).toBe('a1b2c3');
    expect(request!.route.deployedApiId).toBe('a1b2c3');
  });
  it('leaves other routes, and routes whose API is not in state, alone', () => {
    const [jwt, missing] = withDeployedApiIds([route('jwt'), route('lambda-token', 'Other')], state);
    expect(jwt!.route.deployedApiId).toBeUndefined();
    expect(missing!.route.deployedApiId).toBeUndefined();
    expect(withDeployedApiIds([route('lambda-token')], new Map())[0]!.route.deployedApiId).toBeUndefined();
  });
});

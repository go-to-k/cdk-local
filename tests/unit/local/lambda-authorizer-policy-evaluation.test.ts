import { describe, expect, it, vi } from 'vite-plus/test';
import { getLogger } from '../../../src/utils/logger.js';
import {
  actionMatches,
  policyHasCondition,
  warnPolicyConditionOnce,
  computeRequestIdentityHash,
  evaluateCachedLambdaPolicy,
  invokeRequestAuthorizer,
  parseLambdaAuthorizerResponse,
} from '../../../src/local/lambda-authorizer.js';
import type { LambdaRequestAuthorizer } from '../../../src/local/authorizer-resolver.js';

vi.mock('../../../src/local/rie-client.js', () => ({ invokeRie: vi.fn() }));
import * as rieClient from '../../../src/local/rie-client.js';
const invokeRieMock = rieClient.invokeRie as unknown as ReturnType<typeof vi.fn>;

const BASE = 'arn:aws:execute-api:local:123456789012:local';
const DELETE_ADMIN = `${BASE}/prod/DELETE/admin`;
const GET_ITEMS = `${BASE}/prod/GET/items/42`;
const INVOKE = 'execute-api:Invoke';

type Stmt = Record<string, unknown>;
const allow = (Resource: unknown, Action: unknown = INVOKE): Stmt => ({
  Effect: 'Allow',
  Action,
  Resource,
});
const deny = (Resource: unknown, Action: unknown = INVOKE): Stmt => ({
  Effect: 'Deny',
  Action,
  Resource,
});

// [name, statements, methodArn, expected]
const CASES: ReadonlyArray<[string, Stmt[], string, boolean]> = [
  ['explicit Deny wins over a wildcard Allow', [allow(`${BASE}/prod/*/*`), deny(DELETE_ADMIN)], DELETE_ADMIN, false],
  ['the same policy still allows other routes', [allow(`${BASE}/prod/*/*`), deny(DELETE_ADMIN)], GET_ITEMS, true],
  ['Deny listed first still wins', [deny(DELETE_ADMIN), allow('*')], DELETE_ADMIN, false],
  ['a wildcard Deny covers nested paths', [allow('*'), deny(`${BASE}/prod/*`)], GET_ITEMS, false],
  ['a Deny for another action does not apply', [allow('*'), deny('*', 'execute-api:InvalidateCache')], GET_ITEMS, true],
  ['an Allow for another action does not authorize', [allow('*', 'execute-api:InvalidateCache')], GET_ITEMS, false],
  ['an Allow for another service does not authorize', [allow('*', 's3:GetObject')], GET_ITEMS, false],
  ['execute-api:* authorizes', [allow('*', 'execute-api:*')], GET_ITEMS, true],
  ['a bare * action authorizes', [allow('*', '*')], GET_ITEMS, true],
  ['action names compare case-insensitively', [allow('*', 'EXECUTE-API:invoke')], GET_ITEMS, true],
  ['an action list containing Invoke authorizes', [allow('*', ['s3:GetObject', INVOKE])], GET_ITEMS, true],
  ['an action wildcard matching Invoke authorizes', [allow('*', 'execute-api:Inv*')], GET_ITEMS, true],
  ['a statement without Action never applies', [{ Effect: 'Allow', Resource: '*' }], GET_ITEMS, false],
  ['a Deny without Action makes the policy malformed, so it denies', [allow('*'), { Effect: 'Deny', Resource: '*' }], GET_ITEMS, false],
  ['NotAction excluding Invoke does not authorize', [{ Effect: 'Allow', NotAction: INVOKE, Resource: '*' }], GET_ITEMS, false],
  ['NotAction excluding another action authorizes', [{ Effect: 'Allow', NotAction: 's3:*', Resource: '*' }], GET_ITEMS, true],
  ['NotResource Deny excluding the route does not apply', [allow('*'), { Effect: 'Deny', Action: INVOKE, NotResource: GET_ITEMS }], GET_ITEMS, true],
  ['NotResource Deny covering the route applies', [allow('*'), { Effect: 'Deny', Action: INVOKE, NotResource: DELETE_ADMIN }], GET_ITEMS, false],
  ['a statement with both Action and NotAction never applies', [{ Effect: 'Allow', Action: INVOKE, NotAction: 's3:*', Resource: '*' }], GET_ITEMS, false],
  ['a statement without Resource never applies', [{ Effect: 'Allow', Action: INVOKE }], GET_ITEMS, false],
  ['a lowercase effect is not an Allow', [{ Effect: 'allow', Action: INVOKE, Resource: '*' }], GET_ITEMS, false],
  ['a lowercase deny effect makes the policy malformed, so it denies', [allow('*'), { Effect: 'deny', Action: INVOKE, Resource: '*' }], GET_ITEMS, false],
  ['a malformed Deny listed after an Allow still denies', [allow('*'), deny(['*', 7])], GET_ITEMS, false],
  ['a non-object statement next to an Allow denies', [allow('*'), 'junk' as unknown as Stmt], GET_ITEMS, false],
  ['an empty Action list never authorizes', [allow('*', [])], GET_ITEMS, false],
  ['a non-string Resource entry never matches', [allow([42])], GET_ITEMS, false],
  ['no statements is an implicit deny', [], GET_ITEMS, false],
  ['an Allow carrying a Condition never grants', [{ ...allow('*'), Condition: { StringEquals: { 'aws:SourceIp': '10.0.0.1' } } }], GET_ITEMS, false],
  ['an Allow carrying a Condition next to a plain Allow: the plain one grants', [{ ...allow('*'), Condition: { StringEquals: { 'aws:SourceIp': '10.0.0.1' } } }, allow('*')], GET_ITEMS, true],
  ['a Deny carrying a Condition always denies', [allow('*'), { ...deny('*'), Condition: { StringEquals: { 'aws:SourceIp': '10.0.0.1' } } }], GET_ITEMS, false],
  ['a Deny carrying a Condition still needs its Resource to match', [allow('*'), { ...deny(DELETE_ADMIN), Condition: { StringEquals: { 'aws:SourceIp': '10.0.0.1' } } }], GET_ITEMS, true],
  ['a short ARN pattern in an Allow never grants', [allow('arn:aws:execute-api:*')], GET_ITEMS, false],
  ['a short ARN pattern in a Deny denies', [allow('*'), deny('arn:aws:execute-api:*')], GET_ITEMS, false],
  ['a pattern not starting with arn: never grants', [allow('aws:execute-api:local:123456789012:local/*/*/*:x')], GET_ITEMS, false],
  ['a Deny naming the deployed region, account and api id still applies', [allow('*'), deny('arn:aws:execute-api:us-east-1:111122223333:a1b2c3/prod/GET/*')], GET_ITEMS, false],
  ['a Deny naming another partition still applies', [allow('*'), deny('arn:aws-cn:execute-api:cn-north-1:111122223333:a1b2c3/prod/GET/*')], GET_ITEMS, false],
  ['a Deny naming the deployed ids still needs its stage / method / path to match', [allow('*'), deny('arn:aws:execute-api:us-east-1:111122223333:a1b2c3/prod/DELETE/*')], GET_ITEMS, true],
  ['an Allow naming the deployed ids does not grant locally', [allow('arn:aws:execute-api:us-east-1:111122223333:a1b2c3/prod/GET/*')], GET_ITEMS, false],
  ['an Allow whose NotResource names the deployed ids excludes the route', [{ Effect: 'Allow', Action: INVOKE, NotResource: 'arn:aws:execute-api:us-east-1:111122223333:a1b2c3/prod/GET/*' }], GET_ITEMS, false],
  ['a Deny NotResource naming a specific api id fails closed while the deployed id is unknown', [allow('*'), { Effect: 'Deny', Action: INVOKE, NotResource: 'arn:aws:execute-api:us-east-1:111122223333:a1b2c3/prod/GET/*' }], GET_ITEMS, false],
  ['a Deny NotResource with a partial-wildcard api id fails closed while the id is unknown', [allow('*'), { Effect: 'Deny', Action: INVOKE, NotResource: 'arn:aws:execute-api:us-east-1:111122223333:apiA*/prod/GET/*' }], GET_ITEMS, false],
  ['a Deny NotResource with a wildcard api id still excludes the route it names', [allow('*'), { Effect: 'Deny', Action: INVOKE, NotResource: 'arn:aws:execute-api:us-east-1:111122223333:*/prod/GET/*' }], GET_ITEMS, true],
  ['a Deny on a whole-API wildcard ARN denies', [allow('*'), deny('arn:aws:execute-api:*:*:*')], GET_ITEMS, false],
  ['a Deny on every API of a deployed account denies', [allow('*'), deny('arn:aws:execute-api:us-east-1:111122223333:*')], GET_ITEMS, false],
  ['a Deny whose NotResource is every API of an account never applies', [allow('*'), { Effect: 'Deny', Action: INVOKE, NotResource: 'arn:aws:execute-api:us-east-1:111122223333:*' }], GET_ITEMS, true],
  ['a Deny on a deployed api-id prefix wildcard denies', [allow('*'), deny('arn:aws:execute-api:us-east-1:111122223333:a1b2*')], GET_ITEMS, false],
  ['a Deny on a slash-free pattern with an inner wildcard denies', [allow('*'), deny('arn:aws:execute-api:us-east-1:111122223333:a1*b')], GET_ITEMS, false],
  ['a Deny on a deployed api id with no path is not a route match', [allow('*'), deny('arn:aws:execute-api:us-east-1:111122223333:a1b2c3')], GET_ITEMS, true],
  ['an Allow whose NotResource is a whole-API wildcard does not grant', [{ Effect: 'Allow', Action: INVOKE, NotResource: 'arn:aws:execute-api:*:*:*' }], GET_ITEMS, false],
  ['an Allow on a whole-API wildcard ARN grants', [allow('arn:aws:execute-api:*:*:*')], GET_ITEMS, true],
  ['a Deny NotResource on deployed ids is not fooled by a path that embeds the stage', [allow('*'), { Effect: 'Deny', Action: INVOKE, NotResource: 'arn:aws:execute-api:us-east-1:111122223333:a1b2c3/prod/GET/items/*' }], `${BASE}/dev/GET/x/prod/GET/items/1`, false],
  ['a Deny Resource on deployed ids does not match a path that only embeds it', [allow('*'), deny('arn:aws:execute-api:us-east-1:111122223333:a1b2c3/prod/DELETE/admin')], `${BASE}/dev/GET/x/prod/DELETE/admin`, true],
  ['a Deny whose NotResource names the deployed ids still denies other routes', [allow('*'), { Effect: 'Deny', Action: INVOKE, NotResource: 'arn:aws:execute-api:us-east-1:111122223333:a1b2c3/prod/GET/*' }], DELETE_ADMIN, false],
  ['a full six-segment wildcard ARN grants', [allow('arn:*:*:*:*:*')], GET_ITEMS, true],
  ['a malformed NotResource in an Allow never grants', [{ Effect: 'Allow', Action: INVOKE, NotResource: 'arn:x' }], GET_ITEMS, false],
  ['a malformed NotResource in a Deny denies', [allow('*'), { Effect: 'Deny', Action: INVOKE, NotResource: 'arn:x' }], GET_ITEMS, false],
  ['an action without a service prefix in an Allow never grants', [allow('*', 'Invoke')], GET_ITEMS, false],
  ['an action without a service prefix in a Deny denies', [allow('*'), deny('*', 'Invoke')], GET_ITEMS, false],
];

describe('Lambda authorizer policy evaluation (explicit deny > allow > implicit deny)', () => {
  it.each(CASES)('%s — fresh response', (_name, Statement, methodArn, expected) => {
    const result = parseLambdaAuthorizerResponse(
      { principalId: 'u', policyDocument: { Version: '2012-10-17', Statement } },
      methodArn,
      'h'
    );
    expect(result.allow).toBe(expected);
  });

  // A cache hit re-evaluates the stored policy; it must reach the same verdict as the fresh path.
  it.each(CASES)('%s — cached policy', (_name, Statement, methodArn, expected) => {
    const fresh = parseLambdaAuthorizerResponse(
      { principalId: 'u', policyDocument: { Statement } },
      `${BASE}/prod/GET/other`,
      'h'
    );
    expect(evaluateCachedLambdaPolicy(fresh, methodArn).allow).toBe(expected);
  });
});

describe('actionMatches', () => {
  it('matches wildcards and ignores case', () => {
    expect(actionMatches('execute-api:*', INVOKE)).toBe(true);
    expect(actionMatches('execute-api:invoke', INVOKE)).toBe(true);
    expect(actionMatches('execute-api:Invoke?', INVOKE)).toBe(false);
    expect(actionMatches('execute-api:ManageConnections', INVOKE)).toBe(false);
  });
});

describe('REQUEST authorizer identity sources', () => {
  const request = {
    method: 'GET',
    headers: { authorization: 'tok', 'x-tenant': 'acme' } as Record<string, string>,
    queryStringParameters: { q: 'v' } as Record<string, string>,
    pathParameters: {},
    sourceIp: '10.0.0.1',
    matchedPath: '/items',
    stage: 'prod',
  };
  const auth = (
    apiVersion: 'v1' | 'v2',
    identitySources: LambdaRequestAuthorizer['identitySources']
  ): LambdaRequestAuthorizer => ({
    kind: 'lambda-request',
    logicalId: 'A',
    lambdaLogicalId: 'F',
    identitySources,
    resultTtlSeconds: apiVersion === 'v1' ? 300 : 0,
    apiVersion,
    declaredAt: 'S/M',
  });

  for (const v of ['v1', 'v2'] as const) {
    it(`${v}: one missing source out of several is missing`, () => {
      const a = auth(v, [
        { kind: 'header', name: 'authorization' },
        { kind: 'header', name: 'x-absent' },
      ]);
      expect(computeRequestIdentityHash(a, request).missing).toBe(true);
    });

    it(`${v}: an empty source is missing`, () => {
      const a = auth(v, [
        { kind: 'header', name: 'authorization' },
        { kind: 'query', name: 'q' },
      ]);
      const out = computeRequestIdentityHash(a, {
        ...request,
        queryStringParameters: { q: '' },
      });
      expect(out.missing).toBe(true);
    });

    it(`${v}: every source present is not missing`, () => {
      const a = auth(v, [
        { kind: 'header', name: 'authorization' },
        { kind: 'header', name: 'x-tenant' },
        { kind: 'query', name: 'q' },
      ]);
      expect(computeRequestIdentityHash(a, request).missing).toBe(false);
    });

    it(`${v}: no configured sources is never missing`, () => {
      expect(computeRequestIdentityHash(auth(v, []), request).missing).toBe(false);
    });

    it(`${v}: a stage variable source reads the route's stage variables`, () => {
      const a = auth(v, [{ kind: 'stage-variable', name: 'env' }]);
      expect(computeRequestIdentityHash(a, request).missing).toBe(true);
      const out = computeRequestIdentityHash(a, { ...request, stageVariables: { env: 'dev' } });
      expect(out.missing).toBe(false);
      expect(out.identityHash).toBe('dev');
    });

    it(`${v}: a context source is never missing`, () => {
      const a = auth(v, [{ kind: 'context', name: 'requestId' }]);
      expect(computeRequestIdentityHash(a, request).missing).toBe(false);
      const ip = computeRequestIdentityHash(auth(v, [{ kind: 'context', name: 'identity.sourceIp' }]), request);
      expect(ip.identityHash).toBe('10.0.0.1');
    });

    it(`${v}: a missing source denies without invoking the authorizer`, async () => {
      invokeRieMock.mockClear();
      const acquire = vi.fn();
      const result = await invokeRequestAuthorizer(
        auth(v, [
          { kind: 'header', name: 'authorization' },
          { kind: 'header', name: 'x-absent' },
        ]),
        request,
        {
          pool: { acquire, release: vi.fn() } as never,
          rieTimeoutMs: 1000,
          methodArn: GET_ITEMS,
          mockAccountId: '123456789012',
          mockApiId: 'local',
        }
      );
      expect(result.allow).toBe(false);
      expect(acquire).not.toHaveBeenCalled();
      expect(invokeRieMock).not.toHaveBeenCalled();
    });
  }

  it('v1 with result caching off: a missing source does not short-circuit', () => {
    const a = { ...auth('v1', [{ kind: 'header', name: 'x-absent' }]), resultTtlSeconds: 0 };
    expect(computeRequestIdentityHash(a, request).missing).toBe(false);
  });

  it('v2 with result caching off: a missing source still answers 401', () => {
    const a = auth('v2', [{ kind: 'header', name: 'x-absent' }]);
    expect(a.resultTtlSeconds).toBe(0);
    expect(computeRequestIdentityHash(a, request).missing).toBe(true);
  });

  it('v2 $context sources resolve the HTTP API names', () => {
    const a = auth('v2', [
      { kind: 'context', name: 'http.sourceIp' },
      { kind: 'context', name: 'routeKey' },
    ]);
    expect(computeRequestIdentityHash(a, request).identityHash).toBe('10.0.0.1\u0000GET /items');
  });

  it('v2: the event carries the identity source values', async () => {
    invokeRieMock.mockReset();
    invokeRieMock.mockResolvedValueOnce({ raw: '', payload: { isAuthorized: true } });
    await invokeRequestAuthorizer(
      auth('v2', [
        { kind: 'header', name: 'authorization' },
        { kind: 'query', name: 'q' },
      ]),
      request,
      {
        pool: {
          acquire: vi.fn(async () => ({ containerHost: '127.0.0.1', hostPort: 1 })),
          release: vi.fn(),
        } as never,
        rieTimeoutMs: 1000,
        methodArn: GET_ITEMS,
        mockAccountId: '123456789012',
        mockApiId: 'local',
      }
    );
    expect(invokeRieMock.mock.calls[0]![2]).toMatchObject({ identitySource: ['tok', 'v'] });
  });
});

describe('REQUEST authorizer cache key with an unresolvable context source', () => {
  const req = {
    method: 'GET',
    headers: { authorization: 'tok' } as Record<string, string>,
    queryStringParameters: {} as Record<string, string>,
    pathParameters: {},
    sourceIp: '10.0.0.1',
    matchedPath: '/items',
    stage: 'prod',
  };
  const auth = (
    identitySources: LambdaRequestAuthorizer['identitySources']
  ): LambdaRequestAuthorizer => ({
    kind: 'lambda-request',
    logicalId: 'A',
    lambdaLogicalId: 'F',
    identitySources,
    resultTtlSeconds: 300,
    apiVersion: 'v1',
    declaredAt: 'S/M',
  });

  it('is uncacheable, so one caller never reuses a decision made for another caller', () => {
    const out = computeRequestIdentityHash(auth([{ kind: 'context', name: 'requestId' }]), req);
    expect(out).toEqual({ identityHash: undefined, missing: false });
  });

  it('stays cacheable when every context source resolves', () => {
    const out = computeRequestIdentityHash(
      auth([{ kind: 'context', name: 'identity.sourceIp' }]),
      req
    );
    expect(out.identityHash).toBe('10.0.0.1');
  });
});

describe('warnPolicyConditionOnce', () => {
  it('warns once per authorizer, naming it, only for a policy with a Condition', () => {
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
    const withCondition = { Statement: [{ ...allow('*'), Condition: { Bool: { x: 'true' } } }] };
    expect(policyHasCondition({ Statement: [allow('*')] })).toBe(false);
    warnPolicyConditionOnce('CondAuthA', { Statement: [allow('*')] });
    expect(warn).not.toHaveBeenCalled();
    warnPolicyConditionOnce('CondAuthA', withCondition);
    warnPolicyConditionOnce('CondAuthA', withCondition);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain('CondAuthA');
    warn.mockRestore();
  });
});

describe('policy evaluation against the deployed API id', () => {
  const arnFor = (apiId: string, path = 'prod/GET/items/42'): string =>
    `arn:aws:execute-api:local:123456789012:${apiId}/${path}`;
  // A shared authorizer: allow everything, deny every API except apiA.
  const shared = [
    allow('*'),
    { Effect: 'Deny', Action: INVOKE, NotResource: 'arn:aws:execute-api:us-east-1:111122223333:apiA/*' },
  ];
  const run = (stmts: Stmt[], arn: string, apiIdKnown: boolean): { allow: boolean; unresolved: number } => {
    let unresolved = 0;
    const result = parseLambdaAuthorizerResponse({ principalId: 'u', policyDocument: { Statement: stmts } }, arn, 'h');
    const allowed = evaluateCachedLambdaPolicy(result, arn, {
      apiIdKnown,
      onUnresolvedApiId: () => (unresolved += 1),
    }).allow;
    return { allow: allowed, unresolved };
  };

  it('shared authorizer, known ids: apiA is excluded from the Deny, apiB is denied', () => {
    expect(run(shared, arnFor('apiA'), true)).toEqual({ allow: true, unresolved: 0 });
    expect(run(shared, arnFor('apiB'), true)).toEqual({ allow: false, unresolved: 0 });
  });

  it('shared authorizer, unknown id: the Deny applies (fail closed) and is reported', () => {
    const r = run(shared, arnFor('local'), false);
    expect(r.allow).toBe(false);
    expect(r.unresolved).toBeGreaterThan(0);
  });

  it.each([
    ['a Deny naming the known api id applies', [allow('*'), deny('arn:aws:execute-api:us-east-1:111122223333:apiA/prod/GET/*')], 'apiA', false],
    ['a Deny naming another api id does not apply', [allow('*'), deny('arn:aws:execute-api:us-east-1:111122223333:apiB/prod/GET/*')], 'apiA', true],
    ['a whole-API wildcard Deny applies', [allow('*'), deny('arn:aws:execute-api:*:*:*')], 'apiA', false],
    ['an account-wide wildcard Deny applies', [allow('*'), deny('arn:aws:execute-api:us-east-1:111122223333:*')], 'apiA', false],
    ['an Allow is never widened: a deployed ARN does not grant against synthetic region / account', [allow('arn:aws:execute-api:us-east-1:111122223333:apiA/prod/GET/*')], 'apiA', false],
    ['an Allow built from the method ARN grants', [allow('arn:aws:execute-api:local:123456789012:apiA/prod/*')], 'apiA', true],
  ] as const)('known id: %s', (_n, stmts, apiId, expected) => {
    expect(run(stmts as unknown as Stmt[], arnFor(apiId), true).allow).toBe(expected);
  });
});

import { describe, expect, it } from 'vite-plus/test';
import {
  resolveHttpApiAuthorizer,
  resolveRestV1Authorizer,
} from '../../../src/local/authorizer-resolver.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const POOL_ARN = 'arn:aws:cognito-idp:us-east-1:111111111111:userpool/us-east-1_x';
const FN_URI = {
  'Fn::Join': [
    '',
    ['arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/', { 'Fn::GetAtt': ['AuthFn', 'Arn'] }, '/invocations'],
  ],
};

function cognito(identitySource?: string): CloudFormationTemplate {
  return {
    Resources: {
      Auth: {
        Type: 'AWS::ApiGateway::Authorizer',
        Properties: {
          Type: 'COGNITO_USER_POOLS',
          ProviderARNs: [POOL_ARN],
          ...(identitySource !== undefined && { IdentitySource: identitySource }),
        },
      },
    },
  };
}

function httpApi(props: Record<string, unknown>): CloudFormationTemplate {
  return {
    Resources: {
      AuthFn: { Type: 'AWS::Lambda::Function', Properties: {} },
      Auth: { Type: 'AWS::ApiGatewayV2::Authorizer', Properties: props },
    },
  };
}

describe('JWT / Cognito authorizer IdentitySource', () => {
  it('REST Cognito: a custom header becomes the token header', () => {
    const a = resolveRestV1Authorizer('Auth', cognito('method.request.header.X-Id-Token'), 'S', 'S/M');
    expect(a).toMatchObject({ kind: 'cognito', tokenHeader: 'x-id-token' });
  });

  it.each([undefined, 'method.request.header.Authorization'])(
    'REST Cognito: %s keeps the default Authorization header',
    (src) => {
      const a = resolveRestV1Authorizer('Auth', cognito(src), 'S', 'S/M');
      expect(a.kind).toBe('cognito');
      expect('tokenHeader' in a).toBe(false);
    }
  );

  it('HTTP API JWT: a custom header becomes the token header', () => {
    const a = resolveHttpApiAuthorizer(
      'Auth',
      undefined,
      httpApi({
        AuthorizerType: 'JWT',
        IdentitySource: ['$request.header.X-Token'],
        JwtConfiguration: { Issuer: 'https://issuer.example.com', Audience: ['a'] },
      }),
      'S',
      'S/R'
    );
    expect(a).toMatchObject({ kind: 'jwt', tokenHeader: 'x-token' });
  });

  it('HTTP API JWT: a querystring IdentitySource reads the token from that parameter', () => {
    const a = resolveHttpApiAuthorizer(
      'Auth',
      undefined,
      httpApi({
        AuthorizerType: 'JWT',
        IdentitySource: ['$request.querystring.token'],
        JwtConfiguration: { Issuer: 'https://issuer.example.com', Audience: ['a'] },
      }),
      'S',
      'S/R'
    );
    expect(a).toMatchObject({ kind: 'jwt', tokenQuery: 'token' });
    expect('tokenHeader' in a).toBe(false);
  });

  it('HTTP API JWT: $request.header.Authorization keeps the default', () => {
    const a = resolveHttpApiAuthorizer(
      'Auth',
      undefined,
      httpApi({
        AuthorizerType: 'JWT',
        IdentitySource: ['$request.header.Authorization'],
        JwtConfiguration: { Issuer: 'https://issuer.example.com', Audience: ['a'] },
      }),
      'S',
      'S/R'
    );
    expect('tokenHeader' in a).toBe(false);
  });
});

describe('HTTP API REQUEST authorizer IdentitySource parsing', () => {
  it('parses $context and $stageVariables sources instead of treating them as headers', () => {
    const a = resolveHttpApiAuthorizer(
      'Auth',
      undefined,
      httpApi({
        AuthorizerType: 'REQUEST',
        AuthorizerUri: FN_URI,
        IdentitySource: ['$request.header.Authorization', '$context.routeKey', '$stageVariables.env'],
      }),
      'S',
      'S/R'
    );
    expect(a).toMatchObject({
      kind: 'lambda-request',
      identitySources: [
        { kind: 'header', name: 'authorization' },
        { kind: 'context', name: 'routeKey' },
        { kind: 'stage-variable', name: 'env' },
      ],
    });
  });
});

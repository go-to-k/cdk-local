import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as apigwv2_authorizers from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import * as apigwv2_integrations from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import type { Construct } from 'constructs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * HttpUserPoolAuthorizer would pass every JWT locally. Issuer and audience must match verify.sh.
 * `covers: AWS::ApiGatewayV2::Authorizer` (AuthorizerType=JWT, full
 * signature + iss + aud + exp verification path).
 */
const SIDECAR_ISSUER = 'http://127.0.0.1:19001';
const SIDECAR_AUDIENCE = 'cdkl-integ-g3-aud';

/**
 * Non-loopback on purpose, as loopback is never proxied; `.test` never resolves, so only the proxy
 * reaches it.
 */
const REMOTE_ISSUER = 'http://idp.cdkl-integ.test';

/** Host arch on purpose: under emulation, the Go RIE in Lambda base images faults intermittently. */
const HOST_ARCHITECTURE =
  process.arch === 'arm64' ? lambda.Architecture.ARM_64 : lambda.Architecture.X86_64;

export class LocalStartApiCognitoJwtStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const protectedHandler = new lambda.Function(this, 'ProtectedHandler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda-protected')),
      timeout: cdk.Duration.seconds(10),
    });

    const httpApi = new apigwv2.HttpApi(this, 'MyHttpApi');

    const jwtAuthorizer = new apigwv2_authorizers.HttpJwtAuthorizer(
      'JwtAuthorizer',
      SIDECAR_ISSUER,
      {
        jwtAudience: [SIDECAR_AUDIENCE],
        authorizerName: 'IntegG3JwtAuth',
        identitySource: ['$request.header.Authorization'],
      }
    );

    httpApi.addRoutes({
      path: '/protected',
      methods: [apigwv2.HttpMethod.GET],
      integration: new apigwv2_integrations.HttpLambdaIntegration(
        'ProtectedIntegration',
        protectedHandler
      ),
      authorizer: jwtAuthorizer,
    });

    const remoteJwtAuthorizer = new apigwv2_authorizers.HttpJwtAuthorizer(
      'RemoteJwtAuthorizer',
      REMOTE_ISSUER,
      {
        jwtAudience: [SIDECAR_AUDIENCE],
        authorizerName: 'IntegG3RemoteJwtAuth',
        identitySource: ['$request.header.Authorization'],
      }
    );

    httpApi.addRoutes({
      path: '/protected-remote',
      methods: [apigwv2.HttpMethod.GET],
      integration: new apigwv2_integrations.HttpLambdaIntegration(
        'ProtectedRemoteIntegration',
        protectedHandler
      ),
      authorizer: remoteJwtAuthorizer,
    });
  }
}

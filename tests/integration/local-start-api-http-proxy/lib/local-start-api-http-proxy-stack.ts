import * as cdk from 'aws-cdk-lib';
import * as apigw from 'aws-cdk-lib/aws-apigateway';
import type { Construct } from 'constructs';

/**
 * The route's mock port 18091 must match MOCK_PORT in verify.sh.
 * `covers: AWS::ApiGateway::Integration` (Type=HTTP_PROXY happy path).
 */
export class LocalStartApiHttpProxyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const api = new apigw.RestApi(this, 'RestApi', {
      restApiName: 'http-proxy-integ',
    });

    const echo = api.root.addResource('echo');
    echo.addMethod(
      'ANY',
      new apigw.HttpIntegration('http://127.0.0.1:18091/echo', {
        proxy: true,
        httpMethod: 'ANY',
      })
    );
  }
}

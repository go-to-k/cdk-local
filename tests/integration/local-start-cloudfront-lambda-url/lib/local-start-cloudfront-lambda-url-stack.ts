import * as cdk from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import type { Construct } from 'constructs';

/**
 * Keep HOST_ARCHITECTURE on every function: the x86_64 default is emulated on arm64 hosts, where
 * the Go RIE faults.
 */
const HOST_ARCHITECTURE =
  process.arch === 'arm64' ? lambda.Architecture.ARM_64 : lambda.Architecture.X86_64;

export class LocalStartCloudFrontLambdaUrlStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const fn = new lambda.Function(this, 'OriginFn', {
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      environment: { GREETING: 'from-template', KEEP_ME: 'kept' },
      code: lambda.Code.fromInline(
        [
          'exports.handler = async (event) => {',
          '  const method = event.requestContext.http.method;',
          '  const path = event.rawPath;',
          "  let body = event.body || '';",
          "  if (event.isBase64Encoded) body = Buffer.from(body, 'base64').toString('utf-8');",
          '  return {',
          '    statusCode: 200,',
          "    headers: { 'content-type': 'application/json', 'x-lambda-origin': 'hit' },",
          "    cookies: ['origin_cookie=set; Path=/'],",
          '    body: JSON.stringify({',
          "      message: 'hello from the lambda function url origin',",
          '      method,',
          '      path,',
          '      echo: body,',
          '      greeting: process.env.GREETING,',
          '      keepMe: process.env.KEEP_ME,',
          '      apiUrl: process.env.API_URL,',
          '    }),',
          '  };',
          '};',
        ].join('\n')
      ),
    });

    const fnUrl = fn.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.NONE });

    const stampHeader = new cloudfront.Function(this, 'StampFn', {
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      code: cloudfront.FunctionCode.fromInline(
        [
          'function handler(event) {',
          '  var response = event.response;',
          "  response.headers['x-cdkl-fixture'] = { value: 'lambda-url' };",
          '  return response;',
          '}',
        ].join('\n')
      ),
    });

    new cloudfront.Distribution(this, 'ApiDist', {
      defaultBehavior: {
        origin: new origins.FunctionUrlOrigin(fnUrl),
        functionAssociations: [
          { function: stampHeader, eventType: cloudfront.FunctionEventType.VIEWER_RESPONSE },
        ],
      },
    });
  }
}

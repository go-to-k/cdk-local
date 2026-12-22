import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import { Runtime as AgentCoreRuntimeConstruct, AgentRuntimeArtifact } from 'aws-cdk-lib/aws-bedrockagentcore';
import { Platform } from 'aws-cdk-lib/aws-ecr-assets';
import { Construct } from 'constructs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Keep HOST_ARCHITECTURE on every function: the x86_64 default is emulated on arm64 hosts, where
 * the Go RIE faults.
 */
const HOST_ARCHITECTURE =
  process.arch === 'arm64' ? lambda.Architecture.ARM_64 : lambda.Architecture.X86_64;

export class LocalStudioStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const fn = new lambda.Function(this, 'MyHandler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      // The stdout "Server listening" banner and trailing console.log(JSON) are deliberate decoys
      // studio must ignore.
      code: lambda.Code.fromInline(
        'exports.handler = async (event) => { ' +
          "process.stdout.write('Server listening on http://127.0.0.1:9  (cdkl598Probe)\\n'); " +
          "console.log(JSON.stringify({ cdklResponseTrap: 'not-the-response' })); " +
          "return { statusCode: 200, body: process.env.STUDIO_ENV_PROBE || 'ok', " +
          'echo: (event && event.echo) != null ? event.echo : null }; };'
      ),
    });

    // The `framework-onEvent` path is what makes studio's custom-resource filter exclude this
    // Lambda.
    const crProvider = new Construct(this, 'MyCustomResourceProvider');
    new lambda.Function(crProvider, 'framework-onEvent', {
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => ({});'),
    });

    // This path must match only the generic `custom::` filter, not any name-specific pattern.
    const genericCr = new Construct(this, 'Custom::AcmeWidgetProvider');
    new lambda.Function(genericCr, 'Handler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => ({});'),
    });

    const httpApi = new apigwv2.CfnApi(this, 'MyHttpApi', {
      name: 'cdkl-studio-fixture-http-api',
      protocolType: 'HTTP',
    });
    const httpIntegration = new apigwv2.CfnIntegration(this, 'MyHttpIntegration', {
      apiId: httpApi.ref,
      integrationType: 'AWS_PROXY',
      integrationUri: fn.functionArn,
      payloadFormatVersion: '2.0',
    });
    new apigwv2.CfnRoute(this, 'MyHttpRoute', {
      apiId: httpApi.ref,
      routeKey: 'GET /hello',
      target: cdk.Fn.join('/', ['integrations', httpIntegration.ref]),
    });

    fn.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.NONE });

    const wsFn = new lambda.Function(this, 'WsEchoHandler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromInline(
        [
          'exports.handler = async (event) => {',
          '  const rc = event.requestContext || {};',
          "  if (rc.routeKey === '$connect' || rc.routeKey === '$disconnect') return { statusCode: 200 };",
          '  const endpoint = process.env.AWS_ENDPOINT_URL_APIGATEWAYMANAGEMENTAPI;',
          '  let parsed; try { parsed = JSON.parse(event.body || "{}"); } catch { parsed = { text: event.body }; }',
          '  await fetch(endpoint + "/@connections/" + encodeURIComponent(rc.connectionId), {',
          '    method: "POST",',
          '    body: JSON.stringify({ route: rc.routeKey, echo: parsed.text != null ? parsed.text : null, connectionId: rc.connectionId }),',
          '  });',
          '  return { statusCode: 200 };',
          '};',
        ].join('\n')
      ),
    });
    const wsApi = new apigwv2.CfnApi(this, 'MyWsApi', {
      name: 'cdkl-studio-fixture-ws-api',
      protocolType: 'WEBSOCKET',
      routeSelectionExpression: '$request.body.action',
    });
    const wsRegion = cdk.Stack.of(this).region;
    const wsIntegrationUri = cdk.Fn.join('', [
      `arn:aws:apigateway:${wsRegion}:lambda:path/2015-03-31/functions/`,
      wsFn.functionArn,
      '/invocations',
    ]);
    const wsConnectInteg = new apigwv2.CfnIntegration(this, 'MyWsConnectIntegration', {
      apiId: wsApi.ref,
      integrationType: 'AWS_PROXY',
      integrationUri: wsIntegrationUri,
    });
    const wsDefaultInteg = new apigwv2.CfnIntegration(this, 'MyWsDefaultIntegration', {
      apiId: wsApi.ref,
      integrationType: 'AWS_PROXY',
      integrationUri: wsIntegrationUri,
    });
    new apigwv2.CfnRoute(this, 'MyWsConnectRoute', {
      apiId: wsApi.ref,
      routeKey: '$connect',
      target: cdk.Fn.join('/', ['integrations', wsConnectInteg.ref]),
    });
    new apigwv2.CfnRoute(this, 'MyWsDefaultRoute', {
      apiId: wsApi.ref,
      routeKey: '$default',
      target: cdk.Fn.join('/', ['integrations', wsDefaultInteg.ref]),
    });
    new apigwv2.CfnStage(this, 'MyWsStage', {
      apiId: wsApi.ref,
      stageName: 'prod',
      autoDeploy: true,
    });

    const cluster = new ecs.CfnCluster(this, 'MyCluster', {
      clusterName: 'cdkl-studio-fixture-cluster',
    });
    const taskDef = new ecs.CfnTaskDefinition(this, 'MyTask', {
      family: 'cdkl-studio-fixture-task',
      networkMode: 'bridge',
      containerDefinitions: [
        {
          name: 'web',
          image: 'public.ecr.aws/docker/library/python:3.12-alpine',
          essential: true,
          memoryReservation: 32,
          // A long-running server: the image's default python3 REPL would exit at once.
          command: ['python', '-m', 'http.server', '80'],
          portMappings: [{ containerPort: 80, protocol: 'tcp' }],
        },
      ],
    });

    const targetGroup = new elbv2.CfnTargetGroup(this, 'MyTargetGroup', {
      port: 80,
      protocol: 'HTTP',
      targetType: 'instance',
    });
    const alb = new elbv2.CfnLoadBalancer(this, 'MyAlb', {
      type: 'application',
    });
    // A high listener port lets the studio ALB serve bind locally without root or a port remap.
    new elbv2.CfnListener(this, 'MyListener', {
      loadBalancerArn: alb.ref,
      port: 8080,
      protocol: 'HTTP',
      defaultActions: [{ type: 'forward', targetGroupArn: targetGroup.ref }],
    });
    new ecs.CfnService(this, 'MyService', {
      cluster: cluster.ref,
      taskDefinition: taskDef.ref,
      desiredCount: 1,
      launchType: 'EC2',
      loadBalancers: [
        {
          containerName: 'web',
          containerPort: 80,
          targetGroupArn: targetGroup.ref,
        },
      ],
    });

    new AgentCoreRuntimeConstruct(this, 'MyAgent', {
      agentRuntimeArtifact: AgentRuntimeArtifact.fromAsset(path.join(__dirname, '../agent'), {
        platform: Platform.LINUX_ARM64,
      }),
      environmentVariables: { GREETING: 'hello-from-studio-agent' },
    });

    const siteBucket = new s3.Bucket(this, 'SiteBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    new s3deploy.BucketDeployment(this, 'DeploySite', {
      sources: [s3deploy.Source.asset(path.join(__dirname, '../site'))],
      destinationBucket: siteBucket,
    });
    const rewrite = new cloudfront.Function(this, 'RewriteFn', {
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      code: cloudfront.FunctionCode.fromInline(
        [
          'function handler(event) {',
          '  var request = event.request;',
          "  if (request.uri.endsWith('/')) request.uri += 'index.html';",
          '  return request;',
          '}',
        ].join('\n')
      ),
    });
    new cloudfront.Distribution(this, 'SiteDist', {
      defaultRootObject: 'index.html',
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(siteBucket),
        functionAssociations: [
          { function: rewrite, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST },
        ],
      },
    });
  }
}

import * as cdk from 'aws-cdk-lib';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import { Construct } from 'constructs';

const HOST_ARCHITECTURE =
  process.arch === 'arm64' ? lambda.Architecture.ARM_64 : lambda.Architecture.X86_64;

export class LocalListStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const fn = new lambda.Function(this, 'MyHandler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromInline(
        "exports.handler = async () => ({ statusCode: 200, body: 'ok' });"
      ),
    });

    const httpApi = new apigwv2.CfnApi(this, 'MyHttpApi', {
      name: 'cdkl-list-fixture-http-api',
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

    const cluster = new ecs.CfnCluster(this, 'MyCluster', {
      clusterName: 'cdkl-list-fixture-cluster',
    });
    const taskDef = new ecs.CfnTaskDefinition(this, 'MyTask', {
      family: 'cdkl-list-fixture-task',
      networkMode: 'bridge',
      containerDefinitions: [
        {
          name: 'web',
          image: 'public.ecr.aws/docker/library/python:3.12-alpine',
          essential: true,
          memoryReservation: 32,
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
    new elbv2.CfnListener(this, 'MyListener', {
      loadBalancerArn: alb.ref,
      port: 80,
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

    new agentcore.CfnRuntime(this, 'MyAgent', {
      agentRuntimeName: 'cdkl_list_fixture_agent',
      roleArn: 'arn:aws:iam::123456789012:role/cdkl-list-fixture-agent-role',
      networkConfiguration: { networkMode: 'PUBLIC' },
      agentRuntimeArtifact: {
        containerConfiguration: {
          containerUri:
            '123456789012.dkr.ecr.us-east-1.amazonaws.com/cdkl-list-fixture-agent:latest',
        },
      },
    });

    new cloudfront.CfnDistribution(this, 'MyDistribution', {
      distributionConfig: {
        enabled: true,
        defaultRootObject: 'index.html',
        origins: [
          {
            id: 'placeholder-s3',
            domainName: 'placeholder.s3.us-east-1.amazonaws.com',
            s3OriginConfig: { originAccessIdentity: '' },
          },
        ],
        defaultCacheBehavior: {
          targetOriginId: 'placeholder-s3',
          viewerProtocolPolicy: 'allow-all',
        },
      },
    });
  }
}

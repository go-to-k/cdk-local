import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import { Construct } from 'constructs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Host arch on purpose: under emulation, the Go RIE in Lambda base images faults intermittently. */
const HOST_ARCHITECTURE =
  process.arch === 'arm64' ? lambda.Architecture.ARM_64 : lambda.Architecture.X86_64;

/**
 * `covers: AWS::Lambda::Function` (matrix opt-in marker — the front-door boots
 * a Lambda target locally via RIE).
 */
export class LocalStartAlbLambdaStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const code = lambda.Code.fromAsset(path.join(__dirname, '../lambda'));

    const echoFn = new lambda.Function(this, 'EchoFn', {
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code,
      environment: { GREETING: 'hello' },
      timeout: cdk.Duration.seconds(10),
    });
    const apiFn = new lambda.Function(this, 'ApiFn', {
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code,
      environment: { GREETING: 'api-hello' },
      timeout: cdk.Duration.seconds(10),
    });

    const loadBalancer = new elbv2.CfnLoadBalancer(this, 'AlbLB', { type: 'application' });

    const echoTg = new elbv2.CfnTargetGroup(this, 'EchoTargetGroup', {
      targetType: 'lambda',
      targets: [{ id: echoFn.functionArn }],
    });
    const apiTg = new elbv2.CfnTargetGroup(this, 'ApiTargetGroup', {
      targetType: 'lambda',
      targets: [{ id: apiFn.functionArn }],
      targetGroupAttributes: [{ key: 'lambda.multi_value_headers.enabled', value: 'true' }],
    });

    echoFn.addPermission('AlbInvoke', {
      principal: new cdk.aws_iam.ServicePrincipal('elasticloadbalancing.amazonaws.com'),
    });
    apiFn.addPermission('AlbInvoke', {
      principal: new cdk.aws_iam.ServicePrincipal('elasticloadbalancing.amazonaws.com'),
    });

    const listener = new elbv2.CfnListener(this, 'AlbListener', {
      loadBalancerArn: loadBalancer.ref,
      port: 80,
      protocol: 'HTTP',
      defaultActions: [{ type: 'forward', targetGroupArn: echoTg.ref }],
    });

    new elbv2.CfnListenerRule(this, 'ApiRule', {
      listenerArn: listener.ref,
      priority: 10,
      conditions: [{ field: 'path-pattern', pathPatternConfig: { values: ['/api/*'] } }],
      actions: [{ type: 'forward', targetGroupArn: apiTg.ref }],
    });

    const nonAwsFn = new lambda.DockerImageFunction(this, 'NonAwsFn', {
      code: lambda.DockerImageCode.fromImageAsset(
        path.join(__dirname, '../../_lib/non-aws-lambda-image')
      ),
      architecture: HOST_ARCHITECTURE,
      environment: { GREETING: 'from-non-aws-base' },
      timeout: cdk.Duration.seconds(10),
    });
    nonAwsFn.addPermission('AlbInvoke', {
      principal: new cdk.aws_iam.ServicePrincipal('elasticloadbalancing.amazonaws.com'),
    });
    const nonAwsTg = new elbv2.CfnTargetGroup(this, 'NonAwsTargetGroup', {
      targetType: 'lambda',
      targets: [{ id: nonAwsFn.functionArn }],
    });
    new elbv2.CfnListenerRule(this, 'NonAwsRule', {
      listenerArn: listener.ref,
      priority: 20,
      conditions: [{ field: 'path-pattern', pathPatternConfig: { values: ['/non-aws/*'] } }],
      actions: [{ type: 'forward', targetGroupArn: nonAwsTg.ref }],
    });
  }
}

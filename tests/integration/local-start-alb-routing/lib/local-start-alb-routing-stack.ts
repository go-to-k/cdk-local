import * as cdk from 'aws-cdk-lib';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import { Construct } from 'constructs';

/** `covers: AWS::ElasticLoadBalancingV2::ListenerRule` (matrix opt-in marker). */
// Keep chr(10): a literal '\n' would split the line.
function helloServer(role: string): string {
  return [
    'import http.server,socket',
    'class H(http.server.BaseHTTPRequestHandler):',
    ' def do_GET(s):',
    `  b=('${role} '+socket.gethostname()+chr(10)).encode()`,
    "  s.send_response(200);s.send_header('Content-Length',str(len(b)));s.end_headers();s.wfile.write(b)",
    ' def log_message(s,*a):pass',
    "http.server.HTTPServer(('0.0.0.0',80),H).serve_forever()",
  ].join('\n');
}

export class LocalStartAlbRoutingStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const cluster = new ecs.CfnCluster(this, 'Cluster', {
      clusterName: 'cdkl-start-alb-routing-fixture',
    });

    const mkTask = (logicalId: string, family: string, role: string): ecs.CfnTaskDefinition =>
      new ecs.CfnTaskDefinition(this, logicalId, {
        family,
        networkMode: 'bridge',
        containerDefinitions: [
          {
            name: role,
            image: 'public.ecr.aws/docker/library/python:3.12-alpine',
            essential: true,
            entryPoint: ['python', '-c'],
            command: [helloServer(role)],
            memoryReservation: 32,
            portMappings: [{ containerPort: 80, protocol: 'tcp' }],
          },
        ],
      });

    const webTask = mkTask('WebTask', 'cdkl-start-alb-routing-web', 'web');
    const apiTask = mkTask('ApiTask', 'cdkl-start-alb-routing-api', 'api');

    const webTg = new elbv2.CfnTargetGroup(this, 'WebTargetGroup', {
      port: 80,
      protocol: 'HTTP',
      targetType: 'instance',
    });
    const apiTg = new elbv2.CfnTargetGroup(this, 'ApiTargetGroup', {
      port: 80,
      protocol: 'HTTP',
      targetType: 'instance',
    });

    const loadBalancer = new elbv2.CfnLoadBalancer(this, 'WebLB', { type: 'application' });

    const listener = new elbv2.CfnListener(this, 'WebListener', {
      loadBalancerArn: loadBalancer.ref,
      port: 80,
      protocol: 'HTTP',
      defaultActions: [{ type: 'forward', targetGroupArn: webTg.ref }],
    });

    new elbv2.CfnListenerRule(this, 'ApiRule', {
      listenerArn: listener.ref,
      priority: 10,
      conditions: [{ field: 'path-pattern', pathPatternConfig: { values: ['/api/*'] } }],
      actions: [{ type: 'forward', targetGroupArn: apiTg.ref }],
    });

    new elbv2.CfnListenerRule(this, 'OwnDnsNameRule', {
      listenerArn: listener.ref,
      priority: 20,
      conditions: [
        { field: 'path-pattern', pathPatternConfig: { values: ['/own/*'] } },
        { field: 'host-header', hostHeaderConfig: { values: [loadBalancer.attrDnsName] } },
      ],
      actions: [{ type: 'forward', targetGroupArn: apiTg.ref }],
    });

    const hostParam = new cdk.CfnParameter(this, 'HostParam', {
      type: 'String',
      default: 'internal.example.com',
    });
    new elbv2.CfnListenerRule(this, 'ParamHostRule', {
      listenerArn: listener.ref,
      priority: 30,
      conditions: [
        { field: 'path-pattern', pathPatternConfig: { values: ['/param/*'] } },
        { field: 'host-header', hostHeaderConfig: { values: [hostParam.valueAsString] } },
      ],
      actions: [{ type: 'forward', targetGroupArn: apiTg.ref }],
    });

    new ecs.CfnService(this, 'WebService', {
      cluster: cluster.ref,
      taskDefinition: webTask.ref,
      desiredCount: 2,
      launchType: 'EC2',
      loadBalancers: [{ containerName: 'web', containerPort: 80, targetGroupArn: webTg.ref }],
    });

    new ecs.CfnService(this, 'ApiService', {
      cluster: cluster.ref,
      taskDefinition: apiTask.ref,
      desiredCount: 1,
      launchType: 'EC2',
      loadBalancers: [{ containerName: 'api', containerPort: 80, targetGroupArn: apiTg.ref }],
    });
  }
}

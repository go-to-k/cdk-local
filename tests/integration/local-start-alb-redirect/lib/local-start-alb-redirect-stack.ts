import * as cdk from 'aws-cdk-lib';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import type { Construct } from 'constructs';

/**
 * `covers: AWS::ElasticLoadBalancingV2::Listener` (redirect default
 * action with `#{path}` placeholder substitution).
 */
export class LocalStartAlbRedirectStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const loadBalancer = new elbv2.CfnLoadBalancer(this, 'WebLB', {
      type: 'application',
    });

    new elbv2.CfnListener(this, 'WebListener', {
      loadBalancerArn: loadBalancer.ref,
      port: 80,
      protocol: 'HTTP',
      defaultActions: [
        {
          type: 'redirect',
          redirectConfig: {
            protocol: 'HTTPS',
            host: 'redirected.cdklocal.test',
            port: '443',
            path: '/relocated/#{path}',
            statusCode: 'HTTP_302',
          },
        },
      ],
    });
  }
}

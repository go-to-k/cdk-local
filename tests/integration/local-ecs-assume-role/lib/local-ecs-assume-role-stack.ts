import * as cdk from 'aws-cdk-lib';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

export class LocalEcsAssumeRoleRoleStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const taskRole = new iam.Role(this, 'AssumableTaskRole', {
      assumedBy: new iam.CompositePrincipal(
        new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
        new iam.AccountRootPrincipal(),
      ),
    });

    new cdk.CfnOutput(this, 'TaskRoleArn', {
      value: taskRole.roleArn,
      description: 'ARN of the role that --assume-role assumes for the ECS tasks',
    });
  }
}

export class LocalEcsAssumeRoleTaskStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const cluster = new ecs.CfnCluster(this, 'Cluster');

    const taskDef = new ecs.CfnTaskDefinition(this, 'IdentityTask', {
      networkMode: 'bridge',
      containerDefinitions: [
        {
          name: 'cli',
          image: 'public.ecr.aws/aws-cli/aws-cli:2.31.0',
          essential: true,
          entryPoint: ['/bin/sh', '-c'],
          command: ['sleep 600'],
          memoryReservation: 64,
        },
      ],
    });

    new ecs.CfnService(this, 'IdentityService', {
      cluster: cluster.ref,
      taskDefinition: taskDef.ref,
      desiredCount: 1,
      launchType: 'EC2',
    });
  }
}

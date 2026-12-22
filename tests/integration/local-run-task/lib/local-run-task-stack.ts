import * as cdk from 'aws-cdk-lib';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import { Construct } from 'constructs';

export class LocalRunTaskStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const taskDef = new ecs.TaskDefinition(this, 'NginxTask', {
      compatibility: ecs.Compatibility.EC2,
      networkMode: ecs.NetworkMode.BRIDGE,
    });

    taskDef.addContainer('web', {
      image: ecs.ContainerImage.fromRegistry('public.ecr.aws/nginx/nginx:alpine'),
      essential: true,
      portMappings: [{ containerPort: 80, hostPort: 18080, protocol: ecs.Protocol.TCP }],
      memoryReservationMiB: 64,
    });

    const repo = new ecr.Repository(this, 'AppRepository');
    const sameStackTask = new ecs.TaskDefinition(this, 'SameStackTask', {
      compatibility: ecs.Compatibility.EC2,
      networkMode: ecs.NetworkMode.BRIDGE,
    });
    sameStackTask.addContainer('web', {
      image: ecs.ContainerImage.fromEcrRepository(repo, 'v1'),
      essential: true,
      portMappings: [{ containerPort: 80, hostPort: 18081, protocol: ecs.Protocol.TCP }],
      memoryReservationMiB: 64,
    });

    const credsTask = new ecs.TaskDefinition(this, 'CredsTask', {
      compatibility: ecs.Compatibility.EC2,
      networkMode: ecs.NetworkMode.BRIDGE,
    });
    credsTask.addContainer('cli', {
      image: ecs.ContainerImage.fromRegistry('public.ecr.aws/aws-cli/aws-cli:2.31.0'),
      essential: true,
      command: ['configure', 'list'],
      memoryReservationMiB: 64,
    });

    const pick = new cdk.CfnCondition(this, 'Cond8418', {
      expression: cdk.Fn.conditionEquals(cdk.Aws.REGION, 'us-east-1'),
    });
    const unresolvableTask = new ecs.TaskDefinition(this, 'UnresolvableImageTask', {
      compatibility: ecs.Compatibility.EC2,
      networkMode: ecs.NetworkMode.BRIDGE,
    });
    unresolvableTask.addContainer('web', {
      image: ecs.ContainerImage.fromRegistry(
        cdk.Fn.conditionIf(
          pick.logicalId,
          'public.ecr.aws/nginx/nginx:alpine',
          'public.ecr.aws/nginx/nginx:latest'
        ).toString()
      ),
      essential: true,
      portMappings: [{ containerPort: 80, hostPort: 18082, protocol: ecs.Protocol.TCP }],
      memoryReservationMiB: 64,
    });
  }
}

import * as cdk from 'aws-cdk-lib';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import type { Construct } from 'constructs';

/**
 * Task definitions are synth-only (`-c withTasks=true`); the `Repo` construct path must match in
 * both synths.
 */
export class LocalRunTaskEcrPullStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const repo = new ecr.Repository(this, 'Repo', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      emptyOnDelete: true,
    });
    new cdk.CfnOutput(this, 'RepoName', { value: repo.repositoryName });

    if (!this.node.tryGetContext('withTasks')) return;

    const repoRef = this.resolve(repo.repositoryName) as { Ref: string };
    const hosts: ReadonlyArray<[string, string, number]> = [
      ['PlainTask', '${AWS::AccountId}.dkr.ecr.${AWS::Region}.${AWS::URLSuffix}', 18760],
      ['FipsTask', '${AWS::AccountId}.dkr.ecr-fips.${AWS::Region}.${AWS::URLSuffix}', 18761],
      ['DualStackTask', '${AWS::AccountId}.dkr-ecr.${AWS::Region}.on.aws', 18762],
    ];
    for (const [taskId, host, hostPort] of hosts) {
      new ecs.CfnTaskDefinition(this, taskId, {
        family: `cdkl-ecr-pull-${taskId.toLowerCase()}`,
        networkMode: 'bridge',
        requiresCompatibilities: ['EC2'],
        containerDefinitions: [
          {
            name: 'web',
            image: cdk.Fn.sub(`${host}/\${${repoRef.Ref}}:latest`),
            essential: true,
            memoryReservation: 64,
            portMappings: [{ containerPort: 80, hostPort, protocol: 'tcp' }],
          },
        ],
      });
    }

    // Must exist only in the local synth: the deployed stack has to lack this repository.
    const undeployedRepo = new ecr.Repository(this, 'UndeployedRepo', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const undeployedTask = new ecs.TaskDefinition(this, 'UndeployedRepoTask', {
      family: 'ecr-pull-undeployed-8418',
      compatibility: ecs.Compatibility.EC2,
      networkMode: ecs.NetworkMode.BRIDGE,
    });
    undeployedTask.addContainer('web', {
      image: ecs.ContainerImage.fromEcrRepository(undeployedRepo, 'latest'),
      essential: true,
      memoryReservationMiB: 64,
      portMappings: [{ containerPort: 80, hostPort: 18763, protocol: ecs.Protocol.TCP }],
    });
    (undeployedTask.node.defaultChild as ecs.CfnTaskDefinition).overrideLogicalId(
      'UndeployedRepoTask'
    );
  }
}

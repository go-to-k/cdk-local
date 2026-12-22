import * as cdk from 'aws-cdk-lib';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import type { Construct } from 'constructs';

/** `covers: AWS::ECS::Service` (start-service `--image-override`). */
// Deliberately unpullable, but shaped like an ECR URI so it is classified as pinned to a deployed
// registry.
const PLACEHOLDER_ECR_IMAGE =
  '123456789012.dkr.ecr.us-east-1.amazonaws.com/cdkl-integ-placeholder:v1';

// Deliberately nonexistent: resolving this secret would fail the boot.
const UNREACHABLE_SECRET_ARN =
  'arn:aws:secretsmanager:us-east-1:000000000000:secret:cdkl-integ-848-AbCdEf';

export class LocalStartServiceImageOverrideStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const cluster = new ecs.CfnCluster(this, 'Cluster', {
      clusterName: 'cdkl-start-service-image-override-fixture',
    });

    const appTask = new ecs.CfnTaskDefinition(this, 'AppTask', {
      family: 'cdkl-start-service-image-override-app',
      networkMode: 'bridge',
      containerDefinitions: [
        {
          name: 'app',
          image: PLACEHOLDER_ECR_IMAGE,
          essential: true,
          memoryReservation: 32,
          portMappings: [{ containerPort: 8080, protocol: 'tcp' }],
        },
      ],
    });

    new ecs.CfnService(this, 'AppService', {
      cluster: cluster.ref,
      taskDefinition: appTask.ref,
      desiredCount: 1,
      launchType: 'EC2',
    });

    const repo = new ecr.Repository(this, 'AppRepository');
    const sameStackTask = new ecs.CfnTaskDefinition(this, 'SameStackTask', {
      family: 'cdkl-start-service-image-override-same-stack',
      networkMode: 'bridge',
      containerDefinitions: [
        {
          name: 'api',
          image: repo.repositoryUriForTag('v1'),
          essential: true,
          memoryReservation: 32,
          portMappings: [{ containerPort: 8080, protocol: 'tcp' }],
          secrets: [{ name: 'DB_USER', valueFrom: `${UNREACHABLE_SECRET_ARN}:username::` }],
        },
      ],
    });

    new ecs.CfnService(this, 'SameStackService', {
      cluster: cluster.ref,
      taskDefinition: sameStackTask.ref,
      desiredCount: 1,
      launchType: 'EC2',
    });
  }
}

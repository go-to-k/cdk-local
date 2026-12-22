import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import { Construct } from 'constructs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * `covers: AWS::ECS::Service` (start-service --watch path,
 * multi-replica rolling deploy via per-replica generation-suffixed
 * docker network names + Cloud Map ownerKey).
 */
export class LocalStartServiceWatchMultiStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const cluster = new ecs.CfnCluster(this, 'Cluster', {
      clusterName: 'cdkl-start-service-watch-multi',
    });

    const image = ecs.ContainerImage.fromAsset(path.join(__dirname, '../webapp'));

    const taskDef = new ecs.TaskDefinition(this, 'WebTask', {
      compatibility: ecs.Compatibility.EC2,
      networkMode: ecs.NetworkMode.BRIDGE,
    });
    // The service's Service Connect portName must match this PortMappings name.
    taskDef.addContainer('web', {
      image,
      memoryReservationMiB: 32,
      portMappings: [{ containerPort: 8080, name: 'web-port' }],
    });

    new ecs.CfnService(this, 'WebService', {
      cluster: cluster.ref,
      taskDefinition: (taskDef.node.defaultChild as ecs.CfnTaskDefinition).ref,
      desiredCount: 2,
      launchType: 'EC2',
      serviceConnectConfiguration: {
        enabled: true,
        namespace: 'cdkl.local',
        services: [
          {
            portName: 'web-port',
            discoveryName: 'srv',
            clientAliases: [{ port: 8080, dnsName: 'srv' }],
          },
        ],
      },
    });
  }
}

import * as cdk from 'aws-cdk-lib';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import { Construct } from 'constructs';

/**
 * `covers: AWS::ECS::Service AWS::ServiceDiscovery::PrivateDnsNamespace AWS::ServiceDiscovery::Service`
 * (matrix opt-in marker — see docs/integ-coverage.md).
 */
export class LocalEcsServiceConnectStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const cluster = new ecs.CfnCluster(this, 'Cluster', {
      clusterName: 'cdkl-ecs-sc-fixture',
    });

    const namespace = new cdk.aws_servicediscovery.CfnPrivateDnsNamespace(this, 'Ns', {
      name: 'cdkl-sc.local',
      // Real AWS requires `Vpc`, but local emulation never sends it, so this fake value is enough.
      vpc: 'vpc-localfixture',
    });

    // The discovery name must differ from the Service Connect alias `orders`, or first-wins
    // indexing shadows one.
    const ordersDiscovery = new cdk.aws_servicediscovery.CfnService(this, 'OrdersDiscovery', {
      name: 'orders-discovery',
      namespaceId: namespace.attrId,
      // cdkl ignores DnsConfig, but real AWS requires it for CreateService.
      dnsConfig: {
        namespaceId: namespace.attrId,
        dnsRecords: [{ type: 'A', ttl: 60 }],
        routingPolicy: 'MULTIVALUE',
      },
    });

    const ordersTask = new ecs.CfnTaskDefinition(this, 'OrdersTask', {
      family: 'cdkl-ecs-sc-orders',
      networkMode: 'bridge',
      containerDefinitions: [
        {
          name: 'orders',
          image: 'public.ecr.aws/docker/library/busybox:1.36',
          essential: true,
          // Explicit hostPort with desiredCount 2 is deliberate: it tests that multi-replica
          // services skip `-p` publishing.
          portMappings: [
            { name: 'orders-api', containerPort: 80, hostPort: 8081, protocol: 'tcp' },
          ],
          entryPoint: ['/bin/sh', '-c'],
          // busybox nc has no `-q` flag (port 80 would silently never listen); it exits on stdin
          // EOF.
          command: [
            "while true; do { echo -e 'HTTP/1.1 200 OK\\r\\nContent-Length: 13\\r\\nConnection: close\\r\\n\\r\\nHELLO_ORDERS\\n'; } | nc -l -p 80; done",
          ],
          memoryReservation: 32,
        },
      ],
    });

    new ecs.CfnService(this, 'OrdersService', {
      cluster: cluster.ref,
      taskDefinition: ordersTask.ref,
      desiredCount: 2,
      launchType: 'EC2',
      serviceConnectConfiguration: {
        enabled: true,
        namespace: 'cdkl-sc.local',
        services: [
          {
            portName: 'orders-api',
            clientAliases: [{ dnsName: 'orders', port: 80 }],
          },
        ],
      },
      serviceRegistries: [
        {
          registryArn: ordersDiscovery.attrArn,
          containerName: 'orders',
          containerPort: 80,
        },
      ],
    });

    const frontendTask = new ecs.CfnTaskDefinition(this, 'FrontendTask', {
      family: 'cdkl-ecs-sc-frontend',
      networkMode: 'bridge',
      containerDefinitions: [
        {
          name: 'frontend',
          image: 'public.ecr.aws/docker/library/busybox:1.36',
          essential: true,
          portMappings: [
            { name: 'frontend-api', containerPort: 8080, protocol: 'tcp' },
          ],
          entryPoint: ['/bin/sh', '-c'],
          command: [
            'i=0; while true; do echo "frontend heartbeat $i $(hostname)"; i=$((i+1)); sleep 5; done',
          ],
          memoryReservation: 16,
        },
      ],
    });

    new ecs.CfnService(this, 'FrontendService', {
      cluster: cluster.ref,
      taskDefinition: frontendTask.ref,
      // Two replicas are deliberate: FrontendTask omits hostPort, so this tests that the defaulted
      // host port is not published.
      desiredCount: 2,
      launchType: 'EC2',
      serviceConnectConfiguration: {
        enabled: true,
        namespace: 'cdkl-sc.local',
        services: [
          {
            portName: 'frontend-api',
          },
        ],
      },
    });
  }
}

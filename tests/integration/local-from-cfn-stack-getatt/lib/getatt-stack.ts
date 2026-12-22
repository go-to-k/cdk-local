import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sqs from 'aws-cdk-lib/aws-sqs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Keep in sync with verify.sh's `BUSYBOX_IMAGE`. */
const BUSYBOX_IMAGE = 'public.ecr.aws/docker/library/busybox:1.36';

/** Use the host's arch: Lambda base images under CPU emulation fault intermittently. */
const HOST_ARCHITECTURE =
  process.arch === 'arm64' ? lambda.Architecture.ARM_64 : lambda.Architecture.X86_64;

class InnerStack extends cdk.NestedStack {
  public readonly queue: sqs.Queue;

  constructor(scope: Construct, id: string) {
    super(scope, id);
    this.queue = new sqs.Queue(this, 'InnerQueue');
  }
}

export class GetAttStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const queue = new sqs.Queue(this, 'Queue');
    // Read only by the task's Command, so no env read of the same attribute can fill the argv
    // element.
    const commandQueue = new sqs.Queue(this, 'CommandQueue');
    const inner = new InnerStack(this, 'Inner');

    new lambda.Function(this, 'Fn', {
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '..', 'lambda')),
      environment: {
        QUEUE_ARN: queue.queueArn,
        QUEUE_NAME: queue.queueName,
        QUEUE_URL_REF: queue.queueUrl,
      },
    });

    const task = new ecs.FargateTaskDefinition(this, 'Task');
    task.addContainer('probe', {
      image: ecs.ContainerImage.fromRegistry(BUSYBOX_IMAGE),
      essential: true,
      environment: {
        QUEUE_ARN: queue.queueArn,
        QUEUE_NAME: queue.queueName,
        INNER_QUEUE_ARN: inner.queue.queueArn,
      },
      command: [
        'sh',
        '-c',
        'echo "[probe] queue_arn=$QUEUE_ARN"; echo "[probe] queue_name=$QUEUE_NAME"; ' +
          'echo "[probe] inner_queue_arn=$INNER_QUEUE_ARN"; echo "[probe] arg=$0"',
        commandQueue.queueArn,
      ],
    });

    new cdk.CfnOutput(this, 'QueueArn', { value: queue.queueArn });
    new cdk.CfnOutput(this, 'QueueName', { value: queue.queueName });
    new cdk.CfnOutput(this, 'CommandQueueArn', { value: commandQueue.queueArn });
    new cdk.CfnOutput(this, 'InnerQueueArn', { value: inner.queue.queueArn });
  }
}

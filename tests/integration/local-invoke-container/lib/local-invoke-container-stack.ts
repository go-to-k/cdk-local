import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Use the host's arch to avoid emulation faults; the arch also drives `docker build`, so images
 * must be multi-arch.
 */
const HOST_ARCHITECTURE =
  process.arch === 'arm64' ? lambda.Architecture.ARM_64 : lambda.Architecture.X86_64;

export class LocalInvokeContainerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    new lambda.DockerImageFunction(this, 'EchoHandler', {
      code: lambda.DockerImageCode.fromImageAsset(path.join(__dirname, '../docker')),
      architecture: HOST_ARCHITECTURE,
      environment: {
        GREETING: 'hello',
      },
      timeout: cdk.Duration.seconds(10),
    });

    new lambda.DockerImageFunction(this, 'NonAwsBaseHandler', {
      code: lambda.DockerImageCode.fromImageAsset(
        path.join(__dirname, '../../_lib/non-aws-lambda-image')
      ),
      architecture: HOST_ARCHITECTURE,
      environment: {
        GREETING: 'from-non-aws-base',
      },
      timeout: cdk.Duration.seconds(10),
    });
  }
}

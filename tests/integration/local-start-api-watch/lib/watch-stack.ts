import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Keep HOST_ARCHITECTURE on every function: the x86_64 default is emulated on arm64 hosts, where
 * the Go RIE faults.
 */
const HOST_ARCHITECTURE =
  process.arch === 'arm64' ? lambda.Architecture.ARM_64 : lambda.Architecture.X86_64;

export class LocalStartApiWatchStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const pingHandler = new lambda.Function(this, 'PingHandler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda-ping')),
      timeout: cdk.Duration.seconds(10),
    });
    pingHandler.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.NONE });
  }
}

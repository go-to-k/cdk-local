import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface ConsumerStackProps extends cdk.StackProps {
  readonly exportName: string;
}

/** Use the host's arch: Lambda base images under CPU emulation fault intermittently. */
const HOST_ARCHITECTURE =
  process.arch === 'arm64' ? lambda.Architecture.ARM_64 : lambda.Architecture.X86_64;

export class ConsumerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: ConsumerStackProps) {
    super(scope, id, props);

    const fn = new lambda.Function(this, 'EchoSharedHandler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda')),
      timeout: cdk.Duration.seconds(10),
    });

    const cfnFn = fn.node.defaultChild as lambda.CfnFunction;
    cfnFn.addPropertyOverride('Environment.Variables.SHARED_VALUE', {
      'Fn::ImportValue': props.exportName,
    });
    cfnFn.addPropertyOverride('Environment.Variables.STATIC_VALUE', 'always-the-same');
  }
}

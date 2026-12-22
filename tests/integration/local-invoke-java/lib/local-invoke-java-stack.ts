import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Host arch on purpose: under emulation, the Go RIE in Lambda base images faults intermittently. */
const HOST_ARCHITECTURE =
  process.arch === 'arm64' ? lambda.Architecture.ARM_64 : lambda.Architecture.X86_64;

/** InlineHandler uses CfnFunction because CDK's Code.fromInline refuses Java at synth. */
export class LocalInvokeJavaStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // JVM cold start is slow: keep the raised timeout and memory.
    new lambda.Function(this, 'EchoHandler', {
      runtime: lambda.Runtime.JAVA_17,
      architecture: HOST_ARCHITECTURE,
      handler: 'Handler::handleRequest',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda')),
      environment: {
        GREETING: 'hello',
      },
      timeout: cdk.Duration.seconds(30),
      memorySize: 512,
    });

    const inlineRole = new iam.Role(this, 'InlineHandlerRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
      ],
    });

    new lambda.CfnFunction(this, 'InlineHandler', {
      runtime: 'java17',
      architectures: [HOST_ARCHITECTURE.name],
      handler: 'Handler::handleRequest',
      role: inlineRole.roleArn,
      code: {
        zipFile: '// Java does not actually accept inline source.',
      },
      timeout: 30,
      memorySize: 512,
    });
  }
}

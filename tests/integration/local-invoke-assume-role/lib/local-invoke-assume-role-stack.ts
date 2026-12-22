import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import type { Construct } from 'constructs';

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * Every function must use the host's arch: Lambda base images under CPU emulation fault
 * intermittently.
 */
const HOST_ARCHITECTURE =
  process.arch === 'arm64' ? lambda.Architecture.ARM_64 : lambda.Architecture.X86_64;

/**
 * The custom role also trusts the account root: CDK's default trusts only Lambda, so --assume-role
 * would be denied.
 */
export class LocalInvokeAssumeRoleStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const executionRole = new iam.Role(this, 'AssumableExecRole', {
      assumedBy: new iam.CompositePrincipal(
        new iam.ServicePrincipal('lambda.amazonaws.com'),
        new iam.AccountRootPrincipal(),
      ),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          'service-role/AWSLambdaBasicExecutionRole',
        ),
      ],
    });

    new lambda.Function(this, 'EchoIdentityHandler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(here, '..', 'lambda')),
      role: executionRole,
      timeout: cdk.Duration.seconds(15),
    });

    new cdk.CfnOutput(this, 'ExecRoleArn', {
      value: executionRole.roleArn,
      description: 'ARN of the role that the Lambda runs as and that --assume-role assumes',
    });
  }
}

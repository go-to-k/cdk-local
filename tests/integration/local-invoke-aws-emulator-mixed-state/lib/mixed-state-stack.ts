import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';

/** Use the host's arch: Lambda base images under CPU emulation fault intermittently. */
const HOST_ARCHITECTURE =
  process.arch === 'arm64' ? lambda.Architecture.ARM_64 : lambda.Architecture.X86_64;

const HANDLER = `exports.handler = async () => ({
  tableName: process.env.TABLE_NAME ?? 'unset',
  secretArn: process.env.SECRET_ARN ?? 'unset',
});`;

/**
 * Deployed twice under one name (emulator and real AWS): logical IDs stay fixed; no assets or
 * bootstrap.
 */
export class MixedStateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, { ...props, synthesizer: new cdk.BootstraplessSynthesizer() });
    const fixed = (c: Construct, logicalId: string): void =>
      (c.node.defaultChild as cdk.CfnResource).overrideLogicalId(logicalId);

    const table = new dynamodb.Table(this, 'Table', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    fixed(table, 'Table');
    const secret = new secretsmanager.Secret(this, 'Secret', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    fixed(secret, 'Secret');
    // Trusts this account too, because a bare --assume-role assumes it in real AWS.
    const role = new iam.Role(this, 'HandlerRole', {
      assumedBy: new iam.CompositePrincipal(
        new iam.ServicePrincipal('lambda.amazonaws.com'),
        new iam.AccountRootPrincipal()
      ),
    });
    fixed(role, 'HandlerRole');
    const environment = { TABLE_NAME: table.tableName, SECRET_ARN: secret.secretArn };
    const handler = new lambda.Function(this, 'Handler', {
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromInline(HANDLER),
      role,
      environment,
    });
    fixed(handler, 'Handler');
    const other = new lambda.Function(this, 'Other', {
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromInline(HANDLER),
      environment,
    });
    fixed(other, 'Other');
  }
}

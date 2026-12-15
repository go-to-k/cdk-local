import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';

/**
 * The host's own architecture for every function, so the container never runs
 * under emulation (see tests/unit/integ-fixture-host-architecture.test.ts).
 */
const HOST_ARCHITECTURE =
  process.arch === 'arm64' ? lambda.Architecture.ARM_64 : lambda.Architecture.X86_64;

/** Echoes the names the container saw; the integ compares them per copy. */
const HANDLER = `exports.handler = async () => ({
  tableName: process.env.TABLE_NAME ?? 'unset',
  secretArn: process.env.SECRET_ARN ?? 'unset',
});`;

/**
 * Deployed TWICE by verify.sh under one name: into AWS Emulator and to real
 * AWS. Fixed logical IDs, so the host state files verify.sh writes name the
 * same resources. No assets and no bootstrap: the emulator has no CDK
 * bootstrap stack.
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
    // Assumable by this account too: a bare --assume-role assumes it in real AWS.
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
    // A second workload, so an --env-vars section can except a service for
    // it alone (Handler then excepts none of its own).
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

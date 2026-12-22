import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Host arch on purpose: under emulation, the Go RIE in Lambda base images faults intermittently. */
const HOST_ARCHITECTURE =
  process.arch === 'arm64' ? lambda.Architecture.ARM_64 : lambda.Architecture.X86_64;

export class LocalStartApiFromCfnStackStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const table = new dynamodb.Table(this, 'MyTable', {
      partitionKey: { name: 'id', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // The password must match verify.sh's DYNREF_SECRET_PASSWORD.
    const dbSecret = new secretsmanager.Secret(this, 'DbSecret', {
      secretObjectValue: { password: cdk.SecretValue.unsafePlainText('dynref-api-pw-3b81d0') },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // The default must match verify.sh's NOECHO_PW_VALUE.
    const noEchoPw = new cdk.CfnParameter(this, 'NoEchoPw', {
      type: 'String',
      noEcho: true,
      default: 'noecho-api-pw-8e40c2',
    });

    const sibling = new lambda.Function(this, 'SiblingHandler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda')),
      timeout: cdk.Duration.seconds(10),
    });

    const echo = new lambda.Function(this, 'EchoHandler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda')),
      environment: {
        TABLE_NAME: table.tableName,
        SIBLING_ARN: sibling.functionArn,
        STATIC_VALUE: 'always-the-same',
        DYNREF_SECRET: dbSecret.secretValueFromJson('password').unsafeUnwrap(),
        NOECHO_PW: noEchoPw.valueAsString,
      },
      timeout: cdk.Duration.seconds(10),
    });

    echo.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.NONE });
  }
}

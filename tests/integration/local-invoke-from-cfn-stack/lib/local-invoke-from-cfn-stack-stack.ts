import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { integScopedName } from '../../_lib/stack-name.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * verify.sh creates this SSM parameter before `cdk deploy`. Keep the name in sync with its
 * SSM_PARAM_NAME.
 */
const SSM_DB_HOST_PARAM = integScopedName('/cdkl-integ/invoke-from-cfn-stack/db-host');

/**
 * Keep in sync with verify.sh's SSM_API_KEY_PARAM. It becomes a SecureString only after deploy, as
 * CFn rejects SecureString for Value<String>.
 */
const SSM_API_KEY_PARAM = integScopedName('/cdkl-integ/invoke-from-cfn-stack/api-key');

const SSM_GONE_PARAM = integScopedName('/cdkl-integ/invoke-from-cfn-stack/dynref-gone');

const SSM_LIST_PARAM = integScopedName('/cdkl-integ/invoke-from-cfn-stack/list');

const SSM_AMI_PARAM = '/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64';

/** Must match verify.sh's DYNREF_SECRET_PASSWORD. */
const DYNREF_SECRET_PASSWORD = 'dynref-pw-7c1e94';

/** Host arch on purpose: under emulation, the Go RIE in Lambda base images faults intermittently. */
const HOST_ARCHITECTURE =
  process.arch === 'arm64' ? lambda.Architecture.ARM_64 : lambda.Architecture.X86_64;

export class LocalInvokeFromCfnStackStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const dbSecret = new secretsmanager.Secret(this, 'DbSecret', {
      secretObjectValue: { password: cdk.SecretValue.unsafePlainText(DYNREF_SECRET_PASSWORD) },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Keep noEcho: --from-cfn-stack must fill this Ref from the deployed env and keep it off the
    // docker argv. The default must match verify.sh.
    const noEchoPw = new cdk.CfnParameter(this, 'NoEchoPw', {
      type: 'String',
      noEcho: true,
      default: 'noecho-pw-51d2a7',
    });

    const table = new dynamodb.Table(this, 'MyTable', {
      partitionKey: { name: 'id', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const sibling = new lambda.Function(this, 'SiblingHandler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda')),
      timeout: cdk.Duration.seconds(10),
    });

    const ssmList = ssm.StringListParameter.valueForTypedListParameter(this, SSM_LIST_PARAM);

    new lambda.Function(this, 'EchoTableHandler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda')),
      environment: {
        TABLE_NAME: table.tableName,
        SIBLING_ARN: sibling.functionArn,
        STATIC_VALUE: 'always-the-same',
        DB_HOST: ssm.StringParameter.valueForStringParameter(this, SSM_DB_HOST_PARAM),
        API_KEY: ssm.StringParameter.valueForStringParameter(this, SSM_API_KEY_PARAM),
        DOCKER_CONFIG: ssm.StringParameter.valueForStringParameter(this, SSM_API_KEY_PARAM),
        DYNREF_SECRET: dbSecret.secretValueFromJson('password').unsafeUnwrap(),
        DYNREF_SECRET_STAGE: cdk.Fn.join('', [
          '{{resolve:secretsmanager:',
          dbSecret.secretArn,
          ':SecretString:password:AWSCURRENT}}',
        ]),
        DYNREF_SSM: `{{resolve:ssm:${SSM_DB_HOST_PARAM}}}`,
        NOECHO_PW: noEchoPw.valueAsString,
        LIST_SECOND: cdk.Fn.select(1, ssmList),
        LIST_JOINED: cdk.Fn.join(';', ssmList),
        AMI_ID: ssm.StringParameter.valueForTypedStringParameterV2(
          this,
          SSM_AMI_PARAM,
          ssm.ParameterValueType.AWS_EC2_IMAGE_ID
        ),
        STACK_NAME_REF: cdk.Aws.STACK_NAME,
        STACK_NAME_SUB: cdk.Fn.sub('${AWS::StackName}-sub'),
      },
      timeout: cdk.Duration.seconds(10),
    });

    new lambda.Function(this, 'DynrefMissingHandler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda')),
      environment: { DYNREF_GONE: `{{resolve:ssm:${SSM_GONE_PARAM}}}` },
      timeout: cdk.Duration.seconds(10),
    });
  }
}

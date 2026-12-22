import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as appsync from 'aws-cdk-lib/aws-appsync';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';

export interface ExportNames {
  readonly apiKey: string;
  readonly plain: string;
  readonly secretArn: string;
}

export interface ProducerStackProps extends cdk.StackProps {
  readonly exportNames: ExportNames;
}

export const PLAIN_VALUE = 'plain-export-value-v1';

export const DB_SECRET_VALUE = 'integ-db-secret-value-v1';

/** Nested on purpose: the ARN is re-exported through a nested output, which must still resolve. */
class SecretNestedStack extends cdk.NestedStack {
  readonly secret: secretsmanager.Secret;

  constructor(scope: Construct, id: string) {
    super(scope, id);
    this.secret = new secretsmanager.Secret(this, 'DbSecret', {
      secretStringValue: cdk.SecretValue.unsafePlainText(DB_SECRET_VALUE),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
  }
}

export class ProducerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: ProducerStackProps) {
    super(scope, id, props);

    const api = new appsync.CfnGraphQLApi(this, 'Api', {
      name: `${id}-api`,
      authenticationType: 'API_KEY',
    });
    const apiKey = new appsync.CfnApiKey(this, 'ApiKey', { apiId: api.attrApiId });

    new cdk.CfnOutput(this, 'ApiKeyExport', {
      value: apiKey.attrApiKey,
      exportName: props.exportNames.apiKey,
    });
    new cdk.CfnOutput(this, 'PlainExport', {
      value: PLAIN_VALUE,
      exportName: props.exportNames.plain,
    });

    const nested = new SecretNestedStack(this, 'SecretNested');
    new cdk.CfnOutput(this, 'SecretArnExport', {
      value: nested.secret.secretArn,
      exportName: props.exportNames.secretArn,
    });
  }
}

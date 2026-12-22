import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as s3assets from 'aws-cdk-lib/aws-s3-assets';
import { CfnWebFunction, CfnWebFunctionRevision } from 'aws-cdk-lib/aws-lambda';
import type { Construct } from 'constructs';

const here = path.dirname(fileURLToPath(import.meta.url));

/** Must stay in sync with verify.sh. */
export const SHARED_VALUE = 'shared-from-webfn-producer';

export interface ProducerStackProps extends cdk.StackProps {
  readonly exportName: string;
  readonly parameterName: string;
}

/**
 * The SSM parameter is required: the CDK CLI skips a stack with no resources, so the export would
 * not exist.
 */
export class ProducerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: ProducerStackProps) {
    super(scope, id, props);
    const shared = new ssm.StringParameter(this, 'SharedParam', {
      parameterName: props.parameterName,
      stringValue: SHARED_VALUE,
    });
    new cdk.CfnOutput(this, 'SharedValue', {
      value: shared.stringValue,
      exportName: props.exportName,
    });
  }
}

export interface WebFunctionConsumerStackProps extends cdk.StackProps {
  readonly exportName: string;
  readonly functionName: string;
  /**
   * The Lambda Web service reads code as lambda.amazonaws.com, which the CDK bootstrap asset
   * bucket does not grant.
   */
  readonly codeBucket?: string;
  readonly codeVersion?: string;
}

/**
 * The execution role also trusts the account root so developer credentials can assume it via bare
 * --assume-role.
 */
export class WebFunctionConsumerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: WebFunctionConsumerStackProps) {
    super(scope, id, props);

    const code = new s3assets.Asset(this, 'Code', { path: path.join(here, '..', 'web') });
    const refParam = new ssm.StringParameter(this, 'RefParam', {
      stringValue: 'the-value-is-irrelevant-the-name-is-asserted',
    });
    const role = new iam.Role(this, 'ExecutionRole', {
      assumedBy: new iam.CompositePrincipal(
        new iam.ServicePrincipal('lambda.amazonaws.com'),
        new iam.AccountRootPrincipal()
      ),
      // A non-root Path on purpose: the bare --assume-role ARN must carry it.
      path: '/webfn-from-cfn/',
    });

    const fn = new CfnWebFunction(this, 'WebFn', { functionName: props.functionName });
    new CfnWebFunctionRevision(this, 'Rev', {
      functionName: fn.ref,
      buildConfig: {
        // Keep the key as the asset's `<hash>.zip` so cdkl still matches the staged asset in
        // cdk.out.
        codeConfig: {
          s3Object: {
            bucket: props.codeBucket ?? code.s3BucketName,
            key: code.s3ObjectKey,
            ...(props.codeVersion !== undefined && { versionId: props.codeVersion }),
          },
        },
        runtimeConfig: { runtime: 'nodejs24.x' },
      },
      serviceConfig: {
        executionRoleArn: role.roleArn,
        environmentVariables: {
          STATIC_VALUE: 'always-the-same',
          REF_VALUE: refParam.parameterName,
          IMPORTED_VALUE: cdk.Fn.importValue(props.exportName),
          GETATT_VALUE: role.roleArn,
        },
      },
    });
    // verify.sh reads this output to upload the code under the asset key.
    new cdk.CfnOutput(this, 'CodeKey', { value: code.s3ObjectKey });
  }
}

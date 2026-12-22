import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as s3assets from 'aws-cdk-lib/aws-s3-assets';
import { CfnMicrovmImage } from 'aws-cdk-lib/aws-lambda';
import type { Construct } from 'constructs';

const here = path.dirname(fileURLToPath(import.meta.url));

/** Must stay in sync with verify.sh. */
export const SHARED_VALUE = 'shared-from-microvm-producer';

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

export interface MicrovmConsumerStackProps extends cdk.StackProps {
  readonly exportName: string;
  readonly imageName: string;
  readonly baseImageVersion: string;
}

export class MicrovmConsumerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: MicrovmConsumerStackProps) {
    super(scope, id, props);

    const code = new s3assets.Asset(this, 'Code', { path: path.join(here, '..', 'app') });
    const refParam = new ssm.StringParameter(this, 'RefParam', {
      stringValue: 'the-value-is-irrelevant-the-name-is-asserted',
    });
    const buildRole = new iam.Role(this, 'BuildRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    });
    // The image build assumes the role with session tags.
    buildRole.assumeRolePolicy?.addStatements(
      new iam.PolicyStatement({
        actions: ['sts:TagSession'],
        principals: [new iam.ServicePrincipal('lambda.amazonaws.com')],
      })
    );
    code.grantRead(buildRole);
    buildRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents'],
        resources: ['*'],
      })
    );

    const env: Record<string, string> = {
      STATIC_VALUE: 'always-the-same',
      REF_VALUE: refParam.parameterName,
      IMPORTED_VALUE: cdk.Fn.importValue(props.exportName),
      GETATT_VALUE: buildRole.roleArn,
    };
    const image = new CfnMicrovmImage(this, 'Image', {
      name: props.imageName,
      description: 'cdkl start-microvm --from-cfn-stack fixture image',
      baseImageArn: cdk.Fn.sub('arn:${AWS::Partition}:lambda:${AWS::Region}:aws:microvm-image:al2023-1'),
      baseImageVersion: props.baseImageVersion,
      buildRoleArn: buildRole.roleArn,
      codeArtifact: { uri: code.s3ObjectUrl },
      cpuConfigurations: [{ architecture: 'ARM_64' }],
      resources: [{ minimumMemoryInMiB: 2048 }],
      additionalOsCapabilities: [],
      egressNetworkConnectors: [],
      logging: {},
      environmentVariables: Object.entries(env).map(([key, value]) => ({ key, value })),
      hooks: {
        port: 9001,
        microvmImageHooks: { ready: 'ENABLED', readyTimeoutInSeconds: 300 },
      },
    });
    // The build reads the asset with the role's policy, so the policy must exist first.
    image.node.addDependency(buildRole);
  }
}

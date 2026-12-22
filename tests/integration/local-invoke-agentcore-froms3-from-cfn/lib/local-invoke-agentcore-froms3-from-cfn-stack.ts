import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import { Construct } from 'constructs';
import {
  Runtime,
  AgentRuntimeArtifact,
  AgentCoreRuntime,
} from 'aws-cdk-lib/aws-bedrockagentcore';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export class LocalInvokeAgentCoreFromS3FromCfnStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const bundleBucket = new s3.Bucket(this, 'BundleBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    new cdk.CfnOutput(this, 'BundleBucketName', {
      value: bundleBucket.bucketName,
      description: 'Physical name of the fromS3 bundle bucket (Ref target).',
    });

    // The `bundles/agent.zip` key the Runtime uses comes from verify.sh staging
    // `bundle-source/agent.zip`.
    const bundleDeployment = new s3deploy.BucketDeployment(this, 'BundleUpload', {
      sources: [s3deploy.Source.asset(path.join(__dirname, '../bundle-source'))],
      destinationBucket: bundleBucket,
      destinationKeyPrefix: 'bundles',
    });

    const runtime = new Runtime(this, 'S3Agent', {
      agentRuntimeArtifact: AgentRuntimeArtifact.fromS3(
        { bucketName: bundleBucket.bucketName, objectKey: 'bundles/agent.zip' },
        AgentCoreRuntime.PYTHON_3_12,
        ['app.py']
      ),
      environmentVariables: { GREETING: 'hello-from-s3-ref' },
    });
    // The Runtime validates that the bundle exists at create time, so it must wait for the upload.
    runtime.node.addDependency(bundleDeployment);
  }
}

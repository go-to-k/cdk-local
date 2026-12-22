import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import {
  Runtime,
  AgentRuntimeArtifact,
  AgentCoreRuntime,
} from 'aws-cdk-lib/aws-bedrockagentcore';

export interface LocalInvokeAgentCoreFromS3StackProps extends cdk.StackProps {
  readonly bundleBucket: string;
  readonly bundleKey: string;
}

export class LocalInvokeAgentCoreFromS3Stack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: LocalInvokeAgentCoreFromS3StackProps) {
    super(scope, id, props);

    new Runtime(this, 'S3Agent', {
      agentRuntimeArtifact: AgentRuntimeArtifact.fromS3(
        { bucketName: props.bundleBucket, objectKey: props.bundleKey },
        AgentCoreRuntime.PYTHON_3_12,
        ['app.py']
      ),
      environmentVariables: { GREETING: 'hello-from-s3' },
    });
  }
}

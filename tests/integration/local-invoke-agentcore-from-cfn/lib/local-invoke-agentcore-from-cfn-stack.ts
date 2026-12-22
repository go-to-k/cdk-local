import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import { Platform } from 'aws-cdk-lib/aws-ecr-assets';
import {
  Runtime,
  AgentRuntimeArtifact,
  RuntimeAuthorizerConfiguration,
} from 'aws-cdk-lib/aws-bedrockagentcore';
import { integScopedName } from '../../_lib/stack-name.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** verify.sh must create it before deploy. Keep in sync with its GREETING_PARAM. */
const SSM_GREETING_PARAM = integScopedName('/cdkl-integ/invoke-agentcore-from-cfn/greeting');

/**
 * Created as String (CFn rejects SecureString here), swapped after deploy. Keep in sync with
 * verify.sh's API_KEY_PARAM.
 */
const SSM_API_KEY_PARAM = integScopedName('/cdkl-integ/invoke-agentcore-from-cfn/api-key');

export class LocalInvokeAgentCoreFromCfnStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // One artifact per Runtime: a shared one grants ECR pull only to the first Runtime's role.
    const newArtifact = () =>
      AgentRuntimeArtifact.fromAsset(path.join(__dirname, '../agent'), {
        platform: Platform.LINUX_ARM64,
      });

    const pool = new cognito.UserPool(this, 'Pool', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const client = pool.addClient('Client', { authFlows: { adminUserPassword: true } });
    new Runtime(this, 'JwtAgent', {
      agentRuntimeArtifact: newArtifact(),
      authorizerConfiguration: RuntimeAuthorizerConfiguration.usingCognito(pool, [client]),
      environmentVariables: { STATIC_VALUE: 'always-the-same' },
    });
    new cdk.CfnOutput(this, 'PoolId', { value: pool.userPoolId });
    new cdk.CfnOutput(this, 'ClientId', { value: client.userPoolClientId });

    new Runtime(this, 'EchoAgent', {
      agentRuntimeArtifact: newArtifact(),
      environmentVariables: {
        STATIC_VALUE: 'always-the-same',
        GREETING: ssm.StringParameter.valueForStringParameter(this, SSM_GREETING_PARAM),
        API_KEY: ssm.StringParameter.valueForStringParameter(this, SSM_API_KEY_PARAM),
      },
    });
  }
}

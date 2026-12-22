import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { integScopedName } from '../../_lib/stack-name.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** SSM parameter names are account+region global, so the prefix is lane-scoped. */
const SSM_PARAM_PREFIX = integScopedName('/cdkl-ls');

/**
 * Must exceed 100, the DescribeStackResources cap. Short parameter names keep the Lambda env under
 * 4 KB.
 */
const PARAM_COUNT = 105;

/** Use the host's arch: Lambda base images under CPU emulation fault intermittently. */
const HOST_ARCHITECTURE =
  process.arch === 'arm64' ? lambda.Architecture.ARM_64 : lambda.Architecture.X86_64;

export class LocalInvokeFromCfnStackLargeStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const environment: Record<string, string> = {
      STATIC_VALUE: 'always-the-same',
    };

    for (let i = 0; i < PARAM_COUNT; i++) {
      const suffix = String(i).padStart(3, '0');
      const param = new ssm.CfnParameter(this, `Param${suffix}`, {
        type: 'String',
        name: `${SSM_PARAM_PREFIX}/p${suffix}`,
        value: `value-${suffix}`,
      });
      // Use `param.ref`, not the literal name, so the value goes through the --from-cfn-stack
      // substituter.
      environment[`P${suffix}`] = param.ref;
    }

    new lambda.Function(this, 'CountParamsHandler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda')),
      environment,
      timeout: cdk.Duration.seconds(10),
    });
  }
}

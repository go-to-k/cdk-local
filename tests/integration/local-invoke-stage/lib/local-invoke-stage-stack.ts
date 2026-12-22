import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as integrations from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import type { Construct } from 'constructs';

const here = path.dirname(fileURLToPath(import.meta.url));

/** Host arch on purpose: under emulation, the Go RIE in Lambda base images faults intermittently. */
const HOST_ARCHITECTURE =
  process.arch === 'arm64' ? lambda.Architecture.ARM_64 : lambda.Architecture.X86_64;

export interface MarkerStackProps extends cdk.StackProps {
  marker: string;
  withImage?: boolean;
  idPrefix?: string;
}

/**
 * Without `idPrefix`, every instance must use the same construct ids, so stacks get identical
 * logical ids, as a `cdk.Stage` deployed twice does.
 */
export class MarkerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: MarkerStackProps) {
    super(scope, id, props);

    const p = props.idPrefix ?? '';
    const fn = new lambda.Function(this, `${p}Handler`, {
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(here, '..', 'lambda')),
      environment: { MARKER: props.marker },
    });

    if (props.withImage) {
      new lambda.DockerImageFunction(this, 'ImageHandler', {
        architecture: HOST_ARCHITECTURE,
        code: lambda.DockerImageCode.fromImageAsset(path.join(here, '..', 'docker')),
        environment: { MARKER: `${props.marker}-image` },
      });
    }

    const api = new apigwv2.HttpApi(this, `${p}HttpApi`);
    api.addRoutes({
      path: '/marker',
      methods: [apigwv2.HttpMethod.GET],
      integration: new integrations.HttpLambdaIntegration(`${p}Integration`, fn),
    });
  }
}

export class InnerStage extends cdk.Stage {
  constructor(scope: Construct, id: string, props?: cdk.StageProps) {
    super(scope, id, props);
    new MarkerStack(this, 'Api', { marker: 'api', withImage: true });
    new MarkerStack(this, 'ApiV2', { marker: 'apiv2' });
  }
}

export class OuterStage extends cdk.Stage {
  constructor(scope: Construct, id: string, props?: cdk.StageProps) {
    super(scope, id, props);
    new InnerStage(this, 'Inner');
  }
}

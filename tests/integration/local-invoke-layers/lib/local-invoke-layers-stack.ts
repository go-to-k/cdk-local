import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Host arch on purpose: under emulation, the Go RIE in Lambda base images faults intermittently. */
const HOST_ARCHITECTURE =
  process.arch === 'arm64' ? lambda.Architecture.ARM_64 : lambda.Architecture.X86_64;

export class LocalInvokeLayersStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const greetingsA = new lambda.LayerVersion(this, 'GreetingsA', {
      code: lambda.Code.fromAsset(path.join(__dirname, '../layers/greetings-a')),
      compatibleRuntimes: [lambda.Runtime.NODEJS_20_X],
      description: 'Layer A — exports greet() that returns a from-layer-A: prefix',
    });

    const greetingsB = new lambda.LayerVersion(this, 'GreetingsB', {
      code: lambda.Code.fromAsset(path.join(__dirname, '../layers/greetings-b')),
      compatibleRuntimes: [lambda.Runtime.NODEJS_20_X],
      description: 'Layer B — same path as A but returns a from-layer-B: prefix (last-wins)',
    });

    const counters = new lambda.LayerVersion(this, 'Counters', {
      code: lambda.Code.fromAsset(path.join(__dirname, '../layers/counters')),
      compatibleRuntimes: [lambda.Runtime.NODEJS_20_X],
      description: 'Layer C — disjoint path; proves multi-layer stacking',
    });

    new lambda.Function(this, 'EchoHandler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda')),
      // Order matters: GreetingsB must follow GreetingsA so it wins on the shared `util-greetings`
      // path.
      layers: [greetingsA, greetingsB, counters],
      timeout: cdk.Duration.seconds(10),
    });
  }
}

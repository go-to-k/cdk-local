import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import type { Construct } from 'constructs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export class LocalStartCloudFrontKvsFromCfnStackStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // Keep outside the withDistribution gate: the logical id must match between the deployed and
    // local synths.
    const routesKvs = new cloudfront.KeyValueStore(this, 'RoutesKvs', {
      source: cloudfront.ImportSource.fromInline(
        JSON.stringify({ data: [{ key: '/go', value: '/foo/index.html' }] })
      ),
    });

    if (!this.node.tryGetContext('withDistribution')) return;

    const bucket = new s3.Bucket(this, 'SiteBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    new s3deploy.BucketDeployment(this, 'DeploySite', {
      sources: [s3deploy.Source.asset(path.join(__dirname, '..', 'site'))],
      destinationBucket: bucket,
    });

    const kvsRewrite = new cloudfront.Function(this, 'KvsRewriteFn', {
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      keyValueStore: routesKvs,
      code: cloudfront.FunctionCode.fromInline(
        [
          "import cf from 'cloudfront';",
          'const store = cf.kvs();',
          'async function handler(event) {',
          '  var request = event.request;',
          '  try {',
          '    request.uri = await store.get(request.uri);',
          '  } catch (e) {}',
          '  return request;',
          '}',
        ].join('\n')
      ),
    });

    new cloudfront.Distribution(this, 'SiteDist', {
      defaultRootObject: 'index.html',
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(bucket),
        functionAssociations: [
          { function: kvsRewrite, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST },
        ],
      },
    });
  }
}

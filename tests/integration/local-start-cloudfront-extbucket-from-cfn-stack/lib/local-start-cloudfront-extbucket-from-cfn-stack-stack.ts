import * as cdk from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';

export class LocalStartCloudFrontExtBucketFromCfnStackStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const bucket = new s3.Bucket(this, 'SiteBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    new cdk.CfnOutput(this, 'BucketName', { value: bucket.bucketName });

    new cloudfront.CfnDistribution(this, 'Dist', {
      distributionConfig: {
        enabled: true,
        defaultRootObject: 'index.html',
        origins: [
          {
            id: 'o1',
            // Keep the bucket name a Sub variable: it forces the GetDistributionConfig fallback.
            domainName: cdk.Fn.sub('${BN}.s3.${AWS::Region}.amazonaws.com', {
              BN: bucket.bucketName,
            }),
            s3OriginConfig: { originAccessIdentity: '' },
          },
        ],
        defaultCacheBehavior: {
          targetOriginId: 'o1',
          viewerProtocolPolicy: 'allow-all',
          forwardedValues: { queryString: false },
        },
        customErrorResponses: [
          { errorCode: 403, responseCode: 200, responsePagePath: '/index.html' },
        ],
      },
    });
  }
}

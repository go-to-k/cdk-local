#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { LocalStartCloudFrontEdgeStack } from '../lib/local-start-cloudfront-edge-stack.ts';

const app = new cdk.App();

new LocalStartCloudFrontEdgeStack(app, 'CdkLocalStartCloudFrontEdgeFixture', {
  env: { region: 'us-east-1' },
  description: 'Fixture stack for cdkl start-cloudfront Lambda@Edge integ test (#400)',
});

// The unrelated second stack is deliberate: it makes a bare-logical-id lookup of the edge function
// ambiguous.
const other = new cdk.Stack(app, 'CdkLocalStartCloudFrontEdgeUnrelated', {
  env: { region: 'us-east-1' },
});
new sqs.Queue(other, 'Unrelated');

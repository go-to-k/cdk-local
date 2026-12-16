#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { GetAttStack } from '../lib/getatt-stack.ts';
import { integStackName } from '../../_lib/stack-name.ts';

const app = new cdk.App();

new GetAttStack(app, integStackName('CdkLocalFromCfnGetAtt'), {
  description:
    'cdk-local integ: a Lambda and an ECS task reading Fn::GetAtt values, read back under --from-cfn-stack.',
});

#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { MixedStateStack } from '../lib/mixed-state-stack.ts';
import { integStackName } from '../../_lib/stack-name.ts';

const app = new cdk.App();

new MixedStateStack(app, integStackName('CdkLocalEmuMixedStateFixture'), {
  description: 'Fixture stack for the AWS Emulator mixed-mode state-source integ test',
});

#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ProducerStack } from '../lib/producer-stack.ts';
import { ConsumerStack } from '../lib/consumer-stack.ts';
import { integStackName, integScopedName } from '../../_lib/stack-name.ts';

const app = new cdk.App();

const EXPORT_NAME = integScopedName('cdkl-multi-stack-shared-value');

const producer = new ProducerStack(app, integStackName('CdkLocalInvokeMultiStackProducer'), {
  description: 'Producer stack: emits an SSM Parameter and exports its name via Fn::ImportValue.',
  exportName: EXPORT_NAME,
});

new ConsumerStack(app, integStackName('CdkLocalInvokeMultiStackConsumer'), {
  description: 'Consumer stack: Lambda env reads producer export via Fn::ImportValue.',
  exportName: EXPORT_NAME,
}).addDependency(producer);

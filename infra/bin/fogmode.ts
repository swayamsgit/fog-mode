#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { FogModeStack } from '../lib/fogmode-stack';

const app = new cdk.App();
new FogModeStack(app, 'FogModeStack', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION ?? 'ap-south-1',
  },
  description: 'Fog Mode: the always-on connection watcher (EventBridge, Lambda, DynamoDB, SNS)',
  // cdk deploy -c alertEmail=you@example.com subscribes a real address to the alert topic.
  alertEmail: app.node.tryGetContext('alertEmail'),
});

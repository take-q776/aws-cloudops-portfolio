#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib/core';
import { AwsCloudopsPortfolioStack } from '../lib/aws-cloudops-portfolio-stack';

const app = new cdk.App();
new AwsCloudopsPortfolioStack(app, 'CloudOpsLabStack', {
  // 設計書に従い東京リージョンに固定する。アカウントはデプロイ時に解決する。
  env: { region: 'ap-northeast-1' },
});

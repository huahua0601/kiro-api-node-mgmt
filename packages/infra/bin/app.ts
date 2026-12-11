#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { KiroNodeMgmtStack } from '../lib/stack';

/**
 * 部署参数通过 CDK context 传入（-c key=value，或写在 cdk.context.json 里）：
 *   stackName            栈名，默认 KiroNodeMgmt
 *   availabilityZones    逗号分隔的可用区名；scripts/deploy.sh 会自动选择并写入 cdk.context.json
 *   entryDomainName      统一出口的自定义域名
 *   entryCertificateArn  自定义域名的 ACM 证书（us-east-1）
 *   githubRepo           允许用 GitHub Actions 推送镜像的仓库（owner/repo）
 *   githubOidcProviderArn 账号里已有的 GitHub OIDC 身份提供商 ARN
 */
const app = new cdk.App();
const context = (key: string): string | undefined => {
  const value = app.node.tryGetContext(key);
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
};

const availabilityZones = context('availabilityZones')
  ?.split(',')
  .map((zone) => zone.trim())
  .filter(Boolean);

new KiroNodeMgmtStack(app, context('stackName') ?? 'KiroNodeMgmt', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
  description: 'AIClient2API node & Kiro account management (serverless control plane)',
  availabilityZones,
  entryDomainName: context('entryDomainName'),
  entryCertificateArn: context('entryCertificateArn'),
  githubRepo: context('githubRepo'),
  githubOidcProviderArn: context('githubOidcProviderArn'),
});

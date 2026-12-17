function read(name: string, fallback?: string): string {
  const value = process.env[name];
  if (value !== undefined && value !== '') return value;
  if (fallback !== undefined) return fallback;
  throw new Error(`Missing environment variable ${name}`);
}

/** Lambda 运行环境配置，全部由 CDK 注入。用 getter 延迟读取，便于单元测试。 */
export const env = {
  get region() {
    return read('AWS_REGION', 'us-east-1');
  },
  get stackName() {
    return read('STACK_NAME', 'KiroNodeMgmt');
  },
  get tableName() {
    return read('TABLE_NAME');
  },
  get secretsTableName() {
    return read('SECRETS_TABLE_NAME');
  },
  get nodeSubnetIds() {
    return read('NODE_SUBNET_IDS').split(',').filter(Boolean);
  },
  get nodeSecurityGroupId() {
    return read('NODE_SECURITY_GROUP_ID');
  },
  get nodeInstanceProfileArn() {
    return read('NODE_INSTANCE_PROFILE_ARN');
  },
  get nodeRoleName() {
    return read('NODE_ROLE_NAME');
  },
  /** 镜像构建机使用的安全组（没有入站规则）与实例配置文件 */
  get builderSecurityGroupId() {
    return read('BUILDER_SECURITY_GROUP_ID');
  },
  get builderInstanceProfileArn() {
    return read('BUILDER_INSTANCE_PROFILE_ARN');
  },
  get targetGroupArn() {
    return read('TARGET_GROUP_ARN');
  },
  get ecrRepositoryName() {
    return read('ECR_REPOSITORY_NAME');
  },
  get ecrRepositoryUri() {
    return read('ECR_REPOSITORY_URI');
  },
  get artifactsBucket() {
    return read('ARTIFACTS_BUCKET');
  },
  get agentKey() {
    return read('AGENT_KEY', 'agent/agent.js');
  },
  get agentVersion() {
    return read('AGENT_VERSION', 'dev');
  },
  get agentSha256() {
    return read('AGENT_SHA256', '');
  },
  /** 节点代理访问的 API 地址（不带结尾斜杠） */
  get apiEndpoint() {
    return read('API_ENDPOINT').replace(/\/+$/, '');
  },
  /** 统一出口地址 */
  get entryUrl() {
    return read('ENTRY_URL').replace(/\/+$/, '');
  },
  get containerLogGroup() {
    return read('CONTAINER_LOG_GROUP');
  },
  get alertTopicArn() {
    return read('ALERT_TOPIC_ARN', '');
  },
};

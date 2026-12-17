import {
  APP_PORT,
  DEFAULT_LOG_LEVEL,
  KIRO_PROVIDER_TYPE,
  isLogLevel,
  type AppConfigOverrides,
  type LogLevel,
  type NodeRecord,
  type Settings,
} from '@kiro-mgmt/shared';
import { sha256Hex } from '@kiro-mgmt/shared/node';
import { stableStringify } from '@kiro-mgmt/shared';
import { env } from './env';

/**
 * 不允许通过“配置覆盖”修改的 AIClient2API 配置项：前四个由系统固定，
 * LOG_LEVEL 有专门的设置（默认等级 + 单个节点的等级）。
 */
export const PROTECTED_CONFIG_KEYS = ['REQUIRED_API_KEY', 'SERVER_PORT', 'HOST', 'PROVIDER_POOLS_FILE_PATH', 'LOG_LEVEL'];

/** 系统下发给每个节点的基础配置（API Key 另行注入） */
export const BASE_APP_CONFIG: Record<string, unknown> = {
  SERVER_PORT: APP_PORT,
  HOST: '0.0.0.0',
  MODEL_PROVIDER: KIRO_PROVIDER_TYPE,
  PROVIDER_POOLS_FILE_PATH: 'configs/provider_pools.json',
  // 令牌临近过期时由节点主动刷新
  CRON_REFRESH_TOKEN: true,
  CRON_NEAR_MINUTES: 15,
  REQUEST_MAX_RETRIES: 3,
  MAX_ERROR_COUNT: 10,
  PROMPT_LOG_MODE: 'none',
  // 节点代理通过本机管理接口登录，放宽两次登录的最小间隔
  LOGIN_MIN_INTERVAL: 1000,
  UI_ENABLED: true,
};

export function sanitizeAppConfig(overrides: AppConfigOverrides | undefined): AppConfigOverrides {
  const clean: AppConfigOverrides = {};
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (PROTECTED_CONFIG_KEYS.includes(key)) continue;
    clean[key] = value;
  }
  return clean;
}

/** 节点容器实际使用的日志等级：节点自己的设置优先，否则用默认等级 */
export function effectiveLogLevel(settings: Settings, node?: Pick<NodeRecord, 'logLevel'>): LogLevel {
  if (isLogLevel(node?.logLevel)) return node.logLevel;
  return isLogLevel(settings.logLevel) ? settings.logLevel : DEFAULT_LOG_LEVEL;
}

/** 生成写入节点 configs/config.json 的完整内容及其哈希 */
export function buildAppConfig(
  settings: Settings,
  node?: Pick<NodeRecord, 'logLevel'>,
): { config: Record<string, unknown>; configHash: string } {
  const config: Record<string, unknown> = {
    ...BASE_APP_CONFIG,
    ...sanitizeAppConfig(settings.appConfig),
    LOG_LEVEL: effectiveLogLevel(settings, node),
    REQUIRED_API_KEY: settings.apiKey,
    SERVER_PORT: APP_PORT,
    HOST: '0.0.0.0',
    PROVIDER_POOLS_FILE_PATH: 'configs/provider_pools.json',
  };
  return { config, configHash: sha256Hex(stableStringify(config)) };
}

/** 节点代理的本地配置（写入 /etc/kiro-node-agent/config.json），不含任何密钥 */
export function buildAgentConfig(): Record<string, unknown> {
  return {
    apiUrl: env.apiEndpoint,
    region: env.region,
    ecrRegistry: env.ecrRepositoryUri.split('/')[0],
  };
}

/**
 * EC2 首次启动脚本：安装 Docker 与 Node.js，下载节点代理并注册为 systemd 服务。
 * 脚本里没有密钥；代理用实例角色向控制面认证。
 */
export function buildUserData(): string {
  const registry = env.ecrRepositoryUri.split('/')[0];
  const agentConfig = JSON.stringify(buildAgentConfig(), null, 2);
  return `#!/bin/bash
set -uo pipefail
exec > >(tee -a /var/log/kiro-node-bootstrap.log) 2>&1
echo "[bootstrap] start $(date -Is)"

retry() {
  local n=0
  until "$@"; do
    n=$((n + 1))
    if [ "$n" -ge 8 ]; then echo "[bootstrap] failed: $*"; return 1; fi
    sleep $((n * 5))
  done
}

retry dnf install -y docker amazon-ecr-credential-helper
retry dnf install -y nodejs22 || retry dnf install -y nodejs20 || retry dnf install -y nodejs
systemctl enable --now docker

mkdir -p /root/.docker /opt/kiro-node-agent /etc/kiro-node-agent /var/lib/kiro-node
cat > /root/.docker/config.json <<'EOF'
{ "credHelpers": { "${registry}": "ecr-login" } }
EOF

cat > /etc/kiro-node-agent/config.json <<'EOF'
${agentConfig}
EOF

retry aws s3 cp "s3://${env.artifactsBucket}/${env.agentKey}" /opt/kiro-node-agent/agent.js --region ${env.region}

NODE_BIN="$(command -v node || command -v node-22 || command -v node-20 || true)"
if [ -z "$NODE_BIN" ]; then echo "[bootstrap] node not found"; exit 1; fi

cat > /etc/systemd/system/kiro-node-agent.service <<EOF
[Unit]
Description=Kiro node agent (managed by kiro-api-node-mgmt)
After=network-online.target docker.service
Wants=network-online.target docker.service

[Service]
Environment=HOME=/root
ExecStart=$NODE_BIN /opt/kiro-node-agent/agent.js
Restart=always
RestartSec=5
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now kiro-node-agent
echo "[bootstrap] done $(date -Is)"
`;
}

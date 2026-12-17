#!/usr/bin/env bash
# 构建并部署整套系统（控制面、统一出口、管理台）。
#
# 用法：
#   scripts/deploy.sh [选项]
#
# 选项（首次指定后记录在 deploy.config.json，之后的部署自动沿用）：
#   --stack-name <名称>            栈名，默认 KiroNodeMgmt
#   --entry-domain <域名>          统一出口的自定义域名（需同时给出证书）
#   --entry-cert-arn <ARN>         自定义域名的 ACM 证书，必须在 us-east-1
#   --github-repo <owner/repo>     允许该仓库的 GitHub Actions 推送镜像（创建 OIDC 角色）
#   --github-oidc-provider-arn <ARN>  账号里已有 GitHub OIDC 身份提供商时填写
# 一次性选项：
#   --admin-email <邮箱>           部署后创建管理员账号（Cognito 邮件发送临时密码）
#   --skip-build                   跳过前端与节点代理的构建
#   --hotswap                      只改了 Lambda 代码时用，跳过 CloudFormation 的完整更新
#
# 区域取自 AWS_REGION / AWS_DEFAULT_REGION，默认 us-east-1。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
CONFIG_FILE="$ROOT/deploy.config.json"
export AWS_REGION="${AWS_REGION:-${AWS_DEFAULT_REGION:-us-east-1}}"
export AWS_DEFAULT_REGION="$AWS_REGION"

ADMIN_EMAIL=""
SKIP_BUILD=0
HOTSWAP=0
declare -A UPDATES=()

while [ $# -gt 0 ]; do
  case "$1" in
    --stack-name) UPDATES[stackName]="$2"; shift 2 ;;
    --entry-domain) UPDATES[entryDomainName]="$2"; shift 2 ;;
    --entry-cert-arn) UPDATES[entryCertificateArn]="$2"; shift 2 ;;
    --github-repo) UPDATES[githubRepo]="$2"; shift 2 ;;
    --github-oidc-provider-arn) UPDATES[githubOidcProviderArn]="$2"; shift 2 ;;
    --admin-email) ADMIN_EMAIL="$2"; shift 2 ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --hotswap) HOTSWAP=1; shift ;;
    -h|--help) sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知选项：$1" >&2; exit 1 ;;
  esac
done

[ -f "$CONFIG_FILE" ] || echo '{}' > "$CONFIG_FILE"
for key in "${!UPDATES[@]}"; do
  KEY="$key" VALUE="${UPDATES[$key]}" node -e '
    const fs = require("fs");
    const file = process.argv[1];
    const config = JSON.parse(fs.readFileSync(file, "utf8"));
    if (process.env.VALUE) config[process.env.KEY] = process.env.VALUE; else delete config[process.env.KEY];
    fs.writeFileSync(file, JSON.stringify(config, null, 2) + "\n");
  ' "$CONFIG_FILE"
done

read_config() {
  KEY="$1" node -e '
    const config = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    process.stdout.write(String(config[process.env.KEY] ?? ""));
  ' "$CONFIG_FILE"
}

# 可用区：首次部署时选定并记录，之后保持不变（更换可用区会重建子网）。
# us-east-1 的 use1-az3 不支持 CloudFront VPC origin，需要避开。
AZS="$(read_config availabilityZones)"
if [ -z "$AZS" ]; then
  AZS="$(aws ec2 describe-availability-zones --region "$AWS_REGION" \
    --filters Name=zone-type,Values=availability-zone Name=state,Values=available \
    --query 'AvailabilityZones[?ZoneId!=`use1-az3`].ZoneName' --output text | tr '\t' '\n' | sort | head -2 | paste -sd, -)"
  [ -n "$AZS" ] || { echo "无法确定可用区" >&2; exit 1; }
  KEY=availabilityZones VALUE="$AZS" node -e '
    const fs = require("fs");
    const config = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    config[process.env.KEY] = process.env.VALUE;
    fs.writeFileSync(process.argv[1], JSON.stringify(config, null, 2) + "\n");
  ' "$CONFIG_FILE"
fi

STACK_NAME="$(read_config stackName)"; STACK_NAME="${STACK_NAME:-KiroNodeMgmt}"
CONTEXT=(-c "stackName=$STACK_NAME" -c "availabilityZones=$AZS")
for key in entryDomainName entryCertificateArn githubRepo githubOidcProviderArn; do
  value="$(read_config "$key")"
  [ -n "$value" ] && CONTEXT+=(-c "$key=$value")
done

echo "==> 区域 $AWS_REGION，栈 $STACK_NAME，可用区 $AZS"

if [ ! -d node_modules ]; then
  echo "==> 安装依赖"
  npm install --no-audit --no-fund
fi
if [ "$SKIP_BUILD" -eq 0 ]; then
  echo "==> 构建节点代理与管理台"
  npm run build
fi

echo "==> 部署"
cd "$ROOT/packages/infra"
DEPLOY_ARGS=(deploy --require-approval never --outputs-file "$ROOT/outputs.json" "${CONTEXT[@]}")
[ "$HOTSWAP" -eq 1 ] && DEPLOY_ARGS+=(--hotswap-fallback)
npx cdk "${DEPLOY_ARGS[@]}"
cd "$ROOT"

output() {
  STACK="$STACK_NAME" KEY="$1" node -e '
    const outputs = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    process.stdout.write(String(outputs[process.env.STACK]?.[process.env.KEY] ?? ""));
  ' "$ROOT/outputs.json"
}

if [ -n "$ADMIN_EMAIL" ]; then
  POOL_ID="$(output UserPoolId)"
  if aws cognito-idp admin-get-user --user-pool-id "$POOL_ID" --username "$ADMIN_EMAIL" >/dev/null 2>&1; then
    echo "==> 管理员 $ADMIN_EMAIL 已存在"
  else
    aws cognito-idp admin-create-user --user-pool-id "$POOL_ID" --username "$ADMIN_EMAIL" \
      --user-attributes Name=email,Value="$ADMIN_EMAIL" Name=email_verified,Value=true \
      --desired-delivery-mediums EMAIL >/dev/null
    echo "==> 已创建管理员 $ADMIN_EMAIL，临时密码已发送到该邮箱"
  fi
fi

echo
echo "管理台：    $(output AdminUrl)"
echo "统一出口：  $(output EntryUrl)"
echo "镜像仓库：  $(output EcrRepositoryUri)"
echo
echo "下一步：在管理台“镜像版本”页构建 AIClient2API 镜像（或在本机执行 scripts/publish-image.sh --ref main）"

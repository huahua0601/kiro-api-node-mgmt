#!/usr/bin/env bash
# 从命令行调用管理接口（/admin/*），用于脚本化运维和排查。
#
# 用法：
#   export KIRO_ADMIN_USER=<管理员邮箱>
#   export KIRO_ADMIN_PASSWORD=<密码>
#   scripts/admin-api.sh GET /nodes
#   scripts/admin-api.sh POST /nodes '{"name":"node-a","instanceType":"t4g.small"}'
#
# 需要本机的 AWS 身份有 cognito-idp:AdminInitiateAuth 权限；开启了 MFA 的账号不能用这种方式。
# 令牌缓存在 $TMPDIR 下（权限 600），约 50 分钟后重新获取。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export AWS_REGION="${AWS_REGION:-${AWS_DEFAULT_REGION:-us-east-1}}"

METHOD="${1:-}"
API_PATH="${2:-}"
BODY="${3:-}"
[ -n "$METHOD" ] && [ -n "$API_PATH" ] || { sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'; exit 1; }
: "${KIRO_ADMIN_USER:?请设置 KIRO_ADMIN_USER}"
: "${KIRO_ADMIN_PASSWORD:?请设置 KIRO_ADMIN_PASSWORD}"

STACK_NAME="${KIRO_STACK_NAME:-}"
if [ -z "$STACK_NAME" ] && [ -f "$ROOT/deploy.config.json" ]; then
  STACK_NAME="$(sed -n 's/.*"stackName"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$ROOT/deploy.config.json" | head -1)"
fi
STACK_NAME="${STACK_NAME:-KiroNodeMgmt}"

CACHE_DIR="${TMPDIR:-/tmp}/kiro-admin-api-$(id -u)"
mkdir -p "$CACHE_DIR" && chmod 700 "$CACHE_DIR"
ENV_FILE="$CACHE_DIR/$STACK_NAME.env"
TOKEN_FILE="$CACHE_DIR/$STACK_NAME.$(printf '%s' "$KIRO_ADMIN_USER" | cksum | cut -d' ' -f1).token"

if [ ! -s "$ENV_FILE" ]; then
  aws cloudformation describe-stacks --stack-name "$STACK_NAME" --region "$AWS_REGION" \
    --query "Stacks[0].Outputs[?OutputKey=='ApiUrl' || OutputKey=='UserPoolId' || OutputKey=='UserPoolClientId'].[OutputKey,OutputValue]" \
    --output text | awk '{print $1"="$2}' > "$ENV_FILE"
fi
API_URL="$(sed -n 's/^ApiUrl=//p' "$ENV_FILE")"
POOL_ID="$(sed -n 's/^UserPoolId=//p' "$ENV_FILE")"
CLIENT_ID="$(sed -n 's/^UserPoolClientId=//p' "$ENV_FILE")"
[ -n "$API_URL" ] && [ -n "$POOL_ID" ] && [ -n "$CLIENT_ID" ] || { rm -f "$ENV_FILE"; echo "读取栈输出失败" >&2; exit 1; }

if [ ! -s "$TOKEN_FILE" ] || [ -n "$(find "$TOKEN_FILE" -mmin +50 2>/dev/null)" ]; then
  (umask 077; aws cognito-idp admin-initiate-auth --region "$AWS_REGION" --user-pool-id "$POOL_ID" --client-id "$CLIENT_ID" \
    --auth-flow ADMIN_USER_PASSWORD_AUTH \
    --auth-parameters "USERNAME=$KIRO_ADMIN_USER,PASSWORD=$KIRO_ADMIN_PASSWORD" \
    --query 'AuthenticationResult.IdToken' --output text > "$TOKEN_FILE")
  if [ ! -s "$TOKEN_FILE" ] || [ "$(cat "$TOKEN_FILE")" = "None" ]; then
    rm -f "$TOKEN_FILE"
    echo "登录失败（账号需要先完成首次改密，且不能开启 MFA）" >&2
    exit 1
  fi
fi

ARGS=(-sS -X "$METHOD" "$API_URL/admin$API_PATH" -H "authorization: Bearer $(cat "$TOKEN_FILE")")
[ -n "$BODY" ] && ARGS+=(-H 'content-type: application/json' --data "$BODY")
curl "${ARGS[@]}"
echo

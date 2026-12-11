#!/usr/bin/env bash
# 创建管理台的管理员账号。Cognito 会把临时密码发到该邮箱，首次登录时需要改密码。
#
# 用法：
#   scripts/create-admin.sh <邮箱> [栈名]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export AWS_REGION="${AWS_REGION:-${AWS_DEFAULT_REGION:-us-east-1}}"

EMAIL="${1:-}"
STACK_NAME="${2:-}"
[ -n "$EMAIL" ] || { echo "用法：scripts/create-admin.sh <邮箱> [栈名]" >&2; exit 1; }
if [ -z "$STACK_NAME" ] && [ -f "$ROOT/deploy.config.json" ]; then
  STACK_NAME="$(sed -n 's/.*"stackName"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$ROOT/deploy.config.json" | head -1)"
fi
STACK_NAME="${STACK_NAME:-KiroNodeMgmt}"

output() {
  aws cloudformation describe-stacks --stack-name "$STACK_NAME" --region "$AWS_REGION" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}
POOL_ID="$(output UserPoolId)"
[ -n "$POOL_ID" ] && [ "$POOL_ID" != "None" ] || { echo "在栈 $STACK_NAME 里找不到用户池" >&2; exit 1; }

STATUS="$(aws cognito-idp admin-get-user --region "$AWS_REGION" --user-pool-id "$POOL_ID" --username "$EMAIL" \
  --query UserStatus --output text 2>/dev/null || true)"
set_password_hint() {
  echo "  aws cognito-idp admin-set-user-password --region $AWS_REGION --user-pool-id $POOL_ID --username $EMAIL --password '<临时密码>'"
}
if [ -n "$STATUS" ]; then
  echo "管理员 $EMAIL 已存在（状态：$STATUS）。"
  if [ "$STATUS" = "FORCE_CHANGE_PASSWORD" ]; then
    echo "还没有用临时密码登录过。重发临时密码邮件："
    echo "  aws cognito-idp admin-create-user --region $AWS_REGION --user-pool-id $POOL_ID --username $EMAIL --message-action RESEND"
  fi
  echo "收不到邮件或忘记密码时，直接设置一个临时密码（不发邮件，下次登录时要求修改；至少 12 位，含大小写字母和数字）："
  set_password_hint
  echo "管理台地址：$(output AdminUrl)"
  exit 0
fi

aws cognito-idp admin-create-user --region "$AWS_REGION" --user-pool-id "$POOL_ID" --username "$EMAIL" \
  --user-attributes Name=email,Value="$EMAIL" Name=email_verified,Value=true \
  --desired-delivery-mediums EMAIL >/dev/null
echo "已创建管理员 $EMAIL，临时密码已发送到该邮箱（7 天内有效，发件人 no-reply@verificationemail.com）。"
echo "收不到邮件时可以直接设置一个临时密码（至少 12 位，含大小写字母和数字）："
set_password_hint
echo "管理台地址：$(output AdminUrl)"

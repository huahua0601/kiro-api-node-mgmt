#!/usr/bin/env bash
# 从 AIClient2API 源码构建镜像并推送到本系统的 ECR 仓库。
# 推送后在管理台“镜像版本”里即可看到，并可设为默认或滚动升级。
#
# 用法：
#   scripts/publish-image.sh [选项]
#
# 选项：
#   --ref <分支|标签|提交>   要构建的版本，默认 main
#   --repo <git 地址>        源码仓库，默认 https://github.com/huahua0601/AIClient2API.git
#   --src <本地目录>         直接用本地源码目录构建（忽略 --ref 与 --repo）
#   --platform <列表>        目标平台，默认 linux/amd64,linux/arm64
#   --tag <标签>             镜像标签，默认 <VERSION 文件内容>-<提交短哈希>
#   --stack-name <名称>      从该栈的输出读取 ECR 仓库地址，默认取 deploy.config.json 或 KiroNodeMgmt
#   --ecr <仓库地址>         直接指定 ECR 仓库地址（忽略 --stack-name）
#   --no-latest              不更新 latest 标签
#
# 说明：
#   - 需要 docker（含 buildx）、git、aws 命令行，以及向该 ECR 仓库推送的权限。
#   - 构建非本机架构的平台需要 QEMU。脚本会在缺少时通过 tonistiigi/binfmt 安装（需要特权容器，
#     只修改本机的 binfmt_misc 注册，可用 `docker run --privileged --rm tonistiigi/binfmt --uninstall qemu-*` 撤销）。
#     不想安装时用 --platform 只构建本机架构。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export AWS_REGION="${AWS_REGION:-${AWS_DEFAULT_REGION:-us-east-1}}"

REF="main"
REPO_URL="https://github.com/huahua0601/AIClient2API.git"
SRC_DIR=""
PLATFORMS="linux/amd64,linux/arm64"
TAG=""
STACK_NAME=""
ECR_URI=""
PUSH_LATEST=1
BUILDER="kiro-mgmt-builder"

while [ $# -gt 0 ]; do
  case "$1" in
    --ref) REF="$2"; shift 2 ;;
    --repo) REPO_URL="$2"; shift 2 ;;
    --src) SRC_DIR="$2"; shift 2 ;;
    --platform|--platforms) PLATFORMS="$2"; shift 2 ;;
    --tag) TAG="$2"; shift 2 ;;
    --stack-name) STACK_NAME="$2"; shift 2 ;;
    --ecr) ECR_URI="$2"; shift 2 ;;
    --no-latest) PUSH_LATEST=0; shift ;;
    -h|--help) sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知选项：$1" >&2; exit 1 ;;
  esac
done

for tool in docker git aws; do
  command -v "$tool" >/dev/null || { echo "缺少命令：$tool" >&2; exit 1; }
done
docker buildx version >/dev/null 2>&1 || { echo "需要 docker buildx" >&2; exit 1; }

if [ -z "$ECR_URI" ]; then
  if [ -z "$STACK_NAME" ] && [ -f "$ROOT/deploy.config.json" ]; then
    STACK_NAME="$(sed -n 's/.*"stackName"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$ROOT/deploy.config.json" | head -1)"
  fi
  STACK_NAME="${STACK_NAME:-KiroNodeMgmt}"
  ECR_URI="$(aws cloudformation describe-stacks --stack-name "$STACK_NAME" --region "$AWS_REGION" \
    --query "Stacks[0].Outputs[?OutputKey=='EcrRepositoryUri'].OutputValue" --output text)"
  [ -n "$ECR_URI" ] && [ "$ECR_URI" != "None" ] || { echo "在栈 $STACK_NAME 的输出里找不到 ECR 仓库地址" >&2; exit 1; }
fi
REGISTRY="${ECR_URI%%/*}"

WORK="$(mktemp -d)"
cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT

if [ -n "$SRC_DIR" ]; then
  SRC="$(cd "$SRC_DIR" && pwd)"
else
  SRC="$WORK/src"
  echo "==> 获取源码 $REPO_URL @ $REF"
  git init -q "$SRC"
  git -C "$SRC" remote add origin "$REPO_URL"
  git -C "$SRC" fetch -q --depth 1 origin "$REF"
  git -C "$SRC" checkout -q FETCH_HEAD
fi
[ -f "$SRC/Dockerfile" ] || { echo "$SRC 下没有 Dockerfile" >&2; exit 1; }

VERSION="$(tr -d '\n\r ' < "$SRC/VERSION" 2>/dev/null || true)"
SHA="$(git -C "$SRC" rev-parse --short=7 HEAD 2>/dev/null || true)"
if [ -z "$TAG" ]; then
  TAG="${VERSION:-0.0.0}${SHA:+-$SHA}"
fi
echo "==> 镜像 $ECR_URI:$TAG（平台 $PLATFORMS）"

# 非本机架构需要 QEMU
case "$(uname -m)" in
  x86_64) NATIVE="amd64" ;;
  aarch64|arm64) NATIVE="arm64" ;;
  *) NATIVE="" ;;
esac
NEED_QEMU=""
IFS=',' read -ra PLATFORM_LIST <<< "$PLATFORMS"
for platform in "${PLATFORM_LIST[@]}"; do
  arch="${platform##*/}"
  [ "$arch" = "$NATIVE" ] && continue
  case "$arch" in
    arm64) handler="qemu-aarch64" ;;
    amd64) handler="qemu-x86_64" ;;
    *) handler="qemu-$arch" ;;
  esac
  [ -e "/proc/sys/fs/binfmt_misc/$handler" ] || NEED_QEMU="${NEED_QEMU:+$NEED_QEMU,}$arch"
done
if [ -n "$NEED_QEMU" ]; then
  echo "==> 安装 QEMU 模拟器（$NEED_QEMU），用于构建非本机架构"
  docker run --privileged --rm tonistiigi/binfmt --install "$NEED_QEMU" >/dev/null
fi

docker buildx inspect "$BUILDER" >/dev/null 2>&1 || docker buildx create --name "$BUILDER" --driver docker-container >/dev/null

echo "==> 登录 $REGISTRY"
aws ecr get-login-password --region "$AWS_REGION" | docker login --username AWS --password-stdin "$REGISTRY" >/dev/null

TAGS=(-t "$ECR_URI:$TAG")
[ "$PUSH_LATEST" -eq 1 ] && TAGS+=(-t "$ECR_URI:latest")

echo "==> 构建并推送（跨架构构建通过模拟器进行，可能需要十几分钟）"
docker buildx build --builder "$BUILDER" --platform "$PLATFORMS" --provenance=false \
  --label "org.opencontainers.image.revision=${SHA:-unknown}" \
  --label "org.opencontainers.image.version=${VERSION:-unknown}" \
  "${TAGS[@]}" --push "$SRC"

DIGEST="$(aws ecr describe-images --region "$AWS_REGION" --repository-name "${ECR_URI#*/}" \
  --image-ids imageTag="$TAG" --query 'imageDetails[0].imageDigest' --output text)"
echo
echo "已推送：$ECR_URI:$TAG"
echo "摘要：  $DIGEST"
echo "在管理台“镜像版本”中可以把它设为默认，或对已有节点滚动升级。"

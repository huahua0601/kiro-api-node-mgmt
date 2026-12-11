<img src="assets/icon.svg" width="64" height="64" alt="">

# kiro-api-node-mgmt

管理 [AIClient2API](https://github.com/huahua0601/AIClient2API) 节点和其中 Kiro 账号的系统。控制面用 AWS Serverless 部署，AIClient2API 运行在 EC2 节点上，所有节点通过一个 CloudFront 地址统一对外提供推理 API。

- **节点管理**：在管理台创建、启停、重启、变更规格、终止 EC2 节点，可选实例规格；升级镜像时自动摘流，支持逐个节点的滚动升级。
- **账号管理**：导入 Kiro 账号（凭据 JSON、批量 refreshToken、Builder ID 设备码登录），在节点间分配和迁移，查看健康状态与用量。
- **统一出口**：客户端只访问一个 HTTPS 地址和一个 API Key，请求由内部 ALB 分发到健康的节点。

## 架构

```
管理员 ──► CloudFront ──► S3（管理台）
   │
   └────► API Gateway ──► Lambda（管理接口）──► DynamoDB / EC2 / ELB / ECR
              ▲                                      ▲
              │ 每 30 秒同步（SigV4）                  │ 每分钟巡检
        节点代理（EC2）                           Lambda（巡检）

客户端 ─HTTPS─► CloudFront（统一出口）─VPC origin─► 内部 ALB ──► 节点 :3000（AIClient2API 容器）
```

| 部分 | 说明 |
| --- | --- |
| 管理台 | React + Ant Design，S3 + CloudFront 托管，Cognito 登录（不开放注册） |
| 管理接口 | API Gateway HTTP API + Lambda；`/admin/*` 用 Cognito 令牌，`/agent/*` 用节点实例角色的 SigV4 签名 |
| 数据 | DynamoDB：节点、账号、设置、事件一张表；Kiro 凭据单独一张表，用 KMS 密钥加密并开启时间点恢复 |
| 巡检 | 每分钟运行：同步 EC2 状态、推进节点操作与滚动升级、纠正出口成员、自动分配账号、发告警 |
| 统一出口 | CloudFront → VPC origin → 内部 ALB。只放行 `/v1/*`、`/v1beta/*`、`/claude-kiro-oauth/*`（CloudFront 边缘函数和 ALB 规则各拦一层，含 `..` 等可被规整到其他路径的写法一律 404），管理接口和原生界面不对外 |
| 节点 | Amazon Linux 2023，公有子网（各自的公网 IP 出站访问 Kiro），安全组只允许 ALB 访问 3000 端口 |
| 节点代理 | 单文件 Node.js 程序，systemd 运行。只发起出站请求：上报状态、取回期望状态并执行（容器、配置、账号） |

### 几个关键设计

- **一个账号只在一个节点上**。Kiro 的令牌由节点上的 AIClient2API 刷新并写回本地文件，所以同一账号不能同时放在两个节点。节点代理发现凭据文件变化后回传给控制面保存副本。
- **迁移分两步**。先让原节点把账号移出号池并交回最终凭据，再下发给目标节点。原节点失联时可以“强制接管”，使用控制面最后同步到的副本（可能已过期）。
- **节点接入出口的条件**：心跳正常、容器健康、运行的是期望的镜像、至少有 1 个健康账号（可在设置里关闭这一条）、未被手动摘除。条件不满足时自动摘除，恢复后自动接入。
- **操作前先摘流**。停止、重启、变更规格、升级、终止都会先把节点从出口摘除，等在途请求结束（或到达“摘流等待时间”）再执行。
- **API Key 同时切换**。轮换 API Key 时可以设置生效延迟，所有节点在同一时刻切换，无需重启容器；生效前可以取消。
- **节点代理自更新**。重新部署后，节点在下一次同步时下载新版代理并重启自己，容器不受影响。

## 目录结构

```
packages/shared   三方共用的类型与接口契约
packages/api      控制面 Lambda：admin.ts（管理接口）、agent.ts（节点同步）、monitor.ts（巡检）
packages/agent    节点代理
packages/web      管理台
packages/infra    CDK 基础设施
scripts/          部署、发布镜像、创建管理员等脚本
docs/             可选的 GitHub Actions 工作流
```

## 部署

前置条件：Node.js 22+、AWS 命令行与足够的权限、目标区域已执行过 `cdk bootstrap`。发布镜像还需要 Docker（含 buildx）。

```bash
npm install
scripts/deploy.sh                       # 构建并部署，约 20 分钟（CloudFront 较慢）
scripts/create-admin.sh you@example.com # 创建管理员，临时密码发到邮箱
scripts/publish-image.sh --ref main     # 构建 AIClient2API 镜像并推送到 ECR
```

部署结束会输出管理台地址和统一出口地址，也可以在 `outputs.json` 里查看。区域取自 `AWS_REGION`，默认 `us-east-1`。
镜像的构建与发布见下面的“AIClient2API 镜像打包”。

`deploy.sh` 的可选参数（首次指定后记在 `deploy.config.json`，之后自动沿用）：

| 参数 | 作用 |
| --- | --- |
| `--entry-domain` 和 `--entry-cert-arn` | 统一出口使用自定义域名。证书必须在 `us-east-1`；部署后把域名 CNAME 到输出里的 `EntryDistributionDomain` |
| `--github-repo owner/repo` | 允许该仓库的 GitHub Actions 推送镜像，见 [docs/github-actions/publish-ecr.yml](docs/github-actions/publish-ecr.yml) |
| `--stack-name` | 栈名，默认 `KiroNodeMgmt` |

## AIClient2API 镜像打包

管理系统不构建镜像（没有使用 CodeBuild），只读取 ECR 仓库里已有的镜像。镜像在系统之外构建好再推送进来：

```
AIClient2API 源码（仓库自带的 Dockerfile）
      │  scripts/publish-image.sh（本机）或 GitHub Actions
      ▼
docker buildx 多架构构建：linux/amd64 + linux/arm64
      ▼
ECR 仓库：标签 <VERSION>-<提交短哈希>，同时更新 latest
      ▼
管理台“镜像版本”：设为默认（新节点使用）或滚动升级（现有节点）
      ▼
节点按镜像摘要拉取并替换容器
```

镜像直接用 AIClient2API 仓库自带的 `Dockerfile` 构建，不修改源码：第一阶段用 Go 编译 TLS sidecar，第二阶段是 `node:20-alpine` 上的应用本体。配置和账号凭据不打进镜像，节点运行时把本机的 `/var/lib/kiro-node/configs` 挂载为容器的 `/app/configs`，由节点代理写入。

### 方式一：脚本打包（推荐）

前置条件：

- 栈已经部署（脚本从栈的输出 `EcrRepositoryUri` 读取仓库地址）。
- 本机有 `git`、`aws` 命令行、Docker 及 buildx 插件。
- 当前 AWS 身份可以读取栈输出并向该 ECR 仓库推送镜像。

```bash
scripts/publish-image.sh --ref main              # 构建 main 分支的最新提交
scripts/publish-image.sh --ref <标签或提交哈希>   # 构建指定版本；提交哈希要写完整的 40 位
scripts/publish-image.sh --src ../AIClient2API  # 用本地源码目录构建（例如带有未推送的改动）
```

脚本依次做这些事：

1. 从栈输出取得 ECR 仓库地址。
2. 把指定版本的源码浅克隆到临时目录（用 `--src` 时跳过）。
3. 读取源码里的 `VERSION` 文件和提交短哈希，生成标签，例如 `3.6.6.3-fbe0240`。
4. 目标平台包含非本机架构时，检查并安装 QEMU 模拟器。
5. 创建（或复用）名为 `kiro-mgmt-builder` 的 buildx 构建器。
6. 登录 ECR，构建全部平台并推送，同时更新 `latest` 标签。
7. 输出镜像地址和摘要。

| 选项 | 作用 | 默认值 |
| --- | --- | --- |
| `--ref <分支\|标签\|提交>` | 要构建的版本。提交要写完整哈希，短哈希无法获取 | `main` |
| `--repo <git 地址>` | 源码仓库 | `https://github.com/huahua0601/AIClient2API.git` |
| `--src <目录>` | 用本地源码目录构建，忽略 `--ref` 和 `--repo` | 无 |
| `--platform <列表>` | 目标平台，逗号分隔 | `linux/amd64,linux/arm64` |
| `--tag <标签>` | 镜像标签 | `<VERSION>-<提交短哈希>` |
| `--no-latest` | 不更新 `latest` 标签 | 更新 |
| `--stack-name <名称>` | 从哪个栈读取仓库地址 | `deploy.config.json` 里的栈名，否则 `KiroNodeMgmt` |
| `--ecr <仓库地址>` | 直接指定 ECR 仓库地址，忽略 `--stack-name` | 无 |

几点说明：

- **跨架构构建较慢**。在 x86 机器上构建 arm64（或反过来）要经过 QEMU 模拟，一次完整构建可能需要十几分钟。只需要一种架构时用 `--platform linux/arm64` 或 `--platform linux/amd64`。
- **架构要和节点匹配**。`t4g`、`m7g` 等 Graviton 规格需要 arm64，`t3`、`m6i` 等需要 amd64。镜像缺少节点的架构时，管理台会拒绝新建节点或升级。默认两种都构建，就不用关心这一点。
- **QEMU 会改动本机**。安装通过特权容器 `tonistiigi/binfmt` 完成，只注册本机的 binfmt_misc 处理器。撤销用 `docker run --privileged --rm tonistiigi/binfmt --uninstall 'qemu-*'`。

### 方式二：GitHub Actions 自动打包（可选）

适合希望 AIClient2API 每次发版自动出镜像的情况。工作流在 `VERSION` 文件变化或手动触发时运行，通过 OIDC 换取 AWS 临时凭证，不需要在 GitHub 保存长期密钥。

1. 重新部署并指定仓库：`scripts/deploy.sh --github-repo huahua0601/AIClient2API`。这会创建一个只允许该仓库的工作流扮演、只能读写这个 ECR 仓库的角色，角色 ARN 在部署输出的 `GithubPublishRoleArn` 里。账号里已有 GitHub OIDC 身份提供商时，加上 `--github-oidc-provider-arn <ARN>`。
2. 把 [docs/github-actions/publish-ecr.yml](docs/github-actions/publish-ecr.yml) 复制到 AIClient2API 仓库的 `.github/workflows/publish-ecr.yml`。
3. 在该仓库的 Settings → Secrets and variables → Actions → Variables 里添加三个变量：

   | 变量 | 值 |
   | --- | --- |
   | `AWS_ROLE_ARN` | 第 1 步输出的角色 ARN |
   | `AWS_REGION` | 部署区域，例如 `us-east-1` |
   | `ECR_REPOSITORY` | ECR 仓库名，即输出 `EcrRepositoryUri` 中 `/` 之后的部分 |

4. 修改 `VERSION` 并推送到 `main`，或在 Actions 页面手动运行 “Publish image to ECR”。

标签规则与脚本相同（`<VERSION>-<提交短哈希>` 加 `latest`）。

### 方式三：手动打包

不想用脚本时，下面几条命令与它等效（在 AIClient2API 源码目录里执行）：

```bash
export AWS_REGION=us-east-1   # 栈所在的区域
ECR_URI=$(aws cloudformation describe-stacks --stack-name KiroNodeMgmt \
  --query "Stacks[0].Outputs[?OutputKey=='EcrRepositoryUri'].OutputValue" --output text)
TAG="$(tr -d '\n\r ' < VERSION)-$(git rev-parse --short=7 HEAD)"

aws ecr get-login-password | docker login --username AWS --password-stdin "${ECR_URI%%/*}"
docker buildx create --name kiro-mgmt-builder --driver docker-container   # 只需一次
docker buildx build --builder kiro-mgmt-builder \
  --platform linux/amd64,linux/arm64 --provenance=false \
  -t "$ECR_URI:$TAG" -t "$ECR_URI:latest" --push .
```

`--provenance=false` 让推送结果只包含各平台的镜像，不附带构建证明清单。

### 打包之后

1. 打开管理台“镜像版本”，刷新后能看到新镜像的标签、摘要、包含的架构和大小。
2. 点“设为默认”，之后新建的节点使用它。
3. 点“滚动升级”，选择要升级的节点。系统逐个节点执行：预拉取 → 摘流 → 换容器 → 通过健康检查后重新接入，再进行下一个；失败时回退到原镜像并暂停。

节点记录的是镜像摘要而不是标签，所以重新推送同名标签或更新 `latest` 不会影响已有节点，只有在管理台发起升级才会更换。节点用实例角色从 ECR 拉取，不需要另外配置凭据。

用命令行确认推送结果：

```bash
aws ecr describe-images --repository-name "${ECR_URI#*/}" \
  --query 'imageDetails[?imageTags].[imageTags[0],imagePushedAt,imageDigest]' --output table
docker buildx imagetools inspect "$ECR_URI:$TAG"   # 查看包含哪些平台
```

### 清理旧镜像

仓库没有设置自动清理规则，旧镜像会一直保留并按存储量计费。先在“镜像版本”里确认“使用节点数”为 0、且不是默认镜像，再删除。

多架构镜像在 ECR 里是一个索引加上每个平台各一个不带标签的镜像，存储主要在后者，所以要一起删：先记下各平台镜像的摘要，再删索引，最后删各平台镜像（顺序不能反，被索引引用的镜像删不掉）。

```bash
REPO="${ECR_URI#*/}"
DIGEST=sha256:...   # “镜像版本”页里复制的摘要

CHILDREN=$(aws ecr batch-get-image --repository-name "$REPO" --image-ids imageDigest=$DIGEST \
  --accepted-media-types application/vnd.oci.image.index.v1+json \
                         application/vnd.docker.distribution.manifest.list.v2+json \
  --query 'images[0].imageManifest' --output text | jq -r '.manifests[].digest | "imageDigest=" + .')
aws ecr batch-delete-image --repository-name "$REPO" --image-ids imageDigest=$DIGEST
aws ecr batch-delete-image --repository-name "$REPO" --image-ids $CHILDREN
```

仍被节点使用的镜像不要删：节点本地的镜像一旦丢失（例如更换磁盘）就无法重新拉取。

## 使用

1. **新建节点**：管理台“节点”→ 新建，选择实例规格（默认 `t4g.small`）和镜像。节点启动后约 2–3 分钟上线。
2. **导入账号**：“账号”→ 导入。分配方式选“自动均衡”时，账号会分到账号最少的在线节点。
3. **客户端接入**：“概览”页有统一出口地址、API Key 和调用示例。

```bash
curl https://<统一出口>/v1/messages \
  -H "x-api-key: <API Key>" -H "anthropic-version: 2023-06-01" -H "content-type: application/json" \
  -d '{"model":"claude-sonnet-4-5","max_tokens":256,"messages":[{"role":"user","content":"你好"}]}'
```

### 日常操作

| 操作 | 位置 | 说明 |
| --- | --- | --- |
| 升级 AIClient2API | 镜像版本 → 滚动升级 | 逐个节点：预拉取 → 摘流 → 换容器 → 健康后重新接入。失败自动回退并暂停 |
| 变更规格 | 节点 → 变更规格 | 摘流 → 停机 → 改规格 → 开机。只能在同一架构内变更，账号数据留在磁盘上 |
| 迁移账号 | 账号 → 迁移 | 约 1 分钟内完成 |
| 轮换 API Key | 设置 | 默认 60 秒后所有节点同时切换 |
| 调整 AIClient2API 配置 | 设置 → 配置覆盖 | JSON 形式覆盖 `config.json` 的配置项，节点热加载 |
| 查看容器日志 | 节点详情 → 日志 | 来自 CloudWatch Logs，保留 14 天；默认隐藏健康检查请求 |
| 开启两步验证 | 右上角账号菜单 | 用验证器应用绑定 TOTP；开启后该账号不能用于 `scripts/admin-api.sh` |
| 打开原生管理界面 | 节点详情里的命令 | 通过 SSM 端口转发访问，不对公网开放 |
| 收不到临时密码、忘记密码 | 命令行 | 再执行一次 `scripts/create-admin.sh <邮箱>`，按输出的命令重发邮件或直接设置临时密码 |

命令行调用管理接口：`scripts/admin-api.sh GET /nodes`（用法见脚本开头）。

## 已知限制

- **单次响应的等待上限是 120 秒**。CloudFront 等待源站输出的默认上限为 120 秒：请求发出后 120 秒内没有首字节，或两段输出之间间隔超过 120 秒，会返回 504。流式请求基本不受影响，非流式请求必须在 120 秒内生成完。需要更长可以向 AWS 申请提高 CloudFront 的源站响应超时配额。
- **极少数请求可能返回 502**。AIClient2API 的连接保活时间（65 秒）写死在代码里，短于 ALB 的空闲超时（125 秒），ALB 偶尔会复用到刚被关闭的连接。主流 SDK 会自动重试；彻底解决需要在 AIClient2API 里把保活时间改为可配置。
- **所有节点共用一个 API Key**，出站 IP 是各节点自己的公网 IP。
- **单区域**。控制面、出口和节点都在同一个区域。
- **导出或强制接管的凭据可能已过期**。控制面的副本最多落后节点一个同步周期。

## 费用（us-east-1 估算）

| 项目 | 每月 |
| --- | --- |
| 控制面（Lambda、API Gateway、DynamoDB、KMS、日志） | 约 $3–6 |
| 统一出口（内部 ALB 固定费用，CloudFront 按量） | 约 $17 起 |
| 每个节点（`t4g.small` + 20 GB 磁盘 + 公网 IPv4） | 约 $17 |

## 开发

```bash
npm run typecheck   # 全部包的类型检查
npm test            # 单元测试
npm run build       # 构建节点代理与管理台
```

本地联调节点代理（不需要 AWS）：用 `packages/agent/test/mock-control-plane.ts` 充当控制面，让代理管理本机的一个 AIClient2API 容器，用法见该文件开头的注释。

只改了 Lambda 代码时可以用 `scripts/deploy.sh --hotswap` 加快部署。节点代理的版本号含内容哈希，部署新版本后节点会在下次同步时自动更新。

节点排查：实例首次启动的日志在 `/var/log/kiro-node-bootstrap.log`，代理日志用 `journalctl -u kiro-node-agent` 查看，数据目录是 `/var/lib/kiro-node`（其中 `configs/` 挂载为容器的 `/app/configs`）。节点没有开放 SSH，用 SSM Session Manager 登录。

## 卸载

先在管理台终止所有节点，再执行：

```bash
cd packages/infra && npx cdk destroy -c stackName=KiroNodeMgmt
```

两张 DynamoDB 表和 KMS 密钥会保留（含账号凭据），确认不需要后在控制台手动删除。

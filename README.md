<img src="assets/icon.svg" width="64" height="64" alt="">

# kiro-api-node-mgmt

管理 [AIClient2API](https://github.com/huahua0601/AIClient2API) 节点和其中 Kiro 账号的系统。控制面用 AWS Serverless 部署，AIClient2API 运行在 EC2 节点上，所有节点通过一个 CloudFront 地址统一对外提供推理 API。

- **节点管理**：在管理台创建、启停、重启、变更规格、终止 EC2 节点，可选实例规格；升级镜像时自动摘流，支持逐个节点的滚动升级。
- **账号管理**：导入 Kiro 账号（凭据 JSON、批量 refreshToken、Builder ID 设备码登录），在节点间分配和迁移，查看健康状态与用量。
- **统一出口**：客户端只访问一个 HTTPS 地址和一个 API Key，请求由内部 ALB 分发到健康的节点。
- **镜像构建**：在管理台里从 AIClient2API 源码构建镜像并推送到 ECR，不使用 CodeBuild。
- **Playground**：在管理台里经统一出口发送测试请求，验证整条链路是否可用。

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
| 巡检 | 每分钟运行：同步 EC2 状态、推进节点操作与滚动升级、纠正出口成员、自动分配账号、检查问题并发告警 |
| 统一出口 | CloudFront → VPC origin → 内部 ALB。只放行 `/v1/*`、`/v1beta/*`、`/claude-kiro-oauth/*`（CloudFront 边缘函数和 ALB 规则各拦一层，含 `..` 等可被规整到其他路径的写法一律 404），管理接口和原生界面不对外 |
| 节点 | Amazon Linux 2023，公有子网（各自的公网 IP 出站访问 Kiro），安全组只允许 ALB 访问 3000 端口 |
| 节点代理 | 单文件 Node.js 程序，systemd 运行。只发起出站请求：上报状态、取回期望状态并执行（容器、配置、账号） |
| 镜像构建机 | 在管理台发起构建时临时启动的 EC2（每种架构一台），构建并推送镜像后自行终止。没有入站访问，只能推送镜像和写自己的构建日志 |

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

前置条件：Node.js 22+、AWS 命令行与足够的权限、目标区域已执行过 `cdk bootstrap`。

```bash
npm install
scripts/deploy.sh                       # 构建并部署，约 20 分钟（CloudFront 较慢）
scripts/create-admin.sh you@example.com # 创建管理员，临时密码发到邮箱
```

然后登录管理台，在“镜像版本”页点“构建新镜像”构建第一个 AIClient2API 镜像（也可以用 `scripts/publish-image.sh --ref main` 在本机构建，需要 Docker 和 buildx）。

部署结束会输出管理台地址和统一出口地址，也可以在 `outputs.json` 里查看。区域取自 `AWS_REGION`，默认 `us-east-1`。
镜像的构建与发布见下面的“AIClient2API 镜像打包”。

`deploy.sh` 的可选参数（首次指定后记在 `deploy.config.json`，之后自动沿用）：

| 参数 | 作用 |
| --- | --- |
| `--entry-domain` 和 `--entry-cert-arn` | 统一出口使用自定义域名。证书必须在 `us-east-1`；部署后把域名 CNAME 到输出里的 `EntryDistributionDomain` |
| `--github-repo owner/repo` | 允许该仓库的 GitHub Actions 推送镜像，见 [docs/github-actions/publish-ecr.yml](docs/github-actions/publish-ecr.yml) |
| `--stack-name` | 栈名，默认 `KiroNodeMgmt` |

## AIClient2API 镜像打包

节点使用 ECR 仓库里的镜像。镜像可以在管理台里构建，也可以在系统之外构建好再推送进来；几种方式都不使用 CodeBuild，产出的镜像相同：

```
AIClient2API 源码（仓库自带的 Dockerfile）
      │  管理台“构建新镜像”、scripts/publish-image.sh（本机）或 GitHub Actions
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

### 方式一：在管理台构建（推荐）

“镜像版本”页 → 构建新镜像：

1. 填写版本：分支、标签或完整的 40 位提交哈希，默认 `main`。
2. 选择架构：默认 arm64 和 x86_64 都构建，每种架构各用一台构建机。
3. 可选：换一个源码仓库（需为 `https://` 开头的公开 Git 地址），或勾选“构建成功后设为新节点的默认镜像”。
4. 点“开始构建”。构建记录里可以看到当前阶段，点“日志”查看构建日志，构建中可以取消。

构建成功后镜像出现在下面的镜像列表里，再点“滚动升级”更新现有节点。

它的工作方式：

- 控制面为每种架构临时启动一台同架构的 4 vCPU 构建机（例如 arm64 用 `c8g.xlarge`，x86_64 用 `c7i.xlarge`），两台同时进行。启动脚本依次安装 Docker、获取源码、用 `docker buildx` 构建这一种架构的镜像并推送，然后关机。实例设置为关机即终止，不会留下资源。
- 各架构都是原生构建，不经过 QEMU 模拟。全部完成后，控制面把它们合并成一个多架构镜像，打上 `<VERSION>-<提交短哈希>` 和 `latest` 两个标签。
- 构建机把进度和日志写到制品桶的 `builds/<构建 ID>/<架构>/` 下（保留 30 天），控制面读取它们更新构建记录。构建机不能调用控制面接口，也没有入站访问。
- 同一个提交已经构建过、且包含这次选择的全部架构时，不会重复构建，直接沿用已有的镜像。
- 同一时间只能有一个构建。任何一种架构失败，整次构建记为失败，已推送的部分会被清理。超过 60 分钟没有结束的构建会被终止并记为失败。
- 费用是构建机运行期间的 EC2 费用，一次构建几美分。

### 方式二：脚本打包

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

### 方式三：GitHub Actions 自动打包（可选）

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

### 方式四：手动打包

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

仓库没有设置自动清理规则，旧镜像会一直保留并按存储量计费。不再需要的镜像在“镜像版本”的镜像列表里点“删除”：

- 镜像连同它上面的全部标签、各架构的镜像一起从仓库删除，删除后无法恢复，需要时只能重新构建。
- 默认镜像、还有节点在使用的镜像、进行中的滚动升级的目标镜像不能删除；有构建在进行时也不能删除。
- 节点本地已经拉取的副本不受影响。

也可以用命令行删除。多架构镜像在 ECR 里是一个索引加上每个平台各一个不带标签的镜像，存储主要在后者，所以要一起删：先记下各平台镜像的摘要，再删索引，最后删各平台镜像（顺序不能反，被索引引用的镜像删不掉）。先在“镜像版本”里确认“使用节点数”为 0、且不是默认镜像。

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

1. **新建节点**：管理台“节点”→ 新建，选择实例规格（默认 `t4g.small`）和镜像，可以附加自定义标签。节点启动后约 2–3 分钟上线。
2. **导入账号**：“账号”→ 导入。分配方式选“自动均衡”时，账号会分到账号最少的在线节点。
3. **客户端接入**：“概览”页有统一出口地址、API Key 和调用示例。
4. **验证**：在“Playground”页选模型、发一条消息，请求经统一出口到达某个节点，页面显示回复、状态码和耗时。

```bash
curl https://<统一出口>/v1/messages \
  -H "x-api-key: <API Key>" -H "anthropic-version: 2023-06-01" -H "content-type: application/json" \
  -d '{"model":"claude-sonnet-4-5","max_tokens":256,"messages":[{"role":"user","content":"你好"}]}'
```

每次调用的响应里带有本次消耗的 Kiro credit（需要 AIClient2API 镜像 `3.8.2-2fbedfc` 或更新）：Claude 和 OpenAI 格式在 `usage.credits_used`，Gemini 格式在 `usageMetadata.creditsUsed`。流式响应中它和 token 用量一起出现在结尾（Claude 的 `message_delta`、OpenAI 的最后一个 chunk、Responses 的 `response.completed`）。数值来自 Kiro 上游的计费事件；上游没有返回时不带这个字段。Playground 的结果里也会显示。

### 日常操作

| 操作 | 位置 | 说明 |
| --- | --- | --- |
| 构建新镜像 | 镜像版本 → 构建新镜像 | 从源码构建并推送到镜像仓库，见“AIClient2API 镜像打包” |
| 升级 AIClient2API | 镜像版本 → 滚动升级 | 逐个节点：预拉取 → 摘流 → 换容器 → 健康后重新接入。失败自动回退并暂停 |
| 删除旧镜像 | 镜像版本 → 删除 | 从镜像仓库删除不再使用的镜像。默认镜像和还有节点在使用的镜像不能删除 |
| 测试统一出口 | Playground | 用当前 API Key 经统一出口发请求，支持 Claude 和 OpenAI 两种接口格式、流式输出和多轮对话。请求由浏览器直接发往统一出口，落到哪个节点由负载均衡决定 |
| 变更规格 | 节点 → 变更规格 | 摘流 → 停机 → 改规格 → 开机。只能在同一架构内变更，账号数据留在磁盘上 |
| 迁移账号 | 账号 → 迁移 | 约 1 分钟内完成 |
| 限制账号可用的模型 | 账号 → 操作 → 可用模型；多选后“可用模型…” | 取消勾选的模型不会再分给这个账号，请求交给其他账号处理。默认全部可用，约 30 秒内生效，不重启容器。模型清单由节点从当前镜像读取，带日期后缀的别名随规范名一起处理。某个模型在某个节点上没有任何启用的账号可用时，账号页会给出警告：统一出口不看请求里的模型，落到该节点的这类请求会直接失败 |
| 检测账号能调用哪些模型 | 账号 → 操作 → 检测模型；多选后“检测模型”；账号详情 → 模型 | 节点用这个账号向每个模型各发一次最小请求（消耗少量额度），每个账号约需 1 分钟，同一节点上的账号逐个检测，一次最多 20 个账号。结果显示在“可用模型”一列和账号详情里；检测出不可用、但还没有禁用的模型，账号页顶部会提示并可一键禁用。全部模型都失败时多半是账号本身的问题（凭据、额度），不会建议逐个禁用。检测借用 AIClient2API 的单账号健康检查实现：最后一步是一次正常的健康检查，账号的健康状态以它为准 |
| 查看账号详情 | 账号 → 点击账号名称 | 基本信息、最近错误、用量、各模型的设置与检测结果、最近事件。地址栏里带有账号 ID，可以直接分享链接 |
| 查看当前有哪些问题、接收告警 | 概览 →“需要关注”；设置 → 告警邮箱 | 概览页列出当前存在的问题：节点失联、账号不健康、账号额度用到 90% 以上、已接入出口的节点上有模型没有健康账号可处理（持续 5 分钟）、节点代理持续报错（持续 10 分钟）、节点磁盘可用空间低于 10% 或 2 GB。这些问题首次出现或加重时（额度从快用完变成用完、缺口里多了模型）各发一次告警，记在事件里，填了告警邮箱则同时发邮件；解除 10 分钟后记一条“告警解除”，期间反复出现不会重复告警。在所有启用的账号上都禁用了的模型视为有意不提供，不算缺口 |
| 企业账号有多个 Kiro profile | 自动处理；要指定时：账号 → 导出凭据 / 更新凭据 | 同一个 IAM Identity Center 用户可以属于多个 Kiro profile（各自的额度独立）。AIClient2API `3.8.2-ee83646` 起会列出全部 profile，逐个验证后选用第一个可用的（当前区域优先，其次按 ARN 排序，每次选中同一个），并把结果写进凭据文件：`profileArn`、`profileArnSource: "discovered"`、`region`（Kiro API 区域）、`idcRegion`（Identity Center 区域）。节点代理把它同步回控制面，容器重启、令牌刷新、迁移到别的节点后都沿用。要改用另一个 profile：导出凭据，把 `profileArn` 换成想用的那个并删掉 `profileArnSource`，再用“更新凭据”提交；没有 `profileArnSource` 的 `profileArn` 视为人工指定，不会被自动替换。更早的镜像会选中 `profile/DEFAULT`，表现为账号反复变为不健康、错误是 403 `User is not authorized to make this call.` |
| 轮换 API Key | 设置 | 默认 60 秒后所有节点同时切换 |
| 调整 AIClient2API 配置 | 设置 → 配置覆盖 | JSON 形式覆盖 `config.json` 的配置项，节点热加载 |
| 调整容器日志等级 | 设置 → 容器日志；节点 → 操作 → 日志等级 | `debug`、`info`、`warn`、`error` 四档。设置页里的是所有节点的默认等级，单个节点可以另行指定（例如只对一个节点开 `debug` 排查问题）。约 30 秒内热加载，不重启容器 |
| 给节点打标签 | 新建节点 → 标签 | 标签加到 EC2 实例和磁盘上，可用于成本分摊和资源筛选。只能在创建时设置；`Name` 和 `kiro-mgmt:` 开头的键由系统使用 |
| 查看容器日志 | 节点详情 → 日志 | 来自 CloudWatch Logs，保留 14 天；默认隐藏健康检查请求 |
| 修改登录密码 | 右上角账号菜单 → 修改密码 | 输入当前密码和新密码（至少 12 位，含大小写字母和数字）。修改后本设备保持登录，其他设备上已有的登录不会被退出；忘记当前密码时见下面的“忘记密码” |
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

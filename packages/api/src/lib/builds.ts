import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import {
  DEFAULT_SOURCE_REPO,
  randomId,
  type Arch,
  type ImageBuild,
  type ImageBuildPart,
  type ImageBuildPhase,
  type InstanceTypeInfo,
  type StartImageBuildRequest,
} from '@kiro-mgmt/shared';
import { addEvent, createBuild, getBuild, listBuilds, updateBuild, updateSettings } from './db';
import { describeInstances, getNodeSubnets, listInstanceTypes, runBuilder, terminateInstance } from './ec2';
import { env } from './env';
import { badRequest, conflict, notFound } from './http';
import { combineImages, deleteImages, resolveImage } from './images';

/**
 * 在管理台里构建 AIClient2API 镜像。
 *
 * 不使用 CodeBuild：每次构建为每种架构临时启动一台同架构的 EC2 构建机。构建机的首次启动脚本
 * 获取源码、原生构建这一种架构的镜像并按摘要推送到 ECR，然后关机（实例设置为关机即终止）。
 * 全部架构完成后，控制面把它们合并成一个多架构镜像并打上标签。
 *
 * 各架构都原生构建而不经过 QEMU 模拟：在 arm64 机器上模拟构建 x86_64 时 Go 编译器会崩溃，
 * 模拟也慢得多。
 *
 * 构建机把进度写到 S3（builds/<id>/<架构>/status.json）、日志写到 build.log，控制面读取它们
 * 来更新构建记录；构建机没有调用控制面接口的权限。
 */

const s3 = new S3Client({});

/** 超过这个时间仍未结束的构建会被终止（构建机自己也有 55 分钟的关机定时） */
const MAX_BUILD_MS = 60 * 60_000;
/** 构建机刚启动时 EC2 可能还查不到它，这段时间内不因“实例不存在”判失败 */
const LAUNCH_GRACE_MS = 90_000;
const LOG_TAIL_BYTES = 200_000;

/** 构建机的候选规格（4 vCPU），按优先顺序；选第一个在节点可用区里提供的 */
const BUILDER_TYPES: Record<Arch, string[]> = {
  arm64: ['c8g.xlarge', 'c7g.xlarge', 'c6g.xlarge', 'm8g.xlarge', 'm7g.xlarge', 'm6g.xlarge', 't4g.xlarge'],
  x86_64: ['c7i.xlarge', 'c6i.xlarge', 'm7i.xlarge', 'm6i.xlarge', 't3.xlarge'],
};

const PLATFORM: Record<Arch, string> = { arm64: 'linux/arm64', x86_64: 'linux/amd64' };
const ARCHS: Arch[] = ['arm64', 'x86_64'];
const BUILD_ID_PATTERN = /^\d{8}T\d{6}-[a-z0-9]{4}$/;

export function assertBuildId(id: string): string {
  if (!BUILD_ID_PATTERN.test(id)) throw notFound('构建记录不存在');
  return id;
}

/** 校验并补全构建参数。这些值会写进构建机的启动脚本，只接受不含任何 shell 特殊字符的写法。 */
export function normalizeBuildRequest(input: StartImageBuildRequest): {
  ref: string;
  repoUrl: string;
  archs: Arch[];
  setDefault: boolean;
} {
  const ref = String(input.ref ?? '').trim() || 'main';
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/.test(ref) || ref.includes('..') || ref.includes('//')) {
    throw badRequest('版本需为分支、标签或完整的提交哈希，只能包含字母、数字和 . _ / -');
  }
  const repoUrl = String(input.repoUrl ?? '').trim() || DEFAULT_SOURCE_REPO;
  if (
    repoUrl.length > 300 ||
    !/^https:\/\/[A-Za-z0-9][A-Za-z0-9.-]*(:\d{1,5})?\/[A-Za-z0-9._~/-]+$/.test(repoUrl) ||
    repoUrl.includes('..')
  ) {
    throw badRequest('源码仓库需为 https:// 开头的 Git 地址，且不能包含账号、密码或特殊字符');
  }
  const requested = input.archs === undefined ? ARCHS : input.archs;
  if (!Array.isArray(requested) || requested.some((arch) => arch !== 'arm64' && arch !== 'x86_64')) {
    throw badRequest('架构只能是 arm64 或 x86_64');
  }
  const archs = ARCHS.filter((arch) => requested.includes(arch));
  if (archs.length === 0) throw badRequest('至少选择一种架构');
  return { ref, repoUrl, archs, setDefault: input.setDefault === true };
}

/** 为某种架构选一个同架构的构建机规格 */
export function pickBuilderType(arch: Arch, offered: InstanceTypeInfo[]): InstanceTypeInfo | undefined {
  for (const type of BUILDER_TYPES[arch]) {
    const found = offered.find((item) => item.type === type && item.arch === arch && item.azs.length > 0);
    if (found) return found;
  }
  return undefined;
}

function newBuildId(now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').slice(0, 15);
  return `${stamp}-${randomId(4)}`;
}

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * 构建脚本的主体。为了能原样放进模板字符串，脚本里不使用花括号形式的变量展开。
 * 脚本以 root 身份作为实例的首次启动脚本运行。
 */
const BUILDER_SCRIPT = String.raw`
set -uo pipefail
export HOME=/root AWS_DEFAULT_REGION="$REGION"
LOG=/var/log/kiro-image-build.log
WORK=/var/lib/kiro-image-build
PREFIX="s3://$BUCKET/builds/$BUILD_ID/$ARCH"
mkdir -p "$WORK"
exec >>"$LOG" 2>&1

STATE=running; PHASE=preparing; COMMIT=""; VERSION=""; TAG=""; DIGEST=""; REUSED=""; MESSAGE=""

report() {
  python3 - "$STATE" "$PHASE" "$COMMIT" "$VERSION" "$TAG" "$DIGEST" "$REUSED" "$MESSAGE" > "$WORK/status.json" <<'PY'
import datetime, json, sys
keys = ["state", "phase", "commit", "version", "tag", "digest", "reused", "message"]
data = {key: value for key, value in zip(keys, sys.argv[1:]) if value}
data["updatedAt"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
print(json.dumps(data, ensure_ascii=False))
PY
  aws s3 cp "$WORK/status.json" "$PREFIX/status.json" --content-type application/json --only-show-errors || true
}

upload_log() {
  tail -c 300000 "$LOG" > "$WORK/build.log.part" || return 0
  aws s3 cp "$WORK/build.log.part" "$PREFIX/build.log" --content-type "text/plain; charset=utf-8" --only-show-errors || true
}

# 保险：无论脚本卡在哪里，55 分钟后强制关机（实例设置为关机即终止）
shutdown -h +55 || true

( while true; do sleep 8; upload_log; done ) &
UPLOADER=$!

finish() {
  code=$?
  trap - EXIT
  kill "$UPLOADER" 2>/dev/null || true
  if [ "$STATE" = running ]; then
    STATE=failed
    [ -n "$MESSAGE" ] || MESSAGE="构建脚本意外退出（退出码 $code）"
    echo "[build] 失败：$MESSAGE"
  fi
  report
  upload_log
  shutdown -h now
}
trap finish EXIT

fail() { MESSAGE="$1"; STATE=failed; echo "[build] 失败：$1"; exit 1; }
step() { PHASE="$1"; echo; echo "[build] $(date -u +%H:%M:%SZ) $2"; report; }
retry() {
  attempt=0
  until "$@"; do
    attempt=$((attempt + 1))
    [ "$attempt" -ge 5 ] && return 1
    sleep $((attempt * 5))
  done
}

step preparing "安装 Docker 与 Git（构建机架构 $(uname -m)，目标平台 $PLATFORM）"
case "$(uname -m)/$PLATFORM" in
  aarch64/linux/arm64 | x86_64/linux/amd64) ;;
  *) fail "构建机的架构与目标平台 $PLATFORM 不一致" ;;
esac
retry dnf install -y -q docker git >/dev/null || fail "安装 Docker 或 Git 失败"
systemctl start docker || fail "Docker 启动失败"
docker buildx version || fail "构建机上没有 docker buildx"

step cloning "获取源码 $REPO_URL @ $REF"
SRC="$WORK/src"
git init -q "$SRC" || fail "初始化源码目录失败"
git -C "$SRC" remote add origin "$REPO_URL" || fail "初始化源码目录失败"
retry git -C "$SRC" fetch -q --depth 1 origin "$REF" || fail "获取不到 $REF，请确认它是存在的分支、标签或完整的 40 位提交哈希"
git -C "$SRC" checkout -q FETCH_HEAD || fail "检出源码失败"
[ -f "$SRC/Dockerfile" ] || fail "源码根目录下没有 Dockerfile"
COMMIT=$(git -C "$SRC" rev-parse HEAD)
VERSION=$(head -c 200 "$SRC/VERSION" 2>/dev/null | tr -cd 'A-Za-z0-9._-' | cut -c1-40)
[ -n "$VERSION" ] || VERSION=0.0.0
TAG="$VERSION-$(echo "$COMMIT" | cut -c1-7)"

# 同一个提交已经构建过、且包含这次要的全部架构时不重复构建：重复构建会让标签指向新的摘要，
# 正在使用旧摘要的节点在镜像列表里就对不上标签了
EXISTING=$(aws ecr batch-get-image --repository-name "$REPO_NAME" --image-ids imageTag="$TAG" \
  --accepted-media-types application/vnd.oci.image.index.v1+json application/vnd.docker.distribution.manifest.list.v2+json \
  --query 'images[0].[imageId.imageDigest, imageManifest]' --output json 2>/dev/null || echo null)
COVERED=$(echo "$EXISTING" | python3 -c '
import json, sys
want = set(sys.argv[1].split(","))
try:
    digest, manifest = json.load(sys.stdin)
    have = {"%s/%s" % (m["platform"]["os"], m["platform"]["architecture"]) for m in json.loads(manifest).get("manifests", [])}
    print(digest if want <= have else "")
except Exception:
    print("")
' "$ALL_PLATFORMS")
if [ -n "$COVERED" ]; then
  DIGEST="$COVERED"; REUSED=1
  MESSAGE="镜像 $TAG 已经存在并包含所需的架构，没有重新构建"
  STATE=succeeded; PHASE=done
  echo
  echo "[build] $(date -u +%H:%M:%SZ) $MESSAGE"
  exit 0
fi

step building "构建镜像 $TAG（$PLATFORM）"
docker buildx create --name kiro-builder --driver docker-container --use || fail "创建 buildx 构建器失败"
aws ecr get-login-password | docker login --username AWS --password-stdin "$REGISTRY" || fail "登录 ECR 失败"
# 只推送这一种架构的镜像（按摘要、不带标签）；各架构都完成后由控制面合并并打标签
docker buildx build --builder kiro-builder --platform "$PLATFORM" --provenance=false --progress plain \
  --label "org.opencontainers.image.revision=$COMMIT" \
  --label "org.opencontainers.image.version=$VERSION" \
  --output "type=image,name=$ECR_URI,push-by-digest=true,name-canonical=true,push=true" \
  --metadata-file "$WORK/metadata.json" "$SRC" || fail "镜像构建或推送失败，详见构建日志"
DIGEST=$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["containerimage.digest"])' "$WORK/metadata.json") \
  || fail "读取不到构建结果的摘要"

STATE=succeeded; PHASE=done
echo
echo "[build] $(date -u +%H:%M:%SZ) 完成：$PLATFORM 的镜像已推送（$DIGEST）"
exit 0
`;

/** 生成某一架构构建机的首次启动脚本 */
export function buildBuilderScript(build: Pick<ImageBuild, 'id' | 'repoUrl' | 'ref' | 'archs'>, arch: Arch): string {
  const variables: Record<string, string> = {
    BUILD_ID: build.id,
    ARCH: arch,
    PLATFORM: PLATFORM[arch],
    ALL_PLATFORMS: build.archs.map((item) => PLATFORM[item]).join(','),
    REPO_URL: build.repoUrl,
    REF: build.ref,
    ECR_URI: env.ecrRepositoryUri,
    REGISTRY: env.ecrRepositoryUri.split('/')[0]!,
    REPO_NAME: env.ecrRepositoryName,
    REGION: env.region,
    BUCKET: env.artifactsBucket,
  };
  const header = Object.entries(variables).map(([name, value]) => `${name}=${shellQuote(value)}`);
  return ['#!/bin/bash', ...header, BUILDER_SCRIPT.trimStart()].join('\n');
}

// ───────────────────────────── 构建机上报的状态 ─────────────────────────────

interface BuilderReport {
  state?: 'running' | 'succeeded' | 'failed';
  phase?: ImageBuildPhase;
  commit?: string;
  version?: string;
  tag?: string;
  digest?: string;
  /** 镜像已存在、没有重新构建；此时 digest 是已有多架构镜像的摘要 */
  reused?: boolean;
  message?: string;
}

async function readObject(key: string, range?: string): Promise<string | undefined> {
  try {
    const result = await s3.send(new GetObjectCommand({ Bucket: env.artifactsBucket, Key: key, Range: range }));
    return await result.Body?.transformToString('utf8');
  } catch (error) {
    const name = (error as { name?: string }).name ?? '';
    if (name === 'NoSuchKey' || name === 'NotFound' || name === 'AccessDenied') return undefined;
    // 请求的范围超出对象大小（对象为空）
    if (name === 'InvalidRange') return '';
    throw error;
  }
}

const PHASES: ImageBuildPhase[] = ['launching', 'preparing', 'cloning', 'building', 'done'];

/** 只接受格式正确的字段：这些内容来自构建机，不能直接信任 */
export function parseBuilderReport(text: string | undefined): BuilderReport | undefined {
  if (!text) return undefined;
  let raw: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    raw = parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const pick = (key: string, pattern: RegExp): string | undefined => {
    const value = raw[key];
    return typeof value === 'string' && pattern.test(value) ? value : undefined;
  };
  const report: BuilderReport = {
    commit: pick('commit', /^[0-9a-f]{40}$/),
    version: pick('version', /^[A-Za-z0-9._-]{1,40}$/),
    tag: pick('tag', /^[A-Za-z0-9._-]{1,128}$/),
    digest: pick('digest', /^sha256:[0-9a-f]{64}$/),
  };
  if (raw.state === 'running' || raw.state === 'succeeded' || raw.state === 'failed') report.state = raw.state;
  if (typeof raw.phase === 'string' && (PHASES as string[]).includes(raw.phase)) report.phase = raw.phase as ImageBuildPhase;
  if (raw.reused === '1') report.reused = true;
  if (typeof raw.message === 'string') report.message = raw.message.replace(/[\u0000-\u001f]/g, ' ').slice(0, 500);
  return report;
}

const statusKey = (id: string, arch: Arch) => `builds/${id}/${arch}/status.json`;
const logKey = (id: string, arch: Arch) => `builds/${id}/${arch}/build.log`;

/** 各构建机日志的末尾部分 */
export async function readBuildLogs(build: Pick<ImageBuild, 'id' | 'parts'>): Promise<Array<{ arch: Arch; log: string }>> {
  return Promise.all(
    build.parts.map(async (part) => ({
      arch: part.arch,
      log: (await readObject(logKey(build.id, part.arch), `bytes=-${LOG_TAIL_BYTES}`)) ?? '',
    })),
  );
}

// ───────────────────────────── 构建的生命周期 ─────────────────────────────

const STILL_RUNNING = { expression: '#s = :running', names: { '#s': 'status' }, values: { ':running': 'running' } };
const isSettled = (report: BuilderReport | undefined) => report?.state === 'succeeded' || report?.state === 'failed';

/** 整体所处的阶段：最慢的那台构建机的阶段 */
function overallPhase(parts: ImageBuildPart[]): ImageBuildPhase {
  return PHASES[Math.min(...parts.map((part) => PHASES.indexOf(part.phase)))] ?? 'launching';
}

/** 把构建标记为结束；已被另一方收尾时返回 false */
async function closeBuild(build: ImageBuild, patch: Partial<ImageBuild>): Promise<boolean> {
  return updateBuild(build.id, { ...patch, finishedAt: new Date().toISOString() }, STILL_RUNNING);
}

/**
 * 终止还在运行的构建机，并删掉已经推送、但不会被合并的单架构镜像。
 * 各部分记录的摘要只会是这次构建新推送的单架构镜像（见 refreshBuild），不会是仓库里原有的镜像。
 */
async function cleanUp(parts: ImageBuildPart[]): Promise<void> {
  for (const part of parts) {
    if (!part.instanceId) continue;
    await terminateInstance(part.instanceId).catch((error) => console.error('terminate builder failed', error));
  }
  await deleteImages(parts.map((part) => part.digest).filter((digest): digest is string => Boolean(digest)));
}

async function failBuild(build: ImageBuild, message: string, progress: Partial<ImageBuild>): Promise<void> {
  const won = await closeBuild(build, { ...progress, status: 'failed', message });
  if (!won) return;
  await addEvent({ type: 'image.build-failed', level: 'error', message: `镜像构建失败（${build.ref}）：${message}` });
  await cleanUp(progress.parts ?? build.parts);
}

async function succeedBuild(
  build: ImageBuild,
  result: { tag: string; digest: string; note?: string },
  progress: Partial<ImageBuild>,
): Promise<void> {
  // 以 ECR 里实际存在的镜像为准
  let resolved;
  try {
    resolved = await resolveImage({ ref: '', label: result.tag, digest: result.digest, source: 'ecr' });
  } catch {
    await failBuild(build, '构建机报告成功，但镜像仓库里找不到对应的镜像', progress);
    return;
  }
  const won = await closeBuild(build, {
    ...progress,
    status: 'succeeded',
    phase: 'done',
    tag: result.tag,
    digest: result.digest,
    // 补充说明，例如“镜像已存在，没有重新构建”
    ...(result.note ? { message: result.note } : {}),
  });
  if (!won) return;
  await addEvent({
    type: 'image.build-succeeded',
    message: result.note || `镜像 ${result.tag} 构建完成（${build.archs.join('、')}）`,
    actor: build.createdBy,
  });
  if (build.setDefault) {
    await updateSettings({ defaultImage: resolved.image });
    await addEvent({ type: 'image.default', message: `默认镜像设为 ${resolved.image.label}`, actor: build.createdBy });
  }
}

/** 根据各构建机的上报和实例状态推进一条进行中的构建 */
export async function refreshBuild(build: ImageBuild, now: number = Date.now()): Promise<void> {
  if (build.status !== 'running') return;
  const age = now - Date.parse(build.createdAt);
  const readReport = async (arch: Arch) => parseBuilderReport(await readObject(statusKey(build.id, arch)));
  const reports = new Map<Arch, BuilderReport | undefined>();
  for (const part of build.parts) reports.set(part.arch, await readReport(part.arch));

  // 构建机不见了却没有最终状态：它可能刚写完状态就关机了，再读一次后仍没有才算失败
  const lost = new Set<Arch>();
  const unsettled = build.parts.filter((part) => part.instanceId && !isSettled(reports.get(part.arch)));
  if (unsettled.length > 0 && age > LAUNCH_GRACE_MS) {
    const snapshots = await describeInstances(unsettled.map((part) => part.instanceId!));
    for (const part of unsettled) {
      const snapshot = snapshots.get(part.instanceId!);
      if (snapshot && !['stopping', 'stopped', 'shutting-down', 'terminated'].includes(snapshot.state)) continue;
      const again = await readReport(part.arch);
      reports.set(part.arch, again);
      if (!isSettled(again)) lost.add(part.arch);
    }
  }

  // 把上报合并进各部分
  const parts: ImageBuildPart[] = build.parts.map((part) => {
    const report = reports.get(part.arch);
    const next: ImageBuildPart = { ...part };
    if (report?.phase) next.phase = report.phase;
    if (report?.state) next.state = report.state;
    // 发现镜像已存在的构建机上报的是仓库里原有镜像的摘要，不记到这一部分上：
    // 这里记录的摘要在构建失败或取消时会被当作残留删除
    if (report?.digest && !report.reused) next.digest = report.digest;
    if (report?.message) next.message = report.message;
    if (lost.has(part.arch)) {
      next.state = 'failed';
      next.message = '构建机在报告结果前就已终止，详见构建日志';
    } else if (!part.instanceId && age > LAUNCH_GRACE_MS) {
      next.state = 'failed';
      next.message = '构建机没有启动成功';
    }
    return next;
  });
  const known = [...reports.values()].filter((report): report is BuilderReport => report !== undefined);
  const progress: Partial<ImageBuild> = { parts, phase: overallPhase(parts) };
  const commit = known.find((report) => report.commit)?.commit;
  const version = known.find((report) => report.version)?.version;
  const tag = known.find((report) => report.tag)?.tag;
  if (commit) progress.commit = commit;
  if (version) progress.version = version;
  if (tag) progress.tag = tag;

  const reused = known.filter((report) => report.state === 'succeeded' && report.reused && report.digest);
  const reusedDigest = reused[0]?.digest;

  const failed = parts.find((part) => part.state === 'failed');
  if (failed) {
    const prefix = parts.length > 1 ? `${failed.arch}：` : '';
    await failBuild(build, `${prefix}${failed.message || '构建失败，详见构建日志'}`, progress);
    return;
  }
  if (age > MAX_BUILD_MS) {
    await failBuild(build, '构建超过 60 分钟仍未结束，已终止构建机', progress);
    return;
  }

  if (tag && parts.every((part) => part.state === 'succeeded')) {
    if (reused.length === parts.length && reused.every((report) => report.digest === reusedDigest)) {
      // 所有构建机都发现镜像已经存在
      await succeedBuild(build, { tag, digest: reusedDigest!, note: reused[0]!.message }, progress);
      return;
    }
    if (reused.length > 0 || parts.some((part) => !part.digest)) {
      // 只有在构建期间另有人推送或删除了同名镜像时才会出现
      await failBuild(build, '各构建机看到的镜像仓库状态不一致，请重新构建', progress);
      return;
    }
    let digest: string;
    try {
      digest = await combineImages(
        parts.map((part) => ({ arch: part.arch, digest: part.digest! })),
        [tag, 'latest'],
      );
    } catch (error) {
      await failBuild(build, `合并各架构的镜像失败：${(error as Error).message}`, progress);
      return;
    }
    await succeedBuild(build, { tag, digest }, progress);
    return;
  }

  const before = { parts: build.parts, phase: build.phase, commit: build.commit, version: build.version, tag: build.tag };
  if (JSON.stringify({ ...before, ...progress }) !== JSON.stringify(before)) {
    await updateBuild(build.id, progress, STILL_RUNNING);
  }
}

/** 推进所有进行中的构建（巡检与管理接口都会调用） */
export async function refreshActiveBuilds(): Promise<void> {
  const builds = await listBuilds();
  for (const build of builds) {
    if (build.status !== 'running') continue;
    await refreshBuild(build).catch((error) => console.error('refresh build failed', build.id, error));
  }
}

export async function startBuild(input: StartImageBuildRequest, actor: string | undefined): Promise<ImageBuild> {
  const request = normalizeBuildRequest(input);
  const active = (await listBuilds()).find((item) => item.status === 'running');
  if (active) throw conflict('已有镜像构建在进行，请等它结束或取消后再发起');

  // 先确定每种架构的构建机规格和子网，都可用才开始启动
  const offered = await listInstanceTypes();
  const subnets = await getNodeSubnets();
  const plan = request.archs.map((arch) => {
    const type = pickBuilderType(arch, offered);
    if (!type) throw badRequest(`节点所在的可用区里没有可用的 ${arch} 构建机规格`);
    const subnet = subnets.find((item) => type.azs.includes(item.az));
    if (!subnet) throw badRequest(`规格 ${type.type} 在节点子网所在的可用区内不可用`);
    return { arch, type, subnetId: subnet.subnetId };
  });

  const now = new Date();
  const build: ImageBuild = {
    id: newBuildId(now),
    ...request,
    status: 'running',
    phase: 'launching',
    parts: plan.map(({ arch, type }) => ({ arch, instanceType: type.type, state: 'running', phase: 'launching' })),
    createdAt: now.toISOString(),
    createdBy: actor,
  };
  await createBuild(build);
  try {
    for (const [index, { arch, type, subnetId }] of plan.entries()) {
      build.parts[index]!.instanceId = await runBuilder({
        buildId: build.id,
        arch,
        instanceType: type,
        subnetId,
        userData: buildBuilderScript(build, arch),
      });
    }
  } catch (error) {
    await closeBuild(build, { parts: build.parts, status: 'failed', message: `构建机启动失败：${(error as Error).message}` });
    await cleanUp(build.parts);
    throw error;
  }
  await updateBuild(build.id, { parts: build.parts });
  const machines = build.parts.map((part) => `${part.arch} ${part.instanceId} ${part.instanceType}`).join('，');
  await addEvent({ type: 'image.build-started', message: `开始构建镜像：${build.ref}（构建机：${machines}）`, actor });
  return build;
}

export async function cancelBuild(id: string, actor: string | undefined): Promise<ImageBuild> {
  const build = await getBuild(assertBuildId(id));
  if (!build) throw notFound('构建记录不存在');
  if (build.status !== 'running') throw conflict('这次构建已经结束');
  const won = await closeBuild(build, { status: 'cancelled', message: '已手动取消' });
  if (won) {
    await cleanUp(build.parts);
    await addEvent({ type: 'image.build-cancelled', message: `取消了镜像构建（${build.ref}）`, actor });
  }
  return (await getBuild(id)) ?? build;
}

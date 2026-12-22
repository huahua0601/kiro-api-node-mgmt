/**
 * 控制面、节点代理、管理台三方共用的数据模型与接口契约。
 * 本文件只含类型与常量，浏览器与 Node 均可引用。
 */

/** AIClient2API 中 Kiro 账号所在的号池类型 */
export const KIRO_PROVIDER_TYPE = 'claude-kiro-oauth';
/** 账号健康检查默认使用的模型；账号禁用了它时改用该账号仍可用的模型 */
export const DEFAULT_CHECK_MODEL = 'claude-haiku-4-5';
/** 每个账号最多可禁用的模型数 */
export const MAX_BLOCKED_MODELS = 100;
/** AIClient2API 容器监听端口（推理与管理接口共用） */
export const APP_PORT = 3000;
/** 节点代理默认同步间隔（秒） */
export const DEFAULT_SYNC_INTERVAL_SECONDS = 30;
/** 心跳超过该秒数视为离线 */
export const HEARTBEAT_TIMEOUT_SECONDS = 100;

export type Arch = 'arm64' | 'x86_64';

/** 一个可部署到节点的镜像版本 */
export interface ImageRef {
  /** 完整可拉取地址；ECR 镜像固定为 <仓库地址>@sha256:<摘要> */
  ref: string;
  /** 展示名称：ECR 标签，或外部镜像地址 */
  label: string;
  digest?: string;
  source: 'ecr' | 'external';
}

// ───────────────────────────── 设置 ─────────────────────────────

/** 对 AIClient2API config.json 的覆盖项（键名与其配置一致） */
export type AppConfigOverrides = Record<string, unknown>;

/** AIClient2API 容器的日志等级（config.json 的 LOG_LEVEL），从详细到精简 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];
export const DEFAULT_LOG_LEVEL: LogLevel = 'info';

export interface Settings {
  /** 所有节点共用的推理 API Key（AIClient2API 的 REQUIRED_API_KEY） */
  apiKey: string;
  apiKeyUpdatedAt: string;
  /** 待生效的新 Key，到 nextApiKeyAt 后所有节点同时切换 */
  nextApiKey?: string;
  nextApiKeyAt?: string;
  defaultInstanceType: string;
  defaultDiskGb: number;
  /** 新建节点默认使用的镜像 */
  defaultImage?: ImageRef;
  /** 节点摘流后等待在途请求结束的最长时间（秒） */
  drainSeconds: number;
  /** 节点至少有 1 个健康账号才接入统一出口 */
  requireHealthyAccount: boolean;
  /** 自动把未分配的账号分配到账号最少的在线节点 */
  autoAssign: boolean;
  /** 所有节点容器的默认日志等级；单个节点可以另行指定 */
  logLevel: LogLevel;
  appConfig: AppConfigOverrides;
  /** 告警邮箱（SNS 订阅） */
  alertEmail?: string;
  updatedAt: string;
}

export interface SettingsView extends Settings {
  /** 统一出口地址（CloudFront） */
  entryUrl: string;
  region: string;
  ecrRepositoryUri: string;
  /** 不允许通过 appConfig 覆盖的键 */
  protectedConfigKeys: string[];
  /** 系统下发给节点的基础配置（不含 API Key），供填写覆盖项时参考 */
  baseAppConfig: Record<string, unknown>;
}

export interface UpdateSettingsRequest {
  defaultInstanceType?: string;
  defaultDiskGb?: number;
  drainSeconds?: number;
  requireHealthyAccount?: boolean;
  autoAssign?: boolean;
  logLevel?: LogLevel;
  appConfig?: AppConfigOverrides;
  alertEmail?: string | null;
}

export interface RotateApiKeyRequest {
  /** 不填则自动生成 */
  apiKey?: string;
  /** 多少秒后生效，默认 60；0 表示节点下次同步时生效 */
  effectiveInSeconds?: number;
  /** 为真时取消尚未生效的轮换（忽略其他字段） */
  cancel?: boolean;
}

// ───────────────────────────── 节点 ─────────────────────────────

export type Ec2State = 'pending' | 'running' | 'stopping' | 'stopped' | 'shutting-down' | 'terminated' | 'unknown';
/** 节点在统一出口（ALB 目标组）中的状态 */
export type LbState = 'out' | 'in' | 'draining';
export type ContainerState = 'absent' | 'created' | 'running' | 'restarting' | 'exited' | 'paused' | 'dead' | 'unknown';

export interface ContainerStatus {
  state: ContainerState;
  /** 创建容器所用的镜像地址 */
  image?: string;
  /** GET /health 是否正常 */
  healthy: boolean;
  /** 管理接口是否可登录 */
  apiReady: boolean;
  startedAt?: string;
  /** 已应用的配置哈希 */
  configHash?: string;
  appVersion?: string;
  /** 当前镜像提供的 Kiro 模型名（含带日期后缀的别名）；节点代理从 AIClient2API 读取 */
  models?: string[];
}

export interface NodeSystemInfo {
  loadAvg1: number;
  cpuCount: number;
  memTotalMb: number;
  memAvailableMb: number;
  diskTotalGb: number;
  diskFreeGb: number;
}

export type NodeOpType = 'upgrade' | 'stop' | 'reboot' | 'resize' | 'terminate';

/** 节点上正在执行的多步操作 */
export interface NodeOp {
  id: string;
  type: NodeOpType;
  /** 当前步骤：prepull（预拉取镜像）| drain（摘流）| apply（切换容器）| stopping（等待停机）| rebooting（等待重启后上线）| release（等待节点交回账号） */
  step: string;
  startedAt: string;
  stepStartedAt: string;
  image?: ImageRef;
  previousImage?: ImageRef;
  instanceType?: string;
  skipDrain?: boolean;
  rolloutId?: string;
  message?: string;
  actor?: string;
  /** 操作开始时节点是否已接入统一出口 */
  wasInService?: boolean;
  /** 操作开始时实例是否处于停止状态（变更规格后保持停止） */
  wasStopped?: boolean;
  /** 重启前代理的启动时间，用于判断节点是否已重新上线 */
  marker?: string;
}

export interface NodeOpResult {
  type: NodeOpType;
  ok: boolean;
  finishedAt: string;
  message?: string;
}

export type NodeCommandType = 'health-check' | 'reset-health' | 'restart-container' | 'probe-models';
export interface NodeCommand {
  id: string;
  type: NodeCommandType;
  accountId?: string;
  /** probe-models：要检测的模型名（每个模型只列一个名字，不含重复的别名） */
  models?: string[];
  createdAt: string;
}

export interface NodeRecord {
  /** EC2 实例 ID */
  nodeId: string;
  name: string;
  instanceType: string;
  arch: Arch;
  az: string;
  subnetId: string;
  diskGb: number;
  createdAt: string;
  createdBy?: string;
  /** 创建时附加到 EC2 实例和磁盘上的自定义标签 */
  tags?: Record<string, string>;
  /** 本节点容器的日志等级；不填则跟随设置里的默认等级 */
  logLevel?: LogLevel;
  ec2State: Ec2State;
  publicIp?: string;
  privateIp?: string;
  /** 期望运行的镜像 */
  image?: ImageRef;
  /** 手动摘除：不接入统一出口 */
  drained: boolean;
  lbState: LbState;
  lbChangedAt?: string;
  lastSeenAt?: string;
  agentVersion?: string;
  agentStartedAt?: string;
  container?: ContainerStatus;
  /** 节点本地已拉取的镜像 */
  pulledImages?: string[];
  /** 节点上正在处理的推理请求数 */
  activeRequests?: number;
  system?: NodeSystemInfo;
  /** 号池中不归本系统管理的账号数（例如在原生界面手工添加的） */
  unmanagedProviders?: number;
  agentErrors?: string[];
  op?: NodeOp;
  lastOp?: NodeOpResult;
  usageRequestedAt?: string;
  usageFetchedAt?: string;
  commands?: NodeCommand[];
  /** 已发出的失联告警（值为发出时间），节点恢复心跳后清除；其他告警的状态见 lib/issues */
  alerts?: { offline?: string };
}

/**
 * 节点的综合状态：creating 实例启动中（新建或重新启动，尚未上线）；online 心跳正常；offline 实例在运行但失联；
 * stopping / stopped 停止中 / 已停止；terminating 终止中（含终止前的摘流与交回账号）；terminated 已终止
 */
export type NodeStatus = 'creating' | 'online' | 'offline' | 'stopping' | 'stopped' | 'terminating' | 'terminated';

export interface NodeView extends NodeRecord {
  status: NodeStatus;
  /** 心跳是否新鲜 */
  online: boolean;
  accountCount: number;
  healthyAccountCount: number;
  /** 未接入统一出口的原因；已接入时为空 */
  outOfServiceReason?: string;
  /** 实际下发给本节点的日志等级（节点自己的设置，否则为默认等级） */
  effectiveLogLevel: LogLevel;
  /** 节点容器是否已应用控制面当前下发的配置 */
  configSynced: boolean;
}

export interface CreateNodeRequest {
  name?: string;
  instanceType?: string;
  diskGb?: number;
  /** 一次创建多个，1–10 */
  count?: number;
  image?: ImageRef;
  /** 附加到 EC2 实例和磁盘上的自定义标签；一次创建多个时每个节点都带上 */
  tags?: Record<string, string>;
}

export interface UpdateNodeRequest {
  name?: string;
  drained?: boolean;
  /** 本节点容器的日志等级；null 表示恢复为跟随默认等级 */
  logLevel?: LogLevel | null;
}

export type NodeActionRequest =
  | { action: 'start' }
  | { action: 'stop'; skipDrain?: boolean }
  | { action: 'reboot'; skipDrain?: boolean }
  | { action: 'resize'; instanceType: string; skipDrain?: boolean }
  | { action: 'upgrade'; image: ImageRef; skipDrain?: boolean }
  | { action: 'terminate'; skipDrain?: boolean }
  | { action: 'cancel-op' }
  | { action: 'restart-container' }
  | { action: 'refresh-usage' };

export interface InstanceTypeInfo {
  type: string;
  vcpu: number;
  memoryGiB: number;
  arch: Arch;
  burstable: boolean;
  /** 提供该规格的可用区（限本系统的节点子网所在可用区） */
  azs: string[];
}

export interface LogLine {
  ts: number;
  message: string;
}

// ───────────────────────────── 账号 ─────────────────────────────

/** Kiro 凭据文件内容（AIClient2API 的格式） */
export interface KiroCredential {
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: string;
  /** social | builder-id | IdC 等 */
  authMethod?: string;
  clientId?: string;
  clientSecret?: string;
  profileArn?: string;
  region?: string;
  idcRegion?: string;
  startUrl?: string;
  provider?: string;
  [key: string]: unknown;
}

export type AccountState = 'unassigned' | 'assigned' | 'releasing';

/** 节点上报的账号状态 */
export interface AccountNodeStatus {
  nodeId: string;
  inPool: boolean;
  uuid?: string;
  isHealthy?: boolean;
  isDisabled?: boolean;
  errorCount?: number;
  lastErrorTime?: string | null;
  lastErrorMessage?: string | null;
  lastUsed?: string | null;
  usageCount?: number;
  needsRefresh?: boolean;
  activeRequests?: number;
  credVersion: number;
  reportedAt: string;
}

export interface AccountUsageItem {
  label: string;
  used: number;
  limit: number;
  percent: number;
  resetAt?: string | null;
  isExpired?: boolean;
}

export interface AccountUsage {
  plan?: string;
  email?: string;
  used?: number;
  limit?: number;
  percent?: number;
  resetAt?: string | null;
  items?: AccountUsageItem[];
  /** 查询失败时的错误信息 */
  error?: string | null;
  fetchedAt: string;
}

export type AccountSource = 'json' | 'refresh-token' | 'device-login';

/** 一个模型的检测结果：用这个账号向该模型发一次最小请求 */
export interface ModelProbeResult {
  /** 模型规范名（不带日期后缀） */
  model: string;
  ok: boolean;
  /** 失败原因 */
  message?: string;
  /** 这次请求的耗时 */
  ms?: number;
}

/** 账号最近一次模型检测 */
export interface AccountModelProbe {
  /** 最近一次发起检测的时间 */
  requestedAt: string;
  requestedBy?: string;
  /** 还没有返回结果的检测指令；节点返回结果后清除 */
  pendingId?: string;
  /** 下面这份结果的完成时间；早于 requestedAt 说明最近一次检测还没有结果 */
  finishedAt?: string;
  /** 执行检测的节点 */
  nodeId?: string;
  /** 已经有明确结论的模型；检测中断时只包含中断前测完的 */
  results?: ModelProbeResult[];
  /** 检测没能完成的原因 */
  error?: string;
}

export interface AccountRecord {
  accountId: string;
  name: string;
  note?: string;
  authMethod: string;
  region?: string;
  email?: string;
  source: AccountSource;
  /** 是否启用（停用后仍留在节点号池中，但不参与调度） */
  enabled: boolean;
  /**
   * 不让这个账号处理的模型（规范名，不带日期后缀）；为空表示全部模型可用。
   * 下发到节点时展开成号池条目的 notSupportedModels（包含各模型带日期后缀的别名）
   */
  blockedModels?: string[];
  /** 最近一次模型检测及其结果 */
  modelProbe?: AccountModelProbe;
  state: AccountState;
  /** 当前持有该账号的节点 */
  nodeId?: string;
  /** 迁移目标；releasing 且为空表示迁出后不再分配 */
  targetNodeId?: string;
  /** 管理员每替换一次凭据加 1，节点据此判断是否需要重新下发 */
  credVersion: number;
  /** 控制面所存凭据副本的哈希 */
  credHash: string;
  credUpdatedAt: string;
  tokenExpiresAt?: string;
  /** 刷新令牌的指纹，用于发现重复导入 */
  tokenFp?: string;
  nodeStatus?: AccountNodeStatus;
  usage?: AccountUsage;
  createdAt: string;
  updatedAt: string;
}

/**
 * 账号的综合状态：
 * healthy 可用；unhealthy 被节点标记为不健康；disabled 已停用；
 * pending 已分配、等待节点加载；unassigned 未分配；migrating 迁移中
 */
export type AccountHealth = 'healthy' | 'unhealthy' | 'disabled' | 'pending' | 'unassigned' | 'migrating';

export interface AccountView extends AccountRecord {
  health: AccountHealth;
  nodeName?: string;
  targetNodeName?: string;
  /** 模型检测正在节点上排队或执行 */
  probing?: boolean;
}

/** 导入时的分配方式：auto 自动均衡，none 暂不分配，或指定节点 */
export type AssignTarget = 'auto' | 'none' | { nodeId: string };

export type ImportAccountsRequest =
  | {
      kind: 'json';
      /** 每个元素是一份凭据 JSON（kiro-auth-token.json 的内容，Builder ID/IdC 需含 clientId 与 clientSecret） */
      credentials: KiroCredential[];
      /** 按下标与 credentials 对应的账号名称；可以比 credentials 短，缺少的自动命名 */
      names?: string[];
      target?: AssignTarget;
      /** 导入时刷新一次令牌以校验有效性，默认 false */
      validate?: boolean;
    }
  | {
      kind: 'refresh-tokens';
      /** Kiro 社交登录（Google/GitHub）的 refreshToken 列表 */
      refreshTokens: string[];
      region?: string;
      target?: AssignTarget;
    };

export interface ImportAccountResult {
  index: number;
  ok: boolean;
  accountId?: string;
  name?: string;
  error?: string;
  /** 与已有账号重复时，已有账号的 ID */
  duplicateOf?: string;
}

export interface StartDeviceLoginRequest {
  /** IAM Identity Center 的起始地址；不填则为 Builder ID */
  startUrl?: string;
  /** OIDC 区域，默认 us-east-1 */
  region?: string;
  name?: string;
  target?: AssignTarget;
}

export interface DeviceLoginSession {
  sessionId: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresAt: string;
  intervalSeconds: number;
}

export interface DeviceLoginPollResponse {
  status: 'pending' | 'done' | 'expired' | 'denied' | 'error';
  message?: string;
  account?: AccountView;
}

export interface UpdateAccountRequest {
  name?: string;
  note?: string;
  enabled?: boolean;
}

/** 调整一个或多个账号可用的模型：只改动 block / unblock 里列出的模型，其余保持不变 */
export interface SetAccountModelsRequest {
  accountIds: string[];
  /** 要禁用的模型 */
  block?: string[];
  /** 要恢复可用的模型 */
  unblock?: string[];
}

export interface MoveAccountRequest {
  /** 目标节点；null 表示取消分配 */
  nodeId: string | null;
  /** 原节点失联时强制接管，使用控制面最后同步到的凭据副本 */
  force?: boolean;
}

export interface AccountsActionRequest {
  action:
    | 'auto-assign'
    | 'refresh-usage'
    | 'health-check'
    | 'reset-health'
    | 'probe-models'
    | 'enable'
    | 'disable'
    | 'delete'
    | 'move';
  /** 不填表示全部（auto-assign 表示全部未分配账号） */
  accountIds?: string[];
  /** move 的目标节点；null 表示取消分配 */
  nodeId?: string | null;
  force?: boolean;
}

// ───────────────────────────── 镜像与滚动升级 ─────────────────────────────

export interface ImageInfo {
  /** 主标签 */
  tag: string;
  tags: string[];
  digest: string;
  ref: string;
  pushedAt: string;
  sizeMb: number;
  archs: Arch[];
  /** 期望运行该镜像的节点数 */
  nodeCount: number;
  isDefault: boolean;
}

export interface ImagesResponse {
  repositoryUri: string;
  images: ImageInfo[];
  defaultImage?: ImageRef;
  /** 发布新镜像的命令示例 */
  publishCommand: string;
}

// ───────────────────────────── 镜像构建 ─────────────────────────────

/** AIClient2API 官方 fork 的源码地址，构建镜像时的默认仓库 */
export const DEFAULT_SOURCE_REPO = 'https://github.com/huahua0601/AIClient2API.git';

export type ImageBuildStatus = 'running' | 'succeeded' | 'failed' | 'cancelled';
/** launching 构建机启动中；preparing 安装工具；cloning 获取源码；building 构建并推送；done 结束 */
export type ImageBuildPhase = 'launching' | 'preparing' | 'cloning' | 'building' | 'done';

/** 一次构建里某一种架构的部分：由一台该架构的临时 EC2 构建机完成 */
export interface ImageBuildPart {
  arch: Arch;
  instanceType: string;
  instanceId?: string;
  state: 'running' | 'succeeded' | 'failed';
  phase: ImageBuildPhase;
  /** 这一架构的镜像摘要（构建完成后） */
  digest?: string;
  message?: string;
}

/**
 * 一次镜像构建。每种架构各用一台同架构的临时构建机原生构建（不经过模拟），
 * 全部完成后由控制面合并成一个多架构镜像；构建机结束后自动终止。
 */
export interface ImageBuild {
  id: string;
  repoUrl: string;
  /** 分支、标签或完整的提交哈希 */
  ref: string;
  archs: Arch[];
  status: ImageBuildStatus;
  phase: ImageBuildPhase;
  /** 构建成功后是否设为新节点的默认镜像 */
  setDefault: boolean;
  parts: ImageBuildPart[];
  createdAt: string;
  createdBy?: string;
  finishedAt?: string;
  /** 以下在获取源码后才有 */
  commit?: string;
  version?: string;
  tag?: string;
  digest?: string;
  /** 失败或取消的原因 */
  message?: string;
}

export interface StartImageBuildRequest {
  /** 默认 main */
  ref?: string;
  /** 默认 DEFAULT_SOURCE_REPO */
  repoUrl?: string;
  /** 默认两种架构都构建 */
  archs?: Arch[];
  setDefault?: boolean;
}

export interface ImageBuildsResponse {
  builds: ImageBuild[];
  defaultRepoUrl: string;
}

export interface ImageBuildDetail {
  build: ImageBuild;
  /** 各构建机日志的末尾部分 */
  logs: Array<{ arch: Arch; log: string }>;
}

export type RolloutStatus = 'running' | 'paused' | 'completed' | 'cancelled';

export interface Rollout {
  id: string;
  image: ImageRef;
  nodeIds: string[];
  /** 已完成的节点 */
  done: string[];
  /** 正在升级的节点 */
  current?: string;
  status: RolloutStatus;
  skipDrain?: boolean;
  /** 当前节点升级前是否已接入出口；是则等它重新接入后再继续下一个 */
  currentWasInService?: boolean;
  message?: string;
  startedAt: string;
  finishedAt?: string;
  createdBy?: string;
}

export interface StartRolloutRequest {
  image: ImageRef;
  /** 不填表示所有未运行该镜像的节点 */
  nodeIds?: string[];
  skipDrain?: boolean;
}

// ───────────────────────────── 事件与概览 ─────────────────────────────

export type EventLevel = 'info' | 'warn' | 'error';

export interface EventRecord {
  id: string;
  ts: string;
  level: EventLevel;
  /** 例如 node.created、account.moved、alert.node-offline */
  type: string;
  message: string;
  nodeId?: string;
  accountId?: string;
  actor?: string;
}

/**
 * 需要管理员关注的问题：
 * node-offline 节点失联；account-unhealthy 账号不健康；quota 账号额度快用完或已用完；
 * model-gap 节点上有模型没有健康的账号可以处理；agent-errors 节点代理持续报错；disk 节点磁盘空间不足
 */
export type IssueKind = 'node-offline' | 'account-unhealthy' | 'quota' | 'model-gap' | 'agent-errors' | 'disk';

export interface Issue {
  /** 同一个问题在持续期间保持不变 */
  key: string;
  kind: IssueKind;
  level: 'warn' | 'error';
  /** 一句话概括 */
  title: string;
  /** 具体情况与影响 */
  message: string;
  nodeId?: string;
  accountId?: string;
  /** 问题开始的时间；不知道确切时间时为空 */
  since?: string;
}

export interface Overview {
  entryUrl: string;
  region: string;
  nodes: { total: number; online: number; inService: number; offline: number; stopped: number };
  accounts: {
    total: number;
    healthy: number;
    unhealthy: number;
    disabled: number;
    pending: number;
    unassigned: number;
    migrating: number;
  };
  defaultImage?: ImageRef;
  rollout?: Rollout | null;
  /** 待生效的 API Key 切换时间 */
  apiKeySwitchAt?: string;
  /** 当前存在的问题，严重的在前 */
  issues: Issue[];
  recentEvents: EventRecord[];
}

// ───────────────────────────── 节点代理同步协议 ─────────────────────────────

export interface AgentAccountReport {
  accountId: string;
  /** 节点已应用的凭据版本 */
  credVersion: number;
  /** 节点上凭据文件当前内容的哈希；文件缺失时为空串 */
  credHash: string;
  inPool: boolean;
  uuid?: string;
  isHealthy?: boolean;
  isDisabled?: boolean;
  errorCount?: number;
  lastErrorTime?: string | null;
  lastErrorMessage?: string | null;
  lastUsed?: string | null;
  usageCount?: number;
  needsRefresh?: boolean;
  activeRequests?: number;
}

export interface AgentCredentialUpdate {
  accountId: string;
  credVersion: number;
  credHash: string;
  credential: KiroCredential;
}

export interface AgentReleasedAccount {
  accountId: string;
  credVersion: number;
  credHash: string;
  /** 释放前读到的最终凭据；文件已不存在时为 null */
  credential: KiroCredential | null;
}

export interface AgentUsageReport {
  accountId: string;
  usage: AccountUsage;
}

export interface AgentCommandResult {
  id: string;
  ok: boolean;
  message?: string;
  /** probe-models：各模型的检测结果，model 是指令里给的模型名 */
  probe?: ModelProbeResult[];
}

/** POST /agent/sync 请求体：节点上报的当前状态 */
export interface SyncRequest {
  agentVersion: string;
  agentStartedAt: string;
  container: ContainerStatus;
  /** 本地已拉取的镜像（限控制面要求预拉取或运行的镜像） */
  pulledImages: string[];
  activeRequests: number;
  accounts: AgentAccountReport[];
  /** 本地内容与控制面副本不一致的凭据（令牌刷新后回传） */
  credentialUpdates?: AgentCredentialUpdate[];
  /** 已按要求从节点移除的账号及其最终凭据 */
  released?: AgentReleasedAccount[];
  usage?: AgentUsageReport[];
  usageFetchedAt?: string;
  unmanagedProviders?: number;
  system?: NodeSystemInfo;
  /** 最近一轮出现的错误，最多若干条 */
  errors?: string[];
  commandResults?: AgentCommandResult[];
}

export interface SyncDesiredAccount {
  accountId: string;
  name: string;
  enabled: boolean;
  credVersion: number;
  /** 控制面副本的哈希；节点本地哈希与之不同则在下次同步回传 */
  credHash: string;
  /** 仅在节点尚无该账号或版本落后时下发 */
  credential?: KiroCredential;
  /** 号池条目 notSupportedModels 的期望内容（已展开别名）；空数组表示全部模型可用 */
  blockedModels?: string[];
  /** 健康检查使用的模型（一个该账号没有禁用的模型） */
  checkModel?: string;
}

export interface SyncDesiredContainer {
  /** 期望运行的镜像；为空表示尚未指定，不启动容器 */
  image?: string;
  /** 需要提前拉取但暂不切换的镜像 */
  prepullImages: string[];
  /** 写入 configs/config.json 的完整内容 */
  config: Record<string, unknown>;
  configHash: string;
  /** 容器日志写入的 CloudWatch 日志组 */
  logGroup?: string;
}

/** POST /agent/sync 响应体：控制面下发的期望状态 */
export interface SyncResponse {
  nodeId: string;
  serverTime: string;
  /** 距下次同步的秒数 */
  syncIntervalSeconds: number;
  container: SyncDesiredContainer;
  accounts: SyncDesiredAccount[];
  /** 需要从节点移除并回传最终凭据的账号 */
  release: string[];
  /** 控制面已记录释放结果的账号，节点可删除本地残留文件 */
  releaseAcked: string[];
  /** 管理员要求刷新用量的时间；晚于节点上次查询时间则立即查询 */
  usageRequestedAt?: string;
  commands: NodeCommand[];
  /** 代理自更新：版本不同则下载替换并重启 */
  agent?: { version: string; url: string; sha256: string };
}

// ───────────────────────────── 通用 ─────────────────────────────

export interface ApiErrorBody {
  error: { code: string; message: string };
}

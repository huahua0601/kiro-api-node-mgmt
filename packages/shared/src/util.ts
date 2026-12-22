import {
  DEFAULT_CHECK_MODEL,
  HEARTBEAT_TIMEOUT_SECONDS,
  LOG_LEVELS,
  MAX_BLOCKED_MODELS,
  type AccountHealth,
  type AccountRecord,
  type AccountUsage,
  type LogLevel,
  type NodeRecord,
  type NodeStatus,
} from './types';

/** 键按字典序排列的 JSON 序列化，用于计算与格式无关的内容哈希 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of Object.keys(record).sort()) {
    if (record[key] === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${stableStringify(record[key])}`);
  }
  return `{${parts.join(',')}}`;
}

/** 本系统管理的凭据文件在容器内的相对路径（每个账号独占一个子目录） */
export function managedCredPath(accountId: string): string {
  return `configs/kiro/mgmt-${accountId}/mgmt-${accountId}.json`;
}

/** 从号池条目的凭据路径解析出账号 ID；不是本系统管理的路径则返回 null */
export function parseManagedCredPath(credPath: unknown): string | null {
  if (typeof credPath !== 'string') return null;
  const normalized = credPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const match = /^configs\/kiro\/mgmt-([A-Za-z0-9]+)\/mgmt-([A-Za-z0-9]+)\.json$/.exec(normalized);
  if (!match || match[1] !== match[2]) return null;
  return match[1]!;
}

export function isHeartbeatFresh(lastSeenAt: string | undefined, now: number = Date.now()): boolean {
  if (!lastSeenAt) return false;
  return now - Date.parse(lastSeenAt) <= HEARTBEAT_TIMEOUT_SECONDS * 1000;
}

export function nodeStatusOf(node: NodeRecord, now: number = Date.now()): NodeStatus {
  switch (node.ec2State) {
    case 'stopping':
      return 'stopping';
    case 'stopped':
      return 'stopped';
    case 'shutting-down':
      return 'terminating';
    case 'terminated':
      return 'terminated';
    case 'pending':
      // 实例正在启动（新建，或停止后重新启动）
      return 'creating';
    default:
      break;
  }
  if (node.op?.type === 'terminate') return 'terminating';
  if (isHeartbeatFresh(node.lastSeenAt, now)) return 'online';
  // 从未上报过心跳且创建不久：仍在初始化
  if (!node.lastSeenAt && now - Date.parse(node.createdAt) < 10 * 60 * 1000) return 'creating';
  return 'offline';
}

export function accountHealthOf(account: AccountRecord): AccountHealth {
  if (account.state === 'unassigned') return 'unassigned';
  if (account.state === 'releasing') return 'migrating';
  const status = account.nodeStatus;
  if (!status || status.nodeId !== account.nodeId || !status.inPool || status.credVersion < account.credVersion) {
    return 'pending';
  }
  if (!account.enabled || status.isDisabled) return 'disabled';
  return status.isHealthy === false ? 'unhealthy' : 'healthy';
}

/** 用量达到额度的这个百分比时提醒额度快用完了 */
export const QUOTA_WARN_PERCENT = 90;

/** 用量占额度的百分比：优先按 used / limit 计算，否则用接口给的 percent */
export function usagePercent(usage: AccountUsage | undefined): number | undefined {
  if (!usage) return undefined;
  if (usage.used !== undefined && usage.limit !== undefined && usage.limit > 0) {
    return (usage.used / usage.limit) * 100;
  }
  return usage.percent;
}

/** 生成用于展示的短 ID（小写字母与数字） */
export function randomId(length = 10): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < length; i++) out += alphabet[bytes[i]! % alphabet.length];
  return out;
}

export function maskSecret(value: string | undefined, visible = 4): string {
  if (!value) return '';
  if (value.length <= visible * 2) return '*'.repeat(value.length);
  return `${value.slice(0, visible)}…${value.slice(-visible)}`;
}

export function isLogLevel(value: unknown): value is LogLevel {
  return typeof value === 'string' && (LOG_LEVELS as readonly string[]).includes(value);
}

// ───────────────────────────── 节点标签 ─────────────────────────────

/** 每个节点最多可附加的自定义标签数（EC2 上限 50 个，其余留给系统标签） */
export const NODE_TAG_MAX_COUNT = 40;
export const NODE_TAG_KEY_MAX = 127;
export const NODE_TAG_VALUE_MAX = 255;
/** 系统自己使用的标签：Name 和以该前缀开头的键 */
export const NODE_TAG_RESERVED_PREFIX = 'kiro-mgmt:';

/** AWS 各服务通用的标签字符集：字母、数字、空格和 _ . : / = + - @ */
const TAG_TEXT = /^[\p{L}\p{N}\p{Zs}_.:/=+\-@]*$/u;

/** 检查一个标签；返回问题描述，没有问题时返回 undefined */
export function nodeTagProblem(key: string, value: string): string | undefined {
  if (key.length === 0) return '标签键不能为空';
  if (key !== key.trim()) return `标签键「${key}」首尾不能有空格`;
  if (key.length > NODE_TAG_KEY_MAX) return `标签键「${key.slice(0, 20)}…」超过 ${NODE_TAG_KEY_MAX} 个字符`;
  if (value.length > NODE_TAG_VALUE_MAX) return `标签「${key}」的值超过 ${NODE_TAG_VALUE_MAX} 个字符`;
  if (/^aws:/i.test(key)) return `标签键「${key}」不能以 aws: 开头（AWS 保留）`;
  if (key === 'Name' || key.toLowerCase().startsWith(NODE_TAG_RESERVED_PREFIX)) {
    return `标签键「${key}」由系统使用，不能自定义`;
  }
  if (!TAG_TEXT.test(key) || !TAG_TEXT.test(value)) {
    return `标签「${key}」含有不支持的字符，只能使用字母、数字、空格和 _ . : / = + - @`;
  }
  return undefined;
}

/**
 * 校验并规范化一组节点标签（去掉值首尾的空格）。
 * 有问题时返回第一个问题的描述。
 */
export function checkNodeTags(input: unknown): { tags: Record<string, string>; problem?: string } {
  if (input === undefined || input === null) return { tags: {} };
  if (typeof input !== 'object' || Array.isArray(input)) return { tags: {}, problem: '标签必须是键值对' };
  const tags: Record<string, string> = {};
  for (const [key, raw] of Object.entries(input as Record<string, unknown>)) {
    if (typeof raw !== 'string') return { tags: {}, problem: `标签「${key}」的值必须是文本` };
    const value = raw.trim();
    const problem = nodeTagProblem(key, value);
    if (problem) return { tags: {}, problem };
    tags[key] = value;
  }
  if (Object.keys(tags).length > NODE_TAG_MAX_COUNT) {
    return { tags: {}, problem: `最多可添加 ${NODE_TAG_MAX_COUNT} 个标签` };
  }
  return { tags };
}

// ───────────────────────────── 账号可用的模型 ─────────────────────────────

/** 模型的规范名：去掉末尾的日期后缀（claude-sonnet-4-5-20250929 → claude-sonnet-4-5） */
export function modelBaseName(model: string): string {
  return model.replace(/-\d{8}$/, '');
}

/** 一个模型及其全部名字（规范名在前，其后是带日期后缀的别名） */
export interface ModelGroup {
  name: string;
  ids: string[];
}

/** 把模型名按规范名归并，保持首次出现的顺序 */
export function groupModels(models: readonly string[] | undefined): ModelGroup[] {
  const groups = new Map<string, Set<string>>();
  for (const model of models ?? []) {
    const name = modelBaseName(model);
    if (!groups.has(name)) groups.set(name, new Set([name]));
    groups.get(name)!.add(model);
  }
  return [...groups].map(([name, ids]) => ({ name, ids: [...ids] }));
}

const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:\-]{0,99}$/;

/**
 * 校验并规范化一组要禁用的模型：转成规范名、去重、排序。
 * 有问题时返回第一个问题的描述。
 */
export function checkBlockedModels(input: unknown): { models: string[]; problem?: string } {
  if (input === undefined || input === null) return { models: [] };
  if (!Array.isArray(input)) return { models: [], problem: '模型列表必须是数组' };
  const models = new Set<string>();
  for (const raw of input) {
    if (typeof raw !== 'string' || !MODEL_NAME.test(raw.trim())) {
      return { models: [], problem: `模型名「${String(raw).slice(0, 40)}」不正确` };
    }
    models.add(modelBaseName(raw.trim()));
  }
  if (models.size > MAX_BLOCKED_MODELS) return { models: [], problem: `最多可禁用 ${MAX_BLOCKED_MODELS} 个模型` };
  return { models: [...models].sort() };
}

/**
 * 把账号禁用的模型展开成号池条目的 notSupportedModels。
 * AIClient2API 按请求里的模型名逐字比对，所以同一个模型带日期后缀的别名（取自节点上报的模型清单）要一并列出。
 */
export function expandBlockedModels(blocked: readonly string[] | undefined, catalog: readonly string[] | undefined): string[] {
  const bases = new Set((blocked ?? []).map(modelBaseName));
  if (bases.size === 0) return [];
  const names = new Set(bases);
  for (const model of catalog ?? []) {
    if (bases.has(modelBaseName(model))) names.add(model);
  }
  return [...names].sort();
}

/** 给账号挑一个健康检查用的模型：默认模型没被禁用就用它，否则从模型清单里挑一个没被禁用的，优先轻量的 */
export function pickCheckModel(blocked: readonly string[] | undefined, catalog: readonly string[] | undefined): string {
  const bases = new Set((blocked ?? []).map(modelBaseName));
  if (!bases.has(modelBaseName(DEFAULT_CHECK_MODEL))) return DEFAULT_CHECK_MODEL;
  const allowed = groupModels(catalog)
    .map((group) => group.name)
    .filter((name) => !bases.has(name));
  return (
    allowed.find((name) => name.includes('haiku')) ??
    allowed.find((name) => name.includes('sonnet')) ??
    allowed[0] ??
    DEFAULT_CHECK_MODEL
  );
}

/** 某个节点上已经没有任何启用的账号可以处理的模型 */
export interface ModelCoverageGap {
  nodeId: string;
  nodeName: string;
  models: string[];
}

/**
 * 找出各节点上没有账号可用的模型。统一出口不看请求里的模型，请求落到哪个节点是随机的，
 * 所以某个模型只要在一个节点上没有可用账号，落到该节点的这类请求就会失败。
 * 只看已分配且启用的账号；没有这类账号的节点（本来就不能处理请求）不算。
 */
export function modelCoverageGaps(
  accounts: readonly Pick<AccountRecord, 'nodeId' | 'state' | 'enabled' | 'blockedModels'>[],
  nodes: readonly Pick<NodeRecord, 'nodeId' | 'name' | 'container'>[],
): ModelCoverageGap[] {
  const gaps: ModelCoverageGap[] = [];
  for (const node of nodes) {
    const serving = accounts.filter(
      (account) => account.nodeId === node.nodeId && account.state === 'assigned' && account.enabled,
    );
    if (serving.length === 0) continue;
    const blockedSets = serving.map((account) => new Set((account.blockedModels ?? []).map(modelBaseName)));
    // 节点还没上报模型清单时，只能检查被禁用过的模型
    const names = new Set([
      ...groupModels(node.container?.models).map((group) => group.name),
      ...blockedSets.flatMap((set) => [...set]),
    ]);
    const models = [...names].filter((name) => blockedSets.every((set) => set.has(name)));
    if (models.length > 0) gaps.push({ nodeId: node.nodeId, nodeName: node.name || node.nodeId, models });
  }
  return gaps;
}

// ───────────────────────────── 模型检测 ─────────────────────────────

/** 一次检测最多检测的模型数 */
export const MAX_PROBE_MODELS = 40;
/** 一次请求最多检测多少个账号：每个账号要向每个模型各发一次请求，同一节点上逐个执行 */
export const MAX_PROBE_ACCOUNTS = 20;

/**
 * 检测时每个模型用哪个名字发请求：同一个模型的各个别名在 Kiro 侧是同一个模型，只测一个。
 * 清单里有规范名就用规范名，否则用清单里的第一个别名。
 */
export function probeTargets(catalog: readonly string[] | undefined): string[] {
  const listed = new Set(catalog ?? []);
  return groupModels(catalog)
    .map((group) => (listed.has(group.name) ? group.name : (group.ids.find((id) => listed.has(id)) ?? group.name)))
    .slice(0, MAX_PROBE_MODELS);
}

export interface ModelProbeSummary {
  /** 检测通过的模型数 */
  ok: number;
  /** 检测失败的模型 */
  failed: string[];
  /** 检测失败、但账号还没有禁用的模型：请求分到这个账号时会出错 */
  failedAllowed: string[];
  /** 账号已禁用、但检测通过的模型：可以考虑恢复 */
  recovered: string[];
  /** 全部模型都失败：多半是账号本身的问题（凭据、额度），不是个别模型的问题 */
  allFailed: boolean;
}

/** 汇总账号最近一次有结果的模型检测；没有结果时返回 undefined */
export function probeSummary(account: Pick<AccountRecord, 'blockedModels' | 'modelProbe'>): ModelProbeSummary | undefined {
  const results = account.modelProbe?.results;
  if (!results || results.length === 0) return undefined;
  const blocked = new Set((account.blockedModels ?? []).map(modelBaseName));
  const failed = results.filter((result) => !result.ok).map((result) => result.model);
  return {
    ok: results.length - failed.length,
    failed,
    failedAllowed: failed.filter((model) => !blocked.has(model)),
    recovered: results.filter((result) => result.ok && blocked.has(result.model)).map((result) => result.model),
    allFailed: failed.length === results.length,
  };
}

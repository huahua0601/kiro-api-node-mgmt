import {
  HEARTBEAT_TIMEOUT_SECONDS,
  LOG_LEVELS,
  type AccountHealth,
  type AccountRecord,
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

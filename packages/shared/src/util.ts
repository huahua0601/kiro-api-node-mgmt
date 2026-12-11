import {
  HEARTBEAT_TIMEOUT_SECONDS,
  type AccountHealth,
  type AccountRecord,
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

import {
  QUOTA_WARN_PERCENT,
  accountHealthOf,
  modelBaseName,
  modelCoverageGaps,
  nodeStatusOf,
  usagePercent,
  type AccountRecord,
  type Issue,
  type IssueKind,
  type NodeRecord,
} from '@kiro-mgmt/shared';
import { raiseAlert } from './alerts';
import { addEvent, deleteCache, getCache, putCache } from './db';

/**
 * 需要管理员关注的问题：从节点和账号的当前状态算出来，概览页直接展示；
 * 其中额度、模型缺口、代理报错、磁盘这几类由巡检在首次出现（或加重）时发告警。
 * 节点失联和账号不健康的告警在别处发（巡检的失联检查、节点同步），这里只负责展示。
 */

/** 磁盘可用空间低于这个比例或这个大小时提醒 */
const DISK_FREE_RATIO = 0.1;
const DISK_FREE_GB = 2;

interface Rule {
  /** 发告警时的事件类型 */
  type: string;
  /** 问题持续这么久才算数，避免对一闪而过的情况告警 */
  delayMs: number;
}

/** 由本模块发告警的问题种类 */
const RULES: Partial<Record<IssueKind, Rule>> = {
  quota: { type: 'alert.quota', delayMs: 0 },
  // 账号健康状态偶尔会抖动，迁移账号时也会短暂出现缺口
  'model-gap': { type: 'alert.model-gap', delayMs: 5 * 60_000 },
  // 代理只上报最近一轮的错误：偶发一次不算，反复出现才算
  'agent-errors': { type: 'alert.agent-errors', delayMs: 10 * 60_000 },
  disk: { type: 'alert.disk-low', delayMs: 0 },
};

/** 问题消失后保留这么久的记录：期间再次出现算同一个问题，不重复告警 */
const CLEAR_GRACE_MS = 10 * 60_000;
/** 还没告警过的问题：这么久没再出现就当它没发生过 */
const PENDING_GRACE_MS = 3 * 60_000;

const STATE_KEY = 'alert-issues';
const STATE_TTL_SECONDS = 30 * 24 * 3600;

export interface DetectedIssue extends Issue {
  /** 这个问题目前包含的各个部分；出现了没告警过的部分（新的模型、额度从快用完变成用完）会再告警一次 */
  parts: string[];
}

interface Tracked {
  kind: IssueKind;
  title: string;
  nodeId?: string;
  accountId?: string;
  since: number;
  lastSeen: number;
  /** 已经告警过的部分；没告警过时为空 */
  alerted?: string[];
}

export type IssueState = Record<string, Tracked>;

const number = (value: number | undefined, digits = 0) =>
  value === undefined ? '?' : value.toLocaleString('en-US', { maximumFractionDigits: digits });

/** 邮件里的时间：2026-01-31 08:00 UTC；解析不了就原样给出 */
function timeText(value: string): string {
  const time = Date.parse(value);
  return Number.isNaN(time) ? value : `${new Date(time).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function toIssue(issue: DetectedIssue): Issue {
  const copy: Partial<DetectedIssue> = { ...issue };
  delete copy.parts;
  return copy as Issue;
}

/** 从当前状态找出全部问题，严重的在前 */
export function findIssues(nodes: readonly NodeRecord[], accounts: readonly AccountRecord[], now: number): DetectedIssue[] {
  const issues: DetectedIssue[] = [];
  const nodeNames = new Map(nodes.map((node) => [node.nodeId, node.name || node.nodeId]));
  const online = nodes.filter((node) => nodeStatusOf(node, now) === 'online');

  for (const node of nodes) {
    if (nodeStatusOf(node, now) !== 'offline') continue;
    const silentMinutes = node.lastSeenAt ? Math.round((now - Date.parse(node.lastSeenAt)) / 60_000) : undefined;
    issues.push({
      key: `node-offline:${node.nodeId}`,
      kind: 'node-offline',
      level: 'error',
      title: `节点 ${node.name} 失联`,
      message:
        silentMinutes === undefined
          ? '实例在运行，但创建后一直没有上线。'
          : `实例在运行，但已经 ${silentMinutes} 分钟没有心跳。`,
      nodeId: node.nodeId,
      since: node.lastSeenAt,
      parts: [],
    });
  }

  for (const account of accounts) {
    if (accountHealthOf(account) !== 'unhealthy') continue;
    const status = account.nodeStatus;
    issues.push({
      key: `account-unhealthy:${account.accountId}`,
      kind: 'account-unhealthy',
      level: 'error',
      title: `账号 ${account.name} 不健康`,
      message: `节点 ${nodeNames.get(account.nodeId ?? '') ?? account.nodeId} 不再把请求分给它。最近的错误：${(
        status?.lastErrorMessage ?? '未知'
      ).slice(0, 200)}`,
      accountId: account.accountId,
      nodeId: account.nodeId,
      since: status?.lastErrorTime ?? undefined,
      parts: [],
    });
  }

  // 模型缺口：只看已接入出口的节点，只算健康的账号
  const healthy = accounts.filter((account) => accountHealthOf(account) === 'healthy');
  const serving = online.filter((node) => node.lbState === 'in');
  // 在所有启用的账号上都禁用了的模型，视为管理员有意不提供，不算缺口
  const active = accounts.filter((account) => account.state === 'assigned' && account.enabled);
  const blockedSets = active.map((account) => new Set((account.blockedModels ?? []).map(modelBaseName)));
  const withdrawn = (model: string) => blockedSets.length > 0 && blockedSets.every((set) => set.has(model));
  for (const gap of modelCoverageGaps(healthy, serving)) {
    const models = gap.models.filter((model) => !withdrawn(model)).sort();
    if (models.length === 0) continue;
    issues.push({
      key: `model-gap:${gap.nodeId}`,
      kind: 'model-gap',
      level: 'warn',
      title: `节点 ${gap.nodeName} 上有 ${models.length} 个模型没有账号可以处理`,
      message: `节点 ${gap.nodeName} 上没有健康的账号可以处理这些模型：${models.join('、')}。统一出口不按模型选择节点，落到这个节点的这些模型的请求会失败。`,
      nodeId: gap.nodeId,
      parts: models,
    });
  }

  for (const account of accounts) {
    if (account.state !== 'assigned' || !account.enabled || !account.usage || account.usage.error) continue;
    const percent = usagePercent(account.usage);
    if (percent === undefined || percent < QUOTA_WARN_PERCENT) continue;
    const { used, limit, resetAt } = account.usage;
    const out = percent >= 100;
    issues.push({
      key: `quota:${account.accountId}`,
      kind: 'quota',
      level: 'warn',
      title: out ? `账号 ${account.name} 的额度已用完` : `账号 ${account.name} 的额度快用完了`,
      message: `账号 ${account.name} 已用 ${number(used)} / ${number(limit)}（${number(percent)}%）${
        resetAt ? `，额度在 ${timeText(resetAt)} 重置` : ''
      }。${out ? '超出额度后能否继续调用取决于账号的套餐。' : ''}`,
      accountId: account.accountId,
      nodeId: account.nodeId,
      parts: out ? ['near', 'out'] : ['near'],
    });
  }

  for (const node of online) {
    const system = node.system;
    if (system && system.diskTotalGb > 0) {
      const low = system.diskFreeGb < DISK_FREE_GB || system.diskFreeGb / system.diskTotalGb < DISK_FREE_RATIO;
      if (low) {
        issues.push({
          key: `disk:${node.nodeId}`,
          kind: 'disk',
          level: 'warn',
          title: `节点 ${node.name} 磁盘空间不足`,
          message: `节点 ${node.name} 的磁盘只剩 ${number(system.diskFreeGb, 1)} / ${number(system.diskTotalGb, 1)} GB。空间用尽后容器无法保存刷新后的凭据，也拉取不了新镜像。`,
          nodeId: node.nodeId,
          parts: [],
        });
      }
    }
    // 节点操作期间的错误（例如升级时拉取镜像失败）由操作本身报告
    const errors = node.op ? [] : (node.agentErrors ?? []);
    if (errors.length > 0) {
      issues.push({
        key: `agent-errors:${node.nodeId}`,
        kind: 'agent-errors',
        level: 'warn',
        title: `节点 ${node.name} 的代理持续报错`,
        message: `节点 ${node.name} 的代理最近的错误：${errors
          .slice(0, 3)
          .map((line) => line.slice(0, 200))
          .join('；')}`,
        nodeId: node.nodeId,
        parts: [],
      });
    }
  }

  const rank = (issue: Issue) => (issue.level === 'error' ? 0 : 1);
  return issues.sort((a, b) => rank(a) - rank(b));
}

/**
 * 根据这一轮找到的问题更新跟踪记录（纯函数）。
 * raise：这一轮要发告警的问题；resolved：告警过、现在已经解除的问题。
 */
export function trackIssues(
  previous: IssueState,
  issues: readonly DetectedIssue[],
  now: number,
): { state: IssueState; raise: DetectedIssue[]; resolved: Tracked[] } {
  const state: IssueState = {};
  const raise: DetectedIssue[] = [];
  const resolved: Tracked[] = [];
  const present = new Set<string>();

  for (const issue of issues) {
    const rule = RULES[issue.kind];
    if (!rule) continue;
    present.add(issue.key);
    const before = previous[issue.key];
    const entry: Tracked = {
      kind: issue.kind,
      title: issue.title,
      ...(issue.nodeId ? { nodeId: issue.nodeId } : {}),
      ...(issue.accountId ? { accountId: issue.accountId } : {}),
      since: before?.since ?? now,
      lastSeen: now,
      ...(before?.alerted ? { alerted: before.alerted } : {}),
    };
    if (now - entry.since >= rule.delayMs) {
      const known = new Set(entry.alerted ?? []);
      if (!entry.alerted || issue.parts.some((part) => !known.has(part))) {
        raise.push(issue);
        entry.alerted = [...new Set([...known, ...issue.parts])];
      }
    }
    state[issue.key] = entry;
  }

  for (const [key, entry] of Object.entries(previous)) {
    if (present.has(key)) continue;
    if (now - entry.lastSeen <= (entry.alerted ? CLEAR_GRACE_MS : PENDING_GRACE_MS)) state[key] = entry;
    else if (entry.alerted) resolved.push(entry);
  }
  return { state, raise, resolved };
}

/** 巡检调用：对新出现或加重的问题发告警，对已解除的问题记一条事件 */
export async function checkIssueAlerts(
  nodes: readonly NodeRecord[],
  accounts: readonly AccountRecord[],
  now: number,
): Promise<void> {
  const previous = (await getCache<IssueState>(STATE_KEY)) ?? {};
  const { state, raise, resolved } = trackIssues(previous, findIssues(nodes, accounts, now), now);
  // 先保存再发告警：发送中途失败时宁可漏发一次，也不要每分钟重复发
  if (Object.keys(state).length > 0) await putCache(STATE_KEY, state, STATE_TTL_SECONDS);
  else if (Object.keys(previous).length > 0) await deleteCache(STATE_KEY);

  for (const issue of raise) {
    await raiseAlert({
      subject: issue.title,
      type: RULES[issue.kind]!.type,
      message: issue.message,
      nodeId: issue.nodeId,
      accountId: issue.accountId,
    });
  }
  const nodeIds = new Set(nodes.map((node) => node.nodeId));
  const accountIds = new Set(accounts.map((account) => account.accountId));
  for (const entry of resolved) {
    // 节点或账号已经删除：不存在“解除”
    if (entry.nodeId && !nodeIds.has(entry.nodeId)) continue;
    if (entry.accountId && !accountIds.has(entry.accountId)) continue;
    await addEvent({
      type: 'alert.resolved',
      message: `告警解除：${entry.title}`,
      nodeId: entry.nodeId,
      accountId: entry.accountId,
    });
  }
}

/** 概览页展示的问题：需要持续一段时间才算数的问题，在达到时间之前不显示 */
export async function currentIssues(
  nodes: readonly NodeRecord[],
  accounts: readonly AccountRecord[],
  now: number,
): Promise<Issue[]> {
  const found = findIssues(nodes, accounts, now);
  const tracked = found.some((issue) => RULES[issue.kind]) ? ((await getCache<IssueState>(STATE_KEY)) ?? {}) : {};
  const issues: Issue[] = [];
  for (const issue of found.map(toIssue)) {
    const rule = RULES[issue.kind];
    if (!rule) {
      issues.push(issue);
      continue;
    }
    const since = tracked[issue.key]?.since;
    if (rule.delayMs > 0 && (since === undefined || now - since < rule.delayMs)) continue;
    issues.push({ ...issue, ...(since !== undefined ? { since: new Date(since).toISOString() } : {}) });
  }
  return issues;
}

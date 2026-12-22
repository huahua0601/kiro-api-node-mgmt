import {
  accountHealthOf,
  nodeStatusOf,
  randomId,
  type AccountRecord,
  type AccountSource,
  type AccountView,
  type AssignTarget,
  type KiroCredential,
  type NodeRecord,
} from '@kiro-mgmt/shared';
import {
  addEvent,
  createAccount,
  deleteAccount,
  deleteCredential,
  listAccounts,
  listNodes,
  putCredential,
  updateAccount,
} from './db';
import { badRequest, conflict } from './http';
import { summarizeCredential } from './kiro';

const stateIs = (state: string, credVersion: number) => ({
  expression: '#st = :st AND credVersion = :cv',
  names: { '#st': 'state' },
  values: { ':st': state, ':cv': credVersion },
});

export function toAccountView(account: AccountRecord, nodesById: Map<string, NodeRecord>): AccountView {
  const node = account.nodeId ? nodesById.get(account.nodeId) : undefined;
  // 检测指令还在节点的待执行列表里才算“检测中”；指令丢了（节点被终止等）就不再显示
  const pendingId = account.modelProbe?.pendingId;
  const probing = pendingId !== undefined && (node?.commands ?? []).some((command) => command.id === pendingId);
  return {
    ...account,
    health: accountHealthOf(account),
    nodeName: node?.name,
    targetNodeName: account.targetNodeId ? nodesById.get(account.targetNodeId)?.name : undefined,
    ...(probing ? { probing } : {}),
  };
}

/** 节点能否接收新分配的账号 */
export function canReceiveAccounts(node: NodeRecord, now = Date.now()): boolean {
  if (node.drained) return false;
  if (node.op && node.op.type !== 'upgrade' && node.op.type !== 'reboot') return false;
  return nodeStatusOf(node, now) === 'online';
}

/** 节点能否作为手动迁移的目标（允许暂时离线的节点，但不允许正在终止的） */
export function canBeMoveTarget(node: NodeRecord): boolean {
  if (node.op?.type === 'terminate') return false;
  return node.ec2State !== 'terminated' && node.ec2State !== 'shutting-down';
}

function loadOf(accounts: AccountRecord[]): Map<string, number> {
  const load = new Map<string, number>();
  for (const account of accounts) {
    // 迁移中的账号计入目标节点
    const holder = account.state === 'releasing' ? account.targetNodeId : account.nodeId;
    if (holder) load.set(holder, (load.get(holder) ?? 0) + 1);
  }
  return load;
}

function pickLeastLoaded(nodes: NodeRecord[], load: Map<string, number>): NodeRecord | undefined {
  return [...nodes].sort(
    (a, b) => (load.get(a.nodeId) ?? 0) - (load.get(b.nodeId) ?? 0) || a.createdAt.localeCompare(b.createdAt),
  )[0];
}

/** 把未分配的账号分给账号最少的在线节点，返回分配的数量 */
export async function autoAssign(
  options: { accountIds?: string[]; actor?: string; accounts?: AccountRecord[]; nodes?: NodeRecord[] } = {},
): Promise<number> {
  const accounts = options.accounts ?? (await listAccounts());
  const candidates = accounts.filter(
    (account) =>
      account.state === 'unassigned' && (!options.accountIds || options.accountIds.includes(account.accountId)),
  );
  if (candidates.length === 0) return 0;
  const nodes = (options.nodes ?? (await listNodes())).filter((node) => canReceiveAccounts(node));
  if (nodes.length === 0) return 0;
  const load = loadOf(accounts);
  let assigned = 0;
  for (const account of candidates) {
    const node = pickLeastLoaded(nodes, load)!;
    const ok = await updateAccount(
      account.accountId,
      { nodeId: node.nodeId, state: 'assigned', credVersion: account.credVersion + 1 },
      ['targetNodeId', 'nodeStatus'],
      stateIs('unassigned', account.credVersion),
    );
    if (!ok) continue;
    load.set(node.nodeId, (load.get(node.nodeId) ?? 0) + 1);
    assigned++;
    await addEvent({
      type: 'account.assigned',
      message: `账号 ${account.name} 已自动分配到节点 ${node.name}`,
      accountId: account.accountId,
      nodeId: node.nodeId,
      actor: options.actor ?? 'system',
    });
  }
  return assigned;
}

/**
 * 迁移账号。
 * 普通迁移分两步：先标记为迁出，等原节点交回最终凭据后再交给目标节点；
 * force 为真时直接改归属，使用控制面最后同步到的凭据副本。
 */
export async function moveAccount(
  account: AccountRecord,
  targetNodeId: string | null,
  force: boolean,
  actor: string,
  nodesById: Map<string, NodeRecord>,
): Promise<void> {
  const target = targetNodeId ? nodesById.get(targetNodeId) : undefined;
  if (targetNodeId && !target) throw badRequest('目标节点不存在');
  if (target && !canBeMoveTarget(target)) throw badRequest(`节点 ${target.name} 正在终止，不能作为迁移目标`);
  const targetLabel = target ? `节点 ${target.name}` : '未分配';
  const holder = account.nodeId ? nodesById.get(account.nodeId) : undefined;

  // 没有持有节点（未分配，或持有节点已不存在）：直接改归属
  if (account.state === 'unassigned' || !holder) {
    if (!target) {
      if (account.state !== 'unassigned') await forceUnassign(account, '原节点已不存在');
      return;
    }
    const ok = await updateAccount(
      account.accountId,
      { nodeId: target.nodeId, state: 'assigned', credVersion: account.credVersion + 1 },
      ['targetNodeId', 'nodeStatus'],
      { expression: 'credVersion = :cv', values: { ':cv': account.credVersion } },
    );
    if (!ok) throw conflict('账号状态已变化，请刷新后重试');
    await addEvent({
      type: 'account.assigned',
      message: `账号 ${account.name} 已分配到${targetLabel}`,
      accountId: account.accountId,
      nodeId: target.nodeId,
      actor,
    });
    return;
  }

  if (account.state === 'assigned' && account.nodeId === targetNodeId) return;

  if (force) {
    const ok = target
      ? await updateAccount(
          account.accountId,
          { nodeId: target.nodeId, state: 'assigned', credVersion: account.credVersion + 1 },
          ['targetNodeId', 'nodeStatus'],
          { expression: 'credVersion = :cv', values: { ':cv': account.credVersion } },
        )
      : await updateAccount(
          account.accountId,
          { state: 'unassigned', credVersion: account.credVersion + 1 },
          ['nodeId', 'targetNodeId', 'nodeStatus'],
          { expression: 'credVersion = :cv', values: { ':cv': account.credVersion } },
        );
    if (!ok) throw conflict('账号状态已变化，请刷新后重试');
    await addEvent({
      level: 'warn',
      type: 'account.force-moved',
      message: `账号 ${account.name} 已从节点 ${holder.name} 强制接管到${targetLabel}（使用控制面最后同步的凭据副本）`,
      accountId: account.accountId,
      nodeId: target?.nodeId ?? holder.nodeId,
      actor,
    });
    return;
  }

  const ok = target
    ? await updateAccount(account.accountId, { state: 'releasing', targetNodeId: target.nodeId }, [], {
        expression: 'credVersion = :cv',
        values: { ':cv': account.credVersion },
      })
    : await updateAccount(account.accountId, { state: 'releasing' }, ['targetNodeId'], {
        expression: 'credVersion = :cv',
        values: { ':cv': account.credVersion },
      });
  if (!ok) throw conflict('账号状态已变化，请刷新后重试');
  await addEvent({
    type: 'account.move-started',
    message: `账号 ${account.name} 开始从节点 ${holder.name} 迁移到${targetLabel}`,
    accountId: account.accountId,
    nodeId: holder.nodeId,
    actor,
  });
}

/**
 * 原节点已交回账号（或已确认无法交回）：把账号交给迁移目标，没有目标则置为未分配。
 * 目标节点已不存在时同样置为未分配。
 */
export async function completeRelease(
  account: AccountRecord,
  targetExists: boolean,
  reason: string,
): Promise<void> {
  const fromNodeId = account.nodeId;
  const guard = {
    expression: 'credVersion = :cv AND nodeId = :holder',
    values: { ':cv': account.credVersion, ':holder': fromNodeId },
  };
  if (account.targetNodeId && targetExists) {
    const ok = await updateAccount(
      account.accountId,
      { nodeId: account.targetNodeId, state: 'assigned', credVersion: account.credVersion + 1 },
      ['targetNodeId', 'nodeStatus'],
      guard,
    );
    if (ok) {
      await addEvent({
        type: 'account.moved',
        message: `账号 ${account.name} 已迁移到目标节点（${reason}）`,
        accountId: account.accountId,
        nodeId: account.targetNodeId,
      });
    }
    return;
  }
  const ok = await updateAccount(
    account.accountId,
    { state: 'unassigned', credVersion: account.credVersion + 1 },
    ['nodeId', 'targetNodeId', 'nodeStatus'],
    guard,
  );
  if (ok) {
    await addEvent({
      type: 'account.unassigned',
      message: `账号 ${account.name} 已取消分配（${reason}）`,
      accountId: account.accountId,
      nodeId: fromNodeId,
    });
  }
}

/** 不等节点交回，直接把账号置为未分配（节点已终止或失联时使用） */
export async function forceUnassign(account: AccountRecord, reason: string): Promise<void> {
  const ok = await updateAccount(
    account.accountId,
    { state: 'unassigned', credVersion: account.credVersion + 1 },
    ['nodeId', 'targetNodeId', 'nodeStatus'],
    { expression: 'credVersion = :cv', values: { ':cv': account.credVersion } },
  );
  if (ok) {
    await addEvent({
      level: 'warn',
      type: 'account.unassigned',
      message: `账号 ${account.name} 已取消分配（${reason}），使用控制面最后同步的凭据副本`,
      accountId: account.accountId,
      nodeId: account.nodeId,
    });
  }
}

export interface NewAccountInput {
  credential: KiroCredential;
  name?: string;
  source: AccountSource;
  actor: string;
}

/** 新建账号并保存凭据；初始为未分配 */
export async function createAccountFromCredential(input: NewAccountInput): Promise<AccountRecord> {
  const summary = summarizeCredential(input.credential);
  const accountId = randomId(10);
  const now = new Date().toISOString();
  const credHash = await putCredential(accountId, input.credential, 1);
  if (!credHash) throw conflict('保存凭据失败，请重试');
  const account: AccountRecord = {
    accountId,
    name: input.name?.trim() || `kiro-${accountId.slice(0, 6)}`,
    authMethod: summary.authMethod,
    region: summary.region,
    source: input.source,
    enabled: true,
    state: 'unassigned',
    credVersion: 1,
    credHash,
    credUpdatedAt: now,
    tokenExpiresAt: summary.tokenExpiresAt,
    tokenFp: summary.tokenFp,
    createdAt: now,
    updatedAt: now,
  };
  await createAccount(account);
  await addEvent({
    type: 'account.imported',
    message: `导入账号 ${account.name}（${account.authMethod}）`,
    accountId,
    actor: input.actor,
  });
  return account;
}

/** 按导入时选择的方式分配刚创建的账号 */
export async function applyAssignTarget(
  created: AccountRecord[],
  target: AssignTarget | undefined,
  actor: string,
): Promise<void> {
  if (created.length === 0 || target === 'none') return;
  if (target === undefined || target === 'auto') {
    await autoAssign({ accountIds: created.map((account) => account.accountId), actor });
    return;
  }
  const nodes = await listNodes();
  const nodesById = new Map(nodes.map((node) => [node.nodeId, node]));
  for (const account of created) {
    await moveAccount(account, target.nodeId, false, actor, nodesById);
  }
}

export async function removeAccount(account: AccountRecord, actor: string): Promise<void> {
  await deleteAccount(account.accountId);
  await deleteCredential(account.accountId);
  await addEvent({
    type: 'account.deleted',
    message: `删除账号 ${account.name}`,
    accountId: account.accountId,
    nodeId: account.nodeId,
    actor,
  });
}

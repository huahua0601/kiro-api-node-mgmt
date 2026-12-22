import { isHeartbeatFresh, type AccountRecord, type NodeRecord } from '@kiro-mgmt/shared';
import { autoAssign, completeRelease, forceUnassign } from './lib/accounts';
import { raiseAlert } from './lib/alerts';
import { refreshActiveBuilds } from './lib/builds';
import {
  addEvent,
  deleteCache,
  deleteNode,
  getCache,
  getRollout,
  getSettings,
  listAccounts,
  listNodes,
  putCache,
  updateNode,
} from './lib/db';
import { describeInstances } from './lib/ec2';
import { checkIssueAlerts } from './lib/issues';
import { deregisterTarget, describeTargets } from './lib/lb';
import { advanceNode, advanceRollout } from './lib/ops';

/**
 * 每分钟运行一次的巡检：
 * 同步 EC2 实例状态、推进节点操作与滚动升级、纠正统一出口成员的漂移、
 * 自动分配未分配的账号、发出节点失联、额度、磁盘等告警。
 * 有操作在进行时，在本次调用内每隔几秒继续推进，缩短等待。
 */

const LOOP_BUDGET_MS = 46_000;
const LOOP_INTERVAL_MS = 8_000;
/** 出口状态刚变更的节点在这段时间内不做漂移纠正，避免与进行中的注册/摘除互相打架 */
const DRIFT_GRACE_MS = 60_000;
const OFFLINE_ALERT_MS = 3 * 60_000;
const NEVER_ONLINE_ALERT_MS = 10 * 60_000;
const NO_SERVICE_ALERT_MS = 2 * 60_000;
const FLEET_ALERT_KEY = 'alert-no-service';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function handler(): Promise<void> {
  const started = Date.now();
  await tick();
  // 没有人看着管理台时，镜像构建的收尾（成功、失败、超时）由巡检完成
  await refreshActiveBuilds().catch((error) => console.error('refresh builds failed', error));
  while (Date.now() - started < LOOP_BUDGET_MS) {
    const [nodes, rollout] = await Promise.all([listNodes(), getRollout()]);
    const active = nodes.filter((node) => node.op);
    if (active.length === 0 && rollout?.status !== 'running') break;
    await sleep(LOOP_INTERVAL_MS);
    const settings = await getSettings();
    for (const node of active) {
      await advanceNode(node.nodeId, { settings }).catch((error) => console.error('advance failed', node.nodeId, error));
    }
    await advanceRollout().catch((error) => console.error('rollout advance failed', error));
  }
}

async function tick(): Promise<void> {
  const now = Date.now();
  const [nodes, accounts, settings] = await Promise.all([listNodes(), listAccounts(), getSettings()]);

  // 1. EC2 实例状态
  const snapshots = nodes.length > 0 ? await describeInstances(nodes.map((node) => node.nodeId)) : new Map();
  for (const node of nodes) {
    const snapshot = snapshots.get(node.nodeId);
    const justCreated = now - Date.parse(node.createdAt) < 3 * 60_000;
    if (!snapshot) {
      if (!justCreated) await removeGoneNode(node, accounts, nodes);
      continue;
    }
    if (snapshot.state === 'terminated') {
      await removeGoneNode(node, accounts, nodes);
      continue;
    }
    const patch: Partial<NodeRecord> = {};
    const remove: (keyof NodeRecord)[] = [];
    if (snapshot.state !== node.ec2State) patch.ec2State = snapshot.state;
    if (snapshot.instanceType && snapshot.instanceType !== node.instanceType && !node.op) {
      patch.instanceType = snapshot.instanceType;
    }
    if (snapshot.privateIp && snapshot.privateIp !== node.privateIp) patch.privateIp = snapshot.privateIp;
    if (snapshot.publicIp !== node.publicIp) {
      if (snapshot.publicIp) patch.publicIp = snapshot.publicIp;
      else remove.push('publicIp');
    }
    if (Object.keys(patch).length > 0 || remove.length > 0) await updateNode(node.nodeId, patch, remove);
  }

  // 账号指向了已不存在的节点：收回
  const nodeIds = new Set(nodes.map((node) => node.nodeId));
  for (const account of accounts) {
    if (account.nodeId && !nodeIds.has(account.nodeId)) await forceUnassign(account, '所在节点已不存在');
  }

  // 2. 推进节点操作并校正出口状态
  for (const node of nodes) {
    await advanceNode(node.nodeId, {
      settings,
      accounts: accounts.filter((account) => account.nodeId === node.nodeId),
    }).catch((error) => console.error('advance failed', node.nodeId, error));
  }

  // 3. 出口成员漂移
  await fixTargetDrift().catch((error) => console.error('drift check failed', error));

  // 4. 滚动升级
  await advanceRollout().catch((error) => console.error('rollout advance failed', error));

  // 5. 自动分配
  if (settings.autoAssign) {
    await autoAssign().catch((error) => console.error('auto assign failed', error));
  }

  // 6. 告警
  await checkAlerts(now).catch((error) => console.error('alert check failed', error));
  await checkIssues(now).catch((error) => console.error('issue check failed', error));
}

/** 额度、模型缺口、代理报错、磁盘空间这几类问题的告警（用巡检结束时的最新状态判断） */
async function checkIssues(now: number): Promise<void> {
  const [nodes, accounts] = await Promise.all([listNodes(), listAccounts()]);
  await checkIssueAlerts(nodes, accounts, now);
}

/** 实例已不存在（被终止或被外部删除）：回收账号并删除节点记录 */
async function removeGoneNode(node: NodeRecord, accounts: AccountRecord[], nodes: NodeRecord[]): Promise<void> {
  await deregisterTarget(node.nodeId).catch(() => undefined);
  for (const account of accounts) {
    if (account.nodeId !== node.nodeId) continue;
    if (account.state === 'releasing') {
      const targetExists = Boolean(account.targetNodeId && nodes.some((item) => item.nodeId === account.targetNodeId));
      await completeRelease(account, targetExists, `节点 ${node.name} 的实例已不存在`);
    } else {
      await forceUnassign(account, `节点 ${node.name} 的实例已不存在`);
    }
  }
  await deleteNode(node.nodeId);
  await addEvent({
    level: node.op?.type === 'terminate' ? 'info' : 'warn',
    type: 'node.removed',
    message: `节点 ${node.name}（${node.nodeId}）的实例已不存在，已清理记录`,
    nodeId: node.nodeId,
  });
}

async function fixTargetDrift(): Promise<void> {
  const now = Date.now();
  const targets = await describeTargets();
  const nodes = await listNodes();
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const settled = (node: NodeRecord) => !node.lbChangedAt || now - Date.parse(node.lbChangedAt) > DRIFT_GRACE_MS;

  for (const [instanceId, health] of targets) {
    if (health.state === 'draining') continue;
    const node = byId.get(instanceId);
    if (!node) {
      console.warn(`Deregistering unknown target ${instanceId}`);
      await deregisterTarget(instanceId);
    } else if (node.lbState === 'out' && settled(node)) {
      console.warn(`Deregistering target ${instanceId}: node is recorded as out of service`);
      await deregisterTarget(instanceId);
    }
  }
  for (const node of nodes) {
    const health = targets.get(node.nodeId);
    if (node.lbState === 'in' && settled(node) && (!health || health.state === 'draining')) {
      console.warn(`Node ${node.nodeId} is recorded as in service but is not registered`);
      await updateNode(node.nodeId, { lbState: 'out', lbChangedAt: new Date().toISOString() });
    }
  }
}

async function checkAlerts(now: number): Promise<void> {
  const nodes = await listNodes();
  const nowIso = new Date(now).toISOString();
  for (const node of nodes) {
    const silentFor = node.lastSeenAt ? now - Date.parse(node.lastSeenAt) : now - Date.parse(node.createdAt);
    const offline =
      node.ec2State === 'running' &&
      !node.op &&
      !isHeartbeatFresh(node.lastSeenAt, now) &&
      silentFor > (node.lastSeenAt ? OFFLINE_ALERT_MS : NEVER_ONLINE_ALERT_MS);
    if (offline && !node.alerts?.offline) {
      await updateNode(node.nodeId, { alerts: { offline: nowIso } });
      await raiseAlert({
        subject: `节点 ${node.name} 失联`,
        type: 'alert.node-offline',
        message: node.lastSeenAt
          ? `节点 ${node.name}（${node.nodeId}）已超过 ${Math.round(silentFor / 60_000)} 分钟没有心跳，实例仍在运行。`
          : `节点 ${node.name}（${node.nodeId}）创建后一直没有上线，请检查实例启动日志（/var/log/kiro-node-bootstrap.log）。`,
        nodeId: node.nodeId,
      });
    } else if (!offline && node.alerts?.offline && node.ec2State !== 'running') {
      await updateNode(node.nodeId, { alerts: {} });
    }
  }

  // 有实例在运行，却没有任何节点接入出口
  const anyRunning = nodes.some((node) => node.ec2State === 'running');
  const inService = nodes.filter((node) => node.lbState === 'in').length;
  const state = await getCache<{ since: number; alerted?: boolean }>(FLEET_ALERT_KEY);
  if (anyRunning && inService === 0) {
    if (!state) {
      await putCache(FLEET_ALERT_KEY, { since: now }, 7 * 24 * 3600);
    } else if (!state.alerted && now - state.since > NO_SERVICE_ALERT_MS) {
      await putCache(FLEET_ALERT_KEY, { since: state.since, alerted: true }, 7 * 24 * 3600);
      await raiseAlert({
        subject: '统一出口没有可用节点',
        type: 'alert.no-service',
        message: '所有节点都未接入统一出口，客户端请求将收到 503。请检查节点状态和账号健康情况。',
      });
    }
  } else if (state) {
    await deleteCache(FLEET_ALERT_KEY);
    if (state.alerted) {
      await raiseAlert({
        subject: '统一出口已恢复',
        type: 'alert.service-restored',
        level: 'info',
        message: `统一出口已恢复，当前有 ${inService} 个节点在提供服务。`,
      });
    }
  }
}

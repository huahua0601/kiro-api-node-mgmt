import {
  accountHealthOf,
  isHeartbeatFresh,
  randomId,
  type AccountRecord,
  type ImageRef,
  type NodeOp,
  type NodeOpType,
  type NodeRecord,
  type Rollout,
  type Settings,
} from '@kiro-mgmt/shared';
import { completeRelease } from './accounts';
import {
  addEvent,
  deleteNode,
  getNode,
  getRollout,
  listAccountsByNode,
  putRollout,
  updateAccount,
  updateNode,
  type Condition,
} from './db';
import {
  describeInstances,
  modifyInstanceType,
  rebootInstance,
  startInstance,
  stopInstance,
  terminateInstance,
} from './ec2';
import { ApiError, conflict } from './http';
import { deregisterTarget, describeTargets, registerTarget } from './lb';

/**
 * 节点操作状态机与统一出口的接入控制。
 *
 * 每个多步操作（升级、停止、重启、变更规格、终止）记录在节点的 op 字段里，
 * 由三处触发推进：节点代理的每次同步、每分钟的巡检、管理员发起操作之后。
 * 每次推进只做幂等的动作，并用“op.id 与 op.step 未变”作为写入条件，
 * 因此多处同时触发也只会有一方完成状态迁移。
 */

/** 摘流后至少等待的时间，让 ALB 停止分发并让节点上报一次摘流后的请求数 */
const MIN_DRAIN_MS = 12_000;
const PREPULL_TIMEOUT_MS = 15 * 60_000;
const PREPULL_FAIL_FAST_MS = 75_000;
const APPLY_TIMEOUT_MS = 8 * 60_000;
const STOP_TIMEOUT_MS = 10 * 60_000;
const REBOOT_TIMEOUT_MS = 8 * 60_000;
const RELEASE_TIMEOUT_MS = 90_000;
/** 滚动升级中，节点升级完成后等待其重新接入出口的最长时间 */
const REJOIN_TIMEOUT_MS = 5 * 60_000;

export const OP_LABELS: Record<NodeOpType, string> = {
  upgrade: '升级镜像',
  stop: '停止',
  reboot: '重启',
  resize: '变更规格',
  terminate: '终止',
};

export interface AdvanceContext {
  settings: Settings;
  /** 该节点当前持有的账号；不传则现查 */
  accounts?: AccountRecord[];
}

export interface ServiceDecision {
  inService: boolean;
  reason?: string;
}

/** 节点是否应当接入统一出口，以及不接入的原因 */
export function decideService(
  node: NodeRecord,
  settings: Settings,
  healthyAccounts: number,
  now = Date.now(),
): ServiceDecision {
  if (node.drained) return { inService: false, reason: '已手动摘除' };
  if (node.op && !(node.op.type === 'upgrade' && node.op.step === 'prepull')) {
    return { inService: false, reason: `正在${OP_LABELS[node.op.type]}` };
  }
  if (node.ec2State !== 'running') return { inService: false, reason: '实例未运行' };
  if (!isHeartbeatFresh(node.lastSeenAt, now)) {
    return { inService: false, reason: node.lastSeenAt ? '节点失联' : '等待节点上线' };
  }
  if (!node.image) return { inService: false, reason: '尚未指定镜像' };
  if (!node.container || node.container.state !== 'running') return { inService: false, reason: '容器未运行' };
  if (node.container.image !== node.image.ref) return { inService: false, reason: '正在切换到期望的镜像' };
  if (!node.container.healthy) return { inService: false, reason: '服务健康检查未通过' };
  if (settings.requireHealthyAccount && healthyAccounts < 1) return { inService: false, reason: '没有健康的账号' };
  return { inService: true };
}

export function countHealthy(accounts: AccountRecord[], nodeId: string): number {
  return accounts.filter((account) => account.nodeId === nodeId && accountHealthOf(account) === 'healthy').length;
}

const opGuard = (op: NodeOp): Condition => ({
  expression: '#op.#id = :opId AND #op.#step = :opStep',
  names: { '#op': 'op', '#id': 'id', '#step': 'step' },
  values: { ':opId': op.id, ':opStep': op.step },
});

async function toStep(
  node: NodeRecord,
  step: string,
  extra: Partial<NodeRecord> = {},
  opExtra: Partial<NodeOp> = {},
): Promise<boolean> {
  const op: NodeOp = { ...node.op!, ...opExtra, step, stepStartedAt: new Date().toISOString() };
  return updateNode(node.nodeId, { ...extra, op }, [], opGuard(node.op!));
}

async function finishOp(
  node: NodeRecord,
  ok: boolean,
  message?: string,
  extra: Partial<NodeRecord> = {},
): Promise<boolean> {
  const op = node.op!;
  const won = await updateNode(
    node.nodeId,
    { ...extra, lastOp: { type: op.type, ok, finishedAt: new Date().toISOString(), message } },
    ['op'],
    opGuard(op),
  );
  if (!won) return false;
  await addEvent({
    level: ok ? 'info' : 'error',
    type: `node.${op.type}.${ok ? 'done' : 'failed'}`,
    message: `节点 ${node.name} ${OP_LABELS[op.type]}${ok ? '完成' : '失败'}${message ? `：${message}` : ''}`,
    nodeId: node.nodeId,
    actor: op.actor,
  });
  if (op.rolloutId) await advanceRollout();
  return true;
}

/** 摘流：从出口摘除并等待在途请求结束。返回 true 表示可以继续下一步 */
async function drain(node: NodeRecord, settings: Settings, now: number): Promise<boolean> {
  const op = node.op!;
  const nowIso = new Date(now).toISOString();
  if (node.lbState === 'out') return true;
  if (node.lbState === 'in') {
    await deregisterTarget(node.nodeId);
    if (op.skipDrain || settings.drainSeconds <= 0) {
      await updateNode(node.nodeId, { lbState: 'out', lbChangedAt: nowIso });
      return true;
    }
    await updateNode(node.nodeId, { lbState: 'draining', lbChangedAt: nowIso });
    return false;
  }
  // draining
  const since = Date.parse(node.lbChangedAt ?? op.stepStartedAt);
  const elapsed = now - since;
  const reportedAfterDrain =
    isHeartbeatFresh(node.lastSeenAt, now) && Date.parse(node.lastSeenAt!) > since + 3000;
  const idle = reportedAfterDrain && (node.activeRequests ?? 0) === 0;
  if (op.skipDrain || (elapsed >= MIN_DRAIN_MS && idle) || elapsed >= settings.drainSeconds * 1000) {
    await updateNode(node.nodeId, { lbState: 'out', lbChangedAt: nowIso });
    return true;
  }
  return false;
}

/** 推进一步。返回 true 表示状态发生了迁移，可以立即尝试下一步 */
async function stepOp(node: NodeRecord, ctx: AdvanceContext): Promise<boolean> {
  const op = node.op!;
  const now = Date.now();
  const stepElapsed = now - Date.parse(op.stepStartedAt);
  const online = node.ec2State === 'running' && isHeartbeatFresh(node.lastSeenAt, now);

  switch (op.type) {
    case 'upgrade': {
      const image = op.image!;
      if (op.step === 'prepull') {
        if (!online) {
          return finishOp(node, true, '节点不在线，新镜像将在节点恢复后生效', { image });
        }
        if (node.container?.image === image.ref && node.image?.ref === image.ref) {
          return finishOp(node, true, '节点已在运行该镜像');
        }
        if ((node.pulledImages ?? []).includes(image.ref)) return toStep(node, 'drain');
        // 节点会持续上报拉取失败；给它重试几次的时间，仍失败就不必等到超时
        const pullError = node.agentErrors?.find((line) => line.startsWith(`pull ${image.ref}:`));
        if (pullError && stepElapsed > PREPULL_FAIL_FAST_MS) {
          return finishOp(node, false, `拉取镜像失败：${pullError.slice(`pull ${image.ref}: `.length)}`);
        }
        if (stepElapsed > PREPULL_TIMEOUT_MS) return finishOp(node, false, '拉取镜像超时');
        return false;
      }
      if (op.step === 'drain') {
        if (!(await drain(node, ctx.settings, now))) return false;
        return toStep(node, 'apply', { image });
      }
      if (op.step === 'apply') {
        const reported = node.lastSeenAt !== undefined && Date.parse(node.lastSeenAt) > Date.parse(op.stepStartedAt);
        if (reported && node.container?.image === image.ref && node.container.healthy) {
          return finishOp(node, true);
        }
        if (stepElapsed > APPLY_TIMEOUT_MS) {
          const detail = node.agentErrors?.[0];
          return finishOp(
            node,
            false,
            `新镜像未能正常启动${detail ? `（${detail}）` : ''}${op.previousImage ? '，已回退到原镜像' : ''}`,
            op.previousImage ? { image: op.previousImage } : {},
          );
        }
        return false;
      }
      return false;
    }

    case 'stop': {
      if (op.step === 'drain') {
        if (!(await drain(node, ctx.settings, now))) return false;
        await stopInstance(node.nodeId);
        return toStep(node, 'stopping', { ec2State: 'stopping' });
      }
      if (op.step === 'stopping') {
        const snapshot = (await describeInstances([node.nodeId])).get(node.nodeId);
        if (!snapshot || snapshot.state === 'stopped' || snapshot.state === 'terminated') {
          return finishOp(node, true, undefined, { ec2State: snapshot?.state ?? 'terminated' });
        }
        if (snapshot.state === 'running' && stepElapsed > 60_000) await stopInstance(node.nodeId);
        if (stepElapsed > STOP_TIMEOUT_MS) return finishOp(node, false, '实例未能在预期时间内停止');
        return false;
      }
      return false;
    }

    case 'reboot': {
      if (op.step === 'drain') {
        if (!(await drain(node, ctx.settings, now))) return false;
        await rebootInstance(node.nodeId);
        return toStep(node, 'rebooting', {}, { marker: node.agentStartedAt ?? '' });
      }
      if (op.step === 'rebooting') {
        if (online && node.agentStartedAt && node.agentStartedAt !== op.marker) return finishOp(node, true);
        if (stepElapsed > REBOOT_TIMEOUT_MS) return finishOp(node, false, '重启后节点未在预期时间内重新上线');
        return false;
      }
      return false;
    }

    case 'resize': {
      if (op.step === 'drain') {
        if (!(await drain(node, ctx.settings, now))) return false;
        await stopInstance(node.nodeId);
        return toStep(node, 'stopping', { ec2State: 'stopping' });
      }
      if (op.step === 'stopping') {
        const snapshot = (await describeInstances([node.nodeId])).get(node.nodeId);
        if (snapshot?.state !== 'stopped') {
          if (snapshot?.state === 'running' && stepElapsed > 60_000) await stopInstance(node.nodeId);
          if (stepElapsed > STOP_TIMEOUT_MS) return finishOp(node, false, '实例未能在预期时间内停止');
          return false;
        }
        const restart = !op.wasStopped;
        try {
          await modifyInstanceType(node.nodeId, op.instanceType!);
        } catch (error) {
          if (restart) await startInstance(node.nodeId).catch(() => undefined);
          return finishOp(node, false, (error as Error).message, { ec2State: restart ? 'pending' : 'stopped' });
        }
        if (restart) {
          try {
            await startInstance(node.nodeId);
          } catch (error) {
            // 新规格无法启动（多为容量不足）：改回原规格再启动
            await modifyInstanceType(node.nodeId, node.instanceType).catch(() => undefined);
            await startInstance(node.nodeId).catch(() => undefined);
            return finishOp(node, false, `${(error as Error).message}，已改回原规格 ${node.instanceType}`, {
              ec2State: 'pending',
            });
          }
        }
        return finishOp(node, true, `${node.instanceType} → ${op.instanceType}`, {
          instanceType: op.instanceType!,
          ec2State: restart ? 'pending' : 'stopped',
        });
      }
      return false;
    }

    case 'terminate': {
      if (op.step === 'drain') {
        if (!(await drain(node, ctx.settings, now))) return false;
        const held = ctx.accounts ?? (await listAccountsByNode(node.nodeId));
        for (const account of held) {
          if (account.state !== 'assigned') continue;
          await updateAccount(account.accountId, { state: 'releasing' }, ['targetNodeId'], {
            expression: 'credVersion = :cv AND nodeId = :holder',
            values: { ':cv': account.credVersion, ':holder': node.nodeId },
          });
        }
        return toStep(node, 'release');
      }
      if (op.step === 'release') {
        const held = await listAccountsByNode(node.nodeId);
        if (held.length > 0 && online && stepElapsed < RELEASE_TIMEOUT_MS) return false;
        for (const account of held) {
          const targetExists = account.targetNodeId ? Boolean(await getNode(account.targetNodeId)) : false;
          await completeRelease(account, targetExists, `节点 ${node.name} 已终止，未能等到节点交回凭据`);
        }
        await deregisterTarget(node.nodeId).catch((error) => console.warn('deregister failed', error));
        await terminateInstance(node.nodeId);
        await deleteNode(node.nodeId);
        await addEvent({
          type: 'node.terminated',
          message: `节点 ${node.name}（${node.nodeId}）已终止`,
          nodeId: node.nodeId,
          actor: op.actor,
        });
        return true;
      }
      return false;
    }
  }
  return false;
}

/** 按当前状态把节点加入或移出统一出口（不在摘流流程中时调用） */
async function reconcileLb(node: NodeRecord, ctx: AdvanceContext): Promise<void> {
  const accounts = ctx.accounts ?? (await listAccountsByNode(node.nodeId));
  const decision = decideService(node, ctx.settings, countHealthy(accounts, node.nodeId));
  const nowIso = new Date().toISOString();
  // 同步接口与巡检可能同时走到这里：以“出口状态未被别人改过”为写入条件，只有一方记录事件
  const unchanged: Condition = { expression: 'lbState = :prev', values: { ':prev': node.lbState } };
  if (decision.inService && node.lbState !== 'in') {
    // 先记状态再注册：巡检据此不会把刚注册的目标当成漂移摘掉；注册失败则由巡检在宽限期后纠正
    const won = await updateNode(node.nodeId, { lbState: 'in', lbChangedAt: nowIso }, [], unchanged);
    await registerTarget(node.nodeId);
    if (won) {
      await addEvent({ type: 'node.in-service', message: `节点 ${node.name} 已接入统一出口`, nodeId: node.nodeId });
    }
  } else if (!decision.inService && node.lbState === 'in') {
    await deregisterTarget(node.nodeId);
    const won = await updateNode(node.nodeId, { lbState: 'out', lbChangedAt: nowIso }, [], unchanged);
    if (won) {
      await addEvent({
        level: 'warn',
        type: 'node.out-of-service',
        message: `节点 ${node.name} 已从统一出口摘除：${decision.reason ?? '未知原因'}`,
        nodeId: node.nodeId,
      });
    }
  } else if (!decision.inService && node.lbState === 'draining' && !node.op) {
    await updateNode(node.nodeId, { lbState: 'out', lbChangedAt: nowIso }, [], unchanged);
  }
}

/** 推进节点上的操作并校正其出口状态；返回最新的节点记录（节点已删除时为 undefined） */
export async function advanceNode(nodeId: string, ctx: AdvanceContext): Promise<NodeRecord | undefined> {
  let node = await getNode(nodeId);
  for (let guard = 0; node?.op && guard < 6; guard++) {
    let progressed = false;
    try {
      progressed = await stepOp(node, ctx);
    } catch (error) {
      const elapsed = Date.now() - Date.parse(node.op.stepStartedAt);
      const retryable = error instanceof ApiError && error.retryable && elapsed < 3 * 60_000;
      console.error(`Operation ${node.op.type}/${node.op.step} on ${nodeId} failed`, error);
      if (!retryable) await finishOp(node, false, (error as Error).message);
      progressed = !retryable;
    }
    if (!progressed) break;
    node = await getNode(nodeId);
  }
  if (!node) return undefined;
  if (!node.op || (node.op.type === 'upgrade' && node.op.step === 'prepull')) {
    try {
      await reconcileLb(node, ctx);
    } catch (error) {
      console.error(`Failed to reconcile entry membership for ${nodeId}`, error);
    }
    node = await getNode(nodeId);
  }
  return node;
}

export interface BeginOpInput {
  type: NodeOpType;
  actor: string;
  skipDrain?: boolean;
  image?: ImageRef;
  instanceType?: string;
  rolloutId?: string;
}

/** 在节点上发起一个操作；节点已有操作在进行时返回 false */
export async function beginOp(node: NodeRecord, input: BeginOpInput): Promise<boolean> {
  const now = new Date().toISOString();
  const op: NodeOp = {
    id: randomId(12),
    type: input.type,
    step: input.type === 'upgrade' ? 'prepull' : 'drain',
    startedAt: now,
    stepStartedAt: now,
    image: input.image,
    previousImage: input.type === 'upgrade' ? node.image : undefined,
    instanceType: input.instanceType,
    skipDrain: input.skipDrain || undefined,
    rolloutId: input.rolloutId,
    actor: input.actor,
    wasInService: node.lbState === 'in',
    wasStopped: node.ec2State === 'stopped',
  };
  const started = await updateNode(node.nodeId, { op }, [], {
    expression: 'attribute_not_exists(#op)',
    names: { '#op': 'op' },
  });
  if (!started) return false;
  const detail =
    input.type === 'upgrade'
      ? `（${input.image?.label}）`
      : input.type === 'resize'
        ? `（${node.instanceType} → ${input.instanceType}）`
        : '';
  await addEvent({
    type: `node.${input.type}.started`,
    message: `节点 ${node.name} 开始${OP_LABELS[input.type]}${detail}`,
    nodeId: node.nodeId,
    actor: input.actor,
  });
  return true;
}

/** 取消尚未进入不可逆步骤的操作 */
export async function cancelOp(node: NodeRecord, actor: string): Promise<void> {
  const op = node.op;
  if (!op) throw conflict('节点当前没有正在进行的操作');
  if (op.step !== 'prepull' && op.step !== 'drain') {
    throw conflict(`${OP_LABELS[op.type]}已进入执行阶段，无法取消`);
  }
  // 取消不算失败：不改写“上次操作结果”，只在事件里留记录
  const won = await updateNode(
    node.nodeId,
    node.lbState === 'draining' ? { lbState: 'out' as const, lbChangedAt: new Date().toISOString() } : {},
    ['op'],
    opGuard(op),
  );
  if (!won) throw conflict('操作状态已变化，请刷新后重试');
  await addEvent({
    type: `node.${op.type}.cancelled`,
    message: `节点 ${node.name} 的${OP_LABELS[op.type]}已取消`,
    nodeId: node.nodeId,
    actor,
  });
  if (op.rolloutId) await advanceRollout();
}

// ───────────────────────────── 滚动升级 ─────────────────────────────

async function saveRollout(rollout: Rollout, event?: { level?: 'info' | 'warn' | 'error'; message: string }): Promise<void> {
  await putRollout(rollout);
  if (event) {
    await addEvent({ level: event.level ?? 'info', type: `rollout.${rollout.status}`, message: event.message, actor: rollout.createdBy });
  }
}

/**
 * 推进滚动升级：一次只升级一个节点；节点升级失败或升级后未能重新接入出口时暂停。
 */
export async function advanceRollout(): Promise<void> {
  const rollout = await getRollout();
  if (!rollout || rollout.status !== 'running') return;
  const now = Date.now();

  for (let guard = 0; guard < 100; guard++) {
    if (rollout.current) {
      const node = await getNode(rollout.current);
      if (node?.op?.rolloutId === rollout.id) return; // 仍在升级
      if (node && node.image?.ref !== rollout.image.ref) {
        const reason =
          node.lastOp?.type === 'upgrade' && node.lastOp.ok === false ? node.lastOp.message : '升级被取消';
        rollout.status = 'paused';
        rollout.message = `节点 ${node.name} 升级失败：${reason ?? '未完成'}`;
        await saveRollout(rollout, { level: 'error', message: `滚动升级已暂停：${rollout.message}` });
        return;
      }
      if (node && rollout.currentWasInService && !node.drained) {
        // 升级前在提供服务的节点，要等它重新接入并通过 ALB 健康检查，才轮到下一个节点
        const serving =
          node.lbState === 'in' && (await describeTargets()).get(node.nodeId)?.state === 'healthy';
        if (!serving) {
          const finishedAt = node.lastOp?.finishedAt ? Date.parse(node.lastOp.finishedAt) : now;
          if (now - finishedAt < REJOIN_TIMEOUT_MS) return;
          rollout.status = 'paused';
          rollout.message = `节点 ${node.name} 升级后未能重新接入统一出口`;
          await saveRollout(rollout, { level: 'error', message: `滚动升级已暂停：${rollout.message}` });
          return;
        }
      }
      rollout.done.push(rollout.current);
      rollout.current = undefined;
      rollout.currentWasInService = undefined;
    }

    const nextId = rollout.nodeIds.find((nodeId) => !rollout.done.includes(nodeId));
    if (!nextId) {
      rollout.status = 'completed';
      rollout.finishedAt = new Date().toISOString();
      rollout.message = undefined;
      await saveRollout(rollout, { message: `滚动升级完成：${rollout.done.length} 个节点已切换到 ${rollout.image.label}` });
      return;
    }
    const node = await getNode(nextId);
    if (!node || (node.image?.ref === rollout.image.ref && !node.op)) {
      rollout.done.push(nextId);
      continue;
    }
    if (node.op) {
      rollout.message = `等待节点 ${node.name} 当前的${OP_LABELS[node.op.type]}结束`;
      await saveRollout(rollout);
      return;
    }
    const started = await beginOp(node, {
      type: 'upgrade',
      image: rollout.image,
      skipDrain: rollout.skipDrain,
      rolloutId: rollout.id,
      actor: rollout.createdBy ?? 'system',
    });
    if (!started) return;
    rollout.current = nextId;
    rollout.currentWasInService = node.lbState === 'in';
    rollout.message = undefined;
    await saveRollout(rollout);
    return;
  }
}

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { alertsFake, dbFake, ec2Fake, lbFake, resetWorld, type World } from './fakes';

vi.mock('../src/lib/db', () => dbFake);
vi.mock('../src/lib/ec2', () => ec2Fake);
vi.mock('../src/lib/lb', () => lbFake);
vi.mock('../src/lib/alerts', () => alertsFake);

const { advanceNode, advanceRollout, beginOp, cancelOp } = await import('../src/lib/ops');

const T0 = Date.parse('2026-06-01T00:00:00.000Z');
const image1 = { ref: 'repo@sha256:1111', label: 'v1', source: 'ecr' as const };
const image2 = { ref: 'repo@sha256:2222', label: 'v2', source: 'ecr' as const };

let world: World;
let now = T0;
const advance = (seconds: number) => {
  now += seconds * 1000;
  vi.setSystemTime(now);
};
const iso = (offsetSeconds = 0) => new Date(now + offsetSeconds * 1000).toISOString();

/** 模拟节点代理的一次心跳上报 */
function heartbeat(nodeId: string, patch: Record<string, unknown> = {}) {
  const node = world.nodes.get(nodeId)!;
  Object.assign(node, { lastSeenAt: iso(), ...patch });
}

function healthyNode(nodeId: string, extra: Record<string, unknown> = {}) {
  world.addNode({
    nodeId,
    image: image1,
    lastSeenAt: iso(),
    agentStartedAt: iso(-3600),
    container: { state: 'running', image: image1.ref, healthy: true, apiReady: true },
    activeRequests: 0,
    ...extra,
  });
  world.addAccount({
    accountId: `acc-${nodeId}`,
    nodeId,
    nodeStatus: { nodeId, inPool: true, isHealthy: true, credVersion: 1, reportedAt: iso() },
  });
}

const run = (nodeId: string) => advanceNode(nodeId, { settings: world.settings });

beforeEach(() => {
  vi.useFakeTimers();
  now = T0;
  vi.setSystemTime(now);
  world = resetWorld();
});
afterEach(() => vi.useRealTimers());

describe('entry membership', () => {
  it('registers a healthy node and deregisters it when its last healthy account fails', async () => {
    healthyNode('i-1');
    await Promise.all([run('i-1'), run('i-1')]);
    expect(world.nodes.get('i-1')!.lbState).toBe('in');
    expect(world.targets.has('i-1')).toBe(true);
    // 并发触发时只记录一次事件
    expect(world.eventTypes().filter((type) => type === 'node.in-service')).toHaveLength(1);

    world.accounts.get('acc-i-1')!.nodeStatus!.isHealthy = false;
    await run('i-1');
    expect(world.nodes.get('i-1')!.lbState).toBe('out');
    expect(world.targets.has('i-1')).toBe(false);
    expect(world.eventTypes()).toContain('node.out-of-service');
  });

  it('takes a node out when its heartbeat goes stale', async () => {
    healthyNode('i-1');
    await run('i-1');
    advance(600);
    await run('i-1');
    expect(world.targets.has('i-1')).toBe(false);
  });
});

describe('upgrade', () => {
  it('pre-pulls while serving, drains, switches image and rejoins', async () => {
    healthyNode('i-1');
    await run('i-1');
    const node = world.nodes.get('i-1')!;
    expect(await beginOp(node, { type: 'upgrade', actor: 'tester', image: image2 })).toBe(true);

    // 预拉取期间仍在出口里
    await run('i-1');
    expect(world.nodes.get('i-1')!.op!.step).toBe('prepull');
    expect(world.targets.has('i-1')).toBe(true);

    // 镜像拉取完成 → 摘流
    heartbeat('i-1', { pulledImages: [image2.ref] });
    await run('i-1');
    expect(world.nodes.get('i-1')!.op!.step).toBe('drain');
    expect(world.nodes.get('i-1')!.lbState).toBe('draining');
    expect(world.targets.has('i-1')).toBe(false);

    // 还有在途请求：继续等
    advance(20);
    heartbeat('i-1', { activeRequests: 2 });
    await run('i-1');
    expect(world.nodes.get('i-1')!.op!.step).toBe('drain');

    // 请求结束 → 切换镜像
    advance(10);
    heartbeat('i-1', { activeRequests: 0 });
    await run('i-1');
    expect(world.nodes.get('i-1')!.op!.step).toBe('apply');
    expect(world.nodes.get('i-1')!.image).toEqual(image2);

    // 新容器健康 → 完成并重新接入
    advance(15);
    heartbeat('i-1', { container: { state: 'running', image: image2.ref, healthy: true, apiReady: true } });
    await run('i-1');
    const done = world.nodes.get('i-1')!;
    expect(done.op).toBeUndefined();
    expect(done.lastOp).toMatchObject({ type: 'upgrade', ok: true });
    expect(done.lbState).toBe('in');
    expect(world.targets.has('i-1')).toBe(true);
  });

  it('proceeds after the drain deadline even with requests in flight', async () => {
    healthyNode('i-1');
    await run('i-1');
    await beginOp(world.nodes.get('i-1')!, { type: 'upgrade', actor: 'tester', image: image2 });
    heartbeat('i-1', { pulledImages: [image2.ref] });
    await run('i-1');
    advance(world.settings.drainSeconds + 1);
    heartbeat('i-1', { activeRequests: 3 });
    await run('i-1');
    expect(world.nodes.get('i-1')!.op!.step).toBe('apply');
  });

  it('rolls back to the previous image when the new one does not come up', async () => {
    healthyNode('i-1');
    await beginOp(world.nodes.get('i-1')!, { type: 'upgrade', actor: 'tester', image: image2, skipDrain: true });
    heartbeat('i-1', { pulledImages: [image2.ref] });
    await run('i-1');
    expect(world.nodes.get('i-1')!.op!.step).toBe('apply');
    advance(9 * 60);
    heartbeat('i-1', { container: { state: 'restarting', image: image2.ref, healthy: false, apiReady: false } });
    await run('i-1');
    const node = world.nodes.get('i-1')!;
    expect(node.op).toBeUndefined();
    expect(node.lastOp).toMatchObject({ ok: false });
    expect(node.image).toEqual(image1);
  });

  it('fails early when the node keeps reporting that the image cannot be pulled', async () => {
    healthyNode('i-1');
    await run('i-1');
    await beginOp(world.nodes.get('i-1')!, { type: 'upgrade', actor: 'tester', image: image2 });
    heartbeat('i-1', { agentErrors: [`pull ${image2.ref}: repository not found（已尝试 1 次）`] });
    await run('i-1');
    expect(world.nodes.get('i-1')!.op).toBeDefined();
    advance(80);
    heartbeat('i-1', { agentErrors: [`pull ${image2.ref}: repository not found（已尝试 3 次）`] });
    await run('i-1');
    const node = world.nodes.get('i-1')!;
    expect(node.op).toBeUndefined();
    expect(node.lastOp).toMatchObject({ ok: false });
    expect(node.lastOp!.message).toContain('repository not found');
    // 没有离开过出口，镜像保持不变
    expect(node.image).toEqual(image1);
    expect(world.targets.has('i-1')).toBe(true);
  });

  it('applies directly to an offline node', async () => {
    healthyNode('i-1', { lastSeenAt: iso(-3600) });
    await beginOp(world.nodes.get('i-1')!, { type: 'upgrade', actor: 'tester', image: image2 });
    await run('i-1');
    const node = world.nodes.get('i-1')!;
    expect(node.op).toBeUndefined();
    expect(node.image).toEqual(image2);
  });

  it('can be cancelled before it becomes irreversible', async () => {
    healthyNode('i-1');
    await run('i-1');
    await beginOp(world.nodes.get('i-1')!, { type: 'upgrade', actor: 'tester', image: image2 });
    await cancelOp(world.nodes.get('i-1')!, 'tester');
    expect(world.nodes.get('i-1')!.op).toBeUndefined();
    expect(world.nodes.get('i-1')!.image).toEqual(image1);
    // 取消不记为失败
    expect(world.nodes.get('i-1')!.lastOp).toBeUndefined();
    expect(world.eventTypes()).toContain('node.upgrade.cancelled');
  });
});

describe('stop, reboot and resize', () => {
  it('stops after draining', async () => {
    healthyNode('i-1');
    await run('i-1');
    await beginOp(world.nodes.get('i-1')!, { type: 'stop', actor: 'tester' });
    await run('i-1');
    expect(world.calls).not.toContain('stop:i-1');
    advance(15);
    heartbeat('i-1');
    await run('i-1');
    expect(world.calls).toContain('stop:i-1');
    expect(world.nodes.get('i-1')!.op!.step).toBe('stopping');
    world.instances.get('i-1')!.state = 'stopped';
    await run('i-1');
    const node = world.nodes.get('i-1')!;
    expect(node.op).toBeUndefined();
    expect(node.ec2State).toBe('stopped');
    expect(node.lbState).toBe('out');
  });

  it('waits for the agent to come back after a reboot', async () => {
    healthyNode('i-1');
    await beginOp(world.nodes.get('i-1')!, { type: 'reboot', actor: 'tester' });
    await run('i-1');
    expect(world.calls).toContain('reboot:i-1');
    expect(world.nodes.get('i-1')!.op!.step).toBe('rebooting');
    advance(30);
    heartbeat('i-1');
    await run('i-1');
    expect(world.nodes.get('i-1')!.op).toBeDefined();
    advance(30);
    heartbeat('i-1', { agentStartedAt: iso() });
    await run('i-1');
    expect(world.nodes.get('i-1')!.op).toBeUndefined();
  });

  it('resizes: stop, change type, start', async () => {
    healthyNode('i-1');
    await beginOp(world.nodes.get('i-1')!, { type: 'resize', actor: 'tester', instanceType: 't4g.medium' });
    await run('i-1');
    expect(world.nodes.get('i-1')!.op!.step).toBe('stopping');
    world.instances.get('i-1')!.state = 'stopped';
    await run('i-1');
    const node = world.nodes.get('i-1')!;
    expect(world.calls).toEqual(expect.arrayContaining(['modify:i-1:t4g.medium', 'start:i-1']));
    expect(node.op).toBeUndefined();
    expect(node.instanceType).toBe('t4g.medium');
    expect(node.lastOp).toMatchObject({ type: 'resize', ok: true });
  });

  it('reverts the type when the new one cannot start', async () => {
    healthyNode('i-1');
    await beginOp(world.nodes.get('i-1')!, { type: 'resize', actor: 'tester', instanceType: 't4g.medium' });
    await run('i-1');
    world.instances.get('i-1')!.state = 'stopped';
    const start = vi.spyOn(ec2Fake, 'startInstance').mockRejectedValueOnce(new Error('容量不足'));
    await run('i-1');
    start.mockRestore();
    const node = world.nodes.get('i-1')!;
    expect(node.lastOp).toMatchObject({ ok: false });
    expect(node.instanceType).toBe('t4g.small');
    expect(world.calls).toContain('modify:i-1:t4g.small');
  });
});

describe('terminate', () => {
  it('lets the node hand back its accounts, then terminates and removes the record', async () => {
    healthyNode('i-1');
    await run('i-1');
    await beginOp(world.nodes.get('i-1')!, { type: 'terminate', actor: 'tester', skipDrain: true });
    await run('i-1');
    expect(world.nodes.get('i-1')!.op!.step).toBe('release');
    expect(world.accounts.get('acc-i-1')!.state).toBe('releasing');
    expect(world.calls).not.toContain('terminate:i-1');

    // 节点交回账号（由同步接口处理）后继续
    Object.assign(world.accounts.get('acc-i-1')!, { state: 'unassigned', nodeId: undefined });
    advance(5);
    heartbeat('i-1');
    await run('i-1');
    expect(world.calls).toContain('terminate:i-1');
    expect(world.nodes.has('i-1')).toBe(false);
  });

  it('does not wait for an offline node and falls back to the stored credentials', async () => {
    healthyNode('i-1', { lastSeenAt: iso(-3600) });
    await beginOp(world.nodes.get('i-1')!, { type: 'terminate', actor: 'tester' });
    await run('i-1');
    expect(world.nodes.has('i-1')).toBe(false);
    const account = world.accounts.get('acc-i-1')!;
    expect(account.state).toBe('unassigned');
    expect(account.nodeId).toBeUndefined();
    expect(account.credVersion).toBe(2);
  });
});

describe('rollout', () => {
  const start = () => {
    world.rollout = {
      id: 'r1',
      image: image2,
      nodeIds: ['i-1', 'i-2'],
      done: [],
      status: 'running',
      skipDrain: true,
      startedAt: iso(),
      createdBy: 'tester',
    };
  };
  const completeUpgrade = async (nodeId: string) => {
    heartbeat(nodeId, { pulledImages: [image2.ref] });
    await run(nodeId);
    advance(10);
    heartbeat(nodeId, { container: { state: 'running', image: image2.ref, healthy: true, apiReady: true } });
    await run(nodeId);
  };

  it('upgrades one node at a time and waits for it to rejoin', async () => {
    healthyNode('i-1');
    healthyNode('i-2');
    await run('i-1');
    await run('i-2');
    start();
    await advanceRollout();
    expect(world.rollout!.current).toBe('i-1');
    expect(world.nodes.get('i-2')!.op).toBeUndefined();

    // 第一个节点已重新注册，但还没通过 ALB 健康检查：不能开始下一个
    world.unhealthyTargets.add('i-1');
    await completeUpgrade('i-1');
    expect(world.nodes.get('i-1')!.lbState).toBe('in');
    await advanceRollout();
    expect(world.rollout!.current).toBe('i-1');
    expect(world.nodes.get('i-2')!.op).toBeUndefined();

    world.unhealthyTargets.delete('i-1');
    await advanceRollout();
    expect(world.rollout!.done).toEqual(['i-1']);
    expect(world.rollout!.current).toBe('i-2');

    await completeUpgrade('i-2');
    await advanceRollout();
    expect(world.rollout!.status).toBe('completed');
    expect(world.rollout!.done).toEqual(['i-1', 'i-2']);
  });

  it('pauses when a node fails to upgrade', async () => {
    healthyNode('i-1');
    healthyNode('i-2');
    start();
    await advanceRollout();
    heartbeat('i-1', { pulledImages: [image2.ref] });
    await run('i-1');
    advance(9 * 60);
    heartbeat('i-1');
    await run('i-1');
    expect(world.rollout!.status).toBe('paused');
    expect(world.rollout!.message).toContain('i-1');
    expect(world.nodes.get('i-2')!.op).toBeUndefined();
  });
});

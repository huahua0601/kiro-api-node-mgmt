import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountRecord, NodeRecord } from '@kiro-mgmt/shared';
import { alertsFake, dbFake, resetWorld, type World } from './fakes';

vi.mock('../src/lib/db', () => dbFake);
vi.mock('../src/lib/alerts', () => alertsFake);

const { checkIssueAlerts, currentIssues, findIssues, trackIssues } = await import('../src/lib/issues');

const NOW = Date.parse('2026-06-01T12:00:00.000Z');
const MINUTE = 60_000;
const at = (ms: number) => new Date(ms).toISOString();
const models = ['claude-haiku-4-5', 'claude-haiku-4-5-20251001', 'claude-opus-4-7', 'claude-sonnet-4-5'];
let world: World;

function node(nodeId: string, extra: Partial<NodeRecord> = {}): NodeRecord {
  return world.addNode({
    nodeId,
    name: nodeId,
    lbState: 'in',
    lastSeenAt: at(NOW - 10_000),
    container: { state: 'running', healthy: true, apiReady: true, models },
    system: { loadAvg1: 0, cpuCount: 2, memTotalMb: 2000, memAvailableMb: 1000, diskTotalGb: 20, diskFreeGb: 12 },
    ...extra,
  });
}

function account(accountId: string, nodeId: string, extra: Partial<AccountRecord> = {}): AccountRecord {
  return world.addAccount({
    accountId,
    nodeId,
    nodeStatus: { nodeId, inPool: true, isHealthy: true, credVersion: 1, reportedAt: at(NOW - 10_000) },
    ...extra,
  });
}

const unhealthy = (nodeId: string) => ({
  nodeStatus: {
    nodeId,
    inPool: true,
    isHealthy: false,
    lastErrorMessage: '403 Forbidden',
    credVersion: 1,
    reportedAt: at(NOW - 10_000),
  },
});

const usage = (used: number, limit = 1000) => ({ usage: { used, limit, fetchedAt: at(NOW - MINUTE) } });

const find = (now = NOW) => findIssues([...world.nodes.values()], [...world.accounts.values()], now);
const check = (now: number) => checkIssueAlerts([...world.nodes.values()], [...world.accounts.values()], now);
const keys = (now = NOW) => find(now).map((issue) => issue.key);

beforeEach(() => {
  world = resetWorld();
});

describe('findIssues', () => {
  it('finds nothing when everything is fine', () => {
    node('i-1');
    account('a1', 'i-1', usage(100));
    expect(find()).toEqual([]);
  });

  it('reports accounts that are close to or over their quota', () => {
    node('i-1');
    account('near', 'i-1', usage(900));
    account('out', 'i-1', usage(1280));
    account('fine', 'i-1', usage(899));
    account('disabled', 'i-1', { ...usage(950), enabled: false });
    account('unassigned', 'i-1', { ...usage(950), state: 'unassigned' });
    account('failed', 'i-1', { usage: { used: 950, limit: 1000, error: '403', fetchedAt: at(NOW) } });

    const issues = find();
    expect(issues.map((issue) => issue.key)).toEqual(['quota:near', 'quota:out']);
    expect(issues[0]).toMatchObject({ kind: 'quota', title: '账号 near 的额度快用完了', parts: ['near'] });
    expect(issues[1]).toMatchObject({ title: '账号 out 的额度已用完', parts: ['near', 'out'] });
    expect(issues[1]!.message).toContain('1,280 / 1,000（128%）');
  });

  it('reports models that no healthy account on an in-service node can handle', () => {
    node('i-1');
    account('a1', 'i-1', { blockedModels: ['claude-opus-4-7'] });
    account('a2', 'i-1', { blockedModels: ['claude-sonnet-4-5'] });
    // 两个账号合起来能处理所有模型
    expect(keys()).toEqual([]);

    // a2 不健康之后，a1 禁用的模型就没有账号处理了
    world.accounts.get('a2')!.nodeStatus = unhealthy('i-1').nodeStatus;
    const issues = find();
    expect(issues.map((issue) => issue.key)).toEqual(['account-unhealthy:a2', 'model-gap:i-1']);
    expect(issues[1]).toMatchObject({ kind: 'model-gap', parts: ['claude-opus-4-7'], nodeId: 'i-1' });
  });

  it('ignores model gaps on nodes that are out of service and models that are blocked everywhere', () => {
    node('i-1', { lbState: 'out' });
    account('a1', 'i-1', { blockedModels: ['claude-opus-4-7'] });
    expect(keys()).toEqual([]);

    // 所有启用的账号都禁用了这个模型：是有意不提供
    node('i-2');
    account('a2', 'i-2', { blockedModels: ['claude-opus-4-7'] });
    expect(keys()).toEqual([]);

    account('a3', 'i-1');
    expect(keys()).toEqual(['model-gap:i-2']);
  });

  it('reports low disk space and agent errors on online nodes only', () => {
    const system = { loadAvg1: 0, cpuCount: 2, memTotalMb: 2000, memAvailableMb: 1000, diskTotalGb: 20, diskFreeGb: 1.5 };
    node('i-1', { system, agentErrors: ['sync: boom'] });
    node('i-big', { system: { ...system, diskTotalGb: 200, diskFreeGb: 15 } });
    node('i-off', { system, agentErrors: ['sync: boom'], lastSeenAt: at(NOW - 30 * MINUTE) });
    node('i-op', {
      agentErrors: ['pull repo@sha256:1: denied'],
      op: { id: 'op', type: 'upgrade', step: 'prepull', startedAt: at(NOW), stepStartedAt: at(NOW) },
    });

    expect(keys()).toEqual(['node-offline:i-off', 'disk:i-1', 'agent-errors:i-1', 'disk:i-big']);
  });
});

describe('trackIssues', () => {
  it('alerts once, and again only when the issue gets worse', () => {
    node('i-1');
    account('a1', 'i-1', usage(950));

    let step = trackIssues({}, find(), NOW);
    expect(step.raise.map((issue) => issue.key)).toEqual(['quota:a1']);
    step = trackIssues(step.state, find(), NOW + MINUTE);
    expect(step.raise).toEqual([]);

    world.accounts.get('a1')!.usage!.used = 1010;
    step = trackIssues(step.state, find(), NOW + 2 * MINUTE);
    expect(step.raise.map((issue) => issue.title)).toEqual(['账号 a1 的额度已用完']);

    // 回到“快用完”不算加重
    world.accounts.get('a1')!.usage!.used = 990;
    step = trackIssues(step.state, find(), NOW + 3 * MINUTE);
    expect(step.raise).toEqual([]);
  });

  it('waits before alerting about agent errors and forgets one-off errors', () => {
    const record = node('i-1', { agentErrors: ['sync: boom'] });
    const seen = (now: number) => {
      record.lastSeenAt = at(now - 10_000);
      return find(now);
    };

    // 只出现一次的错误：几分钟后忘掉
    let step = trackIssues({}, seen(NOW), NOW);
    expect(step.raise).toEqual([]);
    record.agentErrors = [];
    step = trackIssues(step.state, seen(NOW + 4 * MINUTE), NOW + 4 * MINUTE);
    expect(step.state).toEqual({});

    // 断断续续出现的错误：累计满 10 分钟后告警
    let state = {};
    const raised: number[] = [];
    for (let minute = 0; minute <= 12; minute++) {
      record.agentErrors = minute % 2 === 0 ? ['sync: boom'] : [];
      const now = NOW + minute * MINUTE;
      step = trackIssues(state, seen(now), now);
      state = step.state;
      if (step.raise.length > 0) raised.push(minute);
    }
    expect(raised).toEqual([10]);
  });

  it('does not alert again when an issue comes back shortly after clearing', () => {
    const record = node('i-1');
    const low = { ...record.system!, diskFreeGb: 1 };
    const ok = record.system!;
    const run = (state: Parameters<typeof trackIssues>[0], minute: number, system: typeof ok) => {
      const now = NOW + minute * MINUTE;
      record.system = system;
      record.lastSeenAt = at(now - 10_000);
      return trackIssues(state, find(now), now);
    };

    let step = run({}, 0, low);
    expect(step.raise).toHaveLength(1);
    step = run(step.state, 1, ok);
    expect(step.resolved).toEqual([]);
    step = run(step.state, 5, low);
    expect(step.raise).toEqual([]);

    // 解除超过 10 分钟才算真正解除；之后再出现是新的问题
    step = run(step.state, 6, ok);
    step = run(step.state, 17, ok);
    expect(step.resolved.map((entry) => entry.title)).toEqual(['节点 i-1 磁盘空间不足']);
    expect(step.state).toEqual({});
    step = run(step.state, 18, low);
    expect(step.raise).toHaveLength(1);
  });
});

describe('checkIssueAlerts', () => {
  it('sends an alert when an issue appears and records when it is over', async () => {
    node('i-1');
    account('a1', 'i-1', usage(950));

    await check(NOW);
    await check(NOW + MINUTE);
    expect(world.alerts).toEqual(['账号 a1 的额度快用完了']);
    expect(world.events[0]).toMatchObject({ type: 'alert.quota', level: 'warn', accountId: 'a1', nodeId: 'i-1' });

    world.accounts.get('a1')!.usage!.used = 10;
    await check(NOW + 2 * MINUTE);
    expect(world.eventTypes()).toEqual(['alert.quota']);
    await check(NOW + 13 * MINUTE);
    expect(world.eventTypes()).toEqual(['alert.quota', 'alert.resolved']);
    expect(world.events[1]).toMatchObject({ level: 'info', message: '告警解除：账号 a1 的额度快用完了' });
    expect(world.cache.size).toBe(0);
  });

  it('says nothing about issues of accounts that were deleted', async () => {
    node('i-1');
    account('a1', 'i-1', usage(950));
    await check(NOW);
    world.accounts.delete('a1');
    await check(NOW + 11 * MINUTE);
    expect(world.eventTypes()).toEqual(['alert.quota']);
  });

  it('alerts about a model gap only after it has lasted a while', async () => {
    node('i-1');
    account('a1', 'i-1', { blockedModels: ['claude-opus-4-7'] });
    account('a2', 'i-1', unhealthy('i-1'));
    const seen = (now: number) => {
      world.nodes.get('i-1')!.lastSeenAt = at(now - 10_000);
      return check(now);
    };

    await seen(NOW);
    await seen(NOW + 4 * MINUTE);
    expect(world.alerts).toEqual([]);
    // 概览页在确认之前也不显示这个问题
    const overview = () => currentIssues([...world.nodes.values()], [...world.accounts.values()], NOW + 4 * MINUTE);
    expect((await overview()).map((issue) => issue.key)).toEqual(['account-unhealthy:a2']);

    await seen(NOW + 5 * MINUTE);
    expect(world.alerts).toEqual(['节点 i-1 上有 1 个模型没有账号可以处理']);
    const shown = await currentIssues([...world.nodes.values()], [...world.accounts.values()], NOW + 5 * MINUTE);
    expect(shown.map((issue) => issue.key)).toEqual(['account-unhealthy:a2', 'model-gap:i-1']);
    expect(shown[1]).toMatchObject({ since: at(NOW) });
    expect(shown[1]).not.toHaveProperty('parts');
  });
});

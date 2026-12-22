import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentAccountReport, SyncRequest } from '@kiro-mgmt/shared';
import { credentialHash } from '@kiro-mgmt/shared/node';
import { alertsFake, dbFake, ec2Fake, lbFake, resetWorld, type World } from './fakes';

vi.mock('../src/lib/db', () => dbFake);
vi.mock('../src/lib/ec2', () => ec2Fake);
vi.mock('../src/lib/lb', () => lbFake);
vi.mock('../src/lib/alerts', () => alertsFake);
vi.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: async () => 'https://example.invalid/agent.js' }));

process.env.CONTAINER_LOG_GROUP = 'test-log-group';
process.env.ARTIFACTS_BUCKET = 'test-bucket';
process.env.AGENT_VERSION = '1.0.0+test';
process.env.AGENT_SHA256 = 'abc';

const { handleSync } = await import('../src/lib/sync');
const { moveAccount } = await import('../src/lib/accounts');
const { probeAccountModels, setAccountModels } = await import('../src/lib/routesAccounts');
const { toAccountView } = await import('../src/lib/accounts');

const image = { ref: 'repo@sha256:1111', label: 'v1', source: 'ecr' as const };
let world: World;

function request(accounts: AgentAccountReport[] = [], extra: Partial<SyncRequest> = {}): SyncRequest {
  return {
    agentVersion: '1.0.0+test',
    agentStartedAt: '2026-06-01T00:00:00.000Z',
    container: { state: 'running', image: image.ref, healthy: true, apiReady: true },
    pulledImages: [image.ref],
    activeRequests: 0,
    accounts,
    ...extra,
  };
}

const report = (accountId: string, credVersion: number, credHash: string, extra: Partial<AgentAccountReport> = {}): AgentAccountReport => ({
  accountId,
  credVersion,
  credHash,
  inPool: true,
  isHealthy: true,
  isDisabled: false,
  ...extra,
});

beforeEach(() => {
  world = resetWorld();
  world.addNode({ nodeId: 'i-1', image });
  world.addNode({ nodeId: 'i-2', image });
});

describe('handleSync', () => {
  it('rejects nodes that are not registered', async () => {
    await expect(handleSync('i-unknown', request())).rejects.toMatchObject({ status: 404 });
  });

  it('sends each account its blocked models, expanded with the aliases the node reported', async () => {
    const models = ['claude-haiku-4-5', 'claude-haiku-4-5-20251001', 'claude-opus-4-7', 'claude-sonnet-4-5', 'claude-sonnet-4-5-20250929'];
    const running = { state: 'running' as const, image: image.ref, healthy: true, apiReady: true };
    const limited = world.addAccount({ accountId: 'a1', nodeId: 'i-1', blockedModels: ['claude-haiku-4-5', 'claude-opus-4-7'] });
    const open = world.addAccount({ accountId: 'a2', nodeId: 'i-1' });
    const reports = [report('a1', 1, limited.credHash), report('a2', 1, open.credHash)];

    // 节点还没上报模型清单：只下发规范名，健康检查模型保持默认
    const before = await handleSync('i-1', request(reports));
    expect(before.accounts.find((item) => item.accountId === 'a1')).toMatchObject({
      blockedModels: ['claude-haiku-4-5', 'claude-opus-4-7'],
      checkModel: 'claude-haiku-4-5',
    });

    const response = await handleSync('i-1', request(reports, { container: { ...running, models } }));
    expect(response.accounts.find((item) => item.accountId === 'a1')).toMatchObject({
      blockedModels: ['claude-haiku-4-5', 'claude-haiku-4-5-20251001', 'claude-opus-4-7'],
      // 默认的健康检查模型被禁用了，换成账号还能用的
      checkModel: 'claude-sonnet-4-5',
    });
    expect(response.accounts.find((item) => item.accountId === 'a2')).toMatchObject({
      blockedModels: [],
      checkModel: 'claude-haiku-4-5',
    });
    expect(world.nodes.get('i-1')!.container?.models).toEqual(models);

    // 这一轮没带模型清单（容器重启中）：沿用上次的
    const later = await handleSync('i-1', request(reports));
    expect(later.accounts.find((item) => item.accountId === 'a1')!.blockedModels).toContain('claude-haiku-4-5-20251001');
    expect(world.nodes.get('i-1')!.container?.models).toEqual(models);
  });

  it('pushes the credential to a node that does not have the account yet, then stops pushing', async () => {
    const account = world.addAccount({ accountId: 'a1', nodeId: 'i-1', credVersion: 2 });
    const first = await handleSync('i-1', request());
    expect(first.accounts).toHaveLength(1);
    expect(first.accounts[0]!.credential).toEqual(world.credentials.get('a1')!.credential);
    expect(first.syncIntervalSeconds).toBe(5);

    const second = await handleSync('i-1', request([report('a1', 2, account.credHash)]));
    expect(second.accounts[0]!.credential).toBeUndefined();
    expect(second.release).toEqual([]);
    expect(world.accounts.get('a1')!.nodeStatus).toMatchObject({ nodeId: 'i-1', inPool: true, credVersion: 2 });
    // 有健康账号且容器健康：节点接入出口
    expect(world.nodes.get('i-1')!.lbState).toBe('in');
  });

  it('re-pushes when the node holds an older credential version', async () => {
    const account = world.addAccount({ accountId: 'a1', nodeId: 'i-1', credVersion: 3 });
    const response = await handleSync('i-1', request([report('a1', 2, account.credHash)]));
    expect(response.accounts[0]!.credential).toBeDefined();
  });

  it('stores a refreshed credential from the holding node', async () => {
    world.addAccount({ accountId: 'a1', nodeId: 'i-1' });
    const refreshed = { accessToken: 'new-access', refreshToken: 'new-refresh', expiresAt: '2030-01-01T00:00:00.000Z' };
    const hash = credentialHash(refreshed);
    const response = await handleSync(
      'i-1',
      request([report('a1', 1, hash)], {
        credentialUpdates: [{ accountId: 'a1', credVersion: 1, credHash: hash, credential: refreshed }],
      }),
    );
    expect(world.credentials.get('a1')!.credential).toEqual(refreshed);
    expect(world.accounts.get('a1')!.credHash).toBe(hash);
    expect(world.accounts.get('a1')!.tokenExpiresAt).toBe('2030-01-01T00:00:00.000Z');
    expect(response.accounts[0]!.credHash).toBe(hash);
  });

  it('ignores credential updates from a stale version or from a node that no longer holds the account', async () => {
    world.addAccount({ accountId: 'a1', nodeId: 'i-1', credVersion: 2 });
    const original = world.credentials.get('a1')!.credential;
    const stale = { accessToken: 'stale', refreshToken: 'stale' };
    await handleSync(
      'i-1',
      request([report('a1', 1, credentialHash(stale))], {
        credentialUpdates: [{ accountId: 'a1', credVersion: 1, credHash: credentialHash(stale), credential: stale }],
      }),
    );
    expect(world.credentials.get('a1')!.credential).toEqual(original);

    const response = await handleSync(
      'i-2',
      request([report('a1', 2, credentialHash(stale))], {
        credentialUpdates: [{ accountId: 'a1', credVersion: 2, credHash: credentialHash(stale), credential: stale }],
      }),
    );
    expect(world.credentials.get('a1')!.credential).toEqual(original);
    // 不属于该节点的账号被要求交回
    expect(response.release).toEqual(['a1']);
  });

  it('moves an account in two phases and hands the final credential to the target', async () => {
    const account = world.addAccount({ accountId: 'a1', nodeId: 'i-1' });
    const nodesById = new Map([...world.nodes.values()].map((node) => [node.nodeId, node]));
    await moveAccount(world.accounts.get('a1')!, 'i-2', false, 'tester', nodesById);
    expect(world.accounts.get('a1')!).toMatchObject({ state: 'releasing', nodeId: 'i-1', targetNodeId: 'i-2' });

    // 原节点：被要求交回
    const first = await handleSync('i-1', request([report('a1', 1, account.credHash)]));
    expect(first.accounts).toEqual([]);
    expect(first.release).toEqual(['a1']);
    // 目标节点此时还拿不到账号
    expect((await handleSync('i-2', request())).accounts).toEqual([]);

    // 原节点交回最终凭据
    const finalCredential = { accessToken: 'final', refreshToken: 'final-refresh' };
    const second = await handleSync(
      'i-1',
      request([], {
        released: [{ accountId: 'a1', credVersion: 1, credHash: credentialHash(finalCredential), credential: finalCredential }],
      }),
    );
    expect(second.releaseAcked).toEqual(['a1']);
    expect(world.accounts.get('a1')!).toMatchObject({ state: 'assigned', nodeId: 'i-2', credVersion: 2 });
    expect(world.accounts.get('a1')!.targetNodeId).toBeUndefined();

    // 目标节点收到的是最终凭据
    const third = await handleSync('i-2', request());
    expect(third.accounts[0]).toMatchObject({ accountId: 'a1', credVersion: 2, credential: finalCredential });
  });

  it('keeps the Kiro profile a node selected through a token refresh report and a move to another node', async () => {
    // AIClient2API 把自动选中的 profile 写回凭据文件：profileArn、来源标记、API 区域和 Identity Center 区域
    const profile = {
      profileArn: 'arn:aws:codewhisperer:eu-central-1:123456789012:profile/ABCDEFGHIJKL',
      profileArnSource: 'discovered',
      region: 'eu-central-1',
      idcRegion: 'us-east-1',
    };
    const base = { clientId: 'client', clientSecret: 'secret', authMethod: 'IdC', startUrl: 'https://example.awsapps.com/start' };
    world.addAccount({ accountId: 'a1', nodeId: 'i-1', authMethod: 'IdC' }, { ...base, accessToken: 'a0', refreshToken: 'r0', region: 'us-east-1', idcRegion: 'us-east-1' });

    // 节点上报带 profile 的凭据：整份保存，不丢字段
    const discovered = { ...base, accessToken: 'a0', refreshToken: 'r0', ...profile };
    await handleSync(
      'i-1',
      request([report('a1', 1, credentialHash(discovered))], {
        credentialUpdates: [{ accountId: 'a1', credVersion: 1, credHash: credentialHash(discovered), credential: discovered }],
      }),
    );
    expect(world.credentials.get('a1')!.credential).toEqual(discovered);

    // 令牌刷新后再次上报
    const refreshed = { ...discovered, accessToken: 'a1', refreshToken: 'r1', expiresAt: '2030-01-01T00:00:00.000Z' };
    await handleSync(
      'i-1',
      request([report('a1', 1, credentialHash(refreshed))], {
        credentialUpdates: [{ accountId: 'a1', credVersion: 1, credHash: credentialHash(refreshed), credential: refreshed }],
      }),
    );
    expect(world.credentials.get('a1')!.credential).toMatchObject(profile);

    // 迁移到另一个节点：下发的凭据里仍然带着选中的 profile 和两个区域
    const nodesById = new Map([...world.nodes.values()].map((node) => [node.nodeId, node]));
    await moveAccount(world.accounts.get('a1')!, 'i-2', false, 'tester', nodesById);
    await handleSync(
      'i-1',
      request([], {
        released: [{ accountId: 'a1', credVersion: 1, credHash: credentialHash(refreshed), credential: refreshed }],
      }),
    );
    const delivered = await handleSync('i-2', request());
    expect(delivered.accounts[0]!.credential).toEqual(refreshed);
  });

  it('after a forced takeover, the old node is told to drop the account and its copy is ignored', async () => {
    const account = world.addAccount({ accountId: 'a1', nodeId: 'i-1' });
    const original = world.credentials.get('a1')!.credential;
    const nodesById = new Map([...world.nodes.values()].map((node) => [node.nodeId, node]));
    await moveAccount(world.accounts.get('a1')!, 'i-2', true, 'tester', nodesById);
    expect(world.accounts.get('a1')!).toMatchObject({ state: 'assigned', nodeId: 'i-2', credVersion: 2 });

    const response = await handleSync('i-1', request([report('a1', 1, account.credHash)]));
    expect(response.release).toEqual(['a1']);
    const late = { accessToken: 'late', refreshToken: 'late' };
    const acked = await handleSync(
      'i-1',
      request([], { released: [{ accountId: 'a1', credVersion: 1, credHash: credentialHash(late), credential: late }] }),
    );
    expect(acked.releaseAcked).toEqual(['a1']);
    expect(world.credentials.get('a1')!.credential).toEqual(original);
    expect(world.accounts.get('a1')!.nodeId).toBe('i-2');
  });

  it('raises an alert when an account turns unhealthy and takes the node out of the entry', async () => {
    const account = world.addAccount({ accountId: 'a1', nodeId: 'i-1' });
    await handleSync('i-1', request([report('a1', 1, account.credHash)]));
    expect(world.nodes.get('i-1')!.lbState).toBe('in');
    await handleSync(
      'i-1',
      request([report('a1', 1, account.credHash, { isHealthy: false, lastErrorMessage: '403 token invalid' })]),
    );
    expect(world.alerts).toHaveLength(1);
    expect(world.nodes.get('i-1')!.lbState).toBe('out');
    expect(world.targets.has('i-1')).toBe(false);
  });

  it('sends each node its own log level and asks for a quick follow-up until it is applied', async () => {
    world.settings.logLevel = 'warn';
    world.nodes.get('i-2')!.logLevel = 'debug';
    const first = await handleSync('i-1', request());
    const second = await handleSync('i-2', request());
    expect(first.container.config.LOG_LEVEL).toBe('warn');
    expect(second.container.config.LOG_LEVEL).toBe('debug');
    expect(first.container.configHash).not.toBe(second.container.configHash);
    expect(second.syncIntervalSeconds).toBeLessThan(30);
    const applied = await handleSync(
      'i-2',
      request([], { container: { state: 'running', image: image.ref, healthy: true, apiReady: true, configHash: second.container.configHash } }),
    );
    expect(applied.syncIntervalSeconds).toBe(30);
  });

  it('offers a self-update when the agent version differs', async () => {
    const same = await handleSync('i-1', request());
    expect(same.agent).toBeUndefined();
    const older = await handleSync('i-1', request([], { agentVersion: '0.9.0' }));
    expect(older.agent).toMatchObject({ version: '1.0.0+test', sha256: 'abc' });
  });

  it('asks for a quick follow-up sync right after a pending API key switch', async () => {
    world.settings.nextApiKey = 'sk-next';
    world.settings.nextApiKeyAt = new Date(Date.now() + 10_000).toISOString();
    const response = await handleSync('i-1', request());
    expect(response.syncIntervalSeconds).toBeLessThanOrEqual(12);
    expect(response.container.config.REQUIRED_API_KEY).toBe('sk-test');
  });
});

describe('setAccountModels', () => {
  const models = ['claude-haiku-4-5', 'claude-haiku-4-5-20251001', 'claude-opus-4-7', 'claude-sonnet-4-5'];

  beforeEach(() => {
    world.nodes.get('i-1')!.container = { state: 'running', healthy: true, apiReady: true, models };
  });

  it('blocks and restores only the listed models, leaving the rest of each account as it was', async () => {
    world.addAccount({ accountId: 'a1', nodeId: 'i-1', blockedModels: ['claude-opus-4-7'] });
    world.addAccount({ accountId: 'a2', nodeId: 'i-1' });
    world.addAccount({ accountId: 'a3', nodeId: 'i-1', blockedModels: ['claude-haiku-4-5'] });

    const result = await setAccountModels(
      { accountIds: ['a1', 'a2'], block: ['claude-sonnet-4-5'], unblock: ['claude-opus-4-7'] },
      'tester',
    );
    // a1 两项都变了；a2 本来就没有禁用 opus，只新增了 sonnet
    expect(result.affected).toBe(2);
    expect(world.accounts.get('a1')!.blockedModels).toEqual(['claude-sonnet-4-5']);
    expect(world.accounts.get('a2')!.blockedModels).toEqual(['claude-sonnet-4-5']);
    expect(world.accounts.get('a3')!.blockedModels).toEqual(['claude-haiku-4-5']);
    expect(world.eventTypes()).toContain('account.models-changed');
  });

  it('stores base names, clears the list when nothing is blocked any more, and skips unchanged accounts', async () => {
    world.addAccount({ accountId: 'a1', nodeId: 'i-1' });
    await setAccountModels({ accountIds: ['a1'], block: ['claude-haiku-4-5-20251001'] }, 'tester');
    expect(world.accounts.get('a1')!.blockedModels).toEqual(['claude-haiku-4-5']);

    const again = await setAccountModels({ accountIds: ['a1'], block: ['claude-haiku-4-5'] }, 'tester');
    expect(again.affected).toBe(0);

    await setAccountModels({ accountIds: ['a1'], unblock: ['claude-haiku-4-5'] }, 'tester');
    expect(world.accounts.get('a1')!.blockedModels).toBeUndefined();
  });

  it('rejects bad requests without changing anything', async () => {
    world.addAccount({ accountId: 'a1', nodeId: 'i-1', blockedModels: ['claude-opus-4-7'] });
    world.addAccount({ accountId: 'a2', nodeId: 'i-1', blockedModels: ['claude-opus-4-7', 'claude-sonnet-4-5'] });

    await expect(setAccountModels({ accountIds: [], block: ['claude-opus-4-7'] }, 'tester')).rejects.toMatchObject({ status: 400 });
    await expect(setAccountModels({ accountIds: ['a1'] }, 'tester')).rejects.toMatchObject({ status: 400 });
    await expect(setAccountModels({ accountIds: ['a1'], block: ['bad name'] }, 'tester')).rejects.toMatchObject({ status: 400 });
    await expect(
      setAccountModels({ accountIds: ['a1'], block: ['claude-opus-4-7'], unblock: ['claude-opus-4-7'] }, 'tester'),
    ).rejects.toMatchObject({ status: 400 });
    await expect(setAccountModels({ accountIds: ['missing'], block: ['claude-opus-4-7'] }, 'tester')).rejects.toMatchObject({ status: 404 });

    // a2 会被禁用全部模型：整批都不保存，包括本来可以保存的 a1
    await expect(
      setAccountModels({ accountIds: ['a1', 'a2'], block: ['claude-haiku-4-5'] }, 'tester'),
    ).rejects.toMatchObject({ status: 400 });
    expect(world.accounts.get('a1')!.blockedModels).toEqual(['claude-opus-4-7']);
    expect(world.accounts.get('a2')!.blockedModels).toEqual(['claude-opus-4-7', 'claude-sonnet-4-5']);
  });
});

describe('model probing', () => {
  const models = ['claude-haiku-4-5', 'claude-haiku-4-5-20251001', 'claude-opus-4-7', 'claude-sonnet-4-5'];
  const running = { state: 'running' as const, image: image.ref, healthy: true, apiReady: true };

  beforeEach(() => {
    Object.assign(world.nodes.get('i-1')!, { container: { ...running, models }, lastSeenAt: new Date().toISOString() });
  });

  it('queues one command per account with each model listed once, and skips accounts that cannot be probed', async () => {
    const online = world.addAccount({ accountId: 'a1', nodeId: 'i-1' });
    const offline = world.addAccount({ accountId: 'a2', nodeId: 'i-2' });
    const unassigned = world.addAccount({ accountId: 'a3' });

    const result = await probeAccountModels([online, offline, unassigned], world.nodes, 'tester');
    expect(result.affected).toBe(1);
    expect(result.message).toContain('2 个不在在线节点上');
    const commands = world.nodes.get('i-1')!.commands!;
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({
      type: 'probe-models',
      accountId: 'a1',
      models: ['claude-haiku-4-5', 'claude-opus-4-7', 'claude-sonnet-4-5'],
    });
    expect(world.accounts.get('a1')!.modelProbe).toMatchObject({ requestedBy: 'tester', pendingId: commands[0]!.id });
    expect(toAccountView(world.accounts.get('a1')!, world.nodes).probing).toBe(true);
    expect(world.accounts.get('a2')!.modelProbe).toBeUndefined();

    // 已经在检测中的账号不重复下发
    const again = await probeAccountModels([world.accounts.get('a1')!], world.nodes, 'tester');
    expect(again.affected).toBe(0);
    expect(again.message).toContain('1 个已经在检测中');
    expect(world.nodes.get('i-1')!.commands).toHaveLength(1);
  });

  it('refuses to probe too many accounts at once', async () => {
    const many = Array.from({ length: 21 }, (_, index) => world.addAccount({ accountId: `m${index}`, nodeId: 'i-1' }));
    await expect(probeAccountModels(many, world.nodes, 'tester')).rejects.toMatchObject({ status: 400 });
    expect(world.nodes.get('i-1')!.commands ?? []).toHaveLength(0);
  });

  it('stores the results the node sends back under base model names and clears the pending mark', async () => {
    const account = world.addAccount({ accountId: 'a1', nodeId: 'i-1' });
    await probeAccountModels([account], world.nodes, 'tester');
    const command = world.nodes.get('i-1')!.commands![0]!;

    const response = await handleSync(
      'i-1',
      request([report('a1', 1, account.credHash)], {
        container: { ...running, models },
        commandResults: [
          {
            id: command.id,
            ok: true,
            probe: [
              { model: 'claude-opus-4-7', ok: false, message: 'Request failed with status code 400', ms: 180.4 },
              { model: 'claude-sonnet-4-5', ok: true, ms: 1500 },
              // 用别名测的模型记到规范名下
              { model: 'claude-haiku-4-5-20251001', ok: true, ms: 900 },
            ],
          },
        ],
      }),
    );
    expect(response.commands).toEqual([]);
    const stored = world.accounts.get('a1')!;
    expect(stored.modelProbe).toMatchObject({
      requestedBy: 'tester',
      nodeId: 'i-1',
      results: [
        { model: 'claude-opus-4-7', ok: false, message: 'Request failed with status code 400', ms: 180 },
        { model: 'claude-sonnet-4-5', ok: true, ms: 1500 },
        { model: 'claude-haiku-4-5', ok: true, ms: 900 },
      ],
    });
    expect(stored.modelProbe!.pendingId).toBeUndefined();
    expect(stored.modelProbe!.error).toBeUndefined();
    expect(stored.modelProbe!.finishedAt! >= stored.modelProbe!.requestedAt).toBe(true);
    expect(toAccountView(stored, world.nodes).probing).toBeUndefined();
    const event = world.events.find((item) => item.type === 'node.command.probe-models')!;
    expect(event).toMatchObject({ level: 'warn', accountId: 'a1' });
    expect(event.message).toContain('3 个模型中 2 个可用，不可用：claude-opus-4-7');
  });

  it('keeps what was measured when the probe is cut short', async () => {
    const account = world.addAccount({ accountId: 'a1', nodeId: 'i-1' });
    await probeAccountModels([account], world.nodes, 'tester');
    const command = world.nodes.get('i-1')!.commands![0]!;
    await handleSync(
      'i-1',
      request([report('a1', 1, account.credHash)], {
        commandResults: [
          { id: command.id, ok: false, message: '管理接口超时', probe: [{ model: 'claude-opus-4-7', ok: true }] },
        ],
      }),
    );
    expect(world.accounts.get('a1')!.modelProbe).toMatchObject({
      error: '管理接口超时',
      results: [{ model: 'claude-opus-4-7', ok: true }],
    });
  });
});

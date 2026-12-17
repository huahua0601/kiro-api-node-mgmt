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

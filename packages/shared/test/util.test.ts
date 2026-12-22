import { describe, expect, it } from 'vitest';
import {
  accountHealthOf,
  checkBlockedModels,
  checkNodeTags,
  expandBlockedModels,
  groupModels,
  isLogLevel,
  managedCredPath,
  modelBaseName,
  modelCoverageGaps,
  nodeStatusOf,
  pickCheckModel,
  parseManagedCredPath,
  probeSummary,
  probeTargets,
  stableStringify,
  type AccountRecord,
  type NodeRecord,
} from '../src/index';
import { credentialHash } from '../src/node';

const baseAccount: AccountRecord = {
  accountId: 'abc123',
  name: 'test',
  authMethod: 'social',
  source: 'json',
  enabled: true,
  state: 'assigned',
  nodeId: 'i-1',
  credVersion: 2,
  credHash: 'h',
  credUpdatedAt: '2026-01-01T00:00:00.000Z',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const baseNode: NodeRecord = {
  nodeId: 'i-1',
  name: 'n1',
  instanceType: 't4g.small',
  arch: 'arm64',
  az: 'us-east-1a',
  subnetId: 'subnet-1',
  diskGb: 20,
  createdAt: '2026-01-01T00:00:00.000Z',
  ec2State: 'running',
  drained: false,
  lbState: 'out',
};

describe('stableStringify / credentialHash', () => {
  it('is independent of key order and formatting', () => {
    const a = { refreshToken: 'r', accessToken: 'a', nested: { y: 1, x: [1, { b: 2, a: 1 }] } };
    const b = JSON.parse(JSON.stringify({ nested: { x: [1, { a: 1, b: 2 }], y: 1 }, accessToken: 'a', refreshToken: 'r' }, null, 4));
    expect(stableStringify(a)).toBe(stableStringify(b));
    expect(credentialHash(a)).toBe(credentialHash(b));
  });

  it('changes when a value changes and ignores undefined', () => {
    expect(credentialHash({ a: 1 })).not.toBe(credentialHash({ a: 2 }));
    expect(stableStringify({ a: 1, b: undefined })).toBe('{"a":1}');
  });
});

describe('managed credential paths', () => {
  it('round-trips an account id', () => {
    expect(parseManagedCredPath(managedCredPath('abc123'))).toBe('abc123');
    expect(parseManagedCredPath('./configs/kiro/mgmt-abc123/mgmt-abc123.json')).toBe('abc123');
  });

  it('rejects paths that are not managed by this system', () => {
    expect(parseManagedCredPath('configs/kiro/1700000000_kiro-auth-token/1700000000_kiro-auth-token.json')).toBeNull();
    expect(parseManagedCredPath('configs/kiro/mgmt-abc/mgmt-xyz.json')).toBeNull();
    expect(parseManagedCredPath(undefined)).toBeNull();
  });
});

describe('accountHealthOf', () => {
  const status = { nodeId: 'i-1', inPool: true, credVersion: 2, isHealthy: true, reportedAt: 'x' };

  it('reports unassigned and migrating states', () => {
    expect(accountHealthOf({ ...baseAccount, state: 'unassigned', nodeId: undefined })).toBe('unassigned');
    expect(accountHealthOf({ ...baseAccount, state: 'releasing' })).toBe('migrating');
  });

  it('is pending until the holding node has loaded the current credential version', () => {
    expect(accountHealthOf(baseAccount)).toBe('pending');
    expect(accountHealthOf({ ...baseAccount, nodeStatus: { ...status, credVersion: 1 } })).toBe('pending');
    expect(accountHealthOf({ ...baseAccount, nodeStatus: { ...status, nodeId: 'i-other' } })).toBe('pending');
    expect(accountHealthOf({ ...baseAccount, nodeStatus: { ...status, inPool: false } })).toBe('pending');
  });

  it('distinguishes healthy, unhealthy and disabled', () => {
    expect(accountHealthOf({ ...baseAccount, nodeStatus: status })).toBe('healthy');
    expect(accountHealthOf({ ...baseAccount, nodeStatus: { ...status, isHealthy: false } })).toBe('unhealthy');
    expect(accountHealthOf({ ...baseAccount, enabled: false, nodeStatus: status })).toBe('disabled');
    expect(accountHealthOf({ ...baseAccount, nodeStatus: { ...status, isDisabled: true } })).toBe('disabled');
  });
});

describe('nodeStatusOf', () => {
  const now = Date.parse('2026-06-01T00:00:00.000Z');

  it('follows the EC2 state for stopped and terminating instances', () => {
    expect(nodeStatusOf({ ...baseNode, ec2State: 'stopped' }, now)).toBe('stopped');
    expect(nodeStatusOf({ ...baseNode, ec2State: 'shutting-down' }, now)).toBe('terminating');
  });

  it('is online only with a fresh heartbeat', () => {
    expect(nodeStatusOf({ ...baseNode, lastSeenAt: new Date(now - 30_000).toISOString() }, now)).toBe('online');
    expect(nodeStatusOf({ ...baseNode, lastSeenAt: new Date(now - 10 * 60_000).toISOString() }, now)).toBe('offline');
  });

  it('treats a recently created node without heartbeat as creating', () => {
    expect(nodeStatusOf({ ...baseNode, createdAt: new Date(now - 60_000).toISOString() }, now)).toBe('creating');
    expect(nodeStatusOf({ ...baseNode, createdAt: new Date(now - 60 * 60_000).toISOString() }, now)).toBe('offline');
  });
});

describe('checkNodeTags', () => {
  it('accepts ordinary tags and trims values', () => {
    expect(checkNodeTags({ Project: ' kiro ', 'cost-center': 'A/B:12', 环境: '生产', Owner: 'ops@example.com', Empty: '' })).toEqual({
      tags: { Project: 'kiro', 'cost-center': 'A/B:12', 环境: '生产', Owner: 'ops@example.com', Empty: '' },
    });
    expect(checkNodeTags(undefined)).toEqual({ tags: {} });
  });

  it('rejects keys reserved by AWS or by this system', () => {
    expect(checkNodeTags({ 'aws:cloudformation:stack-name': 'x' }).problem).toContain('aws:');
    expect(checkNodeTags({ 'AWS:foo': 'x' }).problem).toContain('aws:');
    expect(checkNodeTags({ Name: 'x' }).problem).toContain('系统使用');
    expect(checkNodeTags({ 'kiro-mgmt:stack': 'Other' }).problem).toContain('系统使用');
    expect(checkNodeTags({ 'Kiro-Mgmt:stack': 'Other' }).problem).toContain('系统使用');
  });

  it('rejects malformed input', () => {
    expect(checkNodeTags({ '': 'x' }).problem).toBeDefined();
    expect(checkNodeTags({ ' padded': 'x' }).problem).toBeDefined();
    expect(checkNodeTags({ ['k'.repeat(128)]: 'x' }).problem).toBeDefined();
    expect(checkNodeTags({ key: 'v'.repeat(256) }).problem).toBeDefined();
    expect(checkNodeTags({ key: 'a,b' }).problem).toContain('不支持的字符');
    expect(checkNodeTags({ 'ke<y': 'v' }).problem).toContain('不支持的字符');
    expect(checkNodeTags({ key: 1 }).problem).toBeDefined();
    expect(checkNodeTags(['a']).problem).toBeDefined();
    expect(checkNodeTags(Object.fromEntries(Array.from({ length: 41 }, (_, i) => [`k${i}`, 'v']))).problem).toContain('最多');
    expect(checkNodeTags(Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, 'v']))).problem).toBeUndefined();
  });
});

describe('isLogLevel', () => {
  it('accepts only the four levels AIClient2API understands', () => {
    expect(['debug', 'info', 'warn', 'error'].every(isLogLevel)).toBe(true);
    expect([undefined, null, '', 'INFO', 'trace', 1].some(isLogLevel)).toBe(false);
  });
});

describe('account models', () => {
  const catalog = [
    'gpt-5.6-sol',
    'claude-haiku-4-5',
    'claude-haiku-4-5-20251001',
    'claude-opus-4-7',
    'claude-sonnet-4-5',
    'claude-sonnet-4-5-20250929',
  ];

  it('strips the date suffix to get the base name', () => {
    expect(modelBaseName('claude-sonnet-4-5-20250929')).toBe('claude-sonnet-4-5');
    expect(modelBaseName('claude-sonnet-4-5')).toBe('claude-sonnet-4-5');
    expect(modelBaseName('gpt-5.6-sol')).toBe('gpt-5.6-sol');
  });

  it('groups dated aliases under the base name, keeping the catalog order', () => {
    expect(groupModels(catalog)).toEqual([
      { name: 'gpt-5.6-sol', ids: ['gpt-5.6-sol'] },
      { name: 'claude-haiku-4-5', ids: ['claude-haiku-4-5', 'claude-haiku-4-5-20251001'] },
      { name: 'claude-opus-4-7', ids: ['claude-opus-4-7'] },
      { name: 'claude-sonnet-4-5', ids: ['claude-sonnet-4-5', 'claude-sonnet-4-5-20250929'] },
    ]);
    // 清单里只有带日期的名字时，规范名也算在内
    expect(groupModels(['claude-opus-4-5-20251101'])).toEqual([
      { name: 'claude-opus-4-5', ids: ['claude-opus-4-5', 'claude-opus-4-5-20251101'] },
    ]);
    expect(groupModels(undefined)).toEqual([]);
  });

  it('normalizes blocked models and rejects bad input', () => {
    expect(checkBlockedModels(['claude-sonnet-4-5-20250929', ' claude-opus-4-7 ', 'claude-sonnet-4-5'])).toEqual({
      models: ['claude-opus-4-7', 'claude-sonnet-4-5'],
    });
    expect(checkBlockedModels(undefined)).toEqual({ models: [] });
    expect(checkBlockedModels('claude-opus-4-7').problem).toBeDefined();
    expect(checkBlockedModels(['']).problem).toBeDefined();
    expect(checkBlockedModels(['has space']).problem).toBeDefined();
    expect(checkBlockedModels([42]).problem).toBeDefined();
    expect(checkBlockedModels(Array.from({ length: 101 }, (_value, index) => `model-${index}`)).problem).toBeDefined();
  });

  it('expands blocked models to every name the image accepts', () => {
    expect(expandBlockedModels(['claude-sonnet-4-5'], catalog)).toEqual(['claude-sonnet-4-5', 'claude-sonnet-4-5-20250929']);
    expect(expandBlockedModels(['claude-opus-4-7', 'retired-model'], catalog)).toEqual(['claude-opus-4-7', 'retired-model']);
    // 节点还没上报模型清单：先只列规范名
    expect(expandBlockedModels(['claude-sonnet-4-5'], undefined)).toEqual(['claude-sonnet-4-5']);
    expect(expandBlockedModels(undefined, catalog)).toEqual([]);
    expect(expandBlockedModels([], catalog)).toEqual([]);
  });

  it('picks a health check model the account can still use', () => {
    expect(pickCheckModel(undefined, catalog)).toBe('claude-haiku-4-5');
    expect(pickCheckModel(['claude-opus-4-7'], catalog)).toBe('claude-haiku-4-5');
    expect(pickCheckModel(['claude-haiku-4-5'], catalog)).toBe('claude-sonnet-4-5');
    expect(pickCheckModel(['claude-haiku-4-5', 'claude-sonnet-4-5'], catalog)).toBe('gpt-5.6-sol');
    // 没有模型清单可挑时保持默认
    expect(pickCheckModel(['claude-haiku-4-5'], undefined)).toBe('claude-haiku-4-5');
  });

  it('reports models no enabled account on a node can serve', () => {
    const container = { state: 'running' as const, healthy: true, apiReady: true, models: catalog };
    const nodes = [
      { nodeId: 'i-1', name: 'node-1', container },
      { nodeId: 'i-2', name: 'node-2', container },
      { nodeId: 'i-3', name: 'node-3', container },
    ];
    const account = (nodeId: string | undefined, blockedModels: string[] = [], extra: Partial<AccountRecord> = {}) => ({
      nodeId,
      state: nodeId ? ('assigned' as const) : ('unassigned' as const),
      enabled: true,
      blockedModels,
      ...extra,
    });
    const accounts = [
      // 节点 1：两个账号都禁用了 opus，sonnet 只有一个账号禁用
      account('i-1', ['claude-opus-4-7', 'claude-sonnet-4-5']),
      account('i-1', ['claude-opus-4-7']),
      // 节点 2：停用的账号不算，剩下的账号禁用了 haiku
      account('i-2', ['claude-haiku-4-5']),
      account('i-2', [], { enabled: false }),
      // 未分配的账号不算；节点 3 没有账号
      account(undefined, ['gpt-5.6-sol']),
    ];
    expect(modelCoverageGaps(accounts, nodes)).toEqual([
      { nodeId: 'i-1', nodeName: 'node-1', models: ['claude-opus-4-7'] },
      { nodeId: 'i-2', nodeName: 'node-2', models: ['claude-haiku-4-5'] },
    ]);
    expect(modelCoverageGaps([account('i-1')], nodes)).toEqual([]);
    // 节点没有上报模型清单时，仍能发现被所有账号禁用的模型
    expect(modelCoverageGaps([account('i-9', ['claude-opus-4-7'])], [{ nodeId: 'i-9', name: '' }])).toEqual([
      { nodeId: 'i-9', nodeName: 'i-9', models: ['claude-opus-4-7'] },
    ]);
  });
});

describe('model probing', () => {
  it('probes each model once, by its base name when the image lists it', () => {
    expect(
      probeTargets(['claude-haiku-4-5', 'claude-haiku-4-5-20251001', 'claude-opus-4-7', 'custom-20250101']),
    ).toEqual(['claude-haiku-4-5', 'claude-opus-4-7', 'custom-20250101']);
    expect(probeTargets(undefined)).toEqual([]);
  });

  it('summarizes the last probe against the models the account has blocked', () => {
    const results = [
      { model: 'claude-haiku-4-5', ok: true },
      { model: 'claude-opus-4-7', ok: false, message: 'HTTP 400' },
      { model: 'claude-sonnet-4-5', ok: false, message: 'HTTP 400' },
      { model: 'gpt-5.6-luna', ok: true },
    ];
    const probe = { requestedAt: '2026-06-01T00:00:00.000Z', finishedAt: '2026-06-01T00:01:00.000Z', results };
    expect(probeSummary({ blockedModels: ['claude-opus-4-7', 'gpt-5.6-luna'], modelProbe: probe })).toEqual({
      ok: 2,
      failed: ['claude-opus-4-7', 'claude-sonnet-4-5'],
      // opus 已经禁用了，只剩 sonnet 需要处理
      failedAllowed: ['claude-sonnet-4-5'],
      recovered: ['gpt-5.6-luna'],
      allFailed: false,
    });
    expect(probeSummary({ modelProbe: { ...probe, results: results.filter((item) => !item.ok) } })?.allFailed).toBe(true);
    // 没有结果（没测过，或一个模型都没测完）
    expect(probeSummary({})).toBeUndefined();
    expect(probeSummary({ modelProbe: { requestedAt: probe.requestedAt, results: [] } })).toBeUndefined();
  });
});

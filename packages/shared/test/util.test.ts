import { describe, expect, it } from 'vitest';
import {
  accountHealthOf,
  checkNodeTags,
  isLogLevel,
  managedCredPath,
  nodeStatusOf,
  parseManagedCredPath,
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

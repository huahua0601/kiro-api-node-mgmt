import { describe, expect, it } from 'vitest';
import type { NodeRecord, Settings } from '@kiro-mgmt/shared';
import { ApiError } from '../src/lib/http';
import { normalizeCredential, summarizeCredential } from '../src/lib/kiro';
import { buildAppConfig, PROTECTED_CONFIG_KEYS } from '../src/lib/nodeConfig';
import { decideService } from '../src/lib/ops';

const settings: Settings = {
  apiKey: 'sk-test',
  apiKeyUpdatedAt: '2026-01-01T00:00:00.000Z',
  defaultInstanceType: 't4g.small',
  defaultDiskGb: 20,
  drainSeconds: 300,
  requireHealthyAccount: true,
  autoAssign: true,
  logLevel: 'info',
  appConfig: {},
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const now = Date.parse('2026-06-01T00:00:00.000Z');
const image = { ref: 'repo@sha256:abc', label: 'v1', source: 'ecr' as const };
const healthyNode: NodeRecord = {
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
  image,
  lastSeenAt: new Date(now - 10_000).toISOString(),
  container: { state: 'running', image: image.ref, healthy: true, apiReady: true },
};

describe('decideService', () => {
  it('puts a healthy node with a healthy account in service', () => {
    expect(decideService(healthyNode, settings, 1, now)).toEqual({ inService: true });
  });

  it('requires a healthy account unless the setting is off', () => {
    expect(decideService(healthyNode, settings, 0, now).inService).toBe(false);
    expect(decideService(healthyNode, { ...settings, requireHealthyAccount: false }, 0, now).inService).toBe(true);
  });

  it('keeps a node out while drained, stale, unhealthy or on the wrong image', () => {
    expect(decideService({ ...healthyNode, drained: true }, settings, 1, now).inService).toBe(false);
    expect(
      decideService({ ...healthyNode, lastSeenAt: new Date(now - 10 * 60_000).toISOString() }, settings, 1, now).inService,
    ).toBe(false);
    expect(
      decideService({ ...healthyNode, container: { ...healthyNode.container!, healthy: false } }, settings, 1, now).inService,
    ).toBe(false);
    expect(
      decideService({ ...healthyNode, container: { ...healthyNode.container!, image: 'repo@sha256:old' } }, settings, 1, now)
        .inService,
    ).toBe(false);
    expect(decideService({ ...healthyNode, ec2State: 'stopping' }, settings, 1, now).inService).toBe(false);
  });

  it('keeps serving while a new image is being pre-pulled, but not in later steps', () => {
    const op = { id: 'op1', type: 'upgrade' as const, startedAt: 'x', stepStartedAt: 'x' };
    expect(decideService({ ...healthyNode, op: { ...op, step: 'prepull' } }, settings, 1, now).inService).toBe(true);
    expect(decideService({ ...healthyNode, op: { ...op, step: 'drain' } }, settings, 1, now).inService).toBe(false);
    expect(decideService({ ...healthyNode, op: { ...op, step: 'apply' } }, settings, 1, now).inService).toBe(false);
  });
});

describe('buildAppConfig', () => {
  it('injects the API key and never lets overrides replace protected keys', () => {
    const { config } = buildAppConfig({
      ...settings,
      appConfig: { REQUIRED_API_KEY: 'hacked', SERVER_PORT: 1, REQUEST_MAX_RETRIES: 7 },
    });
    expect(config.REQUIRED_API_KEY).toBe('sk-test');
    expect(config.SERVER_PORT).toBe(3000);
    expect(config.REQUEST_MAX_RETRIES).toBe(7);
    expect(config.MODEL_PROVIDER).toBe('claude-kiro-oauth');
    for (const key of PROTECTED_CONFIG_KEYS) expect(config[key]).toBeDefined();
  });

  it('produces a hash that follows the content', () => {
    const a = buildAppConfig(settings);
    const b = buildAppConfig({ ...settings, apiKey: 'sk-other' });
    expect(a.configHash).toBe(buildAppConfig({ ...settings }).configHash);
    expect(a.configHash).not.toBe(b.configHash);
  });

  it('keeps the exact content that nodes received before log levels became configurable', () => {
    // 内容不变则哈希不变，升级控制面不会让已有节点重新加载配置
    expect(buildAppConfig(settings).config).toEqual({
      SERVER_PORT: 3000,
      HOST: '0.0.0.0',
      MODEL_PROVIDER: 'claude-kiro-oauth',
      PROVIDER_POOLS_FILE_PATH: 'configs/provider_pools.json',
      CRON_REFRESH_TOKEN: true,
      CRON_NEAR_MINUTES: 15,
      REQUEST_MAX_RETRIES: 3,
      MAX_ERROR_COUNT: 10,
      PROMPT_LOG_MODE: 'none',
      LOG_LEVEL: 'info',
      LOGIN_MIN_INTERVAL: 1000,
      UI_ENABLED: true,
      REQUIRED_API_KEY: 'sk-test',
    });
  });

  it('uses the default log level unless the node has its own', () => {
    const quiet = { ...settings, logLevel: 'warn' as const };
    expect(buildAppConfig(quiet).config.LOG_LEVEL).toBe('warn');
    expect(buildAppConfig(quiet, {}).config.LOG_LEVEL).toBe('warn');
    expect(buildAppConfig(quiet, { logLevel: 'debug' }).config.LOG_LEVEL).toBe('debug');
    expect(buildAppConfig(quiet, { logLevel: 'debug' }).configHash).not.toBe(buildAppConfig(quiet).configHash);
  });

  it('falls back to info for settings saved before the log level existed, and ignores LOG_LEVEL in overrides', () => {
    const legacy = { ...settings, logLevel: undefined } as unknown as Settings;
    expect(buildAppConfig(legacy).config.LOG_LEVEL).toBe('info');
    expect(buildAppConfig({ ...settings, appConfig: { LOG_LEVEL: 'debug' } }).config.LOG_LEVEL).toBe('info');
    expect(buildAppConfig(settings, { logLevel: 'verbose' as never }).config.LOG_LEVEL).toBe('info');
  });
});

describe('normalizeCredential', () => {
  it('accepts a social credential and infers the auth method', () => {
    const credential = normalizeCredential({ refresh_token: ' r1 ', accessToken: 'a1', expiresAt: '2030-01-01T00:00:00Z' });
    expect(credential.refreshToken).toBe('r1');
    expect(credential.authMethod).toBe('social');
    expect(summarizeCredential(credential).tokenExpiresAt).toBe('2030-01-01T00:00:00.000Z');
  });

  it('requires client credentials for Builder ID / IdC', () => {
    expect(() => normalizeCredential({ refreshToken: 'r', authMethod: 'IdC' })).toThrow(ApiError);
    const credential = normalizeCredential({ refreshToken: 'r', clientId: 'c', clientSecret: 's' });
    expect(credential.authMethod).toBe('builder-id');
  });

  it('rejects input without tokens or with a bad region', () => {
    expect(() => normalizeCredential({ clientId: 'c' })).toThrow(ApiError);
    expect(() => normalizeCredential([])).toThrow(ApiError);
    expect(() => normalizeCredential({ refreshToken: 'r', region: 'not a region' })).toThrow(ApiError);
  });

  it('gives the same fingerprint for the same refresh token', () => {
    const a = summarizeCredential(normalizeCredential({ refreshToken: 'same', accessToken: 'x' }));
    const b = summarizeCredential(normalizeCredential({ refreshToken: 'same', accessToken: 'y' }));
    expect(a.tokenFp).toBe(b.tokenFp);
  });
});

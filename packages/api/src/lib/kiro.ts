import type { KiroCredential } from '@kiro-mgmt/shared';
import { sha256Hex } from '@kiro-mgmt/shared/node';
import { ApiError, badRequest } from './http';

/**
 * 控制面一侧的 Kiro 凭据处理：格式规范化、导入时的令牌校验、Builder ID 设备码登录。
 * 请求地址与参数与 AIClient2API（src/auth/kiro-oauth.js、src/providers/claude/claude-kiro.js）保持一致。
 */

const SOCIAL_REFRESH_URL = 'https://prod.{{region}}.auth.desktop.kiro.dev/refreshToken';
const OIDC_ENDPOINT = 'https://oidc.{{region}}.amazonaws.com';
const BUILDER_ID_START_URL = 'https://view.awsapps.com/start';
const OIDC_SCOPES = ['codewhisperer:completions', 'codewhisperer:analysis', 'codewhisperer:conversations'];
const REQUEST_TIMEOUT_MS = 20_000;
const REGION_PATTERN = /^[a-z]{2}(-[a-z]+)+-\d$/;

const KEY_ALIASES: Record<string, string> = {
  access_token: 'accessToken',
  refresh_token: 'refreshToken',
  expires_at: 'expiresAt',
  client_id: 'clientId',
  client_secret: 'clientSecret',
  profile_arn: 'profileArn',
  auth_method: 'authMethod',
  idc_region: 'idcRegion',
  start_url: 'startUrl',
};

function isSocial(credential: KiroCredential): boolean {
  const hasClient = Boolean(credential.clientId && credential.clientSecret);
  return credential.authMethod === 'social' || (!credential.authMethod && !hasClient);
}

export function isApiKeyCredential(credential: KiroCredential): boolean {
  return typeof credential.accessToken === 'string' && credential.accessToken.startsWith('ksk_');
}

/** 把用户粘贴的凭据整理成 AIClient2API 能直接读取的形态，并做必要字段检查 */
export function normalizeCredential(input: unknown): KiroCredential {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw badRequest('凭据必须是一个 JSON 对象');
  }
  const credential: KiroCredential = {};
  for (const [rawKey, rawValue] of Object.entries(input as Record<string, unknown>)) {
    const key = KEY_ALIASES[rawKey] ?? rawKey;
    if (rawValue === undefined || rawValue === null) continue;
    credential[key] = typeof rawValue === 'string' ? rawValue.trim() : rawValue;
  }
  for (const key of ['accessToken', 'refreshToken', 'clientId', 'clientSecret']) {
    if (credential[key] !== undefined && typeof credential[key] !== 'string') {
      throw badRequest(`凭据字段 ${key} 必须是字符串`);
    }
    if (credential[key] === '') delete credential[key];
  }
  if (!credential.refreshToken && !credential.accessToken) {
    throw badRequest('凭据中至少需要 refreshToken 或 accessToken');
  }
  for (const key of ['region', 'idcRegion']) {
    const value = credential[key];
    if (value !== undefined && (typeof value !== 'string' || !REGION_PATTERN.test(value))) {
      throw badRequest(`凭据字段 ${key} 不是合法的区域代码`);
    }
  }
  if (isApiKeyCredential(credential)) {
    credential.authMethod = credential.authMethod ?? 'api-key';
    return credential;
  }
  if (!credential.refreshToken) {
    throw badRequest('凭据缺少 refreshToken，访问令牌过期后将无法续期');
  }
  if (!credential.authMethod) {
    credential.authMethod = credential.clientId && credential.clientSecret ? 'builder-id' : 'social';
  }
  if (!isSocial(credential) && !(credential.clientId && credential.clientSecret)) {
    throw badRequest('Builder ID / IAM Identity Center 凭据必须同时包含 clientId 和 clientSecret');
  }
  return credential;
}

export interface CredentialSummary {
  authMethod: string;
  region?: string;
  tokenExpiresAt?: string;
  /** 刷新令牌的指纹，用于发现重复导入 */
  tokenFp: string;
}

export function summarizeCredential(credential: KiroCredential): CredentialSummary {
  let tokenExpiresAt: string | undefined;
  const raw = credential.expiresAt as unknown;
  if (typeof raw === 'string' && !Number.isNaN(Date.parse(raw))) {
    tokenExpiresAt = new Date(Date.parse(raw)).toISOString();
  } else if (typeof raw === 'number' && Number.isFinite(raw)) {
    tokenExpiresAt = new Date(raw < 1e11 ? raw * 1000 : raw).toISOString();
  }
  return {
    authMethod: credential.authMethod ?? (isSocial(credential) ? 'social' : 'builder-id'),
    region: credential.region ?? credential.idcRegion,
    tokenExpiresAt,
    tokenFp: sha256Hex(String(credential.refreshToken ?? credential.accessToken ?? '')).slice(0, 32),
  };
}

async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ ok: boolean; status: number; data: Record<string, unknown>; text: string }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  let data: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object') data = parsed as Record<string, unknown>;
  } catch {
    // 非 JSON 响应，保留原文用于报错
  }
  return { ok: response.ok, status: response.status, data, text };
}

function expiresAtFrom(expiresIn: unknown): string {
  const seconds = Number(expiresIn) || 3600;
  return new Date(Date.now() + seconds * 1000).toISOString();
}

/**
 * 用刷新令牌换一次新令牌，返回更新后的凭据。
 * 注意：刷新令牌可能随之轮换，调用方必须保存返回值。
 */
export async function refreshCredential(credential: KiroCredential): Promise<KiroCredential> {
  if (isApiKeyCredential(credential)) return credential;
  if (!credential.refreshToken) throw badRequest('凭据缺少 refreshToken');
  if (isSocial(credential)) {
    const region = credential.region ?? 'us-east-1';
    const result = await postJson(SOCIAL_REFRESH_URL.replace('{{region}}', region), {
      refreshToken: credential.refreshToken,
    });
    if (!result.ok || typeof result.data.accessToken !== 'string') {
      throw new ApiError(400, 'KIRO_REFRESH_FAILED', `令牌刷新失败（HTTP ${result.status}）：${result.text.slice(0, 200)}`);
    }
    return {
      ...credential,
      accessToken: result.data.accessToken,
      refreshToken: (result.data.refreshToken as string) || credential.refreshToken,
      ...(result.data.profileArn ? { profileArn: String(result.data.profileArn) } : {}),
      expiresAt: expiresAtFrom(result.data.expiresIn),
      authMethod: 'social',
      region,
    };
  }
  const idcRegion = credential.idcRegion ?? credential.region ?? 'us-east-1';
  const result = await postJson(`${OIDC_ENDPOINT.replace('{{region}}', idcRegion)}/token`, {
    refreshToken: credential.refreshToken,
    clientId: credential.clientId,
    clientSecret: credential.clientSecret,
    grantType: 'refresh_token',
  });
  if (!result.ok || typeof result.data.accessToken !== 'string') {
    throw new ApiError(400, 'KIRO_REFRESH_FAILED', `令牌刷新失败（HTTP ${result.status}）：${result.text.slice(0, 200)}`);
  }
  return {
    ...credential,
    accessToken: result.data.accessToken,
    refreshToken: (result.data.refreshToken as string) || credential.refreshToken,
    expiresAt: expiresAtFrom(result.data.expiresIn),
    idcRegion,
  };
}

// ───────────────────────────── 设备码登录 ─────────────────────────────

export interface DeviceAuthorization {
  clientId: string;
  clientSecret: string;
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  intervalSeconds: number;
  expiresAt: string;
  region: string;
  startUrl: string;
}

export async function startDeviceAuthorization(options: { startUrl?: string; region?: string }): Promise<DeviceAuthorization> {
  const region = options.region?.trim() || 'us-east-1';
  if (!REGION_PATTERN.test(region)) throw badRequest('区域代码不正确');
  const startUrl = options.startUrl?.trim() || BUILDER_ID_START_URL;
  if (!/^https:\/\/[^\s]+$/.test(startUrl)) throw badRequest('起始地址必须是 https:// 开头的网址');
  const endpoint = OIDC_ENDPOINT.replace('{{region}}', region);

  const registration = await postJson(
    `${endpoint}/client/register`,
    { clientName: 'Kiro IDE', clientType: 'public', scopes: OIDC_SCOPES },
    { 'user-agent': 'KiroIDE' },
  );
  if (!registration.ok || typeof registration.data.clientId !== 'string') {
    throw new ApiError(502, 'OIDC_REGISTER_FAILED', `注册登录客户端失败（HTTP ${registration.status}）：${registration.text.slice(0, 200)}`);
  }
  const clientId = registration.data.clientId;
  const clientSecret = String(registration.data.clientSecret ?? '');

  const authorization = await postJson(`${endpoint}/device_authorization`, { clientId, clientSecret, startUrl });
  if (!authorization.ok || typeof authorization.data.deviceCode !== 'string') {
    throw new ApiError(502, 'OIDC_DEVICE_AUTH_FAILED', `发起设备授权失败（HTTP ${authorization.status}）：${authorization.text.slice(0, 200)}`);
  }
  const data = authorization.data;
  return {
    clientId,
    clientSecret,
    deviceCode: String(data.deviceCode),
    userCode: String(data.userCode ?? ''),
    verificationUri: String(data.verificationUri ?? ''),
    verificationUriComplete: String(data.verificationUriComplete ?? data.verificationUri ?? ''),
    intervalSeconds: Math.max(Number(data.interval) || 5, 3),
    expiresAt: expiresAtFrom(data.expiresIn ?? 600),
    region,
    startUrl,
  };
}

export type DevicePollResult =
  | { status: 'pending' }
  | { status: 'expired' | 'denied' | 'error'; message: string }
  | { status: 'done'; credential: KiroCredential };

export async function pollDeviceAuthorization(session: {
  clientId: string;
  clientSecret: string;
  deviceCode: string;
  region: string;
  startUrl?: string;
}): Promise<DevicePollResult> {
  const endpoint = OIDC_ENDPOINT.replace('{{region}}', session.region);
  const result = await postJson(
    `${endpoint}/token`,
    {
      clientId: session.clientId,
      clientSecret: session.clientSecret,
      deviceCode: session.deviceCode,
      grantType: 'urn:ietf:params:oauth:grant-type:device_code',
    },
    { 'user-agent': 'KiroIDE' },
  );
  if (result.ok && typeof result.data.accessToken === 'string') {
    const isBuilderId = !session.startUrl || session.startUrl === BUILDER_ID_START_URL;
    const credential: KiroCredential = {
      accessToken: result.data.accessToken,
      refreshToken: String(result.data.refreshToken ?? ''),
      expiresAt: expiresAtFrom(result.data.expiresIn),
      authMethod: isBuilderId ? 'builder-id' : 'IdC',
      clientId: session.clientId,
      clientSecret: session.clientSecret,
      region: session.region,
      idcRegion: session.region,
      ...(isBuilderId ? {} : { startUrl: session.startUrl }),
    };
    return { status: 'done', credential };
  }
  const code = String(result.data.error ?? '');
  if (code === 'authorization_pending' || code === 'slow_down') return { status: 'pending' };
  if (code === 'expired_token') return { status: 'expired', message: '设备码已过期，请重新发起登录' };
  if (code === 'access_denied') return { status: 'denied', message: '授权被拒绝' };
  return {
    status: 'error',
    message: `登录失败（HTTP ${result.status}）：${String(result.data.error_description ?? code ?? result.text).slice(0, 200)}`,
  };
}

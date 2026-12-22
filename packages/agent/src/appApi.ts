import { KIRO_PROVIDER_TYPE } from '@kiro-mgmt/shared';

/**
 * AIClient2API 本机管理接口（http://127.0.0.1:3000/api/*）的客户端。
 * 号池只通过这些接口修改：AIClient2API 的文件锁只在进程内有效，直接改文件会与它的写入冲突。
 */

export interface PoolEntry {
  uuid: string;
  customName?: string;
  KIRO_OAUTH_CREDS_FILE_PATH?: string;
  isHealthy?: boolean;
  isDisabled?: boolean;
  errorCount?: number;
  lastErrorTime?: string | null;
  lastErrorMessage?: string | null;
  lastUsed?: string | null;
  usageCount?: number;
  needsRefresh?: boolean;
  activeRequests?: number;
  /** 不让这个账号处理的模型；选账号时按请求里的模型名逐字比对 */
  notSupportedModels?: string[];
  /** 健康检查使用的模型 */
  checkModelName?: string;
  [key: string]: unknown;
}

export interface UsageInstance {
  uuid: string;
  configFilePath?: string;
  success: boolean;
  error?: string | null;
  usage?: {
    summary?: { usedPercent?: number; resetAt?: string | null; plan?: string; totalUsed?: number; totalLimit?: number };
    user?: { email?: string };
    items?: Array<{ label?: string; used?: number; limit?: number; percent?: number; resetAt?: string | null; isExpired?: boolean }>;
  } | null;
}

export class LoginRejectedError extends Error {}

const TOKEN_LIFETIME_MS = 45 * 60_000;
const MIN_LOGIN_INTERVAL_MS = 6_000;
const HEALTH_CACHE_MS = 2_000;

export class AppApi {
  private token?: { value: string; obtainedAt: number };
  private lastLoginAttempt = 0;
  private lastHealth?: { ok: boolean; at: number };

  constructor(
    private readonly baseUrl: string,
    private readonly getPassword: () => string,
  ) {}

  /** 容器重建后旧令牌随之失效 */
  resetToken(): void {
    this.token = undefined;
    this.lastHealth = undefined;
  }

  /** 健康检查；短时间内的重复调用复用结果，避免每轮同步在服务日志里留下多条记录 */
  async health(): Promise<boolean> {
    if (this.lastHealth && Date.now() - this.lastHealth.at < HEALTH_CACHE_MS) return this.lastHealth.ok;
    let ok = false;
    try {
      const response = await fetch(`${this.baseUrl}/health`, { signal: AbortSignal.timeout(3000) });
      ok = response.ok;
    } catch {
      ok = false;
    }
    this.lastHealth = { ok, at: Date.now() };
    return ok;
  }

  private async login(): Promise<string> {
    const wait = this.lastLoginAttempt + MIN_LOGIN_INTERVAL_MS - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    this.lastLoginAttempt = Date.now();
    const response = await fetch(`${this.baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: this.getPassword() }),
      signal: AbortSignal.timeout(10_000),
    });
    const data = (await response.json().catch(() => ({}))) as { success?: boolean; token?: string; message?: string };
    if (response.status === 401) throw new LoginRejectedError(data.message ?? 'incorrect password');
    if (!response.ok || !data.token) {
      throw new Error(`management login failed: HTTP ${response.status} ${data.message ?? ''}`.trim());
    }
    this.token = { value: data.token, obtainedAt: Date.now() };
    return data.token;
  }

  private async getToken(): Promise<string> {
    if (this.token && Date.now() - this.token.obtainedAt < TOKEN_LIFETIME_MS) return this.token.value;
    return this.login();
  }

  /** 确认管理接口可用（能登录） */
  async ensureReady(): Promise<void> {
    await this.getToken();
  }

  private async request<T>(method: string, path: string, body?: unknown, timeoutMs = 20_000): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.getToken();
      const response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status === 401 && attempt === 0) {
        this.token = undefined;
        continue;
      }
      const text = await response.text();
      let data: unknown;
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        data = { raw: text };
      }
      if (!response.ok) {
        const message = (data as { error?: { message?: string } }).error?.message ?? text.slice(0, 200);
        throw new Error(`${method} ${path} failed: HTTP ${response.status} ${message}`);
      }
      return data as T;
    }
    throw new Error(`${method} ${path} failed: unauthorized`);
  }

  async listProviders(): Promise<Record<string, PoolEntry[]>> {
    const data = await this.request<{ providers?: Record<string, PoolEntry[]> }>('GET', '/api/providers');
    return data.providers ?? {};
  }

  async addProvider(config: Record<string, unknown>): Promise<void> {
    await this.request('POST', '/api/providers', { providerType: KIRO_PROVIDER_TYPE, providerConfig: config });
  }

  async updateProvider(uuid: string, config: Record<string, unknown>): Promise<void> {
    await this.request('PUT', `/api/providers/${KIRO_PROVIDER_TYPE}/${uuid}`, { providerConfig: config });
  }

  async deleteProvider(uuid: string): Promise<void> {
    await this.request('DELETE', `/api/providers/${KIRO_PROVIDER_TYPE}/${uuid}`);
  }

  async setProviderEnabled(uuid: string, enabled: boolean): Promise<void> {
    await this.request('POST', `/api/providers/${KIRO_PROVIDER_TYPE}/${uuid}/${enabled ? 'enable' : 'disable'}`);
  }

  /** 用号池条目当前的检查模型发一次最小请求；modelName 是实际用的模型 */
  async healthCheck(uuid: string): Promise<{ healthy: boolean; message?: string; modelName?: string }> {
    const data = await this.request<{ healthy?: boolean; message?: string; modelName?: string | null }>(
      'POST',
      `/api/providers/${KIRO_PROVIDER_TYPE}/${uuid}/health-check`,
      undefined,
      90_000,
    );
    return { healthy: data.healthy === true, message: data.message, modelName: data.modelName ?? undefined };
  }

  async reloadConfig(): Promise<void> {
    await this.request('POST', '/api/reload-config', undefined, 30_000);
  }

  async usage(): Promise<UsageInstance[]> {
    const data = await this.request<{ instances?: UsageInstance[] }>(
      'GET',
      `/api/usage/${KIRO_PROVIDER_TYPE}?refresh=true`,
      undefined,
      5 * 60_000,
    );
    return data.instances ?? [];
  }

  /** 当前镜像提供的 Kiro 模型名（含带日期后缀的别名） */
  async kiroModels(): Promise<string[]> {
    const data = await this.request<{ models?: unknown }>('GET', `/api/provider-models/${KIRO_PROVIDER_TYPE}`);
    return Array.isArray(data.models) ? data.models.filter((model): model is string => typeof model === 'string') : [];
  }

  async appVersion(): Promise<string | undefined> {
    const data = await this.request<{ appVersion?: string }>('GET', '/api/system');
    return data.appVersion;
  }
}

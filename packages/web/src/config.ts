import { createContext, useContext } from 'react';

/** 部署时写入站点根目录 /config.json 的运行时配置 */
export interface RuntimeConfig {
  apiUrl: string;
  region: string;
  userPoolId: string;
  userPoolClientId: string;
  /** 统一出口地址（CloudFront）；缺省时以接口返回的为准 */
  entryUrl: string;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

function readString(source: Record<string, unknown>, key: string): string {
  const value = source[key];
  return typeof value === 'string' ? value.trim() : '';
}

function trimSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

export async function loadConfig(): Promise<RuntimeConfig> {
  let response: Response;
  try {
    response = await fetch('/config.json', { cache: 'no-store' });
  } catch (err) {
    throw new ConfigError(`无法请求 /config.json：${err instanceof Error ? err.message : String(err)}`);
  }
  if (!response.ok) {
    throw new ConfigError(`/config.json 返回 HTTP ${response.status}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(await response.text());
  } catch {
    // 站点开启了 SPA 回退时，文件不存在会返回 index.html
    throw new ConfigError('/config.json 不是有效的 JSON，站点可能尚未写入运行时配置');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new ConfigError('/config.json 的内容必须是一个 JSON 对象');
  }
  const source = raw as Record<string, unknown>;
  const apiUrl = trimSlash(readString(source, 'apiUrl'));
  const userPoolId = readString(source, 'userPoolId');
  const userPoolClientId = readString(source, 'userPoolClientId');
  const missing = [
    ['apiUrl', apiUrl],
    ['userPoolId', userPoolId],
    ['userPoolClientId', userPoolClientId],
  ]
    .filter(([, value]) => !value)
    .map(([key]) => key);
  if (missing.length > 0) {
    throw new ConfigError(`/config.json 缺少必填项：${missing.join('、')}`);
  }
  if (!/^https?:\/\//.test(apiUrl)) {
    throw new ConfigError('/config.json 的 apiUrl 必须是以 http(s):// 开头的地址');
  }
  if (!userPoolId.includes('_')) {
    throw new ConfigError('/config.json 的 userPoolId 格式不正确（应形如 us-east-1_xxxx）');
  }
  return {
    apiUrl,
    userPoolId,
    userPoolClientId,
    region: readString(source, 'region') || userPoolId.split('_')[0]!,
    entryUrl: trimSlash(readString(source, 'entryUrl')),
  };
}

const ConfigContext = createContext<RuntimeConfig | null>(null);

export const ConfigProvider = ConfigContext.Provider;

export function useConfig(): RuntimeConfig {
  const config = useContext(ConfigContext);
  if (!config) throw new Error('RuntimeConfig is not available');
  return config;
}

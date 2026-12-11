import { createHash, createHmac } from 'node:crypto';

/**
 * 实例元数据（IMDSv2）与 SigV4 签名。
 * 代理不依赖 AWS SDK：只需要实例 ID、实例角色的临时凭证，以及对 API Gateway 请求签名。
 */

const IMDS = 'http://169.254.169.254';

interface RoleCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  expiresAt: number;
}

let imdsToken: { value: string; expiresAt: number } | undefined;
let cachedCredentials: RoleCredentials | undefined;
let cachedInstanceId: string | undefined;

async function imdsGet(path: string): Promise<string> {
  if (!imdsToken || imdsToken.expiresAt < Date.now()) {
    const response = await fetch(`${IMDS}/latest/api/token`, {
      method: 'PUT',
      headers: { 'x-aws-ec2-metadata-token-ttl-seconds': '21600' },
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) throw new Error(`IMDS token request failed: HTTP ${response.status}`);
    imdsToken = { value: await response.text(), expiresAt: Date.now() + 5 * 3600_000 };
  }
  const response = await fetch(`${IMDS}${path}`, {
    headers: { 'x-aws-ec2-metadata-token': imdsToken.value },
    signal: AbortSignal.timeout(3000),
  });
  if (response.status === 401) {
    imdsToken = undefined;
    throw new Error('IMDS token rejected');
  }
  if (!response.ok) throw new Error(`IMDS ${path} failed: HTTP ${response.status}`);
  return response.text();
}

export async function getInstanceId(): Promise<string> {
  if (!cachedInstanceId) cachedInstanceId = (await imdsGet('/latest/meta-data/instance-id')).trim();
  return cachedInstanceId;
}

async function getRoleCredentials(): Promise<RoleCredentials> {
  if (cachedCredentials && cachedCredentials.expiresAt - Date.now() > 5 * 60_000) return cachedCredentials;
  const role = (await imdsGet('/latest/meta-data/iam/security-credentials/')).trim().split('\n')[0];
  if (!role) throw new Error('No instance role attached');
  const raw = JSON.parse(await imdsGet(`/latest/meta-data/iam/security-credentials/${role}`)) as {
    AccessKeyId: string;
    SecretAccessKey: string;
    Token: string;
    Expiration: string;
  };
  cachedCredentials = {
    accessKeyId: raw.AccessKeyId,
    secretAccessKey: raw.SecretAccessKey,
    sessionToken: raw.Token,
    expiresAt: Date.parse(raw.Expiration),
  };
  return cachedCredentials;
}

const sha256 = (data: string) => createHash('sha256').update(data, 'utf8').digest('hex');
const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data, 'utf8').digest();

function encodePath(pathname: string): string {
  return pathname
    .split('/')
    .map((segment) => encodeURIComponent(decodeURIComponent(segment)).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`))
    .join('/');
}

export interface SignedRequest {
  url: string;
  headers: Record<string, string>;
}

/** 为发往 API Gateway（execute-api）的 JSON POST 请求生成 SigV4 签名头 */
export function signRequest(
  url: string,
  body: string,
  region: string,
  credentials: { accessKeyId: string; secretAccessKey: string; sessionToken?: string },
  now: Date = new Date(),
): SignedRequest {
  const target = new URL(url);
  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const dateStamp = amzDate.slice(0, 8);
  const service = 'execute-api';
  const payloadHash = sha256(body);

  const headers: Record<string, string> = {
    'content-type': 'application/json',
    host: target.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  if (credentials.sessionToken) headers['x-amz-security-token'] = credentials.sessionToken;

  const signedHeaderNames = Object.keys(headers).sort();
  const canonicalHeaders = signedHeaderNames.map((name) => `${name}:${headers[name]!.trim()}\n`).join('');
  const signedHeaders = signedHeaderNames.join(';');
  const canonicalQuery = [...target.searchParams.entries()]
    .map(([key, value]) => [encodeURIComponent(key), encodeURIComponent(value)] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join('&');
  const canonicalRequest = [
    'POST',
    encodePath(target.pathname),
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonicalRequest)].join('\n');
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${credentials.secretAccessKey}`, dateStamp), region), service), 'aws4_request');
  const signature = createHmac('sha256', signingKey).update(stringToSign, 'utf8').digest('hex');

  const { host: _host, ...sendHeaders } = headers;
  return {
    url,
    headers: {
      ...sendHeaders,
      authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
  };
}

/** 以实例角色身份调用控制面接口 */
export async function signedPost<T>(url: string, payload: unknown, region: string, timeoutMs = 30_000): Promise<T> {
  const body = JSON.stringify(payload);
  const signed = signRequest(url, body, region, await getRoleCredentials());
  const response = await fetch(signed.url, {
    method: 'POST',
    headers: signed.headers,
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  if (response.status === 403) cachedCredentials = undefined;
  if (!response.ok) throw new Error(`Control plane returned HTTP ${response.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text) as T;
}

/** 本地联调用：不签名，直接 POST */
export async function plainPost<T>(url: string, payload: unknown, timeoutMs = 30_000): Promise<T> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`Control plane returned HTTP ${response.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text) as T;
}

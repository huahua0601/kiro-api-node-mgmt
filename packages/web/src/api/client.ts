import type {
  AccountView,
  AccountsActionRequest,
  ApiErrorBody,
  CreateNodeRequest,
  DeviceLoginPollResponse,
  DeviceLoginSession,
  EventRecord,
  ImageBuild,
  ImageBuildDetail,
  ImageBuildsResponse,
  ImageRef,
  ImagesResponse,
  ImportAccountResult,
  ImportAccountsRequest,
  InstanceTypeInfo,
  KiroCredential,
  LogLine,
  MoveAccountRequest,
  NodeActionRequest,
  NodeView,
  Overview,
  Rollout,
  RotateApiKeyRequest,
  SetAccountModelsRequest,
  SettingsView,
  StartDeviceLoginRequest,
  StartImageBuildRequest,
  StartRolloutRequest,
  UpdateAccountRequest,
  UpdateNodeRequest,
  UpdateSettingsRequest,
} from '@kiro-mgmt/shared';

/** 管理接口返回的错误；status 为 0 表示请求未到达服务端 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export interface ApiSetup {
  /** `${apiUrl}/admin` */
  baseUrl: string;
  /** 返回当前有效的 Cognito ID 令牌（必要时先刷新）；没有会话时返回 null */
  getToken: () => Promise<string | null>;
  /** 没有会话或服务端返回 401 时调用 */
  onUnauthorized: () => void;
}

let setup: ApiSetup | null = null;

export function configureApi(value: ApiSetup): void {
  setup = value;
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
type QueryParams = Record<string, string | number | undefined>;

interface RequestOptions {
  query?: QueryParams;
  body?: unknown;
  signal?: AbortSignal;
}

function buildUrl(baseUrl: string, path: string, query?: QueryParams): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === undefined || value === '') continue;
    params.set(key, String(value));
  }
  const search = params.toString();
  return `${baseUrl}${path}${search ? `?${search}` : ''}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isApiErrorBody(value: unknown): value is ApiErrorBody {
  return (
    isRecord(value) &&
    isRecord(value.error) &&
    typeof value.error.code === 'string' &&
    typeof value.error.message === 'string'
  );
}

function toApiError(status: number, payload: unknown): ApiError {
  if (isApiErrorBody(payload)) {
    return new ApiError(status, payload.error.code, payload.error.message || `请求失败（HTTP ${status}）`);
  }
  // API Gateway 自身返回的错误（例如令牌校验失败）形如 { "message": "Unauthorized" }
  const gatewayMessage = isRecord(payload) && typeof payload.message === 'string' ? payload.message : '';
  return new ApiError(
    status,
    `http_${status}`,
    gatewayMessage ? `请求失败（HTTP ${status}）：${gatewayMessage}` : `请求失败（HTTP ${status}）`,
  );
}

async function request<T>(method: Method, path: string, options: RequestOptions = {}): Promise<T> {
  if (!setup) throw new Error('接口客户端尚未初始化');
  const { baseUrl, getToken, onUnauthorized } = setup;

  let token: string | null;
  try {
    token = await getToken();
  } catch (err) {
    throw new ApiError(0, 'session_error', `无法刷新登录状态：${err instanceof Error ? err.message : String(err)}`);
  }
  if (!token) {
    onUnauthorized();
    throw new ApiError(401, 'unauthorized', '登录已过期，请重新登录');
  }

  const hasBody = options.body !== undefined;
  let response: Response;
  try {
    response = await fetch(buildUrl(baseUrl, path, options.query), {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
      },
      body: hasBody ? JSON.stringify(options.body) : undefined,
      signal: options.signal,
    });
  } catch (err) {
    // 查询被取消（组件卸载、重新拉取）时原样抛出，由 React Query 处理
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new ApiError(0, 'network_error', '网络错误，无法连接管理接口');
  }

  const text = await response.text();
  let payload: unknown;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = undefined;
    }
  }
  if (!response.ok) {
    if (response.status === 401) onUnauthorized();
    throw toApiError(response.status, payload);
  }
  if (text && payload === undefined) {
    throw new ApiError(response.status, 'invalid_response', '管理接口返回了无法解析的内容');
  }
  return payload as T;
}

const id = encodeURIComponent;

export interface NodeDetail {
  node: NodeView;
  accounts: AccountView[];
  events: EventRecord[];
}

export interface LogQuery {
  minutes: number;
  limit: number;
  filter?: string;
  /** 是否包含健康检查请求的日志行（每分钟约 20 行）；接口默认隐藏 */
  healthChecks?: boolean;
}

export interface EventQuery {
  limit: number;
  nodeId?: string;
  accountId?: string;
}

export type RolloutAction = 'pause' | 'resume' | 'cancel';

export interface InstanceTypesResponse {
  types: InstanceTypeInfo[];
  defaultType: string;
}

export interface AccountsActionResult {
  affected: number;
  message?: string;
}

/** 管理接口（均在 /admin 下），请求与响应类型来自 @kiro-mgmt/shared */
export const api = {
  getOverview: (signal?: AbortSignal) => request<Overview>('GET', '/overview', { signal }),

  listNodes: (signal?: AbortSignal) => request<{ nodes: NodeView[] }>('GET', '/nodes', { signal }),
  createNodes: (body: CreateNodeRequest) => request<{ nodes: NodeView[] }>('POST', '/nodes', { body }),
  getNode: (nodeId: string, signal?: AbortSignal) => request<NodeDetail>('GET', `/nodes/${id(nodeId)}`, { signal }),
  updateNode: (nodeId: string, body: UpdateNodeRequest) =>
    request<{ node: NodeView }>('PATCH', `/nodes/${id(nodeId)}`, { body }),
  nodeAction: (nodeId: string, body: NodeActionRequest) =>
    request<{ node: NodeView }>('POST', `/nodes/${id(nodeId)}/actions`, { body }),
  getNodeLogs: (nodeId: string, query: LogQuery, signal?: AbortSignal) =>
    request<{ lines: LogLine[] }>('GET', `/nodes/${id(nodeId)}/logs`, {
      query: {
        minutes: query.minutes,
        limit: query.limit,
        filter: query.filter,
        healthChecks: query.healthChecks ? 1 : undefined,
      },
      signal,
    }),
  listInstanceTypes: (signal?: AbortSignal) => request<InstanceTypesResponse>('GET', '/instance-types', { signal }),

  listAccounts: (signal?: AbortSignal) => request<{ accounts: AccountView[] }>('GET', '/accounts', { signal }),
  importAccounts: (body: ImportAccountsRequest) =>
    request<{ results: ImportAccountResult[] }>('POST', '/accounts/import', { body }),
  startDeviceLogin: (body: StartDeviceLoginRequest) =>
    request<DeviceLoginSession>('POST', '/accounts/device-login', { body }),
  pollDeviceLogin: (sessionId: string, signal?: AbortSignal) =>
    request<DeviceLoginPollResponse>('POST', `/accounts/device-login/${id(sessionId)}/poll`, { signal }),
  updateAccount: (accountId: string, body: UpdateAccountRequest) =>
    request<{ account: AccountView }>('PATCH', `/accounts/${id(accountId)}`, { body }),
  moveAccount: (accountId: string, body: MoveAccountRequest) =>
    request<{ account: AccountView }>('POST', `/accounts/${id(accountId)}/move`, { body }),
  /** 敏感：仅在用户明确确认后调用 */
  getCredential: (accountId: string) =>
    request<{ credential: KiroCredential }>('GET', `/accounts/${id(accountId)}/credential`),
  replaceCredential: (accountId: string, credential: KiroCredential) =>
    request<{ account: AccountView }>('PUT', `/accounts/${id(accountId)}/credential`, { body: { credential } }),
  deleteAccount: (accountId: string) => request<{ ok: true }>('DELETE', `/accounts/${id(accountId)}`),
  accountsAction: (body: AccountsActionRequest) =>
    request<AccountsActionResult>('POST', '/accounts/actions', { body }),
  setAccountModels: (body: SetAccountModelsRequest) =>
    request<{ affected: number }>('POST', '/accounts/models', { body }),

  listImages: (signal?: AbortSignal) => request<ImagesResponse>('GET', '/images', { signal }),
  setDefaultImage: (image: ImageRef) =>
    request<{ defaultImage: ImageRef }>('POST', '/images/default', { body: { image } }),
  deleteImage: (image: ImageRef) => request<{ deleted: ImageRef }>('POST', '/images/delete', { body: { image } }),

  listImageBuilds: (signal?: AbortSignal) => request<ImageBuildsResponse>('GET', '/image-builds', { signal }),
  startImageBuild: (body: StartImageBuildRequest) => request<{ build: ImageBuild }>('POST', '/image-builds', { body }),
  getImageBuild: (buildId: string, signal?: AbortSignal) =>
    request<ImageBuildDetail>('GET', `/image-builds/${id(buildId)}`, { signal }),
  cancelImageBuild: (buildId: string) => request<{ build: ImageBuild }>('POST', `/image-builds/${id(buildId)}/cancel`),

  getRollout: (signal?: AbortSignal) => request<{ rollout: Rollout | null }>('GET', '/rollout', { signal }),
  startRollout: (body: StartRolloutRequest) => request<{ rollout: Rollout }>('POST', '/rollout', { body }),
  rolloutAction: (action: RolloutAction) =>
    request<{ rollout: Rollout | null }>('POST', '/rollout/actions', { body: { action } }),

  getSettings: (signal?: AbortSignal) => request<{ settings: SettingsView }>('GET', '/settings', { signal }),
  updateSettings: (body: UpdateSettingsRequest) => request<{ settings: SettingsView }>('PUT', '/settings', { body }),
  rotateApiKey: (body: RotateApiKeyRequest) =>
    request<{ settings: SettingsView }>('POST', '/settings/rotate-api-key', { body }),

  listEvents: (query: EventQuery, signal?: AbortSignal) =>
    request<{ events: EventRecord[] }>('GET', '/events', {
      query: { limit: query.limit, nodeId: query.nodeId, accountId: query.accountId },
      signal,
    }),
};

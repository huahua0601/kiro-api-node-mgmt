import type {
  AccountView,
  AccountsActionRequest,
  CreateNodeRequest,
  ImageRef,
  ImportAccountsRequest,
  KiroCredential,
  MoveAccountRequest,
  NodeActionRequest,
  NodeView,
  Overview,
  RotateApiKeyRequest,
  SetAccountModelsRequest,
  SettingsView,
  StartImageBuildRequest,
  StartRolloutRequest,
  UpdateAccountRequest,
  UpdateNodeRequest,
  UpdateSettingsRequest,
} from '@kiro-mgmt/shared';
import { keepPreviousData, useMutation, useQuery, type QueryClient } from '@tanstack/react-query';
import { toast } from '../lib/feedback';
import { ApiError, api, type EventQuery, type LogQuery, type NodeDetail, type RolloutAction } from './client';

/** 节点每 30 秒上报一次，界面每 5 秒拉取（标签页不可见时自动暂停） */
export const POLL_INTERVAL_MS = 5000;

export const queryKeys = {
  overview: ['overview'] as const,
  nodes: ['nodes'] as const,
  node: (nodeId: string) => ['node', nodeId] as const,
  // query 整体进入键：时间范围、过滤词、是否显示健康检查请求任一变化都会重新拉取
  nodeLogs: (nodeId: string, query: LogQuery) => ['node-logs', nodeId, query] as const,
  instanceTypes: ['instance-types'] as const,
  accounts: ['accounts'] as const,
  images: ['images'] as const,
  imageBuilds: ['image-builds'] as const,
  imageBuild: (buildId: string) => ['image-build', buildId] as const,
  rollout: ['rollout'] as const,
  settings: ['settings'] as const,
  events: (query: EventQuery) => ['events', query] as const,
};

/** 不随节点上报变化的查询：变更后无需重新拉取 */
const STATIC_QUERIES = new Set<unknown>(['instance-types', 'node-logs']);

export function refreshLiveQueries(client: QueryClient): Promise<void> {
  return client.invalidateQueries({ predicate: (query) => !STATIC_QUERIES.has(query.queryKey[0]) });
}

interface LiveOptions {
  /** 设为 false 时只在挂载、窗口聚焦时拉取（用于名称对照等辅助数据） */
  poll?: boolean;
}

function live({ poll = true }: LiveOptions) {
  return { refetchInterval: poll ? POLL_INTERVAL_MS : false, staleTime: poll ? 0 : 30_000 } as const;
}

const selectNodes = (data: { nodes: NodeView[] }) => data.nodes;
const selectAccounts = (data: { accounts: AccountView[] }) => data.accounts;
const selectSettings = (data: { settings: SettingsView }) => data.settings;

// ───────────────────────────── 查询 ─────────────────────────────

export function useOverview() {
  return useQuery({
    queryKey: queryKeys.overview,
    queryFn: ({ signal }) => api.getOverview(signal),
    refetchInterval: POLL_INTERVAL_MS,
  });
}

export function useNodes(options: LiveOptions = {}) {
  return useQuery({
    queryKey: queryKeys.nodes,
    queryFn: ({ signal }) => api.listNodes(signal),
    select: selectNodes,
    ...live(options),
  });
}

export function useNode(nodeId: string) {
  return useQuery({
    queryKey: queryKeys.node(nodeId),
    queryFn: ({ signal }) => api.getNode(nodeId, signal),
    enabled: nodeId !== '',
    // 节点不存在（已终止并清理）时不再轮询
    refetchInterval: (query) => {
      const { error } = query.state;
      return error instanceof ApiError && error.status === 404 ? false : POLL_INTERVAL_MS;
    },
  });
}

export function useNodeLogs(nodeId: string, query: LogQuery, options: { enabled: boolean; auto: boolean }) {
  return useQuery({
    queryKey: queryKeys.nodeLogs(nodeId, query),
    queryFn: ({ signal }) => api.getNodeLogs(nodeId, query, signal),
    enabled: options.enabled && nodeId !== '',
    refetchInterval: options.auto ? POLL_INTERVAL_MS : false,
    placeholderData: keepPreviousData,
  });
}

export function useInstanceTypes() {
  return useQuery({
    queryKey: queryKeys.instanceTypes,
    queryFn: ({ signal }) => api.listInstanceTypes(signal),
    staleTime: 10 * 60_000,
  });
}

export function useAccounts(options: LiveOptions = {}) {
  return useQuery({
    queryKey: queryKeys.accounts,
    queryFn: ({ signal }) => api.listAccounts(signal),
    select: selectAccounts,
    ...live(options),
  });
}

export function useImages() {
  return useQuery({
    queryKey: queryKeys.images,
    queryFn: ({ signal }) => api.listImages(signal),
    // 镜像列表来自 ECR，变化很少
    refetchInterval: 30_000,
  });
}

export function useImageBuilds() {
  return useQuery({
    queryKey: queryKeys.imageBuilds,
    queryFn: ({ signal }) => api.listImageBuilds(signal),
    // 有构建在进行时勤查，平时偶尔查一次
    refetchInterval: (query) =>
      query.state.data?.builds.some((build) => build.status === 'running') ? POLL_INTERVAL_MS : 60_000,
  });
}

/** 单次构建及其日志；构建进行期间持续刷新 */
export function useImageBuild(buildId: string) {
  return useQuery({
    queryKey: queryKeys.imageBuild(buildId),
    queryFn: ({ signal }) => api.getImageBuild(buildId, signal),
    refetchInterval: (query) => (query.state.data?.build.status === 'running' ? POLL_INTERVAL_MS : false),
  });
}

export function useRollout() {
  return useQuery({
    queryKey: queryKeys.rollout,
    queryFn: ({ signal }) => api.getRollout(signal),
    refetchInterval: POLL_INTERVAL_MS,
  });
}

export function useSettings() {
  return useQuery({
    queryKey: queryKeys.settings,
    queryFn: ({ signal }) => api.getSettings(signal),
    select: selectSettings,
    // 有待生效的 API Key 时轮询，切换后界面自动更新
    refetchInterval: (query) => (query.state.data?.settings.nextApiKeyAt ? POLL_INTERVAL_MS : false),
  });
}

export function useEvents(query: EventQuery) {
  return useQuery({
    queryKey: queryKeys.events(query),
    queryFn: ({ signal }) => api.listEvents(query, signal),
    refetchInterval: POLL_INTERVAL_MS,
    placeholderData: keepPreviousData,
  });
}

// ───────────────────────────── 变更 ─────────────────────────────

function applyNode(client: QueryClient, node: NodeView): void {
  client.setQueryData<{ nodes: NodeView[] }>(
    queryKeys.nodes,
    (old) => old && { nodes: old.nodes.map((item) => (item.nodeId === node.nodeId ? node : item)) },
  );
  client.setQueryData<NodeDetail>(queryKeys.node(node.nodeId), (old) => old && { ...old, node });
}

function applyAccount(client: QueryClient, account: AccountView): void {
  client.setQueryData<{ accounts: AccountView[] }>(
    queryKeys.accounts,
    (old) =>
      old && { accounts: old.accounts.map((item) => (item.accountId === account.accountId ? account : item)) },
  );
}

/** 写入最新设置，并让概览里的“API Key 待生效时间”立即与之一致（安排或取消轮换后不必等下一次轮询） */
function applySettings(client: QueryClient, data: { settings: SettingsView }): void {
  client.setQueryData(queryKeys.settings, data);
  client.setQueryData<Overview>(
    queryKeys.overview,
    (old) => old && { ...old, apiKeySwitchAt: data.settings.nextApiKeyAt },
  );
}

interface Notice {
  level: 'success' | 'warning';
  text: string;
}

interface MutationConfig<TData, TVars> {
  fn: (vars: TVars) => Promise<TData>;
  /** 完成后的提示：字符串按成功提示显示；返回空值则不提示 */
  success?: string | ((data: TData, vars: TVars) => string | Notice | null | undefined);
  /** 把响应中的最新对象写入缓存，界面立即更新 */
  apply?: (client: QueryClient, data: TData, vars: TVars) => void;
}

/**
 * 统一的变更封装：成功后提示并立刻重新拉取实时数据。
 * 失败提示由 QueryClient 的全局 onError 负责（见 queryClient.ts）。
 */
function useApiMutation<TData, TVars = void>(config: MutationConfig<TData, TVars>) {
  return useMutation({
    mutationFn: (vars: TVars) => config.fn(vars),
    onSuccess: (data, vars, _onMutateResult, context) => {
      config.apply?.(context.client, data, vars);
      const notice = typeof config.success === 'function' ? config.success(data, vars) : config.success;
      if (typeof notice === 'string') toast().success(notice);
      else if (notice) toast()[notice.level](notice.text);
    },
    onSettled: (_data, _error, _vars, _onMutateResult, context) => {
      void refreshLiveQueries(context.client);
    },
  });
}

export function useCreateNodes() {
  return useApiMutation({
    fn: (body: CreateNodeRequest) => api.createNodes(body),
    success: (data) => `已开始创建 ${data.nodes.length} 个节点`,
  });
}

export function useUpdateNode() {
  return useApiMutation({
    fn: ({ nodeId, body }: { nodeId: string; body: UpdateNodeRequest }) => api.updateNode(nodeId, body),
    apply: (client, data) => applyNode(client, data.node),
    success: (_data, { body }) => {
      if (body.drained === true) return '已从统一出口摘除';
      if (body.drained === false) return '已恢复接入统一出口';
      if (body.logLevel !== undefined) return '日志等级已保存，节点下次同步时生效';
      return '已保存';
    },
  });
}

const NODE_ACTION_DONE: Record<NodeActionRequest['action'], string> = {
  start: '已开始启动节点',
  stop: '已开始停止节点',
  reboot: '已开始重启节点',
  resize: '已开始变更规格',
  upgrade: '已开始升级镜像',
  terminate: '已开始终止节点',
  'cancel-op': '已取消当前操作',
  'restart-container': '已下发重启容器指令',
  'refresh-usage': '已请求刷新用量',
};

export function useNodeAction() {
  return useApiMutation({
    fn: ({ nodeId, body }: { nodeId: string; body: NodeActionRequest }) => api.nodeAction(nodeId, body),
    apply: (client, data) => applyNode(client, data.node),
    success: (_data, { body }) => NODE_ACTION_DONE[body.action],
  });
}

export function useImportAccounts() {
  // 结果逐条展示在导入对话框里，不做统一提示
  return useApiMutation({ fn: (body: ImportAccountsRequest) => api.importAccounts(body) });
}

export function useUpdateAccount() {
  return useApiMutation({
    fn: ({ accountId, body }: { accountId: string; body: UpdateAccountRequest }) =>
      api.updateAccount(accountId, body),
    apply: (client, data) => applyAccount(client, data.account),
    success: (_data, { body }) => {
      if (body.enabled === true) return '账号已启用';
      if (body.enabled === false) return '账号已停用';
      return '已保存';
    },
  });
}

export function useMoveAccount() {
  return useApiMutation({
    fn: ({ accountId, body }: { accountId: string; body: MoveAccountRequest }) => api.moveAccount(accountId, body),
    apply: (client, data) => applyAccount(client, data.account),
    success: (_data, { body }) => (body.nodeId === null ? '已开始取消分配' : '已开始迁移，最长约需一分钟'),
  });
}

export function useReplaceCredential() {
  return useApiMutation({
    fn: ({ accountId, credential }: { accountId: string; credential: KiroCredential }) =>
      api.replaceCredential(accountId, credential),
    apply: (client, data) => applyAccount(client, data.account),
    success: '凭据已更新',
  });
}

export function useDeleteAccount() {
  return useApiMutation({
    fn: (accountId: string) => api.deleteAccount(accountId),
    success: '账号已删除',
  });
}

export function useAccountsAction() {
  return useApiMutation({
    fn: (body: AccountsActionRequest) => api.accountsAction(body),
    success: (data, body): Notice => {
      const text = data.message || `已处理 ${data.affected} 个账号`;
      // 批量迁移可能只成功一部分（message 里列出未迁移的账号）；没有任何账号受影响时也按警告提示
      const partial = body.action === 'move' && data.affected < (body.accountIds?.length ?? 0);
      return { level: partial || data.affected === 0 ? 'warning' : 'success', text };
    },
  });
}

export function useSetAccountModels() {
  return useApiMutation({
    fn: (body: SetAccountModelsRequest) => api.setAccountModels(body),
    success: (data): Notice =>
      data.affected > 0
        ? { level: 'success', text: `已调整 ${data.affected} 个账号可用的模型，约 30 秒内在节点上生效` }
        : { level: 'warning', text: '所选账号的设置没有变化' },
  });
}

/**
 * 让一批账号各自禁用检测出来不可用的模型（每个账号禁用的模型可以不同）。
 * 接口一次只能给一批账号设置同一组模型，所以按“要禁用的模型相同”分组后逐组提交。
 */
export function useBlockFailedModels() {
  return useApiMutation({
    fn: async (items: { accountId: string; models: string[] }[]) => {
      const groups = new Map<string, { accountIds: string[]; block: string[] }>();
      for (const item of items) {
        if (item.models.length === 0) continue;
        const block = [...item.models].sort();
        const key = block.join('\n');
        if (!groups.has(key)) groups.set(key, { accountIds: [], block });
        groups.get(key)!.accountIds.push(item.accountId);
      }
      let affected = 0;
      for (const group of groups.values()) affected += (await api.setAccountModels(group)).affected;
      return { affected };
    },
    success: (data): Notice =>
      data.affected > 0
        ? { level: 'success', text: `已为 ${data.affected} 个账号禁用不可用的模型，约 30 秒内在节点上生效` }
        : { level: 'warning', text: '这些模型已经禁用了' },
  });
}

export function useSetDefaultImage() {
  return useApiMutation({
    fn: (image: ImageRef) => api.setDefaultImage(image),
    success: '已设为默认镜像',
  });
}

export function useDeleteImage() {
  return useApiMutation({
    fn: (image: ImageRef) => api.deleteImage(image),
    success: (data) => `已删除镜像 ${data.deleted.label}`,
  });
}

export function useStartImageBuild() {
  return useApiMutation({
    fn: (body: StartImageBuildRequest) => api.startImageBuild(body),
    success: '已开始构建，构建机正在启动',
  });
}

export function useCancelImageBuild() {
  return useApiMutation({
    fn: (buildId: string) => api.cancelImageBuild(buildId),
    success: '已取消构建',
  });
}

export function useStartRollout() {
  return useApiMutation({
    fn: (body: StartRolloutRequest) => api.startRollout(body),
    apply: (client, data) => client.setQueryData(queryKeys.rollout, data),
    success: '滚动升级已开始',
  });
}

const ROLLOUT_ACTION_DONE: Record<RolloutAction, string> = {
  pause: '滚动升级已暂停',
  resume: '滚动升级已继续',
  cancel: '滚动升级已取消',
};

export function useRolloutAction() {
  return useApiMutation({
    fn: (action: RolloutAction) => api.rolloutAction(action),
    apply: (client, data) => client.setQueryData(queryKeys.rollout, data),
    success: (_data, action) => ROLLOUT_ACTION_DONE[action],
  });
}

export function useUpdateSettings() {
  return useApiMutation({
    fn: (body: UpdateSettingsRequest) => api.updateSettings(body),
    apply: (client, data) => client.setQueryData(queryKeys.settings, data),
    success: '设置已保存',
  });
}

export function useRotateApiKey() {
  return useApiMutation({
    fn: (body: Omit<RotateApiKeyRequest, 'cancel'>) => api.rotateApiKey(body),
    apply: applySettings,
    success: 'API Key 轮换已安排',
  });
}

/** 取消尚未生效的轮换；没有待生效的轮换（例如刚刚生效）时接口返回 409，由全局错误处理提示 */
export function useCancelApiKeyRotation() {
  return useApiMutation({
    fn: () => api.rotateApiKey({ cancel: true }),
    apply: applySettings,
    success: '已取消 API Key 轮换，当前 Key 继续有效',
  });
}

import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  DEFAULT_SYNC_INTERVAL_SECONDS,
  MAX_PROBE_MODELS,
  expandBlockedModels,
  modelBaseName,
  pickCheckModel,
  type AccountModelProbe,
  type AccountNodeStatus,
  type AccountRecord,
  type AgentAccountReport,
  type AgentCommandResult,
  type ContainerStatus,
  type KiroCredential,
  type ModelProbeResult,
  type NodeCommand,
  type NodeRecord,
  type SyncDesiredAccount,
  type SyncRequest,
  type SyncResponse,
} from '@kiro-mgmt/shared';
import { completeRelease } from './accounts';
import { raiseAlert } from './alerts';
import {
  addEvent,
  getAccount,
  getCredentials,
  getNode,
  getSettings,
  listAccountsByNode,
  putCredential,
  updateAccount,
  updateNode,
} from './db';
import { env } from './env';
import { ApiError } from './http';
import { summarizeCredential } from './kiro';
import { buildAppConfig } from './nodeConfig';
import { advanceNode } from './ops';

const s3 = new S3Client({});
const FAST_SYNC_SECONDS = 5;
/** 请求数、最近使用时间等频繁变化的字段，最多每隔这么久落盘一次 */
const VOLATILE_STATUS_INTERVAL_MS = 5 * 60_000;

function asArray<T>(value: T[] | undefined): T[] {
  return Array.isArray(value) ? value : [];
}

/** 节点上报的模型清单只保留合理数量的文本项 */
const MAX_REPORTED_MODELS = 300;

function reportedModels(container: ContainerStatus | undefined): string[] | undefined {
  if (!Array.isArray(container?.models)) return undefined;
  return container.models
    .filter((model): model is string => typeof model === 'string' && model.length > 0 && model.length <= 100)
    .slice(0, MAX_REPORTED_MODELS);
}

/** 节点回传的模型检测结果：模型名转成规范名，同一个模型只留第一条 */
function probeResults(input: unknown): ModelProbeResult[] {
  const results = new Map<string, ModelProbeResult>();
  for (const item of Array.isArray(input) ? input : []) {
    if (item === null || typeof item !== 'object') continue;
    const { model, ok, message, ms } = item as Partial<ModelProbeResult>;
    if (typeof model !== 'string' || model.length === 0 || model.length > 100) continue;
    const name = modelBaseName(model);
    if (results.has(name) || results.size >= MAX_PROBE_MODELS) continue;
    results.set(name, {
      model: name,
      ok: ok === true,
      ...(ok !== true ? { message: String(message ?? '未知原因').slice(0, 300) } : {}),
      ...(typeof ms === 'number' && Number.isFinite(ms) ? { ms: Math.round(ms) } : {}),
    });
  }
  return [...results.values()];
}

/** 把一次模型检测的结果记到账号上，返回写进事件的一句话 */
async function recordProbe(
  account: AccountRecord,
  command: NodeCommand,
  result: AgentCommandResult,
  nodeId: string,
  nowIso: string,
): Promise<{ message: string; clean: boolean }> {
  const results = probeResults(result.probe);
  const error = result.ok ? undefined : String(result.message ?? '检测没有完成').slice(0, 300);
  const previous = account.modelProbe;
  // 这条指令之后又发起过新的检测：新检测的“检测中”标记保留
  const newer = previous?.pendingId !== undefined && previous.pendingId !== command.id ? previous.pendingId : undefined;
  const modelProbe: AccountModelProbe = {
    requestedAt: previous?.requestedAt ?? command.createdAt,
    ...(previous?.requestedBy ? { requestedBy: previous.requestedBy } : {}),
    ...(newer ? { pendingId: newer } : {}),
    finishedAt: nowIso,
    nodeId,
    results,
    ...(error ? { error } : {}),
  };
  if (await updateAccount(account.accountId, { modelProbe })) account.modelProbe = modelProbe;

  const failed = results.filter((item) => !item.ok).map((item) => item.model);
  const parts = [
    results.length > 0 ? `${results.length} 个模型中 ${results.length - failed.length} 个可用` : '',
    failed.length > 0 ? `不可用：${failed.join('、')}` : '',
    error ? `检测没有完成：${error}` : '',
  ].filter(Boolean);
  return { message: parts.join('，') || '没有结果', clean: !error && failed.length === 0 };
}

function isCredential(value: unknown): value is KiroCredential {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const credential = value as KiroCredential;
  return typeof credential.accessToken === 'string' || typeof credential.refreshToken === 'string';
}

function toNodeStatus(nodeId: string, report: AgentAccountReport | undefined, nowIso: string): AccountNodeStatus {
  if (!report) return { nodeId, inPool: false, credVersion: 0, reportedAt: nowIso };
  return {
    nodeId,
    inPool: report.inPool === true,
    uuid: report.uuid,
    isHealthy: report.isHealthy,
    isDisabled: report.isDisabled,
    errorCount: report.errorCount,
    lastErrorTime: report.lastErrorTime ?? null,
    lastErrorMessage: report.lastErrorMessage ? String(report.lastErrorMessage).slice(0, 500) : null,
    lastUsed: report.lastUsed ?? null,
    usageCount: report.usageCount,
    needsRefresh: report.needsRefresh,
    activeRequests: report.activeRequests,
    credVersion: Number(report.credVersion) || 0,
    reportedAt: nowIso,
  };
}

/** 判断节点上报的账号状态是否值得写库：关键字段一变就写，易变字段限频 */
function statusChange(prev: AccountNodeStatus | undefined, next: AccountNodeStatus, now: number): boolean {
  if (!prev) return true;
  const significant: (keyof AccountNodeStatus)[] = [
    'nodeId',
    'inPool',
    'uuid',
    'isHealthy',
    'isDisabled',
    'needsRefresh',
    'credVersion',
    'lastErrorMessage',
  ];
  if (significant.some((key) => (prev[key] ?? null) !== (next[key] ?? null))) return true;
  const volatile: (keyof AccountNodeStatus)[] = ['usageCount', 'lastUsed', 'errorCount', 'lastErrorTime'];
  const changed = volatile.some((key) => (prev[key] ?? null) !== (next[key] ?? null));
  return changed && now - Date.parse(prev.reportedAt) >= VOLATILE_STATUS_INTERVAL_MS;
}

/**
 * 处理节点代理的一次同步：记录节点上报的状态，回传期望状态。
 * 凭据的归属以控制面记录为准：只有当前持有节点、且凭据版本一致时，其回传的凭据才会被接受。
 */
export async function handleSync(nodeId: string, request: SyncRequest): Promise<SyncResponse> {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const [existing, settings] = await Promise.all([getNode(nodeId), getSettings()]);
  if (!existing) throw new ApiError(404, 'NODE_NOT_FOUND', '控制面没有登记这个节点');

  const held = await listAccountsByNode(nodeId);
  const heldById = new Map(held.map((account) => [account.accountId, account]));
  const reports = asArray(request.accounts);
  const reportById = new Map(reports.map((report) => [report.accountId, report]));

  // 1. 节点已移除并交回的账号
  const releaseAcked: string[] = [];
  for (const released of asArray(request.released)) {
    const account = heldById.get(released.accountId);
    if (account) {
      // 只有版本一致的凭据才是当前这份副本的后续状态；版本不一致说明管理员已替换过凭据，以控制面的为准
      const sameLineage = account.credVersion === released.credVersion;
      if (sameLineage && isCredential(released.credential) && released.credHash !== account.credHash) {
        await storeCredential(account, released.credential, nowIso);
      }
      if (account.state === 'releasing') {
        const targetExists = account.targetNodeId ? Boolean(await getNode(account.targetNodeId)) : false;
        await completeRelease(account, targetExists, `节点 ${existing.name} 已交回凭据`);
        heldById.delete(account.accountId);
      }
    }
    releaseAcked.push(released.accountId);
  }

  // 2. 节点刷新令牌后回传的凭据
  for (const update of asArray(request.credentialUpdates)) {
    const account = heldById.get(update.accountId);
    if (!account || account.credVersion !== update.credVersion) continue;
    if (!isCredential(update.credential) || update.credHash === account.credHash) continue;
    await storeCredential(account, update.credential, nowIso);
  }

  // 3. 账号在节点上的状态
  for (const account of heldById.values()) {
    if (account.state !== 'assigned') continue;
    const next = toNodeStatus(nodeId, reportById.get(account.accountId), nowIso);
    const prev = account.nodeStatus;
    if (!statusChange(prev, next, now)) continue;
    const loaded = (status: AccountNodeStatus | undefined) =>
      status !== undefined && status.nodeId === nodeId && status.inPool && status.credVersion === account.credVersion;
    const wasHealthy = loaded(prev) && prev!.isHealthy !== false;
    const nowUnhealthy = loaded(next) && next.isHealthy === false;
    const saved = await updateAccount(account.accountId, { nodeStatus: next }, [], {
      expression: 'nodeId = :holder',
      values: { ':holder': nodeId },
    });
    if (!saved) continue;
    account.nodeStatus = next;
    if (wasHealthy && nowUnhealthy && account.enabled) {
      await raiseAlert({
        subject: `账号 ${account.name} 变为不健康`,
        type: 'alert.account-unhealthy',
        message: `节点 ${existing.name} 上的账号 ${account.name} 被标记为不健康：${next.lastErrorMessage ?? '未知原因'}`,
        accountId: account.accountId,
        nodeId,
      });
    } else if (loaded(prev) && prev!.isHealthy === false && loaded(next) && next.isHealthy !== false) {
      await addEvent({
        type: 'account.recovered',
        message: `账号 ${account.name} 已恢复健康`,
        accountId: account.accountId,
        nodeId,
      });
    }
  }

  // 4. 用量
  for (const item of asArray(request.usage)) {
    const account = heldById.get(item.accountId);
    if (!account || !item.usage) continue;
    await updateAccount(
      account.accountId,
      { usage: item.usage, ...(item.usage.email ? { email: item.usage.email } : {}) },
      [],
      { expression: 'nodeId = :holder', values: { ':holder': nodeId } },
    );
  }

  // 5. 指令执行结果
  const results = asArray(request.commandResults);
  let commands = existing.commands ?? [];
  if (results.length > 0) {
    const finished = new Set(results.map((result) => result.id));
    for (const result of results) {
      const command = commands.find((item) => item.id === result.id);
      if (!command) continue;
      // 检测期间账号可能已经迁走：结果仍然是这个账号的，照样记录
      const account = command.accountId
        ? (heldById.get(command.accountId) ??
          (command.type === 'probe-models' ? await getAccount(command.accountId) : undefined))
        : undefined;
      const probe =
        command.type === 'probe-models' && account ? await recordProbe(account, command, result, nodeId, nowIso) : undefined;
      await addEvent({
        level: (probe ? probe.clean : result.ok) ? 'info' : 'warn',
        type: `node.command.${command.type}`,
        message: `节点 ${existing.name} 执行${commandLabel(command.type)}${account ? `（账号 ${account.name}）` : ''}：${
          probe?.message ?? result.message ?? (result.ok ? '成功' : '失败')
        }`,
        nodeId,
        accountId: command.accountId,
      });
    }
    commands = commands.filter((command) => !finished.has(command.id));
  }

  // 6. 节点自身状态
  // 模型清单只在管理接口可用时才读得到；这一轮没有带上（容器重启中、旧版代理）就沿用上次的
  const models = reportedModels(request.container) ?? existing.container?.models;
  const patch: Partial<NodeRecord> = {
    lastSeenAt: nowIso,
    agentVersion: String(request.agentVersion ?? ''),
    agentStartedAt: request.agentStartedAt,
    container: request.container ? { ...request.container, models } : request.container,
    pulledImages: asArray(request.pulledImages).slice(0, 20),
    activeRequests: Number(request.activeRequests) || 0,
    system: request.system,
    unmanagedProviders: Number(request.unmanagedProviders) || 0,
    agentErrors: asArray(request.errors).slice(0, 10).map((line) => String(line).slice(0, 500)),
    ...(request.usageFetchedAt ? { usageFetchedAt: request.usageFetchedAt } : {}),
    ...(results.length > 0 ? { commands } : {}),
    ...(existing.ec2State === 'pending' || existing.ec2State === 'stopped' || existing.ec2State === 'unknown'
      ? { ec2State: 'running' as const }
      : {}),
    ...(existing.alerts?.offline ? { alerts: {} } : {}),
  };
  await updateNode(nodeId, patch);
  if (existing.alerts?.offline) {
    await addEvent({ type: 'node.back-online', message: `节点 ${existing.name} 已恢复心跳`, nodeId });
  } else if (!existing.lastSeenAt) {
    await addEvent({ type: 'node.online', message: `节点 ${existing.name} 首次上线`, nodeId });
  }

  // 7. 推进节点操作、校正出口状态
  const accounts = [...heldById.values()];
  const node = await advanceNode(nodeId, { settings, accounts });
  if (!node) throw new ApiError(404, 'NODE_NOT_FOUND', '节点已被终止');

  // 8. 期望状态
  const desired = accounts.filter((account) => account.state === 'assigned');
  const needCredential = desired.filter((account) => {
    const report = reportById.get(account.accountId);
    return !report || report.credVersion !== account.credVersion || !report.credHash;
  });
  const credentials = await getCredentials(needCredential.map((account) => account.accountId));
  const desiredAccounts: SyncDesiredAccount[] = [];
  for (const account of desired) {
    const entry: SyncDesiredAccount = {
      accountId: account.accountId,
      name: account.name,
      enabled: account.enabled,
      credVersion: account.credVersion,
      credHash: account.credHash,
      blockedModels: expandBlockedModels(account.blockedModels, models),
      checkModel: pickCheckModel(account.blockedModels, models),
    };
    if (needCredential.includes(account)) {
      const credential = credentials.get(account.accountId);
      if (!credential) {
        console.error(`Credential of account ${account.accountId} is missing`);
        continue;
      }
      entry.credential = credential;
    }
    desiredAccounts.push(entry);
  }
  const desiredIds = new Set(desired.map((account) => account.accountId));
  const release = reports.map((report) => report.accountId).filter((accountId) => !desiredIds.has(accountId));

  const { config, configHash } = buildAppConfig(settings, node);
  const prepullImages = node.op?.type === 'upgrade' && node.op.step === 'prepull' && node.op.image ? [node.op.image.ref] : [];

  let interval = DEFAULT_SYNC_INTERVAL_SECONDS;
  const busy =
    Boolean(node.op) ||
    needCredential.length > 0 ||
    release.length > 0 ||
    (node.commands?.length ?? 0) > 0 ||
    (node.image !== undefined && request.container?.image !== node.image.ref) ||
    request.container?.configHash !== configHash ||
    (node.usageRequestedAt !== undefined && (request.usageFetchedAt ?? '') < node.usageRequestedAt);
  if (busy) interval = FAST_SYNC_SECONDS;
  if (settings.nextApiKeyAt) {
    // 让所有节点在新 Key 生效后的第一时间同步，做到几乎同时切换
    const untilSwitch = Math.ceil((Date.parse(settings.nextApiKeyAt) - now) / 1000) + 1;
    if (untilSwitch > 0) interval = Math.max(1, Math.min(interval, untilSwitch));
  }

  const response: SyncResponse = {
    nodeId,
    serverTime: nowIso,
    syncIntervalSeconds: interval,
    container: {
      image: node.image?.ref,
      prepullImages,
      config,
      configHash,
      logGroup: env.containerLogGroup,
    },
    accounts: desiredAccounts,
    release,
    releaseAcked,
    usageRequestedAt: node.usageRequestedAt,
    commands: node.commands ?? [],
  };

  if (env.agentSha256 && request.agentVersion !== env.agentVersion) {
    response.agent = {
      version: env.agentVersion,
      sha256: env.agentSha256,
      url: await getSignedUrl(s3, new GetObjectCommand({ Bucket: env.artifactsBucket, Key: env.agentKey }), {
        expiresIn: 600,
      }),
    };
  }
  return response;
}

async function storeCredential(account: AccountRecord, credential: KiroCredential, nowIso: string): Promise<void> {
  const hash = await putCredential(account.accountId, credential, account.credVersion);
  if (!hash) return;
  const summary = summarizeCredential(credential);
  const saved = await updateAccount(
    account.accountId,
    {
      credHash: hash,
      credUpdatedAt: nowIso,
      tokenFp: summary.tokenFp,
      ...(summary.tokenExpiresAt ? { tokenExpiresAt: summary.tokenExpiresAt } : {}),
    },
    [],
    { expression: 'credVersion = :cv', values: { ':cv': account.credVersion } },
  );
  if (saved) {
    account.credHash = hash;
    account.credUpdatedAt = nowIso;
  }
}

function commandLabel(type: string): string {
  switch (type) {
    case 'health-check':
      return '健康检查';
    case 'reset-health':
      return '重置健康状态';
    case 'restart-container':
      return '重启容器';
    case 'probe-models':
      return '模型检测';
    default:
      return type;
  }
}

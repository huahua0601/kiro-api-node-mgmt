import {
  MAX_PROBE_ACCOUNTS,
  checkBlockedModels,
  groupModels,
  isHeartbeatFresh,
  probeTargets,
  randomId,
  type AccountRecord,
  type AccountsActionRequest,
  type AssignTarget,
  type DeviceLoginPollResponse,
  type DeviceLoginSession,
  type ImportAccountResult,
  type ImportAccountsRequest,
  type KiroCredential,
  type MoveAccountRequest,
  type NodeCommand,
  type NodeRecord,
  type SetAccountModelsRequest,
  type StartDeviceLoginRequest,
  type UpdateAccountRequest,
} from '@kiro-mgmt/shared';
import {
  applyAssignTarget,
  autoAssign,
  createAccountFromCredential,
  moveAccount,
  removeAccount,
  toAccountView,
} from './accounts';
import {
  addEvent,
  getAccount,
  getCredential,
  getDeviceSession,
  listAccounts,
  listNodes,
  putCredential,
  putDeviceSession,
  updateAccount,
  updateNode,
} from './db';
import { ApiError, badRequest, conflict, notFound, parseBody, type Router } from './http';
import {
  isApiKeyCredential,
  normalizeCredential,
  pollDeviceAuthorization,
  refreshCredential,
  startDeviceAuthorization,
  summarizeCredential,
} from './kiro';

/** 需要联网校验令牌的导入，单次请求的数量上限（受 API Gateway 30 秒超时限制） */
const MAX_VALIDATED_IMPORT = 50;
const MAX_PLAIN_IMPORT = 200;
const IMPORT_CONCURRENCY = 5;
const MAX_PENDING_COMMANDS = 100;

async function loadNodesById(): Promise<Map<string, NodeRecord>> {
  const nodes = await listNodes();
  return new Map(nodes.map((node) => [node.nodeId, node]));
}

async function requireAccount(accountId: string): Promise<AccountRecord> {
  const account = await getAccount(accountId);
  if (!account) throw notFound('账号不存在');
  return account;
}

function validateTarget(target: AssignTarget | undefined): AssignTarget {
  if (target === undefined || target === 'auto' || target === 'none') return target ?? 'auto';
  if (typeof target === 'object' && typeof target.nodeId === 'string') return { nodeId: target.nodeId };
  throw badRequest('分配方式不正确');
}

async function mapWithConcurrency<T, R>(items: T[], limit: number, worker: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (cursor < items.length) {
        const index = cursor++;
        results[index] = await worker(items[index]!, index);
      }
    }),
  );
  return results;
}

async function importAccounts(body: ImportAccountsRequest, actor: string): Promise<ImportAccountResult[]> {
  const target = validateTarget(body.target);
  if (typeof target === 'object') {
    const nodes = await loadNodesById();
    if (!nodes.has(target.nodeId)) throw badRequest('指定的节点不存在');
  }
  const existing = await listAccounts();
  const knownFingerprints = new Map<string, string>();
  for (const account of existing) {
    if (account.tokenFp) knownFingerprints.set(account.tokenFp, account.accountId);
  }
  const created: AccountRecord[] = [];

  const importOne = async (
    index: number,
    build: () => Promise<{ credential: KiroCredential; name?: string; source: 'json' | 'refresh-token'; fingerprint: string }>,
  ): Promise<ImportAccountResult> => {
    try {
      const { credential, name, source, fingerprint } = await build();
      const account = await createAccountFromCredential({ credential, name, source, actor });
      knownFingerprints.set(fingerprint, account.accountId);
      if (account.tokenFp) knownFingerprints.set(account.tokenFp, account.accountId);
      created.push(account);
      return { index, ok: true, accountId: account.accountId, name: account.name };
    } catch (error) {
      if (error instanceof DuplicateError) {
        return error.accountId
          ? { index, ok: false, error: '与已有账号重复', duplicateOf: error.accountId }
          : { index, ok: false, error: '与本次导入中的另一份凭据重复' };
      }
      return { index, ok: false, error: (error as Error).message };
    }
  };

  const claim = (fingerprint: string) => {
    const duplicate = knownFingerprints.get(fingerprint);
    if (duplicate !== undefined) throw new DuplicateError(duplicate || undefined);
    // 占位（空串），防止同一批里的重复项并发通过检查
    knownFingerprints.set(fingerprint, '');
  };

  let results: ImportAccountResult[];
  if (body.kind === 'json') {
    const credentials = Array.isArray(body.credentials) ? body.credentials : [];
    if (credentials.length === 0) throw badRequest('没有可导入的凭据');
    const limit = body.validate ? MAX_VALIDATED_IMPORT : MAX_PLAIN_IMPORT;
    if (credentials.length > limit) throw badRequest(`单次最多导入 ${limit} 个账号，请分批导入`);
    results = await mapWithConcurrency(credentials, body.validate ? IMPORT_CONCURRENCY : 10, (raw, index) =>
      importOne(index, async () => {
        let credential = normalizeCredential(raw);
        const fingerprint = summarizeCredential(credential).tokenFp;
        claim(fingerprint);
        try {
          if (body.validate && !isApiKeyCredential(credential)) credential = await refreshCredential(credential);
        } catch (error) {
          knownFingerprints.delete(fingerprint);
          throw error;
        }
        return { credential, name: body.names?.[index], source: 'json' as const, fingerprint };
      }),
    );
  } else if (body.kind === 'refresh-tokens') {
    const tokens = (Array.isArray(body.refreshTokens) ? body.refreshTokens : [])
      .map((token) => String(token ?? '').trim())
      .filter(Boolean);
    if (tokens.length === 0) throw badRequest('没有可导入的 refreshToken');
    if (tokens.length > MAX_VALIDATED_IMPORT) {
      throw badRequest(`单次最多导入 ${MAX_VALIDATED_IMPORT} 个 refreshToken，请分批导入`);
    }
    const region = body.region?.trim() || 'us-east-1';
    results = await mapWithConcurrency(tokens, IMPORT_CONCURRENCY, (token, index) =>
      importOne(index, async () => {
        const initial = normalizeCredential({ refreshToken: token, authMethod: 'social', region });
        const fingerprint = summarizeCredential(initial).tokenFp;
        claim(fingerprint);
        try {
          const credential = await refreshCredential(initial);
          return { credential, source: 'refresh-token' as const, fingerprint };
        } catch (error) {
          knownFingerprints.delete(fingerprint);
          throw error;
        }
      }),
    );
  } else {
    throw badRequest('不支持的导入方式');
  }

  await applyAssignTarget(created, target, actor);
  return results;
}

class DuplicateError extends Error {
  /** accountId 为空表示与同一批导入中的另一项重复 */
  constructor(public readonly accountId: string | undefined) {
    super('duplicate');
  }
}

async function queueCommands(
  accounts: AccountRecord[],
  type: 'health-check' | 'reset-health',
  nodesById: Map<string, NodeRecord>,
): Promise<number> {
  const byNode = new Map<string, AccountRecord[]>();
  for (const account of accounts) {
    if (account.state !== 'assigned' || !account.nodeId) continue;
    const node = nodesById.get(account.nodeId);
    if (!node || !isHeartbeatFresh(node.lastSeenAt)) continue;
    if (!byNode.has(node.nodeId)) byNode.set(node.nodeId, []);
    byNode.get(node.nodeId)!.push(account);
  }
  let queued = 0;
  const now = new Date().toISOString();
  for (const [nodeId, items] of byNode) {
    const node = nodesById.get(nodeId)!;
    const pending = node.commands ?? [];
    const additions: NodeCommand[] = items
      .filter((account) => !pending.some((command) => command.type === type && command.accountId === account.accountId))
      .map((account) => ({ id: randomId(12), type, accountId: account.accountId, createdAt: now }));
    const commands = [...pending, ...additions].slice(-MAX_PENDING_COMMANDS);
    if (additions.length > 0 && (await updateNode(nodeId, { commands }))) queued += additions.length;
  }
  return queued;
}

/**
 * 让账号所在的节点检测各个模型能否调用：用这个账号向每个模型发一次最小请求。
 * 结果由节点在之后的同步中回传，记录在账号的 modelProbe 里。
 */
export async function probeAccountModels(
  accounts: AccountRecord[],
  nodesById: Map<string, NodeRecord>,
  actor: string,
): Promise<{ affected: number; message: string }> {
  if (accounts.length === 0) throw notFound('账号不存在');
  if (accounts.length > MAX_PROBE_ACCOUNTS) throw badRequest(`一次最多检测 ${MAX_PROBE_ACCOUNTS} 个账号`);

  const skipped = { offline: 0, noModels: 0, running: 0 };
  const byNode = new Map<string, AccountRecord[]>();
  for (const account of accounts) {
    const node = account.state === 'assigned' && account.nodeId ? nodesById.get(account.nodeId) : undefined;
    if (!node || !isHeartbeatFresh(node.lastSeenAt)) {
      skipped.offline++;
    } else if (probeTargets(node.container?.models).length === 0) {
      skipped.noModels++;
    } else {
      if (!byNode.has(node.nodeId)) byNode.set(node.nodeId, []);
      byNode.get(node.nodeId)!.push(account);
    }
  }

  const now = new Date().toISOString();
  const started: AccountRecord[] = [];
  for (const [nodeId, items] of byNode) {
    const node = nodesById.get(nodeId)!;
    const pending = node.commands ?? [];
    const models = probeTargets(node.container?.models);
    const additions: { account: AccountRecord; command: NodeCommand }[] = [];
    for (const account of items) {
      if (pending.some((command) => command.type === 'probe-models' && command.accountId === account.accountId)) {
        skipped.running++;
      } else {
        additions.push({
          account,
          command: { id: randomId(12), type: 'probe-models', accountId: account.accountId, models, createdAt: now },
        });
      }
    }
    if (additions.length === 0) continue;
    const commands = [...pending, ...additions.map((item) => item.command)].slice(-MAX_PENDING_COMMANDS);
    if (!(await updateNode(nodeId, { commands }))) continue;
    node.commands = commands;
    for (const { account, command } of additions) {
      // 上一次的结果留着，新结果回来之前界面上还能看到
      const modelProbe = { ...account.modelProbe, requestedAt: now, requestedBy: actor, pendingId: command.id };
      if (await updateAccount(account.accountId, { modelProbe })) {
        account.modelProbe = modelProbe;
        started.push(account);
      }
    }
  }

  if (started.length > 0) {
    await addEvent({
      type: 'account.models-probe',
      message:
        started.length === 1
          ? `对账号 ${started[0]!.name} 发起了模型检测`
          : `对 ${started.length} 个账号发起了模型检测：${started.map((account) => account.name).join('、')}`.slice(0, 500),
      actor,
      ...(started.length === 1 ? { accountId: started[0]!.accountId, nodeId: started[0]!.nodeId } : {}),
    });
  }
  const notes = [
    skipped.running > 0 ? `${skipped.running} 个已经在检测中` : '',
    skipped.offline > 0 ? `${skipped.offline} 个不在在线节点上` : '',
    skipped.noModels > 0 ? `${skipped.noModels} 个所在节点还没有上报模型清单` : '',
  ].filter(Boolean);
  const head =
    started.length > 0
      ? `已开始检测 ${started.length} 个账号的模型，每个账号约需 1 分钟`
      : '没有开始检测';
  return { affected: started.length, message: notes.length > 0 ? `${head}（${notes.join('，')}）` : head };
}

/** 调整一批账号禁用的模型，返回实际有变化的账号数 */
export async function setAccountModels(body: SetAccountModelsRequest, actor: string): Promise<{ affected: number }> {
  const ids = new Set(Array.isArray(body.accountIds) ? body.accountIds.map(String) : []);
  if (ids.size === 0) throw badRequest('请选择要调整的账号');
  const block = checkBlockedModels(body.block);
  const unblock = checkBlockedModels(body.unblock);
  const problem = block.problem ?? unblock.problem;
  if (problem) throw badRequest(problem);
  if (block.models.length === 0 && unblock.models.length === 0) throw badRequest('没有要调整的模型');
  const both = block.models.filter((model) => unblock.models.includes(model));
  if (both.length > 0) throw badRequest(`模型 ${both.join('、')} 不能同时禁用和恢复`);

  const [all, nodes] = await Promise.all([listAccounts(), listNodes()]);
  const selected = all.filter((account) => ids.has(account.accountId));
  if (selected.length === 0) throw notFound('账号不存在');
  // 各节点上报的模型清单合在一起，用来发现“把全部模型都禁用了”
  const known = new Set(nodes.flatMap((node) => groupModels(node.container?.models).map((group) => group.name)));

  const changes: { account: AccountRecord; models: string[] }[] = [];
  for (const account of selected) {
    const next = new Set(account.blockedModels ?? []);
    for (const model of block.models) next.add(model);
    for (const model of unblock.models) next.delete(model);
    const { models, problem: limit } = checkBlockedModels([...next]);
    if (limit) throw badRequest(`账号 ${account.name}：${limit}`);
    if (models.join('\n') === [...(account.blockedModels ?? [])].sort().join('\n')) continue;
    if (known.size > 0 && [...known].every((model) => next.has(model))) {
      throw badRequest(`账号 ${account.name} 的全部模型都会被禁用。不想让它处理任何请求时，请改为停用账号`);
    }
    changes.push({ account, models });
  }

  let affected = 0;
  for (const { account, models } of changes) {
    const saved =
      models.length > 0
        ? await updateAccount(account.accountId, { blockedModels: models })
        : await updateAccount(account.accountId, {}, ['blockedModels']);
    if (saved) affected++;
  }
  if (affected > 0) {
    const what = [
      block.models.length > 0 ? `禁用 ${block.models.join('、')}` : '',
      unblock.models.length > 0 ? `恢复 ${unblock.models.join('、')}` : '',
    ]
      .filter(Boolean)
      .join('；');
    const single = changes.length === 1 ? changes[0]!.account : undefined;
    await addEvent({
      type: 'account.models-changed',
      message: single ? `调整了账号 ${single.name} 可用的模型：${what}` : `调整了 ${affected} 个账号可用的模型：${what}`,
      accountId: single?.accountId,
      nodeId: single?.nodeId,
      actor,
    });
  }
  return { affected };
}

export function registerAccountRoutes(router: Router): void {
  router.add('GET', '/accounts', async () => {
    const [accounts, nodesById] = await Promise.all([listAccounts(), loadNodesById()]);
    accounts.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return { accounts: accounts.map((account) => toAccountView(account, nodesById)) };
  });

  router.add('POST', '/accounts/import', async ({ event, actor }) => {
    const results = await importAccounts(parseBody<ImportAccountsRequest>(event), actor);
    return { results };
  });

  router.add('POST', '/accounts/device-login', async ({ event, actor }) => {
    const body = parseBody<StartDeviceLoginRequest>(event);
    const target = validateTarget(body.target);
    const authorization = await startDeviceAuthorization({ startUrl: body.startUrl, region: body.region });
    const sessionId = randomId(24);
    await putDeviceSession({
      sessionId,
      clientId: authorization.clientId,
      clientSecret: authorization.clientSecret,
      deviceCode: authorization.deviceCode,
      region: authorization.region,
      startUrl: authorization.startUrl,
      name: body.name?.trim() || undefined,
      target,
      intervalSeconds: authorization.intervalSeconds,
      expiresAt: authorization.expiresAt,
      actor,
    });
    const session: DeviceLoginSession = {
      sessionId,
      userCode: authorization.userCode,
      verificationUri: authorization.verificationUri,
      verificationUriComplete: authorization.verificationUriComplete,
      expiresAt: authorization.expiresAt,
      intervalSeconds: authorization.intervalSeconds,
    };
    return session;
  });

  router.add('POST', '/accounts/device-login/{sessionId}/poll', async ({ params, actor }): Promise<DeviceLoginPollResponse> => {
    const session = await getDeviceSession(params.sessionId!);
    if (!session) return { status: 'expired', message: '登录会话不存在或已过期' };
    if (session.accountId) {
      const account = await getAccount(session.accountId);
      return account
        ? { status: 'done', account: toAccountView(account, await loadNodesById()) }
        : { status: 'error', message: '账号已被删除' };
    }
    if (Date.parse(session.expiresAt) < Date.now()) return { status: 'expired', message: '设备码已过期，请重新发起登录' };
    const result = await pollDeviceAuthorization(session);
    if (result.status !== 'done') return result;
    const credential = normalizeCredential(result.credential);
    const account = await createAccountFromCredential({
      credential,
      name: session.name,
      source: 'device-login',
      actor: session.actor || actor,
    });
    await putDeviceSession({ ...session, accountId: account.accountId });
    await applyAssignTarget([account], validateTarget(session.target as AssignTarget | undefined), actor);
    const latest = (await getAccount(account.accountId)) ?? account;
    return { status: 'done', account: toAccountView(latest, await loadNodesById()) };
  });

  router.add('PATCH', '/accounts/{accountId}', async ({ params, event, actor }) => {
    const account = await requireAccount(params.accountId!);
    const body = parseBody<UpdateAccountRequest>(event);
    const patch: Partial<AccountRecord> = {};
    if (body.name !== undefined) {
      const name = String(body.name).trim();
      if (!name || name.length > 60) throw badRequest('名称长度需在 1–60 个字符之间');
      patch.name = name;
    }
    if (body.note !== undefined) patch.note = String(body.note).slice(0, 500);
    if (body.enabled !== undefined) patch.enabled = Boolean(body.enabled);
    await updateAccount(account.accountId, patch);
    if (patch.enabled !== undefined && patch.enabled !== account.enabled) {
      await addEvent({
        type: patch.enabled ? 'account.enabled' : 'account.disabled',
        message: `账号 ${patch.name ?? account.name} 已${patch.enabled ? '启用' : '停用'}`,
        accountId: account.accountId,
        nodeId: account.nodeId,
        actor,
      });
    }
    return { account: toAccountView((await getAccount(account.accountId))!, await loadNodesById()) };
  });

  router.add('POST', '/accounts/{accountId}/move', async ({ params, event, actor }) => {
    const account = await requireAccount(params.accountId!);
    const body = parseBody<MoveAccountRequest>(event);
    const nodesById = await loadNodesById();
    await moveAccount(account, body.nodeId ?? null, body.force === true, actor, nodesById);
    return { account: toAccountView((await getAccount(account.accountId))!, nodesById) };
  });

  router.add('GET', '/accounts/{accountId}/credential', async ({ params, actor }) => {
    const account = await requireAccount(params.accountId!);
    const credential = await getCredential(account.accountId);
    if (!credential) throw notFound('没有找到该账号的凭据副本');
    await addEvent({
      level: 'warn',
      type: 'account.credential-exported',
      message: `导出了账号 ${account.name} 的凭据`,
      accountId: account.accountId,
      actor,
    });
    return { credential };
  });

  router.add('PUT', '/accounts/{accountId}/credential', async ({ params, event, actor }) => {
    const account = await requireAccount(params.accountId!);
    const body = parseBody<{ credential?: unknown }>(event);
    const credential = normalizeCredential(body.credential);
    const summary = summarizeCredential(credential);
    const version = account.credVersion + 1;
    const credHash = await putCredential(account.accountId, credential, version);
    if (!credHash) throw conflict('账号凭据刚被其他操作更新，请刷新后重试');
    const saved = await updateAccount(
      account.accountId,
      {
        credVersion: version,
        credHash,
        credUpdatedAt: new Date().toISOString(),
        authMethod: summary.authMethod,
        region: summary.region,
        tokenFp: summary.tokenFp,
        ...(summary.tokenExpiresAt ? { tokenExpiresAt: summary.tokenExpiresAt } : {}),
      },
      summary.tokenExpiresAt ? [] : ['tokenExpiresAt'],
      { expression: 'credVersion = :cv', values: { ':cv': account.credVersion } },
    );
    if (!saved) throw conflict('账号状态已变化，请刷新后重试');
    await addEvent({
      type: 'account.credential-replaced',
      message: `更新了账号 ${account.name} 的凭据`,
      accountId: account.accountId,
      nodeId: account.nodeId,
      actor,
    });
    return { account: toAccountView((await getAccount(account.accountId))!, await loadNodesById()) };
  });

  router.add('DELETE', '/accounts/{accountId}', async ({ params, actor }) => {
    const account = await requireAccount(params.accountId!);
    await removeAccount(account, actor);
    return { ok: true };
  });

  router.add('POST', '/accounts/models', async ({ event, actor }) =>
    setAccountModels(parseBody<SetAccountModelsRequest>(event), actor),
  );

  router.add('POST', '/accounts/actions', async ({ event, actor }) => {
    const body = parseBody<AccountsActionRequest>(event);
    const ids = Array.isArray(body.accountIds) ? new Set(body.accountIds.map(String)) : undefined;
    const [all, nodesById] = await Promise.all([listAccounts(), loadNodesById()]);
    const selected = ids ? all.filter((account) => ids.has(account.accountId)) : all;

    switch (body.action) {
      case 'auto-assign': {
        const affected = await autoAssign({ accountIds: ids ? [...ids] : undefined, actor, accounts: all });
        const waiting = selected.filter((account) => account.state === 'unassigned').length - affected;
        return {
          affected,
          message:
            affected === 0 && waiting > 0
              ? '没有可接收账号的在线节点'
              : `已分配 ${affected} 个账号${waiting > 0 ? `，${waiting} 个仍未分配` : ''}`,
        };
      }
      case 'refresh-usage': {
        const nodeIds = new Set(selected.map((account) => account.nodeId).filter((nodeId): nodeId is string => Boolean(nodeId)));
        const now = new Date().toISOString();
        let affected = 0;
        for (const nodeId of nodeIds) {
          if (await updateNode(nodeId, { usageRequestedAt: now })) affected++;
        }
        return { affected, message: `已通知 ${affected} 个节点刷新用量，结果约在 1 分钟内更新` };
      }
      case 'health-check':
      case 'reset-health': {
        const affected = await queueCommands(selected, body.action, nodesById);
        return {
          affected,
          message: affected > 0 ? `已下发 ${affected} 条指令，结果约在 1 分钟内更新` : '所选账号都不在在线节点上',
        };
      }
      case 'probe-models': {
        if (!ids) throw badRequest('检测模型必须指定账号');
        return probeAccountModels(selected, nodesById, actor);
      }
      case 'enable':
      case 'disable': {
        const enabled = body.action === 'enable';
        let affected = 0;
        for (const account of selected) {
          if (account.enabled === enabled) continue;
          if (await updateAccount(account.accountId, { enabled })) affected++;
        }
        if (affected > 0) {
          await addEvent({ type: `account.${body.action}d`, message: `批量${enabled ? '启用' : '停用'}了 ${affected} 个账号`, actor });
        }
        return { affected };
      }
      case 'delete': {
        if (!ids) throw badRequest('批量删除必须指定账号');
        for (const account of selected) await removeAccount(account, actor);
        return { affected: selected.length };
      }
      case 'move': {
        if (!ids) throw badRequest('批量迁移必须指定账号');
        let affected = 0;
        const failures: string[] = [];
        for (const account of selected) {
          try {
            await moveAccount(account, body.nodeId ?? null, body.force === true, actor, nodesById);
            affected++;
          } catch (error) {
            if (!(error instanceof ApiError)) throw error;
            failures.push(`${account.name}：${error.message}`);
          }
        }
        return { affected, message: failures.length > 0 ? `部分账号未迁移：${failures.join('；')}` : undefined };
      }
      default:
        throw badRequest('不支持的批量操作');
    }
  });
}

import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import {
  accountHealthOf,
  checkNodeTags,
  isHeartbeatFresh,
  isLogLevel,
  LOG_LEVELS,
  nodeStatusOf,
  randomId,
  type AccountRecord,
  type CreateNodeRequest,
  DEFAULT_SOURCE_REPO,
  type ImageBuildDetail,
  type ImageBuildsResponse,
  type ImageRef,
  type ImagesResponse,
  type NodeActionRequest,
  type NodeRecord,
  type NodeView,
  type Overview,
  type Rollout,
  type RotateApiKeyRequest,
  type Settings,
  type SettingsView,
  type StartImageBuildRequest,
  type StartRolloutRequest,
  type UpdateNodeRequest,
  type UpdateSettingsRequest,
} from '@kiro-mgmt/shared';
import { toAccountView } from './lib/accounts';
import { syncAlertEmail } from './lib/alerts';
import { assertBuildId, cancelBuild, readBuildLogs, refreshActiveBuilds, startBuild } from './lib/builds';
import {
  addEvent,
  createNode,
  generateApiKey,
  getBuild,
  getNode,
  getRollout,
  getSettings,
  listAccounts,
  listBuilds,
  listEvents,
  listNodes,
  putRollout,
  updateNode,
  updateSettings,
} from './lib/db';
import { describeInstances, getInstanceType, getNodeSubnets, listInstanceTypes, runNode, startInstance } from './lib/ec2';
import { env } from './lib/env';
import { badRequest, conflict, notFound, parseBody, Router } from './lib/http';
import { assertArchSupported, listImages, removeImage, resolveImage } from './lib/images';
import { imageDeleteBlocker } from './lib/imageUsage';
import { currentIssues } from './lib/issues';
import { setDeregistrationDelay } from './lib/lb';
import { readContainerLogs } from './lib/logs';
import { BASE_APP_CONFIG, buildAppConfig, effectiveLogLevel, PROTECTED_CONFIG_KEYS } from './lib/nodeConfig';
import { advanceNode, advanceRollout, beginOp, cancelOp, countHealthy, decideService, OP_LABELS } from './lib/ops';
import { registerAccountRoutes } from './lib/routesAccounts';

const PUBLISH_COMMAND = './scripts/publish-image.sh --ref main';

function toNodeView(node: NodeRecord, accounts: AccountRecord[], settings: Settings, now: number): NodeView {
  const healthy = countHealthy(accounts, node.nodeId);
  const decision = decideService(node, settings, healthy, now);
  let reason: string | undefined;
  if (node.lbState === 'draining') reason = decision.reason ?? '正在摘流';
  else if (node.lbState === 'out') reason = decision.reason ?? '等待接入';
  return {
    ...node,
    status: nodeStatusOf(node, now),
    online: node.ec2State === 'running' && isHeartbeatFresh(node.lastSeenAt, now),
    accountCount: accounts.filter((account) => account.nodeId === node.nodeId).length,
    healthyAccountCount: healthy,
    outOfServiceReason: reason,
    effectiveLogLevel: effectiveLogLevel(settings, node),
    configSynced: node.container?.configHash === buildAppConfig(settings, node).configHash,
  };
}

function parseLogLevel(value: unknown) {
  if (!isLogLevel(value)) throw badRequest(`日志等级只能是 ${LOG_LEVELS.join('、')}`);
  return value;
}

async function requireNode(nodeId: string): Promise<NodeRecord> {
  const node = await getNode(nodeId);
  if (!node) throw notFound('节点不存在');
  return node;
}

/** 处于过渡状态的节点以 EC2 的实时状态为准，避免界面等巡检的下一分钟 */
async function withLiveState(nodes: NodeRecord[]): Promise<NodeRecord[]> {
  const now = Date.now();
  const transitional = nodes.filter(
    (node) =>
      node.op !== undefined ||
      ['pending', 'stopping', 'shutting-down'].includes(node.ec2State) ||
      now - Date.parse(node.createdAt) < 5 * 60_000,
  );
  if (transitional.length === 0) return nodes;
  const snapshots = await describeInstances(transitional.map((node) => node.nodeId));
  return nodes.map((node) => {
    const snapshot = snapshots.get(node.nodeId);
    if (!snapshot) return node;
    return { ...node, ec2State: snapshot.state, publicIp: snapshot.publicIp, privateIp: snapshot.privateIp ?? node.privateIp };
  });
}

async function nodeViewOf(nodeId: string): Promise<NodeView> {
  const [node, accounts, settings] = await Promise.all([requireNode(nodeId), listAccounts(), getSettings()]);
  const [live] = await withLiveState([node]);
  return toNodeView(live!, accounts, settings, Date.now());
}

function cleanName(input: string | undefined, fallback: string): string {
  const name = (input ?? '').trim();
  if (!name) return fallback;
  if (name.length > 40 || /[\u0000-\u001f<>]/.test(name)) throw badRequest('节点名称需在 40 个字符以内，且不能包含控制字符或尖括号');
  return name;
}

function toSettingsView(settings: Settings): SettingsView {
  return {
    ...settings,
    entryUrl: env.entryUrl,
    region: env.region,
    ecrRepositoryUri: env.ecrRepositoryUri,
    protectedConfigKeys: PROTECTED_CONFIG_KEYS,
    baseAppConfig: BASE_APP_CONFIG,
  };
}

/** 尚未指定默认镜像时，自动采用仓库里最新的镜像 */
async function ensureDefaultImage(settings: Settings): Promise<ImageRef | undefined> {
  if (settings.defaultImage) return settings.defaultImage;
  const images = await listImages();
  const newest = images[0];
  if (!newest) return undefined;
  const image: ImageRef = { ref: newest.ref, label: newest.tag, digest: newest.digest, source: 'ecr' };
  await updateSettings({ defaultImage: image });
  await addEvent({ type: 'image.default', message: `默认镜像自动设为 ${image.label}` });
  return image;
}

const router = new Router('/admin');

// ───────────────────────────── 概览 ─────────────────────────────

router.add('GET', '/overview', async (): Promise<Overview> => {
  const [nodes, accounts, settings, rollout, events] = await Promise.all([
    listNodes(),
    listAccounts(),
    getSettings(),
    getRollout(),
    listEvents({ limit: 12 }),
  ]);
  const now = Date.now();
  const issues = await currentIssues(nodes, accounts, now);
  const statuses = nodes.map((node) => nodeStatusOf(node, now));
  const health = accounts.map((account) => accountHealthOf(account));
  const count = (value: string) => health.filter((item) => item === value).length;
  return {
    entryUrl: env.entryUrl,
    region: env.region,
    nodes: {
      total: nodes.length,
      online: statuses.filter((status) => status === 'online').length,
      inService: nodes.filter((node) => node.lbState === 'in').length,
      offline: statuses.filter((status) => status === 'offline').length,
      stopped: statuses.filter((status) => status === 'stopped' || status === 'stopping').length,
    },
    accounts: {
      total: accounts.length,
      healthy: count('healthy'),
      unhealthy: count('unhealthy'),
      disabled: count('disabled'),
      pending: count('pending'),
      unassigned: count('unassigned'),
      migrating: count('migrating'),
    },
    defaultImage: settings.defaultImage,
    rollout: rollout && (rollout.status === 'running' || rollout.status === 'paused') ? rollout : null,
    apiKeySwitchAt: settings.nextApiKeyAt,
    issues,
    recentEvents: events,
  };
});

// ───────────────────────────── 节点 ─────────────────────────────

router.add('GET', '/nodes', async () => {
  const [nodes, accounts, settings] = await Promise.all([listNodes(), listAccounts(), getSettings()]);
  const live = await withLiveState(nodes);
  const now = Date.now();
  live.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return { nodes: live.map((node) => toNodeView(node, accounts, settings, now)) };
});

router.add('POST', '/nodes', async ({ event, actor }) => {
  const body = parseBody<CreateNodeRequest>(event);
  const settings = await getSettings();
  const type = await getInstanceType(body.instanceType?.trim() || settings.defaultInstanceType);
  const diskGb = Number(body.diskGb ?? settings.defaultDiskGb);
  if (!Number.isInteger(diskGb) || diskGb < 10 || diskGb > 500) throw badRequest('磁盘大小需为 10–500 之间的整数（GB）');
  const count = Number(body.count ?? 1);
  if (!Number.isInteger(count) || count < 1 || count > 10) throw badRequest('一次可创建 1–10 个节点');
  const { tags, problem: tagProblem } = checkNodeTags(body.tags);
  if (tagProblem) throw badRequest(tagProblem);
  const hasTags = Object.keys(tags).length > 0;

  const requested = body.image ?? (await ensureDefaultImage(settings));
  if (!requested) {
    throw badRequest(`镜像仓库里还没有镜像，请先在“镜像版本”页构建一个（或在命令行执行 ${PUBLISH_COMMAND}）`);
  }
  const { image, archs } = await resolveImage(requested);
  assertArchSupported(archs, type.arch, image.label);

  const subnets = (await getNodeSubnets()).filter((subnet) => type.azs.includes(subnet.az));
  if (subnets.length === 0) throw badRequest(`规格 ${type.type} 在节点子网所在的可用区内不可用`);
  const existing = await listNodes();
  const load = new Map(subnets.map((subnet) => [subnet.subnetId, 0]));
  for (const node of existing) {
    if (load.has(node.subnetId)) load.set(node.subnetId, load.get(node.subnetId)! + 1);
  }

  const baseName = cleanName(body.name, `node-${randomId(4)}`);
  const created: NodeRecord[] = [];
  for (let index = 0; index < count; index++) {
    const name = count > 1 ? `${baseName}-${index + 1}` : baseName;
    const subnet = [...subnets].sort((a, b) => load.get(a.subnetId)! - load.get(b.subnetId)!)[0]!;
    let result;
    try {
      result = await runNode({ name, instanceType: type, diskGb, subnetId: subnet.subnetId, tags });
    } catch (error) {
      if (created.length === 0) throw error;
      throw badRequest(`已创建 ${created.length} 个节点，第 ${index + 1} 个失败：${(error as Error).message}`);
    }
    load.set(subnet.subnetId, load.get(subnet.subnetId)! + 1);
    const node: NodeRecord = {
      nodeId: result.instanceId,
      name,
      instanceType: type.type,
      arch: type.arch,
      az: result.az || subnet.az,
      subnetId: subnet.subnetId,
      diskGb,
      createdAt: new Date().toISOString(),
      createdBy: actor,
      ...(hasTags ? { tags } : {}),
      ec2State: 'pending',
      privateIp: result.privateIp,
      image,
      drained: false,
      lbState: 'out',
    };
    await createNode(node);
    await addEvent({
      type: 'node.created',
      message: `创建节点 ${name}（${result.instanceId}，${type.type}，${image.label}${hasTags ? `，${Object.keys(tags).length} 个标签` : ''}）`,
      nodeId: node.nodeId,
      actor,
    });
    created.push(node);
  }
  const accounts = await listAccounts();
  return { nodes: created.map((node) => toNodeView(node, accounts, settings, Date.now())) };
});

router.add('GET', '/nodes/{nodeId}', async ({ params }) => {
  const nodeId = params.nodeId!;
  const [node, accounts, settings, nodes, events] = await Promise.all([
    requireNode(nodeId),
    listAccounts(),
    getSettings(),
    listNodes(),
    listEvents({ limit: 50, nodeId }),
  ]);
  const [live] = await withLiveState([node]);
  const nodesById = new Map(nodes.map((item) => [item.nodeId, item]));
  return {
    node: toNodeView(live!, accounts, settings, Date.now()),
    accounts: accounts
      .filter((account) => account.nodeId === nodeId || account.targetNodeId === nodeId)
      .map((account) => toAccountView(account, nodesById)),
    events,
  };
});

router.add('PATCH', '/nodes/{nodeId}', async ({ params, event, actor }) => {
  const node = await requireNode(params.nodeId!);
  const body = parseBody<UpdateNodeRequest>(event);
  const patch: Partial<NodeRecord> = {};
  const remove: (keyof NodeRecord)[] = [];
  if (body.name !== undefined) patch.name = cleanName(body.name, node.name);
  if (body.drained !== undefined) patch.drained = Boolean(body.drained);
  if (body.logLevel === null) remove.push('logLevel');
  else if (body.logLevel !== undefined) patch.logLevel = parseLogLevel(body.logLevel);
  await updateNode(node.nodeId, patch, remove);
  if (body.logLevel !== undefined && (body.logLevel ?? undefined) !== node.logLevel) {
    const settings = await getSettings();
    await addEvent({
      type: 'node.log-level',
      message:
        body.logLevel === null
          ? `节点 ${node.name} 的日志等级恢复为跟随默认（${effectiveLogLevel(settings)}）`
          : `节点 ${node.name} 的日志等级设为 ${body.logLevel}`,
      nodeId: node.nodeId,
      actor,
    });
  }
  if (patch.drained !== undefined && patch.drained !== node.drained) {
    await addEvent({
      type: patch.drained ? 'node.drained' : 'node.undrained',
      message: patch.drained ? `节点 ${node.name} 已手动从统一出口摘除` : `节点 ${node.name} 已恢复接入统一出口`,
      nodeId: node.nodeId,
      actor,
    });
    await advanceNode(node.nodeId, { settings: await getSettings() });
  }
  return { node: await nodeViewOf(node.nodeId) };
});

router.add('POST', '/nodes/{nodeId}/actions', async ({ params, event, actor }) => {
  const node = await requireNode(params.nodeId!);
  const body = parseBody<NodeActionRequest>(event);
  const settings = await getSettings();
  const busy = () => conflict(`节点正在${node.op ? OP_LABELS[node.op.type] : '执行其他操作'}，请等它结束`);
  const liveState = async () => (await describeInstances([node.nodeId])).get(node.nodeId)?.state ?? 'terminated';

  switch (body.action) {
    case 'start': {
      if (node.op) throw busy();
      const state = await liveState();
      if (state !== 'stopped') throw conflict(`实例当前状态为 ${state}，只有已停止的节点才能启动`);
      await startInstance(node.nodeId);
      await updateNode(node.nodeId, { ec2State: 'pending' });
      await addEvent({ type: 'node.started', message: `启动节点 ${node.name}`, nodeId: node.nodeId, actor });
      break;
    }
    case 'stop':
    case 'reboot': {
      const state = await liveState();
      if (state !== 'running') throw conflict(`实例当前状态为 ${state}，无法${OP_LABELS[body.action]}`);
      if (!(await beginOp(node, { type: body.action, actor, skipDrain: body.skipDrain }))) throw busy();
      break;
    }
    case 'resize': {
      const target = await getInstanceType(String(body.instanceType ?? ''));
      if (target.type === node.instanceType) throw badRequest('目标规格与当前规格相同');
      if (target.arch !== node.arch) {
        throw badRequest(`只能在同一架构内变更规格（当前为 ${node.arch}）。跨架构请新建节点后迁移账号`);
      }
      if (!target.azs.includes(node.az)) throw badRequest(`规格 ${target.type} 在节点所在可用区 ${node.az} 不可用`);
      const state = await liveState();
      if (state !== 'running' && state !== 'stopped') throw conflict(`实例当前状态为 ${state}，无法变更规格`);
      if (
        !(await beginOp({ ...node, ec2State: state }, { type: 'resize', actor, skipDrain: body.skipDrain, instanceType: target.type }))
      ) {
        throw busy();
      }
      break;
    }
    case 'upgrade': {
      const { image, archs } = await resolveImage(body.image);
      assertArchSupported(archs, node.arch, image.label);
      if (node.image?.ref === image.ref && node.container?.image === image.ref) {
        throw badRequest('节点已在运行该镜像');
      }
      if (!(await beginOp(node, { type: 'upgrade', actor, skipDrain: body.skipDrain, image }))) throw busy();
      break;
    }
    case 'terminate': {
      if (node.op?.type === 'terminate') throw conflict('节点已在终止中');
      if (node.op) {
        // 终止优先于其他操作：能取消的先取消
        await cancelOp(node, actor);
      }
      const fresh = await requireNode(node.nodeId);
      if (!(await beginOp(fresh, { type: 'terminate', actor, skipDrain: body.skipDrain }))) throw busy();
      break;
    }
    case 'cancel-op': {
      await cancelOp(node, actor);
      break;
    }
    case 'restart-container': {
      if (!isHeartbeatFresh(node.lastSeenAt)) throw conflict('节点不在线，无法下发指令');
      const commands = [
        ...(node.commands ?? []).filter((command) => command.type !== 'restart-container'),
        { id: randomId(12), type: 'restart-container' as const, createdAt: new Date().toISOString() },
      ];
      await updateNode(node.nodeId, { commands });
      await addEvent({ type: 'node.restart-container', message: `要求节点 ${node.name} 重启容器`, nodeId: node.nodeId, actor });
      break;
    }
    case 'refresh-usage': {
      await updateNode(node.nodeId, { usageRequestedAt: new Date().toISOString() });
      break;
    }
    default:
      throw badRequest('不支持的操作');
  }
  await advanceNode(node.nodeId, { settings });
  const latest = await getNode(node.nodeId);
  if (!latest) return { node: { ...toNodeView(node, [], settings, Date.now()), status: 'terminated' as const } };
  return { node: await nodeViewOf(node.nodeId) };
});

router.add('GET', '/nodes/{nodeId}/logs', async ({ params, query }) => {
  const node = await requireNode(params.nodeId!);
  const minutes = Math.min(Math.max(Number(query.minutes) || 30, 1), 24 * 60);
  const limit = Math.min(Math.max(Number(query.limit) || 500, 1), 2000);
  const filter = query.filter?.trim() || undefined;
  const includeHealthChecks = query.healthChecks === '1' || query.healthChecks === 'true';
  return { lines: await readContainerLogs(node.nodeId, { minutes, limit, filter, includeHealthChecks }) };
});

router.add('GET', '/instance-types', async () => {
  const [types, settings] = await Promise.all([listInstanceTypes(), getSettings()]);
  return { types, defaultType: settings.defaultInstanceType };
});

// ───────────────────────────── 账号 ─────────────────────────────

registerAccountRoutes(router);

// ───────────────────────────── 镜像与滚动升级 ─────────────────────────────

router.add('GET', '/images', async (): Promise<ImagesResponse> => {
  const [nodes, settings] = await Promise.all([listNodes(), getSettings()]);
  const defaultImage = await ensureDefaultImage(settings);
  const images = await listImages(
    nodes.map((node) => node.image?.ref).filter((ref): ref is string => Boolean(ref)),
    defaultImage,
  );
  return { repositoryUri: env.ecrRepositoryUri, images, defaultImage, publishCommand: PUBLISH_COMMAND };
});

router.add('POST', '/images/default', async ({ event, actor }) => {
  const body = parseBody<{ image?: ImageRef }>(event);
  const { image } = await resolveImage(body.image);
  await updateSettings({ defaultImage: image });
  await addEvent({ type: 'image.default', message: `默认镜像设为 ${image.label}`, actor });
  return { defaultImage: image };
});

router.add('POST', '/images/delete', async ({ event, actor }) => {
  const body = parseBody<{ image?: ImageRef }>(event);
  if (body.image?.source === 'external') throw badRequest('只能删除镜像仓库里的镜像');
  const { image } = await resolveImage(body.image);
  const [nodes, settings, rollout, builds] = await Promise.all([listNodes(), getSettings(), getRollout(), listBuilds()]);
  const blocker = imageDeleteBlocker(image.ref, { nodes, defaultImage: settings.defaultImage, rollout, builds });
  if (blocker) throw conflict(`不能删除镜像 ${image.label}：${blocker}`);
  await removeImage(image.digest!);
  await addEvent({ type: 'image.deleted', message: `删除镜像 ${image.label}（${image.digest!.slice(7, 19)}）`, actor });
  return { deleted: image };
});

// ───────────────────────────── 镜像构建 ─────────────────────────────

router.add('GET', '/image-builds', async (): Promise<ImageBuildsResponse> => {
  // 有构建在进行时顺便推进一次，界面不必等巡检的下一分钟
  await refreshActiveBuilds();
  return { builds: await listBuilds(), defaultRepoUrl: DEFAULT_SOURCE_REPO };
});

router.add('POST', '/image-builds', async ({ event, actor }) => {
  const build = await startBuild(parseBody<StartImageBuildRequest>(event), actor);
  return { build };
});

router.add('GET', '/image-builds/{buildId}', async ({ params }): Promise<ImageBuildDetail> => {
  const id = assertBuildId(params.buildId!);
  await refreshActiveBuilds();
  const build = await getBuild(id);
  if (!build) throw notFound('构建记录不存在');
  return { build, logs: await readBuildLogs(build) };
});

router.add('POST', '/image-builds/{buildId}/cancel', async ({ params, actor }) => ({
  build: await cancelBuild(params.buildId!, actor),
}));

router.add('GET', '/rollout', async () => ({ rollout: (await getRollout()) ?? null }));

router.add('POST', '/rollout', async ({ event, actor }) => {
  const body = parseBody<StartRolloutRequest>(event);
  const current = await getRollout();
  if (current && (current.status === 'running' || current.status === 'paused')) {
    throw conflict('已有滚动升级在进行，请先完成或取消');
  }
  const { image, archs } = await resolveImage(body.image);
  const nodes = await listNodes();
  const selected = Array.isArray(body.nodeIds)
    ? nodes.filter((node) => body.nodeIds!.includes(node.nodeId))
    : nodes.filter((node) => node.image?.ref !== image.ref);
  if (selected.length === 0) throw badRequest('没有需要升级的节点');
  const incompatible = selected.filter((node) => archs.length > 0 && !archs.includes(node.arch));
  if (incompatible.length > 0) {
    throw badRequest(
      `镜像 ${image.label} 不包含这些节点的架构：${incompatible.map((node) => `${node.name}（${node.arch}）`).join('、')}`,
    );
  }
  selected.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const rollout: Rollout = {
    id: randomId(12),
    image,
    nodeIds: selected.map((node) => node.nodeId),
    done: [],
    status: 'running',
    skipDrain: body.skipDrain === true ? true : undefined,
    startedAt: new Date().toISOString(),
    createdBy: actor,
  };
  await putRollout(rollout);
  await addEvent({
    type: 'rollout.started',
    message: `开始滚动升级到 ${image.label}，共 ${rollout.nodeIds.length} 个节点`,
    actor,
  });
  await advanceRollout();
  return { rollout: (await getRollout()) ?? rollout };
});

router.add('POST', '/rollout/actions', async ({ event, actor }) => {
  const body = parseBody<{ action?: string }>(event);
  const rollout = await getRollout();
  if (!rollout) throw notFound('没有滚动升级记录');
  if (rollout.status !== 'running' && rollout.status !== 'paused') throw conflict('滚动升级已结束');
  switch (body.action) {
    case 'pause':
      if (rollout.status !== 'running') throw conflict('滚动升级不在进行中');
      rollout.status = 'paused';
      rollout.message = '已手动暂停；正在升级的节点会继续完成';
      break;
    case 'resume': {
      if (rollout.status !== 'paused') throw conflict('滚动升级没有暂停');
      if (rollout.current) {
        const node = await getNode(rollout.current);
        // 上次失败的节点重新尝试
        if (!node || node.op?.rolloutId !== rollout.id) rollout.current = undefined;
      }
      rollout.status = 'running';
      rollout.message = undefined;
      break;
    }
    case 'cancel':
      rollout.status = 'cancelled';
      rollout.finishedAt = new Date().toISOString();
      rollout.message = '已取消；正在升级的节点会继续完成';
      break;
    default:
      throw badRequest('不支持的操作');
  }
  await putRollout(rollout);
  await addEvent({ type: `rollout.${body.action}`, message: `滚动升级：${rollout.message ?? '继续执行'}`, actor });
  if (rollout.status === 'running') await advanceRollout();
  return { rollout: (await getRollout()) ?? rollout };
});

// ───────────────────────────── 设置 ─────────────────────────────

router.add('GET', '/settings', async () => ({ settings: toSettingsView(await getSettings()) }));

router.add('PUT', '/settings', async ({ event, actor }) => {
  const body = parseBody<UpdateSettingsRequest>(event);
  const current = await getSettings();
  const patch: Partial<Settings> = {};
  const remove: (keyof Settings)[] = [];

  if (body.defaultInstanceType !== undefined) {
    patch.defaultInstanceType = (await getInstanceType(String(body.defaultInstanceType))).type;
  }
  if (body.defaultDiskGb !== undefined) {
    const disk = Number(body.defaultDiskGb);
    if (!Number.isInteger(disk) || disk < 10 || disk > 500) throw badRequest('默认磁盘大小需为 10–500 之间的整数（GB）');
    patch.defaultDiskGb = disk;
  }
  if (body.drainSeconds !== undefined) {
    const seconds = Number(body.drainSeconds);
    if (!Number.isInteger(seconds) || seconds < 0 || seconds > 3600) throw badRequest('摘流等待时间需为 0–3600 秒');
    patch.drainSeconds = seconds;
  }
  if (body.requireHealthyAccount !== undefined) patch.requireHealthyAccount = Boolean(body.requireHealthyAccount);
  if (body.autoAssign !== undefined) patch.autoAssign = Boolean(body.autoAssign);
  if (body.logLevel !== undefined) patch.logLevel = parseLogLevel(body.logLevel);
  if (body.appConfig !== undefined) {
    const config = body.appConfig;
    if (config === null || typeof config !== 'object' || Array.isArray(config)) throw badRequest('配置覆盖必须是 JSON 对象');
    const blocked = Object.keys(config).filter((key) => PROTECTED_CONFIG_KEYS.includes(key));
    if (blocked.length > 0) {
      const hint = blocked.includes('LOG_LEVEL') ? '（日志等级请用专门的“日志等级”设置）' : '';
      throw badRequest(`这些配置项由系统管理，不能覆盖：${blocked.join('、')}${hint}`);
    }
    if (JSON.stringify(config).length > 50_000) throw badRequest('配置覆盖内容过大');
    patch.appConfig = config;
  }
  if (body.alertEmail !== undefined) {
    const email = body.alertEmail === null ? '' : String(body.alertEmail).trim();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw badRequest('告警邮箱格式不正确');
    if (email) patch.alertEmail = email;
    else remove.push('alertEmail');
    if (email !== (current.alertEmail ?? '')) await syncAlertEmail(email || undefined);
  }

  if (patch.drainSeconds !== undefined && patch.drainSeconds !== current.drainSeconds) {
    await setDeregistrationDelay(patch.drainSeconds);
  }
  await updateSettings(patch, remove);
  const changed = [...Object.keys(patch), ...remove];
  if (changed.length > 0) {
    await addEvent({ type: 'settings.updated', message: `更新了系统设置：${changed.join('、')}`, actor });
  }
  return { settings: toSettingsView(await getSettings()) };
});

router.add('POST', '/settings/rotate-api-key', async ({ event, actor }) => {
  const body = parseBody<RotateApiKeyRequest>(event);
  if (body.cancel === true) {
    const current = await getSettings();
    if (!current.nextApiKey) throw conflict('没有待生效的 API Key 轮换（可能已经生效）');
    await updateSettings({}, ['nextApiKey', 'nextApiKeyAt']);
    await addEvent({ type: 'settings.api-key-rotation-cancelled', message: '已取消尚未生效的 API Key 轮换', actor });
    return { settings: toSettingsView(await getSettings()) };
  }
  let apiKey = body.apiKey?.trim();
  if (apiKey) {
    if (apiKey.length < 16 || apiKey.length > 200 || !/^[A-Za-z0-9._\-]+$/.test(apiKey)) {
      throw badRequest('自定义 API Key 需为 16–200 位，只能包含字母、数字、点、下划线和连字符');
    }
  } else {
    apiKey = generateApiKey();
  }
  const delay = Number(body.effectiveInSeconds ?? 60);
  if (!Number.isFinite(delay) || delay < 0 || delay > 3600) throw badRequest('生效延迟需为 0–3600 秒');
  const now = Date.now();
  if (delay === 0) {
    await updateSettings({ apiKey, apiKeyUpdatedAt: new Date(now).toISOString() }, ['nextApiKey', 'nextApiKeyAt']);
    await addEvent({ level: 'warn', type: 'settings.api-key-rotated', message: 'API Key 已轮换，节点将在下次同步时切换', actor });
  } else {
    const at = new Date(now + delay * 1000).toISOString();
    await updateSettings({ nextApiKey: apiKey, nextApiKeyAt: at });
    await addEvent({ level: 'warn', type: 'settings.api-key-rotated', message: `API Key 已轮换，新 Key 将于 ${at} 在所有节点同时生效`, actor });
  }
  return { settings: toSettingsView(await getSettings()) };
});

// ───────────────────────────── 事件 ─────────────────────────────

router.add('GET', '/events', async ({ query }) => ({
  events: await listEvents({
    limit: Number(query.limit) || 200,
    nodeId: query.nodeId || undefined,
    accountId: query.accountId || undefined,
  }),
}));

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> {
  return router.handle(event);
}

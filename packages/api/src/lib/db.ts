import { randomBytes } from 'node:crypto';
import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  BatchGetCommand,
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  DEFAULT_LOG_LEVEL,
  type AccountRecord,
  type EventLevel,
  type EventRecord,
  type ImageBuild,
  type KiroCredential,
  type NodeRecord,
  type Rollout,
  type Settings,
} from '@kiro-mgmt/shared';
import { credentialHash } from '@kiro-mgmt/shared/node';
import { env } from './env';

const client = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true, convertClassInstanceToMap: true },
});

const PK = { settings: 'SETTINGS', node: 'NODE', account: 'ACCOUNT', event: 'EVENT', cache: 'CACHE', build: 'BUILD' } as const;
const GSI1 = 'gsi1';
const EVENT_TTL_SECONDS = 30 * 24 * 3600;

export interface Condition {
  expression: string;
  names?: Record<string, string>;
  values?: Record<string, unknown>;
}

function stripKeys<T>(item: Record<string, unknown> | undefined): T | undefined {
  if (!item) return undefined;
  const { pk: _pk, sk: _sk, gsi1pk: _g1, gsi1sk: _g2, ttl: _ttl, ...rest } = item;
  return rest as T;
}

function buildUpdate(set: Record<string, unknown>, remove: string[], condition?: Condition) {
  const names: Record<string, string> = { ...(condition?.names ?? {}) };
  const values: Record<string, unknown> = { ...(condition?.values ?? {}) };
  const sets: string[] = [];
  const removes: string[] = [];
  let index = 0;
  for (const [key, value] of Object.entries(set)) {
    if (value === undefined) continue;
    names[`#u${index}`] = key;
    values[`:u${index}`] = value;
    sets.push(`#u${index} = :u${index}`);
    index++;
  }
  for (const key of remove) {
    names[`#u${index}`] = key;
    removes.push(`#u${index}`);
    index++;
  }
  const parts: string[] = [];
  if (sets.length) parts.push(`SET ${sets.join(', ')}`);
  if (removes.length) parts.push(`REMOVE ${removes.join(', ')}`);
  return {
    UpdateExpression: parts.join(' '),
    ExpressionAttributeNames: Object.keys(names).length ? names : undefined,
    ExpressionAttributeValues: Object.keys(values).length ? values : undefined,
    ConditionExpression: condition?.expression,
  };
}

/** 执行更新；条件不满足时返回 false 而不是抛错 */
async function update(
  table: string,
  key: Record<string, string>,
  set: Record<string, unknown>,
  remove: string[] = [],
  condition?: Condition,
): Promise<boolean> {
  const expr = buildUpdate(set, remove, condition);
  if (!expr.UpdateExpression) return true;
  try {
    await client.send(new UpdateCommand({ TableName: table, Key: key, ...expr }));
    return true;
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) return false;
    throw error;
  }
}

async function queryAll<T>(pk: string): Promise<T[]> {
  const items: T[] = [];
  let lastKey: Record<string, unknown> | undefined;
  do {
    const page = await client.send(
      new QueryCommand({
        TableName: env.tableName,
        KeyConditionExpression: 'pk = :pk',
        ExpressionAttributeValues: { ':pk': pk },
        ExclusiveStartKey: lastKey,
      }),
    );
    for (const item of page.Items ?? []) items.push(stripKeys<T>(item)!);
    lastKey = page.LastEvaluatedKey;
  } while (lastKey);
  return items;
}

// ───────────────────────────── 设置 ─────────────────────────────

export function generateApiKey(): string {
  return `sk-${randomBytes(30).toString('base64url')}`;
}

function defaultSettings(): Settings {
  const now = new Date().toISOString();
  return {
    apiKey: generateApiKey(),
    apiKeyUpdatedAt: now,
    defaultInstanceType: 't4g.small',
    defaultDiskGb: 20,
    drainSeconds: 300,
    requireHealthyAccount: true,
    autoAssign: true,
    logLevel: DEFAULT_LOG_LEVEL,
    appConfig: {},
    updatedAt: now,
  };
}

const settingsKey = { pk: PK.settings, sk: 'global' };

/** 读取设置；首次调用时生成默认值。到点的 API Key 切换在这里落盘。 */
export async function getSettings(): Promise<Settings> {
  const result = await client.send(new GetCommand({ TableName: env.tableName, Key: settingsKey, ConsistentRead: true }));
  let settings = stripKeys<Settings>(result.Item);
  if (!settings) {
    const created = defaultSettings();
    try {
      await client.send(
        new PutCommand({
          TableName: env.tableName,
          Item: { ...settingsKey, ...created },
          ConditionExpression: 'attribute_not_exists(pk)',
        }),
      );
      return created;
    } catch (error) {
      if (!(error instanceof ConditionalCheckFailedException)) throw error;
      const again = await client.send(
        new GetCommand({ TableName: env.tableName, Key: settingsKey, ConsistentRead: true }),
      );
      settings = stripKeys<Settings>(again.Item)!;
    }
  }
  // 早期版本保存的设置里没有这一项
  settings.logLevel ??= DEFAULT_LOG_LEVEL;
  if (settings.nextApiKey && settings.nextApiKeyAt && Date.parse(settings.nextApiKeyAt) <= Date.now()) {
    const promoted: Settings = {
      ...settings,
      apiKey: settings.nextApiKey,
      apiKeyUpdatedAt: settings.nextApiKeyAt,
    };
    delete promoted.nextApiKey;
    delete promoted.nextApiKeyAt;
    await update(
      env.tableName,
      settingsKey,
      { apiKey: promoted.apiKey, apiKeyUpdatedAt: promoted.apiKeyUpdatedAt },
      ['nextApiKey', 'nextApiKeyAt'],
      { expression: 'nextApiKeyAt = :at', values: { ':at': settings.nextApiKeyAt } },
    );
    return promoted;
  }
  return settings;
}

export async function updateSettings(set: Partial<Settings>, remove: (keyof Settings)[] = []): Promise<void> {
  await update(env.tableName, settingsKey, { ...set, updatedAt: new Date().toISOString() }, remove as string[]);
}

// ───────────────────────────── 节点 ─────────────────────────────

const nodeKey = (nodeId: string) => ({ pk: PK.node, sk: nodeId });

export const listNodes = () => queryAll<NodeRecord>(PK.node);

export async function getNode(nodeId: string): Promise<NodeRecord | undefined> {
  const result = await client.send(
    new GetCommand({ TableName: env.tableName, Key: nodeKey(nodeId), ConsistentRead: true }),
  );
  return stripKeys<NodeRecord>(result.Item);
}

export async function createNode(node: NodeRecord): Promise<void> {
  await client.send(
    new PutCommand({
      TableName: env.tableName,
      Item: { ...nodeKey(node.nodeId), ...node },
      ConditionExpression: 'attribute_not_exists(pk)',
    }),
  );
}

/** 局部更新节点；节点记录不存在或条件不满足时返回 false */
export async function updateNode(
  nodeId: string,
  set: Partial<NodeRecord>,
  remove: (keyof NodeRecord)[] = [],
  condition?: Condition,
): Promise<boolean> {
  const exists: Condition = {
    expression: condition ? `attribute_exists(pk) AND (${condition.expression})` : 'attribute_exists(pk)',
    names: condition?.names,
    values: condition?.values,
  };
  return update(env.tableName, nodeKey(nodeId), set, remove as string[], exists);
}

export async function deleteNode(nodeId: string): Promise<void> {
  await client.send(new DeleteCommand({ TableName: env.tableName, Key: nodeKey(nodeId) }));
}

// ───────────────────────────── 账号 ─────────────────────────────

const accountKey = (accountId: string) => ({ pk: PK.account, sk: accountId });
const nodeIndexKey = (nodeId: string) => `NODE#${nodeId}`;

export const listAccounts = () => queryAll<AccountRecord>(PK.account);

/** 当前归属于某节点的账号（含正在从该节点迁出的） */
export async function listAccountsByNode(nodeId: string): Promise<AccountRecord[]> {
  const items: AccountRecord[] = [];
  let lastKey: Record<string, unknown> | undefined;
  do {
    const page = await client.send(
      new QueryCommand({
        TableName: env.tableName,
        IndexName: GSI1,
        KeyConditionExpression: 'gsi1pk = :pk',
        ExpressionAttributeValues: { ':pk': nodeIndexKey(nodeId) },
        ExclusiveStartKey: lastKey,
      }),
    );
    for (const item of page.Items ?? []) items.push(stripKeys<AccountRecord>(item)!);
    lastKey = page.LastEvaluatedKey;
  } while (lastKey);
  return items;
}

export async function getAccount(accountId: string): Promise<AccountRecord | undefined> {
  const result = await client.send(
    new GetCommand({ TableName: env.tableName, Key: accountKey(accountId), ConsistentRead: true }),
  );
  return stripKeys<AccountRecord>(result.Item);
}

export async function createAccount(account: AccountRecord): Promise<void> {
  const index = account.nodeId ? { gsi1pk: nodeIndexKey(account.nodeId), gsi1sk: account.accountId } : {};
  await client.send(
    new PutCommand({
      TableName: env.tableName,
      Item: { ...accountKey(account.accountId), ...account, ...index },
      ConditionExpression: 'attribute_not_exists(pk)',
    }),
  );
}

/**
 * 局部更新账号。set 中带 nodeId 或 remove 中带 nodeId 时同步维护按节点查询的索引。
 * 账号不存在或条件不满足时返回 false。
 */
export async function updateAccount(
  accountId: string,
  set: Partial<AccountRecord>,
  remove: (keyof AccountRecord)[] = [],
  condition?: Condition,
): Promise<boolean> {
  const fullSet: Record<string, unknown> = { ...set, updatedAt: new Date().toISOString() };
  const fullRemove: string[] = [...(remove as string[])];
  if (set.nodeId) {
    fullSet.gsi1pk = nodeIndexKey(set.nodeId);
    fullSet.gsi1sk = accountId;
  }
  if (remove.includes('nodeId')) fullRemove.push('gsi1pk', 'gsi1sk');
  const exists: Condition = {
    expression: condition ? `attribute_exists(pk) AND (${condition.expression})` : 'attribute_exists(pk)',
    names: condition?.names,
    values: condition?.values,
  };
  return update(env.tableName, accountKey(accountId), fullSet, fullRemove, exists);
}

export async function deleteAccount(accountId: string): Promise<void> {
  await client.send(new DeleteCommand({ TableName: env.tableName, Key: accountKey(accountId) }));
}

// ───────────────────────────── 凭据（独立加密表） ─────────────────────────────

const credentialId = (accountId: string) => `ACCOUNT#${accountId}`;

/**
 * 保存凭据副本。credVersion 是写入方所持有的凭据版本：
 * 版本较低的写入不会覆盖版本较高的副本，返回 undefined 表示被拒绝。
 */
export async function putCredential(
  accountId: string,
  credential: KiroCredential,
  credVersion: number,
): Promise<string | undefined> {
  const hash = credentialHash(credential);
  try {
    await client.send(
      new PutCommand({
        TableName: env.secretsTableName,
        Item: {
          id: credentialId(accountId),
          credential: JSON.stringify(credential),
          credHash: hash,
          credVersion,
          updatedAt: new Date().toISOString(),
        },
        ConditionExpression: 'attribute_not_exists(id) OR attribute_not_exists(credVersion) OR credVersion <= :v',
        ExpressionAttributeValues: { ':v': credVersion },
      }),
    );
    return hash;
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) return undefined;
    throw error;
  }
}

export async function getCredential(accountId: string): Promise<KiroCredential | undefined> {
  const result = await client.send(
    new GetCommand({ TableName: env.secretsTableName, Key: { id: credentialId(accountId) }, ConsistentRead: true }),
  );
  const raw = result.Item?.credential;
  return typeof raw === 'string' ? (JSON.parse(raw) as KiroCredential) : undefined;
}

export async function getCredentials(accountIds: string[]): Promise<Map<string, KiroCredential>> {
  const found = new Map<string, KiroCredential>();
  for (let offset = 0; offset < accountIds.length; offset += 100) {
    let keys: Record<string, unknown>[] | undefined = accountIds
      .slice(offset, offset + 100)
      .map((accountId) => ({ id: credentialId(accountId) }));
    while (keys && keys.length) {
      const page = await client.send(
        new BatchGetCommand({ RequestItems: { [env.secretsTableName]: { Keys: keys, ConsistentRead: true } } }),
      );
      for (const item of page.Responses?.[env.secretsTableName] ?? []) {
        const id = String(item.id).slice('ACCOUNT#'.length);
        if (typeof item.credential === 'string') found.set(id, JSON.parse(item.credential) as KiroCredential);
      }
      keys = page.UnprocessedKeys?.[env.secretsTableName]?.Keys as Record<string, unknown>[] | undefined;
    }
  }
  return found;
}

export async function deleteCredential(accountId: string): Promise<void> {
  await client.send(new DeleteCommand({ TableName: env.secretsTableName, Key: { id: credentialId(accountId) } }));
}

/** 设备码登录的临时会话（含 clientSecret 与 deviceCode，放在加密表中并自动过期） */
export interface DeviceSession {
  sessionId: string;
  clientId: string;
  clientSecret: string;
  deviceCode: string;
  region: string;
  startUrl?: string;
  name?: string;
  target?: unknown;
  intervalSeconds: number;
  expiresAt: string;
  actor: string;
  /** 登录完成后创建的账号，避免重复轮询时重复创建 */
  accountId?: string;
}

export async function putDeviceSession(session: DeviceSession): Promise<void> {
  await client.send(
    new PutCommand({
      TableName: env.secretsTableName,
      Item: {
        id: `DEVICE#${session.sessionId}`,
        session: JSON.stringify(session),
        ttl: Math.floor(Date.parse(session.expiresAt) / 1000) + 3600,
      },
    }),
  );
}

export async function getDeviceSession(sessionId: string): Promise<DeviceSession | undefined> {
  const result = await client.send(
    new GetCommand({ TableName: env.secretsTableName, Key: { id: `DEVICE#${sessionId}` }, ConsistentRead: true }),
  );
  const raw = result.Item?.session;
  return typeof raw === 'string' ? (JSON.parse(raw) as DeviceSession) : undefined;
}

// ───────────────────────────── 事件 ─────────────────────────────

export interface NewEvent {
  level?: EventLevel;
  type: string;
  message: string;
  nodeId?: string;
  accountId?: string;
  actor?: string;
}

export async function addEvent(event: NewEvent): Promise<void> {
  const ts = new Date().toISOString();
  const id = `${ts}#${randomBytes(4).toString('hex')}`;
  const record: EventRecord = { id, ts, level: event.level ?? 'info', ...event };
  try {
    await client.send(
      new PutCommand({
        TableName: env.tableName,
        Item: { pk: PK.event, sk: id, ...record, ttl: Math.floor(Date.now() / 1000) + EVENT_TTL_SECONDS },
      }),
    );
  } catch (error) {
    // 事件只是审计记录，写入失败不能影响主流程
    console.error('Failed to write event', event, error);
  }
}

export async function listEvents(options: { limit?: number; nodeId?: string; accountId?: string } = {}): Promise<EventRecord[]> {
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 1000);
  const events: EventRecord[] = [];
  let lastKey: Record<string, unknown> | undefined;
  let scanned = 0;
  do {
    const page = await client.send(
      new QueryCommand({
        TableName: env.tableName,
        KeyConditionExpression: 'pk = :pk',
        ExpressionAttributeValues: { ':pk': PK.event },
        ScanIndexForward: false,
        Limit: 500,
        ExclusiveStartKey: lastKey,
      }),
    );
    for (const item of page.Items ?? []) {
      const event = stripKeys<EventRecord>(item)!;
      if (options.nodeId && event.nodeId !== options.nodeId) continue;
      if (options.accountId && event.accountId !== options.accountId) continue;
      events.push(event);
      if (events.length >= limit) return events;
    }
    scanned += page.Items?.length ?? 0;
    lastKey = page.LastEvaluatedKey;
  } while (lastKey && scanned < 5000);
  return events;
}

// ───────────────────────────── 滚动升级与缓存 ─────────────────────────────

const rolloutKey = { pk: PK.settings, sk: 'rollout' };

export async function getRollout(): Promise<Rollout | undefined> {
  const result = await client.send(new GetCommand({ TableName: env.tableName, Key: rolloutKey, ConsistentRead: true }));
  return stripKeys<Rollout>(result.Item);
}

export async function putRollout(rollout: Rollout): Promise<void> {
  await client.send(new PutCommand({ TableName: env.tableName, Item: { ...rolloutKey, ...rollout } }));
}

export async function getCache<T>(key: string): Promise<T | undefined> {
  const result = await client.send(new GetCommand({ TableName: env.tableName, Key: { pk: PK.cache, sk: key } }));
  const item = result.Item;
  if (!item || typeof item.value !== 'string') return undefined;
  if (typeof item.ttl === 'number' && item.ttl * 1000 < Date.now()) return undefined;
  return JSON.parse(item.value) as T;
}

export async function putCache(key: string, value: unknown, ttlSeconds: number): Promise<void> {
  await client.send(
    new PutCommand({
      TableName: env.tableName,
      Item: { pk: PK.cache, sk: key, value: JSON.stringify(value), ttl: Math.floor(Date.now() / 1000) + ttlSeconds },
    }),
  );
}

export async function deleteCache(key: string): Promise<void> {
  await client.send(new DeleteCommand({ TableName: env.tableName, Key: { pk: PK.cache, sk: key } }));
}

// ───────────────────────────── 镜像构建 ─────────────────────────────

const BUILD_TTL_SECONDS = 90 * 24 * 3600;
const buildKey = (id: string) => ({ pk: PK.build, sk: id });

function toBuild(item: Record<string, unknown> | undefined): ImageBuild | undefined {
  const build = stripKeys<ImageBuild>(item);
  if (build && !Array.isArray(build.parts)) build.parts = [];
  return build;
}

/** 最近的构建记录，新的在前（构建 ID 以时间开头，按排序键倒序即可） */
export async function listBuilds(limit = 20): Promise<ImageBuild[]> {
  const page = await client.send(
    new QueryCommand({
      TableName: env.tableName,
      KeyConditionExpression: 'pk = :pk',
      ExpressionAttributeValues: { ':pk': PK.build },
      ScanIndexForward: false,
      Limit: limit,
    }),
  );
  return (page.Items ?? []).map((item) => toBuild(item)!);
}

export async function getBuild(id: string): Promise<ImageBuild | undefined> {
  const result = await client.send(new GetCommand({ TableName: env.tableName, Key: buildKey(id), ConsistentRead: true }));
  return toBuild(result.Item);
}

export async function createBuild(build: ImageBuild): Promise<void> {
  await client.send(
    new PutCommand({
      TableName: env.tableName,
      Item: { ...buildKey(build.id), ...build, ttl: Math.floor(Date.now() / 1000) + BUILD_TTL_SECONDS },
      ConditionExpression: 'attribute_not_exists(pk)',
    }),
  );
}

/** 更新构建记录；condition 不满足（例如已被另一方收尾）时返回 false */
export async function updateBuild(id: string, set: Partial<ImageBuild>, condition?: Condition): Promise<boolean> {
  const exists: Condition = {
    expression: condition ? `attribute_exists(pk) AND (${condition.expression})` : 'attribute_exists(pk)',
    names: condition?.names,
    values: condition?.values,
  };
  return update(env.tableName, buildKey(id), set, [], exists);
}

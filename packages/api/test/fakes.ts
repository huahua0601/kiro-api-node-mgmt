/**
 * 单元测试用的内存替身：代替 DynamoDB、EC2、ELB、SNS 等外部依赖，
 * 让节点操作状态机与同步逻辑可以在本地完整跑通。
 */
import type {
  AccountRecord,
  EventRecord,
  ImageBuild,
  InstanceTypeInfo,
  KiroCredential,
  NodeRecord,
  Rollout,
  Settings,
} from '@kiro-mgmt/shared';
import { credentialHash } from '@kiro-mgmt/shared/node';

export interface Condition {
  expression: string;
  names?: Record<string, string>;
  values?: Record<string, unknown>;
}

function resolvePath(record: Record<string, unknown>, path: string, names: Record<string, string>): unknown {
  let current: unknown = record;
  for (const part of path.split('.')) {
    const key = names[part] ?? part;
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

/** 只支持本项目用到的条件写法：用 AND 连接的 等值比较 / attribute_exists / attribute_not_exists */
export function evaluate(condition: Condition | undefined, record: Record<string, unknown>): boolean {
  if (!condition) return true;
  const names = condition.names ?? {};
  const values = condition.values ?? {};
  return condition.expression.split(/\s+AND\s+/).every((clause) => {
    const text = clause.trim().replace(/^\((.*)\)$/, '$1');
    const exists = /^attribute_(not_)?exists\((.+)\)$/.exec(text);
    if (exists) {
      const present = resolvePath(record, exists[2]!, names) !== undefined;
      return exists[1] ? !present : present;
    }
    const equals = /^(\S+)\s*=\s*(:\w+)$/.exec(text);
    if (equals) return resolvePath(record, equals[1]!, names) === values[equals[2]!];
    throw new Error(`Unsupported condition in test fake: ${clause}`);
  });
}

export class World {
  settings: Settings = {
    apiKey: 'sk-test',
    apiKeyUpdatedAt: '2026-01-01T00:00:00.000Z',
    defaultInstanceType: 't4g.small',
    defaultDiskGb: 20,
    drainSeconds: 300,
    requireHealthyAccount: true,
    autoAssign: true,
    logLevel: 'info',
    appConfig: {},
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  nodes = new Map<string, NodeRecord>();
  accounts = new Map<string, AccountRecord>();
  credentials = new Map<string, { credential: KiroCredential; credVersion: number }>();
  events: EventRecord[] = [];
  rollout?: Rollout;
  cache = new Map<string, unknown>();
  /** ELB 目标组里的实例 */
  targets = new Set<string>();
  /** 已注册但尚未通过健康检查的实例 */
  unhealthyTargets = new Set<string>();
  /** EC2 实例状态 */
  instances = new Map<string, { state: string; instanceType?: string }>();
  calls: string[] = [];
  alerts: string[] = [];
  builds = new Map<string, ImageBuild>();
  builderScripts: string[] = [];
  /** 让这一架构的构建机启动失败 */
  failBuilderLaunch?: string;
  failCombine = false;
  /** S3 里的对象（镜像构建机写入的状态与日志） */
  objects = new Map<string, string>();
  /** ECR 里存在的镜像摘要 → 标签 */
  images = new Map<string, string>();
  instanceTypes: InstanceTypeInfo[] = [];

  addNode(node: Partial<NodeRecord> & { nodeId: string }): NodeRecord {
    const full: NodeRecord = {
      name: node.nodeId,
      instanceType: 't4g.small',
      arch: 'arm64',
      az: 'us-east-1a',
      subnetId: 'subnet-1',
      diskGb: 20,
      createdAt: '2026-01-01T00:00:00.000Z',
      ec2State: 'running',
      drained: false,
      lbState: 'out',
      ...node,
    };
    this.nodes.set(full.nodeId, full);
    this.instances.set(full.nodeId, { state: full.ec2State, instanceType: full.instanceType });
    return full;
  }

  addAccount(account: Partial<AccountRecord> & { accountId: string }, credential?: KiroCredential): AccountRecord {
    const cred = credential ?? { accessToken: `a-${account.accountId}`, refreshToken: `r-${account.accountId}` };
    const full: AccountRecord = {
      name: account.accountId,
      authMethod: 'social',
      source: 'json',
      enabled: true,
      state: account.nodeId ? 'assigned' : 'unassigned',
      credVersion: 1,
      credHash: credentialHash(cred),
      credUpdatedAt: '2026-01-01T00:00:00.000Z',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      ...account,
    };
    this.accounts.set(full.accountId, full);
    this.credentials.set(full.accountId, { credential: cred, credVersion: full.credVersion });
    return full;
  }

  eventTypes(): string[] {
    return this.events.map((event) => event.type);
  }
}

export let world = new World();
export function resetWorld(): World {
  world = new World();
  return world;
}

const clone = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T));

function patch<T extends object>(record: T, set: Partial<T>, remove: (keyof T)[]): void {
  for (const [key, value] of Object.entries(set)) {
    if (value !== undefined) (record as Record<string, unknown>)[key] = clone(value);
  }
  for (const key of remove) delete record[key];
}

export const dbFake = {
  generateApiKey: () => 'sk-generated',
  getSettings: async () => clone(world.settings),
  updateSettings: async (set: Partial<Settings>, remove: (keyof Settings)[] = []) => patch(world.settings, set, remove),

  listNodes: async () => [...world.nodes.values()].map(clone),
  getNode: async (nodeId: string) => clone(world.nodes.get(nodeId)),
  createNode: async (node: NodeRecord) => void world.nodes.set(node.nodeId, clone(node)),
  updateNode: async (nodeId: string, set: Partial<NodeRecord>, remove: (keyof NodeRecord)[] = [], condition?: Condition) => {
    const node = world.nodes.get(nodeId);
    if (!node || !evaluate(condition, node as unknown as Record<string, unknown>)) return false;
    patch(node, set, remove);
    return true;
  },
  deleteNode: async (nodeId: string) => void world.nodes.delete(nodeId),

  listAccounts: async () => [...world.accounts.values()].map(clone),
  listAccountsByNode: async (nodeId: string) =>
    [...world.accounts.values()].filter((account) => account.nodeId === nodeId).map(clone),
  getAccount: async (accountId: string) => clone(world.accounts.get(accountId)),
  createAccount: async (account: AccountRecord) => void world.accounts.set(account.accountId, clone(account)),
  updateAccount: async (
    accountId: string,
    set: Partial<AccountRecord>,
    remove: (keyof AccountRecord)[] = [],
    condition?: Condition,
  ) => {
    const account = world.accounts.get(accountId);
    if (!account || !evaluate(condition, account as unknown as Record<string, unknown>)) return false;
    patch(account, { ...set, updatedAt: new Date().toISOString() }, remove);
    return true;
  },
  deleteAccount: async (accountId: string) => void world.accounts.delete(accountId),

  putCredential: async (accountId: string, credential: KiroCredential, credVersion: number) => {
    const existing = world.credentials.get(accountId);
    if (existing && existing.credVersion > credVersion) return undefined;
    world.credentials.set(accountId, { credential: clone(credential), credVersion });
    return credentialHash(credential);
  },
  getCredential: async (accountId: string) => clone(world.credentials.get(accountId)?.credential),
  getCredentials: async (accountIds: string[]) => {
    const found = new Map<string, KiroCredential>();
    for (const accountId of accountIds) {
      const stored = world.credentials.get(accountId);
      if (stored) found.set(accountId, clone(stored.credential));
    }
    return found;
  },
  deleteCredential: async (accountId: string) => void world.credentials.delete(accountId),
  putDeviceSession: async () => undefined,
  getDeviceSession: async () => undefined,

  addEvent: async (event: Omit<EventRecord, 'id' | 'ts' | 'level'> & { level?: EventRecord['level'] }) => {
    world.events.push({ id: String(world.events.length), ts: new Date().toISOString(), level: 'info', ...event });
  },
  listEvents: async () => [...world.events].reverse(),

  getRollout: async () => clone(world.rollout),
  putRollout: async (rollout: Rollout) => {
    world.rollout = clone(rollout);
  },
  listBuilds: async () => [...world.builds.values()].sort((a, b) => b.id.localeCompare(a.id)).map(clone),
  getBuild: async (id: string) => clone(world.builds.get(id)),
  createBuild: async (build: ImageBuild) => void world.builds.set(build.id, clone(build)),
  updateBuild: async (id: string, set: Partial<ImageBuild>, condition?: Condition) => {
    const build = world.builds.get(id);
    if (!build || !evaluate(condition, build as unknown as Record<string, unknown>)) return false;
    patch(build, set, []);
    return true;
  },

  getCache: async (key: string) => clone(world.cache.get(key)),
  putCache: async (key: string, value: unknown) => void world.cache.set(key, clone(value)),
  deleteCache: async (key: string) => void world.cache.delete(key),
};

export const ec2Fake = {
  STACK_TAG: 'kiro-mgmt:stack',
  describeInstances: async (ids: string[]) => {
    const result = new Map<string, { state: string; instanceType?: string }>();
    for (const id of ids) {
      const instance = world.instances.get(id);
      if (instance) result.set(id, { ...instance });
    }
    return result;
  },
  stopInstance: async (id: string) => {
    world.calls.push(`stop:${id}`);
    world.instances.get(id)!.state = 'stopping';
  },
  startInstance: async (id: string) => {
    world.calls.push(`start:${id}`);
    world.instances.get(id)!.state = 'pending';
  },
  rebootInstance: async (id: string) => void world.calls.push(`reboot:${id}`),
  terminateInstance: async (id: string) => {
    world.calls.push(`terminate:${id}`);
    const instance = world.instances.get(id);
    if (instance) instance.state = 'shutting-down';
  },
  modifyInstanceType: async (id: string, type: string) => {
    world.calls.push(`modify:${id}:${type}`);
    world.instances.get(id)!.instanceType = type;
  },
  getInstanceType: async (type: string) => ({ type, vcpu: 2, memoryGiB: 2, arch: 'arm64', burstable: true, azs: ['us-east-1a'] }),
  listInstanceTypes: async () => world.instanceTypes,
  runBuilder: async (params: { buildId: string; arch: string; instanceType: InstanceTypeInfo; userData: string }) => {
    if (world.failBuilderLaunch === params.arch) throw new Error('InsufficientInstanceCapacity');
    const id = `i-builder-${params.arch}-${world.calls.filter((call) => call.startsWith('run-builder:')).length + 1}`;
    world.calls.push(`run-builder:${params.arch}:${params.instanceType.type}`);
    world.instances.set(id, { state: 'running', instanceType: params.instanceType.type });
    world.builderScripts.push(params.userData);
    return id;
  },
  getNodeSubnets: async () => [{ subnetId: 'subnet-1', az: 'us-east-1a' }],
  runNode: async () => ({ instanceId: 'i-new', az: 'us-east-1a' }),
};

export const lbFake = {
  registerTarget: async (id: string) => {
    world.calls.push(`register:${id}`);
    world.targets.add(id);
  },
  deregisterTarget: async (id: string) => {
    world.calls.push(`deregister:${id}`);
    world.targets.delete(id);
  },
  describeTargets: async () =>
    new Map([...world.targets].map((id) => [id, { state: world.unhealthyTargets.has(id) ? 'initial' : 'healthy' }])),
  setDeregistrationDelay: async () => undefined,
};

export const alertsFake = {
  raiseAlert: async (event: { subject: string; type: string; message: string; level?: EventRecord['level'] }) => {
    world.alerts.push(event.subject);
    await dbFake.addEvent({ level: 'warn', ...event });
  },
  syncAlertEmail: async () => undefined,
};

/** 代替 lib/images：只认 world.images 里登记过的摘要 */
export const imagesFake = {
  resolveImage: async (input: { digest?: string }) => {
    const tag = input.digest ? world.images.get(input.digest) : undefined;
    if (!tag) throw new Error('image not found');
    return { image: { ref: `repo@${input.digest}`, label: tag, digest: input.digest, source: 'ecr' as const }, archs: [] };
  },
  combineImages: async (parts: Array<{ arch: string; digest: string }>, tags: string[]) => {
    world.calls.push(`combine:${parts.map((part) => `${part.arch}=${part.digest.slice(7, 11)}`).join(',')}:${tags.join(',')}`);
    if (world.failCombine) throw new Error('registry unavailable');
    const digest = `sha256:${'e'.repeat(64)}`;
    world.images.set(digest, tags[0]!);
    return digest;
  },
  deleteImages: async (digests: string[]) => {
    if (digests.length > 0) world.calls.push(`delete-images:${digests.map((digest) => digest.slice(7, 11)).join(',')}`);
  },
};

/** 代替 @aws-sdk/client-s3：GetObject 从 world.objects 读取 */
export const s3Fake = {
  S3Client: class {
    async send(command: { input: { Key: string } }) {
      const body = world.objects.get(command.input.Key);
      if (body === undefined) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
      return { Body: { transformToString: async () => body } };
    }
  },
  GetObjectCommand: class {
    constructor(readonly input: { Key: string }) {}
  },
};

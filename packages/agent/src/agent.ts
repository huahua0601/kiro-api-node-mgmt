import { createHash, pbkdf2, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_CHECK_MODEL,
  KIRO_PROVIDER_TYPE,
  managedCredPath,
  modelBaseName,
  parseManagedCredPath,
  stableStringify,
  type AccountUsage,
  type AgentAccountReport,
  type AgentCommandResult,
  type AgentCredentialUpdate,
  type AgentUsageReport,
  type ContainerStatus,
  type KiroCredential,
  type ModelProbeResult,
  type NodeCommand,
  type NodeSystemInfo,
  type SyncDesiredContainer,
  type SyncRequest,
  type SyncResponse,
} from '@kiro-mgmt/shared';
import { credentialHash, sha256Hex } from '@kiro-mgmt/shared/node';
import { AppApi, LoginRejectedError, type PoolEntry } from './appApi';
import { getInstanceId, plainPost, signedPost } from './aws';
import {
  imageExists,
  inspectContainer,
  pullImage,
  removeContainer,
  restartContainer,
  runContainer,
  startContainer,
} from './docker';
import { atomicWrite, loadState, saveState, type AgentState } from './state';

declare const __AGENT_VERSION__: string | undefined;
export const AGENT_VERSION = typeof __AGENT_VERSION__ === 'string' ? __AGENT_VERSION__ : 'dev';

export interface AgentConfig {
  /** 控制面 API 地址 */
  apiUrl: string;
  region: string;
  /** 数据目录：其下的 configs/ 挂载为容器的 /app/configs */
  dataDir: string;
  containerName: string;
  hostPort: number;
  /** 容器端口绑定的主机地址 */
  bind: string;
  /** iam：用实例角色签名；none：本地联调，不签名 */
  auth: 'iam' | 'none';
  /** 本地联调时指定的节点 ID */
  nodeId?: string;
  logDriver: 'awslogs' | 'json-file';
  /** 是否允许自更新（由 systemd 拉起时为真） */
  selfUpdate: boolean;
}

/** 与 AIClient2API 的 PBKDF2 参数保持一致（src/utils/constants.js） */
const PBKDF2 = { iterations: 310_000, keylen: 64, digest: 'sha512' } as const;
const USAGE_INTERVAL_MS = 30 * 60_000;
const MAX_ERRORS = 10;
/**
 * AIClient2API 把间隔不超过 10 秒的连续错误累计起来，累计到上限就把账号标为不健康。
 * 模型检测里连续失败的请求也会被累计，所以收尾的健康检查要等这个窗口过去再做
 */
const ERROR_WINDOW_MS = 10_500;

/** 模型检测开始前账号在号池里的健康状态 */
type HealthSnapshot = Pick<PoolEntry, 'isHealthy' | 'errorCount' | 'lastErrorTime' | 'lastErrorMessage'>;

export class NodeAgent {
  private state!: AgentState;
  private readonly app: AppApi;
  private readonly startedAt = new Date().toISOString();
  private nodeId = '';
  /** 控制面上次告知的各账号凭据版本与哈希 */
  private central = new Map<string, { credVersion: number; credHash: string }>();
  private lastDesired?: SyncDesiredContainer;
  private errors: string[] = [];
  private readonly pulls = new Map<string, Promise<void>>();
  private readonly pullFailures = new Map<string, { count: number; message: string; retryAt: number }>();
  private commandQueue: Promise<void> = Promise.resolve();
  /** 模型检测耗时较长，单独排队，不挡住健康检查等其他指令 */
  private probeQueue: Promise<void> = Promise.resolve();
  /** 同一个账号的指令逐个执行：模型检测期间会临时改动账号的检查模型 */
  private readonly accountLocks = new Map<string, Promise<void>>();
  /**
   * 正在检测模型的账号及其检测前的健康状态。检测是借健康检查做的，期间号池里的健康状态会短暂变化，
   * 上报时用检测前的状态，免得控制面误报“账号变为不健康”
   */
  private readonly probing = new Map<string, HealthSnapshot>();
  /** 控制面给各账号指定的健康检查模型 */
  private checkModels = new Map<string, string>();
  private readonly runningCommands = new Set<string>();
  private commandResults: AgentCommandResult[] = [];
  private pendingUsage?: { reports: AgentUsageReport[]; fetchedAt: string };
  private usageInFlight = false;
  /** 号池有变动，稍后刷新一次用量 */
  private usageDirty = false;
  private loginRejections = 0;
  private appVersion?: { startedAt?: string; value?: string };
  /** 模型清单随镜像和配置（自定义模型）变化：容器重启或配置重新加载后重新读取 */
  private models?: { key: string; value: string[] };

  constructor(private readonly config: AgentConfig) {
    this.app = new AppApi(`http://127.0.0.1:${config.hostPort}`, () => this.state.adminPassword);
  }

  private get stateFile(): string {
    return path.join(this.config.dataDir, 'agent-state.json');
  }

  private get configsDir(): string {
    return path.join(this.config.dataDir, 'configs');
  }

  private credFile(accountId: string): string {
    return path.join(this.config.dataDir, managedCredPath(accountId));
  }

  async init(): Promise<void> {
    await fs.mkdir(this.configsDir, { recursive: true });
    this.state = await loadState(this.stateFile);
    await saveState(this.stateFile, this.state);
    this.nodeId = this.config.auth === 'iam' ? await getInstanceId() : (this.config.nodeId ?? os.hostname());
    console.log(`[agent] version ${AGENT_VERSION}, node ${this.nodeId}, control plane ${this.config.apiUrl}`);
  }

  private noteError(context: string, error: unknown): void {
    const message = `${context}: ${(error as Error)?.message ?? String(error)}`.slice(0, 400);
    console.error(`[agent] ${message}`);
    if (!this.errors.includes(message)) this.errors.push(message);
    if (this.errors.length > MAX_ERRORS) this.errors = this.errors.slice(-MAX_ERRORS);
  }

  /** 一轮同步：上报当前状态，取回期望状态并执行。返回距下一轮的秒数 */
  async cycle(): Promise<number> {
    const report = await this.buildReport();
    const sent = {
      errors: report.errors ?? [],
      results: report.commandResults ?? [],
      usage: report.usage !== undefined,
    };
    const url = `${this.config.apiUrl.replace(/\/+$/, '')}/agent/sync`;
    const response =
      this.config.auth === 'iam'
        ? await signedPost<SyncResponse>(url, report, this.config.region)
        : await plainPost<SyncResponse>(url, report);
    // 已送达的内容不再重复上报
    this.errors = this.errors.filter((line) => !sent.errors.includes(line));
    this.commandResults = this.commandResults.filter((result) => !sent.results.some((item) => item.id === result.id));
    if (sent.usage) this.pendingUsage = undefined;

    await this.apply(response);
    return Math.max(1, Math.min(Number(response.syncIntervalSeconds) || 30, 120));
  }

  // ───────────────────────────── 上报 ─────────────────────────────

  private async probeApp(): Promise<{ container: ContainerStatus; providers?: Record<string, PoolEntry[]> }> {
    const info = await inspectContainer(this.config.containerName);
    const container: ContainerStatus = {
      state: info.state,
      image: info.image,
      healthy: false,
      apiReady: false,
      startedAt: info.startedAt,
      configHash: this.state.appliedConfigHash,
    };
    if (info.state !== 'running') return { container };
    container.healthy = await this.app.health();
    if (!container.healthy) return { container };
    let providers: Record<string, PoolEntry[]> | undefined;
    try {
      providers = await this.app.listProviders();
      container.apiReady = true;
      this.loginRejections = 0;
      if (this.appVersion?.startedAt !== info.startedAt) {
        this.appVersion = { startedAt: info.startedAt, value: await this.app.appVersion().catch(() => undefined) };
      }
      container.appVersion = this.appVersion?.value;
      const modelsKey = `${info.startedAt ?? ''}:${this.state.appliedConfigHash ?? ''}`;
      if (this.models?.key !== modelsKey) {
        // 读取失败时不记录，下一轮再试
        const value = await this.app.kiroModels().catch(() => undefined);
        if (value && value.length > 0) this.models = { key: modelsKey, value };
      }
      if (this.models?.key === modelsKey) container.models = this.models.value;
    } catch (error) {
      if (error instanceof LoginRejectedError) {
        await this.handleLoginRejected();
      }
      this.noteError('management api', error);
    }
    return { container, providers };
  }

  private async buildReport(): Promise<SyncRequest> {
    const { container, providers } = await this.probeApp();
    const managed = new Map<string, PoolEntry>();
    let unmanaged = 0;
    let activeRequests = 0;
    for (const [type, entries] of Object.entries(providers ?? {})) {
      for (const entry of entries ?? []) {
        activeRequests += Number(entry.activeRequests) || 0;
        const accountId = type === KIRO_PROVIDER_TYPE ? parseManagedCredPath(entry.KIRO_OAUTH_CREDS_FILE_PATH) : null;
        if (accountId) {
          if (!managed.has(accountId)) managed.set(accountId, entry);
        } else {
          unmanaged++;
        }
      }
    }

    const accounts: AgentAccountReport[] = [];
    const credentialUpdates: AgentCredentialUpdate[] = [];
    const ids = new Set([...Object.keys(this.state.accounts), ...managed.keys()]);
    for (const accountId of ids) {
      if (this.state.pendingReleased[accountId] && !this.state.accounts[accountId]) continue;
      const entry = managed.get(accountId);
      const credential = await this.readCredential(accountId);
      const credVersion = this.state.accounts[accountId]?.credVersion ?? 0;
      const credHash = credential ? credentialHash(credential) : '';
      const health: HealthSnapshot | undefined = (entry && this.probing.get(accountId)) ?? entry;
      accounts.push({
        accountId,
        credVersion,
        credHash,
        inPool: entry !== undefined,
        uuid: entry?.uuid,
        isHealthy: health?.isHealthy,
        isDisabled: entry?.isDisabled,
        errorCount: health?.errorCount,
        lastErrorTime: health?.lastErrorTime ?? null,
        lastErrorMessage: health?.lastErrorMessage ?? null,
        lastUsed: entry?.lastUsed ?? null,
        usageCount: entry?.usageCount,
        needsRefresh: entry?.needsRefresh,
        activeRequests: entry?.activeRequests,
      });
      const known = this.central.get(accountId);
      if (credential && known && known.credVersion === credVersion && known.credHash !== credHash) {
        credentialUpdates.push({ accountId, credVersion, credHash, credential });
      }
    }

    const wanted = [this.lastDesired?.image, ...(this.lastDesired?.prepullImages ?? [])].filter(
      (ref): ref is string => Boolean(ref),
    );
    const pulledImages: string[] = [];
    for (const ref of new Set(wanted)) {
      if (await imageExists(ref)) pulledImages.push(ref);
    }

    return {
      agentVersion: AGENT_VERSION,
      agentStartedAt: this.startedAt,
      container,
      pulledImages,
      activeRequests,
      accounts,
      credentialUpdates: credentialUpdates.length > 0 ? credentialUpdates : undefined,
      released: Object.values(this.state.pendingReleased),
      usage: this.pendingUsage?.reports,
      usageFetchedAt: this.state.usageFetchedAt,
      unmanagedProviders: unmanaged,
      system: await this.systemInfo(),
      // 拉取失败在解决之前每轮都上报，控制面据此尽早判定升级失败
      errors: [
        ...[...this.pullFailures].map(([ref, failure]) => `pull ${ref}: ${failure.message}（已尝试 ${failure.count} 次）`),
        ...this.errors,
      ].slice(0, MAX_ERRORS),
      commandResults: [...this.commandResults],
    };
  }

  private async systemInfo(): Promise<NodeSystemInfo | undefined> {
    try {
      const meminfo = await fs.readFile('/proc/meminfo', 'utf8');
      const read = (key: string) => Number(new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(meminfo)?.[1] ?? 0) / 1024;
      const disk = await fs.statfs(this.config.dataDir);
      const gb = 1024 ** 3;
      return {
        loadAvg1: Math.round(os.loadavg()[0]! * 100) / 100,
        cpuCount: os.cpus().length,
        memTotalMb: Math.round(read('MemTotal')),
        memAvailableMb: Math.round(read('MemAvailable')),
        diskTotalGb: Math.round(((disk.blocks * disk.bsize) / gb) * 10) / 10,
        diskFreeGb: Math.round(((disk.bavail * disk.bsize) / gb) * 10) / 10,
      };
    } catch {
      return undefined;
    }
  }

  // ───────────────────────────── 执行期望状态 ─────────────────────────────

  private async apply(response: SyncResponse): Promise<void> {
    // 模型检测期间账号的检查模型是临时改过的：等检测结束再更新，免得中途退出
    if (response.agent && response.agent.version !== AGENT_VERSION && this.config.selfUpdate && this.probing.size === 0) {
      await this.selfUpdate(response.agent);
      return;
    }
    this.checkModels = new Map(
      response.accounts.flatMap((account) => (account.checkModel ? [[account.accountId, account.checkModel] as const] : [])),
    );
    this.central = new Map(
      response.accounts.map((account) => [account.accountId, { credVersion: account.credVersion, credHash: account.credHash }]),
    );
    this.lastDesired = response.container;

    try {
      await this.reconcileContainer(response.container);
    } catch (error) {
      this.noteError('container', error);
    }
    try {
      await this.reconcileAccounts(response);
    } catch (error) {
      this.noteError('accounts', error);
    }
    this.startCommands(response.commands ?? []);
    this.maybeFetchUsage(response.usageRequestedAt);
    await saveState(this.stateFile, this.state);
  }

  private async selfUpdate(target: { version: string; url: string; sha256: string }): Promise<void> {
    const self = process.argv[1];
    if (!self) return;
    try {
      const response = await fetch(target.url, { signal: AbortSignal.timeout(60_000) });
      if (!response.ok) throw new Error(`download failed: HTTP ${response.status}`);
      const bundle = Buffer.from(await response.arrayBuffer());
      const digest = createHash('sha256').update(bundle).digest('hex');
      if (digest !== target.sha256) throw new Error('checksum mismatch');
      await atomicWrite(self, bundle, 0o755);
      console.log(`[agent] updated ${AGENT_VERSION} → ${target.version}, restarting`);
      process.exit(0);
    } catch (error) {
      this.noteError('self-update', error);
    }
  }

  private async writePasswordFile(): Promise<void> {
    const file = path.join(this.configsDir, 'pwd');
    if (this.state.pwdFormat === 'plain') {
      await atomicWrite(file, this.state.adminPassword, 0o600);
      return;
    }
    const salt = randomBytes(16).toString('hex');
    const hash = await new Promise<string>((resolve, reject) => {
      pbkdf2(this.state.adminPassword, salt, PBKDF2.iterations, PBKDF2.keylen, PBKDF2.digest, (error, key) =>
        error ? reject(error) : resolve(key.toString('hex')),
      );
    });
    await atomicWrite(file, `pbkdf2:${salt}:${hash}`, 0o600);
  }

  /** 管理密码被拒：先重写密码文件；连续被拒则换一种写法（应对不同版本的密码格式） */
  private async handleLoginRejected(): Promise<void> {
    this.loginRejections++;
    if (this.loginRejections >= 2) {
      this.state.pwdFormat = this.state.pwdFormat === 'hash' ? 'plain' : 'hash';
      this.loginRejections = 0;
      console.warn(`[agent] management login keeps failing, switching password file format to ${this.state.pwdFormat}`);
    }
    await this.writePasswordFile();
    await saveState(this.stateFile, this.state);
  }

  /** 在后台拉取镜像，不阻塞同步循环；失败后按退避间隔重试 */
  private ensurePulled(ref: string): void {
    if (this.pulls.has(ref)) return;
    const failure = this.pullFailures.get(ref);
    if (failure && Date.now() < failure.retryAt) return;
    console.log(`[agent] pulling ${ref}`);
    const task = pullImage(ref)
      .then(() => {
        this.pullFailures.delete(ref);
        console.log(`[agent] pulled ${ref}`);
      })
      .catch((error) => {
        const count = (this.pullFailures.get(ref)?.count ?? 0) + 1;
        const message = String((error as Error)?.message ?? error).slice(0, 300);
        this.pullFailures.set(ref, { count, message, retryAt: Date.now() + Math.min(15_000 * 2 ** (count - 1), 5 * 60_000) });
        console.error(`[agent] pull ${ref} failed (${count}): ${message}`);
      })
      .finally(() => this.pulls.delete(ref));
    this.pulls.set(ref, task);
  }

  private async reconcileContainer(desired: SyncDesiredContainer): Promise<void> {
    const name = this.config.containerName;
    const pwdFile = path.join(this.configsDir, 'pwd');
    if (!(await exists(pwdFile))) await this.writePasswordFile();

    // 配置文件以控制面下发的为准；被改动（例如在原生界面里修改）会被改回
    const configFile = path.join(this.configsDir, 'config.json');
    let fileHash = '';
    try {
      fileHash = sha256Hex(stableStringify(JSON.parse(await fs.readFile(configFile, 'utf8'))));
    } catch {
      fileHash = '';
    }
    if (fileHash !== desired.configHash) {
      await atomicWrite(configFile, JSON.stringify(desired.config, null, 2), 0o600);
      if (fileHash) console.log('[agent] config.json updated');
    }

    const wanted = new Set([desired.image, ...(desired.prepullImages ?? [])]);
    for (const ref of [...this.pullFailures.keys()]) {
      if (!wanted.has(ref)) this.pullFailures.delete(ref);
    }
    for (const ref of desired.prepullImages ?? []) {
      if (!(await imageExists(ref))) this.ensurePulled(ref);
    }
    if (!desired.image) return;

    const info = await inspectContainer(name);
    if (info.state === 'absent' || info.image !== desired.image) {
      if (!(await imageExists(desired.image))) {
        this.ensurePulled(desired.image);
        return;
      }
      if (info.state !== 'absent') {
        console.log(`[agent] replacing container (${info.image} → ${desired.image})`);
        await removeContainer(name);
      }
      await runContainer({
        name,
        image: desired.image,
        bind: this.config.bind,
        hostPort: this.config.hostPort,
        configsDir: this.configsDir,
        logDriver: this.config.logDriver,
        region: this.config.region,
        logGroup: desired.logGroup,
        logStream: this.nodeId,
      });
      console.log(`[agent] container started with ${desired.image}`);
      this.app.resetToken();
      this.state.appliedConfigHash = desired.configHash;
      return;
    }
    if (info.state === 'exited' || info.state === 'created' || info.state === 'dead') {
      console.log(`[agent] container is ${info.state}, starting it`);
      await startContainer(name);
      this.app.resetToken();
      this.state.appliedConfigHash = desired.configHash;
      return;
    }
    if (info.state === 'running' && this.state.appliedConfigHash !== desired.configHash) {
      if (!(await this.app.health())) return;
      await this.app.reloadConfig();
      this.state.appliedConfigHash = desired.configHash;
      console.log('[agent] configuration reloaded');
    }
  }

  private async readCredential(accountId: string): Promise<KiroCredential | undefined> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.credFile(accountId), 'utf8'));
      return parsed && typeof parsed === 'object' ? (parsed as KiroCredential) : undefined;
    } catch {
      return undefined;
    }
  }

  private async removeCredentialFiles(accountId: string): Promise<void> {
    await fs.rm(path.dirname(this.credFile(accountId)), { recursive: true, force: true });
  }

  private async reconcileAccounts(response: SyncResponse): Promise<void> {
    const desiredIds = new Set(response.accounts.map((account) => account.accountId));

    // 控制面已确认收到的释放结果：清理本地残留
    for (const accountId of response.releaseAcked ?? []) {
      if (!this.state.pendingReleased[accountId]) continue;
      delete this.state.pendingReleased[accountId];
      if (!desiredIds.has(accountId) && !this.state.accounts[accountId]) await this.removeCredentialFiles(accountId);
    }

    const hasWork =
      (response.release ?? []).length > 0 ||
      response.accounts.length > 0 ||
      Object.keys(this.state.accounts).length > 0;
    if (!hasWork) return;
    if (!(await this.app.health())) return;

    let providers: Record<string, PoolEntry[]>;
    try {
      providers = await this.app.listProviders();
    } catch (error) {
      if (error instanceof LoginRejectedError) await this.handleLoginRejected();
      throw error;
    }
    const byAccount = new Map<string, PoolEntry[]>();
    for (const entry of providers[KIRO_PROVIDER_TYPE] ?? []) {
      const accountId = parseManagedCredPath(entry.KIRO_OAUTH_CREDS_FILE_PATH);
      if (!accountId) continue;
      if (!byAccount.has(accountId)) byAccount.set(accountId, []);
      byAccount.get(accountId)!.push(entry);
    }

    // 需要交回的账号：先移出号池（此后不会再刷新令牌），再读取最终凭据
    for (const accountId of response.release ?? []) {
      try {
        for (const entry of byAccount.get(accountId) ?? []) await this.app.deleteProvider(entry.uuid);
        byAccount.delete(accountId);
        if (!this.state.pendingReleased[accountId]) {
          const credential = await this.readCredential(accountId);
          this.state.pendingReleased[accountId] = {
            accountId,
            credVersion: this.state.accounts[accountId]?.credVersion ?? 0,
            credHash: credential ? credentialHash(credential) : '',
            credential: credential ?? null,
          };
        }
        delete this.state.accounts[accountId];
        await saveState(this.stateFile, this.state);
        this.usageDirty = true;
        console.log(`[agent] released account ${accountId}`);
      } catch (error) {
        this.noteError(`release ${accountId}`, error);
      }
    }

    for (const account of response.accounts) {
      try {
        const entries = byAccount.get(account.accountId) ?? [];
        for (const extra of entries.slice(1)) await this.app.deleteProvider(extra.uuid);
        let entry: PoolEntry | undefined = entries[0];

        if (account.credential) {
          // 新下发或被替换的凭据：先移出号池，写入文件后再加入，确保服务重新读取
          if (entry) {
            await this.app.deleteProvider(entry.uuid);
            entry = undefined;
          }
          await atomicWrite(this.credFile(account.accountId), JSON.stringify(account.credential, null, 2), 0o600);
          this.state.accounts[account.accountId] = { credVersion: account.credVersion };
          delete this.state.pendingReleased[account.accountId];
          await saveState(this.stateFile, this.state);
        }

        if (!entry) {
          if (!(await exists(this.credFile(account.accountId)))) continue; // 文件缺失：下轮同步会重新下发
          await this.app.addProvider({
            customName: account.name,
            KIRO_OAUTH_CREDS_FILE_PATH: managedCredPath(account.accountId),
            checkModelName: account.checkModel ?? DEFAULT_CHECK_MODEL,
            checkHealth: false,
            isDisabled: !account.enabled,
            notSupportedModels: account.blockedModels ?? [],
          });
          this.usageDirty = true;
          console.log(`[agent] added account ${account.accountId} to the pool`);
          continue;
        }
        if ((entry.isDisabled === true) === account.enabled) {
          await this.app.setProviderEnabled(entry.uuid, account.enabled);
        }
        const changes: Record<string, unknown> = {};
        if ((entry.customName ?? '') !== account.name) changes.customName = account.name;
        // 旧版控制面不下发这两项：不动号池里现有的设置
        if (account.blockedModels && !sameModels(entry.notSupportedModels, account.blockedModels)) {
          changes.notSupportedModels = account.blockedModels;
        }
        // 正在检测模型的账号：检查模型是临时改的，检测结束时会换回来
        if (account.checkModel && entry.checkModelName !== account.checkModel && !this.probing.has(account.accountId)) {
          changes.checkModelName = account.checkModel;
        }
        if (Object.keys(changes).length > 0) {
          await this.app.updateProvider(entry.uuid, changes);
          if (changes.notSupportedModels) {
            console.log(
              `[agent] account ${account.accountId}: blocked models set to ${account.blockedModels!.join(', ') || '(none)'}`,
            );
          }
        }
      } catch (error) {
        this.noteError(`account ${account.accountId}`, error);
      }
    }
  }

  // ───────────────────────────── 指令与用量 ─────────────────────────────

  private startCommands(commands: NodeCommand[]): void {
    for (const command of commands) {
      if (this.state.executedCommands.includes(command.id) || this.runningCommands.has(command.id)) continue;
      this.runningCommands.add(command.id);
      if (command.type === 'probe-models') {
        this.probeQueue = this.probeQueue.then(() => this.runCommand(command));
      } else {
        this.commandQueue = this.commandQueue.then(() => this.runCommand(command));
      }
    }
  }

  /** 等同一个账号上的前一条指令结束后再执行 */
  private withAccount<T>(accountId: string | undefined, task: () => Promise<T>): Promise<T> {
    if (!accountId) return task();
    const run = (this.accountLocks.get(accountId) ?? Promise.resolve()).then(task);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.accountLocks.set(accountId, settled);
    void settled.then(() => {
      if (this.accountLocks.get(accountId) === settled) this.accountLocks.delete(accountId);
    });
    return run;
  }

  /**
   * 检测账号能否调用各个模型。AIClient2API 没有“指定账号 + 指定模型”的检测接口，这里借用单账号健康检查：
   * 把账号的检查模型临时换成要测的模型，做一次健康检查（向该模型发一条最小请求），看结果。
   * 平时用的检查模型放在最后测：那一次同时就是一次正常的健康检查，
   * 前面的检测在号池里留下的错误记录由它清掉，账号的健康状态以它为准。
   */
  private async probeModels(
    accountId: string | undefined,
    models: string[],
  ): Promise<{ results: ModelProbeResult[]; error?: string }> {
    const entry = await this.findEntry(accountId);
    if (models.length === 0) throw new Error('没有要检测的模型');
    const { uuid } = entry;
    const wasHealthy = entry.isHealthy !== false;
    const checkModel = this.checkModels.get(accountId!) ?? entry.checkModelName ?? DEFAULT_CHECK_MODEL;
    this.probing.set(accountId!, {
      isHealthy: entry.isHealthy,
      errorCount: entry.errorCount,
      lastErrorTime: entry.lastErrorTime,
      lastErrorMessage: entry.lastErrorMessage,
    });

    let lastFailureAt = 0;
    const probeOne = async (model: string): Promise<ModelProbeResult> => {
      let failure: ModelProbeResult | undefined;
      let mismatches = 0;
      for (;;) {
        // 同时把健康标记改回检测前的样子：上一次请求的结果可能把账号标成了不健康（或健康）
        await this.app.updateProvider(uuid, { checkModelName: model, isHealthy: wasHealthy });
        const started = Date.now();
        const check = await this.app.healthCheck(uuid);
        const ms = Date.now() - started;
        if (check.modelName !== model) {
          // 这期间检查模型被别处改动过（例如有人在原生管理界面里操作）：再试一次
          if (++mismatches >= 2) throw new Error(`检查用的模型被改成了 ${check.modelName ?? '未知'}`);
          continue;
        }
        if (check.healthy) return { model, ok: true, ms };
        lastFailureAt = Date.now();
        // 上游偶尔会返回空响应之类的一次性错误：连续两次都失败才算不可用
        if (failure) return failure;
        failure = { model, ok: false, message: (check.message ?? '未知原因').slice(0, 300), ms };
      }
    };

    const results: ModelProbeResult[] = [];
    let restored = false;
    try {
      const others = models.filter((model) => modelBaseName(model) !== modelBaseName(checkModel));
      for (const model of others) results.push(await probeOne(model));
      // 前面失败的检测不该算进账号的错误累计里：等累计窗口过去，收尾这次检查的结果才和平时做一次健康检查一样
      const wait = lastFailureAt + ERROR_WINDOW_MS - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      const last = await probeOne(checkModel);
      restored = true;
      if (others.length < models.length) results.push(last);
      const failed = results.filter((item) => !item.ok).map((item) => item.model);
      console.log(
        `[agent] probed ${results.length} models for account ${accountId}: ${failed.length > 0 ? `failed ${failed.join(', ')}` : 'all ok'}`,
      );
      return { results };
    } catch (error) {
      return { results, error: (error as Error).message.slice(0, 300) };
    } finally {
      if (!restored) {
        await this.app.updateProvider(uuid, { checkModelName: checkModel, isHealthy: wasHealthy }).catch(() => undefined);
      }
      this.probing.delete(accountId!);
    }
  }

  private async findEntry(accountId: string | undefined): Promise<PoolEntry> {
    if (!accountId) throw new Error('指令缺少账号');
    const providers = await this.app.listProviders();
    const entry = (providers[KIRO_PROVIDER_TYPE] ?? []).find(
      (item) => parseManagedCredPath(item.KIRO_OAUTH_CREDS_FILE_PATH) === accountId,
    );
    if (!entry) throw new Error('账号不在节点的号池中');
    return entry;
  }

  private async runCommand(command: NodeCommand): Promise<void> {
    let result: AgentCommandResult;
    try {
      switch (command.type) {
        case 'health-check': {
          const check = await this.withAccount(command.accountId, async () => {
            const entry = await this.findEntry(command.accountId);
            return this.app.healthCheck(entry.uuid);
          });
          result = { id: command.id, ok: check.healthy, message: check.healthy ? '健康' : `不健康：${check.message ?? '未知原因'}` };
          break;
        }
        case 'reset-health': {
          await this.withAccount(command.accountId, async () => {
            const entry = await this.findEntry(command.accountId);
            await this.app.updateProvider(entry.uuid, {
              isHealthy: true,
              needsRefresh: false,
              refreshCount: 0,
              lastErrorMessage: null,
            });
          });
          result = { id: command.id, ok: true, message: '已重置为健康并重新加载凭据' };
          break;
        }
        case 'probe-models': {
          const outcome = await this.withAccount(command.accountId, () =>
            this.probeModels(command.accountId, command.models ?? []),
          );
          result = { id: command.id, ok: outcome.error === undefined, message: outcome.error, probe: outcome.results };
          break;
        }
        case 'restart-container': {
          await restartContainer(this.config.containerName);
          this.app.resetToken();
          result = { id: command.id, ok: true, message: '容器已重启' };
          break;
        }
        default:
          result = { id: command.id, ok: false, message: `不支持的指令 ${(command as NodeCommand).type}` };
      }
    } catch (error) {
      result = { id: command.id, ok: false, message: (error as Error).message.slice(0, 300) };
    }
    this.commandResults.push(result);
    this.state.executedCommands = [...this.state.executedCommands, command.id].slice(-300);
    this.runningCommands.delete(command.id);
    await saveState(this.stateFile, this.state).catch(() => undefined);
  }

  private maybeFetchUsage(requestedAt: string | undefined): void {
    if (this.usageInFlight || Object.keys(this.state.accounts).length === 0) return;
    const last = this.state.usageFetchedAt ? Date.parse(this.state.usageFetchedAt) : 0;
    const requested = requestedAt ? Date.parse(requestedAt) : 0;
    const due = Date.now() - last > USAGE_INTERVAL_MS;
    if (!(requested > last || due || this.usageDirty)) return;
    this.usageInFlight = true;
    this.usageDirty = false;
    void (async () => {
      try {
        if (!(await this.app.health())) return;
        const instances = await this.app.usage();
        const fetchedAt = new Date().toISOString();
        const reports: AgentUsageReport[] = [];
        for (const instance of instances) {
          const accountId = parseManagedCredPath(instance.configFilePath);
          if (!accountId) continue;
          const summary = instance.usage?.summary;
          const usage: AccountUsage = {
            plan: summary?.plan,
            email: instance.usage?.user?.email,
            used: summary?.totalUsed,
            limit: summary?.totalLimit,
            percent: summary?.usedPercent,
            resetAt: summary?.resetAt ?? null,
            items: (instance.usage?.items ?? []).slice(0, 10).map((item) => ({
              label: String(item.label ?? ''),
              used: Number(item.used) || 0,
              limit: Number(item.limit) || 0,
              percent: Number(item.percent) || 0,
              resetAt: item.resetAt ?? null,
              isExpired: item.isExpired,
            })),
            error: instance.success ? null : String(instance.error ?? '查询失败').slice(0, 300),
            fetchedAt,
          };
          reports.push({ accountId, usage });
        }
        this.pendingUsage = { reports, fetchedAt };
        this.state.usageFetchedAt = fetchedAt;
        await saveState(this.stateFile, this.state);
      } catch (error) {
        this.noteError('usage', error);
      } finally {
        this.usageInFlight = false;
      }
    })();
  }
}

/** 号池条目里的模型名单与期望的是否一致（不看顺序） */
function sameModels(current: unknown, desired: string[]): boolean {
  const have = new Set(Array.isArray(current) ? current.map(String) : []);
  return have.size === new Set(desired).size && desired.every((model) => have.has(model));
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { AgentReleasedAccount } from '@kiro-mgmt/shared';

/** 代理在节点本地持久化的状态（root 可读写） */
export interface AgentState {
  /** AIClient2API 管理接口的密码，由代理生成，只存在本机 */
  adminPassword: string;
  /** 密码文件的写法：hash 为 pbkdf2 哈希，plain 为明文（兼容旧版本的回退方案） */
  pwdFormat: 'hash' | 'plain';
  /** 本系统下发到本节点的账号及其凭据版本 */
  accounts: Record<string, { credVersion: number }>;
  /** 已从号池移除、等待控制面确认收到最终凭据的账号 */
  pendingReleased: Record<string, AgentReleasedAccount>;
  /** 运行中的服务已加载的配置哈希 */
  appliedConfigHash?: string;
  usageFetchedAt?: string;
  /** 已执行过的指令 ID，避免重复执行 */
  executedCommands: string[];
}

export async function atomicWrite(file: string, content: string | Buffer, mode = 0o600): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(temp, content, { mode });
  await fs.rename(temp, file);
}

export async function loadState(file: string): Promise<AgentState> {
  try {
    const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as Partial<AgentState>;
    return {
      adminPassword: parsed.adminPassword || randomBytes(24).toString('base64url'),
      pwdFormat: parsed.pwdFormat === 'plain' ? 'plain' : 'hash',
      accounts: parsed.accounts ?? {},
      pendingReleased: parsed.pendingReleased ?? {},
      appliedConfigHash: parsed.appliedConfigHash,
      usageFetchedAt: parsed.usageFetchedAt,
      executedCommands: parsed.executedCommands ?? [],
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn(`[agent] state file unreadable, starting fresh: ${(error as Error).message}`);
    }
    return {
      adminPassword: randomBytes(24).toString('base64url'),
      pwdFormat: 'hash',
      accounts: {},
      pendingReleased: {},
      executedCommands: [],
    };
  }
}

export async function saveState(file: string, state: AgentState): Promise<void> {
  await atomicWrite(file, JSON.stringify(state, null, 2), 0o600);
}

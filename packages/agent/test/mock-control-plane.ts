/**
 * 本地联调用的简易控制面：不依赖 AWS，按 desired.json 给节点代理下发期望状态。
 *
 * 用法：
 *   npx tsx packages/agent/test/mock-control-plane.ts <工作目录> [端口]
 *
 * 工作目录下的 desired.json 描述期望状态（可随时修改，下一次同步生效）：
 *   {
 *     "image": "aiclient2api:local",
 *     "prepullImages": [],
 *     "config": { "REQUIRED_API_KEY": "dev-key", "MODEL_PROVIDER": "claude-kiro-oauth", ... },
 *     "accounts": [{ "accountId": "acc001", "name": "测试账号", "enabled": true, "credVersion": 1, "credential": { ... } }],
 *     "commands": [],
 *     "usageRequestedAt": "2026-01-01T00:00:00.000Z",
 *     "syncIntervalSeconds": 3
 *   }
 * 代理回传的凭据、释放结果、用量、指令结果写入 received.json，最近一次上报写入 last-report.json。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import {
  stableStringify,
  type KiroCredential,
  type NodeCommand,
  type SyncDesiredAccount,
  type SyncRequest,
  type SyncResponse,
} from '@kiro-mgmt/shared';
import { credentialHash, sha256Hex } from '@kiro-mgmt/shared/node';

const workDir = process.argv[2];
const port = Number(process.argv[3] ?? 18080);
if (!workDir) {
  console.error('usage: mock-control-plane.ts <workDir> [port]');
  process.exit(1);
}

interface Desired {
  image?: string;
  prepullImages?: string[];
  config?: Record<string, unknown>;
  accounts?: Array<{ accountId: string; name: string; enabled: boolean; credVersion: number; credential: KiroCredential }>;
  commands?: NodeCommand[];
  usageRequestedAt?: string;
  syncIntervalSeconds?: number;
}

interface Received {
  /** 控制面保存的凭据副本（节点回传后更新） */
  credentials: Record<string, { credVersion: number; credential: KiroCredential }>;
  released: Record<string, unknown>;
  usage: Record<string, unknown>;
  commandResults: unknown[];
}

const desiredFile = join(workDir, 'desired.json');
const receivedFile = join(workDir, 'received.json');

function loadReceived(): Received {
  if (existsSync(receivedFile)) return JSON.parse(readFileSync(receivedFile, 'utf8')) as Received;
  return { credentials: {}, released: {}, usage: {}, commandResults: [] };
}

function handleSync(request: SyncRequest): SyncResponse {
  const desired: Desired = existsSync(desiredFile) ? (JSON.parse(readFileSync(desiredFile, 'utf8')) as Desired) : {};
  const received = loadReceived();

  for (const update of request.credentialUpdates ?? []) {
    const wanted = desired.accounts?.find((account) => account.accountId === update.accountId);
    if (!wanted || wanted.credVersion !== update.credVersion) continue;
    received.credentials[update.accountId] = { credVersion: update.credVersion, credential: update.credential };
    console.log(`  credential update for ${update.accountId} (v${update.credVersion})`);
  }
  for (const released of request.released ?? []) {
    received.released[released.accountId] = { ...released, at: new Date().toISOString() };
    console.log(`  released ${released.accountId} (v${released.credVersion})`);
  }
  for (const item of request.usage ?? []) received.usage[item.accountId] = item.usage;
  for (const result of request.commandResults ?? []) {
    received.commandResults.push(result);
    console.log(`  command result ${JSON.stringify(result)}`);
  }
  writeFileSync(receivedFile, JSON.stringify(received, null, 2));
  writeFileSync(join(workDir, 'last-report.json'), JSON.stringify(request, null, 2));

  const reported = new Map((request.accounts ?? []).map((report) => [report.accountId, report]));
  const accounts: SyncDesiredAccount[] = (desired.accounts ?? []).map((account) => {
    // 同一版本下，节点回传的副本比 desired.json 里的初始凭据新
    const stored = received.credentials[account.accountId];
    const credential = stored && stored.credVersion === account.credVersion ? stored.credential : account.credential;
    const report = reported.get(account.accountId);
    const push = !report || report.credVersion !== account.credVersion || !report.credHash;
    return {
      accountId: account.accountId,
      name: account.name,
      enabled: account.enabled,
      credVersion: account.credVersion,
      credHash: credentialHash(credential),
      ...(push ? { credential } : {}),
    };
  });
  const desiredIds = new Set(accounts.map((account) => account.accountId));
  const config = desired.config ?? {};
  const finished = new Set((received.commandResults as Array<{ id: string }>).map((result) => result.id));

  return {
    nodeId: 'dev',
    serverTime: new Date().toISOString(),
    syncIntervalSeconds: desired.syncIntervalSeconds ?? 3,
    container: {
      image: desired.image,
      prepullImages: desired.prepullImages ?? [],
      config,
      configHash: sha256Hex(stableStringify(config)),
    },
    accounts,
    release: [...reported.keys()].filter((accountId) => !desiredIds.has(accountId)),
    releaseAcked: (request.released ?? []).map((released) => released.accountId),
    usageRequestedAt: desired.usageRequestedAt,
    commands: (desired.commands ?? []).filter((command) => !finished.has(command.id)),
  };
}

createServer((req, res) => {
  if (req.method !== 'POST' || req.url !== '/agent/sync') {
    res.writeHead(404).end();
    return;
  }
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    try {
      const request = JSON.parse(Buffer.concat(chunks).toString('utf8')) as SyncRequest;
      const container = request.container;
      console.log(
        `[sync] container=${container.state}${container.healthy ? '/healthy' : ''}${container.apiReady ? '/api' : ''} image=${container.image ?? '-'} ` +
          `accounts=${(request.accounts ?? []).map((a) => `${a.accountId}:v${a.credVersion}${a.inPool ? ':pool' : ''}${a.isDisabled ? ':disabled' : ''}`).join(',') || '-'} ` +
          `active=${request.activeRequests} errors=${(request.errors ?? []).length}`,
      );
      for (const line of request.errors ?? []) console.log(`  error: ${line}`);
      const response = handleSync(request);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(response));
    } catch (error) {
      console.error(error);
      res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: String(error) }));
    }
  });
}).listen(port, '127.0.0.1', () => console.log(`mock control plane on http://127.0.0.1:${port}, work dir ${workDir}`));

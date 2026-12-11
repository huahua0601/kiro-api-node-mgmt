import { readFileSync } from 'node:fs';
import { AGENT_VERSION, NodeAgent, type AgentConfig } from './agent';

/**
 * 节点代理入口。
 * 每隔一段时间向控制面同步一次：上报节点、容器与账号状态，取回期望状态并执行。
 * 只发起出站 HTTPS 请求，节点不需要开放任何管理端口。
 */

const CONFIG_PATH = process.env.KIRO_AGENT_CONFIG ?? '/etc/kiro-node-agent/config.json';

function loadConfig(): AgentConfig {
  const raw = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) as Partial<AgentConfig>;
  if (!raw.apiUrl) throw new Error(`apiUrl is missing in ${CONFIG_PATH}`);
  const auth = raw.auth === 'none' ? 'none' : 'iam';
  return {
    apiUrl: raw.apiUrl,
    region: raw.region ?? 'us-east-1',
    dataDir: raw.dataDir ?? '/var/lib/kiro-node',
    containerName: raw.containerName ?? 'aiclient2api',
    hostPort: raw.hostPort ?? 3000,
    bind: raw.bind ?? '0.0.0.0',
    auth,
    nodeId: raw.nodeId,
    logDriver: raw.logDriver ?? (auth === 'iam' ? 'awslogs' : 'json-file'),
    selfUpdate: raw.selfUpdate ?? auth === 'iam',
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main(): Promise<void> {
  if (process.argv.includes('--version')) {
    console.log(AGENT_VERSION);
    return;
  }
  const agent = new NodeAgent(loadConfig());
  await agent.init();

  let failures = 0;
  for (;;) {
    let waitSeconds: number;
    try {
      waitSeconds = await agent.cycle();
      if (failures > 0) console.log('[agent] sync recovered');
      failures = 0;
    } catch (error) {
      failures++;
      waitSeconds = Math.min(5 * 2 ** Math.min(failures - 1, 4), 60);
      console.error(`[agent] sync failed (${failures}): ${(error as Error).message}; retrying in ${waitSeconds}s`);
    }
    // 加一点抖动，避免所有节点在同一时刻请求
    await sleep(waitSeconds * 1000 + Math.random() * 500);
  }
}

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
process.on('unhandledRejection', (reason) => console.error('[agent] unhandled rejection', reason));

main().catch((error) => {
  console.error('[agent] fatal', error);
  process.exit(1);
});

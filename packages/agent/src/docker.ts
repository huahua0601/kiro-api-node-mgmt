import { execFile } from 'node:child_process';
import type { ContainerState } from '@kiro-mgmt/shared';

/** 通过 docker 命令行管理 AIClient2API 容器。参数以数组传入，不经过 shell。 */

export const IMAGE_LABEL = 'kiro-mgmt.image';

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function run(command: string, args: string[], timeoutMs = 60_000): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? ((error as { code: number }).code) : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) || (error ? error.message : '') });
    });
  });
}

async function docker(args: string[], timeoutMs?: number): Promise<string> {
  const result = await run('docker', args, timeoutMs);
  if (result.code !== 0) {
    throw new Error(`docker ${args[0]} failed: ${result.stderr.trim().split('\n').slice(-2).join(' ').slice(0, 300)}`);
  }
  return result.stdout;
}

export interface ContainerInfo {
  state: ContainerState;
  /** 创建容器时记录在标签里的镜像地址 */
  image?: string;
  startedAt?: string;
  restartCount: number;
}

export async function inspectContainer(name: string): Promise<ContainerInfo> {
  const result = await run('docker', ['inspect', '--type', 'container', name]);
  if (result.code !== 0) {
    if (/no such/i.test(result.stderr)) return { state: 'absent', restartCount: 0 };
    throw new Error(`docker inspect failed: ${result.stderr.trim().slice(0, 300)}`);
  }
  const [info] = JSON.parse(result.stdout) as Array<{
    State?: { Status?: string; StartedAt?: string };
    Config?: { Labels?: Record<string, string>; Image?: string };
    RestartCount?: number;
  }>;
  const status = info?.State?.Status ?? 'unknown';
  const known: ContainerState[] = ['created', 'running', 'restarting', 'exited', 'paused', 'dead'];
  return {
    state: known.includes(status as ContainerState) ? (status as ContainerState) : 'unknown',
    image: info?.Config?.Labels?.[IMAGE_LABEL] ?? info?.Config?.Image,
    startedAt: info?.State?.StartedAt,
    restartCount: info?.RestartCount ?? 0,
  };
}

export async function imageExists(ref: string): Promise<boolean> {
  const result = await run('docker', ['image', 'inspect', '--format', '{{.Id}}', ref]);
  return result.code === 0;
}

export async function pullImage(ref: string): Promise<void> {
  await docker(['pull', '--quiet', ref], 15 * 60_000);
}

export interface RunOptions {
  name: string;
  image: string;
  bind: string;
  hostPort: number;
  configsDir: string;
  logDriver: 'awslogs' | 'json-file';
  region?: string;
  logGroup?: string;
  logStream?: string;
}

export async function runContainer(options: RunOptions): Promise<void> {
  const args = [
    'run',
    '-d',
    '--name',
    options.name,
    '--restart',
    'unless-stopped',
    '-p',
    `${options.bind}:${options.hostPort}:3000`,
    '-v',
    `${options.configsDir}:/app/configs`,
    '--label',
    `${IMAGE_LABEL}=${options.image}`,
  ];
  if (options.logDriver === 'awslogs' && options.logGroup && options.region) {
    args.push(
      '--log-driver',
      'awslogs',
      '--log-opt',
      `awslogs-region=${options.region}`,
      '--log-opt',
      `awslogs-group=${options.logGroup}`,
      '--log-opt',
      `awslogs-stream=${options.logStream ?? options.name}`,
      // 日志投递不畅时丢日志而不是阻塞服务
      '--log-opt',
      'mode=non-blocking',
      '--log-opt',
      'max-buffer-size=8m',
    );
  } else {
    args.push('--log-driver', 'json-file', '--log-opt', 'max-size=20m', '--log-opt', 'max-file=3');
  }
  args.push(options.image);
  await docker(args, 120_000);
}

export async function removeContainer(name: string): Promise<void> {
  const stop = await run('docker', ['stop', '-t', '20', name], 60_000);
  if (stop.code !== 0 && !/no such/i.test(stop.stderr)) {
    console.warn(`docker stop failed: ${stop.stderr.trim().slice(0, 200)}`);
  }
  const remove = await run('docker', ['rm', '-f', name], 60_000);
  if (remove.code !== 0 && !/no such/i.test(remove.stderr)) {
    throw new Error(`docker rm failed: ${remove.stderr.trim().slice(0, 300)}`);
  }
}

export async function startContainer(name: string): Promise<void> {
  await docker(['start', name], 60_000);
}

export async function restartContainer(name: string): Promise<void> {
  await docker(['restart', '-t', '20', name], 90_000);
}

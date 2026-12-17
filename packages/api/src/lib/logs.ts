import {
  CloudWatchLogsClient,
  FilterLogEventsCommand,
  GetLogEventsCommand,
} from '@aws-sdk/client-cloudwatch-logs';
import type { LogLine } from '@kiro-mgmt/shared';
import { env } from './env';
import { badRequest } from './http';

const logs = new CloudWatchLogsClient({});
const HEALTH_CHECK_LINE = /Received request: GET \S+\/health$/;
/** 搜索的时间上限：要给接口的 29 秒超时留出余量 */
const FILTER_BUDGET_MS = 20_000;

/**
 * 读取节点容器日志（Docker awslogs 驱动写入，日志流名即实例 ID）。
 * 返回时间窗口内最新的若干行，按时间正序。
 */
export async function readContainerLogs(
  nodeId: string,
  options: { minutes: number; limit: number; filter?: string; includeHealthChecks?: boolean },
): Promise<LogLine[]> {
  const startTime = Date.now() - options.minutes * 60_000;
  try {
    if (!options.filter) {
      // ALB 与节点代理的健康检查每分钟会产生十几行日志，默认隐藏；为此多取一些再筛
      const page = await logs.send(
        new GetLogEventsCommand({
          logGroupName: env.containerLogGroup,
          logStreamName: nodeId,
          startTime,
          startFromHead: false,
          limit: options.includeHealthChecks ? options.limit : Math.min(options.limit * 4, 10_000),
        }),
      );
      const lines = (page.events ?? []).map((event) => ({ ts: event.timestamp ?? 0, message: event.message ?? '' }));
      const kept = options.includeHealthChecks ? lines : lines.filter((line) => !HEALTH_CHECK_LINE.test(line.message));
      return kept.slice(-options.limit);
    }
    // 过滤模式：按词组匹配，取窗口内最后的若干条
    const pattern = `"${options.filter.replace(/["\\]/g, ' ')}"`;
    const lines: LogLine[] = [];
    const deadline = Date.now() + FILTER_BUDGET_MS;
    let nextToken: string | undefined;
    for (let pageCount = 0; pageCount < 10; pageCount++) {
      // 时间范围大、日志多时 CloudWatch 的搜索很慢：与其让整个请求超时，不如明确告知
      if (Date.now() > deadline) throw badRequest('这个时间范围内的日志太多，搜索超时了，请缩短时间范围后重试');
      const page = await logs.send(
        new FilterLogEventsCommand({
          logGroupName: env.containerLogGroup,
          logStreamNames: [nodeId],
          startTime,
          filterPattern: pattern,
          nextToken,
        }),
      );
      for (const event of page.events ?? []) lines.push({ ts: event.timestamp ?? 0, message: event.message ?? '' });
      nextToken = page.nextToken;
      if (!nextToken) break;
    }
    return lines.slice(-options.limit);
  } catch (error) {
    if ((error as { name?: string }).name === 'ResourceNotFoundException') return [];
    throw error;
  }
}

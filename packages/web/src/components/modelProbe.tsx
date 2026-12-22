import { CheckCircleFilled, CloseCircleFilled, LoadingOutlined } from '@ant-design/icons';
import type { AccountView, ModelProbeResult } from '@kiro-mgmt/shared';
import { Space, Tooltip, Typography } from 'antd';
import { formatNumber, formatTime, fromNow } from '../lib/format';

const OK_COLOR = '#52c41a';
const FAILED_COLOR = '#ff4d4f';

/** 常见失败原因的白话解释；认不出来的原因只显示节点返回的原文 */
function failureHint(message: string | undefined): string | undefined {
  if (!message) return undefined;
  if (/\b(401|403)\b|AccessDenied|not authorized|Unauthorized|Forbidden/i.test(message)) {
    return '账号没有调用权限，多半是账号本身的问题';
  }
  if (/status code 400/i.test(message)) return 'Kiro 拒绝了这个模型，通常是组织管理员没有给这个账号开放它';
  if (/empty response/i.test(message)) return 'Kiro 对这个模型返回了空响应，这个账号调用它时拿不到内容';
  if (/\b429\b|quota|rate limit|throttl/i.test(message)) return '被限流或额度用完，可以稍后重新检测';
  return undefined;
}

/** 一个模型的检测结论；没测过时显示“未检测” */
export function ProbeResult({ result, showMessage }: { result: ModelProbeResult | undefined; showMessage?: boolean }) {
  if (!result) return <Typography.Text type="secondary">未检测</Typography.Text>;
  if (result.ok) {
    return (
      <Tooltip title={result.ms !== undefined ? `请求耗时 ${formatNumber(result.ms / 1000, 1)} 秒` : undefined}>
        <Space size={4}>
          <CheckCircleFilled style={{ color: OK_COLOR }} />
          <span>可用</span>
        </Space>
      </Tooltip>
    );
  }
  const failed = (
    <Space size={4}>
      <CloseCircleFilled style={{ color: FAILED_COLOR }} />
      <Typography.Text type="danger">不可用</Typography.Text>
    </Space>
  );
  const hint = failureHint(result.message);
  if (!showMessage) {
    return (
      <Tooltip
        title={
          <>
            {hint ? <div>{hint}</div> : null}
            <div>{result.message}</div>
          </>
        }
      >
        {failed}
      </Tooltip>
    );
  }
  return (
    <div>
      {failed}
      {hint ? <div style={{ fontSize: 12 }}>{hint}</div> : null}
      {result.message ? (
        <div>
          <Typography.Text type="secondary" style={{ fontSize: 12, overflowWrap: 'anywhere' }}>
            {result.message}
          </Typography.Text>
        </div>
      ) : null}
    </div>
  );
}

/** 账号最近一次模型检测的情况：进行中、什么时候测的、有没有测完 */
export function ProbeStatus({ account }: { account: AccountView }) {
  const probe = account.modelProbe;
  if (account.probing) {
    return (
      <Space size={6}>
        <LoadingOutlined />
        <span>正在检测，每个账号约需 1 分钟，结果出来后这里会自动更新</span>
      </Space>
    );
  }
  if (!probe) return <Typography.Text type="secondary">还没有检测过</Typography.Text>;
  // 发起后一直没有结果：指令没有送到节点，或节点在这期间被重启、终止
  const lost = probe.finishedAt === undefined || probe.finishedAt < probe.requestedAt;
  return (
    <span>
      {probe.finishedAt ? (
        <Tooltip title={formatTime(probe.finishedAt)}>
          <span>上次检测完成于 {fromNow(probe.finishedAt)}</span>
        </Tooltip>
      ) : null}
      {probe.error ? <Typography.Text type="danger">，没有测完：{probe.error}</Typography.Text> : null}
      {lost ? (
        <Typography.Text type="warning">
          {probe.finishedAt ? '；' : ''}
          {formatTime(probe.requestedAt)} 发起的检测没有返回结果，可以重新检测
        </Typography.Text>
      ) : null}
    </span>
  );
}

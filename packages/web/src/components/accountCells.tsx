import { LoadingOutlined, WarningOutlined } from '@ant-design/icons';
import { probeSummary, type AccountUsage, type AccountView } from '@kiro-mgmt/shared';
import { Popover, Progress, Space, Tag, Tooltip, Typography, type TableColumnsType } from 'antd';
import { Link } from 'react-router-dom';
import { EMPTY, clampPercent, formatNumber, formatTime, fromNow, isPast } from '../lib/format';
import { authMethodText } from '../lib/labels';
import { TimeAgo } from './common';
import { HealthTag } from './tags';

/** 用量百分比：优先按 used / limit 计算，否则用接口给的 percent */
export function usagePercent(usage: AccountUsage | undefined): number | undefined {
  if (!usage) return undefined;
  if (usage.used !== undefined && usage.limit !== undefined && usage.limit > 0) {
    return (usage.used / usage.limit) * 100;
  }
  return usage.percent;
}

function barColor(percent: number): string | undefined {
  if (percent >= 90) return '#ff4d4f';
  if (percent >= 70) return '#faad14';
  return undefined;
}

export function UsageDetails({ usage }: { usage: AccountUsage }) {
  const percent = usagePercent(usage);
  return (
    <div className="usage-details">
      {usage.error ? <Typography.Paragraph type="danger">查询失败：{usage.error}</Typography.Paragraph> : null}
      <div>
        额度：{formatNumber(usage.used)} / {formatNumber(usage.limit)}
        {percent !== undefined ? `（${formatNumber(percent, 1)}%）` : ''}
      </div>
      {usage.plan ? <div>套餐：{usage.plan}</div> : null}
      {usage.email ? <div>邮箱：{usage.email}</div> : null}
      {usage.resetAt ? <div>重置时间：{formatTime(usage.resetAt)}</div> : null}
      {usage.items && usage.items.length > 0 ? (
        <div style={{ marginTop: 8 }}>
          {usage.items.map((item) => (
            <div key={item.label}>
              {item.label}：{formatNumber(item.used)} / {formatNumber(item.limit)}（{formatNumber(item.percent, 1)}%）
              {item.isExpired ? '，已过期' : item.resetAt ? `，${fromNow(item.resetAt)}重置` : ''}
            </div>
          ))}
        </div>
      ) : null}
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        查询于 {formatTime(usage.fetchedAt)}
      </Typography.Text>
    </div>
  );
}

/** Kiro 额度用量：进度条、已用 / 上限、套餐、重置时间；查询失败时显示错误 */
export function UsageCell({ usage }: { usage: AccountUsage | undefined }) {
  if (!usage) return <>{EMPTY}</>;
  const percent = usagePercent(usage);
  const hasNumbers = usage.used !== undefined || usage.limit !== undefined;
  return (
    <Popover title="用量详情" content={<UsageDetails usage={usage} />}>
      <div className="usage-cell">
        {percent !== undefined ? (
          <Progress
            percent={clampPercent(percent)}
            size="small"
            showInfo={false}
            strokeColor={barColor(percent)}
            aria-label="用量"
          />
        ) : null}
        <Space size={6} wrap>
          {hasNumbers ? (
            <span>
              {formatNumber(usage.used)} / {formatNumber(usage.limit)}
            </span>
          ) : null}
          {usage.plan ? <Tag>{usage.plan}</Tag> : null}
        </Space>
        {usage.resetAt ? (
          <div>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {isPast(usage.resetAt) ? `${fromNow(usage.resetAt)}已重置` : `${fromNow(usage.resetAt)}重置`}
            </Typography.Text>
          </div>
        ) : null}
        {usage.error ? (
          <Typography.Text type="danger" ellipsis style={{ fontSize: 12, maxWidth: 200 }}>
            <WarningOutlined /> {usage.error}
          </Typography.Text>
        ) : null}
      </div>
    </Popover>
  );
}

export function TokenExpiryCell({ value }: { value: string | undefined }) {
  if (!value) return <>{EMPTY}</>;
  const expired = isPast(value);
  return (
    <Tooltip title={formatTime(value)}>
      <Typography.Text type={expired ? 'warning' : undefined}>
        {expired ? `已过期（${fromNow(value)}）` : fromNow(value)}
      </Typography.Text>
    </Tooltip>
  );
}

/**
 * 账号可以处理的模型：没有禁用任何模型时显示“全部”，否则显示禁用了几个。
 * 模型检测发现有模型不可用、但还没有禁用时另外提示。
 */
export function AccountModelsCell({ account }: { account: AccountView }) {
  const blocked = account.blockedModels ?? [];
  const summary = probeSummary(account);
  const failing = summary?.failedAllowed ?? [];
  return (
    <Space size={4} wrap>
      {blocked.length === 0 ? (
        <Typography.Text type="secondary">全部</Typography.Text>
      ) : (
        <Tooltip
          title={
            <>
              <div>不让这个账号处理：</div>
              {blocked.map((model) => (
                <div key={model} className="mono">
                  {model}
                </div>
              ))}
            </>
          }
        >
          <Tag color="warning" style={{ marginInlineEnd: 0 }}>
            禁用 {blocked.length} 个
          </Tag>
        </Tooltip>
      )}
      {failing.length > 0 ? (
        <Tooltip
          title={
            <>
              <div>
                {summary?.allFailed
                  ? '检测时所有模型都不可用，多半是账号本身的问题（凭据、额度）：'
                  : '检测发现这些模型不可用，但还没有禁用：'}
              </div>
              {failing.map((model) => (
                <div key={model} className="mono">
                  {model}
                </div>
              ))}
              <div>检测于 {formatTime(account.modelProbe?.finishedAt)}</div>
            </>
          }
        >
          <Tag color="error" style={{ marginInlineEnd: 0 }}>
            {failing.length} 个不可用
          </Tag>
        </Tooltip>
      ) : null}
      {account.probing ? (
        <Tooltip title="正在检测模型">
          <LoadingOutlined aria-label="正在检测模型" />
        </Tooltip>
      ) : null}
    </Space>
  );
}

function nodeLink(nodeId: string, name: string | undefined) {
  return (
    <Link to={`/nodes/${encodeURIComponent(nodeId)}`} title={nodeId}>
      {name || <span className="mono">{nodeId}</span>}
    </Link>
  );
}

/** 所在节点；迁移中显示“原节点 → 目标节点” */
export function AccountNodeCell({ account }: { account: AccountView }) {
  const current = account.nodeId ? (
    nodeLink(account.nodeId, account.nodeName)
  ) : (
    <Typography.Text type="secondary">未分配</Typography.Text>
  );
  if (account.health !== 'migrating') return current;
  return (
    <Space size={4} wrap>
      {current}
      <span>→</span>
      {account.targetNodeId ? (
        nodeLink(account.targetNodeId, account.targetNodeName)
      ) : (
        <Typography.Text type="secondary">取消分配</Typography.Text>
      )}
    </Space>
  );
}

const byText = (a: string | undefined, b: string | undefined) => (a ?? '').localeCompare(b ?? '', 'zh-CN');
const byTime = (a: string | null | undefined, b: string | null | undefined) =>
  (a ? Date.parse(a) : 0) - (b ? Date.parse(b) : 0);

interface AccountColumnOptions {
  showNode: boolean;
  /** 点击账号名称时打开账号详情；不传则跳转到账号页并打开详情 */
  onOpen?: (account: AccountView) => void;
}

/** 账号表格的数据列（不含操作列），账号页与节点详情页共用 */
export function accountColumns(options: AccountColumnOptions): TableColumnsType<AccountView> {
  const { onOpen } = options;
  const columns: TableColumnsType<AccountView> = [
    {
      title: '名称',
      key: 'name',
      sorter: (a, b) => byText(a.name, b.name),
      render: (_value, account) => (
        <div>
          {onOpen ? (
            <Typography.Link strong title="查看账号详情" onClick={() => onOpen(account)}>
              {account.name}
            </Typography.Link>
          ) : (
            <Link to={`/accounts?account=${encodeURIComponent(account.accountId)}`} title="查看账号详情">
              <strong>{account.name}</strong>
            </Link>
          )}
          {account.note ? (
            <div>
              <Typography.Text type="secondary" ellipsis style={{ fontSize: 12, maxWidth: 220 }} title={account.note}>
                {account.note}
              </Typography.Text>
            </div>
          ) : null}
        </div>
      ),
    },
    {
      title: '邮箱',
      key: 'email',
      sorter: (a, b) => byText(a.email ?? a.usage?.email, b.email ?? b.usage?.email),
      render: (_value, account) => account.email ?? account.usage?.email ?? EMPTY,
    },
    { title: '登录方式', key: 'authMethod', render: (_value, account) => authMethodText(account.authMethod) },
    { title: '状态', key: 'health', render: (_value, account) => <HealthTag account={account} /> },
  ];
  if (options.showNode) {
    columns.push({ title: '所在节点', key: 'node', render: (_value, account) => <AccountNodeCell account={account} /> });
  }
  columns.push(
    {
      title: '可用模型',
      key: 'models',
      sorter: (a, b) => (a.blockedModels?.length ?? 0) - (b.blockedModels?.length ?? 0),
      render: (_value, account) => <AccountModelsCell account={account} />,
    },
    {
      title: '用量',
      key: 'usage',
      width: 220,
      sorter: (a, b) => (usagePercent(a.usage) ?? -1) - (usagePercent(b.usage) ?? -1),
      render: (_value, account) => <UsageCell usage={account.usage} />,
    },
    {
      title: '令牌到期',
      key: 'tokenExpiresAt',
      sorter: (a, b) => byTime(a.tokenExpiresAt, b.tokenExpiresAt),
      render: (_value, account) => <TokenExpiryCell value={account.tokenExpiresAt} />,
    },
    {
      title: '最近使用',
      key: 'lastUsed',
      sorter: (a, b) => byTime(a.nodeStatus?.lastUsed, b.nodeStatus?.lastUsed),
      render: (_value, account) => <TimeAgo value={account.nodeStatus?.lastUsed} />,
    },
    {
      title: '请求数',
      key: 'usageCount',
      align: 'right',
      sorter: (a, b) => (a.nodeStatus?.usageCount ?? 0) - (b.nodeStatus?.usageCount ?? 0),
      render: (_value, account) => formatNumber(account.nodeStatus?.usageCount, 0),
    },
  );
  return columns;
}

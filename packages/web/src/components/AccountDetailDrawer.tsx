import { DownOutlined, ExperimentOutlined } from '@ant-design/icons';
import { probeSummary, type AccountView, type ModelGroup, type ModelProbeResult, type NodeView } from '@kiro-mgmt/shared';
import {
  Alert,
  Button,
  Descriptions,
  Drawer,
  Dropdown,
  Flex,
  Result,
  Skeleton,
  Space,
  Table,
  Tag,
  Typography,
  type DescriptionsProps,
  type TableColumnsType,
} from 'antd';
import { useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useBlockFailedModels, useEvents } from '../api/hooks';
import { EMPTY, formatNumber, formatTime } from '../lib/format';
import { ACCOUNT_SOURCE, authMethodText } from '../lib/labels';
import { accountMenuItems, nodeActionBlocker, type AccountAction } from './accountActions';
import { AccountNodeCell, TokenExpiryCell, UsageDetails } from './accountCells';
import { modelCatalog } from './AccountModelsForm';
import { CopyableText, QueryError, TimeAgo } from './common';
import { EventsTable } from './EventsTable';
import { ProbeResult, ProbeStatus } from './modelProbe';
import { HealthTag } from './tags';

type DescriptionItems = NonNullable<DescriptionsProps['items']>;

const RECENT_EVENTS = 20;

function item(label: string, children: ReactNode): DescriptionItems[number] {
  return { key: label, label, children: children ?? EMPTY };
}

function time(value: string | null | undefined): ReactNode {
  if (!value) return EMPTY;
  return (
    <span>
      {formatTime(value)}（<TimeAgo value={value} />）
    </span>
  );
}

function Section({ title, extra, children }: { title: string; extra?: ReactNode; children: ReactNode }) {
  return (
    <section className="detail-section">
      <Flex justify="space-between" align="center" gap={8} wrap className="detail-section-head">
        <Typography.Title level={5} style={{ margin: 0 }}>
          {title}
        </Typography.Title>
        {extra}
      </Flex>
      {children}
    </section>
  );
}

interface ModelRow extends ModelGroup {
  blocked: boolean;
  result: ModelProbeResult | undefined;
}

const MODEL_COLUMNS: TableColumnsType<ModelRow> = [
  {
    title: '模型',
    key: 'name',
    render: (_value, row) => {
      const aliases = row.ids.filter((id) => id !== row.name);
      return (
        <div>
          <span className="mono">{row.name}</span>
          {aliases.length > 0 ? (
            <div>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                含 {aliases.join('、')}
              </Typography.Text>
            </div>
          ) : null}
        </div>
      );
    },
  },
  {
    title: '设置',
    key: 'blocked',
    width: 90,
    render: (_value, row) => (row.blocked ? <Tag color="warning">已禁用</Tag> : '可用'),
  },
  {
    title: '检测结果',
    key: 'result',
    width: 260,
    render: (_value, row) => <ProbeResult result={row.result} showMessage />,
  },
];

function ModelsSection({ account, nodes, onAction }: DetailProps) {
  const blockFailed = useBlockFailedModels();
  const summary = probeSummary(account);
  const blocker = nodeActionBlocker(account);

  const rows = useMemo<ModelRow[]>(() => {
    const blocked = new Set(account.blockedModels ?? []);
    const results = new Map((account.modelProbe?.results ?? []).map((result) => [result.model, result]));
    return modelCatalog(nodes, [account]).map((group) => ({
      ...group,
      blocked: blocked.has(group.name),
      result: results.get(group.name),
    }));
  }, [account, nodes]);

  return (
    <Section
      title="模型"
      extra={
        <Space size={8}>
          <Button
            size="small"
            icon={<ExperimentOutlined />}
            loading={account.probing}
            disabled={blocker !== undefined || account.probing}
            title={blocker ?? '用这个账号向每个模型各发一次最小请求，会消耗少量额度'}
            onClick={() => onAction('probe-models', account)}
          >
            {account.probing ? '检测中' : '检测模型'}
          </Button>
          <Button size="small" onClick={() => onAction('models', account)}>
            调整可用模型
          </Button>
        </Space>
      }
    >
      <div style={{ marginBottom: 8 }}>
        <ProbeStatus account={account} />
      </div>
      {summary?.allFailed ? (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 8 }}
          title="所有模型都检测失败"
          description="多半是账号本身的问题（凭据失效、额度用完），不是个别模型的问题。请先看上面的最近错误和用量，或做一次健康检查。"
        />
      ) : summary && summary.failedAllowed.length > 0 ? (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 8 }}
          title={`${summary.failedAllowed.length} 个模型不可用，但还没有禁用`}
          description="请求分到这个账号、又用到这些模型时会出错。禁用后，这类请求会交给其他账号处理。"
          action={
            <Button
              size="small"
              type="primary"
              loading={blockFailed.isPending}
              onClick={() => blockFailed.mutate([{ accountId: account.accountId, models: summary.failedAllowed }])}
            >
              禁用这 {summary.failedAllowed.length} 个模型
            </Button>
          }
        />
      ) : null}
      {summary && summary.recovered.length > 0 ? (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 8 }}
          title={`已禁用的模型里有 ${summary.recovered.length} 个检测可用`}
          description={
            <>
              <span className="mono">{summary.recovered.join('、')}</span>
              。需要恢复时点“调整可用模型”。
            </>
          }
        />
      ) : null}
      <Table<ModelRow>
        rowKey="name"
        size="small"
        columns={MODEL_COLUMNS}
        dataSource={rows}
        pagination={false}
        locale={{ emptyText: '还没有节点上报模型清单' }}
      />
    </Section>
  );
}

function EventsSection({ account, nodes }: { account: AccountView; nodes: NodeView[] | undefined }) {
  const query = useMemo(() => ({ limit: RECENT_EVENTS, accountId: account.accountId }), [account.accountId]);
  const events = useEvents(query);
  const nodeNames = useMemo(() => new Map((nodes ?? []).map((node) => [node.nodeId, node.name || node.nodeId])), [nodes]);
  return (
    <Section
      title="最近事件"
      extra={<Link to={`/events?accountId=${encodeURIComponent(account.accountId)}`}>全部事件</Link>}
    >
      {events.isError ? <QueryError error={events.error} onRetry={() => void events.refetch()} /> : null}
      <EventsTable
        events={events.data?.events}
        loading={events.isPending}
        nodeNames={nodeNames}
        hideAccount
        pageSize={false}
        emptyText="这个账号暂无事件"
      />
    </Section>
  );
}

interface DetailProps {
  account: AccountView;
  nodes: NodeView[] | undefined;
  onAction: (action: AccountAction, account: AccountView) => void;
}

function AccountDetail({ account, nodes, onAction }: DetailProps) {
  // 账号迁走后，原节点上报的状态不再代表它现在的情况
  const status = account.nodeStatus?.nodeId === account.nodeId ? account.nodeStatus : undefined;
  return (
    <>
      {account.health === 'unhealthy' ? (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 16 }}
          title="账号被节点标记为不健康，不再接收请求"
          description={
            <>
              <div style={{ overflowWrap: 'anywhere' }}>{status?.lastErrorMessage ?? '节点没有给出原因'}</div>
              <div>问题解决后，可在“操作”里做一次健康检查或重置健康状态。</div>
            </>
          }
        />
      ) : null}

      <Descriptions
        size="small"
        bordered
        column={{ xs: 1, md: 2 }}
        items={[
          item('账号 ID', <CopyableText text={account.accountId} />),
          item('状态', <HealthTag account={account} />),
          item('邮箱', account.email ?? account.usage?.email),
          item('登录方式', authMethodText(account.authMethod)),
          item('所在节点', <AccountNodeCell account={account} />),
          item('区域', account.region),
          item('导入方式', ACCOUNT_SOURCE[account.source] ?? account.source),
          item('创建时间', formatTime(account.createdAt)),
          item('凭据更新', time(account.credUpdatedAt)),
          item('令牌到期', <TokenExpiryCell value={account.tokenExpiresAt} />),
          { ...item('备注', account.note), span: 'filled' },
        ]}
      />

      <Section title="运行状态">
        <Descriptions
          size="small"
          bordered
          column={{ xs: 1, md: 2 }}
          items={[
            item('最近使用', time(status?.lastUsed)),
            item('请求数', formatNumber(status?.usageCount, 0)),
            item('处理中的请求', formatNumber(status?.activeRequests, 0)),
            item('状态上报', time(status?.reportedAt)),
            {
              ...item(
                '最近错误',
                status?.lastErrorMessage ? (
                  <div>
                    <Typography.Text type="danger" style={{ overflowWrap: 'anywhere' }}>
                      {status.lastErrorMessage}
                    </Typography.Text>
                    <div>
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        {status.lastErrorTime ? `${formatTime(status.lastErrorTime)}` : ''}
                        {status.errorCount ? `${status.lastErrorTime ? ' · ' : ''}连续出错 ${status.errorCount} 次` : ''}
                      </Typography.Text>
                    </div>
                  </div>
                ) : (
                  '无'
                ),
              ),
              span: 'filled',
            },
          ]}
        />
      </Section>

      <Section title="用量">
        {account.usage ? (
          <UsageDetails usage={account.usage} />
        ) : (
          <Typography.Text type="secondary">还没有用量数据。账号加载到节点后会自动查询。</Typography.Text>
        )}
      </Section>

      <ModelsSection account={account} nodes={nodes} onAction={onAction} />
      <EventsSection account={account} nodes={nodes} />
    </>
  );
}

interface AccountDetailDrawerProps {
  open: boolean;
  /** 要显示的账号；账号列表已加载而没有找到时为 undefined */
  account: AccountView | undefined;
  /** 账号列表还在加载 */
  loading: boolean;
  nodes: NodeView[] | undefined;
  onClose: () => void;
  onAction: (action: AccountAction, account: AccountView) => void;
}

/** 账号详情：基本信息、运行状态与最近错误、用量、各模型的设置与检测结果、最近事件 */
export function AccountDetailDrawer({ open, account: current, loading, nodes, onClose, onAction }: AccountDetailDrawerProps) {
  // 关闭动画期间继续显示刚才的账号
  const [account, setAccount] = useState(current);
  if (open && account !== current) setAccount(current);
  return (
    <Drawer
      open={open}
      size={820}
      destroyOnHidden
      onClose={onClose}
      title={
        account ? (
          <Space size={8} wrap>
            <span>{account.name}</span>
            <HealthTag account={account} />
          </Space>
        ) : (
          '账号详情'
        )
      }
      extra={
        account ? (
          <Dropdown
            trigger={['click']}
            placement="bottomRight"
            menu={{ items: accountMenuItems(account), onClick: ({ key }) => onAction(key as AccountAction, account) }}
          >
            <Button icon={<DownOutlined />} iconPlacement="end">
              操作
            </Button>
          </Dropdown>
        ) : null
      }
    >
      {account ? (
        <AccountDetail account={account} nodes={nodes} onAction={onAction} />
      ) : loading ? (
        <Skeleton active paragraph={{ rows: 10 }} />
      ) : (
        <Result status="404" title="账号不存在" subTitle="它可能已经被删除。" />
      )}
    </Drawer>
  );
}

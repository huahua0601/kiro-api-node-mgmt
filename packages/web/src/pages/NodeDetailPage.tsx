import { ArrowLeftOutlined, ReloadOutlined } from '@ant-design/icons';
import { APP_PORT, type AccountView, type NodeView } from '@kiro-mgmt/shared';
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Descriptions,
  Flex,
  Input,
  Result,
  Select,
  Skeleton,
  Space,
  Switch,
  Table,
  Tabs,
  Tag,
  Tooltip,
  Typography,
  type DescriptionsProps,
} from 'antd';
import dayjs from 'dayjs';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ApiError } from '../api/client';
import { useNode, useNodeLogs, useUpdateNode } from '../api/hooks';
import { accountColumns } from '../components/accountCells';
import { CodeBlock, CopyableText, CopyButton, Hint, QueryError, TimeAgo } from '../components/common';
import { EventsTable } from '../components/EventsTable';
import { NODE_NAME_MAX, NodeActionsMenu } from '../components/NodeActions';
import { NodeImageCell, NodeStatusCell, memoryUsedPercent } from '../components/nodeCells';
import { LbStateTag, NodeStatusTag } from '../components/tags';
import { useConfig } from '../config';
import { EMPTY, formatNumber, formatTime } from '../lib/format';
import { CONTAINER_STATE, EC2_STATE, OP_TYPE, opStepText } from '../lib/labels';

type DescriptionItems = NonNullable<DescriptionsProps['items']>;

const DESCRIPTION_COLUMNS = { xs: 1, md: 2, xxl: 3 };
const LOG_LIMIT = 500;
const LOG_RANGES = [5, 15, 30, 60, 180];

function item(label: string, children: ReactNode): DescriptionItems[number] {
  return { key: label, label, children: children ?? EMPTY };
}

function time(value: string | undefined): ReactNode {
  if (!value) return EMPTY;
  return (
    <span>
      {formatTime(value)}（<TimeAgo value={value} />）
    </span>
  );
}

function Section({ title, items }: { title: string; items: DescriptionItems }) {
  return (
    <Descriptions
      title={title}
      size="small"
      bordered
      column={DESCRIPTION_COLUMNS}
      items={items}
      style={{ marginBottom: 20 }}
    />
  );
}

function NodeInfo({ node }: { node: NodeView }) {
  const config = useConfig();
  const { container, system, op, lastOp } = node;
  const containerState = container ? (CONTAINER_STATE[container.state] ?? { text: container.state, color: 'default' }) : null;
  const memory = system ? memoryUsedPercent(system) : undefined;
  // 可用区去掉末尾字母即区域；特殊可用区（本地扩展区等）退回部署区域
  const region = /^[a-z]{2}(-[a-z]+)+-\d+[a-z]$/.test(node.az) ? node.az.slice(0, -1) : config.region;
  const ssmCommand = `aws ssm start-session --target ${node.nodeId} --document-name AWS-StartPortForwardingSession --parameters '{"portNumber":["${APP_PORT}"],"localPortNumber":["${APP_PORT}"]}' --region ${region}`;

  return (
    <>
      <Section
        title="基本信息"
        items={[
          item('实例 ID', <CopyableText text={node.nodeId} />),
          item('名称', node.name || EMPTY),
          item(
            '状态',
            <Space size={4} wrap>
              <NodeStatusTag status={node.status} />
              <Typography.Text type="secondary">EC2：{EC2_STATE[node.ec2State] ?? node.ec2State}</Typography.Text>
            </Space>,
          ),
          item('规格', node.instanceType),
          item('架构', node.arch),
          item('可用区', node.az),
          item('子网', <CopyableText text={node.subnetId} />),
          item('磁盘', `${node.diskGb} GB`),
          item('公网 IP', <CopyableText text={node.publicIp} />),
          item('内网 IP', <CopyableText text={node.privateIp} />),
          item('创建时间', time(node.createdAt)),
          item('创建人', node.createdBy),
          item(
            '标签（创建时设置）',
            node.tags && Object.keys(node.tags).length > 0 ? (
              <Space size={[4, 4]} wrap>
                {Object.entries(node.tags).map(([key, value]) => (
                  <Tag key={key} style={{ marginInlineEnd: 0 }}>
                    <span className="mono">{value ? `${key} = ${value}` : key}</span>
                  </Tag>
                ))}
              </Space>
            ) : (
              '无'
            ),
          ),
          item('代理版本', node.agentVersion),
          item('最近心跳', time(node.lastSeenAt)),
        ]}
      />
      <Section
        title="统一出口"
        items={[
          item('出口状态', <LbStateTag node={node} />),
          item('未接入原因', node.outOfServiceReason),
          item('手动摘除', node.drained ? '是' : '否'),
          item('出口状态变更', time(node.lbChangedAt)),
          item('活跃请求', formatNumber(node.activeRequests, 0)),
          item('账号（健康 / 总数）', `${node.healthyAccountCount} / ${node.accountCount}`),
        ]}
      />
      <Section
        title="镜像与容器"
        items={[
          item('期望镜像', <NodeImageCell node={node} />),
          item('镜像地址', <CopyableText text={node.image?.ref} />),
          item('镜像来源', node.image ? (node.image.source === 'ecr' ? '镜像仓库（ECR）' : '外部镜像') : EMPTY),
          item(
            '容器状态',
            container && containerState ? (
              <Space size={4} wrap>
                <Tag color={containerState.color}>{containerState.text}</Tag>
                <Tag color={container.healthy ? 'success' : 'error'}>健康检查{container.healthy ? '正常' : '失败'}</Tag>
                <Tag color={container.apiReady ? 'success' : 'warning'}>管理接口{container.apiReady ? '就绪' : '未就绪'}</Tag>
              </Space>
            ) : (
              EMPTY
            ),
          ),
          item('容器镜像', <CopyableText text={container?.image} />),
          item('容器启动时间', time(container?.startedAt)),
          item('应用版本', container?.appVersion),
          item(
            '日志等级',
            <Space size={4} wrap>
              <span className="mono">{node.effectiveLogLevel}</span>
              <Typography.Text type="secondary">{node.logLevel ? '本节点单独指定' : '跟随默认'}</Typography.Text>
            </Space>,
          ),
          item(
            '配置哈希',
            <Space size={4} wrap>
              <CopyableText text={container?.configHash} display={container?.configHash?.slice(0, 16)} />
              {node.status === 'online' && container?.configHash && !node.configSynced ? (
                <Tooltip title="控制面的配置已变更（例如日志等级、API Key 或配置覆盖），节点会在下次同步时应用">
                  <Tag color="processing">新配置待应用</Tag>
                </Tooltip>
              ) : null}
            </Space>,
          ),
        ]}
      />
      <Section
        title="系统与同步"
        items={[
          item('负载（1 分钟）', system ? `${formatNumber(system.loadAvg1)}（${system.cpuCount} 核）` : EMPTY),
          item(
            '内存',
            system
              ? `已用 ${memory === undefined ? EMPTY : `${formatNumber(memory, 0)}%`}，可用 ${formatNumber(system.memAvailableMb, 0)} / ${formatNumber(system.memTotalMb, 0)} MB`
              : EMPTY,
          ),
          item(
            '磁盘',
            system ? `可用 ${formatNumber(system.diskFreeGb, 1)} / ${formatNumber(system.diskTotalGb, 1)} GB` : EMPTY,
          ),
          item('非托管账号数', formatNumber(node.unmanagedProviders, 0)),
          item('用量刷新请求', time(node.usageRequestedAt)),
          item(
            '待执行指令',
            node.commands && node.commands.length > 0
              ? node.commands.map((command) => (
                  <div key={command.id}>
                    <span className="mono">{command.type}</span>
                    {command.accountId ? `（账号 ${command.accountId}）` : ''} · {formatTime(command.createdAt)}
                  </div>
                ))
              : '无',
          ),
        ]}
      />
      <Section
        title="操作"
        items={[
          item(
            '当前操作',
            op ? (
              <div>
                <div>
                  <strong>{OP_TYPE[op.type] ?? op.type}</strong> · {opStepText(op.step)}
                </div>
                <div>
                  开始于 {formatTime(op.startedAt)}，当前步骤开始于 {formatTime(op.stepStartedAt)}
                </div>
                {op.image ? (
                  <div>
                    目标镜像 <span className="mono">{op.image.label}</span>
                    {op.previousImage ? (
                      <>
                        （原镜像 <span className="mono">{op.previousImage.label}</span>）
                      </>
                    ) : null}
                  </div>
                ) : null}
                {op.instanceType ? <div>目标规格 {op.instanceType}</div> : null}
                {op.skipDrain ? <div>跳过摘流等待</div> : null}
                {op.rolloutId ? <div>来自滚动升级 {op.rolloutId}</div> : null}
                {op.actor ? <div>操作人 {op.actor}</div> : null}
                {op.message ? <div>{op.message}</div> : null}
              </div>
            ) : (
              '无'
            ),
          ),
          item(
            '上次操作',
            lastOp ? (
              <div>
                <Space size={4}>
                  <strong>{OP_TYPE[lastOp.type] ?? lastOp.type}</strong>
                  <Tag color={lastOp.ok ? 'success' : 'error'}>{lastOp.ok ? '成功' : '失败'}</Tag>
                </Space>
                <div>完成于 {formatTime(lastOp.finishedAt)}</div>
                {lastOp.message ? <div>{lastOp.message}</div> : null}
              </div>
            ) : (
              '无'
            ),
          ),
        ]}
      />
      <Card size="small" title="连接原生管理界面">
        <Typography.Paragraph>
          需要使用 AIClient2API 自带的管理界面时，可通过 SSM 端口转发把该节点的 {APP_PORT}{' '}
          端口映射到本机（需安装 AWS CLI 与 Session Manager 插件，并具备该实例的 SSM 权限）：
        </Typography.Paragraph>
        <CodeBlock code={ssmCommand} />
        <Typography.Paragraph style={{ margin: '12px 0 4px' }}>
          保持命令运行，然后在浏览器打开{' '}
          <a href={`http://localhost:${APP_PORT}`} target="_blank" rel="noopener noreferrer">
            http://localhost:{APP_PORT}
          </a>
          。
        </Typography.Paragraph>
        <Hint>在原生界面里手工添加的账号不归本系统管理（计入上面的“非托管账号数”），建议统一通过本系统导入账号。</Hint>
      </Card>
    </>
  );
}

function NodeLogs({ nodeId }: { nodeId: string }) {
  const [minutes, setMinutes] = useState(30);
  const [filter, setFilter] = useState('');
  const [auto, setAuto] = useState(false);
  /** 健康检查请求每分钟约 20 行，接口默认不返回 */
  const [healthChecks, setHealthChecks] = useState(false);
  const query = useMemo(
    () => ({ minutes, limit: LOG_LIMIT, filter: filter || undefined, healthChecks }),
    [minutes, filter, healthChecks],
  );
  const logs = useNodeLogs(nodeId, query, { enabled: true, auto });
  const lines = logs.data?.lines;
  const view = useRef<HTMLDivElement>(null);
  /** 视图停在底部时，新日志到达后继续跟随 */
  const follow = useRef(true);

  useEffect(() => {
    const element = view.current;
    if (element && follow.current) element.scrollTop = element.scrollHeight;
  }, [lines]);

  const text = useMemo(
    () => (lines ?? []).map((line) => `${dayjs(line.ts).format('YYYY-MM-DD HH:mm:ss.SSS')} ${line.message}`).join('\n'),
    [lines],
  );

  return (
    <>
      <Flex gap={8} align="center" wrap style={{ marginBottom: 12 }}>
        <Select<number>
          style={{ width: 150 }}
          value={minutes}
          onChange={setMinutes}
          options={LOG_RANGES.map((value) => ({ value, label: `最近 ${value} 分钟` }))}
        />
        <Input.Search
          allowClear
          style={{ width: 280 }}
          placeholder="过滤词组（区分大小写），回车应用"
          onSearch={(value) => setFilter(value.trim())}
        />
        <Button icon={<ReloadOutlined />} loading={logs.isFetching} onClick={() => void logs.refetch()}>
          刷新
        </Button>
        <Space size={6}>
          <Switch size="small" checked={auto} onChange={setAuto} aria-label="自动刷新" />
          <span>自动刷新</span>
        </Space>
        <Tooltip title="负载均衡和节点代理的健康检查每分钟会产生约 20 行请求日志，默认不显示">
          <Checkbox checked={healthChecks} onChange={(event) => setHealthChecks(event.target.checked)}>
            显示健康检查请求
          </Checkbox>
        </Tooltip>
        <span style={{ flex: 1 }} />
        <Typography.Text type="secondary">
          {lines ? `${lines.length} 行` : ''}
          {lines && lines.length >= LOG_LIMIT ? `（已达 ${LOG_LIMIT} 行上限，可缩短时间范围或增加过滤条件）` : ''}
        </Typography.Text>
        {text ? <CopyButton text={text} title="复制全部日志" /> : null}
      </Flex>
      {logs.isError ? <QueryError error={logs.error} onRetry={() => void logs.refetch()} title="日志加载失败" /> : null}
      <div
        ref={view}
        className="log-view"
        onScroll={(event) => {
          const element = event.currentTarget;
          follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 40;
        }}
      >
        {logs.isPending ? (
          <div className="log-empty">加载中…</div>
        ) : !lines || lines.length === 0 ? (
          <div className="log-empty">
            {logs.isError
              ? '无法加载日志'
              : healthChecks || filter
                ? '该时间范围内没有日志'
                : '该时间范围内没有日志（健康检查请求未显示）'}
          </div>
        ) : (
          lines.map((line, index) => (
            <div key={`${line.ts}-${index}`} className="log-line">
              <span className="log-ts">{dayjs(line.ts).format('MM-DD HH:mm:ss.SSS')}</span>
              {line.message}
            </div>
          ))
        )}
      </div>
      <Hint>
        容器日志，按时间从旧到新排列，最多显示 {LOG_LIMIT} 行。
        {healthChecks || filter ? '' : '健康检查请求默认不显示，需要时勾选上方的“显示健康检查请求”。'}
      </Hint>
    </>
  );
}

// 列表里包含正在迁入本节点的账号，所以保留“所在节点”列（显示 原节点 → 目标节点）
const nodeAccountColumns = accountColumns({ showNode: true });

export function NodeDetailPage() {
  const { nodeId = '' } = useParams();
  const detail = useNode(nodeId);
  const update = useUpdateNode();
  const [tab, setTab] = useState('info');

  const accountNames = useMemo(
    () => new Map((detail.data?.accounts ?? []).map((account) => [account.accountId, account.name])),
    [detail.data?.accounts],
  );

  const back = (
    <Link to="/nodes" aria-label="返回节点列表" title="返回节点列表">
      <ArrowLeftOutlined />
    </Link>
  );

  if (!detail.data) {
    const notFound = detail.error instanceof ApiError && detail.error.status === 404;
    return (
      <>
        <Flex align="center" gap={8} className="page-header">
          {back}
          <Typography.Title level={4} style={{ margin: 0 }}>
            节点详情
          </Typography.Title>
        </Flex>
        {detail.isPending ? (
          <Skeleton active paragraph={{ rows: 10 }} />
        ) : notFound ? (
          <Result
            status="404"
            title="节点不存在"
            subTitle={`没有找到节点 ${nodeId}，它可能已被终止并清理。`}
            extra={
              <Link to="/nodes">
                <Button type="primary">返回节点列表</Button>
              </Link>
            }
          />
        ) : (
          <QueryError error={detail.error} onRetry={() => void detail.refetch()} />
        )}
      </>
    );
  }

  const { node, accounts, events } = detail.data;
  const { op, lastOp } = node;

  const rename = (value: string) => {
    const name = value.trim();
    if (name && name !== node.name) update.mutate({ nodeId: node.nodeId, body: { name } });
  };

  return (
    <>
      <Flex justify="space-between" align="flex-start" gap={12} wrap className="page-header">
        <div>
          <Flex align="center" gap={8}>
            {back}
            <Typography.Title
              level={4}
              style={{ margin: 0 }}
              editable={{ text: node.name, onChange: rename, maxLength: NODE_NAME_MAX, tooltip: '重命名' }}
            >
              {node.name || '（未命名）'}
            </Typography.Title>
          </Flex>
          <Space size={[8, 4]} wrap style={{ marginTop: 6 }}>
            <CopyableText text={node.nodeId} />
            <NodeStatusCell node={node} />
            <LbStateTag node={node} />
          </Space>
        </div>
        <NodeActionsMenu node={node} detailLink={false} size="medium" />
      </Flex>

      {detail.isError ? <QueryError error={detail.error} onRetry={() => void detail.refetch()} title="刷新失败，显示的可能不是最新数据" /> : null}
      {!op && lastOp && !lastOp.ok ? (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 12 }}
          title={`上次「${OP_TYPE[lastOp.type] ?? lastOp.type}」失败（${formatTime(lastOp.finishedAt)}）`}
          description={lastOp.message}
        />
      ) : null}
      {node.agentErrors && node.agentErrors.length > 0 ? (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          title="节点代理最近一轮同步出现错误"
          description={
            <ul className="plain-list">
              {node.agentErrors.map((text, index) => (
                <li key={index}>{text}</li>
              ))}
            </ul>
          }
        />
      ) : null}
      {node.unmanagedProviders ? (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          title={`该节点的号池中有 ${node.unmanagedProviders} 个账号不归本系统管理（例如在原生管理界面手工添加的）`}
        />
      ) : null}

      <Tabs
        activeKey={tab}
        onChange={setTab}
        destroyOnHidden
        items={[
          { key: 'info', label: '概况', children: <NodeInfo node={node} /> },
          {
            key: 'accounts',
            label: `账号（${accounts.length}）`,
            children: (
              <>
                <Flex justify="flex-end" style={{ marginBottom: 8 }}>
                  <Link to={`/accounts?node=${encodeURIComponent(node.nodeId)}`}>在账号页管理这些账号</Link>
                </Flex>
                <Table<AccountView>
                  rowKey="accountId"
                  size="small"
                  columns={nodeAccountColumns}
                  dataSource={accounts}
                  scroll={{ x: 'max-content' }}
                  pagination={{ pageSize: 20, hideOnSinglePage: true, showSizeChanger: false }}
                  locale={{ emptyText: '该节点上没有账号' }}
                />
              </>
            ),
          },
          {
            key: 'events',
            label: '事件',
            children: <EventsTable events={events} hideNode accountNames={accountNames} emptyText="该节点暂无事件" />,
          },
          { key: 'logs', label: '日志', children: <NodeLogs nodeId={node.nodeId} /> },
        ]}
      />
    </>
  );
}

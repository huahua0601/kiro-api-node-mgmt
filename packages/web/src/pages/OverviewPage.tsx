import { maskSecret, type Overview } from '@kiro-mgmt/shared';
import { Alert, Card, Descriptions, Flex, Progress, Skeleton, Statistic, Tabs, Typography } from 'antd';
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAccounts, useNodes, useOverview, useSettings } from '../api/hooks';
import { ApiKeySwitchAlert } from '../components/ApiKeySwitchAlert';
import { CodeBlock, CopyableText, PageHeader, QueryError, SecretText } from '../components/common';
import { EventsTable } from '../components/EventsTable';
import { IssuesCard } from '../components/IssuesCard';
import { RolloutStatusTag } from '../components/tags';
import { useConfig } from '../config';

/** 示例里的模型名，实际以节点上 AIClient2API 版本支持的为准 */
const EXAMPLE_MODEL = 'claude-sonnet-4-5';

interface StatProps {
  title: string;
  value: number;
  /** 显示为“value / total” */
  total?: number;
  /** 数值大于 0 时使用的强调色 */
  alertColor?: string;
  to: string;
}

function Stat({ title, value, total, alertColor, to }: StatProps) {
  return (
    <Link to={to} className="stat-link">
      <Card size="small" hoverable>
        <Statistic
          title={title}
          value={value}
          suffix={total !== undefined ? `/ ${total}` : undefined}
          styles={alertColor && value > 0 ? { content: { color: alertColor } } : undefined}
        />
      </Card>
    </Link>
  );
}

function StatCards({ overview }: { overview: Overview }) {
  const { nodes, accounts } = overview;
  return (
    <>
      <Typography.Title level={5}>节点</Typography.Title>
      <div className="stat-grid">
        <Stat title="在线 / 总数" value={nodes.online} total={nodes.total} to="/nodes" />
        <Stat title="已接入出口" value={nodes.inService} to="/nodes" />
        <Stat title="离线" value={nodes.offline} alertColor="#cf1322" to="/nodes" />
        <Stat title="已停止" value={nodes.stopped} to="/nodes" />
      </div>
      <Typography.Title level={5}>账号</Typography.Title>
      <div className="stat-grid">
        <Stat title="健康 / 总数" value={accounts.healthy} total={accounts.total} to="/accounts?status=healthy" />
        <Stat title="异常" value={accounts.unhealthy} alertColor="#cf1322" to="/accounts?status=unhealthy" />
        <Stat title="待加载" value={accounts.pending} to="/accounts?status=pending" />
        <Stat title="未分配" value={accounts.unassigned} alertColor="#d48806" to="/accounts?status=unassigned" />
        <Stat title="已停用" value={accounts.disabled} to="/accounts?status=disabled" />
        <Stat title="迁移中" value={accounts.migrating} to="/accounts?status=migrating" />
      </div>
    </>
  );
}

function EntryCard({ entryUrl }: { entryUrl: string }) {
  const settings = useSettings();
  const [showKey, setShowKey] = useState(false);
  const apiKey = settings.data?.apiKey;
  const base = entryUrl || 'https://<统一出口地址>';

  const examples = useMemo(() => {
    const build = (key: string) => ({
      claude: [
        `curl ${base}/v1/messages \\`,
        `  -H "x-api-key: ${key}" \\`,
        '  -H "anthropic-version: 2023-06-01" \\',
        '  -H "content-type: application/json" \\',
        `  -d '{"model": "${EXAMPLE_MODEL}", "max_tokens": 1024, "messages": [{"role": "user", "content": "Hello"}]}'`,
      ].join('\n'),
      openai: [
        `curl ${base}/v1/chat/completions \\`,
        `  -H "Authorization: Bearer ${key}" \\`,
        '  -H "Content-Type: application/json" \\',
        `  -d '{"model": "${EXAMPLE_MODEL}", "messages": [{"role": "user", "content": "Hello"}]}'`,
      ].join('\n'),
      claudeCode: [`export ANTHROPIC_BASE_URL=${base}`, `export ANTHROPIC_AUTH_TOKEN=${key}`].join('\n'),
    });
    const real = build(apiKey ?? '<API_KEY>');
    // 默认打码显示，复制时始终是完整内容
    const shown = showKey || !apiKey ? real : build(maskSecret(apiKey));
    return { real, shown };
  }, [base, apiKey, showKey]);

  return (
    <Card title="统一出口" size="small" style={{ marginTop: 16 }}>
      <Descriptions
        size="small"
        column={1}
        items={[
          { key: 'url', label: '出口地址', children: <CopyableText text={entryUrl || undefined} /> },
          {
            key: 'key',
            label: 'API Key',
            children: settings.isPending ? (
              <Skeleton.Input active size="small" />
            ) : settings.isError && !apiKey ? (
              <Typography.Text type="danger">加载失败：{settings.error.message}</Typography.Text>
            ) : (
              <SecretText value={apiKey} visible={showKey} onVisibleChange={setShowKey} />
            ),
          },
        ]}
      />
      <Typography.Paragraph type="secondary" style={{ margin: '8px 0' }}>
        所有节点共用这一个出口和 API Key，客户端无需关心具体节点。示例中的 Key 默认打码，复制时为完整内容；模型名请替换为实际使用的模型。
      </Typography.Paragraph>
      <Tabs
        size="small"
        items={[
          {
            key: 'claude',
            label: 'Claude 格式',
            children: <CodeBlock code={examples.shown.claude} copy={examples.real.claude} />,
          },
          {
            key: 'openai',
            label: 'OpenAI 格式',
            children: <CodeBlock code={examples.shown.openai} copy={examples.real.openai} />,
          },
          {
            key: 'claude-code',
            label: 'Claude Code',
            children: <CodeBlock code={examples.shown.claudeCode} copy={examples.real.claudeCode} />,
          },
        ]}
      />
    </Card>
  );
}

export function OverviewPage() {
  const config = useConfig();
  const overview = useOverview();
  // 仅用于把事件里的 ID 显示成名称，不需要高频刷新
  const nodes = useNodes({ poll: false });
  const accounts = useAccounts({ poll: false });
  const nodeNames = useMemo(() => new Map((nodes.data ?? []).map((node) => [node.nodeId, node.name])), [nodes.data]);
  const accountNames = useMemo(
    () => new Map((accounts.data ?? []).map((account) => [account.accountId, account.name])),
    [accounts.data],
  );

  const data = overview.data;
  const rollout = data?.rollout && (data.rollout.status === 'running' || data.rollout.status === 'paused') ? data.rollout : null;
  const entryUrl = data?.entryUrl || config.entryUrl;

  // 待生效的 API Key 轮换：时间来自概览，Key 来自设置（与下方“统一出口”卡片共用同一份缓存）
  const settings = useSettings();
  const switchAt = data?.apiKeySwitchAt;
  const settingsSwitchAt = settings.data?.nextApiKeyAt;
  const comparable = data !== undefined && settings.data !== undefined;
  const { refetch: refetchSettings } = settings;
  useEffect(() => {
    // 概览一直在轮询，设置只在有待生效的轮换时才轮询。两边对不上（别处安排或取消了轮换、切换刚生效）时
    // 让设置跟上，本页显示的 API Key 与待生效信息才不会是旧的。只在任一边变化时触发，不会反复请求
    if (comparable && switchAt !== settingsSwitchAt) void refetchSettings({ cancelRefetch: false });
  }, [comparable, switchAt, settingsSwitchAt, refetchSettings]);

  return (
    <>
      <PageHeader
        title="概览"
        description={
          data
            ? `区域 ${data.region}${data.defaultImage ? ` · 默认镜像 ${data.defaultImage.label}` : ' · 尚未设置默认镜像'}`
            : undefined
        }
      />
      {overview.isError ? <QueryError error={overview.error} onRetry={() => void overview.refetch()} /> : null}

      {data && data.nodes.inService === 0 ? (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          title="当前没有节点接入统一出口，客户端请求会失败"
          description={
            <>
              请到 <Link to="/nodes">节点</Link> 页面检查：节点是否在线、是否被手动摘除，以及是否有健康的账号。
            </>
          }
        />
      ) : null}
      {switchAt ? (
        <ApiKeySwitchAlert
          at={switchAt}
          nextApiKey={settingsSwitchAt === switchAt ? settings.data?.nextApiKey : undefined}
          style={{ marginBottom: 12 }}
        >
          需要取消这次轮换时，请到 <Link to="/settings">设置</Link> 页面操作。
        </ApiKeySwitchAlert>
      ) : null}

      {/* 控制面升级过程中旧版本的响应里还没有 issues */}
      <IssuesCard issues={data?.issues ?? []} />

      {data ? <StatCards overview={data} /> : overview.isPending ? <Skeleton active paragraph={{ rows: 6 }} /> : null}

      {rollout ? (
        <Card
          size="small"
          style={{ marginTop: 16 }}
          title={
            <Flex gap={8} align="center">
              <span>滚动升级</span>
              <RolloutStatusTag status={rollout.status} />
            </Flex>
          }
          extra={<Link to="/images">查看</Link>}
        >
          <div>
            目标镜像 <span className="mono">{rollout.image.label}</span>，已完成 {rollout.done.length} / {rollout.nodeIds.length} 个节点
            {rollout.current ? (
              <>
                ，正在升级{' '}
                <Link to={`/nodes/${encodeURIComponent(rollout.current)}`}>
                  {nodeNames.get(rollout.current) ?? rollout.current}
                </Link>
              </>
            ) : null}
          </div>
          <Progress
            percent={rollout.nodeIds.length > 0 ? Math.round((rollout.done.length / rollout.nodeIds.length) * 100) : 0}
            status={rollout.status === 'paused' ? 'normal' : 'active'}
          />
          {rollout.message ? <Typography.Text type="secondary">{rollout.message}</Typography.Text> : null}
        </Card>
      ) : null}

      <EntryCard entryUrl={entryUrl} />

      <Card
        title="最近事件"
        size="small"
        style={{ marginTop: 16 }}
        extra={<Link to="/events">全部事件</Link>}
        styles={{ body: { padding: 0 } }}
      >
        <EventsTable
          events={data?.recentEvents}
          loading={overview.isPending}
          nodeNames={nodeNames}
          accountNames={accountNames}
          pageSize={false}
        />
      </Card>
    </>
  );
}

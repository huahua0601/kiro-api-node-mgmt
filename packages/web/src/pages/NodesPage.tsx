import { PlusOutlined } from '@ant-design/icons';
import type { NodeView } from '@kiro-mgmt/shared';
import { Button, Input, Table, Tooltip, Typography, type TableColumnsType } from 'antd';
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useNodes } from '../api/hooks';
import { CopyableText, PageHeader, QueryError, TimeAgo } from '../components/common';
import { CreateNodeDialog, NodeActionsMenu } from '../components/NodeActions';
import { NodeImageCell, NodeStatusCell, SystemCell } from '../components/nodeCells';
import { LbStateTag } from '../components/tags';
import { formatNumber } from '../lib/format';

const columns: TableColumnsType<NodeView> = [
  {
    title: '名称',
    key: 'name',
    fixed: 'left',
    render: (_value, node) => (
      <div>
        <Link to={`/nodes/${encodeURIComponent(node.nodeId)}`}>
          <strong>{node.name || '（未命名）'}</strong>
        </Link>
        <div>
          <CopyableText text={node.nodeId} />
        </div>
      </div>
    ),
  },
  { title: '状态', key: 'status', render: (_value, node) => <NodeStatusCell node={node} /> },
  { title: '出口', key: 'lb', render: (_value, node) => <LbStateTag node={node} /> },
  { title: '规格', key: 'type', render: (_value, node) => `${node.instanceType} · ${node.arch}` },
  { title: '可用区', dataIndex: 'az' },
  {
    title: '公网 IP',
    key: 'publicIp',
    render: (_value, node) => <CopyableText text={node.publicIp} />,
  },
  { title: '镜像', key: 'image', render: (_value, node) => <NodeImageCell node={node} /> },
  {
    title: '账号',
    key: 'accounts',
    align: 'right',
    render: (_value, node) => (
      <Tooltip title="健康 / 总数，点击查看该节点的账号">
        <Link to={`/accounts?node=${encodeURIComponent(node.nodeId)}`}>
          <Typography.Text type={node.healthyAccountCount < node.accountCount ? 'warning' : undefined}>
            {node.healthyAccountCount} / {node.accountCount}
          </Typography.Text>
        </Link>
      </Tooltip>
    ),
  },
  {
    title: '活跃请求',
    key: 'activeRequests',
    align: 'right',
    render: (_value, node) => formatNumber(node.activeRequests, 0),
  },
  { title: '负载 / 内存', key: 'system', render: (_value, node) => <SystemCell system={node.system} /> },
  { title: '最近心跳', key: 'lastSeenAt', render: (_value, node) => <TimeAgo value={node.lastSeenAt} /> },
  {
    title: '操作',
    key: 'actions',
    fixed: 'right',
    render: (_value, node) => <NodeActionsMenu node={node} />,
  },
];

export function NodesPage() {
  const nodes = useNodes();
  const [creating, setCreating] = useState(false);
  const [keyword, setKeyword] = useState('');

  const filtered = useMemo(() => {
    const text = keyword.trim().toLowerCase();
    if (!text) return nodes.data;
    return nodes.data?.filter((node) =>
      [node.name, node.nodeId, node.instanceType, node.az, node.publicIp, node.privateIp, node.image?.label]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
        .includes(text),
    );
  }, [nodes.data, keyword]);

  return (
    <>
      <PageHeader
        title="节点"
        description="运行 AIClient2API 的 EC2 实例。节点在线、未被手动摘除并满足接入条件时，才会接入统一出口接收流量。"
        extra={
          <>
            <Input.Search
              allowClear
              placeholder="搜索名称、实例 ID、IP"
              style={{ width: 240 }}
              value={keyword}
              onChange={(event) => setKeyword(event.target.value)}
            />
            <Button type="primary" icon={<PlusOutlined />} onClick={() => setCreating(true)}>
              新建节点
            </Button>
          </>
        }
      />
      {nodes.isError ? <QueryError error={nodes.error} onRetry={() => void nodes.refetch()} /> : null}
      <Table<NodeView>
        rowKey="nodeId"
        size="small"
        columns={columns}
        dataSource={filtered}
        loading={nodes.isPending}
        scroll={{ x: 'max-content' }}
        pagination={{ pageSize: 20, hideOnSinglePage: true, showSizeChanger: false }}
        locale={{ emptyText: keyword.trim() ? '没有匹配的节点' : '还没有节点，点击右上角“新建节点”创建' }}
      />
      <CreateNodeDialog open={creating} onClose={() => setCreating(false)} />
    </>
  );
}

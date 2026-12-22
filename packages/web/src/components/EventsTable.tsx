import type { EventRecord } from '@kiro-mgmt/shared';
import { Table, Tooltip, Typography, type TableColumnsType } from 'antd';
import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { formatTime, fromNow } from '../lib/format';
import { LevelTag } from './tags';

interface EventsTableProps {
  events: EventRecord[] | undefined;
  loading?: boolean;
  /** 节点 ID → 名称；查不到时显示 ID */
  nodeNames?: Map<string, string>;
  /** 账号 ID → 名称；查不到时显示 ID */
  accountNames?: Map<string, string>;
  hideNode?: boolean;
  hideAccount?: boolean;
  /** false 表示不分页 */
  pageSize?: number | false;
  /** 点击账号时的处理；不传则跳转到事件页并按该账号筛选 */
  onAccountClick?: (accountId: string) => void;
  emptyText?: string;
}

export function EventsTable({
  events,
  loading,
  nodeNames,
  accountNames,
  hideNode,
  hideAccount,
  pageSize = 20,
  onAccountClick,
  emptyText = '暂无事件',
}: EventsTableProps) {
  const columns = useMemo<TableColumnsType<EventRecord>>(() => {
    const list: TableColumnsType<EventRecord> = [
      {
        title: '时间',
        dataIndex: 'ts',
        width: 170,
        render: (ts: string) => (
          <Tooltip title={fromNow(ts)}>
            <span>{formatTime(ts)}</span>
          </Tooltip>
        ),
      },
      { title: '级别', dataIndex: 'level', width: 76, render: (_value, event) => <LevelTag level={event.level} /> },
      {
        title: '类型',
        dataIndex: 'type',
        width: 200,
        render: (type: string) => <span className="mono">{type}</span>,
      },
      {
        title: '内容',
        dataIndex: 'message',
        render: (message: string, event) => (
          <>
            <span className="event-message">{message}</span>
            {event.actor ? (
              <Typography.Text type="secondary" style={{ marginInlineStart: 8, fontSize: 12 }}>
                操作人 {event.actor}
              </Typography.Text>
            ) : null}
          </>
        ),
      },
    ];
    if (!hideNode) {
      list.push({
        title: '节点',
        dataIndex: 'nodeId',
        width: 170,
        render: (nodeId: string | undefined) =>
          nodeId ? (
            <Link to={`/nodes/${encodeURIComponent(nodeId)}`} title={nodeId}>
              {nodeNames?.get(nodeId) ?? <span className="mono">{nodeId}</span>}
            </Link>
          ) : (
            '—'
          ),
      });
    }
    if (hideAccount) return list;
    list.push({
      title: '账号',
      dataIndex: 'accountId',
      width: 170,
      render: (accountId: string | undefined) => {
        if (!accountId) return '—';
        const label = accountNames?.get(accountId) ?? <span className="mono">{accountId}</span>;
        return onAccountClick ? (
          <Typography.Link title="只看该账号的事件" onClick={() => onAccountClick(accountId)}>
            {label}
          </Typography.Link>
        ) : (
          <Link to={`/events?accountId=${encodeURIComponent(accountId)}`} title="查看该账号的事件">
            {label}
          </Link>
        );
      },
    });
    return list;
  }, [hideNode, hideAccount, nodeNames, accountNames, onAccountClick]);

  return (
    <Table<EventRecord>
      rowKey="id"
      size="small"
      columns={columns}
      dataSource={events}
      loading={loading}
      scroll={{ x: hideAccount ? 640 : 960 }}
      locale={{ emptyText }}
      pagination={
        pageSize === false
          ? false
          : { pageSize, showSizeChanger: false, hideOnSinglePage: true, showTotal: (total) => `共 ${total} 条` }
      }
    />
  );
}

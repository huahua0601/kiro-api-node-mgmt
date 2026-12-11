import type { EventLevel } from '@kiro-mgmt/shared';
import { Flex, Input, Select, Typography } from 'antd';
import { useCallback, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useAccounts, useEvents, useNodes } from '../api/hooks';
import { PageHeader, QueryError } from '../components/common';
import { EventsTable } from '../components/EventsTable';
import { EVENT_LEVEL } from '../lib/labels';

const EVENT_LIMIT = 200;
const LEVELS: EventLevel[] = ['info', 'warn', 'error'];

export function EventsPage() {
  const [params, setParams] = useSearchParams();
  const nodeId = params.get('nodeId') ?? undefined;
  const accountId = params.get('accountId') ?? undefined;
  const [level, setLevel] = useState<EventLevel>();
  const [keyword, setKeyword] = useState('');

  const query = useMemo(() => ({ limit: EVENT_LIMIT, nodeId, accountId }), [nodeId, accountId]);
  const events = useEvents(query);
  // 仅用于把 ID 显示成名称和提供筛选项
  const nodes = useNodes({ poll: false });
  const accounts = useAccounts({ poll: false });

  const nodeNames = useMemo(() => new Map((nodes.data ?? []).map((node) => [node.nodeId, node.name || node.nodeId])), [nodes.data]);
  const accountNames = useMemo(
    () => new Map((accounts.data ?? []).map((account) => [account.accountId, account.name || account.accountId])),
    [accounts.data],
  );

  const setFilter = useCallback(
    (key: 'nodeId' | 'accountId', value: string | undefined) => {
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (value) next.set(key, value);
          else next.delete(key);
          return next;
        },
        { replace: true },
      );
    },
    [setParams],
  );
  const filterByAccount = useCallback((id: string) => setFilter('accountId', id), [setFilter]);

  /** 筛选项；地址栏里带来的 ID 不在列表中（已删除的节点或账号）时也保留 */
  const withCurrent = (names: Map<string, string>, current: string | undefined) => {
    const options = [...names].map(([value, label]) => ({ value, label }));
    if (current && !names.has(current)) options.push({ value: current, label: current });
    return options;
  };

  const filtered = useMemo(() => {
    const text = keyword.trim().toLowerCase();
    return events.data?.events.filter((event) => {
      if (level && event.level !== level) return false;
      if (!text) return true;
      return [
        event.message,
        event.type,
        event.actor,
        event.nodeId,
        event.accountId,
        event.nodeId ? nodeNames.get(event.nodeId) : undefined,
        event.accountId ? accountNames.get(event.accountId) : undefined,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
        .includes(text);
    });
  }, [events.data, level, keyword, nodeNames, accountNames]);

  const total = events.data?.events.length;

  return (
    <>
      <PageHeader title="事件" description={`系统操作与告警记录，按时间从新到旧，显示最近 ${EVENT_LIMIT} 条。`} />
      <Flex gap={8} wrap style={{ marginBottom: 12 }}>
        <Select<EventLevel>
          allowClear
          placeholder="全部级别"
          style={{ width: 130 }}
          value={level}
          onChange={setLevel}
          options={LEVELS.map((value) => ({ value, label: EVENT_LEVEL[value].text }))}
        />
        <Select<string>
          allowClear
          placeholder="全部节点"
          style={{ width: 210 }}
          value={nodeId}
          onChange={(value) => setFilter('nodeId', value)}
          options={withCurrent(nodeNames, nodeId)}
          loading={nodes.isPending}
          showSearch={{ optionFilterProp: 'label' }}
        />
        <Select<string>
          allowClear
          placeholder="全部账号"
          style={{ width: 210 }}
          value={accountId}
          onChange={(value) => setFilter('accountId', value)}
          options={withCurrent(accountNames, accountId)}
          loading={accounts.isPending}
          showSearch={{ optionFilterProp: 'label' }}
        />
        <Input.Search
          allowClear
          placeholder="搜索内容、类型、操作人"
          style={{ width: 260 }}
          value={keyword}
          onChange={(event) => setKeyword(event.target.value)}
        />
        <Typography.Text type="secondary" style={{ alignSelf: 'center' }}>
          {total !== undefined && filtered ? `显示 ${filtered.length} / ${total} 条` : ''}
          {total !== undefined && total >= EVENT_LIMIT ? '（更早的事件请按节点或账号筛选查看）' : ''}
        </Typography.Text>
      </Flex>
      {events.isError ? <QueryError error={events.error} onRetry={() => void events.refetch()} /> : null}
      <EventsTable
        events={filtered}
        loading={events.isPending}
        nodeNames={nodeNames}
        accountNames={accountNames}
        onAccountClick={filterByAccount}
        pageSize={50}
        emptyText={level || keyword.trim() || nodeId || accountId ? '没有符合条件的事件' : '暂无事件'}
      />
    </>
  );
}

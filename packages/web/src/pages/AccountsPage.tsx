import { DownOutlined, ImportOutlined, ReloadOutlined, ThunderboltOutlined } from '@ant-design/icons';
import { modelCoverageGaps, type AccountHealth, type AccountView, type AccountsActionRequest } from '@kiro-mgmt/shared';
import { Alert, Button, Dropdown, Flex, Input, Select, Space, Table, Typography, type MenuProps, type TableColumnsType } from 'antd';
import { useCallback, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useAccounts, useAccountsAction, useDeleteAccount, useNodes, useUpdateAccount } from '../api/hooks';
import { accountColumns } from '../components/accountCells';
import { AccountModelsForm } from '../components/AccountModelsForm';
import { EditAccountForm, ExportCredentialPanel, MoveAccountsForm, ReplaceCredentialForm } from '../components/AccountDialogs';
import { PageHeader, QueryError } from '../components/common';
import { Dialog, useDialog } from '../components/Dialog';
import { ImportAccountsDialog } from '../components/ImportAccountsDialog';
import { useConfirm } from '../lib/feedback';
import { ACCOUNT_HEALTH, ACCOUNT_HEALTH_ORDER } from '../lib/labels';

/** 节点筛选里的“未分配” */
const UNASSIGNED = '__none__';

type AccountDialog =
  | { kind: 'edit'; account: AccountView }
  | { kind: 'move'; accounts: AccountView[]; bulk: boolean }
  | { kind: 'models'; accounts: AccountView[]; bulk: boolean }
  | { kind: 'credential'; account: AccountView }
  | { kind: 'export'; account: AccountView };

type RowAction = 'edit' | 'enable' | 'disable' | 'move' | 'models' | 'health-check' | 'reset-health' | 'credential' | 'export' | 'delete';

const DIALOG_TITLE: Record<AccountDialog['kind'], string> = {
  edit: '编辑账号',
  move: '迁移账号',
  models: '可用模型',
  credential: '更新凭据',
  export: '导出凭据',
};

function isHealth(value: string | null): value is AccountHealth {
  return value !== null && value in ACCOUNT_HEALTH;
}

function rowMenu(account: AccountView): MenuProps['items'] {
  const assigned = account.nodeId !== undefined;
  const migrating = account.health === 'migrating';
  return [
    { key: 'edit', label: '编辑' },
    account.enabled ? { key: 'disable', label: '停用' } : { key: 'enable', label: '启用' },
    // 迁移中的账号也能再次迁移：更改目标，或在原节点失联时强制完成
    { key: 'move', label: migrating ? '更改迁移' : assigned ? '迁移' : '分配到节点' },
    { key: 'models', label: '可用模型' },
    { type: 'divider' },
    {
      key: 'health-check',
      label: '健康检查',
      disabled: !assigned || migrating,
      title: !assigned ? '账号分配到节点后才能检查' : migrating ? '迁移完成后才能检查' : undefined,
    },
    ...(account.health === 'unhealthy' ? [{ key: 'reset-health', label: '重置健康状态' }] : []),
    { type: 'divider' },
    { key: 'credential', label: '更新凭据' },
    { key: 'export', label: '导出凭据' },
    { type: 'divider' },
    { key: 'delete', label: '删除', danger: true },
  ];
}

export function AccountsPage() {
  const accounts = useAccounts();
  const nodes = useNodes();
  const [params, setParams] = useSearchParams();
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  const [importing, setImporting] = useState(false);
  const dialog = useDialog<AccountDialog>();
  const confirm = useConfirm();

  const updateAccount = useUpdateAccount();
  const deleteAccount = useDeleteAccount();
  const bulkAction = useAccountsAction();
  const toolbarAction = useAccountsAction();

  // 搜索词用本地状态：路由更新是延迟提交的，直接绑定地址栏会打断中文输入法
  const [keyword, setKeyword] = useState(() => params.get('q') ?? '');
  const statusParam = params.get('status');
  const status = isHealth(statusParam) ? statusParam : undefined;
  const nodeFilter = params.get('node') ?? undefined;

  const setFilter = (key: 'status' | 'node', value: string | undefined) => {
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value) next.set(key, value);
        else next.delete(key);
        return next;
      },
      { replace: true },
    );
  };

  const filtered = useMemo(() => {
    const text = keyword.trim().toLowerCase();
    return (accounts.data ?? []).filter((account) => {
      if (status && account.health !== status) return false;
      if (nodeFilter === UNASSIGNED) {
        if (account.nodeId) return false;
      } else if (nodeFilter && account.nodeId !== nodeFilter && account.targetNodeId !== nodeFilter) {
        return false;
      }
      if (!text) return true;
      return [account.name, account.email, account.usage?.email, account.note, account.accountId]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
        .includes(text);
    });
  }, [accounts.data, keyword, status, nodeFilter]);

  // 批量操作只作用于当前筛选结果中被选中的账号，避免误操作看不见的行
  const selected = useMemo(() => {
    const keys = new Set(selectedKeys);
    return filtered.filter((account) => keys.has(account.accountId));
  }, [filtered, selectedKeys]);
  const selectedIds = selected.map((account) => account.accountId);
  const clearSelection = useCallback(() => setSelectedKeys([]), []);

  const nodeOptions = useMemo(() => {
    const list = (nodes.data ?? []).map((node) => ({ value: node.nodeId, label: node.name || node.nodeId }));
    // 链接带来的节点不在列表中（例如已终止）时仍保留该选项
    if (nodeFilter && nodeFilter !== UNASSIGNED && !list.some((option) => option.value === nodeFilter)) {
      list.push({ value: nodeFilter, label: nodeFilter });
    }
    return [{ value: UNASSIGNED, label: '未分配' }, ...list];
  }, [nodes.data, nodeFilter]);

  const runBulk = (action: AccountsActionRequest['action']) => {
    bulkAction.mutate({ action, accountIds: selectedIds }, { onSuccess: clearSelection });
  };

  // 这些函数的引用在多次渲染间保持不变，表格列定义因此不必每 5 秒重建
  const showDialog = dialog.show;
  const updateOne = updateAccount.mutate;
  const deleteOne = deleteAccount.mutateAsync;
  const actOnAccounts = bulkAction.mutate;

  const onRowAction = useCallback(
    (action: RowAction, account: AccountView) => {
      const { accountId } = account;
      switch (action) {
        case 'edit':
          showDialog({ kind: 'edit', account });
          break;
        case 'move':
          showDialog({ kind: 'move', accounts: [account], bulk: false });
          break;
        case 'models':
          showDialog({ kind: 'models', accounts: [account], bulk: false });
          break;
        case 'credential':
          showDialog({ kind: 'credential', account });
          break;
        case 'export':
          showDialog({ kind: 'export', account });
          break;
        case 'enable':
          updateOne({ accountId, body: { enabled: true } });
          break;
        case 'disable':
          updateOne({ accountId, body: { enabled: false } });
          break;
        case 'health-check':
        case 'reset-health':
          actOnAccounts({ action, accountIds: [accountId] });
          break;
        case 'delete':
          confirm({
            title: `删除账号「${account.name}」？`,
            content: '账号会从所在节点移除，控制面保存的凭据副本也会一并删除，无法恢复。',
            okText: '删除',
            danger: true,
            onOk: () => deleteOne(accountId),
          });
          break;
      }
    },
    [showDialog, confirm, updateOne, deleteOne, actOnAccounts],
  );

  const columns = useMemo<TableColumnsType<AccountView>>(
    () => [
      ...accountColumns({ showNode: true }),
      {
        title: '操作',
        key: 'actions',
        fixed: 'right',
        render: (_value, account) => (
          <Dropdown
            trigger={['click']}
            placement="bottomRight"
            menu={{ items: rowMenu(account), onClick: ({ key }) => onRowAction(key as RowAction, account) }}
          >
            <Button size="small" icon={<DownOutlined />} iconPlacement="end">
              操作
            </Button>
          </Dropdown>
        ),
      },
    ],
    [onRowAction],
  );

  // 某个模型在某个节点上已经没有账号可以处理：落到该节点的这类请求会失败
  const coverageGaps = useMemo(
    () => (accounts.data && nodes.data ? modelCoverageGaps(accounts.data, nodes.data) : []),
    [accounts.data, nodes.data],
  );

  const current = dialog.value;
  const hasFilter = Boolean(keyword || status || nodeFilter);

  return (
    <>
      <PageHeader
        title="账号"
        description="Kiro 账号及其凭据。每个账号同一时间只存在于一个节点上，由该节点负责刷新令牌。"
        extra={
          <>
            <Button
              icon={<ThunderboltOutlined />}
              loading={toolbarAction.isPending && toolbarAction.variables?.action === 'auto-assign'}
              onClick={() => toolbarAction.mutate({ action: 'auto-assign' })}
              title="把所有未分配的账号分配到账号最少的在线节点"
            >
              自动分配
            </Button>
            <Button
              icon={<ReloadOutlined />}
              loading={toolbarAction.isPending && toolbarAction.variables?.action === 'refresh-usage'}
              onClick={() => toolbarAction.mutate({ action: 'refresh-usage' })}
              title="让各节点重新查询所有账号的用量"
            >
              刷新用量
            </Button>
            <Button type="primary" icon={<ImportOutlined />} onClick={() => setImporting(true)}>
              导入账号
            </Button>
          </>
        }
      />

      <Flex gap={8} wrap style={{ marginBottom: 12 }}>
        <Input.Search
          allowClear
          placeholder="搜索名称、邮箱、备注"
          style={{ width: 260 }}
          value={keyword}
          onChange={(event) => setKeyword(event.target.value)}
        />
        <Select<AccountHealth>
          allowClear
          placeholder="全部状态"
          style={{ width: 140 }}
          value={status}
          onChange={(value) => setFilter('status', value)}
          options={ACCOUNT_HEALTH_ORDER.map((value) => ({ value, label: ACCOUNT_HEALTH[value].text }))}
        />
        <Select<string>
          allowClear
          placeholder="全部节点"
          style={{ width: 220 }}
          value={nodeFilter}
          onChange={(value) => setFilter('node', value)}
          options={nodeOptions}
          loading={nodes.isPending}
          showSearch={{ optionFilterProp: 'label' }}
        />
        <Typography.Text type="secondary" style={{ alignSelf: 'center' }}>
          {accounts.data ? `共 ${filtered.length} 个${hasFilter ? `（全部 ${accounts.data.length} 个）` : ''}` : ''}
        </Typography.Text>
      </Flex>

      {selected.length > 0 ? (
        <Alert
          type="info"
          style={{ marginBottom: 12 }}
          title={
            <Flex gap={8} align="center" wrap>
              <span>已选择 {selected.length} 个账号</span>
              <Space wrap size={8}>
                <Button size="small" onClick={() => dialog.show({ kind: 'move', accounts: selected, bulk: true })}>
                  迁移到…
                </Button>
                <Button size="small" onClick={() => dialog.show({ kind: 'models', accounts: selected, bulk: true })}>
                  可用模型…
                </Button>
                <Button size="small" disabled={bulkAction.isPending} onClick={() => runBulk('enable')}>
                  启用
                </Button>
                <Button size="small" disabled={bulkAction.isPending} onClick={() => runBulk('disable')}>
                  停用
                </Button>
                <Button size="small" disabled={bulkAction.isPending} onClick={() => runBulk('health-check')}>
                  健康检查
                </Button>
                <Button size="small" disabled={bulkAction.isPending} onClick={() => runBulk('reset-health')}>
                  重置健康状态
                </Button>
                <Button
                  size="small"
                  danger
                  disabled={bulkAction.isPending}
                  onClick={() =>
                    confirm({
                      title: `删除选中的 ${selected.length} 个账号？`,
                      content: '这些账号会从所在节点移除，控制面保存的凭据副本也会一并删除，无法恢复。',
                      okText: `删除 ${selected.length} 个账号`,
                      danger: true,
                      onOk: () =>
                        bulkAction.mutateAsync({ action: 'delete', accountIds: selectedIds }).then(clearSelection),
                    })
                  }
                >
                  删除
                </Button>
                <Button size="small" type="link" onClick={clearSelection}>
                  取消选择
                </Button>
              </Space>
            </Flex>
          }
        />
      ) : null}

      {coverageGaps.length > 0 ? (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          title="有模型在节点上没有账号可以处理，发到这些节点的对应请求会失败"
          description={coverageGaps.map((gap) => (
            <div key={gap.nodeId}>
              节点 {gap.nodeName}：<span className="mono">{gap.models.join('、')}</span>
            </div>
          ))}
        />
      ) : null}

      {accounts.isError ? <QueryError error={accounts.error} onRetry={() => void accounts.refetch()} /> : null}

      <Table<AccountView>
        rowKey="accountId"
        size="small"
        columns={columns}
        dataSource={filtered}
        loading={accounts.isPending}
        scroll={{ x: 'max-content' }}
        rowSelection={{
          selectedRowKeys: selectedIds,
          onChange: (keys) => setSelectedKeys(keys.map(String)),
        }}
        pagination={{ defaultPageSize: 20, showSizeChanger: true, pageSizeOptions: [20, 50, 100], showTotal: (total) => `共 ${total} 个` }}
        locale={{ emptyText: hasFilter ? '没有符合条件的账号' : '还没有账号，点击右上角“导入账号”添加' }}
      />

      <ImportAccountsDialog open={importing} onClose={() => setImporting(false)} />
      <Dialog
        open={dialog.open}
        title={current ? DIALOG_TITLE[current.kind] : ''}
        width={current?.kind === 'export' || current?.kind === 'credential' ? 640 : 520}
        onClose={dialog.hide}
      >
        {current?.kind === 'edit' ? (
          <EditAccountForm key={current.account.accountId} account={current.account} onClose={dialog.hide} />
        ) : null}
        {current?.kind === 'move' ? (
          <MoveAccountsForm
            accounts={current.accounts}
            nodes={nodes.data}
            onClose={dialog.hide}
            onDone={current.bulk ? clearSelection : undefined}
          />
        ) : null}
        {current?.kind === 'models' ? (
          <AccountModelsForm
            key={current.accounts.map((account) => account.accountId).join(',')}
            accounts={current.accounts}
            allAccounts={accounts.data ?? current.accounts}
            nodes={nodes.data}
            onClose={dialog.hide}
            onDone={current.bulk ? clearSelection : undefined}
          />
        ) : null}
        {current?.kind === 'credential' ? (
          <ReplaceCredentialForm key={current.account.accountId} account={current.account} onClose={dialog.hide} />
        ) : null}
        {current?.kind === 'export' ? (
          <ExportCredentialPanel key={current.account.accountId} account={current.account} onClose={dialog.hide} />
        ) : null}
      </Dialog>
    </>
  );
}

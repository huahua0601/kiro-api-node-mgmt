import { DownOutlined, ImportOutlined, ReloadOutlined, ThunderboltOutlined } from '@ant-design/icons';
import {
  MAX_PROBE_ACCOUNTS,
  modelCoverageGaps,
  probeSummary,
  type AccountHealth,
  type AccountView,
  type AccountsActionRequest,
} from '@kiro-mgmt/shared';
import { Alert, Button, Dropdown, Flex, Input, Select, Space, Table, Typography, type TableColumnsType } from 'antd';
import { useCallback, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  useAccounts,
  useAccountsAction,
  useBlockFailedModels,
  useDeleteAccount,
  useNodes,
  useUpdateAccount,
} from '../api/hooks';
import { accountMenuItems, type AccountAction } from '../components/accountActions';
import { accountColumns } from '../components/accountCells';
import { AccountDetailDrawer } from '../components/AccountDetailDrawer';
import { AccountModelsForm, modelCatalog } from '../components/AccountModelsForm';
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
  const blockFailed = useBlockFailedModels();

  // 搜索词用本地状态：路由更新是延迟提交的，直接绑定地址栏会打断中文输入法
  const [keyword, setKeyword] = useState(() => params.get('q') ?? '');
  const statusParam = params.get('status');
  const status = isHealth(statusParam) ? statusParam : undefined;
  const nodeFilter = params.get('node') ?? undefined;
  // 账号详情开着哪个账号记在地址栏里，可以直接把链接发给别人
  const detailId = params.get('account') ?? undefined;

  const setFilter = (key: 'status' | 'node' | 'account', value: string | undefined) => {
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
  const openDetail = useCallback(
    (account: AccountView) => {
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set('account', account.accountId);
          return next;
        },
        { replace: true },
      );
    },
    [setParams],
  );
  const closeDetail = () => setFilter('account', undefined);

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
    (action: AccountAction, account: AccountView) => {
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
        case 'probe-models':
          actOnAccounts({ action, accountIds: [accountId] });
          break;
        case 'delete':
          confirm({
            title: `删除账号「${account.name}」？`,
            content: '账号会从所在节点移除，控制面保存的凭据副本也会一并删除，无法恢复。',
            okText: '删除',
            danger: true,
            onOk: () =>
              deleteOne(accountId).then(() => {
                // 删除的正是详情里开着的账号：一并关掉详情
                setParams(
                  (prev) => {
                    if (prev.get('account') !== accountId) return prev;
                    const next = new URLSearchParams(prev);
                    next.delete('account');
                    return next;
                  },
                  { replace: true },
                );
              }),
          });
          break;
      }
    },
    [showDialog, confirm, updateOne, deleteOne, actOnAccounts, setParams],
  );

  const columns = useMemo<TableColumnsType<AccountView>>(
    () => [
      ...accountColumns({ showNode: true, onOpen: openDetail }),
      {
        title: '操作',
        key: 'actions',
        fixed: 'right',
        render: (_value, account) => (
          <Dropdown
            trigger={['click']}
            placement="bottomRight"
            menu={{ items: accountMenuItems(account), onClick: ({ key }) => onRowAction(key as AccountAction, account) }}
          >
            <Button size="small" icon={<DownOutlined />} iconPlacement="end">
              操作
            </Button>
          </Dropdown>
        ),
      },
    ],
    [onRowAction, openDetail],
  );

  // 某个模型在某个节点上已经没有账号可以处理：落到该节点的这类请求会失败
  const coverageGaps = useMemo(
    () => (accounts.data && nodes.data ? modelCoverageGaps(accounts.data, nodes.data) : []),
    [accounts.data, nodes.data],
  );

  // 模型检测发现不可用、但还没有禁用的模型。全部模型都失败的账号多半是账号本身有问题，另外提示，不建议逐个禁用
  const probeFindings = useMemo(() => {
    const toBlock: { account: AccountView; models: string[] }[] = [];
    const broken: AccountView[] = [];
    for (const account of accounts.data ?? []) {
      const summary = probeSummary(account);
      if (!summary || summary.failedAllowed.length === 0) continue;
      if (summary.allFailed) broken.push(account);
      else toBlock.push({ account, models: summary.failedAllowed });
    }
    return { toBlock, broken };
  }, [accounts.data]);

  const confirmProbe = () => {
    const modelCount = modelCatalog(nodes.data, []).length;
    confirm({
      title: `检测选中的 ${selected.length} 个账号的模型？`,
      content: `会用每个账号向每个模型各发一次最小请求${
        modelCount > 0 ? `（${modelCount} 个模型）` : ''
      }，消耗少量额度。同一个节点上的账号逐个检测，每个约需 1 分钟，结果会显示在“可用模型”一列和账号详情里。`,
      okText: '开始检测',
      onOk: () => bulkAction.mutateAsync({ action: 'probe-models', accountIds: selectedIds }).then(clearSelection),
    });
  };

  const current = dialog.value;
  const hasFilter = Boolean(keyword || status || nodeFilter);
  const detail = detailId ? accounts.data?.find((account) => account.accountId === detailId) : undefined;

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
                <Button
                  size="small"
                  disabled={bulkAction.isPending || selected.length > MAX_PROBE_ACCOUNTS}
                  title={selected.length > MAX_PROBE_ACCOUNTS ? `一次最多检测 ${MAX_PROBE_ACCOUNTS} 个账号` : undefined}
                  onClick={confirmProbe}
                >
                  检测模型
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

      {probeFindings.toBlock.length > 0 ? (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          title={`模型检测发现 ${probeFindings.toBlock.length} 个账号有模型不可用，但还没有禁用`}
          description={
            <>
              {probeFindings.toBlock.map(({ account, models }) => (
                <div key={account.accountId}>
                  <Typography.Link onClick={() => openDetail(account)}>{account.name}</Typography.Link>：
                  <span className="mono">{models.join('、')}</span>
                </div>
              ))}
              <div style={{ marginTop: 4 }}>请求分到这些账号、又用到这些模型时会出错。禁用后，这类请求会交给其他账号处理。</div>
            </>
          }
          action={
            <Button
              size="small"
              type="primary"
              loading={blockFailed.isPending}
              onClick={() =>
                blockFailed.mutate(
                  probeFindings.toBlock.map(({ account, models }) => ({ accountId: account.accountId, models })),
                )
              }
            >
              禁用这些模型
            </Button>
          }
        />
      ) : null}
      {probeFindings.broken.length > 0 ? (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 12 }}
          title="有账号在模型检测中所有模型都失败，多半是账号本身的问题（凭据失效、额度用完）"
          description={probeFindings.broken.map((account, index) => (
            <span key={account.accountId}>
              {index > 0 ? '、' : ''}
              <Typography.Link onClick={() => openDetail(account)}>{account.name}</Typography.Link>
            </span>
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

      <AccountDetailDrawer
        open={detailId !== undefined}
        account={detail}
        loading={accounts.isPending}
        nodes={nodes.data}
        onClose={closeDetail}
        onAction={onRowAction}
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

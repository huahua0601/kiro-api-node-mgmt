import { DownloadOutlined } from '@ant-design/icons';
import type { AccountView, KiroCredential, NodeView } from '@kiro-mgmt/shared';
import { useMutation } from '@tanstack/react-query';
import { Alert, Button, Checkbox, Form, Input, Select, Space, Typography } from 'antd';
import { useMemo, useState } from 'react';
import { api } from '../api/client';
import { useAccountsAction, useMoveAccount, useReplaceCredential, useUpdateAccount } from '../api/hooks';
import { copyText, downloadText, errorMessage, parseJsonObject } from '../lib/format';
import { NODE_STATUS } from '../lib/labels';
import { CopyableText } from './common';
import { DialogFooter } from './Dialog';

// ───────────────────────────── 编辑 ─────────────────────────────

interface EditValues {
  name: string;
  note?: string;
}

export function EditAccountForm({ account, onClose }: { account: AccountView; onClose: () => void }) {
  const update = useUpdateAccount();
  return (
    <Form<EditValues>
      layout="vertical"
      initialValues={{ name: account.name, note: account.note ?? '' }}
      onFinish={(values) =>
        update.mutate(
          { accountId: account.accountId, body: { name: values.name.trim(), note: values.note?.trim() ?? '' } },
          { onSuccess: onClose },
        )
      }
    >
      <Form.Item label="账号 ID">
        <CopyableText text={account.accountId} />
      </Form.Item>
      <Form.Item name="name" label="名称" rules={[{ required: true, whitespace: true, message: '请填写名称' }]}>
        <Input maxLength={60} autoComplete="off" />
      </Form.Item>
      <Form.Item name="note" label="备注">
        <Input.TextArea maxLength={500} showCount autoSize={{ minRows: 2, maxRows: 6 }} />
      </Form.Item>
      <DialogFooter onCancel={onClose} okText="保存" loading={update.isPending} />
    </Form>
  );
}

// ───────────────────────────── 迁移 ─────────────────────────────

const UNASSIGN = '__unassign__';

interface MoveAccountsFormProps {
  accounts: AccountView[];
  nodes: NodeView[] | undefined;
  onClose: () => void;
  /** 提交成功后调用（批量操作用来清空选择） */
  onDone?: () => void;
}

/** 迁移一个或多个账号到指定节点，或取消分配 */
export function MoveAccountsForm({ accounts, nodes, onClose, onDone }: MoveAccountsFormProps) {
  const moveOne = useMoveAccount();
  const moveMany = useAccountsAction();
  const [target, setTarget] = useState<string>();
  const [force, setForce] = useState(false);

  const nodeById = useMemo(() => new Map((nodes ?? []).map((node) => [node.nodeId, node])), [nodes]);
  /**
   * 当前所在节点失联（心跳不新鲜）的账号：只有这种情况才提供强制迁移。
   * 按心跳而不是状态判断：正在终止的节点状态是“终止中”，但仍然在线，可以正常交回凭据
   */
  const stranded = accounts.filter((account) => account.nodeId && !nodeById.get(account.nodeId)?.online);
  const strandedNodes = [...new Set(stranded.map((account) => account.nodeName || account.nodeId))];
  const sourceNodeIds = new Set(accounts.map((account) => account.nodeId));
  const allUnassigned = accounts.every((account) => !account.nodeId);
  const migrating = accounts.filter((account) => account.health === 'migrating');
  const anyMigrating = migrating.length > 0;

  const options = [
    { value: UNASSIGN, label: '取消分配（放回账号池）', disabled: allUnassigned },
    ...(nodes ?? [])
      .filter((node) => node.status !== 'terminated' && node.status !== 'terminating')
      .map((node) => {
        // 已分配且都在这个节点上：迁到自己没有意义；迁移中的账号则可以重新指定任意目标
        const isOnlySource = !anyMigrating && sourceNodeIds.size === 1 && sourceNodeIds.has(node.nodeId);
        const terminating = node.op?.type === 'terminate';
        const notes = [
          `${node.accountCount} 个账号`,
          terminating ? '正在终止' : node.status !== 'online' ? `${NODE_STATUS[node.status]?.text ?? node.status}，上线后才会加载账号` : '',
          isOnlySource ? '当前所在节点' : '',
        ].filter(Boolean);
        return {
          value: node.nodeId,
          label: `${node.name || node.nodeId}（${notes.join('，')}）`,
          disabled: terminating || isOnlySource,
        };
      }),
  ];

  const pending = moveOne.isPending || moveMany.isPending;
  const submit = () => {
    if (!target) return;
    const nodeId = target === UNASSIGN ? null : target;
    const useForce = stranded.length > 0 && force;
    const done = () => {
      onDone?.();
      onClose();
    };
    const single = accounts.length === 1 ? accounts[0] : undefined;
    if (single) {
      moveOne.mutate({ accountId: single.accountId, body: { nodeId, force: useForce } }, { onSuccess: done });
    } else {
      moveMany.mutate(
        { action: 'move', accountIds: accounts.map((account) => account.accountId), nodeId, force: useForce },
        { onSuccess: done },
      );
    }
  };

  return (
    <Form layout="vertical" onFinish={submit}>
      <Typography.Paragraph type="secondary">
        {accounts.length === 1 ? `账号「${accounts[0]?.name}」` : `已选择 ${accounts.length} 个账号`}
        {allUnassigned
          ? '。未分配的账号会直接分配到所选节点，节点下一次同步时加载。'
          : '。迁移分两步进行：原节点先交回最新凭据，目标节点再加载，最长约需一分钟，期间账号显示为“迁移中”。'}
      </Typography.Paragraph>
      {anyMigrating ? (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          title={
            accounts.length === 1
              ? `该账号正在迁移到${migrating[0]?.targetNodeName ? `「${migrating[0].targetNodeName}」` : '未分配状态'}，重新选择目标会改变迁移去向`
              : `其中 ${migrating.length} 个账号正在迁移中，重新选择目标会改变它们的迁移去向`
          }
        />
      ) : null}
      <Form.Item label="目标" required>
        <Select<string>
          placeholder="选择目标节点，或取消分配"
          options={options}
          value={target}
          onChange={setTarget}
          showSearch={{ optionFilterProp: 'label' }}
        />
      </Form.Item>
      {stranded.length > 0 ? (
        <>
          <Alert
            type="warning"
            showIcon
            style={{ marginBottom: 12 }}
            title={`原节点「${strandedNodes.join('、')}」当前不在线，无法交回最新凭据`}
            description={
              <>
                不勾选强制迁移时，{stranded.length === accounts.length ? '迁移' : `其中 ${stranded.length} 个账号的迁移`}
                会等到原节点恢复在线后才完成。强制迁移会直接使用控制面最后同步到的凭据副本，该副本可能已经过期，迁移后账号可能需要重新登录。
              </>
            }
          />
          <Checkbox checked={force} onChange={(event) => setForce(event.target.checked)}>
            强制迁移（不等待原节点，使用最后同步的凭据副本）
          </Checkbox>
        </>
      ) : null}
      <DialogFooter onCancel={onClose} okText={allUnassigned ? '分配' : '开始迁移'} okDisabled={!target} loading={pending} />
    </Form>
  );
}

// ───────────────────────────── 更新凭据 ─────────────────────────────

export function ReplaceCredentialForm({ account, onClose }: { account: AccountView; onClose: () => void }) {
  const replace = useReplaceCredential();
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);

  const submit = () => {
    let credential: KiroCredential;
    try {
      credential = parseJsonObject(text);
    } catch (err) {
      setError(errorMessage(err));
      return;
    }
    setError(null);
    replace.mutate({ accountId: account.accountId, credential }, { onSuccess: onClose });
  };

  return (
    <Form layout="vertical" onFinish={submit}>
      <Typography.Paragraph type="secondary">
        粘贴账号「{account.name}」新的 <Typography.Text code>kiro-auth-token.json</Typography.Text>{' '}
        内容。保存后会替换控制面保存的凭据，并下发到所在节点。Builder ID / IAM Identity Center 凭据需同时包含 clientId 与
        clientSecret。
      </Typography.Paragraph>
      <Form.Item validateStatus={error ? 'error' : undefined} help={error ?? undefined}>
        <Input.TextArea
          className="mono"
          autoFocus
          spellCheck={false}
          autoSize={{ minRows: 8, maxRows: 16 }}
          placeholder={'{\n  "accessToken": "...",\n  "refreshToken": "...",\n  "expiresAt": "..."\n}'}
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            setError(null);
          }}
        />
      </Form.Item>
      <DialogFooter onCancel={onClose} okText="更新凭据" okDisabled={!text.trim()} loading={replace.isPending} />
    </Form>
  );
}

// ───────────────────────────── 导出凭据 ─────────────────────────────

/** 先确认，再拉取并展示凭据；对话框关闭后内容即被丢弃 */
export function ExportCredentialPanel({ account, onClose }: { account: AccountView; onClose: () => void }) {
  // 凭据是敏感数据：不进查询缓存，也不在变更缓存里保留
  const load = useMutation({ mutationFn: () => api.getCredential(account.accountId), gcTime: 0 });
  const json = load.data ? JSON.stringify(load.data.credential, null, 2) : null;
  const filename = `kiro-auth-token-${account.name.replace(/[^\w.@-]+/g, '_') || account.accountId}.json`;

  if (json === null) {
    return (
      <>
        <Alert
          type="warning"
          showIcon
          title={`即将显示账号「${account.name}」的完整凭据`}
          description="凭据包含访问令牌和刷新令牌，拿到它的人可以直接使用该账号。请确认周围环境安全，并妥善保管导出的内容。本次导出会记录在事件中。"
        />
        <DialogFooter onCancel={onClose} onOk={() => load.mutate()} okText="确认导出" loading={load.isPending} />
      </>
    );
  }

  return (
    <>
      <Typography.Paragraph type="secondary">
        以下为控制面最后同步到的凭据副本，可直接保存为 <Typography.Text code>kiro-auth-token.json</Typography.Text>。
      </Typography.Paragraph>
      <pre className="json-view">{json}</pre>
      <DialogFooter
        onCancel={onClose}
        cancelText="关闭"
        okText="复制"
        onOk={() => void copyText(json, '凭据已复制')}
        extra={
          <Space>
            <Button icon={<DownloadOutlined />} onClick={() => downloadText(filename, json)}>
              下载 JSON
            </Button>
          </Space>
        }
      />
    </>
  );
}

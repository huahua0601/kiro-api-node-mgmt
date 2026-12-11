import { DeleteOutlined, ExportOutlined, LoadingOutlined, UploadOutlined } from '@ant-design/icons';
import {
  maskSecret,
  type AccountView,
  type AssignTarget,
  type DeviceLoginSession,
  type ImportAccountResult,
  type KiroCredential,
} from '@kiro-mgmt/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Checkbox, Flex, Form, Input, Result, Statistic, Table, Tabs, Tag, Typography } from 'antd';
import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { api } from '../api/client';
import { refreshLiveQueries, useAccounts, useImportAccounts, useNodes } from '../api/hooks';
import { toast } from '../lib/feedback';
import { errorMessage } from '../lib/format';
import { CopyButton, Hint } from './common';
import { Dialog, DialogFooter } from './Dialog';
import { AssignTargetSelect } from './pickers';

const DEFAULT_REGION = 'us-east-1';
/** 单次导入的数量上限（与接口一致）；需要联网校验令牌的导入受接口 30 秒超时限制，上限更小 */
const MAX_PLAIN_IMPORT = 200;
const MAX_VALIDATED_IMPORT = 50;
/** Kiro 默认的凭据文件名，不适合当作账号名称 */
const GENERIC_FILE_NAME = 'kiro-auth-token';
/** 账号名称长度上限（与接口编辑账号时的校验一致） */
const ACCOUNT_NAME_MAX = 60;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 文本可以是一份凭据（JSON 对象）或多份凭据（JSON 数组） */
function parseCredentials(text: string): KiroCredential[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    throw new Error(`不是有效的 JSON：${errorMessage(err)}`);
  }
  const list: unknown[] = Array.isArray(value) ? value : [value];
  if (list.length === 0) throw new Error('数组为空');
  return list.map((item, index) => {
    if (!isRecord(item)) throw new Error(`第 ${index + 1} 项不是 JSON 对象`);
    return item;
  });
}

interface CredentialFile {
  id: string;
  fileName: string;
  credentials: KiroCredential[];
  error?: string;
}

/** 一条待导入的凭据及其在结果列表里的来源说明 */
interface PendingItem {
  credential: KiroCredential;
  name?: string;
  source: string;
}

interface ImportOutcome {
  results: ImportAccountResult[];
  /** 与提交顺序一致的来源说明 */
  sources: string[];
}

// ───────────────────────────── 导入结果 ─────────────────────────────

interface ImportResultsProps {
  outcome: ImportOutcome;
  /** 已有账号的 ID → 名称，用来说明与哪个账号重复 */
  accountNames: Map<string, string>;
  onBack: () => void;
  onClose: () => void;
}

function ImportResults({ outcome, accountNames, onBack, onClose }: ImportResultsProps) {
  // 三类互斥：与已有账号重复的单独统计，不计入成功或失败
  const duplicated = outcome.results.filter((item) => item.duplicateOf).length;
  const succeeded = outcome.results.filter((item) => item.ok && !item.duplicateOf).length;
  const failed = outcome.results.length - duplicated - succeeded;
  return (
    <>
      <Alert
        type={failed > 0 ? 'warning' : 'success'}
        showIcon
        style={{ marginBottom: 12 }}
        title={`共 ${outcome.results.length} 项：成功 ${succeeded}，重复 ${duplicated}，失败 ${failed}`}
      />
      <Table<ImportAccountResult>
        rowKey="index"
        size="small"
        pagination={false}
        scroll={{ y: 320 }}
        dataSource={outcome.results}
        columns={[
          { title: '#', dataIndex: 'index', width: 48, render: (index: number) => index + 1 },
          { title: '来源', key: 'source', width: 180, render: (_value, item) => outcome.sources[item.index] ?? '—' },
          { title: '账号名称', dataIndex: 'name', width: 160, render: (name: string | undefined) => name ?? '—' },
          {
            title: '结果',
            key: 'result',
            width: 80,
            render: (_value, item) =>
              item.duplicateOf ? (
                <Tag color="orange">重复</Tag>
              ) : item.ok ? (
                <Tag color="success">成功</Tag>
              ) : (
                <Tag color="error">失败</Tag>
              ),
          },
          {
            title: '说明',
            key: 'detail',
            render: (_value, item) =>
              item.duplicateOf ? (
                <>
                  与已有账号{' '}
                  {accountNames.has(item.duplicateOf) ? (
                    <strong title={item.duplicateOf}>{accountNames.get(item.duplicateOf)}</strong>
                  ) : (
                    <span className="mono">{item.duplicateOf}</span>
                  )}{' '}
                  重复，未导入
                </>
              ) : (
                (item.error ?? '')
              ),
          },
        ]}
      />
      <DialogFooter onCancel={onBack} cancelText="继续导入" onOk={onClose} okText="完成" />
    </>
  );
}

// ───────────────────────────── 凭据 JSON ─────────────────────────────

function JsonImportTab({ target, onDone }: { target: AssignTarget; onDone: (outcome: ImportOutcome) => void }) {
  const importAccounts = useImportAccounts();
  const fileInput = useRef<HTMLInputElement>(null);
  const [text, setText] = useState('');
  const [textError, setTextError] = useState<string | null>(null);
  const [files, setFiles] = useState<CredentialFile[]>([]);
  const [validate, setValidate] = useState(false);

  const onFiles = async (event: ChangeEvent<HTMLInputElement>) => {
    const picked = Array.from(event.target.files ?? []);
    event.target.value = '';
    const loaded = await Promise.all(
      picked.map(async (file): Promise<CredentialFile> => {
        const id = `${file.name}-${file.size}-${file.lastModified}`;
        try {
          return { id, fileName: file.name, credentials: parseCredentials(await file.text()) };
        } catch (err) {
          return { id, fileName: file.name, credentials: [], error: errorMessage(err) };
        }
      }),
    );
    setFiles((prev) => [...prev.filter((item) => !loaded.some((next) => next.id === item.id)), ...loaded]);
  };

  const fileCount = files.reduce((sum, file) => sum + file.credentials.length, 0);
  const hasBadFile = files.some((file) => file.error);

  const submit = () => {
    const items: PendingItem[] = [];
    for (const file of files) {
      const base = file.fileName.replace(/\.json$/i, '').trim();
      file.credentials.forEach((credential, index) => {
        const suffix = file.credentials.length > 1 ? `-${index + 1}` : '';
        const name =
          !base || base === GENERIC_FILE_NAME ? undefined : `${base.slice(0, ACCOUNT_NAME_MAX - suffix.length)}${suffix}`;
        const source = file.credentials.length > 1 ? `${file.fileName} #${index + 1}` : file.fileName;
        items.push({ credential, name, source });
      });
    }
    if (text.trim()) {
      let pasted: KiroCredential[];
      try {
        pasted = parseCredentials(text);
      } catch (err) {
        setTextError(errorMessage(err));
        return;
      }
      pasted.forEach((credential, index) => items.push({ credential, source: `粘贴内容 #${index + 1}` }));
    }
    setTextError(null);
    if (items.length === 0) {
      setTextError('请粘贴凭据 JSON，或选择凭据文件');
      return;
    }
    const limit = validate ? MAX_VALIDATED_IMPORT : MAX_PLAIN_IMPORT;
    if (items.length > limit) {
      setTextError(`共 ${items.length} 份凭据，单次最多导入 ${limit} 份${validate ? '（开启校验时）' : ''}，请分批导入`);
      return;
    }
    // names 与 credentials 按下标对应：把有名称的排在前面，names 只覆盖这一段，其余由系统命名
    const named = items.filter((item) => item.name !== undefined);
    const ordered = [...named, ...items.filter((item) => item.name === undefined)];
    importAccounts.mutate(
      {
        kind: 'json',
        credentials: ordered.map((item) => item.credential),
        names: named.length > 0 ? named.map((item) => item.name ?? '') : undefined,
        target,
        validate,
      },
      {
        onSuccess: (data) => {
          setText('');
          setFiles([]);
          onDone({ results: data.results, sources: ordered.map((item) => item.source) });
        },
      },
    );
  };

  return (
    <Form layout="vertical" onFinish={submit}>
      <Typography.Paragraph type="secondary">
        粘贴 <Typography.Text code>kiro-auth-token.json</Typography.Text> 的内容（Kiro 登录后位于{' '}
        <Typography.Text code>~/.aws/sso/cache/</Typography.Text>），可以是一个 JSON 对象，也可以是多个对象组成的数组。Builder
        ID / IAM Identity Center 登录的凭据还必须包含 <Typography.Text code>clientId</Typography.Text> 和{' '}
        <Typography.Text code>clientSecret</Typography.Text>。
      </Typography.Paragraph>
      <Form.Item validateStatus={textError ? 'error' : undefined} help={textError ?? undefined}>
        <Input.TextArea
          className="mono"
          spellCheck={false}
          autoSize={{ minRows: 6, maxRows: 12 }}
          placeholder={'{\n  "accessToken": "...",\n  "refreshToken": "...",\n  "expiresAt": "..."\n}'}
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            setTextError(null);
          }}
        />
      </Form.Item>
      {/* 用内联样式隐藏：antd 的表单样式会让只带 hidden 属性的 input 仍然显示出来 */}
      <input
        ref={fileInput}
        type="file"
        accept=".json,application/json"
        multiple
        style={{ display: 'none' }}
        onChange={(event) => void onFiles(event)}
      />
      <Flex gap={12} align="center" wrap>
        <Button icon={<UploadOutlined />} onClick={() => fileInput.current?.click()}>
          选择 .json 文件
        </Button>
        <Hint>可多选；文件只在浏览器中读取。文件名（去掉扩展名）会作为账号名称，默认文件名 kiro-auth-token 除外。</Hint>
      </Flex>
      {files.length > 0 ? (
        <div className="file-list">
          {files.map((file) => (
            <Flex key={file.id} justify="space-between" align="center" gap={8}>
              <span>
                <span className="mono">{file.fileName}</span>{' '}
                {file.error ? (
                  <Typography.Text type="danger">解析失败：{file.error}</Typography.Text>
                ) : (
                  <Typography.Text type="secondary">{file.credentials.length} 份凭据</Typography.Text>
                )}
              </span>
              <Button
                type="text"
                size="small"
                icon={<DeleteOutlined />}
                aria-label={`移除 ${file.fileName}`}
                onClick={() => setFiles((prev) => prev.filter((item) => item.id !== file.id))}
              />
            </Flex>
          ))}
        </div>
      ) : null}
      <div style={{ marginTop: 16 }}>
        <Checkbox checked={validate} onChange={(event) => setValidate(event.target.checked)}>
          导入时校验（刷新一次令牌，确认凭据有效）
        </Checkbox>
        <div>
          <Hint>
            单次最多导入 {MAX_PLAIN_IMPORT} 份；开启校验时每份都要联网刷新，单次最多 {MAX_VALIDATED_IMPORT} 份。
          </Hint>
        </div>
      </div>
      <Flex justify="flex-end" style={{ marginTop: 16 }}>
        <Button type="primary" htmlType="submit" loading={importAccounts.isPending} disabled={hasBadFile}>
          {fileCount > 0 ? `导入（文件中 ${fileCount} 份${text.trim() ? ' + 粘贴内容' : ''}）` : '导入'}
        </Button>
      </Flex>
      {hasBadFile ? <Hint>请先移除解析失败的文件。</Hint> : null}
    </Form>
  );
}

// ───────────────────────────── RefreshToken 批量 ─────────────────────────────

function TokenImportTab({ target, onDone }: { target: AssignTarget; onDone: (outcome: ImportOutcome) => void }) {
  const importAccounts = useImportAccounts();
  const [text, setText] = useState('');
  const [region, setRegion] = useState(DEFAULT_REGION);
  const tokens = [...new Set(text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))];

  const submit = () => {
    if (tokens.length === 0 || tokens.length > MAX_VALIDATED_IMPORT) return;
    importAccounts.mutate(
      { kind: 'refresh-tokens', refreshTokens: tokens, region: region.trim() || undefined, target },
      {
        onSuccess: (data) => {
          setText('');
          onDone({ results: data.results, sources: tokens.map((token) => `令牌 ${maskSecret(token, 6)}`) });
        },
      },
    );
  };

  return (
    <Form layout="vertical" onFinish={submit}>
      <Typography.Paragraph type="secondary">
        适用于通过 Google / GitHub 社交登录的 Kiro 账号。每行填写一个 refreshToken，重复的行会自动去掉。导入时会逐个刷新令牌以确认有效，单次最多{' '}
        {MAX_VALIDATED_IMPORT} 个。
      </Typography.Paragraph>
      <Form.Item
        label="RefreshToken 列表"
        validateStatus={tokens.length > MAX_VALIDATED_IMPORT ? 'error' : undefined}
        help={
          tokens.length > MAX_VALIDATED_IMPORT
            ? `已填写 ${tokens.length} 个，超过单次上限 ${MAX_VALIDATED_IMPORT} 个，请分批导入`
            : undefined
        }
      >
        <Input.TextArea
          className="mono"
          spellCheck={false}
          autoSize={{ minRows: 6, maxRows: 12 }}
          placeholder="每行一个 refreshToken"
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
      </Form.Item>
      <Form.Item label="区域" extra="Kiro 认证服务所在区域，一般保持默认。">
        <Input className="mono" style={{ maxWidth: 220 }} value={region} onChange={(event) => setRegion(event.target.value)} />
      </Form.Item>
      <Flex justify="flex-end">
        <Button
          type="primary"
          htmlType="submit"
          loading={importAccounts.isPending}
          disabled={tokens.length === 0 || tokens.length > MAX_VALIDATED_IMPORT}
        >
          {tokens.length > 0 ? `导入 ${tokens.length} 个账号` : '导入'}
        </Button>
      </Flex>
    </Form>
  );
}

// ───────────────────────────── Builder ID 设备登录 ─────────────────────────────

type DeviceState =
  | { phase: 'idle' }
  | { phase: 'starting' }
  | { phase: 'waiting'; session: DeviceLoginSession }
  | { phase: 'done'; account?: AccountView; message?: string }
  | { phase: 'failed'; reason: 'expired' | 'denied' | 'error'; message?: string };

const FAILURE_TITLE: Record<'expired' | 'denied' | 'error', string> = {
  expired: '登录已超时',
  denied: '授权被拒绝',
  error: '登录失败',
};

function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

function DeviceLoginTab({ target }: { target: AssignTarget }) {
  const queryClient = useQueryClient();
  const [startUrl, setStartUrl] = useState('');
  const [region, setRegion] = useState(DEFAULT_REGION);
  const [name, setName] = useState('');
  const [state, setState] = useState<DeviceState>({ phase: 'idle' });
  const [pollError, setPollError] = useState<string | null>(null);
  const session = state.phase === 'waiting' ? state.session : null;

  // 按接口给的间隔轮询，直到状态不再是 pending 或超过 expiresAt
  useEffect(() => {
    if (!session) return;
    const controller = new AbortController();
    const intervalMs = Math.max(1, session.intervalSeconds) * 1000;
    const expiresAt = Date.parse(session.expiresAt);
    let timer: number | undefined;
    let stopped = false;

    const poll = async () => {
      if (stopped) return;
      if (Date.now() >= expiresAt) {
        setState({ phase: 'failed', reason: 'expired' });
        return;
      }
      try {
        const response = await api.pollDeviceLogin(session.sessionId, controller.signal);
        if (stopped) return;
        setPollError(null);
        if (response.status === 'done') {
          setState({ phase: 'done', account: response.account, message: response.message });
          void refreshLiveQueries(queryClient);
          return;
        }
        if (response.status !== 'pending') {
          setState({ phase: 'failed', reason: response.status, message: response.message });
          return;
        }
      } catch (err) {
        if (stopped) return;
        // 单次轮询失败不终止流程，下个间隔继续
        setPollError(errorMessage(err));
      }
      timer = window.setTimeout(() => void poll(), intervalMs);
    };
    timer = window.setTimeout(() => void poll(), intervalMs);

    return () => {
      stopped = true;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [session, queryClient]);

  const start = async () => {
    setState({ phase: 'starting' });
    setPollError(null);
    try {
      const created = await api.startDeviceLogin({
        startUrl: startUrl.trim() || undefined,
        region: region.trim() || undefined,
        name: name.trim() || undefined,
        target,
      });
      setState({ phase: 'waiting', session: created });
    } catch (err) {
      toast().error(errorMessage(err));
      setState({ phase: 'idle' });
    }
  };

  if (state.phase === 'waiting') {
    const { session: current } = state;
    const link = isHttpUrl(current.verificationUriComplete) ? current.verificationUriComplete : undefined;
    return (
      <div className="device-login">
        <Typography.Paragraph type="secondary">
          在浏览器中打开验证页面，确认页面显示的代码与下面一致，然后登录并授权。授权完成后这里会自动导入账号。
        </Typography.Paragraph>
        <div className="device-code">
          <span>{current.userCode}</span>
          <CopyButton text={current.userCode} title="复制代码" />
        </div>
        <Button type="primary" icon={<ExportOutlined />} href={link} target="_blank" rel="noopener noreferrer" disabled={!link}>
          打开验证页面
        </Button>
        <Typography.Paragraph type="secondary" style={{ marginTop: 12 }}>
          也可以手动访问 <span className="mono">{current.verificationUri}</span> 并输入上面的代码。
        </Typography.Paragraph>
        <Flex gap={8} align="center" justify="center">
          <LoadingOutlined />
          <span>等待授权{Number.isNaN(Date.parse(current.expiresAt)) ? '…' : '，剩余'}</span>
          {Number.isNaN(Date.parse(current.expiresAt)) ? null : (
            <Statistic.Timer
              type="countdown"
              value={Date.parse(current.expiresAt)}
              format="mm:ss"
              styles={{ content: { fontSize: 14 } }}
            />
          )}
        </Flex>
        {pollError ? (
          <Typography.Paragraph type="warning" style={{ marginTop: 8 }}>
            查询登录状态失败，将自动重试：{pollError}
          </Typography.Paragraph>
        ) : null}
        <Button style={{ marginTop: 12 }} onClick={() => setState({ phase: 'idle' })}>
          取消
        </Button>
      </div>
    );
  }

  if (state.phase === 'done') {
    return (
      <Result
        status="success"
        title="登录成功，账号已导入"
        subTitle={state.account ? `账号「${state.account.name}」${state.message ? `：${state.message}` : ''}` : state.message}
        extra={<Button onClick={() => setState({ phase: 'idle' })}>继续添加</Button>}
      />
    );
  }

  if (state.phase === 'failed') {
    return (
      <Result
        status={state.reason === 'expired' ? 'warning' : 'error'}
        title={FAILURE_TITLE[state.reason]}
        subTitle={state.message ?? (state.reason === 'expired' ? '没有在有效期内完成授权，请重新开始。' : undefined)}
        extra={
          <Button type="primary" onClick={() => setState({ phase: 'idle' })}>
            重新开始
          </Button>
        }
      />
    );
  }

  return (
    <Form layout="vertical" onFinish={() => void start()}>
      <Typography.Paragraph type="secondary">
        通过 AWS 设备授权流程登录，无需手动拷贝凭据文件。起始地址留空表示使用 Builder ID；使用 IAM Identity Center
        时填写组织的起始地址。
      </Typography.Paragraph>
      <Form.Item label="起始地址" extra="留空为 Builder ID；IAM Identity Center 形如 https://d-xxxxxxxxxx.awsapps.com/start">
        <Input
          className="mono"
          allowClear
          placeholder="留空表示 Builder ID"
          value={startUrl}
          onChange={(event) => setStartUrl(event.target.value)}
        />
      </Form.Item>
      <Flex gap={16} wrap>
        <Form.Item label="区域" extra="OIDC 区域，默认 us-east-1" style={{ flex: '1 1 180px' }}>
          <Input className="mono" value={region} onChange={(event) => setRegion(event.target.value)} />
        </Form.Item>
        <Form.Item label="账号名称" extra="可选，留空由系统命名" style={{ flex: '1 1 220px' }}>
          <Input maxLength={ACCOUNT_NAME_MAX} value={name} onChange={(event) => setName(event.target.value)} />
        </Form.Item>
      </Flex>
      <Flex justify="flex-end">
        <Button type="primary" htmlType="submit" loading={state.phase === 'starting'}>
          开始登录
        </Button>
      </Flex>
    </Form>
  );
}

// ───────────────────────────── 对话框 ─────────────────────────────

type ImportTab = 'json' | 'tokens' | 'device';

function ImportBody({ onClose }: { onClose: () => void }) {
  const nodes = useNodes({ poll: false });
  const accounts = useAccounts({ poll: false });
  const [target, setTarget] = useState<AssignTarget>('auto');
  const [tab, setTab] = useState<ImportTab>('json');
  const [outcome, setOutcome] = useState<ImportOutcome | null>(null);
  const accountNames = useMemo(
    () => new Map((accounts.data ?? []).map((account) => [account.accountId, account.name])),
    [accounts.data],
  );

  return (
    <>
      {outcome ? (
        <ImportResults outcome={outcome} accountNames={accountNames} onBack={() => setOutcome(null)} onClose={onClose} />
      ) : null}
      {/* 查看结果时只是隐藏，各页签的状态（例如正在等待的设备登录）得以保留 */}
      <div hidden={outcome !== null}>
        <Form layout="vertical">
          <Form.Item
            label="分配方式"
            extra="导入后账号放到哪个节点。暂不分配的账号留在账号池中，之后可手动迁移或使用“自动分配”。"
            style={{ marginBottom: 8 }}
          >
            <AssignTargetSelect value={target} onChange={setTarget} nodes={nodes.data} loading={nodes.isPending} />
          </Form.Item>
        </Form>
        <Tabs
          activeKey={tab}
          onChange={(key) => setTab(key as ImportTab)}
          items={[
            { key: 'json', label: '凭据 JSON', children: <JsonImportTab target={target} onDone={setOutcome} /> },
            { key: 'tokens', label: 'RefreshToken 批量', children: <TokenImportTab target={target} onDone={setOutcome} /> },
            { key: 'device', label: 'Builder ID 登录', children: <DeviceLoginTab target={target} /> },
          ]}
        />
      </div>
    </>
  );
}

export function ImportAccountsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Dialog open={open} title="导入账号" width={720} onClose={onClose}>
      <ImportBody onClose={onClose} />
    </Dialog>
  );
}

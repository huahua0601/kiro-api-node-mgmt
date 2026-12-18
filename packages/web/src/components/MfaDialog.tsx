import { SafetyCertificateOutlined } from '@ant-design/icons';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Descriptions, Flex, Form, Input, QRCode, Skeleton, Tag, Typography } from 'antd';
import { useState } from 'react';
import { useAuth } from '../auth/AuthContext';
import {
  describeMfaError,
  disableTotp,
  enableTotp,
  fetchTotpEnabled,
  startTotpSetup,
  verifyTotpSetup,
  type AuthErrorInfo,
  type MfaErrorInfo,
  type TotpSetup,
} from '../auth/cognito';
import { toast, useConfirm } from '../lib/feedback';
import { CopyableText, Hint } from './common';
import { Dialog, DialogFooter } from './Dialog';

const MFA_STATUS_KEY = ['mfa-status'] as const;
const AUTHENTICATOR_APPS = '身份验证器 App（如 Google Authenticator、Microsoft Authenticator、1Password）';

interface CodeForm {
  code?: string;
}

const codeRules = [{ required: true, pattern: /^\d{6}$/, message: '请输入 6 位数字验证码' }];

/** 密钥每 4 位一组显示，方便手动输入；复制时仍是不带空格的原文 */
function groupSecret(secret: string): string {
  return secret.replace(/(.{4})(?=.)/g, '$1 ');
}

function ScriptNote({ type }: { type: 'info' | 'warning' }) {
  return (
    <Alert
      type={type}
      showIcon
      style={{ marginTop: 16 }}
      title={
        <>
          开启两步验证后，<Typography.Text code>scripts/admin-api.sh</Typography.Text> 命令行脚本不能再用这个账号登录。
        </>
      }
    />
  );
}

interface ErrorAlertProps {
  info: AuthErrorInfo;
  /** 登录状态失效时的“重新登录” */
  onRelogin: () => void;
  onRetry?: () => void;
}

/** 账号自助设置（两步验证、修改密码）里的错误提示；登录状态失效时给出“重新登录” */
export function ErrorAlert({ info, onRelogin, onRetry }: ErrorAlertProps) {
  const action = info.relogin ? (
    <Button size="small" type="primary" onClick={onRelogin}>
      重新登录
    </Button>
  ) : onRetry ? (
    <Button size="small" onClick={onRetry}>
      重试
    </Button>
  ) : undefined;
  return <Alert type="error" showIcon title={info.message} action={action} style={{ marginBottom: 16 }} />;
}

function MfaSettings({ email, onClose }: { email: string; onClose: () => void }) {
  const queryClient = useQueryClient();
  const { signOut } = useAuth();
  const confirm = useConfirm();
  const status = useQuery({
    queryKey: MFA_STATUS_KEY,
    queryFn: () => fetchTotpEnabled(),
    // SDK 自己会重试网络错误和限流；这里再重试只会让“需要重新登录”这类确定的失败晚几秒才显示
    retry: false,
    // 每次打开对话框都重新读取，不先显示上次缓存的状态
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  /** 正在绑定身份验证器时的密钥；为空表示停留在状态页 */
  const [setup, setSetup] = useState<TotpSetup | null>(null);
  /** 验证码已通过校验、只差“开启”这一步（开启失败后重试时不再重复校验，同一个验证码不能用两次） */
  const [verified, setVerified] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MfaErrorInfo | null>(null);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(describeMfaError(err));
    } finally {
      setBusy(false);
    }
  };

  const relogin = () => void signOut().catch(() => undefined);

  /** 写入刚刚生效的状态；先取消可能还在途中的读取，免得它带回操作之前的旧状态 */
  const setEnabled = async (value: boolean) => {
    await queryClient.cancelQueries({ queryKey: MFA_STATUS_KEY });
    queryClient.setQueryData(MFA_STATUS_KEY, value);
  };

  const beginSetup = () =>
    run(async () => {
      const next = await startTotpSetup(email);
      setVerified(false);
      setSetup(next);
    });

  const finishSetup = (values: CodeForm) =>
    run(async () => {
      if (!verified) {
        await verifyTotpSetup((values.code ?? '').trim());
        setVerified(true);
      }
      await enableTotp();
      await setEnabled(true);
      setSetup(null);
      toast().success('两步验证已开启，下次登录时需要输入验证码');
    });

  const confirmDisable = () =>
    confirm({
      title: '关闭两步验证？',
      content: '关闭后登录时只需要密码，账号的安全性会降低。以后重新开启时，需要重新绑定身份验证器。',
      okText: '关闭两步验证',
      danger: true,
      onOk: () =>
        run(async () => {
          await disableTotp();
          await setEnabled(false);
          toast().success('两步验证已关闭');
        }),
    });

  const actionError = error ? <ErrorAlert info={error} onRelogin={relogin} /> : null;

  if (setup) {
    return (
      <Form<CodeForm> layout="vertical" requiredMark={false} onFinish={(values) => void finishSetup(values)}>
        {actionError}
        <Typography.Paragraph type="secondary">
          用{AUTHENTICATOR_APPS}扫描二维码；无法扫码时，可以在 App 里手动输入密钥，或使用设置链接。
        </Typography.Paragraph>
        <Flex justify="center" style={{ marginBottom: 16 }}>
          <QRCode type="svg" value={setup.uri} size={176} />
        </Flex>
        <Form.Item label="密钥" style={{ marginBottom: 12 }}>
          <CopyableText text={setup.secret} display={groupSecret(setup.secret)} />
        </Form.Item>
        <Form.Item label="设置链接" extra="链接里包含密钥，请不要发给其他人。">
          <CopyableText text={setup.uri} />
        </Form.Item>
        {verified ? (
          <Alert
            type="success"
            showIcon
            title="身份验证器已绑定，但两步验证还没有开启"
            description="点击下方的“开启两步验证”再试一次，不需要重新输入验证码。"
          />
        ) : (
          <Form.Item
            name="code"
            label="验证码"
            rules={codeRules}
            validateTrigger="onSubmit"
            extra="添加后，输入 App 里显示的 6 位验证码完成绑定。"
          >
            <Input
              autoFocus
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              placeholder="6 位数字"
              prefix={<SafetyCertificateOutlined />}
            />
          </Form.Item>
        )}
        <Hint>开启后，下次登录时除了密码，还需要输入身份验证器 App 里的验证码。</Hint>
        <DialogFooter onCancel={onClose} okText={verified ? '开启两步验证' : '验证并开启'} loading={busy} />
      </Form>
    );
  }

  const enabled = status.data;
  if (enabled === undefined) {
    return status.isError ? (
      // 重试期间查询回到加载状态，显示下面的骨架屏
      <ErrorAlert info={describeMfaError(status.error)} onRelogin={relogin} onRetry={() => void status.refetch()} />
    ) : (
      <Skeleton active paragraph={{ rows: 3 }} />
    );
  }

  return (
    <>
      {actionError}
      <Descriptions
        size="small"
        column={1}
        items={[
          { key: 'account', label: '账号', children: email },
          {
            key: 'status',
            label: '当前状态',
            children: <Tag color={enabled ? 'success' : 'default'}>{enabled ? '已开启' : '未开启'}</Tag>,
          },
        ]}
      />
      <Typography.Paragraph type="secondary" style={{ margin: '4px 0 0' }}>
        {enabled
          ? '登录时除了密码，还需要输入身份验证器 App 里的 6 位验证码。'
          : `开启后，登录时除了密码，还需要输入${AUTHENTICATOR_APPS}里的 6 位验证码，密码泄露时账号也不会被直接登录。`}
      </Typography.Paragraph>
      <ScriptNote type={enabled ? 'info' : 'warning'} />
      {enabled ? (
        <Flex justify="flex-end" gap={8} style={{ marginTop: 24 }}>
          <Button danger loading={busy} onClick={confirmDisable}>
            关闭两步验证
          </Button>
          <Button type="primary" onClick={onClose}>
            完成
          </Button>
        </Flex>
      ) : (
        <DialogFooter onCancel={onClose} onOk={() => void beginSetup()} okText="开启两步验证" loading={busy} />
      )}
    </>
  );
}

interface MfaDialogProps {
  open: boolean;
  /** 当前登录的邮箱，用作身份验证器里显示的账号名 */
  email: string;
  onClose: () => void;
}

/** 两步验证（TOTP）设置：查看当前状态，绑定身份验证器并开启，或关闭 */
export function MfaDialog({ open, email, onClose }: MfaDialogProps) {
  return (
    <Dialog open={open} title="两步验证" onClose={onClose}>
      <MfaSettings email={email} onClose={onClose} />
    </Dialog>
  );
}

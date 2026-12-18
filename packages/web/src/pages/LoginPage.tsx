import { LockOutlined, MailOutlined, SafetyCertificateOutlined } from '@ant-design/icons';
import { Alert, Button, Card, Form, Input, QRCode, Spin, Typography } from 'antd';
import { useState } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import {
  PASSWORD_POLICY_TEXT,
  PRODUCT_NAME,
  answerChallenge,
  describeLoginError,
  startSignIn,
  type LoginStep,
} from '../auth/cognito';
import { CopyableText } from '../components/common';

type Step = { kind: 'credentials' } | Exclude<LoginStep, { kind: 'done' }>;

interface CredentialsForm {
  email: string;
  password: string;
}

interface NewPasswordForm {
  newPassword: string;
  confirm: string;
  attributes?: Record<string, string>;
}

interface CodeForm {
  code: string;
}

const STEP_TITLE: Record<Step['kind'], string> = {
  credentials: '管理员登录',
  newPassword: '设置新密码',
  totp: '两步验证',
  code: '两步验证',
  totpSetup: '绑定身份验证器',
};

function redirectTarget(state: unknown): string {
  if (typeof state === 'object' && state !== null && 'from' in state) {
    const from = state.from;
    if (typeof from === 'string' && from.startsWith('/') && !from.startsWith('//') && !from.startsWith('/login')) {
      return from;
    }
  }
  return '/';
}

const codeRules = [{ required: true, pattern: /^\d{6}$/, message: '请输入 6 位数字验证码' }];

export function LoginPage() {
  const location = useLocation();
  const { state, refresh } = useAuth();
  const [step, setStep] = useState<Step>({ kind: 'credentials' });
  const [email, setEmail] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (state.status === 'signedIn') {
    return <Navigate to={redirectTarget(location.state)} replace />;
  }
  // 正在恢复上次的会话：先不显示登录表单，避免已登录用户看到一闪而过的登录页
  if (state.status === 'loading') {
    return (
      <div className="full-page">
        <Spin size="large" />
      </div>
    );
  }

  const run = async (action: () => Promise<LoginStep>) => {
    setBusy(true);
    setError(null);
    try {
      const next = await action();
      if (next.kind === 'done') {
        await refresh();
      } else {
        setStep(next);
      }
    } catch (err) {
      const info = describeLoginError(err);
      setError(info.message);
      if (info.restart) setStep({ kind: 'credentials' });
    } finally {
      setBusy(false);
    }
  };

  const restart = () => {
    setError(null);
    setStep({ kind: 'credentials' });
  };

  const codeField = (label: string) => (
    <Form.Item name="code" label={label} rules={codeRules} validateTrigger="onSubmit">
      <Input
        autoFocus
        inputMode="numeric"
        autoComplete="one-time-code"
        maxLength={6}
        placeholder="6 位数字"
        prefix={<SafetyCertificateOutlined />}
      />
    </Form.Item>
  );

  const submitCode = (values: CodeForm) => void run(() => answerChallenge(values.code.trim(), email));

  return (
    <div className="login-page">
      <Card className="login-card">
        <div className="login-brand">
          <img src="/favicon.svg" alt="" width={44} height={44} />
          <Typography.Title level={4} style={{ margin: '12px 0 2px' }}>
            {PRODUCT_NAME}
          </Typography.Title>
          <Typography.Text type="secondary">{STEP_TITLE[step.kind]}</Typography.Text>
        </div>

        {error ? <Alert type="error" showIcon title={error} style={{ marginBottom: 16 }} /> : null}

        {step.kind === 'credentials' ? (
          <Form<CredentialsForm>
            layout="vertical"
            requiredMark={false}
            initialValues={{ email }}
            onFinish={(values) => {
              const account = values.email.trim();
              setEmail(account);
              void run(() => startSignIn(account, values.password));
            }}
          >
            <Form.Item name="email" label="邮箱" rules={[{ required: true, whitespace: true, message: '请输入邮箱' }]}>
              <Input autoFocus autoComplete="username" placeholder="name@example.com" prefix={<MailOutlined />} />
            </Form.Item>
            <Form.Item name="password" label="密码" rules={[{ required: true, message: '请输入密码' }]}>
              <Input.Password autoComplete="current-password" prefix={<LockOutlined />} />
            </Form.Item>
            <Button type="primary" htmlType="submit" block loading={busy}>
              登录
            </Button>
            <Typography.Paragraph type="secondary" style={{ margin: '16px 0 0', fontSize: 12 }}>
              账号由管理员创建，不开放自助注册。首次登录请使用收到的临时密码。
            </Typography.Paragraph>
          </Form>
        ) : null}

        {step.kind === 'newPassword' ? (
          <Form<NewPasswordForm>
            layout="vertical"
            requiredMark={false}
            onFinish={(values) => void run(() => answerChallenge(values.newPassword, email, values.attributes))}
          >
            <Typography.Paragraph type="secondary">
              {email} 正在使用临时密码登录，请设置一个新密码后继续。
            </Typography.Paragraph>
            <Form.Item
              name="newPassword"
              label="新密码"
              extra={PASSWORD_POLICY_TEXT}
              rules={[{ required: true, message: '请输入新密码' }]}
            >
              <Input.Password autoFocus autoComplete="new-password" prefix={<LockOutlined />} />
            </Form.Item>
            <Form.Item
              name="confirm"
              label="确认新密码"
              dependencies={['newPassword']}
              rules={[
                { required: true, message: '请再次输入新密码' },
                ({ getFieldValue }) => ({
                  validator: (_rule, value: string | undefined) =>
                    !value || value === getFieldValue('newPassword')
                      ? Promise.resolve()
                      : Promise.reject(new Error('两次输入的密码不一致')),
                }),
              ]}
            >
              <Input.Password autoComplete="new-password" prefix={<LockOutlined />} />
            </Form.Item>
            {step.missingAttributes.map((attribute) => (
              <Form.Item
                key={attribute}
                name={['attributes', attribute]}
                label={`用户属性 ${attribute}`}
                rules={[{ required: true, message: `请填写 ${attribute}` }]}
              >
                <Input />
              </Form.Item>
            ))}
            <Button type="primary" htmlType="submit" block loading={busy}>
              设置密码并登录
            </Button>
          </Form>
        ) : null}

        {step.kind === 'totp' ? (
          <Form<CodeForm> layout="vertical" requiredMark={false} onFinish={submitCode}>
            <Typography.Paragraph type="secondary">请输入身份验证器 App 中显示的 6 位验证码。</Typography.Paragraph>
            {codeField('验证码')}
            <Button type="primary" htmlType="submit" block loading={busy}>
              验证
            </Button>
          </Form>
        ) : null}

        {step.kind === 'code' ? (
          <Form<CodeForm> layout="vertical" requiredMark={false} onFinish={submitCode}>
            <Typography.Paragraph type="secondary">
              验证码已通过{step.medium === 'SMS' ? '短信' : '邮件'}发送
              {step.destination ? `到 ${step.destination}` : ''}，请输入后继续。
            </Typography.Paragraph>
            {codeField('验证码')}
            <Button type="primary" htmlType="submit" block loading={busy}>
              验证
            </Button>
          </Form>
        ) : null}

        {step.kind === 'totpSetup' ? (
          <Form<CodeForm> layout="vertical" requiredMark={false} onFinish={submitCode}>
            <Typography.Paragraph type="secondary">
              该用户池要求两步验证。请用身份验证器 App（如 Google Authenticator、1Password）扫描二维码，或手动输入密钥，然后填写
              App 显示的验证码完成绑定。
            </Typography.Paragraph>
            <div className="login-qr">
              <QRCode type="svg" value={step.uri} size={176} />
            </div>
            <Form.Item label="密钥">
              <CopyableText text={step.secret} />
            </Form.Item>
            {codeField('验证码')}
            <Button type="primary" htmlType="submit" block loading={busy}>
              绑定并登录
            </Button>
          </Form>
        ) : null}

        {step.kind !== 'credentials' ? (
          <Button type="link" block onClick={restart} disabled={busy} style={{ marginTop: 8 }}>
            返回重新登录
          </Button>
        ) : null}
      </Card>
    </div>
  );
}

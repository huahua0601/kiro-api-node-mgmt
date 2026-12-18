import { LockOutlined } from '@ant-design/icons';
import { Form, Input, Typography } from 'antd';
import { useState } from 'react';
import { useAuth } from '../auth/AuthContext';
import {
  PASSWORD_POLICY_TEXT,
  changePassword,
  describePasswordError,
  passwordPolicyViolation,
  type AuthErrorInfo,
} from '../auth/cognito';
import { toast } from '../lib/feedback';
import { Dialog, DialogFooter } from './Dialog';
import { ErrorAlert } from './MfaDialog';

interface PasswordForm {
  oldPassword: string;
  newPassword: string;
  confirm: string;
}

function ChangePasswordForm({ email, onClose }: { email: string; onClose: () => void }) {
  const { signOut } = useAuth();
  const [form] = Form.useForm<PasswordForm>();
  const [busy, setBusy] = useState(false);
  /** 与具体输入框无关的错误；输入框自己的错误直接显示在输入框下方 */
  const [error, setError] = useState<AuthErrorInfo | null>(null);

  const submit = async (values: PasswordForm) => {
    setBusy(true);
    setError(null);
    try {
      await changePassword(values.oldPassword, values.newPassword);
      toast().success('密码已修改，下次登录请使用新密码');
      onClose();
    } catch (err) {
      const info = describePasswordError(err);
      if (info.field) form.setFields([{ name: info.field, errors: [info.message] }]);
      else setError(info);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Form<PasswordForm>
      form={form}
      layout="vertical"
      requiredMark={false}
      validateTrigger="onSubmit"
      onFinish={(values) => void submit(values)}
    >
      {error ? <ErrorAlert info={error} onRelogin={() => void signOut().catch(() => undefined)} /> : null}
      <Typography.Paragraph type="secondary">修改 {email} 的登录密码。</Typography.Paragraph>
      {/* 让浏览器的密码管理器知道这是哪个账号的密码 */}
      <input type="text" name="username" autoComplete="username" value={email} readOnly hidden />
      <Form.Item name="oldPassword" label="当前密码" rules={[{ required: true, message: '请输入当前密码' }]}>
        <Input.Password autoFocus autoComplete="current-password" prefix={<LockOutlined />} />
      </Form.Item>
      <Form.Item
        name="newPassword"
        label="新密码"
        extra={PASSWORD_POLICY_TEXT}
        dependencies={['oldPassword']}
        rules={[
          { required: true, message: '请输入新密码' },
          ({ getFieldValue }) => ({
            validator: (_rule, value: string | undefined) => {
              if (!value) return Promise.resolve();
              const violation = passwordPolicyViolation(value);
              if (violation) return Promise.reject(new Error(violation));
              return value === getFieldValue('oldPassword')
                ? Promise.reject(new Error('新密码不能与当前密码相同'))
                : Promise.resolve();
            },
          }),
        ]}
      >
        <Input.Password autoComplete="new-password" prefix={<LockOutlined />} />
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
      <DialogFooter onCancel={onClose} okText="修改密码" loading={busy} />
    </Form>
  );
}

interface ChangePasswordDialogProps {
  open: boolean;
  /** 当前登录的邮箱 */
  email: string;
  onClose: () => void;
}

/** 修改当前登录账号的密码：验证当前密码后换成新密码，本设备保持登录 */
export function ChangePasswordDialog({ open, email, onClose }: ChangePasswordDialogProps) {
  return (
    <Dialog open={open} title="修改密码" width={440} onClose={onClose}>
      <ChangePasswordForm email={email} onClose={onClose} />
    </Dialog>
  );
}

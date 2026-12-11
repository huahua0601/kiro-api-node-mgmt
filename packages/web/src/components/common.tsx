import { CopyOutlined, EyeInvisibleOutlined, EyeOutlined } from '@ant-design/icons';
import { maskSecret } from '@kiro-mgmt/shared';
import { Alert, Button, Flex, Space, Tooltip, Typography } from 'antd';
import { useState, type CSSProperties, type ReactNode } from 'react';
import { EMPTY, copyText, errorMessage, formatTime, fromNow } from '../lib/format';

export function CopyButton({ text, title = '复制' }: { text: string; title?: string }) {
  return (
    <Tooltip title={title}>
      <Button
        type="text"
        size="small"
        icon={<CopyOutlined />}
        aria-label={title}
        onClick={(event) => {
          event.stopPropagation();
          void copyText(text);
        }}
      />
    </Tooltip>
  );
}

/** 等宽显示的技术标识（实例 ID、镜像地址等），带复制按钮 */
export function CopyableText({ text, display }: { text: string | undefined; display?: ReactNode }) {
  if (!text) return <>{EMPTY}</>;
  return (
    <span className="copyable">
      <span className="mono">{display ?? text}</span>
      <CopyButton text={text} />
    </span>
  );
}

interface SecretTextProps {
  value: string | undefined;
  /** 受控显示状态；不传则由组件自己维护 */
  visible?: boolean;
  onVisibleChange?: (visible: boolean) => void;
}

/** 默认打码的密钥，可切换显示并复制 */
export function SecretText({ value, visible, onVisibleChange }: SecretTextProps) {
  const [inner, setInner] = useState(false);
  const shown = visible ?? inner;
  if (!value) return <>{EMPTY}</>;
  const toggle = () => {
    setInner(!shown);
    onVisibleChange?.(!shown);
  };
  return (
    <span className="copyable">
      <span className="mono">{shown ? value : maskSecret(value)}</span>
      <Tooltip title={shown ? '隐藏' : '显示'}>
        <Button
          type="text"
          size="small"
          icon={shown ? <EyeInvisibleOutlined /> : <EyeOutlined />}
          aria-label={shown ? '隐藏' : '显示'}
          onClick={toggle}
        />
      </Tooltip>
      <CopyButton text={value} />
    </span>
  );
}

/** 可复制的命令或代码块；copy 用于“显示内容打码、复制内容完整”的场景 */
export function CodeBlock({ code, copy, style }: { code: string; copy?: string; style?: CSSProperties }) {
  return (
    <div className="code-block" style={style}>
      <pre>{code}</pre>
      <div className="code-block-copy">
        <CopyButton text={copy ?? code} />
      </div>
    </div>
  );
}

/** 相对时间，悬停显示完整时间 */
export function TimeAgo({ value }: { value: string | number | null | undefined }) {
  if (value === undefined || value === null || value === '') return <>{EMPTY}</>;
  return (
    <Tooltip title={formatTime(value)}>
      <span>{fromNow(value)}</span>
    </Tooltip>
  );
}

export function QueryError({ error, onRetry, title = '加载失败' }: { error: unknown; onRetry?: () => void; title?: string }) {
  return (
    <Alert
      type="error"
      showIcon
      title={title}
      description={errorMessage(error)}
      action={
        onRetry ? (
          <Button size="small" onClick={onRetry}>
            重试
          </Button>
        ) : undefined
      }
      style={{ marginBottom: 16 }}
    />
  );
}

interface PageHeaderProps {
  title: ReactNode;
  description?: ReactNode;
  extra?: ReactNode;
}

export function PageHeader({ title, description, extra }: PageHeaderProps) {
  return (
    <Flex justify="space-between" align="flex-start" gap={12} wrap className="page-header">
      <div>
        <Typography.Title level={4} style={{ margin: 0 }}>
          {title}
        </Typography.Title>
        {description ? <Typography.Text type="secondary">{description}</Typography.Text> : null}
      </div>
      {extra ? <Space wrap>{extra}</Space> : null}
    </Flex>
  );
}

/** 表单项下方的一行说明 */
export function Hint({ children }: { children: ReactNode }) {
  return (
    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
      {children}
    </Typography.Text>
  );
}

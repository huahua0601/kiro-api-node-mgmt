import { Button, Flex, Modal } from 'antd';
import { useCallback, useState, type ReactNode } from 'react';

interface DialogProps {
  open: boolean;
  title: ReactNode;
  width?: number;
  onClose: () => void;
  children: ReactNode;
}

/**
 * 对话框外壳：内容在关闭后卸载，因此每次打开都是全新的表单状态，
 * 内容里的查询也只在打开期间运行。按钮由内容自己渲染（见 DialogFooter）。
 */
export function Dialog({ open, title, width = 520, onClose, children }: DialogProps) {
  return (
    <Modal open={open} title={title} width={width} footer={null} destroyOnHidden onCancel={onClose}>
      {children}
    </Modal>
  );
}

interface DialogFooterProps {
  onCancel: () => void;
  /** 不传时确认按钮作为表单的提交按钮 */
  onOk?: () => void;
  okText?: string;
  cancelText?: string;
  okDisabled?: boolean;
  loading?: boolean;
  danger?: boolean;
  /** 放在按钮左侧的补充内容 */
  extra?: ReactNode;
}

export function DialogFooter({
  onCancel,
  onOk,
  okText = '确定',
  cancelText = '取消',
  okDisabled,
  loading,
  danger,
  extra,
}: DialogFooterProps) {
  return (
    <Flex justify="space-between" align="center" gap={8} style={{ marginTop: 24 }}>
      <div>{extra}</div>
      <Flex gap={8}>
        <Button onClick={onCancel}>{cancelText}</Button>
        <Button
          type="primary"
          danger={danger}
          disabled={okDisabled}
          loading={loading}
          htmlType={onOk ? 'button' : 'submit'}
          onClick={onOk}
        >
          {okText}
        </Button>
      </Flex>
    </Flex>
  );
}

export interface DialogState<T> {
  open: boolean;
  /** 最近一次打开时的对象；关闭动画期间仍保留 */
  value: T | null;
  show: (value: T) => void;
  hide: () => void;
}

/** 针对某个对象（节点、账号……）打开的对话框状态 */
export function useDialog<T>(): DialogState<T> {
  const [state, setState] = useState<{ open: boolean; value: T | null }>({ open: false, value: null });
  const show = useCallback((value: T) => setState({ open: true, value }), []);
  const hide = useCallback(() => setState((prev) => ({ ...prev, open: false })), []);
  return { open: state.open, value: state.value, show, hide };
}

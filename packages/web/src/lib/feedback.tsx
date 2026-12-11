import { App, message as staticMessage } from 'antd';
import { useCallback, type ReactNode } from 'react';

type AppApi = ReturnType<typeof App.useApp>;

let current: AppApi | null = null;

/**
 * 挂在 antd <App> 内部，把带主题与语言上下文的 message 实例
 * 暴露给 React 之外的代码（接口层、全局错误处理）。
 */
export function FeedbackBridge(): null {
  current = App.useApp();
  return null;
}

export function toast(): AppApi['message'] {
  return current?.message ?? staticMessage;
}

export interface ConfirmOptions {
  title: ReactNode;
  content?: ReactNode;
  okText?: string;
  /** 默认“取消”；确认的动作本身就是“取消某事”时换个说法，避免两个按钮都叫取消 */
  cancelText?: string;
  danger?: boolean;
  onOk: () => Promise<unknown>;
}

/** 二次确认；确认按钮在 onOk 完成前保持加载状态 */
export function useConfirm(): (options: ConfirmOptions) => void {
  const { modal } = App.useApp();
  return useCallback(
    (options: ConfirmOptions) => {
      modal.confirm({
        title: options.title,
        content: options.content,
        okText: options.okText ?? '确定',
        cancelText: options.cancelText ?? '取消',
        okButtonProps: { danger: options.danger },
        // 失败原因已由全局错误处理提示，这里无论成败都关闭对话框
        onOk: () =>
          options.onOk().then(
            () => undefined,
            () => undefined,
          ),
      });
    },
    [modal],
  );
}

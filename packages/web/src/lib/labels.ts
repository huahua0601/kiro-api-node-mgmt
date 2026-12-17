import type {
  AccountHealth,
  AccountSource,
  ContainerState,
  Ec2State,
  EventLevel,
  ImageBuildPhase,
  ImageBuildStatus,
  LbState,
  LogLevel,
  NodeOpType,
  NodeStatus,
  RolloutStatus,
} from '@kiro-mgmt/shared';

export interface TagStyle {
  text: string;
  /** antd Tag 的 color */
  color: string;
}

export const NODE_STATUS: Record<NodeStatus, TagStyle> = {
  // 实例正在启动：新建的节点，或停止后重新启动的节点
  creating: { text: '启动中', color: 'processing' },
  online: { text: '在线', color: 'success' },
  offline: { text: '离线', color: 'error' },
  stopping: { text: '停止中', color: 'warning' },
  stopped: { text: '已停止', color: 'default' },
  terminating: { text: '终止中', color: 'warning' },
  terminated: { text: '已终止', color: 'default' },
};

export const LB_STATE: Record<LbState, TagStyle> = {
  in: { text: '已接入', color: 'success' },
  draining: { text: '摘流中', color: 'warning' },
  out: { text: '未接入', color: 'default' },
};

export const ACCOUNT_HEALTH: Record<AccountHealth, TagStyle> = {
  healthy: { text: '健康', color: 'success' },
  unhealthy: { text: '异常', color: 'error' },
  disabled: { text: '已停用', color: 'default' },
  pending: { text: '待加载', color: 'processing' },
  unassigned: { text: '未分配', color: 'gold' },
  migrating: { text: '迁移中', color: 'purple' },
};

export const ACCOUNT_HEALTH_ORDER: AccountHealth[] = [
  'healthy',
  'unhealthy',
  'pending',
  'unassigned',
  'migrating',
  'disabled',
];

export const EVENT_LEVEL: Record<EventLevel, TagStyle> = {
  info: { text: '信息', color: 'blue' },
  warn: { text: '警告', color: 'orange' },
  error: { text: '错误', color: 'red' },
};

export const ROLLOUT_STATUS: Record<RolloutStatus, TagStyle> = {
  running: { text: '进行中', color: 'processing' },
  paused: { text: '已暂停', color: 'warning' },
  completed: { text: '已完成', color: 'success' },
  cancelled: { text: '已取消', color: 'default' },
};

export const OP_TYPE: Record<NodeOpType, string> = {
  upgrade: '升级镜像',
  stop: '停止',
  reboot: '重启',
  resize: '变更规格',
  terminate: '终止',
};

/** 与 NodeOp.step 的取值一一对应（见 @kiro-mgmt/shared 的 NodeOp） */
const OP_STEP: Record<string, string> = {
  prepull: '预拉取镜像',
  drain: '摘流',
  apply: '切换容器',
  stopping: '等待停机',
  rebooting: '等待重启后上线',
  release: '等待节点交回账号',
};

export function opStepText(step: string): string {
  return OP_STEP[step] ?? step;
}

/** 仍处于可取消阶段（尚未对节点做不可逆变更） */
export function isOpCancellable(step: string): boolean {
  return step === 'prepull' || step === 'drain';
}

export const EC2_STATE: Record<Ec2State, string> = {
  pending: '启动中',
  running: '运行中',
  stopping: '停止中',
  stopped: '已停止',
  'shutting-down': '终止中',
  terminated: '已终止',
  unknown: '未知',
};

export const CONTAINER_STATE: Record<ContainerState, TagStyle> = {
  absent: { text: '未创建', color: 'default' },
  created: { text: '已创建', color: 'default' },
  running: { text: '运行中', color: 'success' },
  restarting: { text: '重启中', color: 'warning' },
  exited: { text: '已退出', color: 'error' },
  paused: { text: '已暂停', color: 'warning' },
  dead: { text: '已失效', color: 'error' },
  unknown: { text: '未知', color: 'default' },
};

export const ACCOUNT_SOURCE: Record<AccountSource, string> = {
  json: '凭据 JSON',
  'refresh-token': 'RefreshToken',
  'device-login': '设备登录',
};

export function authMethodText(method: string | undefined): string {
  if (!method) return '—';
  switch (method.toLowerCase()) {
    case 'social':
      return '社交登录';
    case 'builder-id':
      return 'Builder ID';
    case 'idc':
      return 'IAM Identity Center';
    default:
      return method;
  }
}

/** 容器日志等级的说明，按从详细到精简排列 */
export const LOG_LEVEL_TEXT: Record<LogLevel, string> = {
  debug: 'debug · 调试信息及以上（最详细）',
  info: 'info · 常规信息及以上',
  warn: 'warn · 只记录警告和错误',
  error: 'error · 只记录错误',
};

export const BUILD_STATUS: Record<ImageBuildStatus, TagStyle> = {
  running: { text: '构建中', color: 'processing' },
  succeeded: { text: '成功', color: 'success' },
  failed: { text: '失败', color: 'error' },
  cancelled: { text: '已取消', color: 'default' },
};

export const BUILD_PHASE: Record<ImageBuildPhase, string> = {
  launching: '启动构建机',
  preparing: '安装构建工具',
  cloning: '获取源码',
  building: '构建并推送镜像',
  done: '完成',
};

import type { AccountView } from '@kiro-mgmt/shared';
import type { MenuProps } from 'antd';

/** 对单个账号的操作，账号列表的“操作”菜单与账号详情共用 */
export type AccountAction =
  | 'edit'
  | 'enable'
  | 'disable'
  | 'move'
  | 'models'
  | 'probe-models'
  | 'health-check'
  | 'reset-health'
  | 'credential'
  | 'export'
  | 'delete';

/** 需要账号在节点上才能做的操作不可用时的原因；可用时返回 undefined */
export function nodeActionBlocker(account: AccountView): string | undefined {
  if (account.nodeId === undefined) return '账号分配到节点后才能检查';
  if (account.health === 'migrating') return '迁移完成后才能检查';
  return undefined;
}

export function accountMenuItems(account: AccountView): MenuProps['items'] {
  const assigned = account.nodeId !== undefined;
  const migrating = account.health === 'migrating';
  const blocker = nodeActionBlocker(account);
  return [
    { key: 'edit', label: '编辑' },
    account.enabled ? { key: 'disable', label: '停用' } : { key: 'enable', label: '启用' },
    // 迁移中的账号也能再次迁移：更改目标，或在原节点失联时强制完成
    { key: 'move', label: migrating ? '更改迁移' : assigned ? '迁移' : '分配到节点' },
    { type: 'divider' },
    { key: 'models', label: '可用模型' },
    {
      key: 'probe-models',
      label: account.probing ? '检测模型（进行中）' : '检测模型',
      disabled: blocker !== undefined || account.probing === true,
      title: blocker ?? (account.probing ? '正在检测，结果出来后会自动更新' : '向每个模型各发一次最小请求，看这个账号能不能调用'),
    },
    { type: 'divider' },
    { key: 'health-check', label: '健康检查', disabled: blocker !== undefined, title: blocker },
    ...(account.health === 'unhealthy' ? [{ key: 'reset-health', label: '重置健康状态' }] : []),
    { type: 'divider' },
    { key: 'credential', label: '更新凭据' },
    { key: 'export', label: '导出凭据' },
    { type: 'divider' },
    { key: 'delete', label: '删除', danger: true },
  ];
}

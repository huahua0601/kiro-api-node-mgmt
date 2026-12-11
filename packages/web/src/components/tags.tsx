import { ExclamationCircleOutlined, SyncOutlined } from '@ant-design/icons';
import type {
  AccountView,
  EventLevel,
  NodeOp,
  NodeStatus,
  NodeView,
  RolloutStatus,
} from '@kiro-mgmt/shared';
import { Space, Tag, Tooltip } from 'antd';
import { formatTime } from '../lib/format';
import {
  ACCOUNT_HEALTH,
  EVENT_LEVEL,
  LB_STATE,
  NODE_STATUS,
  OP_TYPE,
  ROLLOUT_STATUS,
  opStepText,
  type TagStyle,
} from '../lib/labels';

/** 接口返回了界面不认识的取值时，原样显示 */
function styleOf<K extends string>(map: Record<K, TagStyle>, key: K): TagStyle {
  return map[key] ?? { text: key, color: 'default' };
}

export function NodeStatusTag({ status }: { status: NodeStatus }) {
  const style = styleOf(NODE_STATUS, status);
  return <Tag color={style.color}>{style.text}</Tag>;
}

/** 节点上正在执行的多步操作：类型 · 当前步骤 */
export function NodeOpTag({ op }: { op: NodeOp }) {
  const details = [
    `开始于 ${formatTime(op.startedAt)}`,
    op.actor ? `操作人 ${op.actor}` : '',
    op.skipDrain ? '跳过摘流等待' : '',
    op.message ?? '',
  ].filter(Boolean);
  return (
    <Tooltip title={details.join('；')}>
      <Tag color="processing" icon={<SyncOutlined spin />}>
        {OP_TYPE[op.type] ?? op.type} · {opStepText(op.step)}
      </Tag>
    </Tooltip>
  );
}

/** 节点在统一出口中的状态；未接入时悬停显示原因 */
export function LbStateTag({ node }: { node: Pick<NodeView, 'lbState' | 'drained' | 'outOfServiceReason'> }) {
  const style = styleOf(LB_STATE, node.lbState);
  const tag = <Tag color={style.color}>{style.text}</Tag>;
  return (
    <Space size={4} wrap>
      {node.outOfServiceReason ? <Tooltip title={node.outOfServiceReason}>{tag}</Tooltip> : tag}
      {node.drained ? (
        <Tooltip title="管理员手动摘除，恢复接入前不会接收流量">
          <Tag color="orange">手动摘除</Tag>
        </Tooltip>
      ) : null}
    </Space>
  );
}

export function HealthTag({ account }: { account: Pick<AccountView, 'health' | 'nodeStatus'> }) {
  const style = styleOf(ACCOUNT_HEALTH, account.health);
  const status = account.nodeStatus;
  const tag = <Tag color={style.color}>{style.text}</Tag>;
  if (!status?.lastErrorMessage) return tag;
  return (
    <Tooltip
      title={
        <>
          <div>{status.lastErrorMessage}</div>
          {status.lastErrorTime ? <div>最近出错：{formatTime(status.lastErrorTime)}</div> : null}
          {status.errorCount ? <div>累计错误：{status.errorCount} 次</div> : null}
        </>
      }
    >
      <Space size={2}>
        {tag}
        {account.health === 'healthy' ? null : <ExclamationCircleOutlined style={{ color: '#faad14' }} />}
      </Space>
    </Tooltip>
  );
}

export function LevelTag({ level }: { level: EventLevel }) {
  const style = styleOf(EVENT_LEVEL, level);
  return <Tag color={style.color}>{style.text}</Tag>;
}

export function RolloutStatusTag({ status }: { status: RolloutStatus }) {
  const style = styleOf(ROLLOUT_STATUS, status);
  return <Tag color={style.color}>{style.text}</Tag>;
}

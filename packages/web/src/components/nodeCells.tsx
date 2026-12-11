import { CloseCircleOutlined, WarningOutlined } from '@ant-design/icons';
import type { NodeSystemInfo, NodeView } from '@kiro-mgmt/shared';
import { Space, Tag, Tooltip, Typography } from 'antd';
import { EMPTY, formatNumber, formatTime } from '../lib/format';
import { OP_TYPE } from '../lib/labels';
import { NodeOpTag, NodeStatusTag } from './tags';

const WARNING_COLOR = '#faad14';

export function memoryUsedPercent(system: NodeSystemInfo): number | undefined {
  if (!(system.memTotalMb > 0)) return undefined;
  return (1 - system.memAvailableMb / system.memTotalMb) * 100;
}

export function SystemCell({ system }: { system: NodeSystemInfo | undefined }) {
  if (!system) return <>{EMPTY}</>;
  const memory = memoryUsedPercent(system);
  return (
    <Tooltip
      title={
        <>
          <div>
            1 分钟负载 {formatNumber(system.loadAvg1)}（{system.cpuCount} 核）
          </div>
          <div>
            内存可用 {formatNumber(system.memAvailableMb, 0)} / {formatNumber(system.memTotalMb, 0)} MB
          </div>
          <div>
            磁盘可用 {formatNumber(system.diskFreeGb, 1)} / {formatNumber(system.diskTotalGb, 1)} GB
          </div>
        </>
      }
    >
      <span>
        {formatNumber(system.loadAvg1)} / {memory === undefined ? EMPTY : `${formatNumber(memory, 0)}%`}
      </span>
    </Tooltip>
  );
}

/** 状态列：节点状态、进行中的操作、上次操作失败、代理错误 */
export function NodeStatusCell({ node }: { node: NodeView }) {
  const { op, lastOp, agentErrors } = node;
  return (
    <Space size={[4, 4]} wrap>
      <NodeStatusTag status={node.status} />
      {op ? <NodeOpTag op={op} /> : null}
      {!op && lastOp && !lastOp.ok ? (
        <Tooltip
          title={`上次「${OP_TYPE[lastOp.type] ?? lastOp.type}」失败（${formatTime(lastOp.finishedAt)}）${
            lastOp.message ? `：${lastOp.message}` : ''
          }`}
        >
          <Tag color="error" icon={<CloseCircleOutlined />}>
            操作失败
          </Tag>
        </Tooltip>
      ) : null}
      {agentErrors && agentErrors.length > 0 ? (
        <Tooltip
          title={
            <>
              <div>节点代理最近一轮同步的错误：</div>
              {agentErrors.map((text, index) => (
                <div key={index}>· {text}</div>
              ))}
            </>
          }
        >
          <WarningOutlined style={{ color: WARNING_COLOR }} aria-label="节点代理有错误" />
        </Tooltip>
      ) : null}
    </Space>
  );
}

/** 镜像列：期望镜像；容器实际运行的镜像不一致时给出提示 */
export function NodeImageCell({ node }: { node: NodeView }) {
  const expected = node.image;
  const actual = node.container?.image;
  const mismatch = expected !== undefined && actual !== undefined && actual !== expected.ref;
  return (
    <Space size={4}>
      {expected ? (
        <span className="mono" title={expected.ref}>
          {expected.label}
        </span>
      ) : (
        <Typography.Text type="secondary">未指定</Typography.Text>
      )}
      {mismatch ? (
        <Tooltip
          title={
            <>
              <div>容器实际运行的镜像与期望的不一致（升级过程中属于正常现象）</div>
              <div className="mono">实际：{actual}</div>
            </>
          }
        >
          <WarningOutlined style={{ color: WARNING_COLOR }} aria-label="镜像不一致" />
        </Tooltip>
      ) : null}
    </Space>
  );
}

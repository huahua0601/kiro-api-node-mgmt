import { PauseCircleOutlined, PlayCircleOutlined, StopOutlined } from '@ant-design/icons';
import type { ImageInfo, NodeView, Rollout } from '@kiro-mgmt/shared';
import { Alert, Button, Card, Checkbox, Descriptions, Flex, Form, Progress, Select, Space, Table, Tag, Tooltip, Typography, type TableColumnsType } from 'antd';
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useDeleteImage, useImages, useNodes, useRollout, useRolloutAction, useSetDefaultImage, useStartRollout } from '../api/hooks';
import { CopyableText, CopyButton, PageHeader, QueryError } from '../components/common';
import { ImageBuildsCard } from '../components/ImageBuilds';
import { Dialog, DialogFooter, useDialog } from '../components/Dialog';
import { imageRefOf } from '../components/pickers';
import { RolloutStatusTag } from '../components/tags';
import { useConfirm } from '../lib/feedback';
import { formatSizeMb, formatTime, fromNow, shortDigest } from '../lib/format';
import { NODE_STATUS } from '../lib/labels';

function isActive(rollout: Rollout | null | undefined): rollout is Rollout {
  return rollout !== null && rollout !== undefined && (rollout.status === 'running' || rollout.status === 'paused');
}

/** 镜像不能删除的原因；可以删除时返回 undefined。接口还会检查滚动升级、构建等其他情况 */
function deleteBlocker(image: ImageInfo): string | undefined {
  if (image.isDefault) return '默认镜像不能删除，请先把另一个镜像设为默认';
  if (image.nodeCount > 0) return `还有 ${image.nodeCount} 个节点在使用，请先把它们升级到其他镜像`;
  return undefined;
}

// ───────────────────────────── 滚动升级状态 ─────────────────────────────

function RolloutCard({ rollout, nodeNames }: { rollout: Rollout | null; nodeNames: Map<string, string> }) {
  const action = useRolloutAction();
  const confirm = useConfirm();

  if (!rollout) {
    return (
      <Card size="small" title="滚动升级" style={{ marginBottom: 16 }}>
        <Typography.Text type="secondary">
          当前没有滚动升级。在下方镜像列表中选择一个版本，点击“滚动升级”即可逐个升级节点。
        </Typography.Text>
      </Card>
    );
  }

  const total = rollout.nodeIds.length;
  const done = new Set(rollout.done);
  const active = isActive(rollout);
  const nodeLabel = (nodeId: string) => nodeNames.get(nodeId) ?? nodeId;

  return (
    <Card
      size="small"
      style={{ marginBottom: 16 }}
      title={
        <Flex gap={8} align="center">
          <span>滚动升级</span>
          <RolloutStatusTag status={rollout.status} />
        </Flex>
      }
      extra={
        active ? (
          <Space>
            {rollout.status === 'running' ? (
              <Button
                size="small"
                icon={<PauseCircleOutlined />}
                loading={action.isPending && action.variables === 'pause'}
                onClick={() => action.mutate('pause')}
              >
                暂停
              </Button>
            ) : (
              <Button
                size="small"
                type="primary"
                icon={<PlayCircleOutlined />}
                loading={action.isPending && action.variables === 'resume'}
                onClick={() => action.mutate('resume')}
              >
                继续
              </Button>
            )}
            <Button
              size="small"
              danger
              icon={<StopOutlined />}
              disabled={action.isPending}
              onClick={() =>
                confirm({
                  title: '取消滚动升级？',
                  content: '尚未开始升级的节点将保持原镜像；正在升级的节点会继续完成；已经升级完成的节点不会回退。',
                  okText: '取消升级',
                  danger: true,
                  onOk: () => action.mutateAsync('cancel'),
                })
              }
            >
              取消
            </Button>
          </Space>
        ) : null
      }
    >
      <Descriptions
        size="small"
        column={{ xs: 1, md: 2 }}
        items={[
          { key: 'image', label: '目标镜像', children: <span className="mono">{rollout.image.label}</span> },
          {
            key: 'current',
            label: '正在升级',
            children: rollout.current ? (
              <Link to={`/nodes/${encodeURIComponent(rollout.current)}`}>{nodeLabel(rollout.current)}</Link>
            ) : (
              '—'
            ),
          },
          {
            key: 'started',
            label: '开始时间',
            children: `${formatTime(rollout.startedAt)}${rollout.createdBy ? `，${rollout.createdBy}` : ''}`,
          },
          { key: 'finished', label: '结束时间', children: formatTime(rollout.finishedAt) },
          { key: 'drain', label: '摘流等待', children: rollout.skipDrain ? '跳过' : '等待在途请求结束' },
        ]}
      />
      <Flex gap={12} align="center" style={{ marginTop: 4 }}>
        <span>
          进度 {rollout.done.length} / {total}
        </span>
        <Progress
          style={{ flex: 1, maxWidth: 420 }}
          percent={total > 0 ? Math.round((rollout.done.length / total) * 100) : 0}
          status={rollout.status === 'running' ? 'active' : rollout.status === 'completed' ? 'success' : 'normal'}
        />
      </Flex>
      {rollout.message ? (
        <Typography.Paragraph type={rollout.status === 'paused' ? 'warning' : 'secondary'} style={{ margin: '8px 0 0' }}>
          {rollout.message}
        </Typography.Paragraph>
      ) : null}
      <Space size={[4, 4]} wrap style={{ marginTop: 8 }}>
        {rollout.nodeIds.map((nodeId) => (
          <Tag
            key={nodeId}
            color={done.has(nodeId) ? 'success' : nodeId === rollout.current ? 'processing' : 'default'}
            title={done.has(nodeId) ? '已完成' : nodeId === rollout.current ? '升级中' : '等待中'}
          >
            {nodeLabel(nodeId)}
          </Tag>
        ))}
      </Space>
    </Card>
  );
}

// ───────────────────────────── 发起滚动升级 ─────────────────────────────

interface RolloutFormProps {
  image: ImageInfo;
  nodes: NodeView[];
  /** 已有进行中的滚动升级时不能再发起 */
  blocked: boolean;
  onClose: () => void;
}

function RolloutForm({ image, nodes, blocked, onClose }: RolloutFormProps) {
  const start = useStartRollout();
  const candidates = useMemo(
    () => nodes.filter((node) => node.status !== 'terminated' && node.status !== 'terminating'),
    [nodes],
  );
  // 接口会拒绝包含架构不匹配节点的升级，所以这些节点不可选，默认也不选中
  const compatible = (node: NodeView) => image.archs.length === 0 || image.archs.includes(node.arch);
  const [nodeIds, setNodeIds] = useState<string[]>(() =>
    candidates.filter((node) => node.image?.ref !== image.ref && compatible(node)).map((node) => node.nodeId),
  );
  const [skipDrain, setSkipDrain] = useState(false);
  const excluded = candidates.filter((node) => !compatible(node));

  return (
    <Form
      layout="vertical"
      onFinish={() => start.mutate({ image: imageRefOf(image), nodeIds, skipDrain }, { onSuccess: onClose })}
    >
      <Typography.Paragraph type="secondary">
        把所选节点升级到 <Typography.Text code>{image.tag}</Typography.Text>
        。节点会逐个升级：每个节点先从统一出口摘除、等待在途请求结束，切换镜像并恢复正常后重新接入，然后才轮到下一个，因此同一时间最多只有一个节点不提供服务。某个节点升级失败时会自动暂停，排查后可以继续（重试该节点）或取消。
      </Typography.Paragraph>
      {blocked ? (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          title="已有滚动升级在进行，需要等它完成或取消后才能发起新的升级"
        />
      ) : null}
      <Form.Item
        label={`要升级的节点（已选 ${nodeIds.length} / ${candidates.length}）`}
        extra="默认选中所有尚未使用该镜像、且架构匹配的节点。"
      >
        <Select<string[]>
          mode="multiple"
          allowClear
          placeholder="选择节点"
          value={nodeIds}
          onChange={setNodeIds}
          showSearch={{ optionFilterProp: 'label' }}
          options={candidates.map((node) => ({
            value: node.nodeId,
            label: `${node.name || node.nodeId}（${node.image?.label ?? '未指定镜像'}，${NODE_STATUS[node.status]?.text ?? node.status}${
              compatible(node) ? '' : `，${node.arch} 架构不匹配`
            }）`,
            disabled: !compatible(node),
          }))}
        />
      </Form.Item>
      {excluded.length > 0 ? (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          title={`该镜像只包含 ${image.archs.join(' / ')} 架构，以下节点架构不匹配，不能升级到该镜像：${excluded
            .map((node) => `${node.name || node.nodeId}（${node.arch}）`)
            .join('、')}`}
        />
      ) : null}
      <Checkbox checked={skipDrain} onChange={(event) => setSkipDrain(event.target.checked)}>
        跳过摘流等待（立即执行，在途请求会中断）
      </Checkbox>
      <DialogFooter
        onCancel={onClose}
        okText={`开始升级 ${nodeIds.length} 个节点`}
        okDisabled={blocked || nodeIds.length === 0}
        loading={start.isPending}
      />
    </Form>
  );
}

// ───────────────────────────── 页面 ─────────────────────────────

export function ImagesPage() {
  const images = useImages();
  const nodes = useNodes();
  const rollout = useRollout();
  const setDefault = useSetDefaultImage();
  const remove = useDeleteImage();
  const confirm = useConfirm();
  const rolloutDialog = useDialog<ImageInfo>();

  const nodeNames = useMemo(() => new Map((nodes.data ?? []).map((node) => [node.nodeId, node.name || node.nodeId])), [nodes.data]);
  const activeRollout = isActive(rollout.data?.rollout);
  const data = images.data;
  const showRollout = rolloutDialog.show;

  const columns = useMemo<TableColumnsType<ImageInfo>>(
    () => [
      {
        title: '标签',
        key: 'tags',
        render: (_value, image) => (
          <Space size={[4, 4]} wrap>
            {[image.tag, ...image.tags.filter((tag) => tag !== image.tag)].map((tag, index) => (
              <Tag key={tag} color={index === 0 ? 'blue' : 'default'} className="mono">
                {tag}
              </Tag>
            ))}
          </Space>
        ),
      },
      {
        title: '摘要',
        key: 'digest',
        render: (_value, image) => (
          <span className="copyable">
            <Tooltip title={image.digest}>
              <span className="mono">{shortDigest(image.digest)}</span>
            </Tooltip>
            <CopyButton text={image.ref} title="复制完整镜像地址" />
          </span>
        ),
      },
      {
        title: '架构',
        key: 'archs',
        render: (_value, image) => (image.archs.length > 0 ? image.archs.join(' / ') : '—'),
      },
      { title: '大小', key: 'size', align: 'right', render: (_value, image) => formatSizeMb(image.sizeMb) },
      {
        title: '推送时间',
        key: 'pushedAt',
        render: (_value, image) => (
          <Tooltip title={fromNow(image.pushedAt)}>
            <span>{formatTime(image.pushedAt)}</span>
          </Tooltip>
        ),
      },
      { title: '使用节点数', dataIndex: 'nodeCount', align: 'right' },
      {
        title: '默认',
        key: 'default',
        render: (_value, image) => (image.isDefault ? <Tag color="success">默认</Tag> : null),
      },
      {
        title: '操作',
        key: 'actions',
        fixed: 'right',
        render: (_value, image) => (
          <Space size={4}>
            <Button
              size="small"
              type="link"
              disabled={image.isDefault}
              loading={setDefault.isPending && setDefault.variables?.ref === image.ref}
              onClick={() => setDefault.mutate(imageRefOf(image))}
              title="新建节点时默认使用该镜像"
            >
              设为默认
            </Button>
            <Button size="small" type="link" onClick={() => showRollout(image)}>
              滚动升级
            </Button>
            <Tooltip title={deleteBlocker(image)}>
              <Button
                size="small"
                type="link"
                danger
                disabled={deleteBlocker(image) !== undefined}
                loading={remove.isPending && remove.variables?.ref === image.ref}
                onClick={() =>
                  confirm({
                    title: `删除镜像 ${image.tag}？`,
                    content: (
                      <>
                        <Typography.Paragraph>
                          镜像会从镜像仓库中删除，包含 {image.archs.length > 0 ? image.archs.join('、') : '全部'} 架构，删除后无法恢复，需要时只能重新构建。
                        </Typography.Paragraph>
                        {image.tags.length > 1 ? (
                          <Typography.Paragraph>
                            它上面的标签会一起删除：
                            {image.tags.map((tag) => (
                              <Tag key={tag} className="mono">
                                {tag}
                              </Tag>
                            ))}
                          </Typography.Paragraph>
                        ) : null}
                        <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
                          节点本地已经拉取的副本不受影响。
                        </Typography.Paragraph>
                      </>
                    ),
                    okText: '删除',
                    danger: true,
                    onOk: () => remove.mutateAsync(imageRefOf(image)),
                  })
                }
              >
                删除
              </Button>
            </Tooltip>
          </Space>
        ),
      },
    ],
    [setDefault, showRollout, remove, confirm],
  );

  return (
    <>
      <PageHeader title="镜像版本" description="AIClient2API 的容器镜像。在这里构建新版本，设为新节点的默认镜像，或对现有节点滚动升级。" />

      {rollout.isError ? <QueryError error={rollout.error} onRetry={() => void rollout.refetch()} title="滚动升级状态加载失败" /> : null}
      {rollout.data ? <RolloutCard rollout={rollout.data.rollout} nodeNames={nodeNames} /> : null}

      {images.isError ? <QueryError error={images.error} onRetry={() => void images.refetch()} /> : null}
      <Card size="small" title="镜像仓库" loading={images.isPending} style={{ marginBottom: 16 }}>
        {data ? (
          <>
            <Descriptions
              size="small"
              column={1}
              items={[
                { key: 'repo', label: '仓库地址', children: <CopyableText text={data.repositoryUri} /> },
                {
                  key: 'default',
                  label: '默认镜像',
                  children: data.defaultImage ? (
                    <span>
                      <span className="mono">{data.defaultImage.label}</span>
                      {data.defaultImage.source === 'external' ? '（外部镜像）' : ''}
                    </span>
                  ) : (
                    <Typography.Text type="warning">尚未设置，新建节点时需要手动选择镜像</Typography.Text>
                  ),
                },
              ]}
            />
          </>
        ) : null}
      </Card>

      <ImageBuildsCard publishCommand={data?.publishCommand} />

      <Table<ImageInfo>
        rowKey="digest"
        size="small"
        columns={columns}
        dataSource={data?.images}
        loading={images.isPending}
        scroll={{ x: 'max-content' }}
        pagination={{ pageSize: 20, hideOnSinglePage: true, showSizeChanger: false }}
        locale={{ emptyText: '仓库中还没有镜像，请先在上面构建一个' }}
      />

      <Dialog
        open={rolloutDialog.open}
        title={rolloutDialog.value ? `滚动升级到 ${rolloutDialog.value.tag}` : ''}
        width={600}
        onClose={rolloutDialog.hide}
      >
        {rolloutDialog.value ? (
          nodes.data ? (
            <RolloutForm
              key={rolloutDialog.value.digest}
              image={rolloutDialog.value}
              nodes={nodes.data}
              blocked={activeRollout}
              onClose={rolloutDialog.hide}
            />
          ) : nodes.isError ? (
            <QueryError error={nodes.error} onRetry={() => void nodes.refetch()} title="节点列表加载失败" />
          ) : (
            <Typography.Text type="secondary">正在加载节点列表…</Typography.Text>
          )
        ) : null}
      </Dialog>
    </>
  );
}

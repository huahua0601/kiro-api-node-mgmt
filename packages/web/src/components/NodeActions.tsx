import { DeleteOutlined, DownOutlined, PlusOutlined } from '@ant-design/icons';
import {
  LOG_LEVELS,
  NODE_TAG_KEY_MAX,
  NODE_TAG_MAX_COUNT,
  NODE_TAG_VALUE_MAX,
  nodeTagProblem,
  type ImageRef,
  type ImagesResponse,
  type InstanceTypeInfo,
  type LogLevel,
  type NodeActionRequest,
  type NodeView,
  type SettingsView,
} from '@kiro-mgmt/shared';
import {
  Alert,
  Button,
  Checkbox,
  Dropdown,
  Flex,
  Form,
  Input,
  InputNumber,
  Select,
  Skeleton,
  Space,
  Typography,
  type MenuProps,
} from 'antd';
import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type { InstanceTypesResponse } from '../api/client';
import { useCreateNodes, useImages, useInstanceTypes, useNodeAction, useSettings, useUpdateNode } from '../api/hooks';
import { useConfirm } from '../lib/feedback';
import { LOG_LEVEL_TEXT, OP_TYPE, isOpCancellable, opStepText } from '../lib/labels';
import { CodeBlock, Hint, QueryError } from './common';
import { Dialog, DialogFooter, useDialog } from './Dialog';
import { ImagePicker, InstanceTypeSelect, imageLacksArch } from './pickers';

type OpKind = 'stop' | 'reboot' | 'resize' | 'upgrade' | 'terminate';

/** 节点名称长度上限（与接口的校验一致） */
export const NODE_NAME_MAX = 40;

const OP_DIALOG: Record<OpKind, { title: string; okText: string; intro: string }> = {
  stop: {
    title: '停止节点',
    okText: '停止',
    intro:
      '节点会先从统一出口摘除并等待在途请求结束，然后停止实例，之后可随时重新启动。节点上的账号仍留在该节点，停止期间不可用；需要继续使用的账号请先迁移到其他节点。',
  },
  reboot: {
    title: '重启节点',
    okText: '重启',
    intro: '节点会先从统一出口摘除并等待在途请求结束，然后重启实例，恢复后自动重新接入。',
  },
  resize: {
    title: '变更规格',
    okText: '变更规格',
    intro: '变更规格需要停止实例、修改规格后重新启动，期间该节点不提供服务。',
  },
  upgrade: {
    title: '升级镜像',
    okText: '升级',
    intro: '节点会先拉取新镜像（期间照常提供服务），再从统一出口摘除并等待在途请求结束，然后切换容器，恢复正常后自动重新接入。',
  },
  terminate: {
    title: '终止节点',
    okText: '终止节点',
    intro: '',
  },
};

function ResizeField({ node, value, onChange }: { node: NodeView; value: string | undefined; onChange: (value: string) => void }) {
  const types = useInstanceTypes();
  return (
    <Form.Item
      label="新规格"
      required
      extra={`当前为 ${node.instanceType}。只能选择相同架构（${node.arch}）且 ${node.az} 可用区提供的规格。`}
    >
      {types.isError && !types.data ? (
        <QueryError error={types.error} onRetry={() => void types.refetch()} />
      ) : (
        <InstanceTypeSelect
          types={types.data?.types}
          loading={types.isPending}
          arch={node.arch}
          az={node.az}
          current={node.instanceType}
          value={value}
          onChange={onChange}
        />
      )}
    </Form.Item>
  );
}

function UpgradeField({
  node,
  value,
  onChange,
  onBlockedChange,
}: {
  node: NodeView;
  value: ImageRef | undefined;
  onChange: (value: ImageRef | undefined) => void;
  /** 所选镜像不含该节点的架构（接口会拒绝）时为 true */
  onBlockedChange: (blocked: boolean) => void;
}) {
  const images = useImages();
  const lacksArch = imageLacksArch(images.data, value, node.arch);
  useEffect(() => onBlockedChange(lacksArch), [lacksArch, onBlockedChange]);
  return (
    <>
      {node.status !== 'online' ? (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 16 }}
          title="该节点当前不在线，新镜像会在节点恢复上线后生效"
        />
      ) : null}
      <Form.Item label="当前镜像">
        {node.image ? <span className="mono">{node.image.label}</span> : <Typography.Text type="secondary">尚未指定</Typography.Text>}
      </Form.Item>
      <Form.Item label="目标镜像" required>
        {images.isError && !images.data ? (
          <QueryError error={images.error} onRetry={() => void images.refetch()} />
        ) : (
          <ImagePicker allowCustom images={images.data} loading={images.isPending} value={value} onChange={onChange} />
        )}
      </Form.Item>
      {lacksArch ? (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 16 }}
          title={`所选镜像不包含 ${node.arch} 架构，不能用于该节点，请换一个镜像`}
        />
      ) : null}
      {value && node.image && value.ref === node.image.ref ? (
        <Alert type="info" showIcon style={{ marginBottom: 16 }} title="所选镜像与该节点当前的期望镜像相同" />
      ) : null}
    </>
  );
}

function NodeOpForm({ kind, node, onClose }: { kind: OpKind; node: NodeView; onClose: () => void }) {
  const action = useNodeAction();
  const [skipDrain, setSkipDrain] = useState(false);
  const [instanceType, setInstanceType] = useState<string>();
  const [image, setImage] = useState<ImageRef>();
  const [imageBlocked, setImageBlocked] = useState(false);
  const [confirmText, setConfirmText] = useState('');
  const confirmTarget = node.name || node.nodeId;
  /** 终止时仍在进行、会被先行取消的操作（提交成功后节点上的操作就是这次终止本身，不算在内） */
  const runningOp = kind === 'terminate' && node.op?.type !== 'terminate' ? node.op : undefined;

  let body: NodeActionRequest | null;
  switch (kind) {
    case 'stop':
      body = { action: 'stop', skipDrain };
      break;
    case 'reboot':
      body = { action: 'reboot', skipDrain };
      break;
    case 'resize':
      body = instanceType ? { action: 'resize', instanceType, skipDrain } : null;
      break;
    case 'upgrade':
      body = image && !imageBlocked ? { action: 'upgrade', image, skipDrain } : null;
      break;
    case 'terminate':
      body = confirmText.trim() === confirmTarget ? { action: 'terminate', skipDrain } : null;
      break;
  }

  const submit = () => {
    if (body) action.mutate({ nodeId: node.nodeId, body }, { onSuccess: onClose });
  };

  return (
    <Form layout="vertical" onFinish={submit}>
      {kind === 'terminate' ? (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 16 }}
          title="终止后实例及其磁盘会被删除，无法恢复"
          description={
            node.accountCount > 0
              ? `该节点上的 ${node.accountCount} 个账号会被释放回账号池（变为未分配），之后可重新分配到其他节点。`
              : '该节点上没有账号。'
          }
        />
      ) : (
        <Typography.Paragraph type="secondary">{OP_DIALOG[kind].intro}</Typography.Paragraph>
      )}

      {kind === 'resize' ? <ResizeField node={node} value={instanceType} onChange={setInstanceType} /> : null}
      {kind === 'upgrade' ? (
        <UpgradeField node={node} value={image} onChange={setImage} onBlockedChange={setImageBlocked} />
      ) : null}
      {runningOp ? (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 16 }}
          title={`该节点正在${OP_TYPE[runningOp.type] ?? runningOp.type}（${opStepText(runningOp.step)}），终止时会先取消这个操作`}
        />
      ) : null}
      {kind === 'terminate' ? (
        <Form.Item
          label={
            <span>
              请输入节点名称 <Typography.Text code>{confirmTarget}</Typography.Text> 以确认
            </span>
          }
        >
          <Input
            autoFocus
            autoComplete="off"
            value={confirmText}
            placeholder={confirmTarget}
            onChange={(event) => setConfirmText(event.target.value)}
          />
        </Form.Item>
      ) : null}

      <Checkbox checked={skipDrain} onChange={(event) => setSkipDrain(event.target.checked)}>
        跳过摘流等待（立即执行，在途请求会中断）
      </Checkbox>

      <DialogFooter
        onCancel={onClose}
        okText={OP_DIALOG[kind].okText}
        okDisabled={body === null}
        loading={action.isPending}
        danger={kind === 'terminate' || kind === 'stop'}
      />
    </Form>
  );
}

/** “跟随默认”在下拉框里的取值 */
const FOLLOW_DEFAULT = 'default';

function LogLevelForm({ node, onClose }: { node: NodeView; onClose: () => void }) {
  const update = useUpdateNode();
  const settings = useSettings();
  const [value, setValue] = useState<LogLevel | typeof FOLLOW_DEFAULT>(node.logLevel ?? FOLLOW_DEFAULT);
  const defaultLevel = settings.data?.logLevel;
  const unchanged = value === (node.logLevel ?? FOLLOW_DEFAULT);

  const submit = () => {
    update.mutate(
      { nodeId: node.nodeId, body: { logLevel: value === FOLLOW_DEFAULT ? null : value } },
      { onSuccess: onClose },
    );
  };

  return (
    <Form layout="vertical" onFinish={submit}>
      <Typography.Paragraph type="secondary">
        控制该节点上 AIClient2API 容器输出的日志详细程度。保存后节点在下次同步时（约 30 秒内）热加载新配置，不重启容器。
      </Typography.Paragraph>
      <Form.Item
        label="日志等级"
        extra={`当前生效的等级：${node.effectiveLogLevel}${node.logLevel ? '（本节点单独指定）' : '（跟随默认）'}`}
      >
        <Select<LogLevel | typeof FOLLOW_DEFAULT>
          value={value}
          onChange={setValue}
          options={[
            { value: FOLLOW_DEFAULT, label: `跟随默认${defaultLevel ? `（当前为 ${defaultLevel}）` : ''}` },
            ...LOG_LEVELS.map((level) => ({ value: level, label: LOG_LEVEL_TEXT[level] })),
          ]}
        />
      </Form.Item>
      {value === 'debug' ? (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 16 }}
          title="debug 等级的日志量较大，排查完问题后建议改回"
        />
      ) : null}
      {value === 'warn' || value === 'error' ? (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 16 }}
          title="该等级下不再记录每个请求的常规日志，节点详情的“日志”页里只能看到警告和错误"
        />
      ) : null}
      <Hint>默认等级在“设置”页修改，对所有没有单独指定的节点生效。</Hint>
      <DialogFooter onCancel={onClose} okText="保存" okDisabled={unchanged} loading={update.isPending} />
    </Form>
  );
}

interface NodeActionsMenuProps {
  node: NodeView;
  /** 是否包含“详情”项（详情页自身不需要） */
  detailLink?: boolean;
  size?: 'small' | 'medium';
}

/** 节点的操作菜单及其对话框，列表页与详情页共用 */
export function NodeActionsMenu({ node, detailLink = true, size = 'small' }: NodeActionsMenuProps) {
  const navigate = useNavigate();
  const confirm = useConfirm();
  const update = useUpdateNode();
  const action = useNodeAction();
  const dialog = useDialog<OpKind>();
  const [editingLogLevel, setEditingLogLevel] = useState(false);

  const { nodeId, status, op } = node;
  const label = node.name || nodeId;
  // “终止中”从终止操作一开始就算（含摘流、交回账号），期间只能取消该操作（仍在摘流阶段时）
  const gone = status === 'terminating' || status === 'terminated';
  const busy = op !== undefined;
  /** 实例已在运行（代理可能尚未连上）。“启动中”也包括实例尚未起来（EC2 pending）的阶段，那时还不能停止、重启或变更规格 */
  const running = node.ec2State === 'running';
  const starting = node.ec2State === 'pending';
  const startingTitle = starting ? '实例正在启动，启动完成后可用' : undefined;
  const busyTitle = op ? `节点正在执行「${OP_TYPE[op.type] ?? op.type}」，完成或取消后可用` : undefined;
  // 终止优先于其他操作：对方还能取消（预拉取、摘流阶段）时接口会先取消它；已进入执行阶段则要等它结束
  let terminateTitle: string | undefined;
  if (op?.type === 'terminate') {
    terminateTitle = '节点已在终止中';
  } else if (op && !isOpCancellable(op.step)) {
    terminateTitle = `「${OP_TYPE[op.type] ?? op.type}」已进入执行阶段，结束后才能终止`;
  }
  const terminateBlocked = terminateTitle !== undefined;

  const items: MenuProps['items'] = [
    ...(detailLink ? [{ key: 'detail', label: '详情' }, { type: 'divider' as const }] : []),
    node.drained
      ? { key: 'undrain', label: '恢复接入', disabled: gone }
      : { key: 'drain', label: '摘除出口', disabled: gone },
    { type: 'divider' },
    ...(status === 'stopped' ? [{ key: 'start', label: '启动', disabled: busy, title: busyTitle }] : []),
    { key: 'stop', label: '停止', disabled: !running || busy, title: busyTitle ?? startingTitle },
    { key: 'reboot', label: '重启', disabled: !running || busy, title: busyTitle ?? startingTitle },
    {
      key: 'resize',
      label: '变更规格',
      disabled: gone || busy || starting || status === 'stopping',
      title: busyTitle ?? startingTitle,
    },
    { key: 'upgrade', label: '升级镜像', disabled: gone || busy, title: busyTitle },
    { type: 'divider' },
    {
      key: 'restart-container',
      label: '重启容器',
      disabled: status !== 'online' || busy,
      title: busyTitle ?? (status !== 'online' ? '仅在线节点可用' : undefined),
    },
    {
      key: 'refresh-usage',
      label: '刷新用量',
      disabled: status !== 'online',
      title: status !== 'online' ? '仅在线节点可用' : undefined,
    },
    { key: 'log-level', label: '日志等级', disabled: gone },
    ...(op && isOpCancellable(op.step) ? [{ key: 'cancel-op', label: '取消当前操作' }] : []),
    { type: 'divider' },
    { key: 'terminate', label: '终止', danger: true, disabled: gone || terminateBlocked, title: terminateTitle },
  ];

  const onClick: MenuProps['onClick'] = ({ key }) => {
    switch (key) {
      case 'detail':
        navigate(`/nodes/${encodeURIComponent(nodeId)}`);
        break;
      case 'drain':
        confirm({
          title: `将「${label}」从统一出口摘除？`,
          content: '摘除后该节点不再接收新请求，在途请求结束后完成摘除。节点和账号保持运行，可随时恢复接入。',
          okText: '摘除',
          onOk: () => update.mutateAsync({ nodeId, body: { drained: true } }),
        });
        break;
      case 'undrain':
        update.mutate({ nodeId, body: { drained: false } });
        break;
      case 'start':
        action.mutate({ nodeId, body: { action: 'start' } });
        break;
      case 'refresh-usage':
        action.mutate({ nodeId, body: { action: 'refresh-usage' } });
        break;
      case 'log-level':
        setEditingLogLevel(true);
        break;
      case 'restart-container':
        confirm({
          title: `重启「${label}」上的容器？`,
          content: '容器会立即重启，不经过摘流等待，该节点上的在途请求会中断。',
          okText: '重启容器',
          onOk: () => action.mutateAsync({ nodeId, body: { action: 'restart-container' } }),
        });
        break;
      case 'cancel-op':
        confirm({
          title: `取消「${label}」正在执行的操作？`,
          content: op ? `当前操作：${OP_TYPE[op.type] ?? op.type} · ${opStepText(op.step)}。取消后节点恢复到操作前的状态。` : undefined,
          okText: '取消该操作',
          onOk: () => action.mutateAsync({ nodeId, body: { action: 'cancel-op' } }),
        });
        break;
      case 'stop':
      case 'reboot':
      case 'resize':
      case 'upgrade':
      case 'terminate':
        dialog.show(key);
        break;
      default:
        break;
    }
  };

  return (
    <>
      <Dropdown menu={{ items, onClick }} trigger={['click']} placement="bottomRight">
        <Button size={size} icon={<DownOutlined />} iconPlacement="end" loading={update.isPending || action.isPending}>
          操作
        </Button>
      </Dropdown>
      <Dialog
        open={dialog.open}
        title={dialog.value ? `${OP_DIALOG[dialog.value].title}：${label}` : ''}
        onClose={dialog.hide}
      >
        {dialog.value ? <NodeOpForm key={dialog.value} kind={dialog.value} node={node} onClose={dialog.hide} /> : null}
      </Dialog>
      <Dialog open={editingLogLevel} title={`日志等级：${label}`} onClose={() => setEditingLogLevel(false)}>
        <LogLevelForm node={node} onClose={() => setEditingLogLevel(false)} />
      </Dialog>
    </>
  );
}

// ───────────────────────────── 新建节点 ─────────────────────────────

interface TagRow {
  key?: string;
  value?: string;
}

interface CreateNodeValues {
  name?: string;
  count: number;
  instanceType: string;
  diskGb: number;
  image?: ImageRef;
  tags?: TagRow[];
}

/** 把表单里的标签行转成键值对；键为空的行忽略 */
function tagsFromRows(rows: TagRow[] | undefined): Record<string, string> | undefined {
  const tags: Record<string, string> = {};
  for (const row of rows ?? []) {
    const key = row?.key?.trim();
    if (key) tags[key] = row?.value?.trim() ?? '';
  }
  return Object.keys(tags).length > 0 ? tags : undefined;
}

/** 新建节点表单里的标签编辑区：每行一个键值对 */
function TagRowsField() {
  const form = Form.useFormInstance<CreateNodeValues>();
  return (
    <Form.Item
      label="标签"
      extra={`可选。会加到 EC2 实例和磁盘上，可用于成本分摊和资源筛选；最多 ${NODE_TAG_MAX_COUNT} 个，创建后不能在这里修改。`}
      style={{ marginBottom: 16 }}
    >
      <Form.List name="tags">
        {(fields, { add, remove }) => (
          <>
            {fields.map((field) => (
              <Flex key={field.key} gap={8} align="start" style={{ marginBottom: 8 }}>
                <Form.Item
                  name={[field.name, 'key']}
                  style={{ flex: 1, marginBottom: 0 }}
                  validateTrigger={['onChange', 'onBlur']}
                  rules={[
                    {
                      validator: (_rule, input: string | undefined) => {
                        const key = input?.trim() ?? '';
                        const rows = (form.getFieldValue('tags') as TagRow[] | undefined) ?? [];
                        const value = rows[field.name]?.value?.trim() ?? '';
                        if (!key) return value ? Promise.reject(new Error('请填写标签键')) : Promise.resolve();
                        if (rows.filter((row) => row?.key?.trim() === key).length > 1) {
                          return Promise.reject(new Error('标签键重复'));
                        }
                        const problem = nodeTagProblem(key, value);
                        return problem ? Promise.reject(new Error(problem)) : Promise.resolve();
                      },
                    },
                  ]}
                >
                  <Input maxLength={NODE_TAG_KEY_MAX} placeholder="键，例如 Project" autoComplete="off" aria-label="标签键" />
                </Form.Item>
                <Form.Item name={[field.name, 'value']} style={{ flex: 1, marginBottom: 0 }}>
                  <Input
                    maxLength={NODE_TAG_VALUE_MAX}
                    placeholder="值（可留空）"
                    autoComplete="off"
                    aria-label="标签值"
                    // 值变化后重新检查同一行的键（字符集、长度的问题提示显示在键下面）
                    onChange={() => void form.validateFields([['tags', field.name, 'key']]).catch(() => undefined)}
                  />
                </Form.Item>
                <Button icon={<DeleteOutlined />} aria-label="删除这个标签" title="删除这个标签" onClick={() => remove(field.name)} />
              </Flex>
            ))}
            <Button
              type="dashed"
              icon={<PlusOutlined />}
              disabled={fields.length >= NODE_TAG_MAX_COUNT}
              onClick={() => add({ key: '', value: '' })}
            >
              添加标签
            </Button>
          </>
        )}
      </Form.List>
    </Form.Item>
  );
}

interface CreateNodeFieldsProps {
  types: InstanceTypesResponse;
  settings: SettingsView;
  images: ImagesResponse;
  onClose: () => void;
}

function CreateNodeFields({ types, settings, images, onClose }: CreateNodeFieldsProps) {
  const [form] = Form.useForm<CreateNodeValues>();
  const create = useCreateNodes();
  const instanceType = Form.useWatch('instanceType', form);
  const image = Form.useWatch('image', form);
  const selectedType: InstanceTypeInfo | undefined = types.types.find((item) => item.type === instanceType);
  const noImage = images.images.length === 0 && !images.defaultImage;
  // 接口会拒绝架构不匹配的组合，这里提前拦住
  const lacksArch = imageLacksArch(images, image, selectedType?.arch);

  const submit = (values: CreateNodeValues) => {
    create.mutate(
      {
        name: values.name?.trim() || undefined,
        count: values.count,
        instanceType: values.instanceType,
        diskGb: values.diskGb,
        image: values.image,
        tags: tagsFromRows(values.tags),
      },
      { onSuccess: onClose },
    );
  };

  return (
    <Form<CreateNodeValues>
      form={form}
      layout="vertical"
      onFinish={submit}
      initialValues={{
        count: 1,
        instanceType: types.defaultType || settings.defaultInstanceType,
        diskGb: settings.defaultDiskGb,
        image: images.defaultImage,
      }}
    >
      <Form.Item name="name" label="名称" extra="可选，留空则由系统自动命名；一次创建多个时会在名称后追加 -1、-2 等序号。">
        <Input maxLength={NODE_NAME_MAX} placeholder="例如 kiro-node" autoComplete="off" />
      </Form.Item>
      <Space size={16} align="start" wrap>
        <Form.Item name="count" label="数量" rules={[{ required: true, message: '请填写数量' }]} extra="一次最多 10 个">
          <InputNumber min={1} max={10} precision={0} style={{ width: 140 }} />
        </Form.Item>
        <Form.Item name="diskGb" label="磁盘" rules={[{ required: true, message: '请填写磁盘大小' }]} extra="10–500 GB">
          <InputNumber min={10} max={500} precision={0} suffix="GB" style={{ width: 160 }} />
        </Form.Item>
      </Space>
      <Form.Item
        name="instanceType"
        label="实例规格"
        rules={[{ required: true, message: '请选择实例规格' }]}
        extra={selectedType && selectedType.azs.length > 0 ? `提供该规格的可用区：${selectedType.azs.join('、')}` : undefined}
      >
        <InstanceTypeSelect types={types.types} />
      </Form.Item>
      {noImage ? (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 16 }}
          title="还没有可用的镜像"
          description={
            <>
              <div style={{ marginBottom: 8 }}>
                创建节点前需要先有镜像：到 <Link to="/images">镜像版本</Link> 页面点“构建新镜像”，或在项目目录执行：
              </div>
              <CodeBlock code={images.publishCommand} />
            </>
          }
        />
      ) : (
        <Form.Item name="image" label="镜像" rules={[{ required: true, message: '请选择镜像' }]}>
          <ImagePicker images={images} />
        </Form.Item>
      )}
      {lacksArch ? (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 16 }}
          title={`所选镜像不包含 ${selectedType?.arch} 架构，不能用于 ${instanceType} 节点，请换一个镜像或实例规格`}
        />
      ) : null}
      <TagRowsField />
      <Hint>节点创建后会自动安装代理、拉取镜像并启动容器，通常需要几分钟才会变为在线。</Hint>
      <DialogFooter onCancel={onClose} okText="创建" okDisabled={noImage || lacksArch} loading={create.isPending} />
    </Form>
  );
}

function CreateNodeBody({ onClose }: { onClose: () => void }) {
  const types = useInstanceTypes();
  const settings = useSettings();
  const images = useImages();
  const failed = [types, settings, images].find((query) => query.isError && !query.data);
  if (failed) {
    return <QueryError error={failed.error} onRetry={() => void failed.refetch()} />;
  }
  if (!types.data || !settings.data || !images.data) {
    return <Skeleton active paragraph={{ rows: 6 }} />;
  }
  return <CreateNodeFields types={types.data} settings={settings.data} images={images.data} onClose={onClose} />;
}

export function CreateNodeDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Dialog open={open} title="新建节点" width={560} onClose={onClose}>
      <CreateNodeBody onClose={onClose} />
    </Dialog>
  );
}

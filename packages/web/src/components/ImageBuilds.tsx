import { BuildOutlined } from '@ant-design/icons';
import type { Arch, ImageBuild } from '@kiro-mgmt/shared';
import { useQueryClient } from '@tanstack/react-query';
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Descriptions,
  Flex,
  Form,
  Input,
  Segmented,
  Space,
  Table,
  Tag,
  Tooltip,
  Typography,
  type TableColumnsType,
} from 'antd';
import { useEffect, useMemo, useRef, useState } from 'react';
import { queryKeys, useCancelImageBuild, useImageBuild, useImageBuilds, useStartImageBuild } from '../api/hooks';
import { useConfirm } from '../lib/feedback';
import { EMPTY, formatTime } from '../lib/format';
import { BUILD_PHASE, BUILD_STATUS } from '../lib/labels';
import { CodeBlock, CopyableText, Hint, QueryError } from './common';
import { Dialog, DialogFooter, useDialog } from './Dialog';

const ARCH_OPTIONS: Array<{ value: Arch; label: string }> = [
  { value: 'arm64', label: 'arm64（t4g、c7g、m7g 等 Graviton 规格）' },
  { value: 'x86_64', label: 'x86_64（t3、c6i、m6i 等规格）' },
];

function duration(build: ImageBuild, now: number): string {
  const end = build.finishedAt ? Date.parse(build.finishedAt) : now;
  const total = Math.max(0, Math.round((end - Date.parse(build.createdAt)) / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes > 0 ? `${minutes} 分 ${seconds} 秒` : `${seconds} 秒`;
}

function BuildStatus({ build }: { build: ImageBuild }) {
  const style = BUILD_STATUS[build.status];
  return (
    <Space size={4} wrap>
      <Tag color={style.color} style={{ marginInlineEnd: 0 }}>
        {style.text}
      </Tag>
      {build.status === 'running' ? <Typography.Text type="secondary">{BUILD_PHASE[build.phase]}</Typography.Text> : null}
    </Space>
  );
}

// ───────────────────────────── 发起构建 ─────────────────────────────

interface StartValues {
  ref: string;
  archs: Arch[];
  repoUrl: string;
  setDefault: boolean;
}

function StartBuildForm({ defaultRepoUrl, onClose }: { defaultRepoUrl: string; onClose: () => void }) {
  const start = useStartImageBuild();
  return (
    <Form<StartValues>
      layout="vertical"
      initialValues={{ ref: 'main', archs: ['arm64', 'x86_64'], repoUrl: '', setDefault: false }}
      onFinish={(values) =>
        start.mutate(
          {
            ref: values.ref.trim(),
            archs: values.archs,
            repoUrl: values.repoUrl.trim() || undefined,
            setDefault: values.setDefault,
          },
          { onSuccess: onClose },
        )
      }
    >
      <Typography.Paragraph type="secondary">
        系统会为每种架构临时启动一台同架构的 EC2 作为构建机：获取源码、构建镜像并推送到镜像仓库，结束后自动终止。构建期间可以在构建记录里查看日志。
      </Typography.Paragraph>
      <Form.Item
        name="ref"
        label="版本"
        extra="分支、标签或完整的 40 位提交哈希。镜像标签为“VERSION 文件内容-提交短哈希”。"
        rules={[
          { required: true, whitespace: true, message: '请填写要构建的版本' },
          { pattern: /^\s*[A-Za-z0-9][A-Za-z0-9._/-]{0,119}\s*$/, message: '只能包含字母、数字和 . _ / -' },
        ]}
      >
        <Input className="mono" autoComplete="off" placeholder="main" />
      </Form.Item>
      <Form.Item
        name="archs"
        label="架构"
        extra="需要覆盖节点用到的架构。每种架构各用一台构建机同时构建。"
        rules={[{ required: true, message: '至少选择一种架构' }]}
      >
        <Checkbox.Group options={ARCH_OPTIONS} style={{ display: 'flex', flexDirection: 'column', gap: 4 }} />
      </Form.Item>
      <Form.Item
        name="repoUrl"
        label="源码仓库"
        extra="可选。留空使用默认仓库；填写时需为 https:// 开头的公开 Git 地址。"
        rules={[{ pattern: /^\s*(https:\/\/\S+)?\s*$/, message: '需为 https:// 开头的地址' }]}
      >
        <Input className="mono" autoComplete="off" allowClear placeholder={defaultRepoUrl} />
      </Form.Item>
      <Form.Item name="setDefault" valuePropName="checked" style={{ marginBottom: 0 }}>
        <Checkbox>构建成功后设为新节点的默认镜像</Checkbox>
      </Form.Item>
      <Hint>现有节点不会自动更换镜像，构建完成后在镜像列表里点“滚动升级”。</Hint>
      <DialogFooter onCancel={onClose} okText="开始构建" loading={start.isPending} />
    </Form>
  );
}

// ───────────────────────────── 构建日志 ─────────────────────────────

function BuildLog({ buildId }: { buildId: string }) {
  const detail = useImageBuild(buildId);
  const cancel = useCancelImageBuild();
  const confirm = useConfirm();
  const client = useQueryClient();
  const box = useRef<HTMLPreElement | null>(null);
  const [shownArch, setShownArch] = useState<Arch>();
  const logs = detail.data?.logs ?? [];
  // 默认显示出问题的那台构建机的日志，否则显示第一台
  const failedArch = detail.data?.build.parts.find((part) => part.state === 'failed')?.arch;
  const arch = shownArch ?? failedArch ?? logs[0]?.arch;
  const log = logs.find((item) => item.arch === arch)?.log ?? '';
  const status = detail.data?.build.status;
  const now = Date.now();

  // 在这里看到构建结束时，让后面的构建记录立即跟上，不必等它自己的下一次轮询
  useEffect(() => {
    if (status && status !== 'running') void client.invalidateQueries({ queryKey: queryKeys.imageBuilds });
  }, [status, client]);

  // 新日志到达时滚到底部
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [log, arch]);

  if (detail.isError && !detail.data) return <QueryError error={detail.error} onRetry={() => void detail.refetch()} />;
  if (!detail.data) return <Typography.Text type="secondary">正在加载…</Typography.Text>;
  const { build } = detail.data;

  return (
    <>
      <Descriptions
        size="small"
        column={{ xs: 1, sm: 2 }}
        style={{ marginBottom: 12 }}
        items={[
          { key: 'status', label: '状态', children: <BuildStatus build={build} /> },
          { key: 'duration', label: '耗时', children: duration(build, now) },
          { key: 'ref', label: '版本', children: <span className="mono">{build.ref}</span> },
          { key: 'archs', label: '架构', children: build.archs.join('、') },
          { key: 'commit', label: '提交', children: <CopyableText text={build.commit} display={build.commit?.slice(0, 12)} /> },
          { key: 'tag', label: '镜像标签', children: build.tag ? <span className="mono">{build.tag}</span> : EMPTY },
          { key: 'repo', label: '源码仓库', children: <span className="mono">{build.repoUrl}</span> },
          {
            key: 'builder',
            label: '构建机',
            span: 'filled',
            children: (
              <div>
                {build.parts.map((part) => (
                  <div key={part.arch}>
                    {part.arch}：<span className="mono">{part.instanceId ?? EMPTY}</span>（{part.instanceType}）·{' '}
                    {part.state === 'failed' ? '失败' : part.state === 'succeeded' ? '完成' : BUILD_PHASE[part.phase]}
                  </div>
                ))}
              </div>
            ),
          },
        ]}
      />
      {build.message ? (
        <Alert type={build.status === 'failed' ? 'error' : 'info'} showIcon style={{ marginBottom: 12 }} title={build.message} />
      ) : null}
      {logs.length > 1 ? (
        <Segmented<Arch>
          size="small"
          style={{ marginBottom: 8 }}
          value={arch}
          onChange={setShownArch}
          options={logs.map((item) => ({ value: item.arch, label: `${item.arch} 构建机的日志` }))}
        />
      ) : null}
      <pre ref={box} className="json-view build-log">
        {log || (build.status === 'running' ? '构建机启动后约半分钟开始出现日志…' : '没有日志')}
      </pre>
      <Flex justify="space-between" align="center" gap={8} style={{ marginTop: 16 }}>
        <Typography.Text type="secondary">
          {build.status === 'running' ? '构建进行中，日志每 5 秒自动刷新' : `结束于 ${formatTime(build.finishedAt)}`}
        </Typography.Text>
        {build.status === 'running' ? (
          <Button
            danger
            loading={cancel.isPending}
            onClick={() =>
              confirm({
                title: '取消这次构建？',
                content: '构建机会被立即终止，已经完成的部分不会保留。',
                okText: '取消构建',
                onOk: () => cancel.mutateAsync(build.id),
              })
            }
          >
            取消构建
          </Button>
        ) : null}
      </Flex>
    </>
  );
}

// ───────────────────────────── 构建记录 ─────────────────────────────

export function ImageBuildsCard({ publishCommand }: { publishCommand?: string }) {
  const builds = useImageBuilds();
  const client = useQueryClient();
  const [starting, setStarting] = useState(false);
  const logDialog = useDialog<string>();
  const list = builds.data?.builds;
  const running = list?.some((build) => build.status === 'running') ?? false;
  const now = Date.now();

  // 有构建成功结束时刷新镜像列表
  const succeeded = list?.filter((build) => build.status === 'succeeded').length;
  const seen = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (succeeded === undefined) return;
    if (seen.current !== undefined && succeeded > seen.current) {
      void client.invalidateQueries({ queryKey: queryKeys.images });
      void client.invalidateQueries({ queryKey: queryKeys.settings });
    }
    seen.current = succeeded;
  }, [succeeded, client]);

  const columns = useMemo<TableColumnsType<ImageBuild>>(
    () => [
      { title: '开始时间', dataIndex: 'createdAt', render: (value: string) => formatTime(value) },
      {
        title: '版本',
        key: 'ref',
        render: (_value, build) => (
          <span className="mono">
            {build.ref}
            {build.commit && !build.commit.startsWith(build.ref) ? ` @ ${build.commit.slice(0, 7)}` : ''}
          </span>
        ),
      },
      { title: '架构', dataIndex: 'archs', render: (archs: Arch[]) => archs.join(' / ') },
      {
        title: '状态',
        key: 'status',
        render: (_value, build) => (
          <div style={{ maxWidth: 360 }}>
            <BuildStatus build={build} />
            {build.message && build.status !== 'cancelled' ? (
              <Typography.Text type={build.status === 'failed' ? 'danger' : 'secondary'} style={{ display: 'block', fontSize: 12 }}>
                {build.message}
              </Typography.Text>
            ) : null}
          </div>
        ),
      },
      { title: '镜像标签', dataIndex: 'tag', render: (tag?: string) => (tag ? <span className="mono">{tag}</span> : EMPTY) },
      { title: '耗时', key: 'duration', render: (_value, build) => duration(build, now) },
      { title: '发起人', dataIndex: 'createdBy', render: (value?: string) => value ?? EMPTY },
      {
        title: '操作',
        key: 'actions',
        fixed: 'right',
        render: (_value, build) => (
          <Button size="small" type="link" onClick={() => logDialog.show(build.id)}>
            日志
          </Button>
        ),
      },
    ],
    [logDialog, now],
  );

  return (
    <Card
      size="small"
      title="构建镜像"
      style={{ marginBottom: 16 }}
      extra={
        <Tooltip title={running ? '已有构建在进行，等它结束或取消后才能发起新的构建' : undefined}>
          <Button type="primary" size="small" icon={<BuildOutlined />} disabled={running || !builds.data} onClick={() => setStarting(true)}>
            构建新镜像
          </Button>
        </Tooltip>
      }
    >
      <Typography.Paragraph type="secondary" style={{ marginBottom: 12 }}>
        从 AIClient2API 源码构建镜像并推送到镜像仓库。构建在临时启动的 EC2 上进行（每种架构一台），结束后自动终止。
      </Typography.Paragraph>
      {builds.isError ? <QueryError error={builds.error} onRetry={() => void builds.refetch()} title="构建记录加载失败" /> : null}
      <Table<ImageBuild>
        rowKey="id"
        size="small"
        columns={columns}
        dataSource={list}
        loading={builds.isPending}
        scroll={{ x: 'max-content' }}
        pagination={{ pageSize: 5, hideOnSinglePage: true, showSizeChanger: false }}
        locale={{ emptyText: '还没有构建记录' }}
      />
      {publishCommand ? (
        <details className="build-alternative">
          <summary>也可以在命令行构建</summary>
          <Typography.Paragraph style={{ margin: '8px 0' }}>在项目目录执行以下命令，完成后刷新本页：</Typography.Paragraph>
          <CodeBlock code={publishCommand} />
        </details>
      ) : null}

      <Dialog open={starting} title="构建新镜像" width={560} onClose={() => setStarting(false)}>
        <StartBuildForm defaultRepoUrl={builds.data?.defaultRepoUrl ?? ''} onClose={() => setStarting(false)} />
      </Dialog>
      <Dialog open={logDialog.open} title="构建日志" width={920} onClose={logDialog.hide}>
        {logDialog.value ? <BuildLog key={logDialog.value} buildId={logDialog.value} /> : null}
      </Dialog>
    </Card>
  );
}

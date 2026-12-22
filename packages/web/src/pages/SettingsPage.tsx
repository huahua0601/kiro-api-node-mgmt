import { KeyOutlined } from '@ant-design/icons';
import { LOG_LEVELS, stableStringify, type LogLevel, type SettingsView, type UpdateSettingsRequest } from '@kiro-mgmt/shared';
import {
  Alert,
  Button,
  Card,
  Collapse,
  Descriptions,
  Flex,
  Form,
  Input,
  InputNumber,
  Select,
  Skeleton,
  Switch,
  Typography,
} from 'antd';
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  useCancelApiKeyRotation,
  useInstanceTypes,
  useRotateApiKey,
  useSettings,
  useUpdateSettings,
} from '../api/hooks';
import { ApiKeySwitchAlert } from '../components/ApiKeySwitchAlert';
import { CopyableText, Hint, PageHeader, QueryError, SecretText } from '../components/common';
import { Dialog, DialogFooter } from '../components/Dialog';
import { InstanceTypeSelect } from '../components/pickers';
import { toast, useConfirm } from '../lib/feedback';
import { errorMessage, formatTime, parseJsonObject } from '../lib/format';
import { LOG_LEVEL_TEXT } from '../lib/labels';

// ───────────────────────────── 统一出口与 API Key ─────────────────────────────

interface RotateValues {
  apiKey?: string;
  effectiveInSeconds: number;
}

function RotateKeyForm({ onClose }: { onClose: () => void }) {
  const rotate = useRotateApiKey();
  return (
    <Form<RotateValues>
      layout="vertical"
      initialValues={{ apiKey: '', effectiveInSeconds: 60 }}
      onFinish={(values) =>
        rotate.mutate(
          { apiKey: values.apiKey?.trim() || undefined, effectiveInSeconds: values.effectiveInSeconds },
          { onSuccess: onClose },
        )
      }
    >
      <Alert
        type="warning"
        showIcon
        style={{ marginBottom: 16 }}
        title="轮换后所有客户端都必须改用新 Key"
        description="所有节点会在生效时刻同时切换到新 Key，旧 Key 随即失效。请先安排好生效延迟，并在生效前把新 Key 分发给所有客户端。"
      />
      <Form.Item
        name="apiKey"
        label="新的 API Key"
        extra="可选。留空则自动生成随机 Key；自定义时需为 16–200 位，只能包含字母、数字、点、下划线和连字符。"
        rules={[
          { min: 16, message: '至少 16 个字符' },
          { max: 200, message: '最多 200 个字符' },
          { pattern: /^[A-Za-z0-9._-]*$/, message: '只能包含字母、数字、点、下划线和连字符' },
        ]}
      >
        <Input className="mono" allowClear autoComplete="off" placeholder="留空自动生成" />
      </Form.Item>
      <Form.Item
        name="effectiveInSeconds"
        label="生效延迟"
        extra="多少秒后切换到新 Key（0–3600）。0 表示立即替换，各节点在下一次同步时陆续切换。"
        rules={[{ required: true, message: '请填写生效延迟' }]}
      >
        <InputNumber min={0} max={3600} precision={0} suffix="秒" style={{ width: 180 }} />
      </Form.Item>
      <DialogFooter onCancel={onClose} okText="轮换 API Key" loading={rotate.isPending} danger />
    </Form>
  );
}

function EntryCard({ settings }: { settings: SettingsView }) {
  const [rotating, setRotating] = useState(false);
  const cancelRotation = useCancelApiKeyRotation();
  const confirm = useConfirm();

  const confirmCancelRotation = () =>
    confirm({
      title: '取消这次 API Key 轮换？',
      content:
        '待生效的新 Key 会作废，各节点不再切换，当前 Key 继续有效。如果已经把新 Key 发给了客户端，请通知它们继续使用当前的 Key。',
      okText: '取消轮换',
      cancelText: '暂不取消',
      danger: true,
      onOk: () => cancelRotation.mutateAsync(),
    });

  return (
    <Card
      size="small"
      title="统一出口与 API Key"
      style={{ marginBottom: 16 }}
      extra={
        <Button icon={<KeyOutlined />} onClick={() => setRotating(true)}>
          轮换 API Key
        </Button>
      }
    >
      <Descriptions
        size="small"
        column={1}
        items={[
          { key: 'entry', label: '出口地址', children: <CopyableText text={settings.entryUrl} /> },
          {
            key: 'key',
            label: '当前 API Key',
            children: (
              <span>
                <SecretText value={settings.apiKey} />
                <Typography.Text type="secondary" style={{ marginInlineStart: 8 }}>
                  更新于 {formatTime(settings.apiKeyUpdatedAt)}
                </Typography.Text>
              </span>
            ),
          },
          { key: 'region', label: '区域', children: settings.region },
          { key: 'ecr', label: '镜像仓库', children: <CopyableText text={settings.ecrRepositoryUri} /> },
        ]}
      />
      {settings.nextApiKey ? (
        <ApiKeySwitchAlert
          at={settings.nextApiKeyAt}
          nextApiKey={settings.nextApiKey}
          style={{ marginTop: 8 }}
          action={
            <Button size="small" danger loading={cancelRotation.isPending} onClick={confirmCancelRotation}>
              取消轮换
            </Button>
          }
        />
      ) : null}
      <Hint>所有节点共用这一个 API Key，客户端通过统一出口访问时使用它。</Hint>
      <Dialog open={rotating} title="轮换 API Key" onClose={() => setRotating(false)}>
        <RotateKeyForm onClose={() => setRotating(false)} />
      </Dialog>
    </Card>
  );
}

// ───────────────────────────── 可保存的设置项 ─────────────────────────────

interface SettingsValues {
  defaultInstanceType: string;
  defaultDiskGb: number;
  drainSeconds: number;
  requireHealthyAccount: boolean;
  autoAssign: boolean;
  logLevel: LogLevel;
  /** JSON 文本 */
  appConfig: string;
  alertEmail: string;
}

function toValues(settings: SettingsView): SettingsValues {
  return {
    defaultInstanceType: settings.defaultInstanceType,
    defaultDiskGb: settings.defaultDiskGb,
    drainSeconds: settings.drainSeconds,
    requireHealthyAccount: settings.requireHealthyAccount,
    autoAssign: settings.autoAssign,
    logLevel: settings.logLevel,
    appConfig: Object.keys(settings.appConfig).length > 0 ? JSON.stringify(settings.appConfig, null, 2) : '',
    alertEmail: settings.alertEmail ?? '',
  };
}

function parseAppConfig(text: string): Record<string, unknown> {
  return text.trim() ? parseJsonObject(text) : {};
}

/** 只提交与服务端当前值不同的字段，避免覆盖其他管理员刚做的修改 */
function diffSettings(values: SettingsValues, settings: SettingsView): UpdateSettingsRequest {
  const body: UpdateSettingsRequest = {};
  if (values.defaultInstanceType !== settings.defaultInstanceType) body.defaultInstanceType = values.defaultInstanceType;
  if (values.defaultDiskGb !== settings.defaultDiskGb) body.defaultDiskGb = values.defaultDiskGb;
  if (values.drainSeconds !== settings.drainSeconds) body.drainSeconds = values.drainSeconds;
  if (values.requireHealthyAccount !== settings.requireHealthyAccount) {
    body.requireHealthyAccount = values.requireHealthyAccount;
  }
  if (values.autoAssign !== settings.autoAssign) body.autoAssign = values.autoAssign;
  if (values.logLevel !== settings.logLevel) body.logLevel = values.logLevel;
  const appConfig = parseAppConfig(values.appConfig);
  if (stableStringify(appConfig) !== stableStringify(settings.appConfig)) body.appConfig = appConfig;
  const email = values.alertEmail.trim();
  if (email !== (settings.alertEmail ?? '')) body.alertEmail = email || null;
  return body;
}

function SettingsForm({ settings }: { settings: SettingsView }) {
  const [form] = Form.useForm<SettingsValues>();
  const types = useInstanceTypes();
  const update = useUpdateSettings();
  /** 有未保存的修改时，不用后台刷新到的数据覆盖表单 */
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    if (!dirty) form.setFieldsValue(toValues(settings));
  }, [settings, dirty, form]);

  const submit = (values: SettingsValues) => {
    const body = diffSettings(values, settings);
    if (Object.keys(body).length === 0) {
      toast().info('没有需要保存的修改');
      setDirty(false);
      return;
    }
    update.mutate(body, { onSuccess: () => setDirty(false) });
  };

  return (
    <Form<SettingsValues>
      form={form}
      layout="vertical"
      initialValues={toValues(settings)}
      onValuesChange={() => setDirty(true)}
      onFinish={submit}
      scrollToFirstError
    >
      <Card size="small" title="节点默认值" style={{ marginBottom: 16 }}>
        <Flex gap={16} wrap>
          <Form.Item
            name="defaultInstanceType"
            label="默认实例规格"
            rules={[{ required: true, message: '请选择默认实例规格' }]}
            style={{ flex: '1 1 320px', maxWidth: 480 }}
          >
            <InstanceTypeSelect types={types.data?.types} loading={types.isPending} />
          </Form.Item>
          <Form.Item
            name="defaultDiskGb"
            label="默认磁盘大小"
            extra="10–500 GB"
            rules={[{ required: true, message: '请填写默认磁盘大小' }]}
          >
            <InputNumber min={10} max={500} precision={0} suffix="GB" style={{ width: 160 }} />
          </Form.Item>
        </Flex>
        {types.isError ? <Typography.Text type="danger">实例规格列表加载失败：{types.error.message}</Typography.Text> : null}
        <Hint>
          新建节点时预填这些值。默认镜像为{' '}
          {settings.defaultImage ? <span className="mono">{settings.defaultImage.label}</span> : '（尚未设置）'}，可在{' '}
          <Link to="/images">镜像版本</Link> 页面修改。
        </Hint>
      </Card>

      <Card size="small" title="接入与调度" style={{ marginBottom: 16 }}>
        <Form.Item
          name="drainSeconds"
          label="摘流等待时间"
          extra="节点从统一出口摘除后，等待在途请求结束的最长时间（0–3600 秒）。0 表示不等待。"
          rules={[{ required: true, message: '请填写摘流等待时间' }]}
        >
          <InputNumber min={0} max={3600} precision={0} suffix="秒" style={{ width: 160 }} />
        </Form.Item>
        <Form.Item
          name="requireHealthyAccount"
          label="要求健康账号"
          valuePropName="checked"
          extra="开启后，节点上至少有 1 个健康账号才会接入统一出口。"
        >
          <Switch />
        </Form.Item>
        <Form.Item
          name="autoAssign"
          label="自动分配账号"
          valuePropName="checked"
          extra="开启后，未分配的账号会自动分配到账号最少的在线节点。"
          style={{ marginBottom: 0 }}
        >
          <Switch />
        </Form.Item>
      </Card>

      <Card size="small" title="容器日志" style={{ marginBottom: 16 }}>
        <Form.Item
          name="logLevel"
          label="默认日志等级"
          extra="所有节点上的 AIClient2API 容器默认使用该等级；单个节点可以在节点的“操作 → 日志等级”里另行指定。保存后节点在下次同步时（约 30 秒内）热加载，不重启容器。"
          rules={[{ required: true, message: '请选择日志等级' }]}
          style={{ marginBottom: 0, maxWidth: 480 }}
        >
          <Select<LogLevel> options={LOG_LEVELS.map((level) => ({ value: level, label: LOG_LEVEL_TEXT[level] }))} />
        </Form.Item>
      </Card>

      <Card size="small" title="AIClient2API 配置覆盖" style={{ marginBottom: 16 }}>
        <Form.Item
          name="appConfig"
          label="覆盖项（JSON 对象）"
          extra={
            <>
              键名与 AIClient2API 的 config.json 一致，保存后随节点同步下发到所有节点；留空表示不覆盖。
              {settings.protectedConfigKeys.length > 0 ? (
                <>
                  {' '}
                  以下键由系统管理，不能覆盖：
                  <span className="mono">{settings.protectedConfigKeys.join('、')}</span>
                </>
              ) : null}
            </>
          }
          rules={[
            {
              validator: (_rule, value: string | undefined) => {
                let parsed: Record<string, unknown>;
                try {
                  parsed = parseAppConfig(value ?? '');
                } catch (err) {
                  return Promise.reject(new Error(errorMessage(err)));
                }
                const blocked = Object.keys(parsed).filter((key) => settings.protectedConfigKeys.includes(key));
                if (blocked.length === 0) return Promise.resolve();
                const hint = blocked.includes('LOG_LEVEL') ? '（日志等级请在上面的“容器日志”里设置）' : '';
                return Promise.reject(new Error(`以下键由系统管理，不能覆盖：${blocked.join('、')}${hint}`));
              },
            },
          ]}
        >
          <Input.TextArea
            className="mono"
            spellCheck={false}
            autoSize={{ minRows: 5, maxRows: 18 }}
            placeholder={'{\n  "REQUEST_MAX_RETRIES": 3\n}'}
          />
        </Form.Item>
        <Collapse
          size="small"
          items={[
            {
              key: 'base',
              label: '查看系统下发的基础配置（只读，不含 API Key）',
              children: <pre className="json-view">{JSON.stringify(settings.baseAppConfig, null, 2)}</pre>,
            },
          ]}
        />
      </Card>

      <Card size="small" title="告警邮箱" style={{ marginBottom: 16 }}>
        <Form.Item
          name="alertEmail"
          label="接收告警的邮箱"
          extra="节点失联、出口没有可用节点、账号变为不健康、额度快用完、模型没有账号可处理、节点代理持续报错、磁盘空间不足时发送到该邮箱；留空表示不发送（告警仍会记在事件里，并显示在概览页）。保存后 AWS 会向该邮箱发送一封订阅确认邮件，需要点击其中的链接确认后才会开始收到告警。"
          rules={[{ type: 'email', message: '邮箱格式不正确' }]}
          style={{ marginBottom: 0, maxWidth: 480 }}
        >
          <Input allowClear autoComplete="off" placeholder="ops@example.com" />
        </Form.Item>
      </Card>

      <Flex gap={8} align="center" className="settings-actions">
        <Button type="primary" htmlType="submit" loading={update.isPending} disabled={!dirty}>
          保存
        </Button>
        <Button disabled={!dirty || update.isPending} onClick={() => setDirty(false)}>
          放弃修改
        </Button>
        <Typography.Text type="secondary">
          {dirty ? '有未保存的修改' : `上次保存于 ${formatTime(settings.updatedAt)}`}
        </Typography.Text>
      </Flex>
    </Form>
  );
}

export function SettingsPage() {
  const settings = useSettings();
  return (
    <>
      <PageHeader title="设置" description="统一出口、节点默认值与调度策略。API Key 通过“轮换”单独修改，其余设置修改后点击页面底部的“保存”。" />
      {settings.isError ? <QueryError error={settings.error} onRetry={() => void settings.refetch()} /> : null}
      {settings.data ? (
        <>
          <EntryCard settings={settings.data} />
          <SettingsForm settings={settings.data} />
        </>
      ) : settings.isPending ? (
        <Skeleton active paragraph={{ rows: 12 }} />
      ) : null}
    </>
  );
}

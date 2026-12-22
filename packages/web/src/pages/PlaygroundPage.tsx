import { ClearOutlined, ReloadOutlined, SendOutlined, StopOutlined } from '@ant-design/icons';
import { maskSecret } from '@kiro-mgmt/shared';
import { useQuery } from '@tanstack/react-query';
import {
  Alert,
  AutoComplete,
  Button,
  Card,
  Collapse,
  Descriptions,
  Empty,
  Flex,
  Form,
  Input,
  InputNumber,
  Segmented,
  Skeleton,
  Switch,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useSettings } from '../api/hooks';
import { CodeBlock, CopyableText, Hint, PageHeader, QueryError } from '../components/common';
import { useConfig } from '../config';
import { errorMessage, formatNumber } from '../lib/format';
import {
  PROTOCOL_PATH,
  buildCurl,
  listModels,
  sendChat,
  type ChatMessage,
  type ChatRequest,
  type ChatResult,
  type Protocol,
} from '../lib/inference';

const DEFAULT_MODEL = 'claude-sonnet-4-5';
/** 记住上次请求成功的模型：账号能用哪些模型取决于 Kiro 侧的设置，列表里的模型不一定都可用 */
const MODEL_STORAGE_KEY = 'kiro-mgmt.playground.model';

function rememberedModel(): string {
  try {
    return window.localStorage.getItem(MODEL_STORAGE_KEY) || DEFAULT_MODEL;
  } catch {
    return DEFAULT_MODEL;
  }
}

function rememberModel(model: string): void {
  try {
    window.localStorage.setItem(MODEL_STORAGE_KEY, model);
  } catch {
    // 浏览器禁用了本地存储：不记也不影响使用
  }
}

const PROTOCOL_OPTIONS: Array<{ value: Protocol; label: string }> = [
  { value: 'claude', label: 'Claude 格式' },
  { value: 'openai', label: 'OpenAI 格式' },
];

interface Turn extends ChatMessage {
  /** 助手回复附带的思考内容 */
  reasoning?: string;
  /** 该回复失败或被中止时的说明 */
  problem?: string;
}

function seconds(ms: number | undefined): string {
  return ms === undefined ? '—' : `${(ms / 1000).toFixed(2)} 秒`;
}

function ResultSummary({ result }: { result: ChatResult }) {
  let state = <Tag color="success">成功</Tag>;
  if (result.aborted) state = <Tag>已停止</Tag>;
  else if (!result.ok) state = <Tag color="error">失败</Tag>;
  const { inputTokens, outputTokens, credits } = result.usage;
  return (
    <Descriptions
      size="small"
      column={{ xs: 1, sm: 2, lg: 3 }}
      items={[
        { key: 'state', label: '结果', children: state },
        { key: 'status', label: 'HTTP 状态码', children: result.status === 0 ? '—' : result.status },
        { key: 'first', label: '首段内容', children: seconds(result.firstByteMs) },
        { key: 'total', label: '总耗时', children: seconds(result.totalMs) },
        {
          key: 'usage',
          label: 'Token（输入 / 输出）',
          children:
            inputTokens === undefined && outputTokens === undefined
              ? '—'
              : `${formatNumber(inputTokens, 0)} / ${formatNumber(outputTokens, 0)}`,
        },
        { key: 'credits', label: '消耗 Credit', children: credits === undefined ? '—' : formatNumber(credits, 6) },
        { key: 'stop', label: '结束原因', children: result.stopReason ?? '—' },
      ]}
    />
  );
}

function TurnView({ turn, pending }: { turn: Turn; pending?: boolean }) {
  const isUser = turn.role === 'user';
  return (
    <div className={`playground-turn ${isUser ? 'playground-turn-user' : 'playground-turn-assistant'}`}>
      <Typography.Text type="secondary" className="playground-turn-role">
        {isUser ? '你' : '模型'}
      </Typography.Text>
      {turn.reasoning ? (
        <details className="playground-reasoning">
          <summary>思考过程</summary>
          <div>{turn.reasoning}</div>
        </details>
      ) : null}
      {turn.content ? <div className="playground-turn-text">{turn.content}</div> : null}
      {pending && !turn.content ? <Typography.Text type="secondary">等待响应…</Typography.Text> : null}
      {turn.problem ? (
        <Typography.Text type={turn.problem === '已停止' ? 'secondary' : 'danger'} style={{ display: 'block', marginTop: 4 }}>
          {turn.problem}
        </Typography.Text>
      ) : null}
    </div>
  );
}

interface PlaygroundProps {
  entryUrl: string;
  apiKey: string;
}

function Playground({ entryUrl, apiKey }: PlaygroundProps) {
  const [protocol, setProtocol] = useState<Protocol>('claude');
  const [model, setModel] = useState(rememberedModel);
  const [system, setSystem] = useState('');
  const [maxTokens, setMaxTokens] = useState(1024);
  const [stream, setStream] = useState(true);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState('');
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<ChatResult | null>(null);
  const [lastRequest, setLastRequest] = useState<ChatRequest | null>(null);
  const controller = useRef<AbortController | null>(null);
  const listEnd = useRef<HTMLDivElement | null>(null);

  // 离开页面时中止还在进行的请求
  useEffect(() => () => controller.current?.abort(), []);

  const models = useQuery({
    queryKey: ['playground-models', entryUrl, apiKey],
    queryFn: ({ signal }) => listModels(entryUrl, apiKey, signal),
    retry: false,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    listEnd.current?.scrollIntoView({ block: 'nearest' });
  }, [turns]);

  const send = async () => {
    const text = input.trim();
    if (!text || running || !model.trim()) return;
    // 失败或被中止的回复不带进后续请求
    const history: ChatMessage[] = [];
    for (let index = 0; index < turns.length; index++) {
      const turn = turns[index]!;
      const next = turns[index + 1];
      if (turn.role === 'user' && (!next || next.problem || !next.content)) continue;
      if (turn.role === 'assistant' && (turn.problem || !turn.content)) continue;
      history.push({ role: turn.role, content: turn.content });
    }
    const request: ChatRequest = {
      protocol,
      model: model.trim(),
      system,
      maxTokens,
      stream,
      messages: [...history, { role: 'user', content: text }],
    };
    const base = [...turns, { role: 'user' as const, content: text }];
    setTurns([...base, { role: 'assistant', content: '' }]);
    setInput('');
    setResult(null);
    setLastRequest(request);
    setRunning(true);
    const abort = new AbortController();
    controller.current = abort;

    const outcome = await sendChat({
      baseUrl: entryUrl,
      apiKey,
      request,
      signal: abort.signal,
      onProgress: (partial) =>
        setTurns([...base, { role: 'assistant', content: partial.text, reasoning: partial.reasoning || undefined }]),
    });
    let problem: string | undefined;
    if (outcome.aborted) problem = '已停止';
    else if (outcome.error) problem = outcome.error;
    setTurns([
      ...base,
      { role: 'assistant', content: outcome.text, reasoning: outcome.reasoning || undefined, problem },
    ]);
    if (outcome.ok) rememberModel(request.model);
    setResult(outcome);
    setRunning(false);
    controller.current = null;
  };

  const clear = () => {
    setTurns([]);
    setResult(null);
    setLastRequest(null);
  };

  const curl = useMemo(
    () =>
      lastRequest
        ? { real: buildCurl(entryUrl, apiKey, lastRequest), shown: buildCurl(entryUrl, maskSecret(apiKey), lastRequest) }
        : null,
    [lastRequest, entryUrl, apiKey],
  );

  const modelOptions = (models.data ?? []).map((id) => ({ value: id }));
  const canSend = input.trim().length > 0 && model.trim().length > 0 && !running;

  return (
    <Flex gap={16} align="flex-start" wrap>
      <Card size="small" title="请求设置" style={{ flex: '1 1 300px', maxWidth: 380 }}>
        <Form layout="vertical">
          <Form.Item label="接口格式" extra={<span className="mono">POST {PROTOCOL_PATH[protocol]}</span>}>
            <Segmented<Protocol> block options={PROTOCOL_OPTIONS} value={protocol} onChange={setProtocol} disabled={running} />
          </Form.Item>
          <Form.Item
            label="模型"
            required
            validateStatus={model.trim() ? undefined : 'error'}
            help={model.trim() ? undefined : '请填写模型名'}
            extra={
              models.isPending
                ? '正在从统一出口读取模型列表…'
                : models.isError
                  ? '模型列表读取失败，可以直接填写模型名'
                  : `统一出口列出 ${models.data.length} 个模型，也可以直接填写。账号实际能用哪些取决于 Kiro 侧的设置`
            }
          >
            <AutoComplete
              value={model}
              onChange={setModel}
              options={modelOptions}
              disabled={running}
              placeholder={DEFAULT_MODEL}
              showSearch={{
                filterOption: (text, option) => (option?.value ?? '').toLowerCase().includes(text.trim().toLowerCase()),
              }}
            />
          </Form.Item>
          <Form.Item label="系统提示词" extra="可选">
            <Input.TextArea
              value={system}
              onChange={(event) => setSystem(event.target.value)}
              autoSize={{ minRows: 2, maxRows: 6 }}
              disabled={running}
            />
          </Form.Item>
          <Flex gap={16} wrap>
            <Form.Item label="最大输出 Token" style={{ marginBottom: 0 }}>
              <InputNumber
                min={1}
                max={64000}
                precision={0}
                value={maxTokens}
                onChange={(value) => setMaxTokens(value ?? 1024)}
                disabled={running}
                style={{ width: 140 }}
              />
            </Form.Item>
            <Form.Item label="流式输出" style={{ marginBottom: 0 }}>
              <Switch checked={stream} onChange={setStream} disabled={running} />
            </Form.Item>
          </Flex>
        </Form>
      </Card>

      <div style={{ flex: '3 1 480px', minWidth: 0 }}>
        {models.isError ? (
          <Alert
            type="warning"
            showIcon
            style={{ marginBottom: 16 }}
            title="统一出口当前可能无法提供服务"
            description={
              <>
                读取模型列表失败：{errorMessage(models.error)}
                。返回 503 通常表示没有节点接入出口，可以到 <Link to="/nodes">节点</Link> 页面查看各节点的出口状态。
              </>
            }
            action={
              <Button size="small" icon={<ReloadOutlined />} loading={models.isFetching} onClick={() => void models.refetch()}>
                重试
              </Button>
            }
          />
        ) : null}

        <Card
          size="small"
          title="对话"
          extra={
            <Button size="small" icon={<ClearOutlined />} disabled={running || turns.length === 0} onClick={clear}>
              清空
            </Button>
          }
        >
          <div className="playground-turns">
            {turns.length === 0 ? (
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="在下面输入内容并发送，请求会经过统一出口到达某个节点" />
            ) : (
              turns.map((turn, index) => (
                <TurnView key={index} turn={turn} pending={running && index === turns.length - 1} />
              ))
            )}
            <div ref={listEnd} />
          </div>
          <Input.TextArea
            value={input}
            onChange={(event) => setInput(event.target.value)}
            onPressEnter={(event) => {
              // Enter 发送，Shift+Enter 换行；输入法选词时的 Enter 不发送
              if (event.shiftKey || event.nativeEvent.isComposing) return;
              event.preventDefault();
              void send();
            }}
            autoSize={{ minRows: 2, maxRows: 8 }}
            placeholder="输入消息，Enter 发送，Shift+Enter 换行"
            aria-label="消息内容"
          />
          <Flex justify="space-between" align="center" gap={8} wrap style={{ marginTop: 8 }}>
            <Hint>多轮对话会带上前面的消息。非流式请求需要在 120 秒内返回，否则出口会返回 504。</Hint>
            {running ? (
              <Button danger icon={<StopOutlined />} onClick={() => controller.current?.abort()}>
                停止
              </Button>
            ) : (
              <Tooltip title={canSend ? undefined : '请填写模型和消息内容'}>
                <Button type="primary" icon={<SendOutlined />} disabled={!canSend} onClick={() => void send()}>
                  发送
                </Button>
              </Tooltip>
            )}
          </Flex>
        </Card>

        {result ? (
          <Card size="small" title="最近一次请求" style={{ marginTop: 16 }}>
            <ResultSummary result={result} />
            {result.error ? (
              <Alert
                type="error"
                showIcon
                style={{ marginTop: 12 }}
                title={result.error}
                description={
                  result.status !== 0 ? (
                    <>
                      请求已经到达节点。上游（Kiro）给出的具体原因不会返回给客户端，可以到 <Link to="/nodes">节点</Link>{' '}
                      详情的“日志”页搜索 <span className="mono">Error response body</span> 查看。常见原因是所选模型没有对这个账号开放，可以换一个模型再试。
                    </>
                  ) : undefined
                }
              />
            ) : null}
            <Collapse
              size="small"
              style={{ marginTop: 12 }}
              items={[
                ...(curl
                  ? [
                      {
                        key: 'curl',
                        label: '等效的 curl 命令（显示时 API Key 已打码，复制的是完整命令）',
                        children: <CodeBlock code={curl.shown} copy={curl.real} />,
                      },
                    ]
                  : []),
                {
                  key: 'raw',
                  label: '原始响应（开头部分）',
                  children: <pre className="json-view playground-raw">{result.raw || '（空）'}</pre>,
                },
              ]}
            />
          </Card>
        ) : null}
      </div>
    </Flex>
  );
}

export function PlaygroundPage() {
  const config = useConfig();
  const settings = useSettings();
  const entryUrl = (settings.data?.entryUrl || config.entryUrl || '').replace(/\/+$/, '');
  const apiKey = settings.data?.apiKey;

  return (
    <>
      <PageHeader
        title="Playground"
        description="用当前的 API Key 经统一出口发送测试请求，走的是和真实客户端相同的路径。"
        extra={entryUrl ? <CopyableText text={entryUrl} /> : null}
      />
      {settings.isError && !settings.data ? <QueryError error={settings.error} onRetry={() => void settings.refetch()} /> : null}
      {settings.isPending ? <Skeleton active paragraph={{ rows: 8 }} /> : null}
      {settings.data && (!entryUrl || !apiKey) ? (
        <Alert type="warning" showIcon title="还没有可用的统一出口地址或 API Key" />
      ) : null}
      {entryUrl && apiKey ? <Playground key={`${entryUrl}|${apiKey}`} entryUrl={entryUrl} apiKey={apiKey} /> : null}
    </>
  );
}

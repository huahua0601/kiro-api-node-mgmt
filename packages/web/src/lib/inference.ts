/**
 * 直接从浏览器调用统一出口的推理接口（Playground 用）。
 *
 * 只发送 Authorization 与 Content-Type 两个请求头：AIClient2API 的跨域预检只放行了
 * 这些（x-api-key、anthropic-version 不在其中），带上别的头浏览器会拦截请求。
 */

export type Protocol = 'openai' | 'claude';

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface ChatRequest {
  protocol: Protocol;
  model: string;
  system?: string;
  messages: ChatMessage[];
  maxTokens: number;
  stream: boolean;
}

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  /** 本次调用消耗的 Kiro credit；节点没有返回时为空 */
  credits?: number;
}

export interface ChatResult {
  /** HTTP 状态码；请求没有到达出口时为 0 */
  status: number;
  ok: boolean;
  /** 发出请求到收到响应头的毫秒数 */
  headersMs?: number;
  /** 发出请求到收到第一段正文的毫秒数 */
  firstByteMs?: number;
  totalMs: number;
  text: string;
  reasoning: string;
  usage: Usage;
  stopReason?: string;
  /** 失败原因（HTTP 错误、流中的错误事件、网络错误） */
  error?: string;
  /** 用户主动停止 */
  aborted?: boolean;
  /** 响应正文的开头部分，排查问题用 */
  raw: string;
}

export const PROTOCOL_PATH: Record<Protocol, string> = {
  openai: '/v1/chat/completions',
  claude: '/v1/messages',
};

const RAW_LIMIT = 20_000;

/** 生成请求路径与请求体 */
export function buildChatRequest(request: ChatRequest): { path: string; body: Record<string, unknown> } {
  const system = request.system?.trim();
  if (request.protocol === 'claude') {
    return {
      path: PROTOCOL_PATH.claude,
      body: {
        model: request.model,
        max_tokens: request.maxTokens,
        ...(system ? { system } : {}),
        messages: request.messages,
        stream: request.stream,
      },
    };
  }
  return {
    path: PROTOCOL_PATH.openai,
    body: {
      model: request.model,
      max_tokens: request.maxTokens,
      messages: [...(system ? [{ role: 'system', content: system }] : []), ...request.messages],
      stream: request.stream,
    },
  };
}

/** 等效的 curl 命令，供复制到终端复现 */
export function buildCurl(baseUrl: string, apiKey: string, request: ChatRequest): string {
  const { path, body } = buildChatRequest(request);
  const json = JSON.stringify(body).replace(/'/g, `'\\''`);
  return [
    `curl ${request.stream ? '-N ' : ''}${baseUrl}${path} \\`,
    `  -H "Authorization: Bearer ${apiKey}" \\`,
    '  -H "Content-Type: application/json" \\',
    `  -d '${json}'`,
  ].join('\n');
}

/** 把 SSE 字节流切成一个个 data 负载；跨分片的行会被拼接起来 */
export class SseParser {
  private buffer = '';

  feed(chunk: string): string[] {
    this.buffer += chunk;
    const payloads: string[] = [];
    let index: number;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, '');
      this.buffer = this.buffer.slice(index + 1);
      if (line.startsWith('data:')) payloads.push(line.slice(5).trimStart());
    }
    return payloads;
  }
}

interface Accumulator {
  text: string;
  reasoning: string;
  usage: Usage;
  stopReason?: string;
  error?: string;
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const asString = (value: unknown): string => (typeof value === 'string' ? value : '');
const asNumber = (value: unknown): number | undefined => (typeof value === 'number' ? value : undefined);

function errorText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (isObject(value)) return asString(value.message) || JSON.stringify(value);
  return String(value);
}

function readUsage(usage: unknown, into: Usage): void {
  if (!isObject(usage)) return;
  const input = asNumber(usage.input_tokens) ?? asNumber(usage.prompt_tokens);
  const output = asNumber(usage.output_tokens) ?? asNumber(usage.completion_tokens);
  if (input !== undefined) into.inputTokens = input;
  if (output !== undefined) into.outputTokens = output;
  const credits = asNumber(usage.credits_used);
  if (credits !== undefined) into.credits = credits;
}

/** 把一个流式事件合并进累计结果 */
export function applyStreamEvent(protocol: Protocol, event: unknown, acc: Accumulator): void {
  if (!isObject(event)) return;
  if (event.error !== undefined) {
    acc.error = errorText(event.error);
    return;
  }
  if (protocol === 'claude') {
    switch (event.type) {
      case 'message_start':
        if (isObject(event.message)) readUsage(event.message.usage, acc.usage);
        break;
      case 'content_block_delta':
        if (isObject(event.delta)) {
          acc.text += asString(event.delta.text);
          acc.reasoning += asString(event.delta.thinking);
        }
        break;
      case 'message_delta':
        readUsage(event.usage, acc.usage);
        if (isObject(event.delta) && asString(event.delta.stop_reason)) acc.stopReason = asString(event.delta.stop_reason);
        break;
      default:
        break;
    }
    return;
  }
  readUsage(event.usage, acc.usage);
  const choice = Array.isArray(event.choices) ? event.choices[0] : undefined;
  if (!isObject(choice)) return;
  if (isObject(choice.delta)) {
    acc.text += asString(choice.delta.content);
    acc.reasoning += asString(choice.delta.reasoning_content);
  }
  if (asString(choice.finish_reason)) acc.stopReason = asString(choice.finish_reason);
}

/** 解析非流式响应 */
export function applyFullResponse(protocol: Protocol, data: unknown, acc: Accumulator): void {
  if (!isObject(data)) return;
  if (data.error !== undefined) {
    acc.error = errorText(data.error);
    return;
  }
  readUsage(data.usage, acc.usage);
  if (protocol === 'claude') {
    for (const block of Array.isArray(data.content) ? data.content : []) {
      if (!isObject(block)) continue;
      acc.text += asString(block.text);
      acc.reasoning += asString(block.thinking);
    }
    if (asString(data.stop_reason)) acc.stopReason = asString(data.stop_reason);
    return;
  }
  const choice = Array.isArray(data.choices) ? data.choices[0] : undefined;
  if (!isObject(choice)) return;
  if (isObject(choice.message)) {
    acc.text += asString(choice.message.content);
    acc.reasoning += asString(choice.message.reasoning_content);
  }
  if (asString(choice.finish_reason)) acc.stopReason = asString(choice.finish_reason);
}

/** 从错误响应里取出可读的原因 */
function describeHttpError(status: number, body: string): string {
  let detail = body.trim();
  try {
    const parsed: unknown = JSON.parse(body);
    if (isObject(parsed)) {
      if (parsed.error !== undefined) detail = errorText(parsed.error);
      else if (asString(parsed.message)) detail = asString(parsed.message);
    }
  } catch {
    // 不是 JSON（例如 CloudFront、ALB 返回的 HTML 错误页）：只取开头一段文字
    detail = detail.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
  }
  return `HTTP ${status}${detail ? `：${detail}` : ''}`;
}

export interface SendChatOptions {
  /** 统一出口地址，不带末尾斜杠 */
  baseUrl: string;
  apiKey: string;
  request: ChatRequest;
  signal?: AbortSignal;
  /** 流式输出期间，每收到一批内容调用一次 */
  onProgress?: (partial: { text: string; reasoning: string }) => void;
}

/** 发送一次对话请求；任何失败都体现在返回值里，不抛出异常 */
export async function sendChat(options: SendChatOptions): Promise<ChatResult> {
  const { baseUrl, apiKey, request, signal, onProgress } = options;
  const { path, body } = buildChatRequest(request);
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const acc: Accumulator = { text: '', reasoning: '', usage: {} };
  let raw = '';
  let status = 0;
  let headersMs: number | undefined;
  let firstByteMs: number | undefined;

  const finish = (extra: Partial<ChatResult> = {}): ChatResult => ({
    status,
    ok: status >= 200 && status < 300 && !acc.error && !extra.error,
    headersMs,
    firstByteMs,
    totalMs: elapsed(),
    text: acc.text,
    reasoning: acc.reasoning,
    usage: acc.usage,
    stopReason: acc.stopReason,
    error: acc.error,
    raw,
    ...extra,
  });

  try {
    const response = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    status = response.status;
    headersMs = elapsed();

    const streaming = response.ok && request.stream && (response.headers.get('content-type') ?? '').includes('event-stream');
    const reader = response.body?.getReader();
    const decoder = new TextDecoder();
    const parser = new SseParser();
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        firstByteMs ??= elapsed();
        const chunk = decoder.decode(value, { stream: true });
        if (raw.length < RAW_LIMIT) raw += chunk.slice(0, RAW_LIMIT - raw.length);
        if (!streaming) continue;
        let changed = false;
        for (const payload of parser.feed(chunk)) {
          if (!payload || payload === '[DONE]') continue;
          try {
            applyStreamEvent(request.protocol, JSON.parse(payload), acc);
            changed = true;
          } catch {
            // 不是 JSON 的 data 行（心跳等）忽略
          }
        }
        if (changed) onProgress?.({ text: acc.text, reasoning: acc.reasoning });
      }
    }

    if (!response.ok) return finish({ error: describeHttpError(status, raw) });
    if (!streaming) {
      try {
        applyFullResponse(request.protocol, JSON.parse(raw), acc);
      } catch {
        return finish({ error: '响应不是合法的 JSON' });
      }
    }
    if (!acc.error && !acc.text && !acc.reasoning) return finish({ error: '请求成功，但响应里没有文本内容' });
    return finish();
  } catch (err) {
    if (signal?.aborted) return finish({ aborted: true });
    const reason = err instanceof Error ? err.message : String(err);
    return finish({
      error:
        status === 0
          ? `请求没有到达统一出口：${reason}。可能是网络不通，或请求被浏览器拦截。`
          : `响应在传输过程中中断：${reason}`,
    });
  }
}

/** 读取出口提供的模型列表（OpenAI 格式的 /v1/models） */
export async function listModels(baseUrl: string, apiKey: string, signal?: AbortSignal): Promise<string[]> {
  const response = await fetch(`${baseUrl}/v1/models`, { headers: { Authorization: `Bearer ${apiKey}` }, signal });
  const body = await response.text();
  if (!response.ok) throw new Error(describeHttpError(response.status, body));
  const parsed: unknown = JSON.parse(body);
  const items = isObject(parsed) && Array.isArray(parsed.data) ? parsed.data : [];
  return items.map((item) => (isObject(item) ? asString(item.id) : '')).filter(Boolean);
}

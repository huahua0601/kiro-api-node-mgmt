import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';

/** 带 HTTP 状态码的业务错误，消息直接展示给管理员 */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    /** 临时性故障，稍后重试可能成功 */
    public readonly retryable = false,
  ) {
    super(message);
  }
}

export const badRequest = (message: string, code = 'BAD_REQUEST') => new ApiError(400, code, message);
export const notFound = (message: string, code = 'NOT_FOUND') => new ApiError(404, code, message);
export const conflict = (message: string, code = 'CONFLICT') => new ApiError(409, code, message);

export function json(status: number, body: unknown): APIGatewayProxyStructuredResultV2 {
  return {
    statusCode: status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    body: JSON.stringify(body),
  };
}

export function errorResponse(error: unknown): APIGatewayProxyStructuredResultV2 {
  if (error instanceof ApiError) {
    return json(error.status, { error: { code: error.code, message: error.message } });
  }
  const err = error as { name?: string; message?: string };
  console.error('Unhandled error', error);
  return json(500, {
    error: { code: err?.name ?? 'INTERNAL', message: `内部错误：${err?.message ?? String(error)}` },
  });
}

export function parseBody<T>(event: APIGatewayProxyEventV2): T {
  if (!event.body) return {} as T;
  const raw = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object') throw new Error('not an object');
    return parsed as T;
  } catch {
    throw badRequest('请求体不是合法的 JSON 对象');
  }
}

export interface RouteContext {
  event: APIGatewayProxyEventV2;
  params: Record<string, string>;
  query: Record<string, string | undefined>;
  /** 操作人（Cognito 邮箱或用户名） */
  actor: string;
}

type Handler = (ctx: RouteContext) => Promise<unknown>;

interface Route {
  method: string;
  pattern: RegExp;
  keys: string[];
  handler: Handler;
}

/** 极简路由：路径形如 /admin/nodes/{nodeId} */
export class Router {
  private readonly routes: Route[] = [];

  constructor(private readonly prefix: string) {}

  add(method: string, path: string, handler: Handler): this {
    const keys: string[] = [];
    const pattern = path.replace(/\{(\w+)\}/g, (_, key: string) => {
      keys.push(key);
      return '([^/]+)';
    });
    this.routes.push({ method, pattern: new RegExp(`^${this.prefix}${pattern}/?$`), keys, handler });
    return this;
  }

  async handle(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> {
    const method = event.requestContext.http.method.toUpperCase();
    const path = event.rawPath;
    try {
      for (const route of this.routes) {
        if (route.method !== method) continue;
        const match = route.pattern.exec(path);
        if (!match) continue;
        const params: Record<string, string> = {};
        route.keys.forEach((key, index) => {
          params[key] = decodeURIComponent(match[index + 1]!);
        });
        const claims = (event.requestContext as unknown as { authorizer?: { jwt?: { claims?: Record<string, unknown> } } })
          .authorizer?.jwt?.claims;
        const actor = String(claims?.email ?? claims?.['cognito:username'] ?? claims?.username ?? 'unknown');
        const result = await route.handler({
          event,
          params,
          query: event.queryStringParameters ?? {},
          actor,
        });
        return json(200, result ?? { ok: true });
      }
      throw notFound(`没有这个接口：${method} ${path}`);
    } catch (error) {
      return errorResponse(error);
    }
  }
}

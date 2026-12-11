import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import type { SyncRequest } from '@kiro-mgmt/shared';
import { env } from './lib/env';
import { ApiError, errorResponse, json, notFound, parseBody } from './lib/http';
import { handleSync } from './lib/sync';

interface IamAuthorizerContext {
  iam?: { userArn?: string };
}

/**
 * 节点代理接口（/agent/*）。API Gateway 用 IAM（SigV4）认证，
 * 调用方必须是节点实例角色；实例 ID 取自角色会话名，节点无法冒充其他节点。
 */
function callerNodeId(event: APIGatewayProxyEventV2): string {
  const context = (event.requestContext as unknown as { authorizer?: IamAuthorizerContext }).authorizer;
  const arn = context?.iam?.userArn ?? '';
  const match = /^arn:aws[a-z-]*:sts::\d+:assumed-role\/([^/]+)\/(i-[0-9a-f]+)$/.exec(arn);
  if (!match || match[1] !== env.nodeRoleName) {
    throw new ApiError(403, 'FORBIDDEN', '调用方不是受管节点');
  }
  return match[2]!;
}

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> {
  try {
    const nodeId = callerNodeId(event);
    const method = event.requestContext.http.method.toUpperCase();
    if (method === 'POST' && /\/agent\/sync\/?$/.test(event.rawPath)) {
      return json(200, await handleSync(nodeId, parseBody<SyncRequest>(event)));
    }
    throw notFound(`没有这个接口：${method} ${event.rawPath}`);
  } catch (error) {
    return errorResponse(error);
  }
}

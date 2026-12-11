import { MutationCache, QueryClient } from '@tanstack/react-query';
import { toast } from '../lib/feedback';
import { errorMessage } from '../lib/format';
import { ApiError } from './client';

function isClientError(error: unknown): boolean {
  return error instanceof ApiError && error.status >= 400 && error.status < 500;
}

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        // 4xx 是确定性的失败，不重试；其余（网络、5xx）最多重试 2 次
        retry: (failureCount, error) => !isClientError(error) && failureCount < 2,
        refetchOnWindowFocus: true,
      },
      mutations: { retry: false },
    },
    mutationCache: new MutationCache({
      // 所有变更失败都在这里统一提示接口返回的 message；401 已由登录过期流程提示
      onError: (error) => {
        if (error instanceof ApiError && error.status === 401) return;
        toast().error(errorMessage(error));
      },
    }),
  });
}

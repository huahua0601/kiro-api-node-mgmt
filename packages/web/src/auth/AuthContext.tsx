import { useQueryClient } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { errorMessage } from '../lib/format';
import { currentSession, getAuth, signOut as cognitoSignOut, type SessionUser } from './cognito';

export type AuthState =
  | { status: 'loading' }
  | { status: 'signedOut' }
  | { status: 'signedIn'; user: SessionUser }
  /** 恢复会话时出错（例如刷新令牌时网络不通）；本地会话仍保留，可重试 */
  | { status: 'error'; message: string };

interface AuthContextValue {
  state: AuthState;
  /** 重新读取本地会话（必要时刷新令牌） */
  refresh: () => Promise<void>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [state, setState] = useState<AuthState>({ status: 'loading' });

  const refresh = useCallback(async () => {
    try {
      const session = await currentSession();
      setState(session ? { status: 'signedIn', user: session.user } : { status: 'signedOut' });
    } catch (err) {
      setState({ status: 'error', message: errorMessage(err) });
    }
  }, []);

  useEffect(() => {
    void refresh();
    // 本标签页与其他标签页的登录、退出都会触发事件
    return getAuth().listen((payload) => {
      if (payload.event === 'signedOut') {
        queryClient.clear();
        setState({ status: 'signedOut' });
      } else if (payload.event === 'signedIn') {
        void refresh();
      }
    });
  }, [refresh, queryClient]);

  const signOut = useCallback(async () => {
    try {
      await cognitoSignOut();
    } finally {
      queryClient.clear();
      setState({ status: 'signedOut' });
    }
  }, [queryClient]);

  const value = useMemo(() => ({ state, refresh, signOut }), [state, refresh, signOut]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error('useAuth 必须在 AuthProvider 内使用');
  return value;
}

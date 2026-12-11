import { QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp, Button, ConfigProvider as AntConfigProvider, Result, Spin, type ThemeConfig } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import dayjs from 'dayjs';
import 'dayjs/locale/zh-cn';
import relativeTime from 'dayjs/plugin/relativeTime';
import { StrictMode, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { configureApi } from './api/client';
import { createQueryClient } from './api/queryClient';
import { App } from './App';
import { AuthProvider } from './auth/AuthContext';
import { currentIdToken, expireSession, initAuth } from './auth/cognito';
import { ConfigProvider, loadConfig, type RuntimeConfig } from './config';
import { FeedbackBridge } from './lib/feedback';
import { errorMessage } from './lib/format';
import './styles.css';

dayjs.extend(relativeTime);
dayjs.locale('zh-cn');

const theme: ThemeConfig = {
  token: { colorPrimary: '#2563eb' },
  components: {
    Layout: { headerBg: '#ffffff', headerHeight: 56, headerPadding: '0 20px', bodyBg: '#f5f6f8', siderBg: '#ffffff' },
  },
};

const CONFIG_EXAMPLE = `{
  "apiUrl": "https://xxxx.execute-api.us-east-1.amazonaws.com",
  "region": "us-east-1",
  "userPoolId": "us-east-1_xxxx",
  "userPoolClientId": "xxxx",
  "entryUrl": "https://dxxxx.cloudfront.net"
}`;

/** antd 的语言、主题与全局提示容器 */
function Shell({ children }: { children: ReactNode }) {
  return (
    // 对话框里多是表单，点击遮罩不关闭，避免误触丢失输入
    <AntConfigProvider locale={zhCN} theme={theme} modal={{ mask: { closable: false } }}>
      <AntApp message={{ maxCount: 3 }}>
        <FeedbackBridge />
        {children}
      </AntApp>
    </AntConfigProvider>
  );
}

function ConfigErrorPage({ message }: { message: string }) {
  return (
    <div className="full-page">
      <Result
        status="error"
        title="无法加载运行时配置"
        subTitle={message}
        extra={
          <Button type="primary" onClick={() => window.location.reload()}>
            重新加载
          </Button>
        }
      >
        <p>管理台启动时会读取站点根目录下的 /config.json（由部署脚本写入），内容形如：</p>
        <pre className="json-view">{CONFIG_EXAMPLE}</pre>
      </Result>
    </div>
  );
}

const root = createRoot(document.getElementById('root')!);

async function bootstrap(): Promise<void> {
  root.render(
    <Shell>
      <div className="full-page">
        <Spin size="large" />
      </div>
    </Shell>,
  );

  let config: RuntimeConfig;
  try {
    config = await loadConfig();
    initAuth(config);
  } catch (err) {
    root.render(
      <Shell>
        <ConfigErrorPage message={errorMessage(err)} />
      </Shell>,
    );
    return;
  }

  configureApi({
    baseUrl: `${config.apiUrl}/admin`,
    // 每次请求前取一次会话，令牌临近过期时会先刷新
    getToken: currentIdToken,
    onUnauthorized: expireSession,
  });
  const queryClient = createQueryClient();

  root.render(
    <StrictMode>
      <Shell>
        <ConfigProvider value={config}>
          <QueryClientProvider client={queryClient}>
            <BrowserRouter>
              <AuthProvider>
                <App />
              </AuthProvider>
            </BrowserRouter>
          </QueryClientProvider>
        </ConfigProvider>
      </Shell>
    </StrictMode>,
  );
}

void bootstrap();

import { Button, Result, Spin } from 'antd';
import { Link, Navigate, Outlet, Route, Routes, useLocation } from 'react-router-dom';
import { useAuth } from './auth/AuthContext';
import { AppLayout } from './components/AppLayout';
import { AccountsPage } from './pages/AccountsPage';
import { EventsPage } from './pages/EventsPage';
import { ImagesPage } from './pages/ImagesPage';
import { LoginPage } from './pages/LoginPage';
import { NodeDetailPage } from './pages/NodeDetailPage';
import { NodesPage } from './pages/NodesPage';
import { OverviewPage } from './pages/OverviewPage';
import { PlaygroundPage } from './pages/PlaygroundPage';
import { SettingsPage } from './pages/SettingsPage';

/** 未登录时跳转到登录页，并记住原本要访问的地址 */
function RequireAuth() {
  const { state, refresh, signOut } = useAuth();
  const location = useLocation();

  if (state.status === 'loading') {
    return (
      <div className="full-page">
        <Spin size="large" />
      </div>
    );
  }
  if (state.status === 'error') {
    return (
      <div className="full-page">
        <Result
          status="warning"
          title="无法恢复登录状态"
          subTitle={state.message}
          extra={[
            <Button key="retry" type="primary" onClick={() => void refresh()}>
              重试
            </Button>,
            <Button key="signout" onClick={() => void signOut()}>
              重新登录
            </Button>,
          ]}
        />
      </div>
    );
  }
  if (state.status === 'signedOut') {
    return <Navigate to="/login" replace state={{ from: `${location.pathname}${location.search}` }} />;
  }
  return <Outlet />;
}

function NotFoundPage() {
  return (
    <Result
      status="404"
      title="页面不存在"
      subTitle="地址可能已经变更。"
      extra={
        <Link to="/">
          <Button type="primary">返回概览</Button>
        </Link>
      }
    />
  );
}

export function App() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route element={<RequireAuth />}>
        <Route element={<AppLayout />}>
          <Route index element={<OverviewPage />} />
          <Route path="nodes" element={<NodesPage />} />
          <Route path="nodes/:nodeId" element={<NodeDetailPage />} />
          <Route path="accounts" element={<AccountsPage />} />
          <Route path="images" element={<ImagesPage />} />
          <Route path="playground" element={<PlaygroundPage />} />
          <Route path="events" element={<EventsPage />} />
          <Route path="settings" element={<SettingsPage />} />
          <Route path="*" element={<NotFoundPage />} />
        </Route>
      </Route>
    </Routes>
  );
}

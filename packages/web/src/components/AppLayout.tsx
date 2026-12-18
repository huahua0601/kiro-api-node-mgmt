import {
  ApiOutlined,
  CloudServerOutlined,
  ContainerOutlined,
  DashboardOutlined,
  DownOutlined,
  HistoryOutlined,
  LockOutlined,
  LogoutOutlined,
  SafetyCertificateOutlined,
  SettingOutlined,
  TeamOutlined,
  UserOutlined,
} from '@ant-design/icons';
import { Button, Dropdown, Layout, Menu, type MenuProps } from 'antd';
import { useState } from 'react';
import { Link, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { PRODUCT_NAME } from '../auth/cognito';
import { ChangePasswordDialog } from './ChangePasswordDialog';
import { ErrorBoundary } from './ErrorBoundary';
import { MfaDialog } from './MfaDialog';

const MENU_ITEMS = [
  { key: '/', label: '概览', icon: <DashboardOutlined /> },
  { key: '/nodes', label: '节点', icon: <CloudServerOutlined /> },
  { key: '/accounts', label: '账号', icon: <TeamOutlined /> },
  { key: '/images', label: '镜像版本', icon: <ContainerOutlined /> },
  { key: '/playground', label: 'Playground', icon: <ApiOutlined /> },
  { key: '/events', label: '事件', icon: <HistoryOutlined /> },
  { key: '/settings', label: '设置', icon: <SettingOutlined /> },
];

/** 右上角账号菜单 */
const USER_MENU_ITEMS: MenuProps['items'] = [
  { key: 'password', label: '修改密码', icon: <LockOutlined /> },
  { key: 'mfa', label: '两步验证', icon: <SafetyCertificateOutlined /> },
  { type: 'divider' },
  { key: 'signOut', label: '退出登录', icon: <LogoutOutlined /> },
];

function selectedKey(pathname: string): string {
  const match = MENU_ITEMS.find((item) => item.key !== '/' && (pathname === item.key || pathname.startsWith(`${item.key}/`)));
  return match?.key ?? '/';
}

export function AppLayout() {
  const location = useLocation();
  const navigate = useNavigate();
  const { state, signOut } = useAuth();
  const [signingOut, setSigningOut] = useState(false);
  const [mfaOpen, setMfaOpen] = useState(false);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const email = state.status === 'signedIn' ? state.user.email : '';

  const handleSignOut = () => {
    setSigningOut(true);
    void signOut().finally(() => setSigningOut(false));
  };

  const onUserMenuClick: MenuProps['onClick'] = ({ key }) => {
    if (key === 'password') setPasswordOpen(true);
    else if (key === 'mfa') setMfaOpen(true);
    else if (key === 'signOut') handleSignOut();
  };

  return (
    <Layout className="app-layout">
      <Layout.Header className="app-header">
        <Link to="/" className="app-brand">
          <img src="/favicon.svg" alt="" width={28} height={28} />
          <span>{PRODUCT_NAME}</span>
        </Link>
        <Dropdown menu={{ items: USER_MENU_ITEMS, onClick: onUserMenuClick }} trigger={['click']} placement="bottomRight">
          <Button type="text" icon={<UserOutlined />} loading={signingOut} title={email} aria-label={`账号菜单：${email}`}>
            <span className="app-user">{email}</span>
            <DownOutlined className="app-user-caret" />
          </Button>
        </Dropdown>
        <ChangePasswordDialog open={passwordOpen} email={email} onClose={() => setPasswordOpen(false)} />
        <MfaDialog open={mfaOpen} email={email} onClose={() => setMfaOpen(false)} />
      </Layout.Header>
      <Layout>
        <Layout.Sider theme="light" width={184} breakpoint="lg" collapsedWidth={0} className="app-sider">
          <Menu
            mode="inline"
            selectedKeys={[selectedKey(location.pathname)]}
            items={MENU_ITEMS}
            onClick={({ key }) => navigate(key)}
            style={{ borderInlineEnd: 0 }}
          />
        </Layout.Sider>
        <Layout.Content className="app-content">
          {/* 切换页面时重置，出错的页面不影响其他页面 */}
          <ErrorBoundary key={location.pathname}>
            <Outlet />
          </ErrorBoundary>
        </Layout.Content>
      </Layout>
    </Layout>
  );
}

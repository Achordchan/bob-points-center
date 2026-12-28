import { useMemo, useState } from 'react';
import {
  AuditOutlined,
  BellOutlined,
  CalendarOutlined,
  DashboardOutlined,
  GiftOutlined,
  KeyOutlined,
  LinkOutlined,
  LogoutOutlined,
  MenuOutlined,
  MessageOutlined,
  SafetyOutlined,
  SettingOutlined,
  ShoppingOutlined,
  TrophyOutlined,
  UserOutlined,
} from '@ant-design/icons';
import { Button, Drawer, Dropdown, Grid, Layout, Menu, Typography } from 'antd';
import { canAccessNav } from '../permissions.js';

const { Header, Sider, Content } = Layout;
const { useBreakpoint } = Grid;

export const navGroups = [
  { key: 'workspace', label: '工作台' },
  { key: 'mall', label: '商城交易' },
  { key: 'incentives', label: '激励与活动' },
  { key: 'ops', label: '用户与运营' },
  { key: 'system', label: '系统与安全' },
];

export const navItems = [
  { key: 'dashboard', group: 'workspace', icon: <DashboardOutlined />, label: '概览' },
  { key: 'commerce', group: 'mall', icon: <ShoppingOutlined />, label: '商品管理' },
  { key: 'orders', group: 'mall', icon: <AuditOutlined />, label: '订单与核销' },
  { key: 'cdks', group: 'mall', icon: <KeyOutlined />, label: 'CDK 兑换码' },
  { key: 'attendance', group: 'incentives', icon: <CalendarOutlined />, label: '考勤激励' },
  { key: 'activities', group: 'incentives', icon: <GiftOutlined />, label: '互动活动' },
  { key: 'gala', group: 'incentives', icon: <TrophyOutlined />, label: '年会管理' },
  { key: 'users', group: 'ops', icon: <UserOutlined />, label: '用户与账户' },
  { key: 'content', group: 'ops', icon: <BellOutlined />, label: '内容与反馈' },
  { key: 'messages', group: 'ops', icon: <MessageOutlined />, label: '通知模板' },
  { key: 'integrations', group: 'system', icon: <LinkOutlined />, label: '系统与资源' },
  { key: 'audit', group: 'system', icon: <SafetyOutlined />, label: '审计与权限' },
];

function buildMenuItems(visibleItems, isCollapsed) {
  if (isCollapsed) {
    return visibleItems.map(({ key, icon, label }) => ({ key, icon, label }));
  }
  return navGroups
    .map((group) => {
      const children = visibleItems
        .filter((item) => item.group === group.key)
        .map(({ key, icon, label }) => ({ key, icon, label }));
      if (!children.length) return null;
      return {
        type: 'group',
        key: `group:${group.key}`,
        label: group.label,
        children,
      };
    })
    .filter(Boolean);
}

function DevBanner({ env }) {
  if (!env || env === 'production') return null;
  return (
    <div style={{ position: 'fixed', top: 0, left: 0, right: 0, zIndex: 900, background: '#ff4d4f', color: '#fff', textAlign: 'center', padding: '4px 0', fontSize: 13, fontWeight: 600, letterSpacing: 1, height: 28 }}>
      ⚠ 开发环境（{env}） — 操作不影响生产数据
    </div>
  );
}

export default function AppShell({ activeKey, onChange, user, dingtalk, canEditDingtalk = false, onOpenDingtalk, onLogout, children }) {
  const [collapsed, setCollapsed] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const screens = useBreakpoint();
  const isMobile = screens.md === false;
  const visibleNavItems = useMemo(() => navItems.filter((item) => canAccessNav(user, item.key)), [user]);
  const desktopMenuItems = useMemo(() => buildMenuItems(visibleNavItems, collapsed), [visibleNavItems, collapsed]);
  const mobileMenuItems = useMemo(() => buildMenuItems(visibleNavItems, false), [visibleNavItems]);
  const selected = useMemo(() => navItems.find((item) => item.key === activeKey), [activeKey]);
  const connected = dingtalk?.connected === true;
  const org = dingtalk?.data?.organizationName || dingtalk?.data?.corpId || '未连接';
  const selectNav = (key) => {
    onChange(key);
    setMobileMenuOpen(false);
  };

  return (
    <>
      <DevBanner env={user?.env} />
      <Layout className="admin-shell" style={user?.env && user.env !== 'production' ? { marginTop: 28, minHeight: 'calc(100vh - 28px)' } : undefined}>
        {!isMobile && <Sider collapsible collapsed={collapsed} onCollapse={setCollapsed} width={232} className="admin-sider">
          <div className="brand">
            {!collapsed && <b>BOB币发行管理</b>}
          </div>
          <Menu theme="dark" mode="inline" selectedKeys={[activeKey]} items={desktopMenuItems} onClick={({ key }) => selectNav(key)} />
        </Sider>}
        <Drawer
          title="BOB币发行管理"
          placement="left"
          open={mobileMenuOpen}
          onClose={() => setMobileMenuOpen(false)}
          width={286}
          className="mobile-nav-drawer"
        >
          <Menu mode="inline" selectedKeys={[activeKey]} items={mobileMenuItems} onClick={({ key }) => selectNav(key)} />
        </Drawer>
        <Layout>
          <Header className="topbar">
            <div className="topbar-title-row">
              {isMobile && <Button icon={<MenuOutlined />} onClick={() => setMobileMenuOpen(true)} aria-label="打开导航" />}
              <Typography.Title level={4} className="page-title">{activeKey === 'myOperations' ? (user?.isSuperAdmin ? '管理员操作记录' : '我的操作记录') : selected?.label || '概览'}</Typography.Title>
            </div>
            <div className="topbar-actions">
              <Button className={`dingtalk-pill ${connected ? 'is-connected' : 'is-disconnected'}`} disabled={!canEditDingtalk} onClick={onOpenDingtalk}>
                <span className="status-dot" aria-hidden="true" />
                <span>钉钉：{connected ? org : '未连接'}</span>
              </Button>
              <Dropdown menu={{ items: [{ key: 'my-operations', label: user?.isSuperAdmin ? '管理员操作记录' : '我的操作记录', onClick: () => onChange('myOperations') }, { type: 'divider' }, { key: 'logout', icon: <LogoutOutlined />, label: '退出登录', onClick: onLogout }] }}>
                <Button icon={<SettingOutlined />}>{user?.name || '管理员'}</Button>
              </Dropdown>
            </div>
          </Header>
          <Content className="content-wrap">{children}</Content>
        </Layout>
      </Layout>
    </>
  );
}

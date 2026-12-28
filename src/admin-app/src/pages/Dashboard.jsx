import { useEffect, useState } from 'react';
import { Alert, Button, Card, Col, Row, Space, Statistic, Tag, Typography } from 'antd';
import {
  AuditOutlined,
  CalendarOutlined,
  GiftOutlined,
  KeyOutlined,
  LinkOutlined,
  MessageOutlined,
  ReloadOutlined,
  ShoppingOutlined,
  TrophyOutlined,
  UserOutlined,
} from '@ant-design/icons';
import { api } from '../api.js';
import { canAccessNav, hasPermission } from '../permissions.js';

function metricValue(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function statProps(value, suffix) {
  const n = metricValue(value);
  return n === null ? { value: '-' } : { value: n, ...(suffix ? { suffix } : {}) };
}

function formatUptime(seconds) {
  const total = Number(seconds || 0);
  if (!Number.isFinite(total) || total <= 0) return '-';
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  return `${days} 天 ${hours} 小时 ${minutes} 分钟`;
}

function formatMemory(info) {
  const totalMb = Number(info?.memoryTotalMb || 0);
  const availMb = Number(info?.memoryAvailableMb ?? info?.memoryFreeMb ?? 0);
  if (!totalMb) return '-';
  const usedGb = Math.max(0, totalMb - availMb) / 1024;
  const totalGb = totalMb / 1024;
  return `${usedGb.toFixed(1)} / ${totalGb.toFixed(1)} GB`;
}

function formatProcessMemory(info) {
  const mb = Number(info?.processMemoryMb || 0);
  if (!Number.isFinite(mb) || mb <= 0) return '-';
  return `${mb} MB`;
}

function formatCpu(info) {
  const cores = Number(info?.cpuCores || 0);
  const model = String(info?.cpu || '').trim();
  if (model && cores) return `${model} × ${cores}`;
  if (cores) return `${cores} 核`;
  return model || '-';
}

export default function Dashboard({ dingtalk, reloadDingtalk, onOpenDingtalk, onNavigate, me }) {
  const [summary, setSummary] = useState(null);
  const [systemInfo, setSystemInfo] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [loading, setLoading] = useState(false);

  const load = async ({ refreshDingtalk = false } = {}) => {
    setLoading(true);
    setLoadError('');
    try {
      const tasks = [
        api('/admin/dashboard/summary'),
        api('/admin/system/info').catch(() => ({ data: null })),
      ];
      if (refreshDingtalk && typeof reloadDingtalk === 'function') {
        tasks.push(Promise.resolve(reloadDingtalk()).catch(() => null));
      }
      const [summaryData, infoData] = await Promise.all(tasks);
      setSummary(summaryData.data || {});
      setSystemInfo(infoData.data || null);
    } catch (err) {
      setSummary(null);
      setLoadError(err?.message || '概览数据加载失败');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, []);

  const connected = dingtalk?.connected === true;
  const canEditDingtalk = hasPermission(me, 'integrations:edit');
  const showCdkMetric = me?.isSuperAdmin === true;

  const mallOpen = typeof summary?.mallOpen === 'boolean' ? summary.mallOpen : null;
  const pendingOrders = metricValue(summary?.pendingOrders);
  const pendingFeedback = metricValue(summary?.pendingFeedback);
  const pendingLateOffsets = metricValue(summary?.pendingLateOffsets);
  const succeededLateOffsets = metricValue(summary?.succeededLateOffsets);
  const soldOutProducts = metricValue(summary?.soldOutProducts);
  const lowStockProducts = metricValue(summary?.lowStockProducts);
  const activeProducts = metricValue(summary?.activeProducts);
  const fulfilledOrders = metricValue(summary?.fulfilledOrders);
  const unusedCdks = metricValue(summary?.unusedCdks);
  const activeRedPackets = metricValue(summary?.activeRedPackets) ?? 0;
  const activeAuctions = metricValue(summary?.activeAuctions) ?? 0;
  const liveGalaEvents = metricValue(summary?.liveGalaEvents) ?? 0;

  const actionCards = [];
  if (canAccessNav(me, 'orders')) {
    actionCards.push({
      key: 'pendingOrders',
      title: '待核销订单',
      value: pendingOrders,
      suffix: '单',
      icon: <AuditOutlined />,
      valueColor: pendingOrders !== null && pendingOrders > 0 ? '#d97706' : undefined,
      onClick: () => onNavigate?.('orders', { tab: 'pending' }),
    });
  }
  if (canAccessNav(me, 'content')) {
    actionCards.push({
      key: 'pendingFeedback',
      title: '待处理反馈',
      value: pendingFeedback,
      suffix: '条',
      icon: <MessageOutlined />,
      valueColor: pendingFeedback !== null && pendingFeedback > 0 ? '#d97706' : undefined,
      onClick: () => onNavigate?.('content', { tab: 'feedback' }),
    });
  }
  if (canAccessNav(me, 'attendance')) {
    const hasPendingLate = pendingLateOffsets !== null && pendingLateOffsets > 0;
    actionCards.push({
      key: 'lateOffsets',
      title: hasPendingLate ? '处理中迟到抵扣' : '累计迟到抵扣',
      value: hasPendingLate ? pendingLateOffsets : succeededLateOffsets,
      suffix: '次',
      icon: <CalendarOutlined />,
      valueColor: hasPendingLate ? '#d97706' : undefined,
      onClick: () => onNavigate?.('attendance', { tab: 'lateOffset' }),
    });
  }
  if (canAccessNav(me, 'commerce')) {
    const hasSoldOut = soldOutProducts !== null && soldOutProducts > 0;
    const hasLowStock = lowStockProducts !== null && lowStockProducts > 0;
    actionCards.push({
      key: 'productsAlert',
      title: hasSoldOut ? '上架已售罄' : (hasLowStock ? '低库存商品' : '上架商品'),
      value: hasSoldOut ? soldOutProducts : (hasLowStock ? lowStockProducts : activeProducts),
      suffix: '件',
      icon: <ShoppingOutlined />,
      valueColor: hasSoldOut ? '#dc2626' : (hasLowStock ? '#d97706' : undefined),
      onClick: () => onNavigate?.('commerce'),
    });
  }

  const actionColSpan = actionCards.length === 1 ? 24 : actionCards.length === 2 ? 12 : actionCards.length === 3 ? 8 : 6;

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <div className="dashboard-status-bar">
        <Space size={8} wrap>
          <Tag
            color={mallOpen === true ? 'green' : mallOpen === false ? 'default' : 'warning'}
            className={canAccessNav(me, 'commerce') ? 'dashboard-clickable-tag' : undefined}
            onClick={() => canAccessNav(me, 'commerce') && onNavigate?.('commerce')}
          >
            {mallOpen === true ? '商城营业中' : mallOpen === false ? '商城已关闭' : '商城状态待同步'}
          </Tag>
          <Tag
            color={connected ? 'blue' : 'warning'}
            icon={<LinkOutlined />}
            className={canEditDingtalk ? 'dashboard-clickable-tag' : undefined}
            onClick={() => canEditDingtalk && onOpenDingtalk?.()}
          >
            {connected ? `钉钉已连接` : '钉钉未连接'}
          </Tag>
          {activeRedPackets > 0 && canAccessNav(me, 'activities') && (
            <Tag color="red" icon={<GiftOutlined />} className="dashboard-clickable-tag" onClick={() => onNavigate?.('activities')}>
              红包进行中 ({activeRedPackets})
            </Tag>
          )}
          {activeAuctions > 0 && canAccessNav(me, 'activities') && (
            <Tag color="gold" icon={<GiftOutlined />} className="dashboard-clickable-tag" onClick={() => onNavigate?.('activities')}>
              竞拍进行中 ({activeAuctions})
            </Tag>
          )}
          {liveGalaEvents > 0 && canAccessNav(me, 'gala') && (
            <Tag color="purple" icon={<TrophyOutlined />} className="dashboard-clickable-tag" onClick={() => onNavigate?.('gala')}>
              年会进行中 ({liveGalaEvents})
            </Tag>
          )}
        </Space>
        <Button icon={<ReloadOutlined />} loading={loading} onClick={() => load({ refreshDingtalk: true })}>刷新</Button>
      </div>
      {loadError && <Alert type="error" showIcon message={`概览数据加载失败：${loadError}`} />}

      {actionCards.length > 0 && (
        <Row gutter={[16, 16]}>
          {actionCards.map((item) => (
            <Col xs={24} sm={12} lg={actionColSpan} key={item.key}>
              <Card loading={loading} hoverable className="dashboard-link-card" onClick={item.onClick}>
                <Statistic
                  title={<Typography.Link>{item.title}</Typography.Link>}
                  {...statProps(item.value, item.suffix)}
                  prefix={item.icon}
                  valueStyle={item.valueColor ? { color: item.valueColor } : undefined}
                />
              </Card>
            </Col>
          ))}
        </Row>
      )}

      <Row gutter={[16, 16]}>
        <Col xs={24} lg={10} className="dashboard-main-col">
          <Card className="dashboard-equal-card" title="今日动态" loading={loading}>
            <Row gutter={[16, 20]}>
              <Col xs={12}>
                <Statistic
                  title="打卡奖励"
                  {...statProps(summary?.todayAttendanceRewarded, '人')}
                />
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  发放 {metricValue(summary?.todayAttendanceAmount) ?? '-'} BOB
                </Typography.Text>
              </Col>
              <Col xs={12}>
                <Statistic title="迟到抵扣" {...statProps(summary?.todayLateOffsets, '次')} />
              </Col>
              <Col xs={12}>
                <Statistic title="新增订单" {...statProps(summary?.todayOrders, '单')} />
              </Col>
              <Col xs={12}>
                <Statistic title="完成核销" {...statProps(summary?.todayFulfilled, '单')} />
              </Col>
            </Row>
          </Card>
        </Col>

        <Col xs={24} lg={14} className="dashboard-main-col">
          <Card className="dashboard-equal-card" title="平台存量" loading={loading}>
            <Row gutter={[16, 20]}>
              <Col xs={12} sm={8}>
                <Statistic
                  title={canAccessNav(me, 'users') ? <Typography.Link onClick={() => onNavigate?.('users')}>用户数</Typography.Link> : '用户数'}
                  {...statProps(summary?.users, '人')}
                  prefix={<UserOutlined />}
                />
              </Col>
              <Col xs={12} sm={8}>
                <Statistic title="总余额" {...statProps(summary?.balanceTotal, 'BOB')} />
              </Col>
              <Col xs={12} sm={8}>
                <Statistic
                  title={canAccessNav(me, 'commerce') ? <Typography.Link onClick={() => onNavigate?.('commerce')}>上架商品</Typography.Link> : '上架商品'}
                  {...statProps(activeProducts, '件')}
                />
              </Col>
              <Col xs={12} sm={8}>
                <Statistic title="已核销订单" {...statProps(fulfilledOrders, '单')} />
              </Col>
              <Col xs={12} sm={8}>
                <Statistic title="公益助力" {...statProps(summary?.charityTotal, 'BOB')} />
              </Col>
              {showCdkMetric && (
                <Col xs={12} sm={8}>
                  <Statistic
                    title={<Typography.Link onClick={() => onNavigate?.('cdks')}>未兑换 CDK</Typography.Link>}
                    {...statProps(unusedCdks)}
                    prefix={<KeyOutlined />}
                  />
                </Col>
              )}
            </Row>
          </Card>
        </Col>
      </Row>

      <Card title="系统信息" loading={loading && !systemInfo}>
        <div className="system-info-grid">
          <div><Typography.Text type="secondary">版本号</Typography.Text><b>{systemInfo?.version ? `v${systemInfo.version}` : '-'}</b></div>
          <div><Typography.Text type="secondary">运行环境</Typography.Text><b>{systemInfo?.environment || '-'}</b></div>
          <div><Typography.Text type="secondary">访问域名</Typography.Text><b>{systemInfo?.host || '-'}</b></div>
          <div><Typography.Text type="secondary">公网 IP</Typography.Text><b>{systemInfo?.ip || '-'}</b></div>
          <div><Typography.Text type="secondary">数据库</Typography.Text><b>{systemInfo?.database || '-'}</b></div>
          <div><Typography.Text type="secondary">Node 运行时</Typography.Text><b>{systemInfo?.node || '-'}</b></div>
          <div><Typography.Text type="secondary">进程内存</Typography.Text><b>{formatProcessMemory(systemInfo)}</b></div>
          <div><Typography.Text type="secondary">系统内存</Typography.Text><b>{formatMemory(systemInfo)}</b></div>
          <div><Typography.Text type="secondary">CPU</Typography.Text><b title={formatCpu(systemInfo)}>{formatCpu(systemInfo)}</b></div>
          <div><Typography.Text type="secondary">系统 / 架构</Typography.Text><b>{systemInfo?.platform ? `${systemInfo.platform} (${systemInfo.arch || '-'})` : '-'}</b></div>
          <div><Typography.Text type="secondary">运行时长</Typography.Text><b>{formatUptime(systemInfo?.uptimeSeconds)}</b></div>
          <div><Typography.Text type="secondary">时区</Typography.Text><b>{systemInfo?.timezone || '-'}</b></div>
        </div>
      </Card>
    </Space>
  );
}

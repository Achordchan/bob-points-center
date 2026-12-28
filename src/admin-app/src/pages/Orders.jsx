import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  App,
  Badge,
  Button,
  Card,
  Descriptions,
  Drawer,
  Empty,
  Image,
  Input,
  Modal,
  Select,
  Space,
  Spin,
  Table,
  Tabs,
  Tag,
  Typography,
} from 'antd';
import {
  CheckCircleFilled,
  CloseCircleFilled,
  DownloadOutlined,
  ExclamationCircleFilled,
  GiftOutlined,
  QrcodeOutlined,
} from '@ant-design/icons';
import { api, qs } from '../api.js';
import { amountText, downloadText, formatTs, localTablePagination, orderAmount } from '../utils.js';
import RedeemScanner from '../components/RedeemScanner.jsx';
import { hasPermission } from '../permissions.js';
import { resolveTabKey } from '../utils/navHash.js';

const CLEAR_HISTORY_CONFIRM = 'CLEAR_REDEEM_HISTORY';

// 竞拍订单：管理端可见性服务会剥离 redeem_source，用单号前缀判断（CDK 单号会脱敏，竞拍单号原样保留）
function isAuctionOrder(row) {
  return String(row?.exchange_id || '').startsWith('AUCTION_');
}

function verifierText(row) {
  const name = String(row?.fulfilled_name || '').trim();
  const userid = String(row?.fulfilled_by || '').trim();
  if (name && userid && name !== userid) return `${name} (${userid})`;
  return name || userid || '-';
}

function decodeBase64UrlToText(encoded) {
  const input = String(encoded || '').trim().replace(/-/g, '+').replace(/_/g, '/');
  if (!input) return '';
  const padded = input.padEnd(input.length + ((4 - (input.length % 4)) % 4), '=');
  const bin = atob(padded);
  const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
  return new TextDecoder('utf-8').decode(bytes);
}

function parseEncodedPayload(encoded) {
  try {
    const data = JSON.parse(decodeBase64UrlToText(encoded));
    const payload = data?.payload;
    if (!payload || typeof payload !== 'object') return null;
    return payload;
  } catch {
    return null;
  }
}

function playSuccessChime() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    [880, 1174.66].forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + idx * 0.08);
      gain.gain.setValueAtTime(0.08, now + idx * 0.08);
      gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.08 + 0.16);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.08);
      osc.stop(now + idx * 0.08 + 0.17);
    });
    window.setTimeout(() => ctx.close?.().catch(() => null), 450);
  } catch {
    // 浏览器限制自动播放时静默跳过。
  }
}

function csvCell(value) {
  let text = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

function normalizedProductName(row) {
  return String(row?.product_name || '未命名商品').trim() || '未命名商品';
}

function ProductCell({ row }) {
  const thumb = String(row?.product_image_url || '').trim();
  return (
    <div className="order-product-cell">
      {thumb
        ? <Image src={thumb} width={38} height={38} className="order-product-thumb" />
        : <div className="order-product-thumb-fallback"><GiftOutlined /></div>}
      <div className="order-product-meta">
        <Space size={6} wrap>
          <Typography.Text strong>{row?.product_name || '-'}</Typography.Text>
          {isAuctionOrder(row) && <Tag color="gold">竞拍</Tag>}
        </Space>
      </div>
    </div>
  );
}

function PersonCell({ name, userid }) {
  const displayName = String(name || '').trim();
  const uid = String(userid || '').trim();
  if (!displayName) return <Typography.Text className="order-cell-mono">{uid || '-'}</Typography.Text>;
  return (
    <div className="order-person-cell">
      <Typography.Text strong>{displayName}</Typography.Text>
      {uid && uid !== displayName && <Typography.Text type="secondary" className="order-cell-mono">{uid}</Typography.Text>}
    </div>
  );
}

function RedeemCenter({ onRedeemed, active }) {
  const { message } = App.useApp();
  const [encoded, setEncoded] = useState('');
  const [redeeming, setRedeeming] = useState(false);
  const redeemingRef = useRef(false);
  const [previewing, setPreviewing] = useState(false);
  const [preview, setPreview] = useState(null);
  const [previewError, setPreviewError] = useState('');
  const [sessionLogs, setSessionLogs] = useState([]);
  const payload = useMemo(() => parseEncodedPayload(encoded), [encoded]);
  const trimmedEncoded = encoded.trim();

  useEffect(() => {
    let cancelled = false;
    setPreview(null);
    setPreviewError('');
    setPreviewing(false);
    if (!trimmedEncoded) return undefined;
    if (!payload?.exchange_id) {
      setPreviewError('二维码内容无效，请重新扫码');
      return undefined;
    }

    setPreviewing(true);
    api(`/admin/orders/${encodeURIComponent(payload.exchange_id)}`)
      .then((result) => {
        if (!cancelled) setPreview(result.data || null);
      })
      .catch((err) => {
        if (!cancelled) setPreviewError(err.message || '订单信息读取失败，请重新扫码');
      })
      .finally(() => {
        if (!cancelled) setPreviewing(false);
      });
    return () => { cancelled = true; };
  }, [payload?.exchange_id, trimmedEncoded]);

  const resetScan = (force = false) => {
    if (!force && redeemingRef.current) return;
    setEncoded('');
    setPreview(null);
    setPreviewError('');
    setPreviewing(false);
  };

  const doRedeem = async () => {
    if (redeemingRef.current) return false;
    if (!trimmedEncoded) {
      message.warning('请先扫码识别订单');
      return false;
    }
    if (!payload) {
      message.error('二维码内容无效，请重新扫码');
      return false;
    }
    if (previewing || !preview?.order) {
      message.warning('请等待订单核验完成');
      return false;
    }
    if (preview?.order?.fulfilled_at) {
      message.warning('该订单已核销，不能重复操作');
      return false;
    }

    redeemingRef.current = true;
    setRedeeming(true);
    try {
      const result = await api('/admin/redeem/confirm', { method: 'POST', body: { encoded: trimmedEncoded } });
      playSuccessChime();
      const targetOrder = preview?.order || {};
      const entry = {
        key: `${targetOrder.exchange_id || payload.exchange_id || Date.now()}_${Date.now()}`,
        at: Math.floor(Date.now() / 1000),
        exchange_id: targetOrder.exchange_id || result.exchange_id || payload.exchange_id || '-',
        name: targetOrder.name || '',
        userid: targetOrder.userid || result.userid || payload.userid || '-',
        product_name: targetOrder.product_name || payload.product_name || '-',
        product_image_url: targetOrder.product_image_url || '',
        amount: orderAmount(targetOrder.product_name ? targetOrder : payload),
        balance: result.balance,
      };
      setSessionLogs((prev) => [entry, ...prev].slice(0, 30));
      message.success(`已核销：${entry.name || entry.userid} · ${entry.product_name}`);
      resetScan(true);
      onRedeemed?.();
      return true;
    } catch (err) {
      message.error(err.message || '核销失败');
      return false;
    } finally {
      redeemingRef.current = false;
      setRedeeming(false);
    }
  };

  const order = preview?.order || null;
  const isFulfilled = Boolean(order?.fulfilled_at);
  const confirmDisabled = !payload || !order || isFulfilled || previewing || Boolean(previewError) || redeeming;

  return (
    <div className="redeem-workbench-grid">
      <div className="redeem-workbench-left">
        <RedeemScanner encoded={encoded} onEncodedChange={setEncoded} active={active} disabled={redeeming} />
      </div>

      <div className="redeem-workbench-right">
        <Card className="redeem-ticket-card" styles={{ body: { padding: 0 } }}>
          {!trimmedEncoded ? (
            <div className="redeem-ticket-idle">
              <div className="redeem-ticket-idle-icon"><QrcodeOutlined /></div>
              <div className="redeem-ticket-idle-title">等待核销二维码</div>
              <Typography.Text type="secondary">扫码或粘贴员工核销码后，在此核对奖品并确认发奖</Typography.Text>
            </div>
          ) : previewing ? (
            <div className="redeem-ticket-idle">
              <Spin size="large" />
              <Typography.Text type="secondary" style={{ marginTop: 12 }}>正在核验订单…</Typography.Text>
            </div>
          ) : previewError ? (
            <div className="redeem-ticket-body">
              <div className="redeem-ticket-banner is-error">
                <CloseCircleFilled />
                <span>无法识别该核销码</span>
              </div>
              <div className="redeem-ticket-content">
                <Alert type="error" showIcon message={previewError} />
                <div className="redeem-ticket-actions">
                  <Button size="large" disabled={redeeming} onClick={() => resetScan()}>清空重扫</Button>
                </div>
              </div>
            </div>
          ) : order ? (
            <div className="redeem-ticket-body">
              <div className={`redeem-ticket-banner ${isFulfilled ? 'is-warn' : 'is-ready'}`}>
                {isFulfilled ? <ExclamationCircleFilled /> : <CheckCircleFilled />}
                <span>{isFulfilled ? `该订单已核销（${formatTs(order.fulfilled_at)}）` : '校验通过 · 可立即发奖核销'}</span>
              </div>
              <div className="redeem-ticket-content">
                <div className="redeem-ticket-product">
                  {order.product_image_url
                    ? <Image src={order.product_image_url} width={68} height={68} className="redeem-ticket-thumb" />
                    : <div className="redeem-ticket-thumb-fallback"><GiftOutlined /></div>}
                  <div className="redeem-ticket-product-info">
                    <Space size={6} wrap>
                      <span className="redeem-ticket-product-name">{order.product_name || '-'}</span>
                      {isAuctionOrder(order) && <Tag color="gold">竞拍竞得</Tag>}
                    </Space>
                    <div className="redeem-ticket-amount">{amountText(orderAmount(order))}</div>
                  </div>
                </div>

                <div className="redeem-ticket-recipient">
                  <div className="redeem-ticket-field">
                    <span className="redeem-ticket-label">领取人</span>
                    <span className="redeem-ticket-person">
                      {order.name || order.userid || '-'}
                      {order.name && order.userid && order.name !== order.userid && (
                        <span className="redeem-ticket-uid">{order.userid}</span>
                      )}
                    </span>
                  </div>
                  <div className="redeem-ticket-field">
                    <span className="redeem-ticket-label">兑换单号</span>
                    <Typography.Text copyable className="order-cell-mono">{order.exchange_id || payload?.exchange_id || '-'}</Typography.Text>
                  </div>
                </div>

                <div className="redeem-ticket-actions">
                  <Button size="large" disabled={redeeming} onClick={() => resetScan()}>清空重扫</Button>
                  <Button
                    type="primary"
                    size="large"
                    loading={redeeming}
                    disabled={confirmDisabled}
                    onClick={doRedeem}
                  >
                    确认核销
                  </Button>
                </div>
              </div>
            </div>
          ) : null}
        </Card>

        {sessionLogs.length > 0 && (
          <Card
            size="small"
            className="redeem-session-card"
            title={<Space size={8}><span>本次已核销</span><Tag color="green">{sessionLogs.length} 单</Tag></Space>}
            extra={<Button type="link" size="small" onClick={() => setSessionLogs([])}>清空列表</Button>}
          >
            <div className="redeem-session-list">
              {sessionLogs.map((item) => (
                <div className="redeem-session-item" key={item.key}>
                  <CheckCircleFilled className="redeem-session-check" />
                  <div className="redeem-session-main">
                    <div className="redeem-session-line">
                      <strong>{item.name || item.userid}</strong>
                      <span>{item.product_name}</span>
                    </div>
                    <div className="redeem-session-sub">
                      <span>{formatTs(item.at)}</span>
                      <span>{amountText(item.amount)}</span>
                      <span className="order-cell-mono">{item.exchange_id}</span>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </Card>
        )}
      </div>
    </div>
  );
}

function OrderTable({ type, onOpen, reloadKey, me, onCountChange }) {
  const { message } = App.useApp();
  const [rows, setRows] = useState([]);
  const [keyword, setKeyword] = useState('');
  const [productFilter, setProductFilter] = useState('');
  const [verifierFilter, setVerifierFilter] = useState('');
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [nextCursor, setNextCursor] = useState('');
  const [hasMore, setHasMore] = useState(false);
  const [clearOpen, setClearOpen] = useState(false);
  const [clearText, setClearText] = useState('');
  const [clearing, setClearing] = useState(false);
  const loadReqIdRef = useRef(0);
  const rowsRef = useRef([]);

  const load = async ({ append = false, cursor = '' } = {}) => {
    if (append && (loading || loadingMore)) return;
    const reqId = ++loadReqIdRef.current;
    if (append) {
      setLoadingMore(true);
    } else {
      setLoading(true);
      setLoadingMore(false);
    }
    try {
      const data = await api(`/admin/redeem/${type}?${qs({ limit: 200, cursor })}`);
      if (reqId !== loadReqIdRef.current) return;
      const nextRows = data.data || [];
      const merged = append ? [...rowsRef.current, ...nextRows] : nextRows;
      rowsRef.current = merged;
      setRows(merged);
      if (type === 'pending') onCountChange?.(merged.length, Boolean(data.hasMore));
      setNextCursor(data.nextCursor || '');
      setHasMore(Boolean(data.hasMore));
    } catch (err) {
      if (reqId === loadReqIdRef.current) {
        message.error(err?.message || '订单列表加载失败');
      }
    } finally {
      if (reqId === loadReqIdRef.current) {
        if (append) setLoadingMore(false);
        else setLoading(false);
      }
    }
  };
  useEffect(() => { load(); }, [type, reloadKey]);

  const clearHistory = async () => {
    if (clearing) return;
    if (clearText !== CLEAR_HISTORY_CONFIRM) {
      message.warning('确认口令不正确');
      return;
    }
    setClearing(true);
    try {
      await api('/admin/redeem/history/clear', { method: 'POST', body: { confirm: CLEAR_HISTORY_CONFIRM } });
      message.success('已清空');
      setClearOpen(false);
      setClearText('');
      load();
    } catch (err) {
      message.error(err?.message || '清空历史失败');
    } finally {
      setClearing(false);
    }
  };

  // 按商品聚合待领取件数，方便人事快速备货与筛选。
  const prepSummary = useMemo(() => {
    const map = new Map();
    rows.forEach((row) => {
      const name = normalizedProductName(row);
      map.set(name, (map.get(name) || 0) + 1);
    });
    return Array.from(map.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-CN'));
  }, [rows]);

  useEffect(() => {
    if (productFilter && !prepSummary.some((item) => item.name === productFilter)) {
      setProductFilter('');
    }
  }, [prepSummary, productFilter]);

  const verifierOptions = useMemo(() => {
    if (type !== 'history') return [];
    const set = new Set();
    rows.forEach((row) => {
      const text = verifierText(row);
      if (text && text !== '-') set.add(text);
    });
    return Array.from(set).map((label) => ({ value: label, label }));
  }, [rows, type]);

  const filteredRows = useMemo(() => {
    const q = String(keyword || '').trim().toLowerCase();
    return rows.filter((row) => {
      if (productFilter && normalizedProductName(row) !== productFilter) return false;
      if (type === 'history' && verifierFilter && verifierText(row) !== verifierFilter) return false;
      if (!q) return true;
      const hay = `${row.name || ''} ${row.userid || ''} ${row.exchange_id || ''} ${row.product_name || ''} ${row.fulfilled_name || ''}`.toLowerCase();
      return hay.includes(q);
    });
  }, [keyword, productFilter, rows, type, verifierFilter]);

  const exportPendingCsv = () => {
    if (!filteredRows.length) {
      message.info('当前没有可导出的待领取记录');
      return;
    }
    const header = ['商品', '领取人', 'UserID', '兑换单号', '金额'].map(csvCell).join(',');
    const body = filteredRows.map((row) => [
      row.product_name || '',
      row.name || '',
      row.userid || '',
      row.exchange_id || '',
      orderAmount(row),
    ].map(csvCell).join(','));
    const d = new Date();
    const pad = (v) => String(v).padStart(2, '0');
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
    downloadText(`待领备货清单_${stamp}.csv`, `\uFEFF${[header, ...body].join('\n')}`);
    message.success(`已导出 ${filteredRows.length} 条待领记录`);
  };

  const columns = [];
  if (type === 'history') {
    columns.push({
      title: '核销时间',
      width: 155,
      render: (_, row) => formatTs(row.fulfilled_at),
    });
  }
  columns.push(
    { title: '领取人', width: 165, render: (_, r) => <PersonCell name={r.name} userid={r.userid} /> },
    { title: '商品', render: (_, r) => <ProductCell row={r} /> },
    { title: '兑换单号', dataIndex: 'exchange_id', width: 175, ellipsis: true, render: (v) => <Typography.Text copyable className="order-cell-mono">{v}</Typography.Text> },
    { title: '金额', width: 96, render: (_, r) => amountText(orderAmount(r)) },
  );
  if (type === 'history') {
    columns.push({ title: '核销人', width: 165, render: (_, r) => <PersonCell name={r.fulfilled_name} userid={r.fulfilled_by} /> });
    columns.push({
      title: '操作',
      fixed: 'right',
      width: 68,
      render: (_, r) => r.created_at
        ? <Button type="link" size="small" onClick={() => onOpen(r.exchange_id)}>详情</Button>
        : <Typography.Text type="secondary">-</Typography.Text>,
    });
  }

  return (
    <Space direction="vertical" style={{ width: '100%' }} size={12}>
      {type === 'pending' && prepSummary.length > 0 && (
        <div className="pending-prep-bar">
          <div className="pending-prep-head">
            <span className="pending-prep-title">待领备货汇总</span>
            {productFilter && <Button type="link" size="small" onClick={() => setProductFilter('')}>显示全部</Button>}
          </div>
          <div className="pending-prep-chips">
            <button
              type="button"
              className={`prep-chip${!productFilter ? ' is-active' : ''}`}
              onClick={() => setProductFilter('')}
            >
              <span>全部待领</span>
              <b>{rows.length}{hasMore ? '+' : ''}</b>
            </button>
            {prepSummary.map((item) => (
              <button
                type="button"
                key={item.name}
                className={`prep-chip${productFilter === item.name ? ' is-active' : ''}`}
                onClick={() => setProductFilter((cur) => (cur === item.name ? '' : item.name))}
              >
                <span>{item.name}</span>
                <b>×{item.count}</b>
              </button>
            ))}
          </div>
        </div>
      )}

      <Card>
        <Space direction="vertical" style={{ width: '100%' }} size={12}>
          <Space wrap style={{ width: '100%', justifyContent: 'space-between' }}>
            <Space wrap>
              <Input.Search
                allowClear
                placeholder="搜索姓名 / UserID / 单号 / 商品"
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                style={{ width: 290 }}
              />
              {type === 'history' && prepSummary.length > 0 && (
                <Select
                  allowClear
                  placeholder="按商品筛选"
                  style={{ width: 170 }}
                  value={productFilter || undefined}
                  onChange={(v) => setProductFilter(v || '')}
                  options={prepSummary.map((item) => ({ value: item.name, label: `${item.name} (${item.count})` }))}
                />
              )}
              {type === 'history' && verifierOptions.length > 0 && (
                <Select
                  allowClear
                  placeholder="按核销人筛选"
                  style={{ width: 170 }}
                  value={verifierFilter || undefined}
                  onChange={(v) => setVerifierFilter(v || '')}
                  options={verifierOptions}
                />
              )}
              <Button onClick={() => load()} loading={loading}>刷新</Button>
            </Space>
            <Space wrap>
              {type === 'pending' && (
                <Button icon={<DownloadOutlined />} disabled={!filteredRows.length} onClick={exportPendingCsv}>
                  导出备货清单
                </Button>
              )}
              {type === 'history' && me?.isSuperAdmin && (
                <Button danger onClick={() => { setClearText(''); setClearOpen(true); }}>清空历史</Button>
              )}
            </Space>
          </Space>
          <Table
            rowKey="exchange_id"
            loading={loading}
            dataSource={filteredRows}
            locale={{ emptyText: <Empty description={type === 'pending' ? '当前没有待领取订单' : '暂无已核销记录'} /> }}
            pagination={localTablePagination('单', 30)}
            scroll={{ x: type === 'history' ? 960 : 760 }}
            columns={columns}
          />
          {hasMore && <Button block loading={loadingMore} onClick={() => load({ append: true, cursor: nextCursor })}>加载更多</Button>}
        </Space>
        <Modal
          title="清空已核销历史"
          open={clearOpen}
          onCancel={() => { if (!clearing) setClearOpen(false); }}
          onOk={clearHistory}
          confirmLoading={clearing}
          okText="确认清空"
          okButtonProps={{ danger: true, disabled: clearText !== CLEAR_HISTORY_CONFIRM }}
          cancelText="取消"
        >
          <Space direction="vertical" style={{ width: '100%' }}>
            <div>该操作会隐藏历史核销记录，不会删除订单本身。请输入确认口令：</div>
            <Input value={clearText} onChange={(event) => setClearText(event.target.value)} placeholder={CLEAR_HISTORY_CONFIRM} />
          </Space>
        </Modal>
      </Card>
    </Space>
  );
}

export default function Orders({ me, onNavigate, onTabChange, initialTab }) {
  const { message } = App.useApp();
  const [detail, setDetail] = useState(null);
  const [redeemVersion, setRedeemVersion] = useState(0);
  const [pendingBadge, setPendingBadge] = useState(null);
  const detailReqIdRef = useRef(0);
  const open = async (id) => {
    const reqId = ++detailReqIdRef.current;
    try {
      const res = await api(`/admin/orders/${encodeURIComponent(id)}`);
      if (reqId === detailReqIdRef.current) setDetail(res.data || null);
    } catch (err) {
      if (reqId === detailReqIdRef.current) message.error(err?.message || '订单详情加载失败');
    }
  };
  const canViewAttendance = hasPermission(me, 'activities:view');
  const canRedeem = hasPermission(me, 'orders:redeem');
  const validKeys = useMemo(() => (canRedeem ? ['redeem', 'pending', 'history'] : ['pending', 'history']), [canRedeem]);
  const validKeysSignature = validKeys.join(',');
  const [activeTab, setActiveTab] = useState(() => resolveTabKey(initialTab, validKeys, validKeys[0]));

  useEffect(() => {
    setActiveTab(resolveTabKey(initialTab, validKeys, validKeys[0]));
  }, [initialTab, validKeysSignature]);

  useEffect(() => {
    if (activeTab === 'pending') return undefined;
    let cancelled = false;
    api('/admin/redeem/pending?limit=200')
      .then((res) => {
        if (cancelled) return;
        const list = Array.isArray(res?.data) ? res.data : [];
        setPendingBadge({ count: list.length, hasMore: Boolean(res?.hasMore) });
      })
      .catch(() => null);
    return () => { cancelled = true; };
  }, [activeTab, redeemVersion]);

  const items = [];
  if (canRedeem) {
    items.push({
      key: 'redeem',
      label: '核销台',
      children: <RedeemCenter active={activeTab === 'redeem'} onRedeemed={() => setRedeemVersion((v) => v + 1)} />,
    });
  }
  items.push(
    {
      key: 'pending',
      label: (
        <Space size={6}>
          <span>待领取</span>
          {pendingBadge && pendingBadge.count > 0 && (
            <Badge count={pendingBadge.hasMore ? `${pendingBadge.count}+` : pendingBadge.count} color="#d97706" />
          )}
        </Space>
      ),
      children: (
        <OrderTable
          type="pending"
          onOpen={open}
          reloadKey={redeemVersion}
          me={me}
          onCountChange={(count, hasMore) => setPendingBadge({ count, hasMore })}
        />
      ),
    },
    { key: 'history', label: '已核销', children: <OrderTable type="history" onOpen={open} reloadKey={redeemVersion} me={me} /> },
  );

  const changeTab = (next) => {
    setActiveTab(next);
    onTabChange?.(next);
  };

  return <>
    <Tabs
      className="page-tabs"
      activeKey={activeTab}
      onChange={changeTab}
      items={items}
      tabBarExtraContent={canViewAttendance ? <Button onClick={() => onNavigate?.('attendance', { tab: 'lateOffset' })}>迟到抵扣记录</Button> : null}
    />
    <Drawer title="订单详情" open={Boolean(detail)} onClose={() => { detailReqIdRef.current += 1; setDetail(null); }} width={560}>
      {detail && <Space direction="vertical" style={{ width: '100%' }} size={16}>
        <div className="order-drawer-hero">
          {detail.order?.product_image_url
            ? <Image src={detail.order.product_image_url} width={56} height={56} className="redeem-ticket-thumb" />
            : <div className="order-product-thumb-fallback" style={{ width: 56, height: 56, fontSize: 22 }}><GiftOutlined /></div>}
          <div style={{ minWidth: 0 }}>
            <Typography.Text strong style={{ fontSize: 16, display: 'block' }}>{detail.order?.product_name || '-'}</Typography.Text>
            <Typography.Text type="secondary">{amountText(orderAmount(detail.order))}</Typography.Text>
          </div>
        </div>
        <Descriptions bordered column={1} size="small" items={[
          { key: 'id', label: '兑换单号', children: <Typography.Text copyable className="order-cell-mono">{detail.order?.exchange_id || '-'}</Typography.Text> },
          { key: 'user', label: '领取人', children: `${detail.order?.name || '-'} (${detail.order?.userid || '-'})` },
          { key: 'fulfilled', label: '核销时间', children: formatTs(detail.order?.fulfilled_at) },
          { key: 'verifier', label: '核销人', children: verifierText(detail.order) },
        ]} />
      </Space>}
    </Drawer>
  </>;
}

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

function verifierFilterKey(row) {
  const userid = String(row?.fulfilled_by || '').trim();
  if (userid) return `uid:${userid}`;
  const name = String(row?.fulfilled_name || '').trim();
  return name ? `name:${name}` : '';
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

function csvIdCell(value) {
  const text = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(text)) return csvCell(text);
  // 含前导 0 或 15 位以上纯数字标识（如钉钉 UserID）追加制表符，避免 Excel 转科学计数法截断且不引入可执行公式。
  if (/^0\d+$/.test(text) || /^\d{15,}$/.test(text)) {
    return `"${text.replace(/"/g, '""')}\t"`;
  }
  return csvCell(text);
}

function normalizedProductName(row) {
  return String(row?.product_name || '未命名商品').trim() || '未命名商品';
}

function productFilterKey(row) {
  const id = String(row?.product_id || '').trim();
  if (id) return `id:${id}`;
  return `name:${normalizedProductName(row)}`;
}

function orderIdentity(row) {
  return String(row?.exchange_id || '').trim();
}

function dedupeOrdersById(rows, seenIds = new Set()) {
  const pageSeen = new Set();
  const unique = [];
  for (const row of rows || []) {
    const id = orderIdentity(row);
    if (!id) {
      throw new Error('订单数据缺少兑换单号，已停止加载，请刷新后重试');
    }
    if (seenIds.has(id) || pageSeen.has(id)) continue;
    pageSeen.add(id);
    unique.push(row);
  }
  return unique;
}

function parseAndValidateOrderPage(resp, { seenIds = new Set(), seenCursors = new Set() } = {}) {
  if (!resp || !Array.isArray(resp.data) || typeof resp.hasMore !== 'boolean') {
    throw new Error('订单列表响应格式异常，请刷新后重试');
  }
  if (resp.nextCursor !== undefined && resp.nextCursor !== null && typeof resp.nextCursor !== 'string') {
    throw new Error('订单列表分页游标格式异常，请刷新后重试');
  }
  const pageRows = resp.data;
  const nextMore = resp.hasMore;
  const nextPageCursor = typeof resp.nextCursor === 'string' ? resp.nextCursor.trim() : '';
  if (nextMore && pageRows.length === 0) {
    throw new Error('分页响应异常，请刷新后重试');
  }
  if (nextMore && (!nextPageCursor || seenCursors.has(nextPageCursor))) {
    throw new Error('翻页游标异常或重复，已停止加载，请刷新后重试');
  }
  const uniqueNewRows = dedupeOrdersById(pageRows, seenIds);
  if (pageRows.length > 0 && uniqueNewRows.length === 0) {
    throw new Error('分页返回重复订单，已停止加载，请刷新后重试');
  }
  return { uniqueNewRows, nextMore, nextPageCursor };
}

function ProductCell({ row }) {
  const thumb = String(row?.product_image_url || '').trim();
  const productId = String(row?.product_id || '').trim();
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
        {productId && <Typography.Text type="secondary" className="order-cell-mono" style={{ display: 'block' }}>{productId}</Typography.Text>}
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
  const [sessionCount, setSessionCount] = useState(0);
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
        amount: orderAmount(targetOrder),
        balance: result.balance,
      };
      setSessionLogs((prev) => [entry, ...prev].slice(0, 30));
      setSessionCount((count) => count + 1);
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
              <div className={`redeem-ticket-banner ${isFulfilled ? 'is-warn' : 'is-pending'}`}>
                {isFulfilled ? <ExclamationCircleFilled /> : <QrcodeOutlined />}
                <span>{isFulfilled ? `该订单已核销（${formatTs(order.fulfilled_at)}）` : '已读取待核销订单 · 请点击「确认核销」验签完成后再发奖'}</span>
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
                    <Space size={10} wrap style={{ marginTop: 4 }}>
                      <span className="redeem-ticket-amount" style={{ marginTop: 0 }}>{amountText(orderAmount(order))}</span>
                      {order.product_id && <Typography.Text type="secondary" className="order-cell-mono">{order.product_id}</Typography.Text>}
                    </Space>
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
            title={<Space size={8}><span>本次已核销</span><Tag color="green">{sessionCount} 单</Tag>{sessionCount > sessionLogs.length && <Typography.Text type="secondary" style={{ fontSize: 12 }}>仅展示最近 {sessionLogs.length} 条</Typography.Text>}</Space>}
            extra={<Button type="link" size="small" onClick={() => { setSessionLogs([]); setSessionCount(0); }}>清空列表</Button>}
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
  const [loadingAll, setLoadingAll] = useState(false);
  const [stale, setStale] = useState(false);
  const [nextCursor, setNextCursor] = useState('');
  const [hasMore, setHasMore] = useState(false);
  const [clearOpen, setClearOpen] = useState(false);
  const [clearText, setClearText] = useState('');
  const [clearing, setClearing] = useState(false);
  const loadReqIdRef = useRef(0);
  const rowsRef = useRef([]);

  const load = async ({ append = false, cursor = '' } = {}) => {
    if (append && (loading || loadingMore || loadingAll || stale)) return;
    if (append && !String(cursor || '').trim()) {
      message.error('缺少翻页游标，请点击刷新重试');
      return;
    }
    const reqId = ++loadReqIdRef.current;
    if (append) {
      setLoadingMore(true);
    } else {
      setLoading(true);
      setLoadingMore(false);
      setLoadingAll(false);
    }
    try {
      const data = await api(`/admin/redeem/${type}?${qs({ limit: 200, cursor })}`);
      if (reqId !== loadReqIdRef.current) return;
      const seenIds = append ? new Set(rowsRef.current.map(orderIdentity).filter(Boolean)) : new Set();
      const seenCursors = append ? new Set([String(cursor).trim()]) : new Set();
      const { uniqueNewRows, nextMore, nextPageCursor } = parseAndValidateOrderPage(data, { seenIds, seenCursors });
      const merged = append ? [...rowsRef.current, ...uniqueNewRows] : uniqueNewRows;
      rowsRef.current = merged;
      setRows(merged);
      setStale(false);
      if (type === 'pending') onCountChange?.(merged.length, nextMore);
      setNextCursor(nextPageCursor);
      setHasMore(nextMore);
    } catch (err) {
      if (reqId === loadReqIdRef.current) {
        if (!append) {
          setStale(true);
          if (type === 'pending') onCountChange?.(null, false);
        }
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
  useEffect(() => () => { loadReqIdRef.current += 1; }, []);

  const loadAllRemaining = async ({ fromScratch = false } = {}) => {
    if (!fromScratch && !hasMore) return rowsRef.current;
    if (loading || loadingMore || loadingAll) return null;
    const reqId = ++loadReqIdRef.current;
    setLoadingAll(true);
    setLoadingMore(false);
    const accumulated = fromScratch ? [] : [...rowsRef.current];
    const initialCount = accumulated.length;
    const seenIds = new Set(accumulated.map(orderIdentity).filter(Boolean));
    let cursor = fromScratch ? '' : nextCursor;
    let more = true;
    const seenCursors = new Set();
    let integrityFailed = false;
    let fetchedAnyPage = false;
    try {
      while (more) {
        if (fetchedAnyPage || !fromScratch) {
          if (!cursor) {
            integrityFailed = true;
            throw new Error('缺少翻页游标，无法加载全部订单');
          }
          if (seenCursors.has(cursor)) {
            integrityFailed = true;
            throw new Error('翻页游标重复，已停止加载，请刷新后重试');
          }
          seenCursors.add(cursor);
        }
        const data = await api(`/admin/redeem/${type}?${qs({ limit: 200, cursor })}`);
        if (reqId !== loadReqIdRef.current) return null;
        let uniqueNewRows;
        let nextPageCursor;
        let nextMore;
        try {
          ({ uniqueNewRows, nextMore, nextPageCursor } = parseAndValidateOrderPage(data, { seenIds, seenCursors }));
        } catch (integrityErr) {
          integrityFailed = true;
          throw integrityErr;
        }
        for (const row of uniqueNewRows) {
          const id = orderIdentity(row);
          if (id) seenIds.add(id);
          accumulated.push(row);
        }
        fetchedAnyPage = true;
        cursor = nextPageCursor;
        more = nextMore;
      }
      rowsRef.current = accumulated;
      setRows(accumulated);
      setStale(false);
      setNextCursor(cursor);
      setHasMore(more);
      if (type === 'pending') onCountChange?.(accumulated.length, more);
      return accumulated;
    } catch (err) {
      if (reqId === loadReqIdRef.current) {
        if (fromScratch && !fetchedAnyPage) {
          setStale(true);
          if (type === 'pending') onCountChange?.(null, false);
        } else if (!fromScratch && !integrityFailed && accumulated.length > initialCount && (!more || Boolean(cursor))) {
          rowsRef.current = accumulated;
          setRows(accumulated);
          setNextCursor(cursor);
          setHasMore(more);
          if (type === 'pending') onCountChange?.(accumulated.length, more);
        }
        message.error(err?.message || '加载全部订单失败');
      }
      return null;
    } finally {
      if (reqId === loadReqIdRef.current) {
        setLoadingAll(false);
      }
    }
  };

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

  // 按商品 ID（无 ID 时按规范化名称）聚合待领取件数，避免同名不同商品被合并统计。
  const prepSummary = useMemo(() => {
    const map = new Map();
    rows.forEach((row) => {
      const key = productFilterKey(row);
      const name = normalizedProductName(row);
      const productId = String(row?.product_id || '').trim();
      const existing = map.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        map.set(key, { key, productId, name, count: 1 });
      }
    });
    const list = Array.from(map.values())
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-CN') || a.productId.localeCompare(b.productId));
    const nameCounts = new Map();
    list.forEach((item) => nameCounts.set(item.name, (nameCounts.get(item.name) || 0) + 1));
    return list.map((item) => ({
      ...item,
      label: nameCounts.get(item.name) > 1 && item.productId ? `${item.name} (${item.productId})` : item.name,
    }));
  }, [rows]);

  useEffect(() => {
    if (!hasMore && !stale && productFilter && !prepSummary.some((item) => item.key === productFilter)) {
      setProductFilter('');
    }
  }, [hasMore, prepSummary, productFilter, stale]);

  const verifierOptions = useMemo(() => {
    if (type !== 'history') return [];
    const map = new Map();
    rows.forEach((row) => {
      const key = verifierFilterKey(row);
      if (!key) return;
      const label = verifierText(row);
      const hasName = Boolean(String(row?.fulfilled_name || '').trim());
      const prev = map.get(key);
      if (!prev || (!prev.hasName && hasName)) {
        map.set(key, { value: key, label, hasName });
      }
    });
    return Array.from(map.values()).map(({ value, label }) => ({ value, label }));
  }, [rows, type]);

  useEffect(() => {
    if (!hasMore && !stale && verifierFilter && !verifierOptions.some((item) => item.value === verifierFilter)) {
      setVerifierFilter('');
    }
  }, [hasMore, stale, verifierFilter, verifierOptions]);

  const historyProductOptions = useMemo(() => {
    const opts = prepSummary.map((item) => ({ value: item.key, label: `${item.label} (${item.count})` }));
    if (productFilter && !opts.some((opt) => opt.value === productFilter)) {
      opts.unshift({ value: productFilter, label: `${productFilter.replace(/^(id|name):/, '')} (已选)` });
    }
    return opts;
  }, [prepSummary, productFilter]);

  const historyVerifierOptions = useMemo(() => {
    const opts = [...verifierOptions];
    if (verifierFilter && !opts.some((opt) => opt.value === verifierFilter)) {
      opts.unshift({ value: verifierFilter, label: `${verifierFilter.replace(/^(uid|name):/, '')} (已选)` });
    }
    return opts;
  }, [verifierFilter, verifierOptions]);

  const filterList = (list) => {
    const q = String(keyword || '').trim().toLowerCase();
    return list.filter((row) => {
      if (productFilter && productFilterKey(row) !== productFilter) return false;
      if (type === 'history' && verifierFilter && verifierFilterKey(row) !== verifierFilter) return false;
      if (!q) return true;
      const hay = `${row.name || ''} ${row.userid || ''} ${row.exchange_id || ''} ${row.product_name || ''} ${row.product_id || ''} ${row.fulfilled_name || ''} ${row.fulfilled_by || ''}`.toLowerCase();
      return hay.includes(q);
    });
  };

  const filteredRows = useMemo(
    () => filterList(rows),
    [keyword, productFilter, rows, type, verifierFilter],
  );

  const exportPendingCsv = async () => {
    if (stale) {
      message.warning('当前待领数据已过期，请先刷新列表后再导出');
      return;
    }
    const freshRows = await loadAllRemaining({ fromScratch: true });
    if (!freshRows) return;
    const targetRows = filterList(freshRows);
    if (!targetRows.length) {
      message.info('当前没有可导出的待领取记录');
      return;
    }
    const header = ['商品', '商品ID', '领取人', 'UserID', '兑换单号', '金额'].map(csvCell).join(',');
    const body = targetRows.map((row) => [
      csvCell(row.product_name || ''),
      csvIdCell(row.product_id || ''),
      csvCell(row.name || ''),
      csvIdCell(row.userid || ''),
      csvIdCell(row.exchange_id || ''),
      csvCell(orderAmount(row)),
    ].join(','));
    const d = new Date();
    const pad = (v) => String(v).padStart(2, '0');
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
    downloadText(`待领备货清单_${stamp}.csv`, `\uFEFF${[header, ...body].join('\n')}`);
    message.success(`已导出 ${targetRows.length} 条待领记录`);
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
      {stale && (
        <Alert
          type="warning"
          showIcon
          message={type === 'pending' ? '待领列表刷新失败，当前展示数据可能已过期，请点击刷新后再核对或导出' : '已核销列表刷新失败，当前展示数据可能已过期，请点击刷新'}
          action={<Button size="small" loading={loading} onClick={() => load()}>重新加载</Button>}
        />
      )}
      {type === 'pending' && (prepSummary.length > 0 || Boolean(productFilter)) && (
        <div className="pending-prep-bar">
          <div className="pending-prep-head">
            <Space size={8} wrap>
              <span className="pending-prep-title">
                {hasMore ? `待领备货汇总（仅已加载 ${rows.length} 单）` : '待领备货汇总'}
              </span>
              {hasMore && (
                <Button type="link" size="small" loading={loadingAll} disabled={stale || loading || loadingMore} onClick={loadAllRemaining} style={{ paddingInline: 0 }}>
                  加载全部待领
                </Button>
              )}
            </Space>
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
            {productFilter && !prepSummary.some((item) => item.key === productFilter) && (
              <button
                type="button"
                className="prep-chip is-active"
                onClick={() => setProductFilter('')}
              >
                <span>{productFilter.replace(/^(id|name):/, '')}</span>
                <b>已选</b>
              </button>
            )}
            {prepSummary.map((item) => (
              <button
                type="button"
                key={item.key}
                className={`prep-chip${productFilter === item.key ? ' is-active' : ''}`}
                onClick={() => setProductFilter((cur) => (cur === item.key ? '' : item.key))}
              >
                <span>{item.label}</span>
                <b>×{item.count}{hasMore ? '+' : ''}</b>
              </button>
            ))}
          </div>
        </div>
      )}

      {type === 'history' && hasMore && (
        <Alert
          type="info"
          showIcon
          message={`当前仅加载了 ${rows.length} 条已核销记录，搜索与筛选仅覆盖已加载数据`}
          action={<Button size="small" loading={loadingAll} disabled={stale || loading || loadingMore} onClick={loadAllRemaining}>加载全部历史</Button>}
        />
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
              {type === 'history' && historyProductOptions.length > 0 && (
                <Select
                  allowClear
                  placeholder="按商品筛选"
                  style={{ width: 170 }}
                  value={productFilter || undefined}
                  onChange={(v) => setProductFilter(v || '')}
                  options={historyProductOptions}
                />
              )}
              {type === 'history' && historyVerifierOptions.length > 0 && (
                <Select
                  allowClear
                  placeholder="按核销人筛选"
                  style={{ width: 170 }}
                  value={verifierFilter || undefined}
                  onChange={(v) => setVerifierFilter(v || '')}
                  options={historyVerifierOptions}
                />
              )}
              <Button onClick={() => load()} loading={loading}>刷新</Button>
            </Space>
            <Space wrap>
              {type === 'pending' && (
                <Button icon={<DownloadOutlined />} loading={loadingAll} disabled={stale || loading || loadingMore || (!filteredRows.length && !hasMore)} onClick={exportPendingCsv}>
                  {hasMore ? '加载全部并导出' : '导出备货清单'}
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
            locale={{
              emptyText: (
                <Empty
                  description={Boolean(String(keyword || '').trim() || productFilter || verifierFilter)
                    ? (hasMore
                      ? `当前已加载的 ${rows.length} 条记录中无匹配项，可点击上方加载全部后再查`
                      : '没有符合当前搜索或筛选条件的订单')
                    : (type === 'pending' ? '当前没有待领取订单' : '暂无已核销记录')}
                />
              ),
            }}
            pagination={localTablePagination('单', 30)}
            scroll={{ x: type === 'history' ? 960 : 760 }}
            columns={columns}
          />
          {hasMore && (
            <Button
              block
              loading={loadingMore}
              disabled={stale || loading || loadingAll || !nextCursor}
              onClick={() => load({ append: true, cursor: nextCursor })}
            >
              {nextCursor ? '加载更多' : '分页游标缺失，请刷新重试'}
            </Button>
          )}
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
  const pendingTableOwnedRef = useRef(false);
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
    detailReqIdRef.current += 1;
    setDetail(null);
  }, [activeTab]);

  useEffect(() => () => { detailReqIdRef.current += 1; }, []);

  useEffect(() => {
    if (activeTab === 'pending' || pendingTableOwnedRef.current) return undefined;
    let cancelled = false;
    api('/admin/redeem/pending?limit=200')
      .then((res) => {
        if (cancelled || pendingTableOwnedRef.current) return;
        const { uniqueNewRows, nextMore } = parseAndValidateOrderPage(res);
        setPendingBadge({ count: uniqueNewRows.length, hasMore: nextMore });
      })
      .catch(() => {
        if (!cancelled && !pendingTableOwnedRef.current) setPendingBadge(null);
      });
    return () => { cancelled = true; };
  }, [activeTab, redeemVersion]);

  const handlePendingCountChange = (count, hasMore) => {
    pendingTableOwnedRef.current = true;
    setPendingBadge(count === null ? null : { count, hasMore });
  };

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
            <Badge
              count={pendingBadge.hasMore ? `${pendingBadge.count}+` : pendingBadge.count}
              overflowCount={999999}
              color="#d97706"
            />
          )}
        </Space>
      ),
      children: (
        <OrderTable
          type="pending"
          onOpen={open}
          reloadKey={redeemVersion}
          me={me}
          onCountChange={handlePendingCountChange}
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

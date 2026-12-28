import { useEffect, useMemo, useRef, useState } from 'react';
import { App, Button, Card, Drawer, Form, Image, Input, InputNumber, Select, Space, Switch, Table, Tag, Typography } from 'antd';
import { CalendarOutlined, ClockCircleOutlined, QrcodeOutlined } from '@ant-design/icons';
import { api } from '../api.js';
import DataToolbar from '../components/DataToolbar.jsx';
import ProductImageEditor from '../components/ProductImageEditor.jsx';
import { amountText, formatTs } from '../utils.js';
import { hasPermission } from '../permissions.js';

function toDateTimeLocal(ts) {
  const n = Number(ts || 0);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n * 1000);
  const pad = (v) => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function parseDateTimeLocal(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  const ms = new Date(text).getTime();
  if (!Number.isFinite(ms)) return null;
  return Math.floor(ms / 1000);
}

function mallOpeningErrorText(error) {
  const text = String(error || '操作失败');
  const map = {
    'missing next_open_at': '请填写下一次开启时间',
    'interval_minutes must be >= 1': '开启频率必须大于等于 1 分钟',
    'open_duration_minutes must be >= 1': '开启持续时间必须大于等于 1 分钟',
    'remind_before_seconds must be >= 0': '开启前提醒秒数不能小于 0',
    'close_remind_seconds must be >= 0': '关闭前提醒秒数不能小于 0',
    'close_remind_seconds requires open_duration_minutes': '设置关闭前提醒需要填写开启持续时间',
    'missing open_duration_minutes': '启用自动开启需要填写开启持续时间',
  };
  return map[text] || text;
}

function nextCloseText(row) {
  if (Number(row?.auto_enabled || 0) !== 1) return '';
  const duration = Number(row?.open_duration_minutes || 0);
  const openAt = Number(row?.open_notify_for_open_at || row?.next_open_at || 0);
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(openAt) || openAt <= 0) return '';
  const closeAt = openAt + duration * 60;
  if (closeAt <= Math.floor(Date.now() / 1000)) return '';
  return formatTs(closeAt);
}

function MallOpeningBar({ canEdit }) {
  const { message, modal } = App.useApp();
  const [form] = Form.useForm();
  const [row, setRow] = useState(null);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const savedScheduleRef = useRef(null);
  const isOpen = Number(row?.is_open || 0) === 1;
  const autoEnabled = Number(row?.auto_enabled || 0) === 1;
  const nextOpen = formatTs(row?.next_open_at);
  const nextClose = nextCloseText(row);

  const scheduleToFormValues = (next) => ({
    auto_enabled: Number(next?.auto_enabled) === 1,
    next_open_at: toDateTimeLocal(next?.next_open_at),
    interval_minutes: next?.interval_minutes ?? null,
    open_duration_minutes: next?.open_duration_minutes ?? null,
    remind_before_seconds: next?.remind_before_seconds ?? null,
    close_remind_seconds: next?.close_remind_seconds ?? null,
  });

  const restoreScheduleForm = () => {
    if (savedScheduleRef.current) {
      form.setFieldsValue(savedScheduleRef.current);
    } else {
      form.resetFields();
    }
  };

  const load = async () => {
    setLoading(true);
    try {
      const data = await api('/admin/mall/opening');
      const next = data.data || {};
      const values = scheduleToFormValues(next);
      savedScheduleRef.current = values;
      setRow(next);
      setLoaded(true);
      form.setFieldsValue(values);
    } catch (err) {
      setLoaded(false);
      message.error(mallOpeningErrorText(err.message));
    } finally {
      setLoading(false);
    }
  };

  const openScheduleDrawer = () => {
    restoreScheduleForm();
    setDrawerOpen(true);
  };

  const closeScheduleDrawer = () => {
    if (saving) return;
    restoreScheduleForm();
    setDrawerOpen(false);
  };

  useEffect(() => { load(); }, []);

  const toggleNow = () => {
    if (!canEdit || !loaded || loading || saving) return;
    modal.confirm({
      title: isOpen ? '立即关闭商城？' : '立即开启商城？',
      content: isOpen ? '关闭后用户将暂时无法下单。' : '开启后用户可立即下单。',
      okText: isOpen ? '关闭商城' : '开启商城',
      cancelText: '取消',
      okButtonProps: { danger: isOpen },
      onOk: async () => {
        setSaving(true);
        try {
          const data = await api(isOpen ? '/admin/mall/opening/close-now' : '/admin/mall/opening/open-now', { method: 'POST' });
          setRow(data.data || {});
          await load();
          message.success(isOpen ? '商城已关闭' : '商城已开启');
        } catch (err) {
          message.error(mallOpeningErrorText(err.message));
        } finally {
          setSaving(false);
        }
      },
    });
  };

  const saveSchedule = async (values) => {
    if (!loaded || loading || saving) return;
    const enabled = values.auto_enabled === true;
    const nextOpenAt = parseDateTimeLocal(values.next_open_at);
    if (enabled && !nextOpenAt) return message.warning('请填写下一次开启时间');
    if (enabled && !Number(values.open_duration_minutes || 0)) return message.warning('请填写开启持续时间');
    setSaving(true);
    try {
      const data = await api('/admin/mall/opening', {
        method: 'POST',
        body: {
          auto_enabled: enabled ? 1 : 0,
          next_open_at: nextOpenAt,
          interval_minutes: values.interval_minutes ?? null,
          open_duration_minutes: values.open_duration_minutes ?? null,
          remind_before_seconds: values.remind_before_seconds ?? null,
          close_remind_seconds: values.close_remind_seconds ?? null,
        },
      });
      setRow(data.data || {});
      await load();
      setDrawerOpen(false);
      message.success('定时计划已保存');
    } catch (err) {
      message.error(mallOpeningErrorText(err.message));
    } finally {
      setSaving(false);
    }
  };

  const statusTag = !loaded
    ? (loading ? <Tag color="processing">商城状态加载中</Tag> : <Tag color="warning">商城状态未获取</Tag>)
    : <Tag color={isOpen ? 'green' : 'default'}>{isOpen ? '商城营业中' : '商城已关闭'}</Tag>;

  return <>
    <div className="mall-status-bar">
      <Space size={10} wrap>
        {statusTag}
        {loaded && autoEnabled && nextOpen && nextOpen !== '-' && (
          <Typography.Text type="secondary">下次开启：{nextOpen}</Typography.Text>
        )}
        {loaded && isOpen && nextClose && nextClose !== '-' && (
          <Typography.Text type="secondary">预计关闭：{nextClose}</Typography.Text>
        )}
      </Space>
      <Space size={10} wrap>
        {!loaded && !loading && <Button size="small" onClick={load}>重试</Button>}
        <Switch
          checked={loaded ? isOpen : false}
          loading={saving || loading}
          disabled={!canEdit || !loaded || loading || saving}
          aria-label={!loaded ? '商城状态未获取' : (isOpen ? '关闭商城' : '开启商城')}
          onChange={toggleNow}
        />
        <Button icon={<ClockCircleOutlined />} loading={loading && !loaded} onClick={openScheduleDrawer}>定时计划</Button>
      </Space>
    </div>

    <Drawer
      title="商城定时开放计划"
      open={drawerOpen}
      onClose={closeScheduleDrawer}
      width={500}
      className="product-edit-drawer"
      footer={<div className="product-drawer-footer">
        <Button onClick={load} loading={loading} disabled={saving}>刷新</Button>
        <Button onClick={closeScheduleDrawer} disabled={saving}>取消</Button>
        {canEdit && <Button type="primary" loading={saving} disabled={loading || !loaded || saving} onClick={() => form.submit()}>保存计划</Button>}
      </div>}
    >
      <Form form={form} layout="vertical" disabled={!canEdit || loading || !loaded || saving} onFinish={saveSchedule}>
        <Form.Item name="auto_enabled" label="启用自动定时开放" valuePropName="checked">
          <Switch />
        </Form.Item>
        <Form.Item name="next_open_at" label="下一次开启时间">
          <Input type="datetime-local" />
        </Form.Item>
        <div className="product-form-grid-2">
          <Form.Item name="open_duration_minutes" label="持续时间（分钟）">
            <InputNumber min={1} precision={0} style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item name="interval_minutes" label="循环间隔（分钟）">
            <InputNumber min={1} precision={0} style={{ width: '100%' }} placeholder="不循环" />
          </Form.Item>
          <Form.Item name="remind_before_seconds" label="开启前提醒（秒）">
            <InputNumber min={0} precision={0} style={{ width: '100%' }} placeholder="不提醒" />
          </Form.Item>
          <Form.Item name="close_remind_seconds" label="关闭前提醒（秒）">
            <InputNumber min={0} precision={0} style={{ width: '100%' }} placeholder="不提醒" />
          </Form.Item>
        </div>
      </Form>
    </Drawer>
  </>;
}

export default function Commerce({ me, onNavigate }) {
  const { message, modal } = App.useApp();
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState(null);
  const [selected, setSelected] = useState([]);
  const [keyword, setKeyword] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [stockFilter, setStockFilter] = useState('all');
  const [typeFilter, setTypeFilter] = useState('all');
  const [form] = Form.useForm();
  const canEdit = hasPermission(me, 'commerce:edit');
  const canDelete = me?.isSuperAdmin === true;
  const canCdk = me?.isSuperAdmin === true;
  const canOpenAttendance = hasPermission(me, 'activities:view');

  const load = async () => {
    setLoading(true);
    try {
      const data = (await api('/admin/mall/self/products')).data || [];
      setRows(data);
      return data;
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load().catch((e) => message.error(e.message)); }, []);

  const filteredRows = useMemo(() => {
    const q = String(keyword || '').trim().toLowerCase();
    return rows.filter((row) => {
      const text = `${row.product_id || ''} ${row.product_name || ''}`.toLowerCase();
      if (q && !text.includes(q)) return false;
      if (statusFilter !== 'all' && row.status !== statusFilter) return false;
      const isLate = Number(row.late_offset_enabled) === 1;
      if (typeFilter === 'late_offset' && !isLate) return false;
      if (typeFilter === 'standard' && isLate) return false;
      const stock = row.stock;
      const stockNumber = Number(stock);
      if (stockFilter === 'limited' && (stock === null || stock === undefined || stock === '')) return false;
      if (stockFilter === 'empty' && !(stock !== null && stock !== undefined && stock !== '' && stockNumber <= 0)) return false;
      if (stockFilter === 'available' && !(stock === null || stock === undefined || stock === '' || stockNumber > 0)) return false;
      return true;
    });
  }, [keyword, rows, statusFilter, stockFilter, typeFilter]);

  const watchedProductId = Form.useWatch('product_id', form);
  const watchedLimit = Form.useWatch('limit_per_user', form);
  const watchedFulfillment = Form.useWatch('fulfillment_type', form);
  const savedEditing = rows.find((row) => String(row.product_id) === String(watchedProductId || editing?.product_id || ''));
  const savedLimit = Number(savedEditing?.limit_per_user || 0);
  const currentLimit = Number(watchedLimit || 0);
  const currentRound = Math.max(1, Number(savedEditing?.limit_round || editing?.limit_round || 1));
  const showLimitRoundPanel = currentLimit > 0 || savedLimit > 0;
  const canStartLimitRound = Boolean(savedEditing && savedLimit > 0);
  const limitRoundText = canStartLimitRound
    ? `第 ${currentRound} 轮 · 每人限购 ${Math.floor(savedLimit)} 件`
    : '保存后可开启新一轮限购';

  const open = (row = {}) => {
    form.resetFields();
    setEditing(row);
    const isLateOffset = Number(row.late_offset_enabled) === 1;
    form.setFieldsValue({
      product_id: row.product_id || '',
      product_name: row.product_name || '',
      bob_amount: row.bob_amount ?? null,
      stock: row.stock ?? null,
      limit_per_user: Number(row.limit_per_user || 0) > 0 ? Number(row.limit_per_user) : null,
      status: row.status || 'on',
      cdk_enabled: Number(row.cdk_enabled) === 1,
      fulfillment_type: isLateOffset ? 'late_offset' : 'standard',
      late_offset_max_minutes: row.late_offset_max_minutes ?? 10,
      publish_to_group: false,
      sort: row.sort ?? null,
      image_url: row.image_url || '',
      remark: row.remark || '',
    });
  };

  const save = async (values) => {
    if (saving) return;
    setSaving(true);
    const isLateOffset = values.fulfillment_type === 'late_offset';
    const { fulfillment_type: _ft, cdk_enabled: rawCdkEnabled, ...rest } = values;
    try {
      await api('/admin/mall/self/products', {
        method: 'POST',
        body: {
          ...rest,
          limit_per_user: rest.limit_per_user ?? 0,
          ...(canCdk ? { cdk_enabled: rawCdkEnabled ? 1 : 0 } : {}),
          late_offset_enabled: isLateOffset ? 1 : 0,
          late_offset_max_minutes: isLateOffset ? rest.late_offset_max_minutes : null,
          publish_to_group: rest.publish_to_group ? 1 : 0,
        },
      });
      message.success('商品已保存');
      setEditing(null);
      load().catch((e) => message.error(e?.message || '商品列表刷新失败'));
    } catch (err) {
      message.error(err?.message || '商品保存失败');
    } finally {
      setSaving(false);
    }
  };

  const startLimitRound = () => {
    if (!savedEditing) return message.warning('请先保存商品');
    if (savedLimit <= 0) return message.warning('未启用限购');
    modal.confirm({
      title: '开启新一轮限购？',
      content: `${savedEditing.product_name || savedEditing.product_id}：历史订单保留，限购计数归零。`,
      okText: '确认开启',
      cancelText: '取消',
      onOk: async () => {
        const data = await api('/admin/mall/self/products/limit-round', { method: 'POST', body: { product_id: savedEditing.product_id } });
        const nextRow = data.data || savedEditing;
        setEditing(nextRow);
        form.setFieldsValue({
          ...nextRow,
          limit_per_user: Number(nextRow.limit_per_user || 0) > 0 ? Number(nextRow.limit_per_user) : null,
          cdk_enabled: Number(nextRow.cdk_enabled) === 1,
          fulfillment_type: Number(nextRow.late_offset_enabled) === 1 ? 'late_offset' : 'standard',
          late_offset_max_minutes: nextRow.late_offset_max_minutes ?? 10,
          stock: nextRow.stock ?? null,
        });
        await load();
        message.success('已开启新一轮限购');
      },
    });
  };

  const remove = (row) => modal.confirm({
    title: '删除商品',
    content: `确认删除「${row.product_name}」？`,
    okText: '删除',
    cancelText: '取消',
    okButtonProps: { danger: true },
    onOk: async () => {
      await api('/admin/mall/self/products/delete', { method: 'POST', body: { product_id: row.product_id } });
      message.success('已删除');
      load();
    },
  });

  const selectedRows = rows.filter((row) => selected.includes(row.product_id));

  const batchSetStatus = (status) => {
    if (!selectedRows.length) return;
    modal.confirm({
      title: status === 'on' ? '批量上架' : '批量下架',
      content: `共 ${selectedRows.length} 个商品。`,
      okText: '确认',
      cancelText: '取消',
      onOk: async () => {
        await Promise.all(selectedRows.map((row) => {
          const { cdk_enabled: rowCdkEnabled, ...safeRow } = row;
          return api('/admin/mall/self/products', {
            method: 'POST',
            body: {
              ...safeRow,
              status,
              ...(canCdk ? { cdk_enabled: Number(rowCdkEnabled) === 1 ? 1 : 0 } : {}),
              late_offset_enabled: Number(row.late_offset_enabled) === 1 ? 1 : 0,
              late_offset_max_minutes: row.late_offset_max_minutes ?? null,
            },
          });
        }));
        message.success(status === 'on' ? '已批量上架' : '已批量下架');
        setSelected([]);
        await load();
      },
    });
  };

  const batchRemove = () => {
    if (!selectedRows.length) return;
    modal.confirm({
      title: '批量删除商品',
      content: `确认删除选中的 ${selectedRows.length} 个商品？不可撤销。`,
      okText: '删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        await Promise.all(selectedRows.map((row) => api('/admin/mall/self/products/delete', { method: 'POST', body: { product_id: row.product_id } })));
        message.success('已批量删除');
        setSelected([]);
        await load();
      },
    });
  };

  return <Space direction="vertical" style={{ width: '100%' }} size={12}>
    <MallOpeningBar canEdit={canEdit} />
    <Card>
      <Space direction="vertical" style={{ width: '100%' }} size={12}>
        <DataToolbar
          keyword={keyword}
          onKeyword={setKeyword}
          onRefresh={load}
          onCreate={canEdit ? () => open({ product_id: `P${Date.now().toString(36).toUpperCase()}`, status: 'on', cdk_enabled: false }) : null}
          createText="新增商品"
          searchPlaceholder="搜索商品名称 / ID"
        >
          <Select value={statusFilter} onChange={setStatusFilter} style={{ width: 112 }} options={[{ value: 'all', label: '全部状态' }, { value: 'on', label: '上架' }, { value: 'off', label: '下架' }]} />
          <Select value={typeFilter} onChange={setTypeFilter} style={{ width: 124 }} options={[{ value: 'all', label: '全部核销' }, { value: 'standard', label: '常规核销' }, { value: 'late_offset', label: '迟到抵扣' }]} />
          <Select value={stockFilter} onChange={setStockFilter} style={{ width: 118 }} options={[{ value: 'all', label: '全部库存' }, { value: 'available', label: '有库存' }, { value: 'empty', label: '已售罄' }, { value: 'limited', label: '限库存' }]} />
          {selected.length > 0 && <>
            <Tag color="blue">已选 {selected.length}</Tag>
            {canEdit && <Button onClick={() => batchSetStatus('on')}>上架</Button>}
            {canEdit && <Button onClick={() => batchSetStatus('off')}>下架</Button>}
            {canDelete && <Button danger onClick={batchRemove}>删除</Button>}
            <Button onClick={() => setSelected([])}>取消</Button>
          </>}
        </DataToolbar>
        <Table
          rowKey="product_id"
          loading={loading}
          dataSource={filteredRows}
          rowSelection={{ selectedRowKeys: selected, onChange: setSelected, preserveSelectedRowKeys: true }}
          scroll={{ x: 960 }}
          columns={[
            { title: '图片', dataIndex: 'image_url', width: 76, render: (url) => url ? <Image src={url} width={44} height={44} style={{ objectFit: 'cover', borderRadius: 8 }} /> : '-' },
            {
              title: '商品',
              dataIndex: 'product_name',
              render: (v, r) => (
                <div className="product-cell-main">
                  <Space size={6} wrap>
                    <Typography.Text strong>{v}</Typography.Text>
                    {Number(r.late_offset_enabled) === 1 && <Tag color="gold">迟到抵扣 ≤{Number(r.late_offset_max_minutes || 0)}分</Tag>}
                    {canCdk && Number(r.cdk_enabled) === 1 && <Tag>CDK</Tag>}
                  </Space>
                  <Typography.Text type="secondary" className="product-cell-id">{r.product_id}</Typography.Text>
                </div>
              ),
            },
            { title: '售价', dataIndex: 'bob_amount', width: 120, render: amountText },
            { title: '库存', width: 90, render: (_, r) => r.stock ?? '不限' },
            { title: '限购', width: 150, render: (_, r) => Number(r.limit_per_user) > 0 ? `每人 ${Number(r.limit_per_user)} · 第 ${Math.max(1, Number(r.limit_round || 1))} 轮` : '不限' },
            { title: '状态', dataIndex: 'status', width: 84, render: (v) => <Tag color={v === 'on' ? 'success' : 'default'}>{v === 'on' ? '上架' : '下架'}</Tag> },
            { title: '排序', dataIndex: 'sort', width: 84, sorter: (a, b) => Number(a.sort || 0) - Number(b.sort || 0), render: (v) => v ?? '-' },
            { title: '操作', fixed: 'right', width: 116, render: (_, r) => <Space size={4}>{canEdit && <Button type="link" size="small" onClick={() => open(r)}>编辑</Button>}{canDelete && <Button type="link" size="small" danger onClick={() => remove(r)}>删除</Button>}</Space> },
          ]}
        />
      </Space>
    </Card>

    <Drawer
      title={<div className="product-drawer-title">
        <span>{savedEditing ? '编辑商品' : '新增商品'}</span>
        {editing?.product_id && <span className="product-drawer-id">{editing.product_id}</span>}
      </div>}
      open={Boolean(editing)}
      onClose={() => { if (saving) return; setEditing(null); form.resetFields(); }}
      width={580}
      className="product-edit-drawer"
      footer={<div className="product-drawer-footer">
        <Button disabled={saving} onClick={() => { if (saving) return; setEditing(null); form.resetFields(); }}>取消</Button>
        <Button type="primary" loading={saving} onClick={() => form.submit()}>保存商品</Button>
      </div>}
    >
      <Form form={form} layout="vertical" disabled={saving} onFinish={save} className="product-edit-form">
        <Form.Item name="product_id" hidden rules={[{ required: true }]}><Input /></Form.Item>
        <Form.Item name="fulfillment_type" hidden><Input /></Form.Item>

        <div className="product-form-section">
          <div className="product-form-section-title">基础信息</div>
          <div className="product-hero-row">
            <Form.Item name="image_url" style={{ marginBottom: 0 }}>
              <ProductImageEditor compact disabled={saving} />
            </Form.Item>
            <div className="product-hero-fields">
              <Form.Item label="商品名称" name="product_name" rules={[{ required: true, message: '请输入商品名称' }]}>
                <Input placeholder="输入商品名称" />
              </Form.Item>
              <Form.Item label="售价" name="bob_amount" rules={[{ required: true, message: '请输入售价' }]} style={{ marginBottom: 0 }}>
                <InputNumber min={1} precision={0} style={{ width: '100%' }} addonAfter="BOB 币" />
              </Form.Item>
            </div>
          </div>
          <Form.Item label="备注" name="remark" style={{ marginTop: 14, marginBottom: 0 }}>
            <Input.TextArea rows={2} placeholder="选填，展示在商品卡片上" />
          </Form.Item>
        </div>

        <div className="product-form-section">
          <div className="product-form-section-title">库存与限购</div>
          <div className="product-form-grid-2">
            <Form.Item label="库存" name="stock" style={{ marginBottom: showLimitRoundPanel ? 10 : 0 }}>
              <InputNumber min={0} precision={0} style={{ width: '100%' }} placeholder="不限" />
            </Form.Item>
            <Form.Item label="每人限购" name="limit_per_user" style={{ marginBottom: showLimitRoundPanel ? 10 : 0 }}>
              <InputNumber min={0} precision={0} style={{ width: '100%' }} placeholder="不限" />
            </Form.Item>
          </div>
          {showLimitRoundPanel && (
            <div className="product-limit-round-panel">
              <div>
                <div className="product-limit-round-title">限购轮次</div>
                <div className="product-limit-round-text">{limitRoundText}</div>
              </div>
              <Button size="small" disabled={!canStartLimitRound || saving} onClick={startLimitRound}>开启新一轮</Button>
            </div>
          )}
        </div>

        <div className="product-form-section">
          <div className="product-form-section-title">核销方式</div>
          <div className="fulfillment-card-grid" role="radiogroup" aria-label="核销方式">
            <button
              type="button"
              role="radio"
              disabled={saving}
              aria-checked={watchedFulfillment !== 'late_offset'}
              className={`fulfillment-card${watchedFulfillment !== 'late_offset' ? ' is-active' : ''}`}
              onClick={() => !saving && form.setFieldValue('fulfillment_type', 'standard')}
            >
              <span className="fulfillment-card-icon"><QrcodeOutlined /></span>
              <span className="fulfillment-card-body">
                <span className="fulfillment-card-title">常规核销</span>
                <span className="fulfillment-card-desc">扫码或人工核销</span>
              </span>
              <span className="fulfillment-card-dot" aria-hidden="true" />
            </button>
            <button
              type="button"
              role="radio"
              disabled={saving}
              aria-checked={watchedFulfillment === 'late_offset'}
              className={`fulfillment-card${watchedFulfillment === 'late_offset' ? ' is-active' : ''}`}
              onClick={() => !saving && form.setFieldValue('fulfillment_type', 'late_offset')}
            >
              <span className="fulfillment-card-icon"><CalendarOutlined /></span>
              <span className="fulfillment-card-body">
                <span className="fulfillment-card-title">迟到自动抵扣</span>
                <span className="fulfillment-card-desc">自助修正钉钉迟到</span>
              </span>
              <span className="fulfillment-card-dot" aria-hidden="true" />
            </button>
          </div>
          {watchedFulfillment === 'late_offset' && (
            <div className="product-fulfillment-panel">
              <Form.Item
                label="单次最高抵扣"
                name="late_offset_max_minutes"
                rules={[{ required: true, message: '请输入 1–240 分钟' }]}
                style={{ marginBottom: 0, flex: '0 0 180px' }}
              >
                <InputNumber min={1} max={240} precision={0} style={{ width: '100%' }} addonAfter="分钟" />
              </Form.Item>
              {canOpenAttendance && (
                <Button
                  type="link"
                  style={{ paddingInline: 0 }}
                  href="/admin/home#attendance/lateOffset"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  新标签查看抵扣窗口 ↗
                </Button>
              )}
            </div>
          )}
        </div>

        <div className="product-form-section">
          <div className="product-form-section-title">上架与发布</div>
          <div className="product-form-grid-publish">
            <Form.Item label="状态" name="status"><Select options={[{ value: 'on', label: '上架' }, { value: 'off', label: '下架' }]} /></Form.Item>
            <Form.Item label="排序" name="sort"><InputNumber precision={0} style={{ width: '100%' }} placeholder="默认" /></Form.Item>
            {canCdk && <Form.Item label="允许 CDK" name="cdk_enabled" valuePropName="checked"><Switch /></Form.Item>}
            <Form.Item label="通知到群" name="publish_to_group" valuePropName="checked"><Switch /></Form.Item>
          </div>
        </div>
      </Form>
    </Drawer>
  </Space>;
}

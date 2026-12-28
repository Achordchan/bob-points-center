import { useEffect, useRef, useState } from 'react';
import dayjs from 'dayjs';
import { Alert, App, Button, Card, Col, DatePicker, Descriptions, Drawer, Form, Image, Input, InputNumber, Modal, Row, Select, Space, Statistic, Table, Tabs, Tag, Typography } from 'antd';
import { api, qs } from '../api.js';
import DataToolbar from '../components/DataToolbar.jsx';
import ProductImageEditor from '../components/ProductImageEditor.jsx';
import LazyRichTextEditor from '../components/LazyRichTextEditor.jsx';
import { amountText, formatTs, localTablePagination } from '../utils.js';
import { hasPermission } from '../permissions.js';
import { resolveTabKey } from '../utils/navHash.js';
import { hasRichTextContent } from '../utils/richText.js';

const redPacketStatusText = { pending: '待开始', scheduled: '倒计时中', active: '进行中', ended: '已结束', cancelled: '已取消' };
const charityStatusText = { active: '启用', paused: '暂停', archived: '归档' };
const executionStatusText = { pending: '待执行', in_progress: '执行中', completed: '已完成' };

function statusText(map, value) {
  return map[value] || value || '-';
}

function isCurrentRedPacketStatus(value) {
  return ['pending', 'scheduled', 'active'].includes(String(value || ''));
}

function packetClaimUser(row) {
  const name = String(row?.name || '').trim();
  const userid = String(row?.userid || '').trim();
  if (name && userid) return `${name} (${userid})`;
  return name || userid || '-';
}

function RedPackets({ me }) {
  const { message, modal } = App.useApp();
  const canEdit = hasPermission(me, 'activities:edit');
  const [status, setStatus] = useState(null);
  const [history, setHistory] = useState([]);
  const [detail, setDetail] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [form] = Form.useForm();
  const load = async () => { const statusResp = await api('/admin/red-packet/status'); setStatus(statusResp.data ? { ...statusResp.data, claimed_count: statusResp.claimed_count, server_time: statusResp.server_time } : null); setHistory((await api('/admin/red-packet/history')).data || []); };
  useEffect(() => { load().catch((e) => message.error(e.message)); }, []);
  const start = async (values) => {
    if (submitting) return;
    setSubmitting(true);
    try {
      await api('/admin/red-packet/start', { method: 'POST', body: values });
      message.success('红包活动已创建');
      form.resetFields();
      load().catch((e) => message.error(e?.message || '红包列表刷新失败'));
    } catch (err) {
      message.error(err?.message || '创建红包失败');
    } finally {
      setSubmitting(false);
    }
  };
  const clear = () => modal.confirm({ title: '清空红包历史', content: '清空后无法恢复。', okButtonProps: { danger: true }, onOk: async () => { await api('/admin/red-packet/history/clear', { method: 'POST' }); message.success('已清空'); load(); } });
  const remove = (row) => modal.confirm({ title: '删除红包活动', content: `确认删除红包活动 #${row.id}？该活动及领取明细会被删除。`, okText: '确认删除', cancelText: '取消', okButtonProps: { danger: true }, onOk: async () => { await api('/admin/red-packet/history/delete', { method: 'POST', body: { activity_id: row.id } }); message.success('已删除'); if (detail?.id === row.id) setDetail(null); load(); } });
  return <Space direction="vertical" style={{ width: '100%' }} size={12}>
    <Card
      size="small"
      title={<Space size={8}><span>发起红包</span><Tag color={status?.status === 'active' ? 'green' : 'default'}>{isCurrentRedPacketStatus(status?.status) ? statusText(redPacketStatusText, status.status) : '未开始'}</Tag></Space>}
      extra={<Space><Button onClick={() => load().catch((e) => message.error(e?.message || '刷新失败'))}>刷新</Button>{canEdit && <Button type="primary" loading={submitting} disabled={submitting} onClick={() => form.submit()}>创建并开始</Button>}</Space>}
    >
      <Form form={form} layout="vertical" disabled={!canEdit || submitting} onFinish={start}>
        <Row gutter={[12, 0]}>
          <Col xs={12} md={4}><Form.Item name="total_amount" label="总金额" rules={[{ required: true, message: '请输入总金额' }]} style={{ marginBottom: 0 }}><InputNumber min={1} precision={0} addonAfter="BOB" style={{ width: '100%' }} /></Form.Item></Col>
          <Col xs={12} md={4}><Form.Item name="total_count" label="红包个数" rules={[{ required: true, message: '请输入个数' }]} style={{ marginBottom: 0 }}><InputNumber min={1} precision={0} addonAfter="份" style={{ width: '100%' }} /></Form.Item></Col>
          <Col xs={12} md={4}><Form.Item name="countdown_seconds" label="开抢倒计时" rules={[{ required: true, message: '请输入倒计时' }]} style={{ marginBottom: 0 }}><InputNumber min={0} precision={0} addonAfter="秒" style={{ width: '100%' }} /></Form.Item></Col>
          <Col xs={12} md={4}><Form.Item name="duration_minutes" label="持续时长" rules={[{ required: true, message: '请输入时长' }]} style={{ marginBottom: 0 }}><InputNumber min={1} precision={0} addonAfter="分" style={{ width: '100%' }} /></Form.Item></Col>
          <Col xs={24} md={8}><Form.Item name="sponsor" label="赞助人（选填）" style={{ marginBottom: 0 }}><Input placeholder="展示在红包封面" readOnly={!canEdit} /></Form.Item></Col>
        </Row>
      </Form>
    </Card>
    <Card>
      <DataToolbar onRefresh={load}>{me?.isSuperAdmin && <Button danger onClick={clear}>清空历史</Button>}</DataToolbar>
      <Table rowKey="id" dataSource={history} pagination={localTablePagination('个活动')} scroll={{ x: 920 }} columns={[
        { title: 'ID', dataIndex: 'id', width: 64 },
        { title: '创建时间', dataIndex: 'created_at', width: 165, render: formatTs },
        { title: '总额', dataIndex: 'total_amount', width: 110, render: amountText },
        { title: '已抢 / 份数', width: 110, render: (_, r) => `${r.claimed_count || 0} / ${r.total_count || 0}` },
        { title: '状态', dataIndex: 'status', width: 96, render: (v) => <Tag color={v === 'active' ? 'green' : v === 'scheduled' ? 'blue' : 'default'}>{statusText(redPacketStatusText, v)}</Tag> },
        { title: '赞助人', dataIndex: 'sponsor', ellipsis: true, render: (v) => v || '-' },
        { title: '操作', fixed: 'right', width: 116, render: (_, r) => <Space size={4}><Button type="link" size="small" onClick={() => setDetail(r)}>详情</Button>{me?.isSuperAdmin && <Button type="link" size="small" danger onClick={() => remove(r)}>删除</Button>}</Space> },
      ]} />
    </Card>
    <Drawer title="红包详情" open={Boolean(detail)} onClose={() => setDetail(null)} width={720}>
      {detail && <Space direction="vertical" style={{ width: '100%' }} size={12}>
        <Descriptions bordered column={1} size="small" items={[
          { key: 'id', label: '活动ID', children: detail.id },
          { key: 'created', label: '创建时间', children: formatTs(detail.created_at) },
          { key: 'start', label: '发起时间', children: formatTs(detail.start_at) },
          { key: 'end', label: '结束时间', children: formatTs(detail.end_at) },
          { key: 'amount', label: '总额', children: amountText(detail.total_amount) },
          { key: 'count', label: '份数', children: `${detail.claimed_count || 0}/${detail.total_count || 0}` },
          { key: 'status', label: '状态', children: statusText(redPacketStatusText, detail.status) },
          { key: 'sponsor', label: '赞助人', children: detail.sponsor || '-' },
        ]} />
        <Table
          rowKey={(row) => `${row.userid || 'unknown'}_${row.claimed_at || 0}_${row.amount || 0}`}
          size="small"
          pagination={localTablePagination('条记录', 8)}
          dataSource={detail.claimed_items || []}
          columns={[
            { title: '领取时间', dataIndex: 'claimed_at', render: formatTs },
            { title: '领取人', render: (_, row) => packetClaimUser(row) },
            { title: '金额', dataIndex: 'amount', render: amountText },
          ]}
        />
      </Space>}
    </Drawer>
  </Space>;
}


const auctionStatusText = { scheduled: '待开始', active: '进行中', settled: '已结算', cancelled: '已取消', settling: '待结算' };
const auctionStatusColor = { scheduled: 'blue', active: 'green', settled: 'default', cancelled: 'red', settling: 'orange' };
const auctionBidStateText = { held: '在押', refunded: '已退回', won: '竞得' };
const auctionBidStateColor = { held: 'processing', refunded: 'default', won: 'gold' };

const auctionAdminErrorText = {
  'missing title': '请填写竞拍标题',
  'title too long': '标题最多 80 字',
  'description too long': '活动说明最多 2000 字',
  'image_url too long': '图片地址过长',
  'start_price must be positive integer': '起拍价必须是正整数',
  'start_price too large': '起拍价超出上限',
  'min_increment must be positive integer': '最低加价必须是正整数',
  'min_increment too large': '最低加价超出上限',
  'invalid start_at': '开始时间无效',
  'start_at is in the past': '开始时间不能早于当前时间',
  'invalid end_at': '结束时间无效',
  'end_at must be at least 60 seconds in the future': '结束时间至少要在 1 分钟后',
  'auction duration must be at least 60 seconds': '竞拍时长至少 1 分钟',
  'anti_snipe_seconds must be between 0 and 600': '防狙击秒数需在 0-600 之间',
  'auction not found': '竞拍不存在，请刷新列表',
  'auction_already_cancelled': '该竞拍已被取消',
  'auction_already_settled': '该竞拍已结束（到期后不可取消，最高出价已锁定）',
  'invalid activity_id': '参数错误：活动 ID 无效',
  concurrent_bid_conflict: '操作冲突，请刷新后重试',
};

function humanizeAuctionAdminError(err) {
  const key = String(err?.message || err || '');
  return auctionAdminErrorText[key] || (Number(err?.status) >= 500 ? '系统繁忙，请稍后再试' : `操作失败：${key}`);
}

function Auctions({ me }) {
  const { message, modal } = App.useApp();
  const canEdit = hasPermission(me, 'activities:edit');
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [statusFilter, setStatusFilter] = useState('');
  const [detail, setDetail] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [cancelling, setCancelling] = useState(null);
  const [cancelReason, setCancelReason] = useState('');
  const [cancelBusy, setCancelBusy] = useState(false);
  const [form] = Form.useForm();

  const load = async (nextStatus = statusFilter) => {
    setLoading(true);
    try {
      const resp = await api(`/admin/auction/list?${qs({ limit: 100, status: nextStatus })}`);
      setRows(resp.data || []);
    } catch (err) {
      message.error(err.message || '竞拍列表加载失败');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load().catch(() => null); }, []);

  const openCreate = () => {
    form.resetFields();
    form.setFieldsValue({
      start_price: 100,
      min_increment: 10,
      range: [dayjs().add(10, 'minute'), dayjs().add(1, 'day')],
      anti_snipe_seconds: 0,
    });
    setCreating(true);
  };

  const submitCreate = async (values) => {
    const [startAt, endAt] = values.range || [];
    if (!startAt || !endAt) {
      message.error('请选择开始与结束时间');
      return;
    }
    try {
      await api('/admin/auction/create', {
        method: 'POST',
        body: {
          title: values.title,
          description: values.description || '',
          image_url: values.image_url || '',
          start_price: values.start_price,
          min_increment: values.min_increment,
          start_at: startAt.unix(),
          end_at: endAt.unix(),
          anti_snipe_seconds: values.anti_snipe_seconds ?? 0,
        },
      });
      message.success('竞拍活动已创建');
      setCreating(false);
      form.resetFields();
      load();
    } catch (err) {
      message.error(humanizeAuctionAdminError(err));
    }
  };

  const openDetail = async (id) => {
    setDetailLoading(true);
    try {
      const resp = await api(`/admin/auction/detail?id=${id}`);
      setDetail(resp.data || null);
    } catch (err) {
      message.error(err.message || '详情加载失败');
    } finally {
      setDetailLoading(false);
    }
  };

  const submitCancel = async () => {
    if (!cancelling) return;
    setCancelBusy(true);
    try {
      await api('/admin/auction/cancel', {
        method: 'POST',
        body: { activity_id: cancelling.id, reason: cancelReason || '' },
      });
      message.success('竞拍已取消，在押金额已退回');
      setCancelling(null);
      setCancelReason('');
      if (detail?.id === cancelling.id) setDetail(null);
      load();
    } catch (err) {
      message.error(humanizeAuctionAdminError(err));
    } finally {
      setCancelBusy(false);
    }
  };

  // 以 effective_status 为准：到期未结算（settling）的活动服务端会拒绝取消，前端直接隐藏入口。
  const canCancelRow = (row) => canEdit && ['scheduled', 'active'].includes(String(row?.effective_status || row?.status || ''));
  const auctionUser = (row) => {
    const name = String(row?.display_name || row?.winner_name || '').trim();
    const userid = String(row?.userid || row?.winner_userid || '').trim();
    if (name && userid && name !== userid) return `${name} (${userid})`;
    return name || userid || '-';
  };

  return <Space direction="vertical" style={{ width: '100%' }} size={12}>
    <DataToolbar
      onRefresh={() => load()}
      onCreate={canEdit ? openCreate : null}
      createText="新建竞拍"
    >
      <Select
        allowClear
        placeholder="状态筛选"
        style={{ width: 140 }}
        value={statusFilter || undefined}
        onChange={(v) => { const next = v || ''; setStatusFilter(next); load(next); }}
        options={Object.entries(auctionStatusText).filter(([k]) => k !== 'settling').map(([k, v]) => ({ value: k, label: v }))}
      />
    </DataToolbar>
    <Table
      rowKey="id"
      loading={loading}
      dataSource={rows}
      pagination={localTablePagination('场竞拍')}
      scroll={{ x: 960 }}
      columns={[
        { title: 'ID', dataIndex: 'id', width: 58 },
        { title: '标题', dataIndex: 'title', ellipsis: true },
        { title: '起拍 / 当前', width: 145, render: (_, r) => `${amountText(r.start_price)} / ${r.current_price === null || r.current_price === undefined ? '-' : amountText(r.current_price)}` },
        { title: '出价', dataIndex: 'bid_count', width: 68 },
        { title: '状态', dataIndex: 'status', width: 84, render: (v, r) => <Tag color={auctionStatusColor[r.effective_status] || auctionStatusColor[v] || 'default'}>{statusText(auctionStatusText, r.effective_status === 'settling' ? 'settling' : v)}</Tag> },
        { title: '结束时间', dataIndex: 'end_at', width: 152, render: formatTs },
        { title: '得主', width: 155, ellipsis: true, render: (_, r) => r.winner_userid ? auctionUser(r) : (r.current_bidder_name ? `${r.current_bidder_name}（领先）` : '-') },
        { title: '操作', fixed: 'right', width: 110, render: (_, r) => <Space size={4}>
          <Button type="link" size="small" onClick={() => openDetail(r.id)}>详情</Button>
          {canCancelRow(r) && <Button type="link" size="small" danger onClick={() => { setCancelling(r); setCancelReason(''); }}>取消</Button>}
        </Space> },
      ]}
    />

    <Modal
      title="新建限时竞拍"
      open={creating}
      onCancel={() => setCreating(false)}
      onOk={() => form.submit()}
      okText="创建"
      cancelText="取消"
      okButtonProps={{ disabled: !canEdit }}
      width={600}
      destroyOnClose
    >
      <Form form={form} layout="vertical" onFinish={submitCreate}>
        <Form.Item name="title" label="竞拍标题" rules={[{ required: true, whitespace: true, message: '请输入标题' }, { max: 80, message: '标题最多 80 字' }]}>
          <Input placeholder="如：限量周边礼盒" readOnly={!canEdit} />
        </Form.Item>
        <Form.Item name="image_url" label="商品图片">
          <ProductImageEditor compact disabled={!canEdit} />
        </Form.Item>
        <Row gutter={[12, 0]}>
          <Col span={12}><Form.Item name="start_price" label="起拍价（BOB 币）" rules={[{ required: true, message: '请输入起拍价' }]}><InputNumber min={1} precision={0} style={{ width: '100%' }} disabled={!canEdit} /></Form.Item></Col>
          <Col span={12}><Form.Item name="min_increment" label="最低加价幅度（BOB 币）" rules={[{ required: true, message: '请输入加价幅度' }]}><InputNumber min={1} precision={0} style={{ width: '100%' }} disabled={!canEdit} /></Form.Item></Col>
          <Col span={24}><Form.Item name="range" label="起止时间" rules={[{ required: true, message: '请选择起止时间' }]}>
            <DatePicker.RangePicker
              showTime={{ format: 'HH:mm' }}
              format="YYYY-MM-DD HH:mm"
              style={{ width: '100%' }}
              disabled={!canEdit}
              disabledDate={(d) => d && d.isBefore(dayjs().subtract(1, 'day'))}
              disabledTime={(current, type) => {
                const now = dayjs();
                if (!current || !current.isSame(now, 'day')) return {};
                if (type === 'start') {
                  return {
                    disabledHours: () => Array.from({ length: now.hour() }, (_, i) => i),
                    disabledMinutes: (selectedHour) => selectedHour === now.hour()
                      ? Array.from({ length: now.minute() }, (_, i) => i)
                      : [],
                  };
                }
                return {};
              }}
            />
          </Form.Item></Col>
          <Col span={12}><Form.Item name="anti_snipe_seconds" label="防狙击秒数（0 关闭）" extra="结束前该秒数内出价会顺延结束时间"><InputNumber min={0} max={600} precision={0} style={{ width: '100%' }} disabled={!canEdit} /></Form.Item></Col>
        </Row>
        <Form.Item name="description" label="活动说明">
          <Input.TextArea rows={3} maxLength={2000} readOnly={!canEdit} placeholder="可填写商品介绍、领取方式等" />
        </Form.Item>
      </Form>
    </Modal>

    <Modal
      title={`取消竞拍 #${cancelling?.id ?? ''}`}
      open={Boolean(cancelling)}
      onCancel={() => { setCancelling(null); setCancelReason(''); }}
      onOk={submitCancel}
      okText="确认取消"
      cancelText="返回"
      okButtonProps={{ danger: true, loading: cancelBusy }}
      destroyOnClose
    >
      {cancelling?.current_price ? <Alert type="warning" showIcon style={{ marginBottom: 12 }} message={`当前已有在押出价 ${cancelling.current_price} BOB 币，取消后将全额退回出价人余额。`} /> : null}
      <Input placeholder="取消原因（可选，最多 200 字）" maxLength={200} value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} />
    </Modal>

    <Drawer title={`竞拍详情 #${detail?.id ?? ''}`} open={Boolean(detail)} onClose={() => setDetail(null)} width={760}>
      {detail && <Space direction="vertical" style={{ width: '100%' }} size={12}>
        <Descriptions bordered size="small" column={2} items={[
          { key: 'title', label: '标题', span: 2, children: detail.title },
          { key: 'status', label: '状态', children: <Tag color={auctionStatusColor[detail.effective_status] || auctionStatusColor[detail.status] || 'default'}>{statusText(auctionStatusText, detail.effective_status === 'settling' ? 'settling' : detail.status)}</Tag> },
          { key: 'bids', label: '出价次数', children: detail.bid_count },
          { key: 'start_price', label: '起拍价', children: amountText(detail.start_price) },
          { key: 'min_increment', label: '最低加价', children: amountText(detail.min_increment) },
          { key: 'start', label: '开始时间', children: formatTs(detail.start_at) },
          { key: 'end', label: '结束时间', children: formatTs(detail.end_at) },
          { key: 'anti', label: '防狙击', children: Number(detail.anti_snipe_seconds) > 0 ? `${detail.anti_snipe_seconds} 秒` : '关闭' },
          { key: 'current', label: '当前价', children: detail.current_price === null || detail.current_price === undefined ? '-' : amountText(detail.current_price) },
          { key: 'leader', label: '当前领先', children: detail.current_bidder_name ? `${detail.current_bidder_name} (${detail.current_bid_userid})` : '-' },
          { key: 'winner', label: '得主', children: detail.winner_userid ? `${detail.winner_name || '-'} (${detail.winner_userid})` : (detail.status === 'settled' ? '流拍' : '-') },
          { key: 'final', label: '成交价', children: detail.final_price === null || detail.final_price === undefined ? '-' : amountText(detail.final_price) },
          { key: 'settled', label: '结算时间', children: formatTs(detail.settled_at) },
          { key: 'redeem', label: '领取单号', children: detail.winner_userid ? `AUCTION_${detail.id}（用户端出示核销二维码，扫码即完成发放）` : '-' },
          { key: 'cancel', label: '取消原因', children: detail.cancel_reason || '-' },
          { key: 'created', label: '创建人', span: 2, children: detail.created_name ? `${detail.created_name} (${detail.created_by})` : '-' },
        ]} />
        {detail.description ? <Card size="small" title="活动说明"><div style={{ whiteSpace: 'pre-wrap' }}>{detail.description}</div></Card> : null}
        <Card size="small" title={`出价记录（最近 ${Array.isArray(detail.bids) ? detail.bids.length : 0} 条）`}>
          <Table
            rowKey="id"
            size="small"
            loading={detailLoading}
            dataSource={detail.bids || []}
            pagination={localTablePagination('条出价', 10)}
            columns={[
              { title: '出价时间', dataIndex: 'created_at', render: formatTs, width: 170 },
              { title: '出价人', render: (_, r) => auctionUser(r), width: 200 },
              { title: '金额', dataIndex: 'amount', render: amountText, width: 120 },
              { title: '状态', dataIndex: 'state', width: 100, render: (v) => <Tag color={auctionBidStateColor[v] || 'default'}>{statusText(auctionBidStateText, v)}</Tag> },
            ]}
          />
        </Card>
        {canCancelRow(detail) && <Button danger block onClick={() => { setCancelling(detail); setCancelReason(''); }}>取消竞拍并退押</Button>}
      </Space>}
    </Drawer>
  </Space>;
}

function Charity({ me }) {
  const { message } = App.useApp();
  const canEdit = hasPermission(me, 'activities:edit');
  const [projects, setProjects] = useState([]);
  const [contribs, setContribs] = useState([]);
  const [contribSummary, setContribSummary] = useState(null);
  const [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState(null);
  const [projectFilter, setProjectFilter] = useState('');
  const contribReqIdRef = useRef(0);
  const [form] = Form.useForm();
  const loadProjects = async () => setProjects((await api('/admin/charity/projects')).data || []);
  const loadContribs = async () => {
    const reqId = ++contribReqIdRef.current;
    try {
      const resp = await api(`/admin/charity/contributions?${qs({ limit: 200, project_id: projectFilter })}`);
      if (reqId !== contribReqIdRef.current) return;
      setContribs(resp.data || []);
      setContribSummary(resp.summary || { total_bob_amount: 0, donor_count: 0, contribution_count: 0 });
    } catch (err) {
      if (reqId === contribReqIdRef.current) {
        setContribs([]);
        setContribSummary(null);
        message.error(err?.message || '助力记录加载失败');
      }
    }
  };
  useEffect(() => { loadProjects().catch((e) => message.error(e.message)); }, []);
  useEffect(() => { loadContribs(); }, [projectFilter]);
  const open = (row = {}) => {
    setEditing(row);
  };
  useEffect(() => {
    if (!editing) {
      form.resetFields();
      return;
    }
    form.resetFields();
    form.setFieldsValue({
      ...editing,
      tier_options: Array.isArray(editing.tier_options) ? editing.tier_options.join(',') : (editing.tier_options || '10,20,50,100'),
    });
  }, [editing, form]);
  const save = async (values) => {
    if (saving) return;
    setSaving(true);
    try {
      await api('/admin/charity/projects/save', { method: 'POST', body: values });
      message.success('公益项目已保存');
      setEditing(null);
      form.resetFields();
      loadProjects().catch((e) => message.error(e?.message || '公益项目刷新失败'));
      loadContribs();
    } catch (err) {
      message.error(err?.message || '公益项目保存失败');
    } finally {
      setSaving(false);
    }
  };
  return <Space direction="vertical" style={{ width: '100%' }} size={12}>
    <Card>
      <DataToolbar onRefresh={() => { loadProjects(); loadContribs(); }} onCreate={canEdit ? () => open({ project_id: `CHARITY_${Date.now().toString(36).toUpperCase()}`, status: 'active', execution_status: 'pending' }) : null} createText="新增公益项目" />
      <Table
        rowKey="project_id"
        dataSource={projects}
        pagination={localTablePagination('个项目')}
        scroll={{ x: 920 }}
        columns={[
          {
            title: '公益项目',
            render: (_, r) => (
              <div className="order-product-cell">
                {r.cover_image_url ? <Image src={r.cover_image_url} width={40} height={40} className="order-product-thumb" /> : <div className="order-product-thumb-fallback">益</div>}
                <div className="order-person-cell">
                  <Typography.Text strong>{r.project_name || '-'}</Typography.Text>
                  <Typography.Text type="secondary" className="order-cell-mono">{r.project_id}</Typography.Text>
                </div>
              </div>
            ),
          },
          {
            title: '助力进度',
            width: 205,
            render: (_, r) => (
              <Space size={6} wrap>
                <span><strong>{amountText(r.total_bob_amount)}</strong> / {amountText(r.target_bob_amount)}</span>
                {r.goal_reached ? <Tag color="green">已达标</Tag> : <Tag>未达标</Tag>}
              </Space>
            ),
          },
          { title: '参与', width: 120, render: (_, r) => `${Number(r.donor_count || 0)} 人 · ${Number(r.contribution_count || 0)} 次` },
          { title: '排序', dataIndex: 'sort', width: 68, render: (v) => v ?? '-' },
          { title: '状态', dataIndex: 'status', width: 80, render: (v) => <Tag color={v === 'active' ? 'green' : 'default'}>{statusText(charityStatusText, v)}</Tag> },
          { title: '执行', dataIndex: 'execution_status', width: 88, render: (v) => <Tag color={v === 'completed' ? 'green' : v === 'in_progress' ? 'blue' : 'default'}>{statusText(executionStatusText, v)}</Tag> },
          { title: '操作', fixed: 'right', width: 72, render: (_, r) => canEdit ? <Button type="link" size="small" onClick={() => open(r)}>编辑</Button> : '-' },
        ]}
      />
    </Card>
    <Card size="small" title="助力记录" extra={<Select allowClear placeholder="项目筛选" style={{ width: 220 }} value={projectFilter || undefined} onChange={(v) => setProjectFilter(v || '')} options={projects.map((p) => ({ value: p.project_id, label: p.project_name }))} />}>
      <Row gutter={[16, 16]} style={{ marginBottom: 12 }}>
        <Col xs={8}><Statistic title="累计 BOB 币" value={contribSummary ? Number(contribSummary.total_bob_amount || 0) : '-'} /></Col>
        <Col xs={8}><Statistic title="助力人数" value={contribSummary ? Number(contribSummary.donor_count || 0) : '-'} /></Col>
        <Col xs={8}><Statistic title="助力次数" value={contribSummary ? Number(contribSummary.contribution_count || 0) : '-'} /></Col>
      </Row>
      <Table rowKey="id" size="small" dataSource={contribs} pagination={localTablePagination('条记录')} columns={[{ title: '时间', dataIndex: 'created_at', render: formatTs }, { title: '项目', dataIndex: 'project_name' }, { title: '用户', dataIndex: 'user_name_snapshot' }, { title: '金额', dataIndex: 'bob_amount', render: amountText }]} />
    </Card>
    <Drawer
      title={<div className="product-drawer-title"><span>{editing?.created_at ? '编辑公益项目' : '新增公益项目'}</span>{editing?.project_id && <span className="product-drawer-id">{editing.project_id}</span>}</div>}
      open={Boolean(editing)}
      onClose={() => { setEditing(null); }}
      width={640}
      className="product-edit-drawer"
      destroyOnClose
      footer={canEdit ? <div className="product-drawer-footer"><Button disabled={saving} onClick={() => { setEditing(null); }}>取消</Button><Button type="primary" loading={saving} onClick={() => form.submit()}>保存项目</Button></div> : null}
    >
      <Form form={form} layout="vertical" disabled={!canEdit || saving} onFinish={save} className="product-edit-form">
        <Form.Item name="project_id" hidden rules={[{ required: true }]}><Input /></Form.Item>
        <div className="product-form-section">
          <div className="product-form-section-title">基础信息</div>
          <div className="product-hero-row">
            <Form.Item name="cover_image_url" style={{ marginBottom: 0 }}><ProductImageEditor compact disabled={!canEdit || saving} /></Form.Item>
            <div className="product-hero-fields">
              <Form.Item name="project_name" label="项目名称" rules={[{ required: true }]}><Input readOnly={!canEdit} /></Form.Item>
              <Form.Item name="target_bob_amount" label="目标 BOB 币" rules={[{ required: true }]} style={{ marginBottom: 0 }}><InputNumber min={1} style={{ width: '100%' }} /></Form.Item>
            </div>
          </div>
          <div className="product-form-grid-2" style={{ marginTop: 14 }}>
            <Form.Item name="tier_options" label="助力档位" style={{ marginBottom: 0 }}><Input placeholder="10,20,50,100" readOnly={!canEdit} /></Form.Item>
            <Form.Item name="sort" label="排序" style={{ marginBottom: 0 }}><InputNumber min={0} precision={0} style={{ width: '100%' }} placeholder="默认" /></Form.Item>
          </div>
        </div>
        <div className="product-form-section">
          <div className="product-form-section-title">介绍与规则</div>
          <Form.Item
            name="summary"
            label="简介"
            required
            rules={[{
              validator: (_, value) => (hasRichTextContent(value) ? Promise.resolve() : Promise.reject(new Error('请填写项目简介'))),
            }]}
          >
            <LazyRichTextEditor minHeight={140} fallbackRows={4} disabled={!canEdit || saving} />
          </Form.Item>
          <Form.Item
            name="rules_text"
            label="规则"
            required
            rules={[{
              validator: (_, value) => (hasRichTextContent(value) ? Promise.resolve() : Promise.reject(new Error('请填写助力规则'))),
            }]}
            style={{ marginBottom: 0 }}
          >
            <LazyRichTextEditor minHeight={160} fallbackRows={5} disabled={!canEdit || saving} />
          </Form.Item>
        </div>
        <div className="product-form-section">
          <div className="product-form-section-title">状态与执行</div>
          <div className="product-form-grid-2">
            <Form.Item name="status" label="状态"><Select options={[{ value: 'active', label: '启用' }, { value: 'paused', label: '暂停' }, { value: 'archived', label: '归档' }]} /></Form.Item>
            <Form.Item name="execution_status" label="执行状态"><Select options={[{ value: 'pending', label: '待执行' }, { value: 'in_progress', label: '执行中' }, { value: 'completed', label: '已完成' }]} /></Form.Item>
          </div>
          <Form.Item name="execution_note" label="执行说明" style={{ marginBottom: 0 }}><LazyRichTextEditor minHeight={120} fallbackRows={3} disabled={!canEdit || saving} /></Form.Item>
        </div>
      </Form>
    </Drawer>
  </Space>;
}

export default function Activities({ initialTab, onTabChange, ...props }) {
  const validTabs = ['red', 'auction', 'charity'];
  const [activeTab, setActiveTab] = useState(() => resolveTabKey(initialTab, validTabs, 'red'));
  useEffect(() => {
    setActiveTab(resolveTabKey(initialTab, validTabs, 'red'));
  }, [initialTab]);
  const changeTab = (next) => {
    setActiveTab(next);
    onTabChange?.(next);
  };
  return <Tabs className="page-tabs" activeKey={activeTab} onChange={changeTab} items={[{ key: 'red', label: '红包活动', children: <RedPackets {...props} /> }, { key: 'auction', label: '限时竞拍', children: <Card><Auctions {...props} /></Card> }, { key: 'charity', label: '公益助力', children: <Charity {...props} /> }]} />;
}

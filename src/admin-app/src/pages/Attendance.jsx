import { useEffect, useRef, useState } from 'react';
import { Alert, App, Button, Card, Col, Descriptions, Drawer, Form, Input, InputNumber, Row, Select, Space, Statistic, Switch, Table, Tabs, Tag, Typography } from 'antd';
import { api, qs } from '../api.js';
import { amountText, formatTs, localTablePagination } from '../utils.js';
import { hasPermission } from '../permissions.js';
import { resolveTabKey } from '../utils/navHash.js';

const attendanceStatusText = {
  rewarded: '已奖励',
  test_passed: '测试通过',
  skipped: '已跳过',
  error: '异常',
  pending: '待处理',
};
const attendanceCheckTypeText = {
  on_duty: '上班打卡',
  off_duty: '下班打卡',
};
const attendanceSourceText = {
  stream: '实时推送',
  reconcile: '自动补发/对账',
  manual: '手动对账',
  manual_reconcile: '手动对账',
  auto_reconcile: '定时对账',
  audit_seed: '历史补录',
  historical: '历史记录',
};
const attendanceReasonText = {
  disabled: '打卡奖励未开启',
  test_mode: '测试模式（未发币）',
  before_start_date: '早于生效日期',
  off_duty: '下班打卡',
  skipped_off_duty: '下班打卡',
  skip_not_on_duty: '非上班打卡',
  not_on_duty: '非上班打卡',
  late: '迟到',
  skipped_late: '迟到',
  not_in_department: '不在适用部门',
  department_not_allowed: '不在适用部门',
  department_not_matched: '不在适用部门',
  limit_reached: '已达当日上限',
  already_rewarded: '已奖励',
  duplicate: '当日已发放',
  late_offset_applied: '迟到券已抵扣',
  late_offset_pending: '迟到抵扣处理中',
  user_inactive: '员工已离职/停用',
  user_banned: '账号已封禁',
};

const lateOffsetStatusMap = {
  succeeded: { color: 'green', text: '已抵扣' },
  pending: { color: 'orange', text: '处理中' },
  failed: { color: 'red', text: '失败' },
};

function todayDate() {
  const d = new Date();
  const pad = (v) => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function attendanceUser(row) {
  const name = String(row?.user_name_snapshot || row?.user_name || '').trim();
  const userid = String(row?.userid || '').trim();
  if (name && userid && name !== userid) return `${name} (${userid})`;
  return name || userid || '-';
}

function attendanceNote(row) {
  const raw = row?.error_message || row?.skip_reason || row?.reward_reason || '';
  const key = String(raw || '').trim();
  if (attendanceReasonText[key]) return attendanceReasonText[key];
  if (row?.check_type === 'off_duty' && row?.status === 'skipped') return '下班打卡';
  return key || '-';
}

function AttendanceRewardTab({ dingtalk, me }) {
  const { message, modal } = App.useApp();
  const canEdit = hasPermission(me, 'activities:edit');
  const [form] = Form.useForm();
  const [departments, setDepartments] = useState([]);
  const [mode, setMode] = useState('all');
  const [days, setDays] = useState(7);
  const daysRef = useRef(7);
  const [summaryRows, setSummaryRows] = useState([]);
  const [statusLoaded, setStatusLoaded] = useState(false);
  const [statusLoading, setStatusLoading] = useState(false);
  const [deptLoadFailed, setDeptLoadFailed] = useState(false);
  const [detail, setDetail] = useState(null);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const settingsReqIdRef = useRef(0);
  const deptReqIdRef = useRef(0);
  const statusReqIdRef = useRef(0);
  const detailReqIdRef = useRef(0);

  const loadSettings = async () => {
    const reqId = ++settingsReqIdRef.current;
    setLoading(true);
    try {
      const data = await api('/admin/settings/attendance-reward');
      if (reqId !== settingsReqIdRef.current) return;
      const settings = data.data || {};
      form.setFieldsValue(settings);
      setMode(settings.departmentMode || 'all');
      setLoaded(true);
    } catch (err) {
      if (reqId === settingsReqIdRef.current) {
        setLoaded(false);
        message.error(err?.message || '打卡奖励配置加载失败');
      }
    } finally {
      if (reqId === settingsReqIdRef.current) {
        setLoading(false);
      }
    }
  };

  const loadDepartments = async () => {
    const reqId = ++deptReqIdRef.current;
    if (!dingtalk?.connected) {
      setDepartments([]);
      setDeptLoadFailed(false);
      return;
    }
    try {
      const data = await api('/admin/settings/dingtalk/departments');
      if (reqId !== deptReqIdRef.current) return;
      setDepartments(data.data || []);
      setDeptLoadFailed(false);
    } catch (err) {
      if (reqId !== deptReqIdRef.current) return;
      setDeptLoadFailed(true);
      message.warning(err?.message ? `部门列表加载失败：${err.message}` : '部门列表加载失败，可点击重试');
    }
  };

  const loadStatus = async (nextDays = daysRef.current, { clearExisting = false } = {}) => {
    const reqId = ++statusReqIdRef.current;
    setStatusLoading(true);
    if (clearExisting) {
      setSummaryRows([]);
      setStatusLoaded(false);
    }
    try {
      const data = await api(`/admin/settings/attendance-reward/status?days=${nextDays}`);
      if (reqId === statusReqIdRef.current) {
        setSummaryRows(data.data || []);
        setStatusLoaded(true);
      }
    } catch (err) {
      if (reqId === statusReqIdRef.current) {
        setSummaryRows([]);
        setStatusLoaded(false);
        message.error(err?.message || '打卡奖励历史加载失败');
      }
    } finally {
      if (reqId === statusReqIdRef.current) {
        setStatusLoading(false);
      }
    }
  };

  useEffect(() => {
    loadSettings();
    loadStatus(daysRef.current);
  }, []);

  useEffect(() => {
    loadDepartments();
  }, [dingtalk?.connected]);

  const save = async (values) => {
    if (loading || !loaded) return;
    setSaving(true);
    try {
      const result = await api('/admin/settings/attendance-reward', {
        method: 'POST',
        body: { ...values, departmentMode: mode, departmentIds: mode === 'selected' ? values.departmentIds || [] : [] },
      });
      const saved = result.data || {};
      form.setFieldsValue(saved);
      setMode(saved.departmentMode || 'all');
      message.success('打卡奖励已保存');
      await loadStatus(daysRef.current);
    } catch (err) {
      message.error(err.message || '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const resetSettings = () => modal.confirm({
    title: '恢复默认配置？',
    content: '仅重置规则配置，保留历史记录。',
    okText: '确认恢复',
    cancelText: '取消',
    onOk: async () => {
      setSaving(true);
      try {
        await api('/admin/settings/attendance-reward', { method: 'POST', body: { reset: true } });
        message.success('已恢复默认配置');
        await Promise.all([loadSettings(), loadStatus(daysRef.current)]);
      } catch (err) {
        message.error(err?.message || '恢复默认配置失败');
      } finally {
        setSaving(false);
      }
    },
  });

  const changeDays = async (value) => {
    const next = Number(value || 7);
    daysRef.current = next;
    setDays(next);
    await loadStatus(next, { clearExisting: true });
  };

  const openDetail = async (date) => {
    const reqId = ++detailReqIdRef.current;
    try {
      const data = await api(`/admin/settings/attendance-reward/detail?date=${date}`);
      if (reqId === detailReqIdRef.current) {
        setDetail({ date: data.work_date || date, rows: data.rows || [] });
      }
    } catch (err) {
      if (reqId === detailReqIdRef.current) {
        message.error(err?.message || '打卡明细加载失败');
      }
    }
  };

  const closeDetail = () => {
    detailReqIdRef.current += 1;
    setDetail(null);
  };

  const reconcile = (date) => modal.confirm({
    title: '执行打卡对账？',
    content: '按当日打卡补发遗漏奖励（不发钉钉通知）。',
    okText: '确认对账',
    cancelText: '取消',
    onOk: async () => {
      setReconciling(true);
      try {
        await api('/admin/settings/attendance-reward/reconcile', { method: 'POST', body: { date, notify: false } });
        message.success('打卡对账已完成');
        await loadStatus(daysRef.current);
        await openDetail(date);
      } catch (err) {
        message.error(err?.message || '打卡对账失败');
      } finally {
        setReconciling(false);
      }
    },
  });

  const watchedDeptIds = Form.useWatch('departmentIds', form);
  const today = summaryRows.find((row) => row.work_date === todayDate()) || null;
  const detailRows = detail?.rows || [];

  return <Space direction="vertical" style={{ width: '100%' }} size={12}>
    {!dingtalk?.connected && <Alert type="warning" showIcon message="钉钉未连接，部门选择和实时打卡奖励不可用" />}
    <Card title="打卡奖励规则" extra={canEdit ? <Space><Button danger loading={saving} disabled={loading || saving} onClick={resetSettings}>恢复默认</Button><Button type="primary" loading={saving} disabled={loading || !loaded || saving} onClick={() => form.submit()}>保存</Button></Space> : null} loading={loading}>
      <Form form={form} layout="vertical" disabled={!canEdit || saving} onFinish={save} className="attendance-settings-form">
        <Row gutter={[16, 8]} align="middle">
          <Col xs={24} md={8} lg={6}><Form.Item name="enabled" label="启用打卡奖励" valuePropName="checked"><Switch disabled={!canEdit} /></Form.Item></Col>
          <Col xs={24} md={8} lg={6}><Form.Item name="testMode" label="测试模式" valuePropName="checked"><Switch disabled={!canEdit} /></Form.Item></Col>
          <Col xs={24} md={8} lg={6}><Form.Item name="onlyCheckin" label="仅上班打卡" valuePropName="checked"><Switch disabled={!canEdit} /></Form.Item></Col>
          <Col xs={24} md={8} lg={6}><Form.Item name="startDate" label="生效日期"><Input type="date" readOnly={!canEdit} /></Form.Item></Col>
        </Row>
        <Row gutter={[16, 8]}>
          <Col xs={24} sm={12} lg={6}><Form.Item name="workStartTime" label="上班时间"><Input placeholder="08:30" readOnly={!canEdit} /></Form.Item></Col>
          <Col xs={24} sm={12} lg={6}><Form.Item name="lateGraceMinutes" label="宽限分钟数"><InputNumber min={0} precision={0} disabled={!canEdit} style={{ width: '100%' }} /></Form.Item></Col>
          <Col xs={24} sm={12} lg={6}><Form.Item name="maxPerDay" label="每日上限"><InputNumber min={1} precision={0} disabled={!canEdit} style={{ width: '100%' }} /></Form.Item></Col>
          <Col xs={24} sm={12} lg={6}>
            <Form.Item label="奖励范围（BOB）">
              <div className="range-number-pair">
                <Form.Item name="rewardMin" noStyle><InputNumber min={1} precision={0} disabled={!canEdit} style={{ width: '100%' }} placeholder="最小" /></Form.Item>
                <span className="range-number-sep">~</span>
                <Form.Item name="rewardMax" noStyle><InputNumber min={1} precision={0} disabled={!canEdit} style={{ width: '100%' }} placeholder="最大" /></Form.Item>
              </div>
            </Form.Item>
          </Col>
        </Row>
        <Row gutter={[16, 8]}>
          <Col xs={24} md={8} lg={6}><Form.Item label="适用部门"><Select value={mode} onChange={setMode} disabled={!canEdit} options={[{ value: 'all', label: '全部部门' }, { value: 'selected', label: '指定部门' }]} /></Form.Item></Col>
          {mode === 'selected' && (
            <Col xs={24} md={16} lg={10}>
              {dingtalk?.connected ? (
                <Form.Item
                  name="departmentIds"
                  label={deptLoadFailed ? <Space size={8}><span>部门多选</span><Button type="link" size="small" style={{ padding: 0, height: 'auto' }} onClick={loadDepartments}>重试加载部门</Button></Space> : '部门多选'}
                >
                  <Select mode="multiple" disabled={!canEdit || deptLoadFailed} placeholder={deptLoadFailed ? '部门列表加载失败，请点击重试' : '选择部门'} options={departments.map((d) => ({ value: String(d.dept_id), label: `${'　'.repeat(Number(d.depth || 0))}${d.name}` }))} />
                </Form.Item>
              ) : (
                <Form.Item label="已选部门">
                  <Form.Item name="departmentIds" hidden><Input /></Form.Item>
                  <Input
                    readOnly
                    disabled
                    value={Array.isArray(watchedDeptIds) && watchedDeptIds.length ? `已配置 ${watchedDeptIds.length} 个部门（连接钉钉后可编辑）` : '请先连接钉钉以选择部门'}
                  />
                </Form.Item>
              )}
            </Col>
          )}
          <Col xs={24} md={mode === 'selected' ? 24 : 16} lg={mode === 'selected' ? 8 : 12}><Form.Item name="reason" label="奖励理由"><Input placeholder="打卡奖励" readOnly={!canEdit} /></Form.Item></Col>
        </Row>
      </Form>
    </Card>

    <Card title="今日摘要" loading={statusLoading && !statusLoaded} extra={<Button loading={statusLoading} onClick={() => loadStatus(daysRef.current)}>刷新</Button>}>
      <Row gutter={[16, 16]}>
        <Col xs={12} md={5}><Statistic title="已奖励" value={statusLoaded ? Number(today?.rewarded_count || 0) : '-'} /></Col>
        <Col xs={12} md={5}><Statistic title="自动补发" value={statusLoaded ? Number(today?.auto_compensated_count || 0) : '-'} /></Col>
        <Col xs={12} md={5}><Statistic title="已跳过" value={statusLoaded ? Number(today?.skipped_count || 0) : '-'} /></Col>
        <Col xs={12} md={5}><Statistic title="异常" value={statusLoaded ? Number(today?.error_count || 0) : '-'} /></Col>
        <Col xs={24} md={4}><Statistic title="总发放" value={statusLoaded ? Number(today?.total_reward_amount || 0) : '-'} suffix={statusLoaded ? 'BOB' : undefined} /></Col>
      </Row>
    </Card>

    <Card title="打卡奖励历史" extra={<Space><Select value={days} onChange={changeDays} style={{ width: 120 }} options={[{ value: 7, label: '近 7 天' }, { value: 14, label: '近 14 天' }]} /><Button loading={statusLoading} onClick={() => loadStatus(daysRef.current)}>刷新</Button></Space>}>
      <Table rowKey="work_date" loading={statusLoading} dataSource={summaryRows} pagination={localTablePagination('天')} columns={[
        { title: '日期', dataIndex: 'work_date' },
        { title: '总记录', dataIndex: 'total_records' },
        { title: '已奖励', dataIndex: 'rewarded_count' },
        { title: '已跳过', dataIndex: 'skipped_count' },
        { title: '异常', dataIndex: 'error_count', render: (v) => Number(v) > 0 ? <Tag color="red">{v}</Tag> : 0 },
        { title: '自动补发', dataIndex: 'auto_compensated_count' },
        { title: '总发放', dataIndex: 'total_reward_amount', render: amountText },
        { title: '更新时间', dataIndex: 'updated_at', render: formatTs },
        { title: '操作', render: (_, row) => <Space size={4}><Button type="link" size="small" onClick={() => openDetail(row.work_date)}>详情</Button>{canEdit && <Button type="link" size="small" loading={reconciling} onClick={() => reconcile(row.work_date)}>对账补发</Button>}</Space> },
      ]} />
    </Card>

    <Drawer title="打卡奖励明细" open={Boolean(detail)} onClose={closeDetail} width={920} extra={detail && canEdit ? <Button loading={reconciling} onClick={() => reconcile(detail.date)}>对账补发</Button> : null}>
      {detail && <Space direction="vertical" style={{ width: '100%' }} size={12}>
        <Descriptions bordered size="small" column={2} items={[
          { key: 'date', label: '日期', children: detail.date },
          { key: 'count', label: '记录数', children: detailRows.length },
        ]} />
        <Table rowKey={(row) => `${row.userid}_${row.check_time_ms}`} size="small" dataSource={detailRows} pagination={localTablePagination('条记录')} scroll={{ x: 960 }} columns={[
          { title: '打卡时间', dataIndex: 'check_time_text', width: 160 },
          { title: '用户', render: (_, row) => attendanceUser(row), width: 220 },
          { title: '类型', dataIndex: 'check_type', width: 120, render: (v) => attendanceCheckTypeText[v] || v || '-' },
          { title: '来源', dataIndex: 'event_source', width: 130, render: (v) => attendanceSourceText[v] || v || '-' },
          { title: '状态', dataIndex: 'status', width: 110, render: (v) => <Tag color={v === 'rewarded' ? 'green' : v === 'test_passed' ? 'blue' : v === 'error' ? 'red' : 'default'}>{attendanceStatusText[v] || v || '-'}</Tag> },
          { title: '奖励', dataIndex: 'reward_amount', width: 110, render: (v, row) => row.status === 'rewarded' ? amountText(v) : '-' },
          { title: '说明', render: (_, row) => attendanceNote(row) },
        ]} />
      </Space>}
    </Drawer>
  </Space>;
}

function LateOffsetTab({ me, onNavigate }) {
  const { message } = App.useApp();
  const canEdit = hasPermission(me, 'activities:edit');
  const canManageProducts = hasPermission(me, 'commerce:view');
  const [form] = Form.useForm();
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [statusFilter, setStatusFilter] = useState('all');
  const [records, setRecords] = useState([]);
  const [summary, setSummary] = useState(null);
  const [recordsLoading, setRecordsLoading] = useState(false);
  const recordsReqIdRef = useRef(0);

  const loadSettings = async () => {
    setLoading(true);
    try {
      const data = await api('/admin/settings/late-offset');
      form.setFieldsValue(data.data || { lookbackDays: 14, currentMonthOnly: true });
      setLoaded(true);
    } catch (err) {
      setLoaded(false);
      message.error(err?.message || '抵扣窗口加载失败');
    } finally {
      setLoading(false);
    }
  };

  const loadRecords = async (nextStatus = statusFilter) => {
    const reqId = ++recordsReqIdRef.current;
    setRecordsLoading(true);
    try {
      const data = await api(`/admin/settings/late-offset/records?${qs({ status: nextStatus, limit: 100 })}`);
      if (reqId === recordsReqIdRef.current) {
        setRecords(data.data || []);
        setSummary(data.summary || { pending: 0, succeeded: 0, failed: 0 });
      }
    } catch (err) {
      if (reqId === recordsReqIdRef.current) {
        setRecords([]);
        setSummary(null);
        message.error(err.message || '抵扣记录加载失败');
      }
    } finally {
      if (reqId === recordsReqIdRef.current) {
        setRecordsLoading(false);
      }
    }
  };

  useEffect(() => {
    loadSettings();
    loadRecords('all');
  }, []);

  const save = async (values) => {
    if (loading || !loaded) return;
    setSaving(true);
    try {
      const result = await api('/admin/settings/late-offset', { method: 'POST', body: values });
      form.setFieldsValue(result.data || values);
      message.success('抵扣窗口已保存');
    } catch (err) {
      message.error(err.message || '抵扣窗口保存失败');
    } finally {
      setSaving(false);
    }
  };

  const onFilterChange = (next) => {
    setStatusFilter(next);
    loadRecords(next);
  };

  return <Space direction="vertical" style={{ width: '100%' }} size={12}>
    <Card
      title="抵扣窗口"
      loading={loading}
      extra={<Space>
        {canManageProducts && <Button onClick={() => onNavigate?.('commerce')}>配置迟到券商品</Button>}
        {canEdit && <Button type="primary" loading={saving} disabled={loading || !loaded} onClick={() => form.submit()}>保存</Button>}
      </Space>}
    >
      <Form form={form} layout="vertical" disabled={!canEdit || saving} onFinish={save}>
        <Row gutter={[16, 8]} align="middle">
          <Col xs={24} sm={12} lg={6}>
            <Form.Item name="lookbackDays" label="可抵扣近期天数" rules={[{ required: true, message: '请输入 1–31 天' }]}>
              <InputNumber min={1} max={31} precision={0} disabled={!canEdit} style={{ width: '100%' }} addonAfter="天" />
            </Form.Item>
          </Col>
          <Col xs={24} sm={12} lg={6}>
            <Form.Item name="currentMonthOnly" label="仅限当月考勤" valuePropName="checked">
              <Switch disabled={!canEdit} />
            </Form.Item>
          </Col>
        </Row>
      </Form>
    </Card>

    <Card
      title="抵扣记录"
      extra={<Space wrap>
        {summary && <Tag color="green">已抵扣 {summary.succeeded}</Tag>}
        {summary && summary.pending > 0 && <Tag color="orange">处理中 {summary.pending}</Tag>}
        {summary && summary.failed > 0 && <Tag color="red">失败 {summary.failed}</Tag>}
        <Select
          value={statusFilter}
          onChange={onFilterChange}
          style={{ width: 120 }}
          options={[
            { value: 'all', label: '全部状态' },
            { value: 'pending', label: '处理中' },
            { value: 'succeeded', label: '已抵扣' },
            { value: 'failed', label: '失败' },
          ]}
        />
        <Button onClick={() => loadRecords(statusFilter)} loading={recordsLoading}>刷新</Button>
      </Space>}
    >
      <Table
        rowKey="id"
        loading={recordsLoading}
        dataSource={records}
        pagination={localTablePagination('条', 20)}
        scroll={{ x: 960 }}
        locale={{ emptyText: '暂无迟到抵扣记录' }}
        columns={[
          { title: '时间', dataIndex: 'created_at', width: 152, render: formatTs },
          { title: '员工', width: 165, ellipsis: true, render: (_, r) => attendanceUser(r) },
          { title: '使用券', dataIndex: 'product_name', width: 140, ellipsis: true },
          { title: '考勤日期', dataIndex: 'work_date', width: 106 },
          { title: '打卡修正', width: 136, render: (_, r) => `${r.original_check_time || '-'} → ${r.plan_check_time || '-'}` },
          { title: '迟到', dataIndex: 'late_minutes', width: 72, render: (v) => `${Number(v || 0)} 分` },
          {
            title: '状态',
            dataIndex: 'status',
            width: 84,
            render: (v) => {
              const item = lateOffsetStatusMap[v] || { color: 'default', text: v || '-' };
              return <Tag color={item.color}>{item.text}</Tag>;
            },
          },
          { title: '订单号', dataIndex: 'exchange_id', width: 155, ellipsis: true, render: (v) => <Typography.Text copyable className="order-cell-mono">{v}</Typography.Text> },
          { title: '说明', dataIndex: 'error_message', ellipsis: true, render: (v) => v || '-' },
        ]}
      />
    </Card>
  </Space>;
}

export default function Attendance({ dingtalk, me, onNavigate, onTabChange, initialTab }) {
  const validTabs = ['reward', 'lateOffset'];
  const [activeTab, setActiveTab] = useState(() => resolveTabKey(initialTab, validTabs, 'reward'));

  useEffect(() => {
    setActiveTab(resolveTabKey(initialTab, validTabs, 'reward'));
  }, [initialTab]);

  const changeTab = (next) => {
    setActiveTab(next);
    onTabChange?.(next);
  };

  return <Tabs
    className="page-tabs"
    activeKey={activeTab}
    onChange={changeTab}
    items={[
      { key: 'reward', label: '打卡奖励', children: <AttendanceRewardTab dingtalk={dingtalk} me={me} /> },
      { key: 'lateOffset', label: '迟到抵扣', children: <LateOffsetTab me={me} onNavigate={onNavigate} /> },
    ]}
  />;
}

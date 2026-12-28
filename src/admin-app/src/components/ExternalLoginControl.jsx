import { useEffect, useState } from 'react';
import { App, Button, Card, Descriptions, Form, Input, Space, Switch, Table, Tag, Typography } from 'antd';
import { api } from '../api.js';
import { formatTs } from '../utils.js';

export default function ExternalLoginControl({ canEdit, isSuperAdmin, onPurged }) {
  const { message, modal } = App.useApp();
  const [form] = Form.useForm();
  const [row, setRow] = useState({ enabled: false, batch_id: '', message: '' });
  const [summary, setSummary] = useState({ total: 0, active: 0, logged_in: 0 });
  const [batches, setBatches] = useState([]);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [purging, setPurging] = useState('');
  const enabled = row?.enabled === true;

  const load = async () => {
    setLoading(true);
    try {
      const data = await api('/admin/settings/external-login');
      const next = data.data?.settings || { enabled: false, batch_id: '', message: '' };
      setRow(next);
      setSummary(data.data?.summary || { total: 0, active: 0, logged_in: 0 });
      setBatches(data.data?.batches || []);
      form.setFieldsValue({
        enabled: next.enabled === true,
        batch_id: next.batch_id || '',
        message: next.message || '',
      });
      setLoaded(true);
    } catch (err) {
      setLoaded(false);
      message.error(err.message || '外部账号设置加载失败');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, []);

  const save = async (values) => {
    if (loading || !loaded) return;
    setSaving(true);
    try {
      const data = await api('/admin/settings/external-login', {
        method: 'POST',
        body: {
          enabled: values.enabled === true,
          batch_id: values.batch_id || '',
          message: values.message || '',
        },
      });
      const next = data.data || {};
      setRow(next);
      form.setFieldsValue({
        enabled: next.enabled === true,
        batch_id: next.batch_id || '',
        message: next.message || '',
      });
      message.success(next.enabled ? '外部账号注册已开放' : '外部账号注册已关闭');
    } catch (err) {
      message.error(err.message || '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const purge = (batchId) => {
    let confirmText = '';
    modal.confirm({
      title: `清理批次「${batchId || '未分批'}」？`,
      content: (
        <Space direction="vertical" size={8}>
          <Typography.Text type="danger">将永久删除该批次外部账号及其流水、订单、竞拍与公益记录。</Typography.Text>
          <Input placeholder="输入 DELETE 确认" onChange={(e) => { confirmText = e.target.value; }} />
        </Space>
      ),
      okText: '确认清理',
      okButtonProps: { danger: true },
      onOk: async () => {
        if (String(confirmText || '').trim().toUpperCase() !== 'DELETE') {
          message.warning('请输入 DELETE 以确认');
          return Promise.reject(new Error('confirmation_required'));
        }
        setPurging(batchId);
        try {
          const data = await api('/admin/settings/external-login/purge', {
            method: 'POST',
            body: { batch_id: batchId, confirm: 'DELETE' },
          });
          message.success(`已清理 ${data.deleted || 0} 个外部账号`);
          await load();
          onPurged?.();
        } catch (err) {
          message.error(err.message || '清理失败');
        } finally {
          setPurging('');
        }
      },
    });
  };

  return <Space direction="vertical" size={12} style={{ width: '100%' }}>
    <Card
      title="对外活动注册"
      loading={loading}
      extra={<Space>
        <Tag color={enabled ? 'green' : 'default'}>{enabled ? '注册已开放' : '注册已关闭'}</Tag>
        <Button onClick={load} loading={loading}>刷新</Button>
        {canEdit && <Button type="primary" loading={saving} disabled={loading || !loaded} onClick={() => form.submit()}>保存</Button>}
      </Space>}
    >
      <Form form={form} layout="vertical" onFinish={save} initialValues={{ enabled: false, batch_id: '', message: '' }}>
        <div className="external-login-form-grid">
          <Form.Item name="enabled" label="开放自助注册" valuePropName="checked">
            <Switch disabled={!canEdit} checkedChildren="开放" unCheckedChildren="关闭" />
          </Form.Item>
          <Form.Item name="batch_id" label="活动批次标识">
            <Input disabled={!canEdit} maxLength={64} placeholder="例如：2026秋季校园行（留空记为 default）" />
          </Form.Item>
          <Form.Item name="message" label="关闭注册提示">
            <Input maxLength={200} disabled={!canEdit} placeholder="例如：本次活动注册已结束" />
          </Form.Item>
        </div>
      </Form>
    </Card>

    <Card title="账号批次" loading={loading}>
      <Descriptions size="small" column={3} style={{ marginBottom: 12 }}>
        <Descriptions.Item label="外部账号总数">{summary.total || 0}</Descriptions.Item>
        <Descriptions.Item label="可用账号">{summary.active || 0}</Descriptions.Item>
        <Descriptions.Item label="已登录过">{summary.logged_in || 0}</Descriptions.Item>
      </Descriptions>

      <Table
        size="small"
        rowKey={(r) => String(r.batch_id || '')}
        dataSource={batches}
        pagination={false}
        locale={{ emptyText: '暂无外部账号' }}
        columns={[
          { title: '批次', dataIndex: 'batch_id', render: (v) => v || '未分批' },
          { title: '账号数', dataIndex: 'count', width: 90 },
          { title: '最近注册', dataIndex: 'last_at', width: 180, render: (v) => (v ? formatTs(v) : '-') },
          ...(isSuperAdmin ? [{
            title: '操作',
            width: 110,
            render: (_, r) => (
              <Button
                danger
                size="small"
                type="link"
                loading={purging === r.batch_id}
                onClick={() => purge(r.batch_id)}
              >
                清理批次
              </Button>
            ),
          }] : []),
        ]}
      />
    </Card>
  </Space>;
}

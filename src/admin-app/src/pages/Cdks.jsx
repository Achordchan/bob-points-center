import { useEffect, useRef, useState } from 'react';
import { Alert, App, Button, Card, Form, Input, InputNumber, Modal, Select, Space, Table, Tag, Typography } from 'antd';
import { api } from '../api.js';
import { amountText, downloadText, formatTs, localTablePagination } from '../utils.js';

function PersonTimeCell({ name, userid, time }) {
  const display = String(name || '').trim() || String(userid || '').trim();
  if (!display && !time) return <Typography.Text type="secondary">-</Typography.Text>;
  return (
    <div className="order-person-cell">
      <Typography.Text strong>{display || '-'}</Typography.Text>
      {time ? <Typography.Text type="secondary" style={{ fontSize: 12 }}>{formatTs(time)}</Typography.Text> : null}
    </div>
  );
}

export default function Cdks({ me }) {
  const { message, modal } = App.useApp();
  const [rows, setRows] = useState([]);
  const [products, setProducts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [generating, setGenerating] = useState(false);
  const loadReqIdRef = useRef(0);
  const generatingRef = useRef(false);
  const [generated, setGenerated] = useState(null);
  const [generatedOpen, setGeneratedOpen] = useState(false);
  const [form] = Form.useForm();
  const canCdk = me?.isSuperAdmin === true;

  const load = async () => {
    const reqId = ++loadReqIdRef.current;
    if (!canCdk) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const [cdks, productOptions] = await Promise.all([
        api('/admin/cdks?limit=500'),
        api('/admin/cdks/products'),
      ]);
      if (reqId !== loadReqIdRef.current) return;
      setRows(cdks.data || []);
      setProducts(productOptions.data || []);
    } finally {
      if (reqId === loadReqIdRef.current) {
        setLoading(false);
      }
    }
  };

  useEffect(() => { load().catch((e) => message.error(e.message)); }, [canCdk]);

  if (!canCdk) {
    return <Alert type="warning" showIcon message="仅超级管理员可访问" />;
  }

  const generate = async (values) => {
    if (generatingRef.current) return;
    generatingRef.current = true;
    setGenerating(true);
    let codes = [];
    let batchId = '';
    try {
      const data = await api('/admin/cdks/generate', { method: 'POST', body: values });
      codes = Array.isArray(data.codes) ? data.codes : [];
      batchId = data.batch_id || Date.now();
      setGenerated({ batchId, codes, createdAt: Date.now() });
      setGeneratedOpen(true);
      message.success(`已生成 ${codes.length} 个 CDK`);
    } catch (err) {
      message.error(err.message || '生成 CDK 失败');
      generatingRef.current = false;
      setGenerating(false);
      return;
    }
    try {
      if (codes.length) downloadText(`cdk-${batchId}.txt`, codes.join('\n'));
    } catch {
      message.warning('CDK 已生成，自动导出失败，请在弹窗中复制或下载');
    }
    try {
      await load();
    } catch {
      message.warning('CDK 已生成，但列表刷新失败，请稍后手动刷新');
    } finally {
      generatingRef.current = false;
      setGenerating(false);
    }
  };

  const copyGenerated = async () => {
    if (!generated?.codes?.length) return;
    try {
      await navigator.clipboard.writeText(generated.codes.join('\n'));
      message.success('CDK 已复制');
    } catch {
      message.warning('复制失败，请手动选中复制');
    }
  };

  const downloadGenerated = () => {
    if (!generated?.codes?.length) return;
    downloadText(`cdk-${generated.batchId}.txt`, generated.codes.join('\n'));
  };

  const remove = (row) => modal.confirm({
    title: '删除 CDK',
    content: `确认删除 ${row.product_name || '-'} 的 ${row.cdk_code || '-'}？`,
    okText: '删除',
    cancelText: '取消',
    okButtonProps: { danger: true },
    onOk: async () => {
      try {
        await api('/admin/cdks/delete', { method: 'POST', body: { ids: [row.id] } });
        setRows((prev) => prev.filter((item) => item.id !== row.id));
        message.success('已删除');
      } catch (err) {
        message.error(err?.message || '删除 CDK 失败');
        return;
      }
      try {
        await load();
      } catch {
        message.warning('CDK 已删除，但列表刷新失败，请稍后手动刷新');
      }
    },
  });

  return (
    <Space direction="vertical" style={{ width: '100%' }} size={12}>
      <Card size="small" title="生成 CDK">
        <Form form={form} layout="inline" onFinish={generate} style={{ rowGap: 10 }}>
          <Form.Item name="product_id" rules={[{ required: true, message: '请选择商品' }]}>
            <Select
              placeholder="选择已启用 CDK 的商品"
              style={{ width: 280 }}
              options={products.map((p) => ({ value: p.product_id, label: `${p.product_name} (${amountText(p.bob_amount)})` }))}
            />
          </Form.Item>
          <Form.Item name="quantity" rules={[{ required: true, message: '请输入数量' }]}>
            <InputNumber min={1} max={500} precision={0} placeholder="生成数量" addonAfter="个" style={{ width: 140 }} />
          </Form.Item>
          <Form.Item>
            <Space>
              {canCdk && <Button type="primary" htmlType="submit" loading={generating} disabled={generating}>生成并导出</Button>}
              <Button onClick={() => load().catch((e) => message.error(e?.message || 'CDK 列表刷新失败'))} loading={loading}>刷新</Button>
            </Space>
          </Form.Item>
        </Form>
      </Card>

      <Modal
        title={`本次生成：${generated?.codes?.length || 0} 个 CDK`}
        open={generatedOpen}
        onCancel={() => setGeneratedOpen(false)}
        footer={<Space><Button onClick={copyGenerated}>复制全部</Button><Button onClick={downloadGenerated}>下载</Button><Button type="primary" onClick={() => setGeneratedOpen(false)}>完成</Button></Space>}
        width={680}
      >
        <Input.TextArea value={(generated?.codes || []).join('\n')} rows={Math.min(10, Math.max(4, generated?.codes?.length || 0))} readOnly />
      </Modal>

      <Card>
        <Table
          rowKey="id"
          loading={loading}
          dataSource={rows}
          pagination={localTablePagination('个 CDK', 30)}
          scroll={{ x: 900 }}
          columns={[
            {
              title: '商品',
              width: 140,
              render: (_, r) => (
                <div className="order-person-cell">
                  <Typography.Text strong>{r.product_name || '-'}</Typography.Text>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>{amountText(r.product_bob_amount)}</Typography.Text>
                </div>
              ),
            },
            {
              title: 'CDK 兑换码',
              dataIndex: 'cdk_code',
              width: 215,
              render: (v) => v ? <Typography.Text copyable className="order-cell-mono">{v}</Typography.Text> : '-',
            },
            {
              title: '状态',
              dataIndex: 'status',
              width: 78,
              render: (v) => (
                <Tag color={v === 'unused' ? 'success' : v === 'redeemed' ? 'red' : 'default'}>
                  {v === 'unused' ? '未兑换' : v === 'redeemed' ? '已兑换' : v === 'deleted' ? '已删除' : v}
                </Tag>
              ),
            },
            { title: '创建', width: 148, render: (_, r) => <PersonTimeCell name={r.created_name} userid={r.created_by} time={r.created_at} /> },
            { title: '兑换', width: 148, render: (_, r) => <PersonTimeCell name={r.redeemed_name} userid={r.redeemed_by} time={r.redeemed_at} /> },
            {
              title: '兑换订单',
              dataIndex: 'redeem_exchange_id',
              width: 165,
              ellipsis: true,
              render: (v) => v ? <Typography.Text copyable className="order-cell-mono">{v}</Typography.Text> : <Typography.Text type="secondary">-</Typography.Text>,
            },
            {
              title: '操作',
              fixed: 'right',
              width: 64,
              render: (_, r) => canCdk ? <Button type="link" size="small" danger disabled={r.status !== 'unused'} onClick={() => remove(r)}>删除</Button> : '-',
            },
          ]}
        />
      </Card>
    </Space>
  );
}

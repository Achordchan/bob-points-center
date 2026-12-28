import { useEffect } from 'react';
import { Alert, Form, Input, Modal, Space, Tag } from 'antd';

export default function DingtalkModal({ open, state, loading, onCancel, onRefresh, onSave }) {
  const [form] = Form.useForm();
  const data = state?.data || {};

  useEffect(() => {
    if (!open) return;
    form.setFieldsValue({
      corpId: data.corpId || '',
      appKey: data.appKey || '',
      appSecret: '',
      agentId: data.agentId || '',
    });
  }, [open, data.corpId, data.appKey, data.agentId, form]);

  return (
    <Modal
      title="钉钉连接"
      open={open}
      confirmLoading={loading}
      onCancel={onCancel}
      onOk={() => form.submit()}
      okText="保存连接"
      cancelText="关闭"
      width={640}
      afterOpenChange={(visible) => visible && onRefresh?.()}
    >
      <Space direction="vertical" size={14} style={{ width: '100%' }}>
        <Alert
          type={state?.connected ? 'success' : 'warning'}
          showIcon
          message={<Space><span>{state?.connected ? '已连接' : '未连接'}</span><Tag>{data.organizationName || data.corpId || '未配置'}</Tag></Space>}
          description={state?.connected ? undefined : (state?.error || undefined)}
        />
        <Form form={form} layout="vertical" onFinish={onSave}>
          <Form.Item label="组织名称">
            <Input disabled readOnly value={data.organizationName || ''} placeholder="校验连接后自动识别" />
          </Form.Item>
          <Form.Item label="CorpId" name="corpId"><Input placeholder="CorpId" /></Form.Item>
          <Form.Item label="AppKey" name="appKey"><Input placeholder="AppKey" /></Form.Item>
          <Form.Item label="AppSecret" name="appSecret">
            <Input.Password placeholder={data.appSecretConfigured ? `已配置（${data.appSecretMasked || '已隐藏'}），留空不变` : '输入 AppSecret'} />
          </Form.Item>
          <Form.Item label="AgentId" name="agentId"><Input placeholder="AgentId" /></Form.Item>
        </Form>
      </Space>
    </Modal>
  );
}

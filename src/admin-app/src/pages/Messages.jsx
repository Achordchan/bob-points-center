import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  App,
  Button,
  Card,
  Collapse,
  Divider,
  Drawer,
  Form,
  Input,
  Modal,
  Select,
  Space,
  Switch,
  Tabs,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import {
  DeleteOutlined,
  PlusOutlined,
  SendOutlined,
  SettingOutlined,
  TeamOutlined,
} from '@ant-design/icons';
import { api, qs } from '../api.js';
import { hasPermission } from '../permissions.js';
import { initDingtalkJsapi, isDingtalkClient } from '../utils/dingtalkJsapi.js';
import { resolveTabKey } from '../utils/navHash.js';

const notifyTemplates = [
  { key: 'grant', label: '发币通知', vars: '{{name}} {{userid}} {{reason}} {{amount}} {{balance}}' },
  { key: 'deduct', label: '减币通知', vars: '{{name}} {{userid}} {{reason}} {{amount}} {{balance}} {{exchange_id}}' },
  { key: 'redeem', label: '核销通知', vars: '{{name}} {{userid}} {{product_name}} {{amount}} {{balance}} {{exchange_id}}' },
  { key: 'mall_buy', label: '下单通知', vars: '{{name}} {{userid}} {{product_name}} {{amount}} {{balance}}' },
  { key: 'transfer_out', label: '转出通知', vars: '{{name}} {{userid}} {{to_name}} {{amount}} {{balance}} {{transfer_id}}' },
  { key: 'transfer_in', label: '转入通知', vars: '{{name}} {{userid}} {{from_name}} {{amount}} {{balance}} {{transfer_id}}' },
  { key: 'red_packet', label: '红包通知', vars: '{{name}} {{userid}} {{amount}} {{balance}} {{activity_id}}' },
  { key: 'charity', label: '公益通知', vars: '{{name}} {{userid}} {{project_name}} {{amount}} {{balance}}' },
  { key: 'market_sold', label: '市场售出（卖家）', vars: '{{name}} {{userid}} {{product_name}} {{buyer_name}} {{amount}} {{balance}} {{listing_id}}' },
  { key: 'market_bought', label: '市场购买（买家）', vars: '{{name}} {{userid}} {{product_name}} {{seller_name}} {{amount}} {{balance}} {{listing_id}}' },
  { key: 'late_offset', label: '迟到券自动核销', vars: '{{name}} {{product_name}} {{work_date}} {{original_check_time}} {{plan_check_time}} {{late_minutes}} {{exchange_id}}' },
];

const groupTemplates = [
  { key: 'manual', label: '手动群通知', vars: '{{title}} {{content}}' },
  { key: 'mall_open', label: '商城开启', vars: '{{open_time}} {{close_time}}' },
  { key: 'mall_open_remind', label: '商城开启提醒', vars: '{{open_time}} {{close_time}}' },
  { key: 'mall_close_remind', label: '商城关闭提醒', vars: '{{close_time}}' },
  { key: 'mall_close', label: '商城关闭', vars: '{{close_time}}' },
  { key: 'stock_low', label: '库存告急', vars: '{{product_name}} {{stock}}' },
  { key: 'stock_soldout', label: '售罄通知', vars: '{{product_name}}' },
  { key: 'new_product', label: '新品上架', vars: '{{product_name}} {{amount}} {{stock}}' },
];

const colorOptions = [
  { value: 'blue', label: '蓝色' },
  { value: 'gray', label: '灰色' },
  { value: 'red', label: '红色' },
];

const defaultGroupConversationPresets = [
  { name: 'BOB大群', openConversationId: 'cidxEY0ywSnrjDytDeXzEscwg==' },
  { name: '测试群', openConversationId: 'cidGgW6mYLsdUyYN4rIuPvgYw==' },
];

const CUSTOM_CHANNEL_PRESET = '__custom__';
const CLEAR_CHANNEL_PRESET = '__clear__';

const variableDescriptions = {
  name: '用户姓名',
  userid: '钉钉 UserID',
  reason: '发币 / 减币原因',
  amount: 'BOB 币数量',
  balance: '操作后余额',
  exchange_id: '兑换 / 核销单号',
  transfer_id: '转账流水号',
  product_name: '商品名称',
  to_name: '收款人姓名',
  from_name: '转出人姓名',
  activity_id: '红包活动编号',
  project_name: '公益项目名称',
  buyer_name: '买家姓名',
  seller_name: '卖家姓名',
  listing_id: '市场挂单编号',
  work_date: '迟到考勤日期',
  original_check_time: '原始打卡时间',
  plan_check_time: '标准上班时间',
  late_minutes: '迟到分钟数',
  title: '群消息标题',
  content: '群消息正文',
  open_time: '商城开启时间',
  close_time: '商城关闭时间',
  stock: '商品当前库存',
};

function normalizeChannelPresets(value, currentOpenConversationId = '', allowEmpty = false) {
  const normalize = (source) => {
    const seen = new Set();
    return source
      .map((item) => {
        const openConversationId = String(item?.openConversationId || '').trim();
        if (!openConversationId || seen.has(openConversationId)) return null;
        seen.add(openConversationId);
        return {
          name: String(item?.name || '未命名群聊').trim() || '未命名群聊',
          openConversationId,
        };
      })
      .filter(Boolean);
  };
  const source = Array.isArray(value) ? value : defaultGroupConversationPresets;
  let items = normalize(source);
  if (!items.length && !allowEmpty && source !== defaultGroupConversationPresets) {
    items = normalize(defaultGroupConversationPresets);
  }
  const seen = new Set();
  items.forEach((item) => seen.add(item.openConversationId));
  const current = String(currentOpenConversationId || '').trim();
  if (current && !seen.has(current)) {
    items.unshift({ name: '当前配置群', openConversationId: current, synthetic: true });
  }
  return items;
}

function buildConversationPresetOptions(presets) {
  const items = Array.isArray(presets) ? presets : normalizeChannelPresets(presets);
  return [
    ...items.map((item) => ({ label: item.name, value: item.openConversationId })),
    { label: '自定义群', value: CUSTOM_CHANNEL_PRESET },
    { label: '清除目标群（恢复默认 / 未配置）', value: CLEAR_CHANNEL_PRESET },
  ];
}

function matchConversationPreset(value, presets) {
  const normalized = Array.isArray(presets) ? presets : normalizeChannelPresets(presets);
  const current = String(value || '').trim();
  if (!current) return '';
  if (normalized.some((item) => item.openConversationId === current)) return current;
  return CUSTOM_CHANNEL_PRESET;
}

function getPresetName(value, presets) {
  const current = String(value || '').trim();
  const items = Array.isArray(presets) ? presets : normalizeChannelPresets(presets);
  return items.find((item) => item.openConversationId === current)?.name || '';
}

function getRawConversation(data) {
  const raw = Array.isArray(data) ? data[0] : (data && typeof data === 'object' ? data : {});
  const nested = Array.isArray(raw.chats)
    ? raw.chats[0]
    : (Array.isArray(raw.conversations) ? raw.conversations[0] : (raw.data && typeof raw.data === 'object' ? raw.data : null));
  return nested && typeof nested === 'object' ? { ...raw, ...nested } : raw;
}

function collectConversationCandidates(value, key = '', result = [], depth = 0) {
  if (depth > 6 || value === null || value === undefined) return result;
  if (typeof value === 'string' || typeof value === 'number') {
    const text = String(value).trim();
    if (text) result.push({ key, value: text });
    return result;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectConversationCandidates(item, `${key}[${index}]`, result, depth + 1));
    return result;
  }
  if (typeof value === 'object') {
    Object.entries(value).forEach(([childKey, childValue]) => {
      collectConversationCandidates(childValue, key ? `${key}.${childKey}` : childKey, result, depth + 1);
    });
  }
  return result;
}

function hasUsableConversationId(value) {
  return Boolean(String(value || '').trim());
}

function normalizeConversationKey(key) {
  return String(key || '').replace(/[^a-z0-9]/gi, '').toLowerCase();
}

function isOpenConversationIdKey(key) {
  const normalized = normalizeConversationKey(key);
  return normalized === 'cid'
    || (normalized.endsWith('cid') && !normalized.endsWith('corpid'))
    || normalized.endsWith('openconversationid')
    || normalized.endsWith('conversationid');
}

function isChatIdKey(key) {
  return normalizeConversationKey(key).endsWith('chatid');
}

function extractDingtalkConversation(data) {
  const source = getRawConversation(data);
  const candidates = collectConversationCandidates(data);
  const openConversationId = (
    candidates.find((item) => isOpenConversationIdKey(item.key) && hasUsableConversationId(item.value))
  )?.value || '';
  const chatId = candidates.find((item) => isChatIdKey(item.key) && item.value !== openConversationId)?.value || '';
  const name = String(source.title || source.name || source.conversationTitle || source.groupName || '钉钉群聊').trim();
  return { openConversationId, chatId, name };
}

function getConversationTypeText(source) {
  return String(source.type ?? source.chatType ?? source.conversationType ?? source.bizType ?? '').toLowerCase();
}

function isSingleConversation(data) {
  const source = getRawConversation(data);
  const typeText = getConversationTypeText(source);
  if (['single', 'private', 'p2p', 'one2one', 'oto', '0', '1'].includes(typeText)) return true;
  if (source.isGroup === false || source.group === false) return true;
  const memberCount = Number(source.memberCount || source.membersCount || source.userCount || 0);
  return memberCount > 0 && memberCount <= 2;
}

function isLikelyGroupConversation(data) {
  const source = getRawConversation(data);
  const typeText = getConversationTypeText(source);
  if (['group', 'enterprise_group', 'org_group', '2'].includes(typeText)) return true;
  if (source.isGroup === true || source.group === true) return true;
  const memberCount = Number(source.memberCount || source.membersCount || source.userCount || 0);
  return memberCount > 2;
}

function assertGroupConversation(data) {
  if (isSingleConversation(data)) throw new Error('不能选择单聊，请选择群聊');
  if (isLikelyGroupConversation(data)) return;
  const conversation = extractDingtalkConversation(data);
  if (hasUsableConversationId(conversation.openConversationId)) return;
  throw new Error('当前选择没有可用群会话信息，请重新选择群聊');
}

function withTimeout(promise, ms, message) {
  let timer = 0;
  return Promise.race([
    promise.finally(() => window.clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = window.setTimeout(() => reject(new Error(message)), ms);
    }),
  ]);
}

function toDebugJson(value) {
  try {
    return JSON.stringify(value, null, 2).slice(0, 4000);
  } catch {
    return String(value || '');
  }
}

function parseTemplateVars(vars) {
  return Array.from(String(vars || '').matchAll(/\{\{([^}]+)\}\}/g)).map((m) => m[1]).filter(Boolean);
}

function TemplateEditorPane({ item, withButtons = false, canEdit = true, locked = false, onActiveField, onInsertVar }) {
  const namePrefix = ['templates', item.key];
  const varKeys = useMemo(() => parseTemplateVars(item.vars), [item.vars]);
  const disabled = !canEdit || locked;
  const bindField = (name) => {
    const updateTarget = (event) => onActiveField?.({
      templateKey: item.key,
      namePath: [...namePrefix, name],
      start: event?.target?.selectionStart ?? null,
      end: event?.target?.selectionEnd ?? null,
    });
    return { onFocus: updateTarget, onClick: updateTarget, onKeyUp: updateTarget, onSelect: updateTarget };
  };

  return (
    <div className="msg-editor-pane">
      <div className="msg-editor-head">
        <div className="msg-editor-title">{item.label}</div>
        <div className="msg-editor-enable">
          <Typography.Text type="secondary" style={{ fontSize: 13 }}>启用此模板</Typography.Text>
          <Form.Item name={[...namePrefix, 'enabled']} valuePropName="checked" noStyle>
            <Switch disabled={disabled} />
          </Form.Item>
        </div>
      </div>

      {varKeys.length > 0 && (
        <div className="msg-var-bar">
          <span className="msg-var-label">{canEdit ? '可用变量（点击插入）' : '可用变量'}</span>
          <div className="msg-var-chips">
            {varKeys.map((key) => {
              const desc = variableDescriptions[key] || key;
              return canEdit ? (
                <Tooltip key={key} title={`点击插入 {{${key}}}`}>
                  <button type="button" className="msg-var-pill" disabled={disabled} onClick={() => onInsertVar(item.key, key)}>
                    <code>{`{{${key}}}`}</code>
                    <span>{desc}</span>
                  </button>
                </Tooltip>
              ) : (
                <span key={key} className="msg-var-pill is-readonly">
                  <code>{`{{${key}}}`}</code>
                  <span>{desc}</span>
                </span>
              );
            })}
          </div>
        </div>
      )}

      <Form.Item
        label="消息标题"
        name={[...namePrefix, 'title']}
        rules={[{ required: true, message: `请填写「${item.label}」标题` }]}
      >
        <Input readOnly={!canEdit} disabled={locked} className={!canEdit ? 'readonly-input' : ''} {...bindField('title')} />
      </Form.Item>

      <Form.Item
        label="消息正文"
        name={[...namePrefix, 'content']}
        rules={[{ required: true, message: `请填写「${item.label}」正文` }]}
        style={{ marginBottom: withButtons ? 14 : 0 }}
      >
        <Input.TextArea rows={7} readOnly={!canEdit} disabled={locked} className={!canEdit ? 'readonly-input' : ''} {...bindField('content')} />
      </Form.Item>

      {withButtons && (
        <>
          <Divider style={{ margin: '12px 0' }} />
          <Form.List name={[...namePrefix, 'buttons']}>
            {(fields, { add, remove }) => (
              <div className="msg-btn-list">
                <div className="msg-btn-list-head">
                  <Typography.Text strong>卡片底部按钮</Typography.Text>
                  {canEdit && (
                    <Button size="small" icon={<PlusOutlined />} disabled={disabled} onClick={() => add({ text: '', url: '', color: 'blue' })}>
                      新增按钮
                    </Button>
                  )}
                </div>
                {fields.length === 0 ? (
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>未配置按钮</Typography.Text>
                ) : (
                  fields.map((field) => (
                    <div className="msg-btn-row" key={field.key}>
                      <Form.Item name={[field.name, 'text']} rules={[{ required: true, message: '按钮文字' }]} style={{ marginBottom: 0 }}>
                        <Input placeholder="按钮文字" readOnly={!canEdit} disabled={locked} />
                      </Form.Item>
                      <Form.Item name={[field.name, 'url']} rules={[{ required: true, message: '跳转链接' }]} style={{ marginBottom: 0 }}>
                        <Input placeholder="跳转链接（https://...）" readOnly={!canEdit} disabled={locked} />
                      </Form.Item>
                      <Form.Item name={[field.name, 'color']} style={{ marginBottom: 0 }}>
                        <Select disabled={disabled} options={colorOptions} />
                      </Form.Item>
                      {canEdit && (
                        <Button type="text" danger icon={<DeleteOutlined />} disabled={disabled} onClick={() => remove(field.name)} aria-label="删除按钮" />
                      )}
                    </div>
                  ))
                )}
              </div>
            )}
          </Form.List>
        </>
      )}
    </div>
  );
}

function NotifyTestModal({ open, onClose, defaultEvent, canSearchUsers }) {
  const { message } = App.useApp();
  const [form] = Form.useForm();
  const [loading, setLoading] = useState(false);
  const [userOptions, setUserOptions] = useState([]);
  const searchReqIdRef = useRef(0);
  const sessionGenRef = useRef(0);
  const submittingSessionRef = useRef(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      searchReqIdRef.current += 1;
      sessionGenRef.current += 1;
      submittingSessionRef.current = null;
    };
  }, []);

  useEffect(() => {
    sessionGenRef.current += 1;
    submittingSessionRef.current = null;
    setLoading(false);
    if (open) {
      form.resetFields();
      form.setFieldsValue({ event: defaultEvent || notifyTemplates[0].key });
    } else {
      searchReqIdRef.current += 1;
      setUserOptions([]);
    }
  }, [defaultEvent, form, open]);

  const searchUsers = async (keyword) => {
    const reqId = ++searchReqIdRef.current;
    const q = String(keyword || '').trim();
    setUserOptions([]);
    if (!q) {
      return;
    }
    try {
      const data = await api(`/admin/users?${qs({ keyword: q, page: 1, pageSize: 20, source: 'dingtalk' })}`);
      if (!mountedRef.current || reqId !== searchReqIdRef.current) return;
      setUserOptions((data.data || []).map((row) => ({
        value: row.userid,
        label: row.name ? `${row.name}（${row.userid}）` : row.userid,
        name: row.name || '',
      })));
    } catch (err) {
      if (mountedRef.current && reqId === searchReqIdRef.current) {
        setUserOptions([]);
        message.error(err?.message || '搜索接收人失败');
      }
    }
  };

  const submit = async (values) => {
    const reqSession = sessionGenRef.current;
    if (submittingSessionRef.current === reqSession) return;
    submittingSessionRef.current = reqSession;
    setLoading(true);
    try {
      await api('/admin/settings/notify/test', { method: 'POST', body: values });
      if (!mountedRef.current || reqSession !== sessionGenRef.current) return;
      message.success('私聊测试已发送');
      onClose();
    } catch (err) {
      if (mountedRef.current && reqSession === sessionGenRef.current) {
        message.error(err?.message || '私聊测试失败');
      }
    } finally {
      if (mountedRef.current && reqSession === sessionGenRef.current) {
        submittingSessionRef.current = null;
        setLoading(false);
      }
    }
  };

  return (
    <Modal
      title="发送私聊测试"
      open={open}
      onCancel={() => { if (!loading) onClose(); }}
      onOk={() => form.submit()}
      confirmLoading={loading}
      okText="发送测试"
      cancelText="取消"
      width={480}
    >
      <Form form={form} layout="vertical" onFinish={submit} style={{ marginTop: 12 }}>
        <Form.Item label="测试模板" name="event" rules={[{ required: true, message: '请选择模板' }]}>
          <Select options={notifyTemplates.map((item) => ({ value: item.key, label: item.label }))} />
        </Form.Item>
        {canSearchUsers ? (
          <Form.Item label="测试接收人（钉钉员工）" name="userid" rules={[{ required: true, message: '请选择测试用户' }]}>
            <Select
              showSearch
              placeholder="输入姓名或 UserID 搜索"
              filterOption={false}
              onSearch={searchUsers}
              options={userOptions}
              onChange={(userid, option) => form.setFieldsValue({ userid, name: option?.name || '' })}
            />
          </Form.Item>
        ) : (
          <Form.Item label="测试接收人 UserID" name="userid" rules={[{ required: true, message: '请输入测试用户 UserID' }]}>
            <Input placeholder="内部测试用户 UserID" />
          </Form.Item>
        )}
        <Form.Item label="接收人姓名" name="name" style={{ marginBottom: 0 }}>
          <Input placeholder={canSearchUsers ? '自动填充' : '可选'} readOnly={canSearchUsers} />
        </Form.Item>
      </Form>
    </Modal>
  );
}

function GroupTestModal({ open, onClose, defaultEvent }) {
  const { message, modal } = App.useApp();
  const [form] = Form.useForm();
  const [loading, setLoading] = useState(false);
  const sessionGenRef = useRef(0);
  const submittingSessionRef = useRef(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sessionGenRef.current += 1;
      submittingSessionRef.current = null;
    };
  }, []);

  useEffect(() => {
    sessionGenRef.current += 1;
    submittingSessionRef.current = null;
    setLoading(false);
    if (open) {
      form.resetFields();
      form.setFieldsValue({ event: defaultEvent || groupTemplates[0].key });
    }
  }, [defaultEvent, form, open]);

  const submit = async (values) => {
    const reqSession = sessionGenRef.current;
    if (submittingSessionRef.current === reqSession) return;
    submittingSessionRef.current = reqSession;
    setLoading(true);
    try {
      await api('/admin/settings/group-card/test', { method: 'POST', body: { event: values.event || 'manual' } });
      if (!mountedRef.current || reqSession !== sessionGenRef.current) return;
      message.success('群卡测试已发送');
      onClose();
    } catch (err) {
      if (mountedRef.current && reqSession === sessionGenRef.current) {
        modal.error({
          title: '群卡测试失败',
          okText: '知道了',
          content: err.message || '请检查群会话、机器人编码、卡片模板和操作人配置。',
        });
      }
    } finally {
      if (mountedRef.current && reqSession === sessionGenRef.current) {
        submittingSessionRef.current = null;
        setLoading(false);
      }
    }
  };

  return (
    <Modal
      title="发送群卡片测试"
      open={open}
      onCancel={() => { if (!loading) onClose(); }}
      onOk={() => form.submit()}
      confirmLoading={loading}
      okText="发送测试"
      cancelText="取消"
      width={440}
    >
      <Form form={form} layout="vertical" onFinish={submit} style={{ marginTop: 12 }}>
        <Form.Item label="测试模板" name="event" rules={[{ required: true }]} style={{ marginBottom: 0 }}>
          <Select options={groupTemplates.map((item) => ({ value: item.key, label: item.label }))} />
        </Form.Item>
      </Form>
    </Modal>
  );
}

function valuesEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function cloneFieldValue(val) {
  if (Array.isArray(val)) return val.map((item) => (item && typeof item === 'object' ? { ...item } : item));
  if (val && typeof val === 'object') return { ...val };
  return val;
}

function reconcileTemplatesAndEnabled(form, savedData, prevBaseline) {
  const replacedFields = new Set();
  if (!savedData || typeof savedData !== 'object') return replacedFields;
  const currentForm = form.getFieldsValue(true) || {};
  if (Object.prototype.hasOwnProperty.call(savedData, 'enabled')) {
    if (!prevBaseline || valuesEqual(currentForm.enabled, prevBaseline.enabled)) {
      form.setFieldValue('enabled', savedData.enabled);
    }
  }
  if (savedData.templates && typeof savedData.templates === 'object') {
    const curTemplates = currentForm.templates && typeof currentForm.templates === 'object' ? currentForm.templates : {};
    const prevTemplates = prevBaseline?.templates && typeof prevBaseline.templates === 'object' ? prevBaseline.templates : {};
    const nextTemplates = { ...curTemplates };
    for (const [tplKey, savedTpl] of Object.entries(savedData.templates)) {
      if (!savedTpl || typeof savedTpl !== 'object') continue;
      const curTpl = curTemplates[tplKey] && typeof curTemplates[tplKey] === 'object' ? curTemplates[tplKey] : {};
      const prevTpl = prevTemplates[tplKey] && typeof prevTemplates[tplKey] === 'object' ? prevTemplates[tplKey] : {};
      const reconciledTpl = {};
      const fieldKeys = new Set([...Object.keys(savedTpl), ...Object.keys(curTpl), ...Object.keys(prevTpl)]);
      for (const field of fieldKeys) {
        const locallyEdited = Boolean(prevBaseline) && !valuesEqual(curTpl[field], prevTpl[field]);
        if (locallyEdited) {
          if (Object.prototype.hasOwnProperty.call(curTpl, field)) {
            reconciledTpl[field] = cloneFieldValue(curTpl[field]);
          }
        } else if (Object.prototype.hasOwnProperty.call(savedTpl, field)) {
          if (!valuesEqual(curTpl[field], savedTpl[field])) {
            replacedFields.add(`${tplKey}.${field}`);
          }
          reconciledTpl[field] = cloneFieldValue(savedTpl[field]);
        } else if (Object.prototype.hasOwnProperty.call(curTpl, field)) {
          replacedFields.add(`${tplKey}.${field}`);
        }
      }
      nextTemplates[tplKey] = reconciledTpl;
    }
    form.setFieldValue('templates', nextTemplates);
  }
  return replacedFields;
}

function isValidRecipientsValue(val) {
  return val === null
    || typeof val === 'string'
    || (Array.isArray(val) && val.every((item) => typeof item === 'string'));
}

function isCompleteSettingsPayload(data, { templates = [], withChannel = false, withButtons = false } = {}) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  if (typeof data.enabled !== 'boolean') return false;
  if (!data.templates || typeof data.templates !== 'object' || Array.isArray(data.templates)) return false;
  for (const item of templates) {
    const tpl = data.templates[item.key];
    if (!tpl || typeof tpl !== 'object' || Array.isArray(tpl)) return false;
    if (typeof tpl.enabled !== 'boolean' || typeof tpl.title !== 'string' || typeof tpl.content !== 'string') return false;
    if (withButtons && !Array.isArray(tpl.buttons)) return false;
  }
  if (withChannel) {
    if (!Array.isArray(data.channelPresets)) return false;
    if (!data.channel || typeof data.channel !== 'object' || Array.isArray(data.channel)) return false;
    if (!Object.prototype.hasOwnProperty.call(data.channel, 'openConversationId')) return false;
    if (data.channel.openConversationId !== null && typeof data.channel.openConversationId !== 'string') return false;
    if (!Object.prototype.hasOwnProperty.call(data.channel, 'broadcastAll')) return false;
    if (data.channel.broadcastAll !== null && typeof data.channel.broadcastAll !== 'boolean') return false;
    if (!Object.prototype.hasOwnProperty.call(data.channel, 'operatorUserid')) return false;
    if (data.channel.operatorUserid !== null && typeof data.channel.operatorUserid !== 'string') return false;
    if (!Object.prototype.hasOwnProperty.call(data.channel, 'recipients')) return false;
    if (!isValidRecipientsValue(data.channel.recipients)) return false;
  }
  return true;
}

function serverSupportsMode(data, mode) {
  return Array.isArray(data?.supportedModes) && data.supportedModes.includes(mode);
}

function hasRequiredPartialModes(data, withChannel) {
  const required = withChannel ? ['templates', 'channel', 'delete_preset', 'upsert_preset'] : ['templates'];
  return required.every((mode) => serverSupportsMode(data, mode));
}

function isAmbiguousWriteError(err) {
  const status = Number(err?.status ?? err?.statusCode);
  if (Number.isInteger(status) && status >= 400 && status < 500) {
    return false;
  }
  return true;
}

function buildTemplatesPatch(rawPayload, prevBaseline) {
  const patch = { mode: 'templates' };
  if (!prevBaseline || !valuesEqual(rawPayload?.enabled, prevBaseline.enabled)) {
    patch.enabled = rawPayload?.enabled;
  }
  const curTemplates = rawPayload?.templates && typeof rawPayload.templates === 'object' ? rawPayload.templates : {};
  const prevTemplates = prevBaseline?.templates && typeof prevBaseline.templates === 'object' ? prevBaseline.templates : {};
  const templatePatch = {};
  for (const [tplKey, curTpl] of Object.entries(curTemplates)) {
    if (!curTpl || typeof curTpl !== 'object') continue;
    const prevTpl = prevTemplates[tplKey] && typeof prevTemplates[tplKey] === 'object' ? prevTemplates[tplKey] : {};
    const fieldPatch = {};
    const fieldKeys = new Set([...Object.keys(curTpl), ...Object.keys(prevTpl)]);
    for (const field of fieldKeys) {
      if (!prevBaseline || !valuesEqual(curTpl[field], prevTpl[field])) {
        fieldPatch[field] = cloneFieldValue(curTpl[field]);
      }
    }
    if (Object.keys(fieldPatch).length > 0) {
      templatePatch[tplKey] = fieldPatch;
    }
  }
  patch.templates = templatePatch;
  return patch;
}

function normalizeConversationIdForCompare(val) {
  const s = val === null || val === undefined ? '' : String(val).trim();
  return s || null;
}

function normalizeRecipientsForCompare(val) {
  if (val === undefined || val === null) return [];
  const arr = Array.isArray(val)
    ? val
    : String(val).split(/[\r\n,，]+/g);
  return arr
    .map((item) => (item === null || item === undefined ? '' : String(item).trim()))
    .filter(Boolean);
}

function normalizeChannelFieldForCompare(key, val) {
  if (key === 'openConversationId') return normalizeConversationIdForCompare(val);
  if (key === 'recipients') return normalizeRecipientsForCompare(val);
  if (['titleKey', 'contentKey', 'searchIcon', 'cardTemplateId', 'operatorUserid'].includes(key)) {
    return val === null || val === undefined ? '' : String(val).trim();
  }
  return val;
}

function formatAudienceSummary(audience) {
  if (!audience || typeof audience !== 'object') return '未知';
  const broadcastText = audience.broadcastAll ? '全员广播：开启' : '全员广播：关闭';
  const list = normalizeRecipientsForCompare(audience.recipients);
  const recipientsText = list.length ? `指定接收人：${list.join('、')}` : '指定接收人：默认（未指定）';
  return `${broadcastText}；${recipientsText}`;
}

function buildAudienceConfirmDetail(expectedAudience, currentChannelDraft) {
  const persistedAudienceNote = expectedAudience
    ? `服务端当前已生效的推送范围：${formatAudienceSummary(expectedAudience)}。`
    : '';
  const draft = currentChannelDraft && typeof currentChannelDraft === 'object' ? currentChannelDraft : {};
  const localAudienceDraft = {
    broadcastAll: Boolean(draft.broadcastAll === true),
    recipients: normalizeRecipientsForCompare(draft.recipients),
  };
  const hasUnsavedAudienceDraft = Boolean(
    expectedAudience && (
      localAudienceDraft.broadcastAll !== expectedAudience.broadcastAll
      || !valuesEqual(localAudienceDraft.recipients, expectedAudience.recipients)
    ),
  );
  const unsavedDraftNote = hasUnsavedAudienceDraft
    ? `抽屉内未保存草稿（${formatAudienceSummary(localAudienceDraft)}）尚未生效，需点击“保存配置”才会应用。`
    : '抽屉内未保存的接收人限制尚不会生效。';
  return { persistedAudienceNote, unsavedDraftNote, hasUnsavedAudienceDraft };
}

function isTemplatesPatchConfirmed(patch, authoritativeData) {
  if (!authoritativeData || typeof authoritativeData !== 'object') return false;
  if (patch?.enabled !== undefined && !valuesEqual(patch.enabled, authoritativeData.enabled)) return false;
  const patchTemplates = patch?.templates && typeof patch.templates === 'object' ? patch.templates : {};
  const authTemplates = authoritativeData.templates && typeof authoritativeData.templates === 'object' ? authoritativeData.templates : {};
  for (const [tplKey, fieldPatch] of Object.entries(patchTemplates)) {
    if (!fieldPatch || typeof fieldPatch !== 'object') continue;
    const authTpl = authTemplates[tplKey];
    if (!authTpl || typeof authTpl !== 'object') return false;
    for (const [field, expectedVal] of Object.entries(fieldPatch)) {
      if (!valuesEqual(expectedVal, authTpl[field])) return false;
    }
  }
  return true;
}

function isPresetUpsertConfirmed(expectedConvId, expectedName, authoritativeData) {
  const convId = String(expectedConvId || '').trim();
  const normName = (String(expectedName || '').trim() || '未命名群聊').slice(0, 40);
  if (!convId || !authoritativeData || typeof authoritativeData !== 'object') return false;
  const authoritativeId = String(authoritativeData?.channel?.openConversationId || '').trim();
  if (authoritativeId !== convId) return false;
  const rawPresets = Array.isArray(authoritativeData.channelPresets) ? authoritativeData.channelPresets : [];
  return rawPresets.some((item) => (
    String(item?.openConversationId || '').trim() === convId
    && (String(item?.name || '').trim() || '未命名群聊').slice(0, 40) === normName
  ));
}

function isClearedTargetConfirmed(submittedChannelPatch, authoritativeData) {
  if (!submittedChannelPatch || !Object.prototype.hasOwnProperty.call(submittedChannelPatch, 'openConversationId')) {
    return false;
  }
  if (normalizeConversationIdForCompare(submittedChannelPatch.openConversationId) !== null) {
    return false;
  }
  const inherited = authoritativeData?.channelInherited?.openConversationId === true;
  const actualNorm = normalizeConversationIdForCompare(authoritativeData?.channel?.openConversationId);
  return inherited || actualNorm === null;
}

function isChannelPatchConfirmed(channelPatch, authoritativeData) {
  const authoritativeChannel = authoritativeData?.channel;
  if (!authoritativeChannel || typeof authoritativeChannel !== 'object') return false;
  for (const [key, expectedVal] of Object.entries(channelPatch || {})) {
    if (key === 'openConversationId') {
      const expectedNorm = normalizeConversationIdForCompare(expectedVal);
      const inherited = authoritativeData?.channelInherited?.openConversationId === true;
      const actualNorm = normalizeChannelFieldForCompare(key, authoritativeChannel[key]);
      if (expectedNorm === null) {
        if (inherited || actualNorm === null) continue;
        return false;
      }
      if (inherited || !valuesEqual(expectedNorm, actualNorm)) return false;
      continue;
    }
    const expectedNorm = normalizeChannelFieldForCompare(key, expectedVal);
    const actualNorm = normalizeChannelFieldForCompare(key, authoritativeChannel[key]);
    if (!valuesEqual(expectedNorm, actualNorm)) return false;
  }
  return true;
}

function reconcileChannelWithSaved(savedChannel, currentChannel, backupChannel, { keepLocalConversationId = false } = {}) {
  const next = { ...(savedChannel || {}) };
  if (!backupChannel) return next;
  const cur = currentChannel || {};
  const keys = new Set([...Object.keys(cur), ...Object.keys(backupChannel)]);
  for (const key of keys) {
    if (key === 'openConversationId' && !keepLocalConversationId) continue;
    const curVal = normalizeChannelFieldForCompare(key, cur[key]);
    const bakVal = normalizeChannelFieldForCompare(key, backupChannel[key]);
    if (!valuesEqual(curVal, bakVal)) {
      if (Object.prototype.hasOwnProperty.call(cur, key)) next[key] = cur[key];
      else delete next[key];
    }
  }
  return next;
}

function SettingsEditor({
  title,
  loadPath,
  savePath,
  templates,
  withChannel = false,
  withButtons = false,
  canEdit = true,
  canTest = false,
  canSearchUsers = false,
  active = true,
}) {
  const { message, modal } = App.useApp();
  const [form] = Form.useForm();
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [partialSupported, setPartialSupported] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [checking, setChecking] = useState(false);
  const [selectingGroup, setSelectingGroup] = useState(false);
  const [channelDrawerOpen, setChannelDrawerOpen] = useState(false);
  const [channelAdvancedKeys, setChannelAdvancedKeys] = useState([]);
  const [presetManagerOpen, setPresetManagerOpen] = useState(false);
  const [testModalOpen, setTestModalOpen] = useState(false);
  const [channelPresets, setChannelPresets] = useState(defaultGroupConversationPresets);
  const [selectedChannelPreset, setSelectedChannelPreset] = useState('');
  const selectedChannelPresetRef = useRef('');
  const updateSelectedChannelPreset = (nextVal) => {
    selectedChannelPresetRef.current = nextVal;
    setSelectedChannelPreset(nextVal);
  };
  const [inDingtalk, setInDingtalk] = useState(false);
  const [activeKey, setActiveKey] = useState(templates[0]?.key || '');
  const [activeField, setActiveField] = useState(null);
  const loadReqIdRef = useRef(0);
  const savingRef = useRef(false);
  const selectingGroupRef = useRef(false);
  const postingGroupPickRef = useRef(false);
  const pickGenRef = useRef(0);
  const lastSavedDataRef = useRef(null);
  const channelBackupRef = useRef(null);
  const channelTargetExplicitlyEditedRef = useRef(false);
  const pendingRecoveryRef = useRef(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  const mountedRef = useRef(true);
  const pendingConfirmsRef = useRef(new Set());

  const dismissPendingConfirms = () => {
    const entries = Array.from(pendingConfirmsRef.current);
    pendingConfirmsRef.current.clear();
    for (const entry of entries) {
      try { entry.destroy?.(); } catch {}
      try { entry.cancel?.(); } catch {}
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pickGenRef.current += 1;
      dismissPendingConfirms();
    };
  }, []);

  const watchedTemplates = Form.useWatch('templates', form);
  const watchedEnabled = Form.useWatch('enabled', form);
  const watchedChannel = Form.useWatch('channel', form);
  const channelPresetOptions = useMemo(() => buildConversationPresetOptions(channelPresets), [channelPresets]);
  const persistedChannelPresets = useMemo(
    () => channelPresets.filter((item) => !item?.synthetic),
    [channelPresets],
  );
  const formBusy = !loaded || loading || saving || resetting || selectingGroup;
  const editorLocked = !canEdit || formBusy || !partialSupported;

  const setChannelOpenConversationId = (value) => {
    const currentChannel = form.getFieldValue('channel') || {};
    form.setFieldValue('channel', {
      ...currentChannel,
      openConversationId: value || null,
    });
  };

  const clearActiveFieldIfReplaced = (replacedFields) => {
    if (!replacedFields || replacedFields.size === 0) return;
    setActiveField((prev) => {
      if (!prev || !Array.isArray(prev.namePath) || prev.namePath[0] !== 'templates') return prev;
      const fieldKey = `${prev.namePath[1]}.${prev.namePath[2]}`;
      return replacedFields.has(fieldKey) ? null : prev;
    });
  };

  const setSavedBaseline = (nextData) => {
    lastSavedDataRef.current = nextData;
    setPartialSupported(Boolean(nextData && hasRequiredPartialModes(nextData, withChannel)));
  };

  const applyLoadedConfig = (nextData) => {
    setSavedBaseline(nextData);
    setActiveField(null);
    form.resetFields();
    form.setFieldsValue(nextData);
    if (withChannel) {
      const currentChannelId = nextData?.channel?.openConversationId;
      const presets = normalizeChannelPresets(nextData.channelPresets, currentChannelId, nextData.channelPresetsEmpty === true);
      const selectedPreset = matchConversationPreset(currentChannelId, presets);
      setChannelPresets(presets);
      updateSelectedChannelPreset(selectedPreset);
    }
  };

  const payloadSchema = { templates, withChannel, withButtons };

  const applyAuthoritativeChannelReplace = (savedData) => {
    const savedChannelId = String(savedData?.channel?.openConversationId || '').trim();
    const savedChannel = { ...(savedData?.channel || {}), openConversationId: savedChannelId || null };
    const presets = normalizeChannelPresets(savedData.channelPresets, savedChannelId, savedData.channelPresetsEmpty === true);
    const matchedPreset = matchConversationPreset(savedChannelId, presets);
    setChannelPresets(presets);
    updateSelectedChannelPreset(matchedPreset);
    form.setFieldValue('channel', savedChannel);
    channelBackupRef.current = null;
    channelTargetExplicitlyEditedRef.current = false;
  };

  const applyConfirmedChannelSave = (savedData) => {
    const savedChannelId = String(savedData?.channel?.openConversationId || '').trim();
    const savedChannel = { ...(savedData?.channel || {}), openConversationId: savedChannelId || null };
    const presets = normalizeChannelPresets(savedData.channelPresets, savedChannelId, savedData.channelPresetsEmpty === true);
    const matchedPreset = matchConversationPreset(savedChannelId, presets);
    setChannelPresets(presets);
    updateSelectedChannelPreset(matchedPreset);
    form.setFieldValue('channel', savedChannel);
    channelTargetExplicitlyEditedRef.current = false;
    if (channelBackupRef.current) {
      channelBackupRef.current = {
        channel: { ...savedChannel },
        selectedChannelPreset: matchedPreset,
      };
    }
  };

  const applyReconciledPresetDelete = (savedData, deletedPresetId, { confirmedClear = false } = {}) => {
    if (!channelBackupRef.current) {
      applyAuthoritativeChannelReplace(savedData);
      return;
    }
    const savedChannelId = String(savedData?.channel?.openConversationId || '').trim();
    const savedChannel = { ...(savedData?.channel || {}), openConversationId: savedChannelId || null };
    const presets = normalizeChannelPresets(savedData.channelPresets, savedChannelId, savedData.channelPresetsEmpty === true);
    const savedMatchedPreset = matchConversationPreset(savedChannelId, presets);
    setChannelPresets(presets);

    const activePresetSelection = selectedChannelPresetRef.current;
    const currentChannel = form.getFieldValue('channel') || {};
    const draftChannelId = String(currentChannel.openConversationId || '').trim();
    const presetActuallyDeleted = Boolean(deletedPresetId)
      && !presets.some((item) => item.openConversationId === deletedPresetId);
    const deletedDraftTarget = presetActuallyDeleted
      && (draftChannelId === deletedPresetId || activePresetSelection === deletedPresetId);
    const isNamedPresetDraft = Boolean(activePresetSelection)
      && activePresetSelection !== CUSTOM_CHANNEL_PRESET
      && activePresetSelection !== CLEAR_CHANNEL_PRESET;
    const namedPresetStillExists = isNamedPresetDraft
      && presets.some((item) => item.openConversationId === activePresetSelection);
    const namedPresetDisappeared = isNamedPresetDraft && !deletedDraftTarget && !namedPresetStillExists;
    const keepLocalConversationId = !confirmedClear && !deletedDraftTarget && (!isNamedPresetDraft || namedPresetStillExists);
    const nextChannel = reconcileChannelWithSaved(savedChannel, currentChannel, channelBackupRef.current?.channel || null, {
      keepLocalConversationId,
    });
    form.setFieldValue('channel', nextChannel);

    const localPresetSwitchedToCustom = activePresetSelection === CUSTOM_CHANNEL_PRESET
      && (channelBackupRef.current?.selectedChannelPreset !== CUSTOM_CHANNEL_PRESET
        || !valuesEqual(
          normalizeConversationIdForCompare(currentChannel.openConversationId),
          normalizeConversationIdForCompare(channelBackupRef.current?.channel?.openConversationId),
        ));
    if (confirmedClear || deletedDraftTarget || namedPresetDisappeared) {
      updateSelectedChannelPreset(savedMatchedPreset);
      channelTargetExplicitlyEditedRef.current = false;
      if (!confirmedClear && namedPresetDisappeared) {
        message.warning('当前选中的群预设已被其他管理员删除，已恢复为服务端当前目标群');
      }
    } else if (activePresetSelection === CLEAR_CHANNEL_PRESET) {
      updateSelectedChannelPreset(CLEAR_CHANNEL_PRESET);
    } else if (localPresetSwitchedToCustom) {
      updateSelectedChannelPreset(CUSTOM_CHANNEL_PRESET);
    } else {
      updateSelectedChannelPreset(matchConversationPreset(String(nextChannel.openConversationId || '').trim(), presets));
    }

    if (channelBackupRef.current) {
      channelBackupRef.current = {
        channel: { ...savedChannel },
        selectedChannelPreset: savedMatchedPreset,
      };
    }
  };

  const applyReconciledGroupPick = (savedData) => {
    const savedChannelId = String(savedData?.channel?.openConversationId || '').trim();
    const savedChannel = { ...(savedData?.channel || {}), openConversationId: savedChannelId || null };
    const nextPresets = normalizeChannelPresets(savedData.channelPresets, savedChannelId, savedData.channelPresetsEmpty === true);
    const matchedPreset = matchConversationPreset(savedChannelId, nextPresets);
    const nextChannel = reconcileChannelWithSaved(
      savedChannel,
      form.getFieldValue('channel') || {},
      channelBackupRef.current?.channel || null,
      { keepLocalConversationId: false },
    );
    setChannelPresets(nextPresets);
    updateSelectedChannelPreset(matchedPreset);
    form.setFieldValue('channel', nextChannel);
    if (channelBackupRef.current) {
      channelBackupRef.current = {
        channel: { ...savedChannel },
        selectedChannelPreset: matchedPreset,
      };
    }
  };

  const startPartialWriteRecovery = async ({
    prevBaseline,
    kind,
    deletedPresetId = '',
    pickedConversationId = '',
    pickedPresetName = '',
    submittedChannelPatch = null,
  }) => {
    pendingRecoveryRef.current = {
      prevBaseline,
      kind,
      deletedPresetId,
      pickedConversationId,
      pickedPresetName,
      submittedChannelPatch,
    };
    setSavedBaseline(null);
    setLoaded(false);
    if (kind === 'channel_save') {
      channelBackupRef.current = null;
      setChannelDrawerOpen(false);
    }
    return load({ allowDuringWrite: true });
  };

  const load = async ({ allowDuringWrite = false, preserveTemplateDrafts = false } = {}) => {
    if (!allowDuringWrite && (savingRef.current || resetting || selectingGroupRef.current)) return false;
    const reqId = ++loadReqIdRef.current;
    const startedFromDrawer = Boolean(withChannel && (preserveTemplateDrafts || channelBackupRef.current));
    const preLoadBaseline = lastSavedDataRef.current;
    setLoading(true);
    setLoadError('');
    try {
      const data = await api(loadPath);
      if (reqId !== loadReqIdRef.current) return false;
      const nextData = data?.data;
      if (!isCompleteSettingsPayload(nextData, payloadSchema)) {
        throw new Error('配置响应不完整，请刷新后重试');
      }
      const pendingRecovery = pendingRecoveryRef.current;
      if (pendingRecovery) {
        pendingRecoveryRef.current = null;
        const replacedFields = reconcileTemplatesAndEnabled(form, nextData, pendingRecovery.prevBaseline);
        clearActiveFieldIfReplaced(replacedFields);
        setSavedBaseline(nextData);
        if (withChannel) {
          if (pendingRecovery.kind === 'preset_delete') {
            applyReconciledPresetDelete(nextData, pendingRecovery.deletedPresetId);
          } else if (pendingRecovery.kind === 'channel_reconcile') {
            if (
              pendingRecovery.submittedChannelPatch
              && isChannelPatchConfirmed(pendingRecovery.submittedChannelPatch, nextData)
            ) {
              applyConfirmedChannelSave(nextData);
            } else {
              const confirmedClear = isClearedTargetConfirmed(pendingRecovery.submittedChannelPatch, nextData);
              applyReconciledPresetDelete(nextData, '', { confirmedClear });
            }
          } else if (pendingRecovery.kind === 'group_pick') {
            const confirmedPick = pendingRecovery.pickedConversationId
              ? isPresetUpsertConfirmed(pendingRecovery.pickedConversationId, pendingRecovery.pickedPresetName, nextData)
              : false;
            if (confirmedPick) {
              applyReconciledGroupPick(nextData);
            } else {
              applyReconciledPresetDelete(nextData, '');
            }
          } else if (pendingRecovery.kind === 'template_save' && channelBackupRef.current) {
            applyReconciledPresetDelete(nextData, '');
          } else {
            applyAuthoritativeChannelReplace(nextData);
          }
        }
      } else if (startedFromDrawer) {
        const replacedFields = reconcileTemplatesAndEnabled(form, nextData, preLoadBaseline);
        clearActiveFieldIfReplaced(replacedFields);
        setSavedBaseline(nextData);
        if (channelBackupRef.current) {
          applyReconciledPresetDelete(nextData, '');
        } else {
          applyAuthoritativeChannelReplace(nextData);
        }
      } else {
        applyLoadedConfig(nextData);
      }
      setLoaded(true);
      return true;
    } catch (err) {
      if (reqId === loadReqIdRef.current) {
        const msg = err?.message || '配置加载失败';
        setLoadError(msg);
        message.error(msg);
      }
      return false;
    } finally {
      if (reqId === loadReqIdRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    load();
    return () => { loadReqIdRef.current += 1; };
  }, [loadPath]);
  useEffect(() => { setInDingtalk(isDingtalkClient()); }, []);

  const openChannelDrawer = () => {
    if (!loaded || loading || savingRef.current || resetting || selectingGroupRef.current) return;
    const currentChannel = form.getFieldValue('channel') || {};
    channelBackupRef.current = {
      channel: { ...currentChannel },
      selectedChannelPreset,
    };
    channelTargetExplicitlyEditedRef.current = false;
    setChannelAdvancedKeys(selectedChannelPreset === CUSTOM_CHANNEL_PRESET ? ['advanced'] : []);
    setChannelDrawerOpen(true);
  };

  const closeChannelDrawer = (restoreDraft = true, { force = false } = {}) => {
    if (!force && (savingRef.current || selectingGroupRef.current)) return;
    if (restoreDraft && channelBackupRef.current) {
      form.setFieldValue('channel', { ...channelBackupRef.current.channel });
      updateSelectedChannelPreset(channelBackupRef.current.selectedChannelPreset);
    }
    channelBackupRef.current = null;
    channelTargetExplicitlyEditedRef.current = false;
    setChannelAdvancedKeys([]);
    setChannelDrawerOpen(false);
  };

  useEffect(() => {
    if (active) return;
    pickGenRef.current += 1;
    dismissPendingConfirms();
    setTestModalOpen(false);
    if (!postingGroupPickRef.current && selectingGroupRef.current) {
      selectingGroupRef.current = false;
      setSelectingGroup(false);
    }
    if (savingRef.current || postingGroupPickRef.current) return;
    setPresetManagerOpen(false);
    if (channelDrawerOpen) {
      closeChannelDrawer(true, { force: true });
    }
  }, [active, saving, selectingGroup, channelDrawerOpen]);

  const buildChannelPayload = () => {
    const currentChannel = { ...(form.getFieldValue('channel') || {}) };
    if (selectedChannelPreset === CLEAR_CHANNEL_PRESET) {
      currentChannel.openConversationId = null;
    } else if (selectedChannelPreset && selectedChannelPreset !== CUSTOM_CHANNEL_PRESET) {
      currentChannel.openConversationId = selectedChannelPreset;
    } else if (selectedChannelPreset === CUSTOM_CHANNEL_PRESET) {
      currentChannel.openConversationId = String(currentChannel.openConversationId || '').trim() || null;
    } else {
      currentChannel.openConversationId = null;
    }
    return currentChannel;
  };

  const partialSavePath = `${savePath}/patch`;

  const save = async () => {
    if (!canEdit || !loaded || loading || savingRef.current || resetting || selectingGroupRef.current) return false;
    if (!serverSupportsMode(lastSavedDataRef.current, 'templates')) {
      message.error('当前服务端版本不支持局部增量保存，请升级后端后刷新页面');
      return false;
    }
    try {
      await form.validateFields();
    } catch (err) {
      const firstPath = err?.errorFields?.[0]?.name;
      if (Array.isArray(firstPath) && firstPath[0] === 'templates' && firstPath[1]) {
        setActiveKey(String(firstPath[1]));
      }
      message.warning(err?.errorFields?.[0]?.errors?.[0] || '请补全必填字段');
      return false;
    }
    savingRef.current = true;
    setSaving(true);
    const prevBaseline = lastSavedDataRef.current;
    try {
      const rawPayload = form.getFieldsValue(true);
      const payload = buildTemplatesPatch(rawPayload, prevBaseline);
      const saved = await api(partialSavePath, { method: 'POST', body: payload });
      if (!isCompleteSettingsPayload(saved?.data, payloadSchema)) {
        const recovered = await startPartialWriteRecovery({ prevBaseline, kind: 'template_save' });
        if (!recovered) return false;
        if (isTemplatesPatchConfirmed(payload, lastSavedDataRef.current)) {
          message.success(`${title}已保存`);
          return true;
        }
        message.warning(`未能确认「${title}」已保存，已保留当前草稿并同步服务端最新配置，请核对后重试`);
        return false;
      }
      applyLoadedConfig(saved.data);
      setLoaded(true);
      message.success(`${title}已保存`);
      channelBackupRef.current = null;
      await load({ allowDuringWrite: true });
      return true;
    } catch (err) {
      message.error(err?.message || '保存失败');
      if (isAmbiguousWriteError(err)) {
        await startPartialWriteRecovery({ prevBaseline, kind: 'template_save' });
      }
      return false;
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const buildExpectedAudience = (baseline) => {
    if (!baseline?.channel || typeof baseline.channel !== 'object') return undefined;
    return {
      openConversationId: normalizeConversationIdForCompare(baseline.channel.openConversationId),
      broadcastAll: Boolean(baseline.channel.broadcastAll === true),
      recipients: normalizeRecipientsForCompare(baseline.channel.recipients),
    };
  };

  const buildChannelPatch = () => {
    const nextChannel = buildChannelPayload();
    const backup = channelBackupRef.current?.channel;
    if (!backup || typeof backup !== 'object') return nextChannel;
    const patch = {};
    const keys = new Set([...Object.keys(nextChannel), ...Object.keys(backup)]);
    for (const key of keys) {
      const nextVal = normalizeChannelFieldForCompare(key, nextChannel[key]);
      const prevVal = normalizeChannelFieldForCompare(key, backup[key]);
      if (!valuesEqual(nextVal, prevVal)) {
        patch[key] = Object.prototype.hasOwnProperty.call(nextChannel, key)
          ? (key === 'openConversationId' ? nextVal : nextChannel[key])
          : null;
      }
    }
    if (selectedChannelPreset === CLEAR_CHANNEL_PRESET) {
      patch.openConversationId = null;
    } else if (
      channelTargetExplicitlyEditedRef.current
      && lastSavedDataRef.current?.channelInherited?.openConversationId === true
    ) {
      const nextConvId = normalizeConversationIdForCompare(nextChannel.openConversationId);
      if (nextConvId) {
        patch.openConversationId = nextConvId;
      }
    }
    return patch;
  };

  const saveChannelConfig = async () => {
    if (!withChannel || !canEdit || !loaded || loading || savingRef.current || resetting || selectingGroupRef.current) return false;
    if (!lastSavedDataRef.current || typeof lastSavedDataRef.current !== 'object') {
      message.warning('配置基线未就绪，请先刷新页面');
      return false;
    }
    if (!serverSupportsMode(lastSavedDataRef.current, 'channel')) {
      message.error('当前服务端版本不支持群配置局部保存，请升级后端后刷新页面');
      return false;
    }
    if (selectedChannelPreset === CUSTOM_CHANNEL_PRESET) {
      const customConvId = String(form.getFieldValue(['channel', 'openConversationId']) || '').trim();
      if (!customConvId) {
        setChannelAdvancedKeys(['advanced']);
        message.warning('自定义群模式请填写目标群会话 ID');
        return false;
      }
    }
    savingRef.current = true;
    setSaving(true);
    const prevBaseline = lastSavedDataRef.current;
    let channelPatch = null;
    try {
      channelPatch = buildChannelPatch();
      const requestBody = {
        mode: 'channel',
        channel: channelPatch,
      };
      if (
        selectedChannelPreset
        && selectedChannelPreset !== CUSTOM_CHANNEL_PRESET
        && selectedChannelPreset !== CLEAR_CHANNEL_PRESET
        && Object.prototype.hasOwnProperty.call(channelPatch, 'openConversationId')
      ) {
        requestBody.selectedPresetId = selectedChannelPreset;
      }
      const audienceKeys = ['openConversationId', 'broadcastAll', 'recipients'];
      if (audienceKeys.some((key) => Object.prototype.hasOwnProperty.call(channelPatch, key))) {
        const expectedAudience = buildExpectedAudience(prevBaseline);
        if (expectedAudience) requestBody.expectedAudience = expectedAudience;
      }
      const saved = await api(partialSavePath, {
        method: 'POST',
        body: requestBody,
      });
      if (!isCompleteSettingsPayload(saved?.data, payloadSchema)) {
        const recovered = await startPartialWriteRecovery({
          prevBaseline,
          kind: 'channel_reconcile',
          submittedChannelPatch: channelPatch,
        });
        if (!recovered) return false;
        if (isChannelPatchConfirmed(channelPatch, lastSavedDataRef.current)) {
          applyAuthoritativeChannelReplace(lastSavedDataRef.current);
          setChannelDrawerOpen(false);
          setChannelAdvancedKeys([]);
          message.success('群发送配置已保存');
          return true;
        }
        message.warning('未能确认群发送配置已保存，已保留当前草稿并同步服务端最新配置，请核对后重试');
        return false;
      }
      const savedData = saved.data;
      const replacedFields = reconcileTemplatesAndEnabled(form, savedData, prevBaseline);
      clearActiveFieldIfReplaced(replacedFields);
      setSavedBaseline(savedData);
      applyAuthoritativeChannelReplace(savedData);
      message.success('群发送配置已保存');
      setChannelDrawerOpen(false);
      return true;
    } catch (err) {
      message.error(err?.message || '群发送配置保存失败');
      const status = Number(err?.status ?? err?.statusCode);
      if (status === 409 || isAmbiguousWriteError(err)) {
        await startPartialWriteRecovery({
          prevBaseline,
          kind: 'channel_reconcile',
          submittedChannelPatch: status === 409 ? null : channelPatch,
        });
      }
      return false;
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const reset = () => {
    if (!activeRef.current || !canEdit || !loaded || loading || savingRef.current || resetting || selectingGroupRef.current) return;
    let settled = false;
    const entry = { destroy: null, cancel: null };
    const cleanup = () => {
      if (settled) return;
      settled = true;
      pendingConfirmsRef.current.delete(entry);
    };
    const handle = modal.confirm({
      title: `恢复「${title}」默认配置？`,
      content: withChannel
        ? '将还原全局开关、全部群卡片模板文案，以及群发送配置、群预设列表与指定接收人等设置为系统默认版本。'
        : '将还原全局开关及全部私聊通知模板文案为系统默认版本。',
      okText: '确认恢复',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onCancel: () => {
        cleanup();
      },
      onOk: async () => {
        cleanup();
        if (!activeRef.current || !mountedRef.current) return;
        if (!canEdit || !loaded || loading || savingRef.current || resetting || selectingGroupRef.current) return;
        setResetting(true);
        try {
          const resp = await api(savePath, { method: 'POST', body: { reset: true } });
          if (!mountedRef.current) return;
          if (isCompleteSettingsPayload(resp?.data, payloadSchema)) {
            applyLoadedConfig(resp.data);
            setLoaded(true);
            message.success('已恢复默认');
            await load({ allowDuringWrite: true });
          } else {
            setSavedBaseline(null);
            setLoaded(false);
            pendingRecoveryRef.current = null;
            const reloaded = await load({ allowDuringWrite: true });
            if (reloaded && mountedRef.current) {
              message.warning('未能确认恢复默认是否已生效，已重新同步服务端最新配置，请核对当前设置');
            }
          }
        } catch (err) {
          if (!mountedRef.current) return;
          message.error(err?.message || '恢复默认失败');
          if (isAmbiguousWriteError(err)) {
            setSavedBaseline(null);
            setLoaded(false);
            pendingRecoveryRef.current = null;
            await load({ allowDuringWrite: true });
          }
        } finally {
          if (mountedRef.current) setResetting(false);
        }
      },
    });
    entry.destroy = () => handle?.destroy?.();
    if (!settled) pendingConfirmsRef.current.add(entry);
  };

  const selectChannelPreset = (value) => {
    if (editorLocked) return;
    const prevPreset = selectedChannelPresetRef.current;
    updateSelectedChannelPreset(value);
    channelTargetExplicitlyEditedRef.current = value !== CLEAR_CHANNEL_PRESET;
    if (value === CLEAR_CHANNEL_PRESET) {
      setChannelOpenConversationId('');
    } else if (value !== CUSTOM_CHANNEL_PRESET) {
      setChannelOpenConversationId(value);
    } else {
      if (prevPreset && prevPreset !== CUSTOM_CHANNEL_PRESET) {
        setChannelOpenConversationId('');
      }
      setChannelAdvancedKeys(['advanced']);
    }
  };

  const deleteChannelPresetById = async (deletedPresetId, { expectedAudience, expectedReplacementId } = {}) => {
    if (!lastSavedDataRef.current || typeof lastSavedDataRef.current !== 'object') {
      throw new Error('配置基线未就绪，请先刷新后重试');
    }
    if (!serverSupportsMode(lastSavedDataRef.current, 'delete_preset')) {
      throw new Error('当前服务端版本不支持按预设 ID 删除，请升级后端后刷新页面');
    }
    const prevBaseline = lastSavedDataRef.current;
    let saved;
    try {
      const deleteBody = {
        mode: 'delete_preset',
        openConversationId: deletedPresetId,
      };
      if (expectedAudience) deleteBody.expectedAudience = expectedAudience;
      if (expectedReplacementId !== undefined) deleteBody.expectedReplacementId = expectedReplacementId;
      saved = await api(partialSavePath, {
        method: 'POST',
        body: deleteBody,
      });
    } catch (err) {
      const status = Number(err?.status ?? err?.statusCode);
      if (status === 409 || isAmbiguousWriteError(err)) {
        message.error(err?.message || '删除群预设状态未知，正在重新同步配置');
        await startPartialWriteRecovery({
          prevBaseline,
          kind: 'preset_delete',
          deletedPresetId: status === 409 ? '' : deletedPresetId,
        });
        return false;
      }
      throw err;
    }
    if (!isCompleteSettingsPayload(saved?.data, payloadSchema)) {
      const recovered = await startPartialWriteRecovery({ prevBaseline, kind: 'preset_delete', deletedPresetId });
      if (!recovered) return false;
      const authoritativePresets = Array.isArray(lastSavedDataRef.current?.channelPresets)
        ? lastSavedDataRef.current.channelPresets
        : [];
      const stillExists = authoritativePresets.some((item) => String(item?.openConversationId || '').trim() === deletedPresetId);
      if (stillExists) {
        message.warning('未能确认群预设已删除，服务端仍包含该预设，请核对后重试');
        return false;
      }
      return true;
    }
    const savedData = saved.data;
    const replacedFields = reconcileTemplatesAndEnabled(form, savedData, prevBaseline);
    clearActiveFieldIfReplaced(replacedFields);
    setSavedBaseline(savedData);
    applyReconciledPresetDelete(savedData, deletedPresetId);
    return true;
  };

  const removeChannelPreset = async (preset) => {
    if (!preset || preset.synthetic || !activeRef.current || editorLocked || selectingGroupRef.current || savingRef.current) return;
    const baselineAtConfirm = lastSavedDataRef.current;
    const expectedAudience = buildExpectedAudience(baselineAtConfirm);
    const { persistedAudienceNote, unsavedDraftNote } = buildAudienceConfirmDetail(
      expectedAudience,
      form.getFieldValue('channel'),
    );
    const persistedTargetId = String(baselineAtConfirm?.channel?.openConversationId || '').trim();
    const isKnownActiveTarget = persistedTargetId === preset.openConversationId;
    const remainingPresets = persistedChannelPresets.filter((item) => item.openConversationId !== preset.openConversationId);
    const nextPreset = remainingPresets[0] || null;
    const expectedReplacementId = nextPreset?.openConversationId || null;
    const confirmContent = isKnownActiveTarget
      ? (nextPreset
        ? `“${preset.name}”是当前生效的目标群。删除后会立即生效（即使不保存抽屉配置），并将服务端实际推送目标切换为“${nextPreset.name}”（以服务端最新配置为准）；新目标群将沿用${persistedAudienceNote}${unsavedDraftNote}不会删除钉钉群本身。`
        : `“${preset.name}”是当前生效的目标群且删除后无剩余预设。删除后会立即生效（即使不保存抽屉配置），可能导致群推送变为未配置状态（若服务端配置了环境变量默认群则会拦截删除）；${persistedAudienceNote}${unsavedDraftNote}不会删除钉钉群本身。`)
      : `删除“${preset.name}”后会立即从服务端预设列表移除（不会删除钉钉群本身）。如果该预设在服务端最新配置中恰好为当前生效目标群，删除将要求重新核对最新推送范围（当前已知：${persistedAudienceNote}）后执行。`;
    const ok = await new Promise((resolve) => {
      let settled = false;
      const entry = { destroy: null, cancel: null };
      const finish = (val) => {
        if (settled) return;
        settled = true;
        pendingConfirmsRef.current.delete(entry);
        resolve(val);
      };
      entry.cancel = () => finish(false);
      const handle = modal.confirm({
        title: '删除群预设？',
        content: confirmContent,
        okText: '删除',
        cancelText: '取消',
        okButtonProps: { danger: true },
        onOk: () => finish(Boolean(activeRef.current && mountedRef.current)),
        onCancel: () => finish(false),
      });
      entry.destroy = () => handle?.destroy?.();
      if (!settled) pendingConfirmsRef.current.add(entry);
    });
    if (!ok || !activeRef.current || !mountedRef.current || editorLocked || selectingGroupRef.current || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    try {
      const okDeleted = await deleteChannelPresetById(preset.openConversationId, {
        expectedAudience,
        expectedReplacementId,
      });
      if (okDeleted) message.success('群预设已删除');
    } catch (err) {
      message.error(err?.message || '删除群预设失败');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const chooseDingtalkGroup = async () => {
    if (editorLocked || selectingGroupRef.current || savingRef.current) return;
    if (!isDingtalkClient()) {
      message.info('请在钉钉客户端内打开后台后再选择群聊');
      return;
    }
    selectingGroupRef.current = true;
    setSelectingGroup(true);
    const pickGen = ++pickGenRef.current;
    let ownsWriteLock = false;
    try {
      const { dd, cfg } = await initDingtalkJsapi(['chooseChat', 'biz.chat.chooseChat']);
      if (pickGen !== pickGenRef.current || !activeRef.current || !mountedRef.current) return;
      const chooseChat = dd?.chooseChat
        ? dd.chooseChat.bind(dd)
        : (dd?.biz?.chat?.chooseChat ? dd.biz.chat.chooseChat.bind(dd.biz.chat) : null);
      if (!chooseChat) {
        throw new Error('当前钉钉版本不支持获取群会话 ID，请升级钉钉客户端后重试');
      }
      const selected = await withTimeout(new Promise((resolve, reject) => {
        const handleFail = (err) => reject(new Error(err?.errorMessage || err?.message || '未选择群聊'));
        chooseChat({
          corpId: cfg.corpId,
          isConfirm: false,
          isAllowCreateGroup: false,
          onlyGroup: true,
          conversationTypes: ['group'],
          max: 1,
          multiple: false,
          success: (data) => resolve(data),
          fail: handleFail,
          onSuccess: (data) => resolve(data),
          onFail: handleFail,
        });
      }), 20000, '钉钉选择群聊超时，请重新选择');
      if (pickGen !== pickGenRef.current || !activeRef.current || !mountedRef.current) return;
      assertGroupConversation(selected);
      const conversation = extractDingtalkConversation(selected);
      if (!conversation.openConversationId) {
        modal.error({
          title: '钉钉没有返回群会话 ID',
          width: 720,
          okText: '知道了',
          content: <Space direction="vertical" style={{ width: '100%' }}>
            <Typography.Text>当前钉钉返回里没有 openConversationId，无法保存为群预设。请把下面内容发给开发排查。</Typography.Text>
            <Input.TextArea rows={8} readOnly value={toDebugJson(selected)} />
          </Space>,
        });
        return;
      }
      const presetName = String(conversation.name || '').trim() || '钉钉群聊';
      const prevBaseline = lastSavedDataRef.current;
      if (!serverSupportsMode(prevBaseline, 'upsert_preset')) {
        message.error('当前服务端版本不支持带并发校验的群预设激活，请升级后端后刷新页面');
        return;
      }
      const expectedAudience = buildExpectedAudience(prevBaseline);
      const { persistedAudienceNote, unsavedDraftNote } = buildAudienceConfirmDetail(
        expectedAudience,
        form.getFieldValue('channel'),
      );
      const confirmed = await new Promise((resolve) => {
        let settled = false;
        const entry = { destroy: null, cancel: null };
        const finish = (val) => {
          if (settled) return;
          settled = true;
          pendingConfirmsRef.current.delete(entry);
          resolve(val);
        };
        entry.cancel = () => finish(false);
        const handle = modal.confirm({
          title: '确认立即启用该钉钉群？',
          content: `选择“${presetName}”后会立即保存为预设并激活为当前生效的推送目标群（即使不点击“保存配置”也会立即生效）。新目标群将沿用${persistedAudienceNote}${unsavedDraftNote}`,
          okText: '确认启用',
          cancelText: '取消',
          onOk: () => finish(Boolean(pickGen === pickGenRef.current && activeRef.current && mountedRef.current)),
          onCancel: () => finish(false),
        });
        entry.destroy = () => handle?.destroy?.();
        if (!settled) pendingConfirmsRef.current.add(entry);
      });
      if (!confirmed || pickGen !== pickGenRef.current || !activeRef.current || !mountedRef.current) return;
      const conversationMeta = getRawConversation(selected);
      let data;
      ownsWriteLock = true;
      postingGroupPickRef.current = true;
      try {
        data = await api('/admin/settings/group-card/preset/patch', {
          method: 'POST',
          body: {
            name: presetName,
            openConversationId: conversation.openConversationId,
            conversationType: conversationMeta.type ?? conversationMeta.chatType ?? conversationMeta.conversationType ?? conversationMeta.bizType ?? '',
            isGroup: conversationMeta.isGroup ?? conversationMeta.group ?? null,
            memberCount: conversationMeta.memberCount || conversationMeta.membersCount || conversationMeta.userCount || null,
            ...(expectedAudience ? { expectedAudience } : {}),
          },
        });
      } catch (err) {
        const status = Number(err?.status ?? err?.statusCode);
        if (status === 409 || isAmbiguousWriteError(err)) {
          message.error(err?.message || '保存群预设状态未知，正在重新同步配置');
          await startPartialWriteRecovery({
            prevBaseline,
            kind: status === 409 ? 'channel_reconcile' : 'group_pick',
            pickedConversationId: status === 409 ? '' : conversation.openConversationId,
            pickedPresetName: status === 409 ? '' : presetName,
          });
          return;
        }
        throw err;
      } finally {
        postingGroupPickRef.current = false;
      }
      if (!isCompleteSettingsPayload(data?.data, payloadSchema)) {
        const recovered = await startPartialWriteRecovery({
          prevBaseline,
          kind: 'group_pick',
          pickedConversationId: conversation.openConversationId,
          pickedPresetName: presetName,
        });
        if (recovered) {
          if (isPresetUpsertConfirmed(conversation.openConversationId, presetName, lastSavedDataRef.current)) {
            message.success('已保存群预设并立即启用为当前目标群（未保存的接收人等配置需点击“保存配置”生效）');
          } else {
            message.warning('未能确认群预设已保存并生效，已保留当前草稿并同步服务端最新配置，请核对后重试');
          }
        }
        return;
      }
      const savedPresetData = data.data;
      const replacedFields = reconcileTemplatesAndEnabled(form, savedPresetData, prevBaseline);
      clearActiveFieldIfReplaced(replacedFields);
      setSavedBaseline(savedPresetData);
      applyReconciledGroupPick(savedPresetData);
      message.success('已保存群预设并立即启用为当前目标群（未保存的接收人等配置需点击“保存配置”生效）');
    } catch (err) {
      if ((ownsWriteLock || pickGen === pickGenRef.current) && String(err?.message || '') !== 'cancel') {
        message.error(err?.message || '选择群聊失败');
      }
    } finally {
      if (ownsWriteLock) {
        postingGroupPickRef.current = false;
        selectingGroupRef.current = false;
        setSelectingGroup(false);
      } else if (pickGen === pickGenRef.current) {
        selectingGroupRef.current = false;
        setSelectingGroup(false);
      }
    }
  };

  const checkGroupCardConfig = async () => {
    const hide = message.loading('正在检测群卡配置…', 0);
    setChecking(true);
    try {
      const data = await api('/admin/settings/group-card/check');
      const result = data.data || {};
      const items = Array.isArray(result.items) ? result.items : [];
      const hasWarn = items.some((item) => item.status === 'warn');
      modal.info({
        title: result.ok ? (hasWarn ? '群卡配置基本可用，有提示' : '群卡配置可用') : '群卡配置需要补全',
        width: 640,
        okText: '知道了',
        content: <Space direction="vertical" style={{ width: '100%' }}>
          <Typography.Text type="secondary">{result.note || '检测不发送真实消息。'}</Typography.Text>
          <div className="group-channel-check-list">
            {items.map((item) => {
              const status = item.status || (item.ok ? 'ok' : 'fail');
              return <div key={item.key} className={`group-channel-check-item is-${status}`}>
                <span>{item.label}</span>
                <b>{item.statusText || (item.ok ? '正常' : '缺失或不可用')}</b>
                {item.message ? <Typography.Text type="secondary">{item.message}</Typography.Text> : null}
              </div>;
            })}
          </div>
        </Space>,
      });
    } catch (err) {
      modal.error({
        title: '检测失败',
        okText: '知道了',
        content: err.message || '检测接口没有返回结果，请刷新后重试。',
      });
    } finally {
      hide?.();
      setChecking(false);
    }
  };

  const insertVariable = (templateKey, key) => {
    if (editorLocked) return;
    const token = `{{${key}}}`;
    const targetPath = (activeField?.templateKey === templateKey && activeField?.namePath)
      ? activeField.namePath
      : ['templates', templateKey, 'content'];
    const current = String(form.getFieldValue(targetPath) || '');
    const rawStart = (activeField?.templateKey === templateKey && Number.isInteger(activeField.start))
      ? activeField.start
      : current.length;
    const start = Math.max(0, Math.min(current.length, rawStart));
    const rawEnd = (activeField?.templateKey === templateKey && Number.isInteger(activeField.end))
      ? activeField.end
      : start;
    const end = Math.max(start, Math.min(current.length, rawEnd));
    form.setFieldValue(targetPath, `${current.slice(0, start)}${token}${current.slice(end)}`);
    setActiveField({
      templateKey,
      namePath: targetPath,
      start: start + token.length,
      end: start + token.length,
    });
  };

  const selectedPresetName = getPresetName(selectedChannelPreset, channelPresets);
  const watchedChannelId = String(watchedChannel?.openConversationId || '').trim();
  const targetGroupLabel = !loaded
    ? '未获取'
    : (selectedPresetName || (watchedChannelId ? '自定义群' : '未配置'));
  const enabledCount = templates.filter((item) => watchedTemplates?.[item.key]?.enabled !== false).length;
  const globalStatusText = !loaded
    ? (loading ? '配置加载中' : '配置未获取')
    : (watchedEnabled === false ? '全局已关闭' : '全局已启用');

  return (
    <>
    <Form form={form} layout="vertical">
      {loadError && !loading && (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 12 }}
          message={`配置加载失败：${loadError}`}
          action={<Button size="small" loading={loading} disabled={saving || resetting || selectingGroup} onClick={() => load()}>重新加载</Button>}
        />
      )}
      {loaded && !partialSupported && canEdit && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message="当前服务端版本较旧，不支持局部增量保存；为防止覆盖配置，已暂停保存编辑，请升级后端后刷新。"
        />
      )}
      <div className="msg-studio-topbar">
        <Space size={14} wrap>
          <Space size={8}>
            <Form.Item name="enabled" valuePropName="checked" noStyle>
              <Switch disabled={editorLocked} />
            </Form.Item>
            <Typography.Text strong>{globalStatusText}</Typography.Text>
          </Space>
          <Tag>{loaded ? `${enabledCount} / ${templates.length} 项启用` : `- / ${templates.length} 项启用`}</Tag>
          {withChannel && (
            <Tag icon={<TeamOutlined />} color="blue">
              目标群：{targetGroupLabel}
            </Tag>
          )}
        </Space>
        <Space wrap>
          {withChannel && (
            <Button icon={<SettingOutlined />} disabled={formBusy} onClick={openChannelDrawer}>
              群发送配置
            </Button>
          )}
          {canTest && (
            <Button icon={<SendOutlined />} disabled={formBusy} onClick={() => setTestModalOpen(true)}>
              发送测试
            </Button>
          )}
          <Button onClick={() => load()} loading={loading} disabled={saving || resetting || selectingGroup}>刷新</Button>
          {canEdit && <Button danger loading={resetting} disabled={formBusy} onClick={reset}>恢复默认</Button>}
          {canEdit && <Button type="primary" loading={saving} disabled={editorLocked} onClick={save}>保存</Button>}
        </Space>
      </div>

      <div className="msg-studio-grid">
        <Card className="msg-studio-nav" styles={{ body: { padding: 8 } }} loading={loading}>
          <div className="msg-nav-list">
            {templates.map((item) => {
              const isEnabled = loaded && watchedTemplates?.[item.key]?.enabled !== false;
              const isActive = item.key === activeKey;
              return (
                <button
                  type="button"
                  key={item.key}
                  className={`msg-nav-item${isActive ? ' is-active' : ''}`}
                  onClick={() => setActiveKey(item.key)}
                >
                  <span className={`msg-nav-dot${isEnabled ? ' is-on' : ''}`} aria-hidden="true" />
                  <span className="msg-nav-label">{item.label}</span>
                  {loaded && !isEnabled && <span className="msg-nav-off">关</span>}
                </button>
              );
            })}
          </div>
        </Card>

        <Card className="msg-studio-editor" loading={loading}>
          {templates.map((item) => (
            <div key={item.key} style={{ display: item.key === activeKey ? 'block' : 'none' }}>
              <TemplateEditorPane
                item={item}
                withButtons={withButtons}
                canEdit={canEdit && partialSupported}
                locked={formBusy || !partialSupported}
                onActiveField={setActiveField}
                onInsertVar={insertVariable}
              />
            </div>
          ))}
        </Card>
      </div>

      {withChannel && (
        <Drawer
          title="群发送配置"
          open={channelDrawerOpen}
          onClose={() => closeChannelDrawer(true)}
          width={560}
          className="product-edit-drawer"
          forceRender
          footer={
            <div className="product-drawer-footer" style={{ justifyContent: 'space-between' }}>
              <Button onClick={checkGroupCardConfig} loading={checking} disabled={saving}>检测配置</Button>
              <Space>
                <Button disabled={saving || selectingGroup} onClick={() => closeChannelDrawer(true)}>关闭</Button>
                {canEdit && (
                  <Button
                    type="primary"
                    loading={saving}
                    disabled={editorLocked}
                    onClick={saveChannelConfig}
                  >
                    保存配置
                  </Button>
                )}
              </Space>
            </div>
          }
        >
          <div className="product-edit-form">
            {loadError && !loading && (
              <Alert
                type="error"
                showIcon
                style={{ marginBottom: 12 }}
                message={`配置加载失败：${loadError}`}
                action={<Button size="small" loading={loading} disabled={saving || resetting || selectingGroup} onClick={() => load({ preserveTemplateDrafts: true })}>重新加载</Button>}
              />
            )}
            <div className="product-form-section">
              <div className="product-form-section-title">目标群聊</div>
              <Form.Item label="群会话预设">
                <Select
                  disabled={editorLocked}
                  value={selectedChannelPreset || undefined}
                  placeholder="未配置（请选择目标群）"
                  options={channelPresetOptions}
                  onChange={selectChannelPreset}
                />
              </Form.Item>
              <Space wrap style={{ marginBottom: 14 }}>
                {inDingtalk && (
                  <Button type="primary" htmlType="button" onClick={chooseDingtalkGroup} loading={selectingGroup} disabled={editorLocked}>
                    从钉钉选择群聊
                  </Button>
                )}
                {canEdit && (
                  <Button htmlType="button" disabled={editorLocked} onClick={() => setPresetManagerOpen(true)}>
                    管理群预设
                  </Button>
                )}
              </Space>
              <div className="product-form-grid-2">
                <Form.Item label="全员广播" name={['channel', 'broadcastAll']} valuePropName="checked" style={{ marginBottom: 0 }}>
                  <Switch disabled={editorLocked} />
                </Form.Item>
              </div>
              <Form.Item label="指定接收人" name={['channel', 'recipients']} style={{ marginTop: 12, marginBottom: 0 }}>
                <Input.TextArea
                  readOnly={!canEdit || !partialSupported}
                  disabled={formBusy || !partialSupported}
                  className={!canEdit || !partialSupported ? 'readonly-input' : ''}
                  rows={2}
                  placeholder="留空按默认；多个 UserID 用逗号或换行分隔"
                />
              </Form.Item>
            </div>

            <div className="product-form-section">
              <Collapse
                className="group-channel-advanced"
                ghost
                activeKey={channelAdvancedKeys}
                onChange={(keys) => setChannelAdvancedKeys(Array.isArray(keys) ? keys : (keys ? [keys] : []))}
                items={[{
                  key: 'advanced',
                  label: '高级配置：群 ID、卡片模板与字段映射',
                  forceRender: true,
                  children: (
                    <Space direction="vertical" style={{ width: '100%' }} size={4}>
                      <Form.Item label="群会话 ID" name={['channel', 'openConversationId']}>
                        <Input
                          readOnly={!canEdit || !partialSupported || selectedChannelPreset !== CUSTOM_CHANNEL_PRESET}
                          disabled={formBusy || !partialSupported}
                          className={!canEdit || !partialSupported || selectedChannelPreset !== CUSTOM_CHANNEL_PRESET ? 'readonly-input' : ''}
                          placeholder={selectedChannelPreset === CUSTOM_CHANNEL_PRESET ? '填写钉钉群 openConversationId' : (selectedChannelPreset === CLEAR_CHANNEL_PRESET ? '保存后清除目标群（若有环境变量默认群则回退）' : '已从预设自动填入')}
                          onChange={() => {
                            if (selectedChannelPresetRef.current === CUSTOM_CHANNEL_PRESET) {
                              channelTargetExplicitlyEditedRef.current = true;
                            }
                          }}
                        />
                      </Form.Item>
                      <Form.Item label="操作人 UserID" name={['channel', 'operatorUserid']}>
                        <Input readOnly={!canEdit || !partialSupported} disabled={formBusy || !partialSupported} className={!canEdit || !partialSupported ? 'readonly-input' : ''} />
                      </Form.Item>
                      <Form.Item label="卡片模板 ID" name={['channel', 'cardTemplateId']}>
                        <Input readOnly={!canEdit || !partialSupported} disabled={formBusy || !partialSupported} className={!canEdit || !partialSupported ? 'readonly-input' : ''} />
                      </Form.Item>
                      <Form.Item label="搜索图标" name={['channel', 'searchIcon']}>
                        <Input readOnly={!canEdit || !partialSupported} disabled={formBusy || !partialSupported} className={!canEdit || !partialSupported ? 'readonly-input' : ''} placeholder="可选，填写图标地址" />
                      </Form.Item>
                      <div className="product-form-grid-2">
                        <Form.Item label="标题字段 Key" name={['channel', 'titleKey']} style={{ marginBottom: 0 }}>
                          <Input readOnly={!canEdit || !partialSupported} disabled={formBusy || !partialSupported} className={!canEdit || !partialSupported ? 'readonly-input' : ''} placeholder="留空使用默认" />
                        </Form.Item>
                        <Form.Item label="内容字段 Key" name={['channel', 'contentKey']} style={{ marginBottom: 0 }}>
                          <Input readOnly={!canEdit || !partialSupported} disabled={formBusy || !partialSupported} className={!canEdit || !partialSupported ? 'readonly-input' : ''} placeholder="例如 spyj_neirong" />
                        </Form.Item>
                      </div>
                    </Space>
                  ),
                }]}
              />
            </div>
          </div>
        </Drawer>
      )}

      </Form>

      {withChannel && (
        <Modal
          title="管理群预设"
          open={presetManagerOpen}
          onCancel={() => { if (!saving) setPresetManagerOpen(false); }}
          footer={<Button disabled={saving} onClick={() => setPresetManagerOpen(false)}>关闭</Button>}
          width={560}
        >
          {loadError && !loading && (
            <Alert
              type="error"
              showIcon
              style={{ marginBottom: 12 }}
              message={`配置加载失败：${loadError}`}
              action={<Button size="small" loading={loading} disabled={saving || resetting || selectingGroup} onClick={() => load({ preserveTemplateDrafts: true })}>重新加载</Button>}
            />
          )}
          {persistedChannelPresets.length ? (
            <div className="group-channel-preset-list">
              {persistedChannelPresets.map((preset) => (
                <div className="group-channel-preset-item" key={preset.openConversationId}>
                  <Typography.Text strong>{preset.name}</Typography.Text>
                  <Button danger size="small" loading={saving} onClick={() => removeChannelPreset(preset)} disabled={editorLocked}>删除</Button>
                </div>
              ))}
            </div>
          ) : (
            <Typography.Text type="secondary">暂无已保存的群预设（自定义目标群请在抽屉中使用“清除目标群”移除）</Typography.Text>
          )}
        </Modal>
      )}

      {withChannel ? (
        <GroupTestModal
          open={testModalOpen}
          onClose={() => setTestModalOpen(false)}
          defaultEvent={activeKey}
        />
      ) : (
        <NotifyTestModal
          open={testModalOpen}
          onClose={() => setTestModalOpen(false)}
          defaultEvent={activeKey}
          canSearchUsers={canSearchUsers}
        />
      )}
    </>
  );
}

export default function Messages({ me, onTabChange, initialTab }) {
  const canEdit = hasPermission(me, 'messages:edit');
  const canTest = hasPermission(me, 'messages:test');
  const canSearchUsers = hasPermission(me, 'users:view');
  const validTabs = ['notify', 'group'];
  const [activeTab, setActiveTab] = useState(() => resolveTabKey(initialTab, validTabs, 'notify'));

  useEffect(() => {
    setActiveTab(resolveTabKey(initialTab, validTabs, 'notify'));
  }, [initialTab]);

  const changeTab = (next) => {
    setActiveTab(next);
    onTabChange?.(next);
  };

  return (
    <Tabs
      className="page-tabs"
      activeKey={activeTab}
      onChange={changeTab}
      items={[
        {
          key: 'notify',
          label: '私聊通知模板',
          children: (
            <SettingsEditor
              title="私聊通知模板"
              loadPath="/admin/settings/notify"
              savePath="/admin/settings/notify"
              templates={notifyTemplates}
              canEdit={canEdit}
              canTest={canTest}
              canSearchUsers={canSearchUsers}
              active={activeTab === 'notify'}
            />
          ),
        },
        {
          key: 'group',
          label: '群卡片模板',
          children: (
            <SettingsEditor
              title="群卡片模板"
              loadPath="/admin/settings/group-card"
              savePath="/admin/settings/group-card"
              templates={groupTemplates}
              withChannel
              withButtons
              canEdit={canEdit}
              canTest={canTest}
              active={activeTab === 'group'}
            />
          ),
        },
      ]}
    />
  );
}

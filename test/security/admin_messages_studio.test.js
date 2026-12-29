import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { createServer } from 'vite';
import reactPlugin from '@vitejs/plugin-react';
import {
  getGroupCardSettings,
  getNotifySettings,
  saveGroupCardSettings,
  saveNotifySettings,
  upsertGroupCardPreset,
} from '../../src/services/systemSettings.js';
import { buildEffectiveGroupCardSettings } from '../../src/services/groupCardNotifyService.js';
import { registerAdminSettingsRoutes } from '../../src/routes/admin/settingsRoutes.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ADMIN_APP_DIR = path.join(ROOT_DIR, 'src/admin-app');

class FakeNode {
  constructor(tag, ownerDocument) {
    this.nodeType = tag === '#text' ? 3 : tag === '#comment' ? 8 : 1;
    this.tagName = tag.toUpperCase();
    this.nodeName = this.nodeType === 1 ? this.tagName : tag;
    this.ownerDocument = ownerDocument;
    this.childNodes = [];
    this.parentNode = null;
    this.style = {};
    this.attributes = new Map();
    this._listeners = new Map();
    this.value = '';
    this.disabled = false;
  }

  get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
  get firstChild() { return this.childNodes[0] || null; }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] || null; }
  get nextSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return this.parentNode.childNodes[idx + 1] || null;
  }

  get textContent() {
    if (this.nodeType === 3) return this.nodeValue;
    return this.childNodes.map((c) => c.textContent).join('');
  }

  set textContent(val) {
    this.childNodes = [];
    if (val !== null && val !== undefined && String(val) !== '') {
      this.appendChild(this.ownerDocument.createTextNode(String(val)));
    }
  }

  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore(child, ref) {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    child.parentNode = this;
    this.childNodes.splice(idx < 0 ? this.childNodes.length : idx, 0, child);
    return child;
  }

  removeChild(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }

  setAttribute(name, val) {
    this.attributes.set(name, String(val));
    if (name === 'id') this.id = String(val);
    if (name === 'disabled') this.disabled = true;
  }

  getAttribute(name) { return this.attributes.get(name) ?? null; }
  removeAttribute(name) {
    this.attributes.delete(name);
    if (name === 'disabled') this.disabled = false;
  }

  addEventListener(type, fn) {
    const list = this._listeners.get(type) || [];
    list.push(fn);
    this._listeners.set(type, list);
  }

  removeEventListener(type, fn) {
    const list = this._listeners.get(type) || [];
    this._listeners.set(type, list.filter((item) => item !== fn));
  }

  dispatchEvent(ev) {
    ev.target = ev.target || this;
    ev.currentTarget = this;
    for (const fn of (this._listeners.get(ev.type) || [])) fn(ev);
    return true;
  }
}

function findNodes(root, predicate, out = []) {
  if (!root) return out;
  if (predicate(root)) out.push(root);
  for (const child of root.childNodes || []) findNodes(child, predicate, out);
  return out;
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(condition, description, { timeoutMs = 4000, intervalMs = 15 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() <= deadline) {
    let result = null;
    await React.act(async () => {
      try {
        result = condition();
        lastError = null;
      } catch (err) {
        lastError = err;
        result = null;
      }
    });
    if (result) return result;
    await React.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    });
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${description}${lastError ? ` (${lastError.message})` : ''}`);
}

function installFakeDom() {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLIFrameElement: globalThis.HTMLIFrameElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  const prevNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const doc = {
    nodeType: 9,
    documentElement: null,
    body: null,
    activeElement: null,
    defaultView: null,
    createElement(tag) { return new FakeNode(tag, doc); },
    createElementNS(_ns, tag) { return new FakeNode(tag, doc); },
    createTextNode(text) {
      const node = new FakeNode('#text', doc);
      node.nodeValue = String(text);
      return node;
    },
    createComment(text) {
      const node = new FakeNode('#comment', doc);
      node.nodeValue = String(text);
      return node;
    },
    addEventListener() {},
    removeEventListener() {},
  };
  doc.documentElement = doc.createElement('html');
  doc.body = doc.createElement('body');
  doc.documentElement.appendChild(doc.body);

  if (typeof globalThis.navigator === 'undefined') {
    Object.defineProperty(globalThis, 'navigator', {
      value: { userAgent: 'node' },
      configurable: true,
      writable: true,
    });
  }

  const fakeWindow = {
    document: doc,
    navigator: globalThis.navigator,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true; },
    HTMLElement: FakeNode,
    HTMLIFrameElement: class HTMLIFrameElement extends FakeNode {},
  };
  doc.defaultView = fakeWindow;

  globalThis.window = fakeWindow;
  globalThis.document = doc;
  globalThis.HTMLElement = FakeNode;
  globalThis.HTMLIFrameElement = fakeWindow.HTMLIFrameElement;
  globalThis.Element = FakeNode;
  globalThis.Node = FakeNode;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  return {
    doc,
    restore() {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete globalThis[k];
        else globalThis[k] = v;
      }
      if (prevNavigatorDesc) Object.defineProperty(globalThis, 'navigator', prevNavigatorDesc);
      else delete globalThis.navigator;
    },
  };
}

function createHarnessPlugin() {
  return {
    name: 'bob-messages-studio-test-harness',
    enforce: 'pre',
    resolveId(source) {
      if (source === 'antd') return '\0virtual:antd-harness';
      if (source === '@ant-design/icons') return '\0virtual:mock-icons';
      if (source.endsWith('/api.js') || source === '../api.js') return '\0virtual:mock-api';
      if (source.endsWith('/dingtalkJsapi.js') || source === '../utils/dingtalkJsapi.js') return '\0virtual:mock-dd';
      return null;
    },
    load(id) {
      if (id === '\0virtual:mock-icons') {
        return `
          import React from 'react';
          const Icon = () => React.createElement('span');
          export const DeleteOutlined = Icon;
          export const PlusOutlined = Icon;
          export const SendOutlined = Icon;
          export const SettingOutlined = Icon;
          export const TeamOutlined = Icon;
        `;
      }
      if (id === '\0virtual:mock-dd') {
        return `
          export function isDingtalkClient() { return Boolean(globalThis.__MSG_TEST__?.dingtalk?.isClient); }
          export async function initDingtalkJsapi() {
            return {
              cfg: { corpId: 'corp_test' },
              dd: {
                chooseChat: (opts) => {
                  const res = globalThis.__MSG_TEST__?.dingtalk?.nextChat?.();
                  if (res && typeof res.then === 'function') {
                    res.then((val) => opts.success?.(val), (err) => opts.fail?.(err));
                  } else {
                    opts.success?.(res);
                  }
                },
              },
            };
          }
        `;
      }
      if (id === '\0virtual:mock-api') {
        return `
          export function qs(params) {
            const sp = new URLSearchParams();
            for (const [k, v] of Object.entries(params || {})) {
              if (v !== undefined && v !== null && v !== '') sp.set(k, String(v));
            }
            return sp.toString();
          }
          export async function api(url, opts = {}) {
            return globalThis.__MSG_TEST__.api(url, opts);
          }
        `;
      }
      if (id === '\0virtual:antd-harness') {
        return `
          import React from 'react';
          import FieldFormPkg, { Field, List } from 'rc-field-form';
          const FieldForm = FieldFormPkg.default || FieldFormPkg;
          function Form({ form, onFinish, children }) {
            return React.createElement(FieldForm, { form, onFinish }, children);
          }
          Form.useForm = FieldForm.useForm;
          Form.useWatch = FieldForm.useWatch;
          Form.Item = ({ name, rules, valuePropName, children, label }) => {
            if (!name) return React.createElement('div', { 'data-label': label || '' }, children);
            const pathKey = Array.isArray(name) ? name.join('.') : String(name);
            return React.createElement('div', { 'data-form-item': pathKey, 'data-label': label || '' },
              React.createElement(Field, { name, rules, valuePropName }, children));
          };
          Form.List = List;

          const passthrough = (tag) => ({ children }) => React.createElement(tag, null, children);
          export const Alert = ({ message, action, type }) => React.createElement('div', { 'data-testid': 'alert', 'data-alert-type': type || '' }, message, action);
          export const App = {
            useApp: () => ({
              message: {
                success: (m) => globalThis.__MSG_TEST__.messages.push({ type: 'success', text: m }),
                error: (m) => globalThis.__MSG_TEST__.messages.push({ type: 'error', text: m }),
                warning: (m) => globalThis.__MSG_TEST__.messages.push({ type: 'warning', text: m }),
                info: (m) => globalThis.__MSG_TEST__.messages.push({ type: 'info', text: m }),
                loading: () => () => {},
              },
              modal: {
                confirm: (cfg) => {
                  const rec = { ...cfg, destroyed: false };
                  rec.destroy = () => { rec.destroyed = true; };
                  globalThis.__MSG_TEST__.confirms.push(rec);
                  return { destroy: rec.destroy };
                },
                info: () => {},
                error: (cfg) => globalThis.__MSG_TEST__.modalErrors.push(cfg),
              },
            }),
          };
          export const Button = ({ children, onClick, disabled, loading }) => {
            const clickId = globalThis.__MSG_TEST__.registerClick(onClick);
            return React.createElement('button', {
              type: 'button',
              'data-click-id': String(clickId),
              'data-loading': String(Boolean(loading)),
              disabled: Boolean(disabled),
            }, children);
          };
          export const Card = ({ children }) => React.createElement('div', null, children);
          export const Collapse = ({ items = [], activeKey, onChange }) => {
            const keys = Array.isArray(activeKey) ? activeKey : (activeKey ? [activeKey] : []);
            const toggleId = globalThis.__MSG_TEST__.registerClick((next) => onChange?.(next));
            return React.createElement('div', {
              'data-testid': 'collapse',
              'data-active-keys': keys.join(','),
              'data-change-id': String(toggleId),
            }, items.map((it) => React.createElement('div', { key: it.key }, it.label, it.children)));
          };
          export const Divider = () => React.createElement('hr');
          export const Drawer = ({ open, title, footer, children, forceRender }) => {
            if (!open && !forceRender) return null;
            return React.createElement('div', { 'data-testid': 'drawer', 'data-open': String(Boolean(open)), 'data-title': title || '' }, children, open ? footer : null);
          };
          export const Input = ({ value, onChange, onSelect, onFocus, disabled, readOnly }) => {
            const changeId = globalThis.__MSG_TEST__.registerClick(onChange);
            const selectId = globalThis.__MSG_TEST__.registerClick(onSelect || onFocus);
            return React.createElement('input', {
              value: value ?? '',
              disabled: Boolean(disabled),
              readOnly: Boolean(readOnly),
              'data-change-id': String(changeId),
              'data-select-id': String(selectId),
              onChange: (e) => onChange?.(e),
            });
          };
          Input.TextArea = ({ value, onChange, onSelect, onFocus, disabled, readOnly }) => {
            const changeId = globalThis.__MSG_TEST__.registerClick(onChange);
            const selectId = globalThis.__MSG_TEST__.registerClick(onSelect || onFocus);
            return React.createElement('textarea', {
              value: value ?? '',
              disabled: Boolean(disabled),
              readOnly: Boolean(readOnly),
              'data-change-id': String(changeId),
              'data-select-id': String(selectId),
              onChange: (e) => onChange?.(e),
            });
          };
          export const Modal = ({ open, title, onCancel, onOk, footer, children, confirmLoading }) => {
            if (!open) return null;
            return React.createElement('div', {
              'data-testid': 'modal',
              'data-title': title || '',
              'data-confirm-loading': String(Boolean(confirmLoading)),
            },
              children,
              footer || React.createElement('div', null,
                React.createElement('button', { type: 'button', 'data-click-id': String(globalThis.__MSG_TEST__.registerClick(onCancel)) }, '取消'),
                React.createElement('button', { type: 'button', 'data-loading': String(Boolean(confirmLoading)), 'data-click-id': String(globalThis.__MSG_TEST__.registerClick(onOk)) }, '确定')));
          };
          export const Select = ({ value, options = [], onChange, onSelect, onSearch, disabled }) => {
            const selectOption = (nextVal, option) => {
              onSelect?.(nextVal, option);
              if (nextVal !== value) onChange?.(nextVal, option);
            };
            const changeId = globalThis.__MSG_TEST__.registerClick(selectOption);
            const selectId = globalThis.__MSG_TEST__.registerClick((nextVal, option) => onSelect?.(nextVal, option));
            const searchId = globalThis.__MSG_TEST__.registerClick(onSearch);
            return React.createElement('div', {
              'data-testid': 'select',
              'data-value': value ?? '',
              'data-disabled': String(Boolean(disabled)),
              'data-change-id': String(changeId),
              'data-select-id': String(selectId),
              'data-search-id': String(searchId),
            }, options.map((opt) => React.createElement('span', { key: opt.value, 'data-opt': opt.value }, opt.label)));
          };
          export const Space = passthrough('div');
          export const Switch = ({ checked, onChange, disabled }) => {
            const changeId = globalThis.__MSG_TEST__.registerClick(() => onChange?.(!checked));
            return React.createElement('button', {
              type: 'button',
              role: 'switch',
              'data-checked': String(Boolean(checked)),
              'data-click-id': String(changeId),
              disabled: Boolean(disabled),
            }, checked ? 'on' : 'off');
          };
          export const Tabs = ({ activeKey, onChange, items = [] }) => {
            const [mountedKeys, setMountedKeys] = React.useState(() => (activeKey ? [activeKey] : []));
            React.useEffect(() => {
              if (!activeKey) return;
              setMountedKeys((prev) => (prev.includes(activeKey) ? prev : [...prev, activeKey]));
            }, [activeKey]);
            return React.createElement('div', { 'data-testid': 'tabs', 'data-active-tab': activeKey },
              React.createElement('div', { 'data-testid': 'tab-bar' },
                items.map((it) => React.createElement('button', {
                  key: it.key,
                  type: 'button',
                  'data-tab-key': it.key,
                  'data-click-id': String(globalThis.__MSG_TEST__.registerClick(() => onChange?.(it.key))),
                }, it.label))),
              items
                .filter((it) => it.key === activeKey || mountedKeys.includes(it.key))
                .map((it) => React.createElement('div', {
                  key: it.key,
                  'data-testid': 'tab-panel',
                  'data-tab-panel-key': it.key,
                  style: { display: it.key === activeKey ? 'block' : 'none' },
                }, it.children)));
          };
          export const Tag = passthrough('span');
          export const Tooltip = passthrough('span');
          export const Typography = { Text: passthrough('span') };
          export { Form };
        `;
      }
      return null;
    },
  };
}

function buildTemplatesPayload(keys) {
  const out = {};
  for (const k of keys) {
    out[k] = { enabled: true, title: `标题_${k}`, content: `正文_${k}`, buttons: [] };
  }
  return out;
}

const NOTIFY_KEYS = ['grant', 'deduct', 'redeem', 'mall_buy', 'transfer_out', 'transfer_in', 'red_packet', 'charity', 'market_sold', 'market_bought', 'late_offset'];
const GROUP_KEYS = ['manual', 'mall_open', 'mall_open_remind', 'mall_close_remind', 'mall_close', 'stock_low', 'stock_soldout', 'new_product'];

function createMockSettingsDb() {
  const rows = new Map();
  let txCount = 0;
  let forUpdateCount = 0;
  const db = {
    get stats() { return { txCount, forUpdateCount }; },
    async get(sql, params = []) {
      if (String(sql).includes('FOR UPDATE')) forUpdateCount += 1;
      const key = params[0];
      return rows.has(key) ? { value: rows.get(key) } : null;
    },
    async exec(sql, params = []) {
      const key = params[0];
      const val = params[1];
      if (String(sql).includes('DO NOTHING') && rows.has(key)) return;
      rows.set(key, val);
    },
    async transaction(fn) {
      txCount += 1;
      return fn(db);
    },
  };
  return db;
}

test('服务端群卡局部更新：channel 补丁与按 ID 删除预设均保留并发模板/开关/其他预设改动', async () => {
  const db = createMockSettingsDb();
  const baseTemplates = buildTemplatesPayload(GROUP_KEYS);
  await saveGroupCardSettings(db, {
    enabled: true,
    channelPresets: [
      { name: 'BOB大群', openConversationId: 'cid_main' },
      { name: '测试群', openConversationId: 'cid_test' },
    ],
    channel: { openConversationId: 'cid_main', broadcastAll: false, recipients: 'u_a' },
    templates: baseTemplates,
  });

  // 另一位管理员并发改了模板与开关并新增预设
  const concurrentTemplates = buildTemplatesPayload(GROUP_KEYS);
  concurrentTemplates.stock_low.title = '并发更新后的低库存标题';
  await saveGroupCardSettings(db, {
    enabled: false,
    channelPresets: [
      { name: 'BOB大群', openConversationId: 'cid_main' },
      { name: '测试群', openConversationId: 'cid_test' },
      { name: '新运营群', openConversationId: 'cid_ops' },
    ],
    channel: { openConversationId: 'cid_ops', broadcastAll: true, recipients: 'u_b' },
    templates: concurrentTemplates,
  });

  // 1) 抽屉保存 channel 补丁：
  //    a) 当另一位管理员并发修改了目标群或推送范围（broadcastAll / recipients）时，携带过期 expectedAudience 切换目标必须被 409 拦截，避免无意把全员广播应用到新群
  await assert.rejects(
    () => saveGroupCardSettings(db, {
      mode: 'channel',
      channel: { openConversationId: 'cid_test' },
      expectedAudience: { openConversationId: 'cid_main', broadcastAll: false, recipients: ['u_a'] },
    }),
    (err) => err?.statusCode === 409 && String(err?.message || '').includes('推送范围'),
    'changing target group with stale expectedAudience must be rejected with 409',
  );
  assert.equal((await getGroupCardSettings(db)).channel.openConversationId, 'cid_ops', '409 conflict must not switch target group');

  //    b) 核对最新推送范围后携带匹配的 expectedAudience 切换目标：成功切换并保留并发模板/开关/预设/其他 channel 字段
  const afterChannel = await saveGroupCardSettings(db, {
    mode: 'channel',
    channel: { openConversationId: 'cid_test' },
    expectedAudience: { openConversationId: 'cid_ops', broadcastAll: true, recipients: ['u_b'] },
  });
  assert.equal(afterChannel.enabled, false);
  assert.equal(afterChannel.templates.stock_low.title, '并发更新后的低库存标题');
  assert.equal(afterChannel.channelPresets.length, 3);
  assert.equal(afterChannel.channel.openConversationId, 'cid_test');
  assert.equal(afterChannel.channel.broadcastAll, true);
  assert.deepEqual(afterChannel.channel.recipients, ['u_b']);

  //    c) 仅修改非推送范围字段（如 titleKey）不带 expectedAudience，保留并发目标群/广播/接收人修改
  const afterTitleKeyOnly = await saveGroupCardSettings(db, {
    mode: 'channel',
    channel: { titleKey: 'custom_title_key' },
  });
  assert.equal(afterTitleKeyOnly.channel.openConversationId, 'cid_test');
  assert.equal(afterTitleKeyOnly.channel.broadcastAll, true);
  assert.deepEqual(afterTitleKeyOnly.channel.recipients, ['u_b']);
  assert.equal(afterTitleKeyOnly.channel.titleKey, 'custom_title_key');

  //    d) 环境变量兜底（DB 为 null）也参与 effective audience 校验：env broadcastAll=true 与 expected false 冲突时拒绝 409
  const envAudienceDb = createMockSettingsDb();
  await saveGroupCardSettings(envAudienceDb, {
    enabled: true,
    channelPresets: [{ name: '群A', openConversationId: 'cid_a' }, { name: '群B', openConversationId: 'cid_b' }],
    channel: { openConversationId: null, broadcastAll: null, recipients: null },
    templates: baseTemplates,
  });
  await assert.rejects(
    () => saveGroupCardSettings(
      envAudienceDb,
      {
        mode: 'channel',
        channel: { openConversationId: 'cid_b' },
        expectedAudience: { openConversationId: 'cid_a', broadcastAll: false, recipients: [] },
      },
      { fallbackOpenConversationId: 'cid_a', fallbackBroadcastAll: true, fallbackRecipients: ['u_env'] },
    ),
    (err) => err?.statusCode === 409,
    'expectedAudience must compare against env-inherited effective broadcastAll and recipients',
  );

  // 2) 删除无关预设 cid_main：保留新运营群、当前目标群 cid_test 及并发模板改动
  const afterDeleteOther = await saveGroupCardSettings(db, {
    mode: 'delete_preset',
    openConversationId: 'cid_main',
  });
  assert.deepEqual(afterDeleteOther.channelPresets.map((p) => p.openConversationId), ['cid_test', 'cid_ops']);
  assert.equal(afterDeleteOther.channel.openConversationId, 'cid_test');
  assert.equal(afterDeleteOther.templates.stock_low.title, '并发更新后的低库存标题');

  // 3) 删除当前持久化目标群 cid_test：按最新服务端预设列表自动切到 cid_ops
  const afterDeleteActive = await saveGroupCardSettings(db, {
    mode: 'delete_preset',
    openConversationId: 'cid_test',
  });
  assert.deepEqual(afterDeleteActive.channelPresets.map((p) => p.openConversationId), ['cid_ops']);
  assert.equal(afterDeleteActive.channel.openConversationId, 'cid_ops');

  // 4) upsertGroupCardPreset 原子新增预设且保留并发模板，并在并发推送范围变更时返回 409 拦截
  await assert.rejects(
    () => upsertGroupCardPreset(db, {
      name: '钉钉直选群',
      openConversationId: 'cid_dd',
      expectedAudience: { openConversationId: 'cid_ops', broadcastAll: false, recipients: ['u_b'] },
    }),
    (err) => err?.statusCode === 409 && String(err?.message || '').includes('推送范围'),
    'upsertGroupCardPreset must reject stale expectedAudience with 409',
  );
  assert.equal((await getGroupCardSettings(db)).channel.openConversationId, 'cid_ops');

  const afterUpsert = await upsertGroupCardPreset(db, {
    name: '钉钉直选群',
    openConversationId: 'cid_dd',
    expectedAudience: { openConversationId: 'cid_ops', broadcastAll: true, recipients: ['u_b'] },
  });
  assert.equal(afterUpsert.channel.openConversationId, 'cid_dd');
  assert.equal(afterUpsert.channelPresets[0].openConversationId, 'cid_dd');
  assert.equal(afterUpsert.templates.stock_low.title, '并发更新后的低库存标题');

  // 4b) delete_preset 删除当前生效目标群时，校验 expectedAudience 与 expectedReplacementId；
  //     若并发修改了 broadcastAll 或替代目标群则 409 拒绝，删除非当前生效预设不受阻塞
  await assert.rejects(
    () => saveGroupCardSettings(db, {
      mode: 'delete_preset',
      openConversationId: 'cid_dd',
      expectedAudience: { openConversationId: 'cid_dd', broadcastAll: false, recipients: ['u_b'] },
      expectedReplacementId: 'cid_ops',
    }),
    (err) => err?.statusCode === 409 && String(err?.message || '').includes('推送范围'),
    'delete_preset of active target must reject stale expectedAudience with 409',
  );
  await assert.rejects(
    () => saveGroupCardSettings(db, {
      mode: 'delete_preset',
      openConversationId: 'cid_dd',
      expectedAudience: { openConversationId: 'cid_dd', broadcastAll: true, recipients: ['u_b'] },
      expectedReplacementId: 'cid_deleted_b',
    }),
    (err) => err?.statusCode === 409 && String(err?.message || '').includes('替代目标群已变化'),
    'delete_preset of active target must reject changed replacement target with 409',
  );
  assert.equal((await getGroupCardSettings(db)).channel.openConversationId, 'cid_dd');

  // 4c) 环境变量兜底场景下 upsertGroupCardPreset 与 delete_preset 均按生效推送范围校验
  const envUpsertDb = createMockSettingsDb();
  await saveGroupCardSettings(envUpsertDb, {
    enabled: true,
    channelPresets: [
      { name: '环境变量群A', openConversationId: 'cid_env_a' },
      { name: '替代群B', openConversationId: 'cid_env_b' },
    ],
    channel: { openConversationId: null, broadcastAll: null, recipients: null },
    templates: baseTemplates,
  });
  await assert.rejects(
    () => upsertGroupCardPreset(
      envUpsertDb,
      {
        name: '新群C',
        openConversationId: 'cid_env_c',
        expectedAudience: { openConversationId: 'cid_env_a', broadcastAll: false, recipients: [] },
      },
      { fallbackOpenConversationId: 'cid_env_a', fallbackBroadcastAll: true, fallbackRecipients: ['u_env'] },
    ),
    (err) => err?.statusCode === 409,
    'upsertGroupCardPreset must check env-inherited effective audience',
  );
  await assert.rejects(
    () => saveGroupCardSettings(
      envUpsertDb,
      {
        mode: 'delete_preset',
        openConversationId: 'cid_env_a',
        expectedAudience: { openConversationId: 'cid_env_a', broadcastAll: false, recipients: [] },
        expectedReplacementId: 'cid_env_b',
      },
      { fallbackOpenConversationId: 'cid_env_a', fallbackBroadcastAll: true, fallbackRecipients: ['u_env'] },
    ),
    (err) => err?.statusCode === 409,
    'delete_preset must check env-inherited effective audience when deleting env-active target',
  );

  // 5) mode: 'templates' 字段级局部合并：只改 manual.title 时，不覆盖另一位管理员对 stock_low.title 与 enabled 的并发改动
  const afterTemplatesOnly = await saveGroupCardSettings(db, {
    mode: 'templates',
    templates: { manual: { title: '独立保存后的手动标题' } },
  });
  assert.equal(afterTemplatesOnly.enabled, false, 'omitted enabled must preserve concurrent global switch');
  assert.equal(afterTemplatesOnly.templates.manual.title, '独立保存后的手动标题');
  assert.equal(afterTemplatesOnly.templates.stock_low.title, '并发更新后的低库存标题', 'unedited template must preserve concurrent edit');
  assert.equal(afterTemplatesOnly.channel.openConversationId, 'cid_dd');
  assert.deepEqual(afterTemplatesOnly.channelPresets.map((p) => p.openConversationId), ['cid_dd', 'cid_ops']);

  // 私聊通知同样支持 mode: 'templates' 并发模板/开关隔离
  const notifyDb = createMockSettingsDb();
  await saveNotifySettings(notifyDb, {
    enabled: false,
    templates: { ...buildTemplatesPayload(NOTIFY_KEYS), deduct: { enabled: true, title: '并发减币标题', content: '正文_deduct' } },
  });
  const afterNotifyPatch = await saveNotifySettings(notifyDb, {
    mode: 'templates',
    templates: { grant: { content: '正文_grant{{amount}}' } },
  });
  assert.equal(afterNotifyPatch.enabled, false);
  assert.equal(afterNotifyPatch.templates.deduct.title, '并发减币标题');
  assert.equal(afterNotifyPatch.templates.grant.content, '正文_grant{{amount}}');
  const persistedNotify = await getNotifySettings(notifyDb);
  assert.equal(persistedNotify.templates.grant.content, '正文_grant{{amount}}');

  // 6) 数据库中 openConversationId 为空但环境变量提供激活预设时：
  //    a) 有剩余预设：删除该激活预设后经 buildEffectiveGroupCardSettings 验证实际生效目标群切到剩余预设
  //    b) 仅剩最后一个预设且命中环境变量默认群：拒绝删除（400）避免静默继续向已删群发送
  const envCfg = { dingtalk: { groupOpenConversationId: 'cid_env' } };
  const inheritedDb = createMockSettingsDb();
  await saveGroupCardSettings(inheritedDb, {
    enabled: true,
    channelPresets: [
      { name: '环境变量默认群', openConversationId: 'cid_env' },
      { name: '备用群', openConversationId: 'cid_backup' },
    ],
    channel: { openConversationId: null, broadcastAll: false },
    templates: buildTemplatesPayload(GROUP_KEYS),
  });
  const afterDeleteInherited = await saveGroupCardSettings(
    inheritedDb,
    { mode: 'delete_preset', openConversationId: 'cid_env' },
    { fallbackOpenConversationId: 'cid_env' },
  );
  assert.deepEqual(afterDeleteInherited.channelPresets.map((p) => p.openConversationId), ['cid_backup']);
  assert.equal(
    buildEffectiveGroupCardSettings(envCfg, afterDeleteInherited).channel.openConversationId,
    'cid_backup',
    'effective target must switch to remaining preset when deleting env-inherited preset',
  );

  // 仅剩最后一个预设且环境变量有默认目标群时，拒绝删除（409 冲突）并保持原预设完整
  await assert.rejects(
    () => saveGroupCardSettings(
      inheritedDb,
      { mode: 'delete_preset', openConversationId: 'cid_backup' },
      { fallbackOpenConversationId: 'cid_env' },
    ),
    (err) => err?.statusCode === 409 && String(err?.message || '').includes('替代目标群'),
    'deleting the last active preset when env fallback exists must be rejected with 409',
  );
  const stillHasBackup = await getGroupCardSettings(inheritedDb);
  assert.deepEqual(stillHasBackup.channelPresets.map((p) => p.openConversationId), ['cid_backup']);
  assert.equal(
    buildEffectiveGroupCardSettings(envCfg, stillHasBackup).channel.openConversationId,
    'cid_backup',
  );

  // 同理：数据库 openConversationId 为空、仅剩一个与环境变量相同的预设时，也必须拒绝删除
  const lastEnvDb = createMockSettingsDb();
  await saveGroupCardSettings(lastEnvDb, {
    enabled: true,
    channelPresets: [{ name: '环境变量默认群', openConversationId: 'cid_env' }],
    channel: { openConversationId: null, broadcastAll: false },
    templates: buildTemplatesPayload(GROUP_KEYS),
  });
  await assert.rejects(
    () => saveGroupCardSettings(
      lastEnvDb,
      { mode: 'delete_preset', openConversationId: 'cid_env' },
      { fallbackOpenConversationId: 'cid_env' },
    ),
    (err) => err?.statusCode === 409,
    'deleting last env-inherited preset must be rejected instead of silently continuing delivery',
  );
  assert.equal(
    buildEffectiveGroupCardSettings(envCfg, await getGroupCardSettings(lastEnvDb)).channel.openConversationId,
    'cid_env',
  );

  // 7) 抽屉直接保存已被另一位管理员删除的命名预设时，服务端按 selectedPresetId 校验并拒绝（409），自定义目标 ID 仍正常放行
  await assert.rejects(
    () => saveGroupCardSettings(db, {
      mode: 'channel',
      selectedPresetId: 'cid_deleted_by_other',
      channel: { openConversationId: 'cid_deleted_by_other' },
    }),
    (err) => err?.statusCode === 409 && String(err?.message || '').includes('已被其他管理员删除'),
    'direct drawer save targeting a concurrently deleted named preset must be rejected with 409',
  );
  assert.equal((await getGroupCardSettings(db)).channel.openConversationId, 'cid_dd');

  // 8) 某预设已删除后被故意配置为自定义目标，另一位旧页面的重复 delete_preset 请求必须忽略，不得误重定向目标群
  const afterCustomTarget = await saveGroupCardSettings(db, {
    mode: 'channel',
    channel: { openConversationId: 'cid_custom_intentional' },
  });
  assert.equal(afterCustomTarget.channel.openConversationId, 'cid_custom_intentional');
  const afterStaleDelete = await saveGroupCardSettings(db, {
    mode: 'delete_preset',
    openConversationId: 'cid_custom_intentional',
  });
  assert.equal(afterStaleDelete.channel.openConversationId, 'cid_custom_intentional', 'stale delete_preset for absent preset must not redirect custom target');
  assert.deepEqual(afterStaleDelete.channelPresets.map((p) => p.openConversationId), ['cid_dd', 'cid_ops']);

  assert.ok(db.stats.txCount >= 8 && db.stats.forUpdateCount >= 8, 'partial updates must run inside locked transactions');

  const persisted = await getGroupCardSettings(db);
  assert.equal(persisted.channel.openConversationId, 'cid_custom_intentional');

  // 9) 路由层校验：/settings/group-card/preset/patch 必须携带完整 expectedAudience，缺失或格式非法返回 400 且不改动激活群；
  //    旧端点 /settings/group-card/preset 保持向后兼容；/settings/group-card/patch 对推送范围变更与删预设同样强制校验
  const routeHandlers = new Map();
  const mockRouter = {
    get(p, ...fns) { routeHandlers.set(`GET ${p}`, fns[fns.length - 1]); },
    post(p, ...fns) { routeHandlers.set(`POST ${p}`, fns[fns.length - 1]); },
  };
  registerAdminSettingsRoutes(mockRouter);

  const routeDb = createMockSettingsDb();
  const routeCfg = {
    dingtalk: {
      groupOpenConversationId: '',
      groupCardBroadcastAll: false,
      groupCardRecipients: [],
    },
  };
  await saveGroupCardSettings(routeDb, {
    enabled: true,
    channelPresets: [
      { name: '群A', openConversationId: 'cid_route_a' },
      { name: '群B', openConversationId: 'cid_route_b' },
    ],
    channel: { openConversationId: 'cid_route_a', broadcastAll: false, recipients: ['u_r1'] },
    templates: baseTemplates,
  });

  const invokeRoute = async (methodKey, body) => {
    const handler = routeHandlers.get(methodKey);
    assert.ok(handler, `route handler ${methodKey} must be registered`);
    let statusCode = 200;
    let payload = null;
    const req = { body, app: { locals: { db: routeDb, cfg: routeCfg } } };
    const res = {
      setHeader() {},
      status(code) { statusCode = code; return this; },
      json(data) { payload = data; return this; },
    };
    await handler(req, res);
    return { statusCode, payload };
  };

  // a) /preset/patch 缺少 expectedAudience 或字段不完整均返回 400 且不改激活群
  const badPresetMissing = await invokeRoute('POST /settings/group-card/preset/patch', {
    name: '新群X',
    openConversationId: 'cid_route_x',
  });
  assert.equal(badPresetMissing.statusCode, 400);
  const badPresetIncomplete = await invokeRoute('POST /settings/group-card/preset/patch', {
    name: '新群X',
    openConversationId: 'cid_route_x',
    expectedAudience: { openConversationId: 'cid_route_a', broadcastAll: false },
  });
  assert.equal(badPresetIncomplete.statusCode, 400);
  const badPresetMalformed = await invokeRoute('POST /settings/group-card/preset/patch', {
    name: '新群X',
    openConversationId: 'cid_route_x',
    expectedAudience: { openConversationId: 'cid_route_a', broadcastAll: 'false', recipients: ['u_r1'] },
  });
  assert.equal(badPresetMalformed.statusCode, 400);
  assert.equal((await getGroupCardSettings(routeDb)).channel.openConversationId, 'cid_route_a', '400 rejected /preset/patch must not change active group');

  // b) /preset/patch 携带完整但过期 expectedAudience 返回 409，匹配时返回 200 生效
  const badPresetMissingInherited = await invokeRoute('POST /settings/group-card/preset/patch', {
    name: '新群X',
    openConversationId: 'cid_route_x',
    expectedAudience: { openConversationId: 'cid_route_a', broadcastAll: false, recipients: ['u_r1'] },
  });
  assert.equal(badPresetMissingInherited.statusCode, 400);
  const conflictPreset = await invokeRoute('POST /settings/group-card/preset/patch', {
    name: '新群X',
    openConversationId: 'cid_route_x',
    expectedAudience: { openConversationId: 'cid_route_a', openConversationIdInherited: false, broadcastAll: true, recipients: ['u_r1'] },
  });
  assert.equal(conflictPreset.statusCode, 409);
  assert.equal((await getGroupCardSettings(routeDb)).channel.openConversationId, 'cid_route_a');

  const okPresetPatch = await invokeRoute('POST /settings/group-card/preset/patch', {
    name: '新群X',
    openConversationId: 'cid_route_x',
    expectedAudience: { openConversationId: 'cid_route_a', openConversationIdInherited: false, broadcastAll: false, recipients: ['u_r1'] },
  });
  assert.equal(okPresetPatch.statusCode, 200);
  assert.equal((await getGroupCardSettings(routeDb)).channel.openConversationId, 'cid_route_x');

  // c) 旧端点 /preset 仍允许不带 expectedAudience（兼容旧客户端）
  const okLegacyPreset = await invokeRoute('POST /settings/group-card/preset', {
    name: '旧端激活群',
    openConversationId: 'cid_route_legacy',
  });
  assert.equal(okLegacyPreset.statusCode, 200);
  assert.equal((await getGroupCardSettings(routeDb)).channel.openConversationId, 'cid_route_legacy');

  // d) /patch 修改推送范围或删除预设时缺少 expectedAudience / expectedReplacementId 返回 400 且不改动数据库
  const badChannelPatch = await invokeRoute('POST /settings/group-card/patch', {
    mode: 'channel',
    channel: { openConversationId: 'cid_route_b' },
  });
  assert.equal(badChannelPatch.statusCode, 400);
  const badDeletePatch = await invokeRoute('POST /settings/group-card/patch', {
    mode: 'delete_preset',
    openConversationId: 'cid_route_legacy',
    expectedAudience: { openConversationId: 'cid_route_legacy', openConversationIdInherited: false, broadcastAll: false, recipients: ['u_r1'] },
  });
  assert.equal(badDeletePatch.statusCode, 400);
  const missingDeleteTarget = await invokeRoute('POST /settings/group-card/patch', {
    mode: 'delete_preset',
    openConversationId: '   ',
    expectedAudience: { openConversationId: 'cid_route_legacy', openConversationIdInherited: false, broadcastAll: false, recipients: ['u_r1'] },
    expectedReplacementId: null,
  });
  assert.equal(missingDeleteTarget.statusCode, 400, 'delete_preset must reject missing or blank openConversationId');
  const arrayDeleteTarget = await invokeRoute('POST /settings/group-card/patch', {
    mode: 'delete_preset',
    openConversationId: ['cid_route_legacy'],
    expectedAudience: { openConversationId: 'cid_route_legacy', openConversationIdInherited: false, broadcastAll: false, recipients: ['u_r1'] },
    expectedReplacementId: null,
  });
  assert.equal(arrayDeleteTarget.statusCode, 400, 'delete_preset must reject non-string openConversationId');
  assert.equal(
    (await getGroupCardSettings(routeDb)).channelPresets.some((item) => item.openConversationId === 'cid_route_legacy'),
    true,
    'malformed delete_preset must not remove an existing preset',
  );
  const malformedChannelPatch = await invokeRoute('POST /settings/group-card/patch', {
    mode: 'channel',
    channel: 'cid_route_legacy',
  });
  assert.equal(malformedChannelPatch.statusCode, 400, 'channel patch must reject non-object channel payloads');
  const arrayModeDelete = await invokeRoute('POST /settings/group-card/patch', {
    mode: ['delete_preset'],
    openConversationId: 'cid_route_legacy',
    expectedAudience: { openConversationId: 'cid_route_legacy', openConversationIdInherited: false, broadcastAll: false, recipients: ['u_r1'] },
    expectedReplacementId: null,
  });
  assert.equal(arrayModeDelete.statusCode, 400, 'patch mode must be a string');
  const arrayChannelId = await invokeRoute('POST /settings/group-card/patch', {
    mode: 'channel',
    channel: { openConversationId: ['cid_route_b'] },
    expectedAudience: { openConversationId: 'cid_route_legacy', openConversationIdInherited: false, broadcastAll: false, recipients: ['u_r1'] },
  });
  assert.equal(arrayChannelId.statusCode, 400, 'channel patch must reject non-string openConversationId');
  const badBroadcast = await invokeRoute('POST /settings/group-card/patch', {
    mode: 'channel',
    channel: { broadcastAll: 'yes' },
    expectedAudience: { openConversationId: 'cid_route_legacy', openConversationIdInherited: false, broadcastAll: false, recipients: ['u_r1'] },
  });
  assert.equal(badBroadcast.statusCode, 400, 'channel patch must reject non-boolean broadcastAll');
  const badRecipients = await invokeRoute('POST /settings/group-card/patch', {
    mode: 'channel',
    channel: { recipients: [1] },
    expectedAudience: { openConversationId: 'cid_route_legacy', openConversationIdInherited: false, broadcastAll: false, recipients: ['u_r1'] },
  });
  assert.equal(badRecipients.statusCode, 400, 'channel patch must reject non-string recipients');
  const arrayNotifyMode = await invokeRoute('POST /settings/notify/patch', {
    mode: ['templates'],
    templates: {},
  });
  assert.equal(arrayNotifyMode.statusCode, 400, 'notify patch mode must be a string');
  const arrayPresetId = await invokeRoute('POST /settings/group-card/preset/patch', {
    name: '数组群',
    openConversationId: ['cid_route_b'],
    expectedAudience: { openConversationId: 'cid_route_legacy', openConversationIdInherited: false, broadcastAll: false, recipients: ['u_r1'] },
  });
  assert.equal(arrayPresetId.statusCode, 400, 'preset activation must reject non-string openConversationId');
  const objectPresetName = await invokeRoute('POST /settings/group-card/preset/patch', {
    name: { label: 'Operations' },
    openConversationId: 'cid_route_b',
    expectedAudience: { openConversationId: 'cid_route_legacy', openConversationIdInherited: false, broadcastAll: false, recipients: ['u_r1'] },
  });
  assert.equal(objectPresetName.statusCode, 400, 'preset activation must reject non-string name');
  const mismatchedPreset = await invokeRoute('POST /settings/group-card/patch', {
    mode: 'channel',
    selectedPresetId: 'cid_route_legacy',
    channel: { openConversationId: 'cid_route_b' },
    expectedAudience: { openConversationId: 'cid_route_legacy', openConversationIdInherited: false, broadcastAll: false, recipients: ['u_r1'] },
  });
  assert.equal(mismatchedPreset.statusCode, 400, 'selectedPresetId must match the proposed destination');
  const badTemplates = await invokeRoute('POST /settings/group-card/patch', {
    mode: 'templates',
    enabled: true,
    templates: 'invalid',
  });
  assert.equal(badTemplates.statusCode, 400, 'template patch must reject a non-object templates payload');
  const badNotifyTemplates = await invokeRoute('POST /settings/notify/patch', {
    mode: 'templates',
    enabled: false,
    templates: ['invalid'],
  });
  assert.equal(badNotifyTemplates.statusCode, 400, 'notify template patch must reject a non-object templates payload');
  const groupBeforeBadSwitch = await getGroupCardSettings(routeDb);
  const notifyBeforeBadSwitch = await getNotifySettings(routeDb);
  const badEnabled = await invokeRoute('POST /settings/group-card/patch', {
    mode: 'templates',
    enabled: 'false',
    templates: { manual: { title: 'Updated' } },
  });
  assert.equal(badEnabled.statusCode, 400, 'template patch must reject non-boolean enabled');
  const groupAfterBadSwitch = await getGroupCardSettings(routeDb);
  assert.equal(groupAfterBadSwitch.enabled, groupBeforeBadSwitch.enabled, 'malformed group-card switch must not change enabled');
  assert.equal(groupAfterBadSwitch.templates.manual.title, groupBeforeBadSwitch.templates.manual.title, 'malformed group-card switch must not persist template edits');
  const badNotifyEnabled = await invokeRoute('POST /settings/notify/patch', {
    mode: 'templates',
    enabled: 'false',
    templates: { grant: { title: 'NotifyUpdated' } },
  });
  assert.equal(badNotifyEnabled.statusCode, 400, 'notify template patch must reject non-boolean enabled');
  const notifyAfterBadSwitch = await getNotifySettings(routeDb);
  assert.equal(notifyAfterBadSwitch.enabled, notifyBeforeBadSwitch.enabled, 'malformed notify switch must not change enabled');
  assert.equal(
    notifyAfterBadSwitch.templates?.grant?.title,
    notifyBeforeBadSwitch.templates?.grant?.title,
    'malformed notify switch must not persist template edits',
  );
  assert.notEqual(notifyBeforeBadSwitch.templates?.grant?.title, undefined);
  const badTitleKey = await invokeRoute('POST /settings/group-card/patch', {
    mode: 'channel',
    channel: { titleKey: { label: 'title' } },
  });
  assert.equal(badTitleKey.statusCode, 400, 'channel patch must reject non-string metadata');
  assert.equal(
    (await getGroupCardSettings(routeDb)).channel.titleKey,
    groupBeforeBadSwitch.channel.titleKey,
    'malformed channel metadata must preserve the existing titleKey',
  );
  assert.equal((await getGroupCardSettings(routeDb)).channel.openConversationId, 'cid_route_legacy');
  assert.equal(
    (await getGroupCardSettings(routeDb)).channelPresets.some((item) => item.openConversationId === 'cid_route_legacy'),
    true,
    'malformed patch requests must leave persisted presets unchanged',
  );

  // e) 旧全量端点 /settings/group-card 与 /settings/notify 拒绝 partial mode（避免绕过 /patch 的并发校验）
  const legacyPartialChannel = await invokeRoute('POST /settings/group-card', {
    mode: 'channel',
    channel: { openConversationId: 'cid_route_b' },
  });
  assert.equal(legacyPartialChannel.statusCode, 400);
  const legacyPartialDelete = await invokeRoute('POST /settings/group-card', {
    mode: 'delete_preset',
    openConversationId: 'cid_route_legacy',
  });
  assert.equal(legacyPartialDelete.statusCode, 400);
  const legacyPartialNotify = await invokeRoute('POST /settings/notify', {
    mode: 'templates',
    templates: {},
  });
  assert.equal(legacyPartialNotify.statusCode, 400);
  assert.equal((await getGroupCardSettings(routeDb)).channel.openConversationId, 'cid_route_legacy');
  // 旧全量端点 reset: true 仍正常放行
  const legacyResetOk = await invokeRoute('POST /settings/group-card', { reset: true });
  assert.equal(legacyResetOk.statusCode, 200);
});

test('通知模板双栏工作台：未加载锁保存、变量插入与提交、群配置抽屉取消回滚、测试搜索防竞态与 Tab Hash 重置', async () => {
  const dom = installFakeDom();
  const clicks = new Map();
  let clickSeq = 0;

  let notifyLoadMode = 'fail';
  let notifyTitlePrefix = '标题';
  let failNextGroupGet = false;
  let deferredNextGroupGet = null;
  let deferredNextPresetPost = null;
  let deferredNextNotifyTestPost = null;
  let deferredNextGroupTestPost = null;
  let notifyTestPostCount = 0;
  let groupTestPostCount = 0;
  let skipCommitNextPresetPost = false;
  let skipCommitNextGroupPatch = false;
  let rejectNextPatchAsLegacy404 = false;
  let rejectNextPresetPatchAsLegacy404 = false;
  const presetPostPaths = [];
  let groupFallbackOpenConversationId = '';
  let dropBeforeNextGroupPost = false;
  let dropAfterNextGroupPost = false;
  let dropBeforeNextPresetPost = false;
  let customNextGroupGetData = null;
  let customNextGroupPostData = null;
  let customNextPresetPostData = null;
  const savedPayloads = [];
  const searchDeferreds = new Map();
  let presetResponseQueue = [];
  let dingtalkChatQueue = [];
  const notifyDb = createMockSettingsDb();
  await saveNotifySettings(notifyDb, {
    enabled: true,
    templates: buildTemplatesPayload(NOTIFY_KEYS),
  });
  const groupDb = createMockSettingsDb();
  await saveGroupCardSettings(groupDb, {
    enabled: true,
    channelPresets: [
      { name: 'BOB大群', openConversationId: 'cid_main' },
      { name: '测试群', openConversationId: 'cid_test' },
    ],
    channel: { openConversationId: 'cid_main', broadcastAll: false },
    templates: buildTemplatesPayload(GROUP_KEYS),
  });

  const testCfg = {
    dingtalk: {
      groupOpenConversationId: '',
      groupCardOperatorUserid: 'u_operator_default',
      groupCardBroadcastAll: false,
      groupCardRecipients: [],
      groupCardTitleKey: '',
      groupCardContentKey: 'spyj_neirong',
      groupCardSearchIcon: '',
    },
  };
  const toFrontendGroupCard = (saved) => buildEffectiveGroupCardSettings(testCfg, saved);

  globalThis.__MSG_TEST__ = {
    messages: [],
    confirms: [],
    modalErrors: [],
    dingtalk: {
      isClient: true,
      nextChat: () => dingtalkChatQueue.shift(),
    },
    registerClick(fn) {
      const id = ++clickSeq;
      clicks.set(String(id), fn);
      return id;
    },
    async api(url, opts = {}) {
      if (url === '/admin/settings/notify' && !opts.method) {
        if (notifyLoadMode === 'fail') throw new Error('notify load failed');
        if (notifyLoadMode === 'empty_templates') return { ok: true, data: { enabled: true, templates: {} } };
        const cur = await getNotifySettings(notifyDb);
        if (notifyTitlePrefix !== '标题') {
          const nextTpls = { ...cur.templates };
          for (const k of NOTIFY_KEYS) nextTpls[k] = { ...nextTpls[k], title: `${notifyTitlePrefix}_${k}` };
          return { data: { ...cur, templates: nextTpls, supportedModes: ['templates'] } };
        }
        return { data: { ...cur, supportedModes: ['templates'] } };
      }
      if ((url === '/admin/settings/notify' || url === '/admin/settings/notify/patch') && opts.method === 'POST') {
        if (url.endsWith('/patch') && rejectNextPatchAsLegacy404) {
          rejectNextPatchAsLegacy404 = false;
          const err = new Error('请求的资源不存在');
          err.status = 404;
          throw err;
        }
        savedPayloads.push({ path: url, method: opts.method, body: opts.body });
        const saved = await saveNotifySettings(notifyDb, opts.body);
        return { ok: true, data: { ...saved, supportedModes: ['templates'] } };
      }
      if (url === '/admin/settings/notify/test' && opts.method === 'POST') {
        notifyTestPostCount += 1;
        if (deferredNextNotifyTestPost) {
          const d = deferredNextNotifyTestPost;
          deferredNextNotifyTestPost = null;
          await d.promise;
        }
        return { ok: true };
      }
      if (url === '/admin/settings/group-card/test' && opts.method === 'POST') {
        groupTestPostCount += 1;
        if (deferredNextGroupTestPost) {
          const d = deferredNextGroupTestPost;
          deferredNextGroupTestPost = null;
          await d.promise;
        }
        return { ok: true };
      }
      if (url === '/admin/settings/group-card' && !opts.method) {
        if (deferredNextGroupGet) {
          const d = deferredNextGroupGet;
          deferredNextGroupGet = null;
          await d.promise;
        }
        if (failNextGroupGet) {
          failNextGroupGet = false;
          throw new Error('post-save reload failed');
        }
        if (customNextGroupGetData !== null) {
          const payload = customNextGroupGetData;
          customNextGroupGetData = null;
          return { ok: true, data: payload };
        }
        return { data: toFrontendGroupCard(await getGroupCardSettings(groupDb)) };
      }
      if ((url === '/admin/settings/group-card' || url === '/admin/settings/group-card/patch') && opts.method === 'POST') {
        if (url.endsWith('/patch') && rejectNextPatchAsLegacy404) {
          rejectNextPatchAsLegacy404 = false;
          const err = new Error('请求的资源不存在');
          err.status = 404;
          throw err;
        }
        savedPayloads.push({ path: url, method: opts.method, body: opts.body });
        if (dropBeforeNextGroupPost) {
          dropBeforeNextGroupPost = false;
          throw new TypeError('Failed to fetch');
        }
        const saved = (url.endsWith('/patch') && skipCommitNextGroupPatch)
          ? (skipCommitNextGroupPatch = false, await getGroupCardSettings(groupDb))
          : await saveGroupCardSettings(groupDb, opts.body, {
            fallbackOpenConversationId: groupFallbackOpenConversationId,
            fallbackBroadcastAll: testCfg.dingtalk.groupCardBroadcastAll === true,
            fallbackRecipients: testCfg.dingtalk.groupCardRecipients,
          });
        if (dropAfterNextGroupPost) {
          dropAfterNextGroupPost = false;
          throw new TypeError('Failed to fetch');
        }
        if (customNextGroupPostData !== null) {
          const payload = customNextGroupPostData;
          customNextGroupPostData = null;
          return { ok: true, data: payload };
        }
        return { ok: true, data: toFrontendGroupCard(saved) };
      }
      if ((url === '/admin/settings/group-card/preset' || url === '/admin/settings/group-card/preset/patch') && opts.method === 'POST') {
        presetPostPaths.push(url);
        if (url.endsWith('/patch') && rejectNextPresetPatchAsLegacy404) {
          rejectNextPresetPatchAsLegacy404 = false;
          const err = new Error('请求的资源不存在');
          err.status = 404;
          throw err;
        }
        if (dropBeforeNextPresetPost) {
          dropBeforeNextPresetPost = false;
          throw new TypeError('Failed to fetch');
        }
        if (deferredNextPresetPost) {
          const d = deferredNextPresetPost;
          deferredNextPresetPost = null;
          await d.promise;
        }
        if (skipCommitNextPresetPost) {
          skipCommitNextPresetPost = false;
        } else {
          const queued = presetResponseQueue.shift();
          if (queued) {
            await saveGroupCardSettings(groupDb, queued);
          } else {
            await upsertGroupCardPreset(groupDb, opts.body, {
              fallbackOpenConversationId: groupFallbackOpenConversationId,
              fallbackBroadcastAll: testCfg.dingtalk.groupCardBroadcastAll === true,
              fallbackRecipients: testCfg.dingtalk.groupCardRecipients,
            });
          }
        }
        if (customNextPresetPostData !== null) {
          const payload = customNextPresetPostData;
          customNextPresetPostData = null;
          return { ok: true, data: payload };
        }
        return { ok: true, data: toFrontendGroupCard(await getGroupCardSettings(groupDb)) };
      }
      if (url.startsWith('/admin/users?')) {
        const keyword = new URLSearchParams(url.split('?')[1]).get('keyword');
        const deferred = searchDeferreds.get(keyword);
        if (deferred) return deferred.promise;
        return { data: [] };
      }
      return { data: {} };
    },
  };

  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bob-vite-msg-'));
  const vite = await createServer({
    root: ADMIN_APP_DIR,
    cacheDir,
    configFile: false,
    logLevel: 'silent',
    server: { middlewareMode: true, watch: null, hmr: false, ws: false },
    ssr: { noExternal: ['antd', '@ant-design/icons'] },
    optimizeDeps: { noDiscovery: true },
    appType: 'custom',
    plugins: [createHarnessPlugin(), reactPlugin()],
  });

  const { createRoot } = await import('react-dom/client');
  const container = dom.doc.createElement('div');
  dom.doc.body.appendChild(container);
  const root = createRoot(container);

  const clickNode = async (node) => {
    assert.ok(node, 'expected clickable node');
    const fn = clicks.get(node.getAttribute('data-click-id'));
    assert.equal(typeof fn, 'function');
    await React.act(async () => {
      await fn();
    });
  };

  const clickNativeButton = async (btnNode) => {
    assert.ok(btnNode, 'expected native button node');
    const propsKey = Object.keys(btnNode).find((k) => k.startsWith('__reactProps$'));
    assert.ok(propsKey && typeof btnNode[propsKey]?.onClick === 'function', 'expected React onClick handler on native button');
    await React.act(async () => {
      await btnNode[propsKey].onClick({ preventDefault() {}, stopPropagation() {} });
    });
  };

  try {
    const { default: Messages } = await vite.ssrLoadModule('/src/pages/Messages.jsx');
    const me = { isSuperAdmin: true, permissions: ['messages:view', 'messages:edit', 'messages:test', 'users:view'] };

    // 1) 初始加载失败时：不得误报「全局已启用」，保存与测试按钮均禁用不可提交空配置
    await React.act(async () => {
      root.render(React.createElement(Messages, { me, initialTab: 'notify' }));
    });
    await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'alert' && n.textContent.includes('notify load failed'))[0],
      'load failure alert',
    );
    assert.ok(container.textContent.includes('配置未获取'), 'topbar must show unloaded state instead of fake enabled');
    const disabledSaveBtn = findNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent === '保存')[0];
    const disabledTestBtn = findNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent === '发送测试')[0];
    assert.equal(disabledSaveBtn.disabled, true, 'save button must be disabled before config loads');
    assert.equal(disabledTestBtn.disabled, true, 'test button must be disabled before config loads');

    // 1a) 私聊通知返回嵌套空 templates: {} 时必须视为不完整响应，不得解锁保存与测试
    notifyLoadMode = 'empty_templates';
    const reloadBtnEmpty = findNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent === '重新加载')[0];
    await clickNode(reloadBtnEmpty);
    await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'alert' && n.textContent.includes('配置响应不完整'))[0],
      'incomplete notify templates rejected',
    );
    assert.equal(findNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent === '保存')[0].disabled, true);
    assert.equal(findNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent === '发送测试')[0].disabled, true);

    // 恢复加载并真实点击 {{amount}} 变量胶囊插入到正文，验证提交载荷
    notifyLoadMode = 'ok';
    const reloadBtn = findNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent === '重新加载')[0];
    await clickNode(reloadBtn);
    const enabledSaveBtn = await waitFor(
      () => findNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent === '保存' && !n.disabled)[0],
      'enabled save button after reload',
    );
    assert.ok(container.textContent.includes('11 / 11 项启用'));

    const amountPill = findNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent.includes('{{amount}}'))[0];
    assert.ok(amountPill && !amountPill.disabled, 'expected enabled {{amount}} variable pill');
    await clickNativeButton(amountPill);
    await clickNode(enabledSaveBtn);
    await waitFor(() => savedPayloads.length === 1, 'notify settings saved');
    assert.equal(savedPayloads[0].path, '/admin/settings/notify/patch');
    assert.equal(savedPayloads[0].body.mode, 'templates', 'notify save must use delta templates mode');
    assert.equal(savedPayloads[0].body.templates.grant.title, undefined, 'unedited title must be omitted from delta save');
    assert.equal(savedPayloads[0].body.templates.grant.content, '正文_grant{{amount}}', 'clicking {{amount}} pill must insert token into grant content');
    const persistedNotifyAfterSave = await getNotifySettings(notifyDb);
    assert.equal(persistedNotifyAfterSave.templates.grant.title, '标题_grant', 'default variable insertion must not alter title');
    assert.equal(persistedNotifyAfterSave.templates.grant.content, '正文_grant{{amount}}');

    // 1b) 选中标题片段后点「刷新」重载配置：旧选区必须清空，再点变量胶囊应追加到正文而不删改新标题
    const grantTitleInput = findNodes(
      findNodes(container, (n) => n.getAttribute('data-form-item') === 'templates.grant.title')[0],
      (n) => n.tagName === 'INPUT',
    )[0];
    await React.act(async () => {
      clicks.get(grantTitleInput.getAttribute('data-select-id'))({ target: { selectionStart: 0, selectionEnd: 3 } });
    });
    notifyTitlePrefix = '刷新新标题';
    const refreshNotifyBtn = findNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent === '刷新' && !n.disabled)[0];
    await clickNode(refreshNotifyBtn);
    await waitFor(
      () => {
        const inp = findNodes(
          findNodes(container, (n) => n.getAttribute('data-form-item') === 'templates.grant.title')[0],
          (n) => n.tagName === 'INPUT',
        )[0];
        return inp?.value === '刷新新标题_grant';
      },
      'refreshed notify title loaded',
    );
    const amountPillAfterRefresh = findNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent.includes('{{amount}}'))[0];
    await clickNativeButton(amountPillAfterRefresh);
    const grantTitleAfterPill = findNodes(
      findNodes(container, (n) => n.getAttribute('data-form-item') === 'templates.grant.title')[0],
      (n) => n.tagName === 'INPUT',
    )[0];
    const grantContentAfterPill = findNodes(
      findNodes(container, (n) => n.getAttribute('data-form-item') === 'templates.grant.content')[0],
      (n) => n.tagName === 'TEXTAREA',
    )[0];
    assert.equal(grantTitleAfterPill.value, '刷新新标题_grant', 'stale title selection must be cleared on reload');
    assert.equal(grantContentAfterPill.value, '正文_grant{{amount}}{{amount}}', 'variable pill after reload must append to body');

    // 2) 私聊测试弹窗：较慢的旧搜索结果不得覆盖较新的搜索结果
    const testBtn = findNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent === '发送测试')[0];
    await clickNode(testBtn);
    const modal = await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'modal' && n.getAttribute('data-title') === '发送私聊测试')[0],
      'notify test modal',
    );
    const userSelect = findNodes(modal, (n) => n.getAttribute('data-testid') === 'select' && clicks.get(n.getAttribute('data-search-id')))[0];
    const onSearch = clicks.get(userSelect.getAttribute('data-search-id'));
    const slowSearch = createDeferred();
    const fastSearch = createDeferred();
    searchDeferreds.set('张', slowSearch);
    searchDeferreds.set('张三', fastSearch);
    let pSlow;
    let pFast;
    await React.act(async () => {
      pSlow = onSearch('张');
      pFast = onSearch('张三');
    });
    await React.act(async () => {
      fastSearch.resolve({ data: [{ userid: 'u_new', name: '张三' }] });
      await pFast;
    });
    await waitFor(
      () => findNodes(modal, (n) => n.getAttribute('data-opt') === 'u_new')[0],
      'fast search result rendered',
    );
    await React.act(async () => {
      slowSearch.resolve({ data: [{ userid: 'u_old', name: '张老' }] });
      await pSlow;
    });
    assert.equal(findNodes(modal, (n) => n.getAttribute('data-opt') === 'u_old').length, 0, 'stale user search response must not overwrite newer options');
    assert.equal(findNodes(modal, (n) => n.getAttribute('data-opt') === 'u_new').length, 1);
    // 选中接收人后关闭再重新打开私聊测试弹窗，之前的接收人必须被清空（需要重新选择）
    await React.act(async () => {
      clicks.get(userSelect.getAttribute('data-change-id'))('u_new');
    });
    assert.equal(userSelect.getAttribute('data-value'), 'u_new');
    const closeNotifyModalBtn = findNodes(modal, (n) => n.tagName === 'BUTTON' && n.textContent === '取消')[0];
    await clickNode(closeNotifyModalBtn);
    await waitFor(() => findNodes(container, (n) => n.getAttribute('data-testid') === 'modal').length === 0, 'notify test modal closed');
    const reopenNotifyTestBtn = findNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent === '发送测试' && !n.disabled)[0];
    await clickNode(reopenNotifyTestBtn);
    const reopenedNotifyModal = await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'modal' && n.getAttribute('data-title') === '发送私聊测试')[0],
      'notify test modal reopened',
    );
    const reopenedUserSelect = findNodes(reopenedNotifyModal, (n) => n.getAttribute('data-testid') === 'select' && clicks.get(n.getAttribute('data-search-id')))[0];
    assert.equal(reopenedUserSelect.getAttribute('data-value'), '', 'reopening private test modal must clear previous recipient');

    // 3) 群卡片模板 Tab：切换后原私聊测试弹窗自动关闭；抽屉修改可选字段 recipients 后取消应彻底回滚
    await React.act(async () => {
      root.render(React.createElement(Messages, { me, initialTab: 'group' }));
    });
    await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'modal').length === 0,
      'notify test modal auto-closed on switching to group tab',
    );
    const getGroupPanel = () => findNodes(container, (n) => n.getAttribute('data-tab-panel-key') === 'group')[0];
    const drawerOpenBtn = await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0],
      'group channel drawer button',
    );
    assert.ok(getGroupPanel().textContent.includes('目标群：BOB大群'));
    await clickNode(drawerOpenBtn);
    const drawer = await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
      'open group channel drawer',
    );
    const presetSelect = findNodes(drawer, (n) => n.getAttribute('data-testid') === 'select')[0];
    const onPresetChange = clicks.get(presetSelect.getAttribute('data-change-id'));
    const recipientsField = findNodes(drawer, (n) => n.getAttribute('data-form-item') === 'channel.recipients')[0];
    const recipientsTextarea = findNodes(recipientsField, (n) => n.tagName === 'TEXTAREA')[0];
    const onRecipientsChange = clicks.get(recipientsTextarea.getAttribute('data-change-id'));
    await React.act(async () => {
      onPresetChange('cid_test');
      onRecipientsChange({ target: { value: 'u_cancelled_recipient' } });
    });
    assert.ok(getGroupPanel().textContent.includes('目标群：测试群'));
    // 点击「关闭」取消修改，应彻底替换回原 channel 对象（不包含被取消的 recipients）
    const closeDrawerBtn = findNodes(drawer, (n) => n.tagName === 'BUTTON' && n.textContent === '关闭')[0];
    await clickNode(closeDrawerBtn);
    await waitFor(() => getGroupPanel().textContent.includes('目标群：BOB大群'), 'preset restored to BOB大群 after drawer cancel');
    const recipientsAfterCancel = findNodes(
      findNodes(getGroupPanel(), (n) => n.getAttribute('data-form-item') === 'channel.recipients')[0],
      (n) => n.tagName === 'TEXTAREA',
    )[0];
    assert.equal(recipientsAfterCancel.value, '', 'cancelled optional recipients field must be cleared in drawer form');
    // 主保存走 mode: 'templates'，不提交旧 channel/channelPresets，因此既不会持久化已取消抽屉草稿，也不会覆盖并发群配置
    const saveGroupBtn = findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '保存' && !n.disabled)[0];
    await clickNode(saveGroupBtn);
    await waitFor(() => savedPayloads.length === 2, 'group settings saved');
    assert.equal(savedPayloads[1].body.mode, 'templates', 'group main save must use templates-only mode');
    assert.equal(savedPayloads[1].body.channel, undefined, 'group main save must not submit stale channel');
    assert.equal(savedPayloads[1].body.channelPresets, undefined, 'group main save must not submit stale channelPresets');
    const persistedAfterMainSave = await getGroupCardSettings(groupDb);
    assert.equal(persistedAfterMainSave.channel.openConversationId, 'cid_main', 'cancelled drawer edit must not persist on main save');
    assert.equal(persistedAfterMainSave.channel.recipients, null, 'cancelled optional recipients field must remain unset');

    // 3b) 群发送配置抽屉独立保存：先校验 manual 编辑器面板可见，再修改模板草稿并在抽屉点「保存配置」
    const manualTitleField = findNodes(getGroupPanel(), (n) => n.getAttribute('data-form-item') === 'templates.manual.title')[0];
    let manualPaneVisible = true;
    for (let p = manualTitleField; p; p = p.parentNode) {
      if (p.style?.display === 'none') {
        manualPaneVisible = false;
        break;
      }
    }
    assert.equal(manualPaneVisible, true, 'manual template editor pane must be visible on group tab');
    const manualTitleInput = findNodes(manualTitleField, (n) => n.tagName === 'INPUT')[0];
    const onManualTitleChange = clicks.get(manualTitleInput.getAttribute('data-change-id'));
    await React.act(async () => {
      onManualTitleChange({ target: { value: '未保存草稿标题' } });
    });
    const drawerOpenBtn2 = await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0],
      're-open group channel drawer button',
    );
    await clickNode(drawerOpenBtn2);
    const drawer2 = await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
      're-opened group channel drawer',
    );
    const presetSelect2 = findNodes(drawer2, (n) => n.getAttribute('data-testid') === 'select')[0];
    const onPresetChange2 = clicks.get(presetSelect2.getAttribute('data-change-id'));
    await React.act(async () => {
      onPresetChange2('cid_test');
    });
    // 模拟另一位管理员在抽屉保存前并发更新了服务端模板 stock_low.title
    const beforeDrawerServer = await getGroupCardSettings(groupDb);
    beforeDrawerServer.templates.stock_low.title = '并发更新的低库存标题';
    await saveGroupCardSettings(groupDb, beforeDrawerServer);
    const saveChannelBtn = findNodes(drawer2, (n) => n.tagName === 'BUTTON' && n.textContent === '保存配置')[0];
    await clickNode(saveChannelBtn);
    await waitFor(() => savedPayloads.length === 3, 'drawer channel config saved independently');
    assert.equal(savedPayloads[2].body.mode, 'channel', 'drawer save must use channel-only partial mode');
    assert.equal(savedPayloads[2].body.templates, undefined, 'drawer save must not submit stale templates');
    assert.deepEqual(savedPayloads[2].body.channel, { openConversationId: 'cid_test' }, 'drawer save must only patch changed channel fields');
    const persistedAfterDrawer = await getGroupCardSettings(groupDb);
    assert.equal(persistedAfterDrawer.channel.openConversationId, 'cid_test', 'drawer save must persist new target group');
    assert.equal(persistedAfterDrawer.templates.manual.title, '标题_manual', 'drawer save must not publish unsaved template draft');
    assert.equal(persistedAfterDrawer.templates.stock_low.title, '并发更新的低库存标题', 'drawer save must not overwrite concurrent server template edit');
    // 主编辑器中未保存的模板草稿仍保留
    const manualTitleInputAfter = findNodes(
      findNodes(getGroupPanel(), (n) => n.getAttribute('data-form-item') === 'templates.manual.title')[0],
      (n) => n.tagName === 'INPUT',
    )[0];
    assert.equal(manualTitleInputAfter.value, '未保存草稿标题', 'unsaved template draft must remain intact after saving drawer config');

    // 3c) 钉钉选群后应合并服务端最新 channel 字段：保留抽屉内本地修改字段、同步其他管理员的新配置，取消抽屉则恢复服务端最新全量 channel
    const drawerOpenBtn3 = await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0],
      'open drawer for dingtalk group selection reconciliation',
    );
    await clickNode(drawerOpenBtn3);
    const drawer3 = await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
      'drawer open for dingtalk selection',
    );
    const titleKeyInput = findNodes(
      findNodes(drawer3, (n) => n.getAttribute('data-form-item') === 'channel.titleKey')[0],
      (n) => n.tagName === 'INPUT',
    )[0];
    await React.act(async () => {
      clicks.get(titleKeyInput.getAttribute('data-change-id'))({ target: { value: 'local_title_key' } });
    });
    dingtalkChatQueue.push({ openConversationId: 'cid_picked', title: '新钉钉群', chatType: 'group' });
    presetResponseQueue.push({
      enabled: true,
      channelPresets: [
        { name: 'BOB大群', openConversationId: 'cid_main' },
        { name: '测试群', openConversationId: 'cid_test' },
        { name: '新钉钉群', openConversationId: 'cid_picked' },
      ],
      channel: { openConversationId: 'cid_picked', broadcastAll: true, recipients: 'u_admin2' },
      templates: buildTemplatesPayload(GROUP_KEYS),
    });
    const pickGroupBtn = findNodes(drawer3, (n) => n.tagName === 'BUTTON' && n.textContent === '从钉钉选择群聊')[0];
    let pickGroupPromise1;
    await React.act(async () => {
      pickGroupPromise1 = clicks.get(pickGroupBtn.getAttribute('data-click-id'))();
    });
    const pickConfirm1 = await waitFor(
      () => globalThis.__MSG_TEST__.confirms.find((c) => c.title === '确认立即启用该钉钉群？'),
      'dingtalk group activation confirm opened',
    );
    assert.ok(
      String(pickConfirm1.content).includes('立即') && String(pickConfirm1.content).includes('指定接收人'),
      'dingtalk group selection must warn about immediate activation with persisted recipients',
    );
    await React.act(async () => {
      pickConfirm1.onOk();
      await pickGroupPromise1;
    });
    await waitFor(
      () => getGroupPanel().textContent.includes('目标群：新钉钉群'),
      'picked dingtalk group applied',
    );
    assert.ok(
      globalThis.__MSG_TEST__.messages.some((m) => m.type === 'success' && m.text.includes('立即启用为当前目标群')),
      'success message must distinguish immediate activation from merely adding a preset',
    );
    // 校验：选群完成后抽屉已同步服务端权威配置（含最新 recipients），随后编辑 titleKey 并点「保存配置」仅提交 titleKey 补丁
    const recipientsAfterPick = findNodes(
      findNodes(drawer3, (n) => n.getAttribute('data-form-item') === 'channel.recipients')[0],
      (n) => n.tagName === 'TEXTAREA',
    )[0];
    const titleKeyAfterPick = findNodes(
      findNodes(drawer3, (n) => n.getAttribute('data-form-item') === 'channel.titleKey')[0],
      (n) => n.tagName === 'INPUT',
    )[0];
    assert.equal(recipientsAfterPick.value, 'u_admin2', 'recipients must adopt newer server channel value after group selection');
    assert.equal(titleKeyAfterPick.value, '', 'drawer must sync cleanly to authoritative server channel after immediate group selection');
    await React.act(async () => {
      clicks.get(titleKeyAfterPick.getAttribute('data-change-id'))({ target: { value: 'local_title_key' } });
    });
    const saveChannelBtn3 = findNodes(drawer3, (n) => n.tagName === 'BUTTON' && n.textContent === '保存配置')[0];
    await clickNode(saveChannelBtn3);
    await waitFor(() => savedPayloads.length === 4, 'reconciled drawer channel config saved');
    assert.equal(savedPayloads[3].body.mode, 'channel');
    assert.deepEqual(savedPayloads[3].body.channel, { titleKey: 'local_title_key' });
    const persistedAfterPickSave = await getGroupCardSettings(groupDb);
    assert.equal(persistedAfterPickSave.channel.openConversationId, 'cid_picked');
    assert.equal(persistedAfterPickSave.channel.broadcastAll, true, 'must not overwrite newer broadcastAll from server');
    assert.deepEqual(persistedAfterPickSave.channel.recipients, ['u_admin2'], 'must not overwrite newer recipients from server');
    assert.equal(persistedAfterPickSave.channel.titleKey, 'local_title_key', 'must keep locally edited titleKey');

    // 先切到 mall_open 并选中其标题片段，验证稍后选群合并服务端新标题时会清空过期选区
    const mallOpenNavBtn = findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent.includes('商城开启'))[0];
    await clickNativeButton(mallOpenNavBtn);
    const mallOpenTitleBefore = findNodes(
      findNodes(getGroupPanel(), (n) => n.getAttribute('data-form-item') === 'templates.mall_open.title')[0],
      (n) => n.tagName === 'INPUT',
    )[0];
    await React.act(async () => {
      clicks.get(mallOpenTitleBefore.getAttribute('data-select-id'))({ target: { selectionStart: 0, selectionEnd: 3 } });
    });

    // 再测选群后取消抽屉：应回滚本地 titleKey，同时保留服务端返回的最新 recipients 与新标题并清空过期选区
    const drawerOpenBtn4 = await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0],
      'open drawer for cancel-after-pick check',
    );
    await clickNode(drawerOpenBtn4);
    const drawer4 = await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
      'drawer open for cancel-after-pick check',
    );
    const titleKeyInput4 = findNodes(
      findNodes(drawer4, (n) => n.getAttribute('data-form-item') === 'channel.titleKey')[0],
      (n) => n.tagName === 'INPUT',
    )[0];
    await React.act(async () => {
      clicks.get(titleKeyInput4.getAttribute('data-change-id'))({ target: { value: 'cancel_me_key' } });
    });
    dingtalkChatQueue.push({ openConversationId: 'cid_picked_2', title: '二号钉钉群', chatType: 'group' });
    const newerServerTemplates = buildTemplatesPayload(GROUP_KEYS);
    newerServerTemplates.mall_open.title = '其他管理员更新的开市标题';
    presetResponseQueue.push({
      enabled: false,
      channelPresets: [
        { name: 'BOB大群', openConversationId: 'cid_main' },
        { name: '二号钉钉群', openConversationId: 'cid_picked_2' },
      ],
      channel: { openConversationId: 'cid_picked_2', broadcastAll: false, recipients: 'u_admin3', titleKey: 'local_title_key' },
      templates: newerServerTemplates,
    });
    const pickGroupBtn4 = findNodes(drawer4, (n) => n.tagName === 'BUTTON' && n.textContent === '从钉钉选择群聊')[0];
    const confirmsBeforePick4 = globalThis.__MSG_TEST__.confirms.length;
    let pickGroupPromise4;
    await React.act(async () => {
      pickGroupPromise4 = clicks.get(pickGroupBtn4.getAttribute('data-click-id'))();
    });
    const pickConfirm4 = await waitFor(
      () => globalThis.__MSG_TEST__.confirms[confirmsBeforePick4],
      'second dingtalk group activation confirm opened',
    );
    await React.act(async () => {
      pickConfirm4.onOk();
      await pickGroupPromise4;
    });
    await waitFor(() => getGroupPanel().textContent.includes('目标群：二号钉钉群'), 'second picked dingtalk group applied');
    // 抽屉遮罩会挡住页面上的变量胶囊；关闭抽屉后再走管理员可点击的路径
    await clickNode(findNodes(drawer4, (n) => n.tagName === 'BUTTON' && n.textContent === '关闭')[0]);
    await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true').length === 0,
      'drawer closed before variable insertion',
    );
    // 校验：reconcile 替换了 mall_open.title 后已清空过期选区，点击 mall_open 的变量胶囊应追加到正文而不删改新标题
    const mallOpenVarPill = findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent.includes('{{open_time}}'))[0];
    await clickNativeButton(mallOpenVarPill);
    const mallOpenTitleAfterReconcile = findNodes(
      findNodes(getGroupPanel(), (n) => n.getAttribute('data-form-item') === 'templates.mall_open.title')[0],
      (n) => n.tagName === 'INPUT',
    )[0];
    const mallOpenContentAfterReconcile = findNodes(
      findNodes(getGroupPanel(), (n) => n.getAttribute('data-form-item') === 'templates.mall_open.content')[0],
      (n) => n.tagName === 'TEXTAREA',
    )[0];
    assert.equal(mallOpenTitleAfterReconcile.value, '其他管理员更新的开市标题', 'reconciled title must not be overwritten by stale selection');
    assert.equal(mallOpenContentAfterReconcile.value, '正文_mall_open{{open_time}}', 'variable pill after reconciliation must append to body');
    // 4) 抽屉、测试弹窗和恢复默认确认分别在可点击状态下打开，再切走 Tab：
    //    应自动关闭浮层、销毁未决确认弹窗，且保留未保存模板草稿与服务端最新未编辑模板/全局开关
    await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0]);
    await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
      'drawer reopened for tab-switch cleanup',
    );
    await React.act(async () => {
      root.render(React.createElement(Messages, { me, initialTab: '' }));
    });
    await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'tabs' && n.getAttribute('data-active-tab') === 'notify')[0],
      'tab reset to notify while drawer open',
    );
    await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true').length === 0,
      'group drawer closed when group tab becomes inactive',
    );
    await React.act(async () => {
      root.render(React.createElement(Messages, { me, initialTab: 'group' }));
    });
    await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'tabs' && n.getAttribute('data-active-tab') === 'group')[0],
      'switched back to group tab after drawer cleanup',
    );
    const groupTestBtn = findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '发送测试' && !n.disabled)[0];
    await clickNode(groupTestBtn);
    await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'modal' && n.getAttribute('data-title') === '发送群卡片测试')[0],
      'group test modal opened',
    );
    await React.act(async () => {
      root.render(React.createElement(Messages, { me, initialTab: '' }));
    });
    await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'modal').length === 0,
      'group test modal closed when group tab becomes inactive',
    );
    await React.act(async () => {
      root.render(React.createElement(Messages, { me, initialTab: 'group' }));
    });
    await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'tabs' && n.getAttribute('data-active-tab') === 'group')[0],
      'switched back to group tab after test modal cleanup',
    );
    const groupResetBtn = findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '恢复默认' && !n.disabled)[0];
    const confirmsBeforeReset = globalThis.__MSG_TEST__.confirms.length;
    await clickNode(groupResetBtn);
    assert.equal(globalThis.__MSG_TEST__.confirms.length, confirmsBeforeReset + 1, 'reset confirm dialog opened');
    const resetConfirm = globalThis.__MSG_TEST__.confirms[confirmsBeforeReset];
    assert.equal(resetConfirm.destroyed, false);
    assert.ok(String(resetConfirm.content).includes('群发送配置') && String(resetConfirm.content).includes('群预设列表'), 'group reset confirm must warn about channel and preset settings');
    await React.act(async () => {
      root.render(React.createElement(Messages, { me, initialTab: '' }));
    });
    await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'tabs' && n.getAttribute('data-active-tab') === 'notify')[0],
      'tab reset to notify when initialTab cleared',
    );
    assert.equal(resetConfirm.destroyed, true, 'reset confirm dialog must be destroyed when group tab becomes inactive');
    // 即使残留的 reset confirm 回调被误触，也不得对非激活 Tab 执行恢复默认
    await React.act(async () => {
      await resetConfirm.onOk?.();
    });
    assert.equal(savedPayloads.length, 4, 'inactive reset confirm callback must not post reset request');

    // 切回 group Tab：再测预设删除确认弹窗在切走 Tab 时自动销毁并按取消结束
    await React.act(async () => {
      root.render(React.createElement(Messages, { me, initialTab: 'group' }));
    });
    await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'tabs' && n.getAttribute('data-active-tab') === 'group')[0],
      'switched back to group tab',
    );
    const drawerOpenBtn5 = findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0];
    await clickNode(drawerOpenBtn5);
    const drawer5 = await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
      'drawer opened for preset delete confirm test',
    );
    const managePresetBtn = findNodes(drawer5, (n) => n.tagName === 'BUTTON' && n.textContent === '管理群预设')[0];
    await clickNode(managePresetBtn);
    const presetModal = await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'modal' && n.getAttribute('data-title') === '管理群预设')[0],
      'preset manager modal opened',
    );
    const deletePresetBtn = findNodes(presetModal, (n) => n.tagName === 'BUTTON' && n.textContent === '删除')[0];
    const confirmsBeforeDeleteDismiss = globalThis.__MSG_TEST__.confirms.length;
    let pendingDeletePromise;
    await React.act(async () => {
      pendingDeletePromise = clicks.get(deletePresetBtn.getAttribute('data-click-id'))();
    });
    assert.equal(globalThis.__MSG_TEST__.confirms.length, confirmsBeforeDeleteDismiss + 1, 'preset delete confirm dialog opened');
    const deleteConfirm = globalThis.__MSG_TEST__.confirms[confirmsBeforeDeleteDismiss];
    assert.equal(deleteConfirm.destroyed, false);
    await React.act(async () => {
      root.render(React.createElement(Messages, { me, initialTab: '' }));
    });
    await pendingDeletePromise;
    assert.equal(deleteConfirm.destroyed, true, 'preset delete confirm dialog must be destroyed on tab switch');
    assert.equal(savedPayloads.length, 4, 'dismissed preset delete confirm must resolve as cancelled without saving');

    // 再次切回 group Tab：未保存的模板草稿仍保留，未编辑的 mall_open 模板与全局 enabled 已合并服务端最新值，抽屉未提交修改已回滚
    await React.act(async () => {
      root.render(React.createElement(Messages, { me, initialTab: 'group' }));
    });
    await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'tabs' && n.getAttribute('data-active-tab') === 'group')[0],
      'switched back to group tab after confirm dismissal',
    );
    const manualTitleRetained = findNodes(
      findNodes(getGroupPanel(), (n) => n.getAttribute('data-form-item') === 'templates.manual.title')[0],
      (n) => n.tagName === 'INPUT',
    )[0];
    assert.equal(manualTitleRetained.value, '未保存草稿标题', 'template draft must survive tab switch and preset reconciliation');
    const titleKeyAfterTabRollback = findNodes(
      findNodes(getGroupPanel(), (n) => n.getAttribute('data-form-item') === 'channel.titleKey')[0],
      (n) => n.tagName === 'INPUT',
    )[0];
    const recipientsAfterTabRollback = findNodes(
      findNodes(getGroupPanel(), (n) => n.getAttribute('data-form-item') === 'channel.recipients')[0],
      (n) => n.tagName === 'TEXTAREA',
    )[0];
    assert.equal(titleKeyAfterTabRollback.value, 'local_title_key', 'rollback after pick must discard unconfirmed drawer titleKey edit');
    assert.equal(recipientsAfterTabRollback.value, 'u_admin3', 'rollback after pick must restore latest server recipients');
    // 模拟另一位管理员在此前并发通过抽屉改了目标群且保存后刷新 GET 失败：
    // 1) 主保存仅提交本地编辑字段（manual.title 与 mall_open.content），不覆盖并发目标群、全局开关与未编辑模板
    // 2) 保存响应在 follow-up GET 前即通过 applyLoadedConfig 应用到界面，即使后续刷新失败也准确显示服务端新目标群
    await saveGroupCardSettings(groupDb, {
      mode: 'channel',
      channel: { openConversationId: 'cid_main' },
    });
    failNextGroupGet = true;
    const saveGroupAfterBack = findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '保存' && !n.disabled)[0];
    await clickNode(saveGroupAfterBack);
    await waitFor(() => savedPayloads.length === 5, 'group saved after switching back');
    assert.equal(savedPayloads[4].body.mode, 'templates');
    assert.equal(savedPayloads[4].body.enabled, undefined, 'untouched global enabled must be omitted from delta template save');
    assert.equal(savedPayloads[4].body.templates.manual.title, '未保存草稿标题', 'locally edited template draft must be submitted');
    assert.equal(savedPayloads[4].body.templates.mall_open?.title, undefined, 'untouched mall_open.title must be omitted from delta save');
    assert.equal(savedPayloads[4].body.templates.mall_open.content, '正文_mall_open{{open_time}}', 'edited mall_open.content must survive tab switch and delta save');
    await waitFor(
      () => getGroupPanel().textContent.includes('目标群：BOB大群'),
      'saved POST response must update displayed target group even when post-save GET fails',
    );
    const persistedAfterTemplateSave = await getGroupCardSettings(groupDb);
    assert.equal(persistedAfterTemplateSave.enabled, false, 'untouched global enabled must preserve newer server value');
    assert.equal(persistedAfterTemplateSave.templates.mall_open.title, '其他管理员更新的开市标题', 'untouched template must preserve newer server value');
    assert.equal(persistedAfterTemplateSave.templates.mall_open.content, '正文_mall_open{{open_time}}', 'saved mall_open.content must keep the inserted variable');
    assert.equal(persistedAfterTemplateSave.templates.manual.title, '未保存草稿标题');
    assert.equal(persistedAfterTemplateSave.channel.openConversationId, 'cid_main', 'template save must not overwrite concurrent drawer target change');
    assert.deepEqual(persistedAfterTemplateSave.channel.recipients, ['u_admin3']);
    assert.equal(persistedAfterTemplateSave.channel.titleKey, 'local_title_key');

    // 5) 删除群预设走 mode: 'delete_preset'：
    //    a) 另一位管理员并发新增预设时不得被覆盖
    //    b) 抽屉内选中的命名预设 B 若已被另一位管理员删除，在删除无关预设 A 后必须恢复为服务端生效目标并告警，不得降级为自定义 ID 误恢复已删群
    const beforeDeleteServer = await getGroupCardSettings(groupDb);
    beforeDeleteServer.channelPresets.push({ name: '并发新增群', openConversationId: 'cid_concurrent' });
    await saveGroupCardSettings(groupDb, beforeDeleteServer);
    const drawerOpenBtn6 = await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0],
      'open drawer for preset delete mode check',
    );
    await clickNode(drawerOpenBtn6);
    const drawer6 = await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
      'drawer opened for preset delete mode check',
    );
    // 在抽屉里选中命名预设 cid_picked_2（暂不保存），随后模拟另一位管理员删除 cid_picked_2
    const presetSelect6 = findNodes(drawer6, (n) => n.getAttribute('data-testid') === 'select')[0];
    await React.act(async () => {
      clicks.get(presetSelect6.getAttribute('data-change-id'))('cid_picked_2');
    });
    assert.ok(getGroupPanel().textContent.includes('目标群：二号钉钉群'));
    await saveGroupCardSettings(groupDb, { mode: 'delete_preset', openConversationId: 'cid_picked_2' });

    const managePresetBtn6 = findNodes(drawer6, (n) => n.tagName === 'BUTTON' && n.textContent === '管理群预设')[0];
    await clickNode(managePresetBtn6);
    const presetModal6 = await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'modal' && n.getAttribute('data-title') === '管理群预设')[0],
      'preset manager modal opened for delete confirm',
    );
    // 删除当前生效预设 cid_main（列表中第一项）：因确认框预期的替代群 cid_picked_2 已被另一位管理员删除，
    // 服务端必须返回 409 拦截（不得静默切到未确认的 并发新增群），并触发恢复刷新预设列表与抽屉告警
    const deletePresetBtn6 = findNodes(presetModal6, (n) => n.tagName === 'BUTTON' && n.textContent === '删除')[0];
    const confirmsBeforeDelete6 = globalThis.__MSG_TEST__.confirms.length;
    let deletePresetPromise6;
    await React.act(async () => {
      deletePresetPromise6 = clicks.get(deletePresetBtn6.getAttribute('data-click-id'))();
    });
    const confirmDelete6 = globalThis.__MSG_TEST__.confirms[confirmsBeforeDelete6];
    assert.ok(
      String(confirmDelete6.content).includes('立即生效') && String(confirmDelete6.content).includes('实际推送目标切换为'),
      'deleting active preset with remaining presets must warn about immediate redirect',
    );
    await React.act(async () => {
      confirmDelete6.onOk();
      await deletePresetPromise6;
    });
    assert.equal(savedPayloads.length, 6, 'preset delete posted');
    assert.equal(savedPayloads[5].body.mode, 'delete_preset', 'preset deletion must use delete_preset mode');
    assert.equal(savedPayloads[5].body.expectedReplacementId, 'cid_picked_2', 'delete_preset must send expectedReplacementId from confirmation snapshot');
    assert.equal(savedPayloads[5].body.templates, undefined, 'preset deletion must not submit full template snapshot');
    const persistedAfterDelete = await getGroupCardSettings(groupDb);
    assert.ok(
      persistedAfterDelete.channelPresets.some((p) => p.openConversationId === 'cid_concurrent'),
      'concurrently added preset must survive rejected active preset deletion',
    );
    assert.equal(
      persistedAfterDelete.channel.openConversationId,
      'cid_main',
      '409 replacement mismatch must keep active preset unchanged instead of silently redirecting to unreviewed concurrent group',
    );
    assert.ok(
      getGroupPanel().textContent.includes('目标群：BOB大群'),
      '409 preset delete recovery must reset drawer to server effective target',
    );
    // 关闭预设管理弹窗后，测试抽屉直接保存已被并发删除的命名预设：前端携带 selectedPresetId，服务端返回 409 拒绝且不覆盖当前目标群
    const closePresetModalBtn = findNodes(presetModal6, (n) => n.tagName === 'BUTTON' && n.textContent === '关闭')[0];
    await clickNode(closePresetModalBtn);
    await upsertGroupCardPreset(groupDb, { name: '临时群X', openConversationId: 'cid_temp_x' });
    // 关闭抽屉并刷新让编辑器拿到 临时群X + 并发新增群，再重新打开抽屉选 临时群X
    const closeDrawer6Btn = findNodes(drawer6, (n) => n.tagName === 'BUTTON' && n.textContent === '关闭')[0];
    await clickNode(closeDrawer6Btn);
    const refreshGroupBtn = findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '刷新' && !n.disabled)[0];
    await clickNode(refreshGroupBtn);
    await waitFor(() => getGroupPanel().textContent.includes('目标群：临时群X'), 'refreshed group target to 临时群X');
    const drawerOpenBtn7 = findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0];
    await clickNode(drawerOpenBtn7);
    const drawer7 = await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
      'drawer opened for direct stale-preset save check',
    );
    const presetSelect7 = findNodes(drawer7, (n) => n.getAttribute('data-testid') === 'select')[0];
    await React.act(async () => {
      clicks.get(presetSelect7.getAttribute('data-change-id'))('cid_concurrent');
    });
    // 另一位管理员并发删除 cid_concurrent 并激活新目标群 cid_new_c，本地直接点「保存配置」因 409 失败后必须自动刷新最新服务端配置：
    // 抽屉保留无关本地草稿但自动同步服务端最新目标群，关闭抽屉后显示 cid_new_c 而非旧的 cid_temp_x
    await saveGroupCardSettings(groupDb, { mode: 'delete_preset', openConversationId: 'cid_concurrent' });
    await upsertGroupCardPreset(groupDb, { name: '新激活群C', openConversationId: 'cid_new_c' });
    const saveChannelBtn7 = findNodes(drawer7, (n) => n.tagName === 'BUTTON' && n.textContent === '保存配置')[0];
    await clickNode(saveChannelBtn7);
    await waitFor(
      () => savedPayloads.length === 7 && getGroupPanel().textContent.includes('目标群：新激活群C'),
      '409 stale preset conflict must refresh authoritative delivery settings',
    );
    assert.equal(savedPayloads[6].body.selectedPresetId, 'cid_concurrent', 'drawer save for named preset must pass selectedPresetId');
    assert.equal((await getGroupCardSettings(groupDb)).channel.openConversationId, 'cid_new_c', 'rejected stale drawer save must not restore deleted group');
    const closeDrawer7Btn = findNodes(drawer7, (n) => n.tagName === 'BUTTON' && n.textContent === '关闭')[0];
    await clickNode(closeDrawer7Btn);
    assert.ok(getGroupPanel().textContent.includes('目标群：新激活群C'), 'closing drawer after 409 must retain refreshed server target');

    // 6) 局部写入（抽屉保存、删除预设、钉钉选群）返回不完整响应时：
    //    a) 抽屉保存返回不完整对象，首次恢复 GET 失败后通过「重新加载」重试，仍必须保留未保存模板草稿
    const manualNavForRecovery = findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent.includes('手动群通知'))[0];
    await clickNativeButton(manualNavForRecovery);
    const manualTitleFieldForRecovery = await waitFor(() => {
      const field = findNodes(getGroupPanel(), (n) => n.getAttribute('data-form-item') === 'templates.manual.title')[0];
      if (!field) return null;
      for (let p = field; p; p = p.parentNode) {
        if (p.style?.display === 'none') return null;
      }
      return field;
    }, 'manual template editor visible before recovery draft');
    const manualTitleForRecovery = findNodes(manualTitleFieldForRecovery, (n) => n.tagName === 'INPUT')[0];
    await React.act(async () => {
      clicks.get(manualTitleForRecovery.getAttribute('data-change-id'))({ target: { value: '恢复期间必须保留的草稿' } });
    });
    const drawerOpenBtn8 = findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0];
    await clickNode(drawerOpenBtn8);
    const drawer8 = await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
      'drawer opened for incomplete channel save recovery',
    );
    const titleKey8 = findNodes(
      findNodes(drawer8, (n) => n.getAttribute('data-form-item') === 'channel.titleKey')[0],
      (n) => n.tagName === 'INPUT',
    )[0];
    await React.act(async () => {
      clicks.get(titleKey8.getAttribute('data-change-id'))({ target: { value: 'recovered_title_key' } });
    });
    customNextGroupPostData = { enabled: true, templates: {}, channel: {} };
    failNextGroupGet = true;
    const saveChannelBtn8 = findNodes(drawer8, (n) => n.tagName === 'BUTTON' && n.textContent === '保存配置')[0];
    await clickNode(saveChannelBtn8);
    await waitFor(
      () => savedPayloads.length === 8 && getGroupPanel().textContent.includes('配置未获取'),
      'drawer save stays locked when initial recovery GET fails',
    );
    assert.equal(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '发送测试')[0].disabled, true);
    const retryGroupReloadBtn = findNodes(drawer8, (n) => n.tagName === 'BUTTON' && n.textContent === '重新加载')[0];
    assert.equal(retryGroupReloadBtn.disabled, false, 'in-drawer recovery retry must be enabled');
    await clickNode(retryGroupReloadBtn);
    await waitFor(
      () => !findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '保存')[0].disabled,
      'drawer save recovered on retry GET',
    );
    const manualTitleAfterDrawerRecovery = findNodes(
      findNodes(getGroupPanel(), (n) => n.getAttribute('data-form-item') === 'templates.manual.title')[0],
      (n) => n.tagName === 'INPUT',
    )[0];
    assert.equal(manualTitleAfterDrawerRecovery.value, '恢复期间必须保留的草稿', 'template draft must survive failed recovery GET and retry');

    //    b) 删除预设：确认框必须明确提示删除生效目标群会立即切换推送目标；返回不完整响应恢复时同时保留模板草稿与抽屉内本地 recipients 编辑
    const closeDrawer8Btn = findNodes(drawer8, (n) => n.tagName === 'BUTTON' && n.textContent === '关闭')[0];
    await clickNode(closeDrawer8Btn);
    await upsertGroupCardPreset(groupDb, { name: '待删恢复群', openConversationId: 'cid_del_recover' });
    const refreshAfterRecoverActivate = findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '刷新' && !n.disabled)[0];
    await clickNode(refreshAfterRecoverActivate);
    await waitFor(
      () => getGroupPanel().textContent.includes('目标群：待删恢复群'),
      'editor must show the newly activated preset before deletion recovery',
    );
    const manualNavForDeleteRecovery = findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent.includes('手动群通知'))[0];
    await clickNativeButton(manualNavForDeleteRecovery);
    const manualTitleFieldForDeleteRecovery = await waitFor(() => {
      const field = findNodes(getGroupPanel(), (n) => n.getAttribute('data-form-item') === 'templates.manual.title')[0];
      if (!field) return null;
      for (let p = field; p; p = p.parentNode) {
        if (p.style?.display === 'none') return null;
      }
      return field;
    }, 'manual template editor visible before deletion recovery draft');
    const manualTitleForDeleteRecovery = findNodes(manualTitleFieldForDeleteRecovery, (n) => n.tagName === 'INPUT')[0];
    await React.act(async () => {
      clicks.get(manualTitleForDeleteRecovery.getAttribute('data-change-id'))({ target: { value: '恢复期间必须保留的草稿' } });
    });
    const drawerOpenBtn9 = findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0];
    await clickNode(drawerOpenBtn9);
    const drawer9 = await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
      'drawer opened for incomplete preset delete recovery',
    );
    const recipients9 = findNodes(
      findNodes(drawer9, (n) => n.getAttribute('data-form-item') === 'channel.recipients')[0],
      (n) => n.tagName === 'TEXTAREA',
    )[0];
    await React.act(async () => {
      clicks.get(recipients9.getAttribute('data-change-id'))({ target: { value: 'u_local_restricted' } });
    });
    const managePresetBtn9 = findNodes(drawer9, (n) => n.tagName === 'BUTTON' && n.textContent === '管理群预设')[0];
    await clickNode(managePresetBtn9);
    const presetModal9 = await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'modal' && n.getAttribute('data-title') === '管理群预设')[0],
      'preset modal opened for incomplete delete recovery',
    );
    customNextGroupPostData = { enabled: true, templates: {}, channel: {} };
    const deletePresetBtn9 = findNodes(presetModal9, (n) => n.tagName === 'BUTTON' && n.textContent === '删除')[0];
    const confirmsBeforeDelete9 = globalThis.__MSG_TEST__.confirms.length;
    let deletePresetPromise9;
    await React.act(async () => {
      deletePresetPromise9 = clicks.get(deletePresetBtn9.getAttribute('data-click-id'))();
    });
    const confirmDelete9 = globalThis.__MSG_TEST__.confirms[confirmsBeforeDelete9];
    assert.ok(
      String(confirmDelete9.content).includes('立即生效') && String(confirmDelete9.content).includes('推送目标'),
      'deleting active preset confirmation must warn about immediate delivery target change',
    );
    await React.act(async () => {
      confirmDelete9.onOk();
      await deletePresetPromise9;
    });
    await waitFor(
      () => savedPayloads.length === 9 && !findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '保存')[0].disabled,
      'preset delete recovered via authoritative GET',
    );
    const manualTitleAfterDeleteRecovery = findNodes(
      findNodes(getGroupPanel(), (n) => n.getAttribute('data-form-item') === 'templates.manual.title')[0],
      (n) => n.tagName === 'INPUT',
    )[0];
    const recipientsAfterDeleteRecovery = findNodes(
      findNodes(getGroupPanel(), (n) => n.getAttribute('data-form-item') === 'channel.recipients')[0],
      (n) => n.tagName === 'TEXTAREA',
    )[0];
    assert.equal(manualTitleAfterDeleteRecovery.value, '恢复期间必须保留的草稿', 'template draft must survive incomplete preset delete recovery');
    assert.equal(recipientsAfterDeleteRecovery.value, 'u_admin3', 'incomplete preset delete recovery must reset drawer to authoritative server recipients');
    const afterDeleteRecover = await getGroupCardSettings(groupDb);
    assert.equal(
      afterDeleteRecover.channelPresets.some((item) => item.openConversationId === 'cid_del_recover'),
      false,
      'recovered deletion must remove the active preset',
    );
    assert.equal(afterDeleteRecover.channel.openConversationId, afterDeleteRecover.channelPresets[0]?.openConversationId);
    assert.ok(
      getGroupPanel().textContent.includes(`目标群：${afterDeleteRecover.channelPresets[0]?.name || ''}`),
      'recovered deletion must display the replacement delivery target',
    );
    const closePresetModal9Btn = findNodes(presetModal9, (n) => n.tagName === 'BUTTON' && n.textContent === '关闭')[0];
    await clickNode(closePresetModal9Btn);

    //    c) 钉钉选群返回不完整对象 {} 且恢复 GET 仅缺少 channel.recipients：
    //       必须拒绝解锁测试；随后正常重试恢复，保留模板草稿与抽屉本地 recipients 限制
    dingtalkChatQueue.push({ openConversationId: 'cid_incomplete_dd', title: '不完整响应群', chatType: 'group' });
    customNextPresetPostData = {};
    const validSnap = toFrontendGroupCard(await getGroupCardSettings(groupDb));
    const missingRecipientsSnap = {
      ...validSnap,
      channel: { ...validSnap.channel },
    };
    delete missingRecipientsSnap.channel.recipients;
    customNextGroupGetData = missingRecipientsSnap;
    const pickGroupBtn10 = findNodes(drawer9, (n) => n.tagName === 'BUTTON' && n.textContent === '从钉钉选择群聊')[0];
    const confirmsBeforePick10 = globalThis.__MSG_TEST__.confirms.length;
    let pickGroupPromise10;
    await React.act(async () => {
      pickGroupPromise10 = clicks.get(pickGroupBtn10.getAttribute('data-click-id'))();
    });
    const pickConfirm10 = await waitFor(
      () => globalThis.__MSG_TEST__.confirms[confirmsBeforePick10],
      'third dingtalk group activation confirm opened',
    );
    await React.act(async () => {
      pickConfirm10.onOk();
      await pickGroupPromise10;
    });
    await waitFor(
      () => getGroupPanel().textContent.includes('配置未获取'),
      'group response missing only channel.recipients must be rejected and lock editor',
    );
    const testBtnAfterIncomplete = findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '发送测试')[0];
    const saveBtnAfterIncomplete = findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '保存')[0];
    assert.equal(testBtnAfterIncomplete.disabled, true, 'test button must stay disabled when channel.recipients is missing');
    assert.equal(saveBtnAfterIncomplete.disabled, true, 'save button must stay disabled when channel.recipients is missing');
    // 通过抽屉内可访问的「重新加载」按钮重试恢复，无需关闭抽屉丢失草稿
    const drawerRetryBtn = findNodes(drawer9, (n) => n.tagName === 'BUTTON' && n.textContent === '重新加载')[0];
    assert.ok(drawerRetryBtn, 'retry button must be accessible inside the open drawer during recovery');
    await clickNode(drawerRetryBtn);
    await waitFor(
      () => getGroupPanel().textContent.includes('目标群：不完整响应群') && !findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '保存')[0].disabled,
      'group pick recovery succeeded on drawer retry',
    );
    const recipientsAfterPickRecovery = findNodes(
      findNodes(getGroupPanel(), (n) => n.getAttribute('data-form-item') === 'channel.recipients')[0],
      (n) => n.tagName === 'TEXTAREA',
    )[0];
    const manualTitleAfterPickRecovery = findNodes(
      findNodes(getGroupPanel(), (n) => n.getAttribute('data-form-item') === 'templates.manual.title')[0],
      (n) => n.tagName === 'INPUT',
    )[0];
    assert.equal(recipientsAfterPickRecovery.value, 'u_admin3', 'incomplete dingtalk pick recovery must sync drawer to authoritative server recipients');
    assert.equal(manualTitleAfterPickRecovery.value, '恢复期间必须保留的草稿', 'template draft must survive incomplete dingtalk pick recovery retry');

    // 7) 传输层模糊错误：
    //    a) 请求尚未到达服务端即连接中断：保持抽屉打开并同步权威服务端配置，避免残留未确认草稿
    await React.act(async () => {
      clicks.get(recipientsAfterPickRecovery.getAttribute('data-change-id'))({ target: { value: 'u_local_restricted' } });
    });
    dropBeforeNextGroupPost = true;
    const saveChannelDropBeforeBtn = findNodes(drawer9, (n) => n.tagName === 'BUTTON' && n.textContent === '保存配置')[0];
    await clickNode(saveChannelDropBeforeBtn);
    await waitFor(
      () => savedPayloads.length === 10 && !findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '保存')[0].disabled,
      'pre-commit transport drop recovered via authoritative GET',
    );
    assert.equal(drawer9.getAttribute('data-open'), 'true', 'drawer must remain open after pre-commit transport failure');
    const recipientsAfterDropBefore = findNodes(
      findNodes(drawer9, (n) => n.getAttribute('data-form-item') === 'channel.recipients')[0],
      (n) => n.tagName === 'TEXTAREA',
    )[0];
    assert.equal(recipientsAfterDropBefore.value, 'u_admin3', 'drawer must sync to authoritative server recipients after ambiguous transport drop');

    //    b) 重新输入并保存时服务端已提交但响应丢失：自动恢复同步到服务端已提交接收人
    await React.act(async () => {
      clicks.get(recipientsAfterDropBefore.getAttribute('data-change-id'))({ target: { value: 'u_local_restricted' } });
    });
    dropAfterNextGroupPost = true;
    const saveChannelDropAfterBtn = findNodes(drawer9, (n) => n.tagName === 'BUTTON' && n.textContent === '保存配置')[0];
    await clickNode(saveChannelDropAfterBtn);
    await waitFor(
      () => savedPayloads.length === 11 && !findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '保存')[0].disabled,
      'post-commit transport failure recovered via authoritative GET',
    );
    const persistedAfterDrop = await getGroupCardSettings(groupDb);
    assert.deepEqual(persistedAfterDrop.channel.recipients, ['u_local_restricted']);
    const recipientsSyncedAfterDrop = findNodes(
      findNodes(getGroupPanel(), (n) => n.getAttribute('data-form-item') === 'channel.recipients')[0],
      (n) => n.tagName === 'TEXTAREA',
    )[0];
    assert.equal(recipientsSyncedAfterDrop.value, 'u_local_restricted', 'UI must reflect committed recipients after transport drop recovery');

    //    c) 钉钉选群回调延迟返回且期间管理员切走再切回 Tab：
    //       1) 切走 Tab 时抽屉必须立即自动关闭（不等延迟选群回调返回）
    //       2) 过期选群结果作废，切回 Tab 后也不得弹出延迟确认框
    const delayedChat = createDeferred();
    dingtalkChatQueue.push(delayedChat.promise);
    const confirmsBeforeDelayedPick = globalThis.__MSG_TEST__.confirms.length;
    const pickGroupDelayedBtn = findNodes(drawer9, (n) => n.tagName === 'BUTTON' && n.textContent === '从钉钉选择群聊')[0];
    let delayedPickPromise;
    await React.act(async () => {
      delayedPickPromise = clicks.get(pickGroupDelayedBtn.getAttribute('data-click-id'))();
    });
    // 选群尚未返回时切走 Tab：抽屉应立即关闭，不等待 delayedChat 结束
    await React.act(async () => {
      root.render(React.createElement(Messages, { me, initialTab: '' }));
    });
    await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true').length === 0,
      'drawer must close immediately on tab switch while DingTalk picker is pending',
    );
    await React.act(async () => {
      root.render(React.createElement(Messages, { me, initialTab: 'group' }));
    });
    await React.act(async () => {
      delayedChat.resolve({ openConversationId: 'cid_stale_delayed', title: '过期延迟群', chatType: 'group' });
      await delayedPickPromise;
    });
    assert.equal(
      globalThis.__MSG_TEST__.confirms.length,
      confirmsBeforeDelayedPick,
      'delayed DingTalk picker result must not open activation confirmation after leaving tab',
    );
    assert.equal(
      findNodes(container, (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true').length,
      0,
      'drawer must stay closed after returning to group tab',
    );

    //    d) 恢复默认（reset）在服务端提交后连接中断：必须失效基线并恢复同步到默认配置（若恢复 GET 失败则保持锁定）
    dropAfterNextGroupPost = true;
    const resetGroupDropBtn = findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '恢复默认' && !n.disabled)[0];
    const confirmsBeforeResetDrop = globalThis.__MSG_TEST__.confirms.length;
    await clickNode(resetGroupDropBtn);
    const resetDropConfirm = globalThis.__MSG_TEST__.confirms[confirmsBeforeResetDrop];
    await React.act(async () => {
      await resetDropConfirm.onOk();
    });
    await waitFor(
      () => savedPayloads.length === 12 && !findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '保存')[0].disabled,
      'ambiguous reset recovered via authoritative GET',
    );
    const recipientsAfterResetDrop = findNodes(
      findNodes(getGroupPanel(), (n) => n.getAttribute('data-form-item') === 'channel.recipients')[0],
      (n) => n.tagName === 'TEXTAREA',
    )[0];
    assert.equal(recipientsAfterResetDrop.value, '', 'UI must reflect reset default channel after ambiguous reset recovery');

    // 8) 服务端目标群为空但存在命名预设时：必须展示「未配置」，不得自动伪造选中首个预设；
    //    a) 仅保存 titleKey 且期间另一位管理员并发设置了目标群：不得发出 openConversationId: null 清空并发目标群
    //    b) 显式选中命名预设后保存应产生真实的 openConversationId 补丁并写入服务端
    await saveGroupCardSettings(groupDb, {
      enabled: true,
      channelPresets: [{ name: 'BOB大群', openConversationId: 'cid_main' }],
      channel: { openConversationId: null, broadcastAll: false },
      templates: buildTemplatesPayload(GROUP_KEYS),
    });
    const refreshUnsetBtn = findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '刷新' && !n.disabled)[0];
    await clickNode(refreshUnsetBtn);
    await waitFor(
      () => getGroupPanel().textContent.includes('目标群：未配置'),
      'empty openConversationId with presets must display unconfigured target',
    );
    const drawerOpenUnsetBtn = findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0];
    await clickNode(drawerOpenUnsetBtn);
    const drawerUnset = await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
      'drawer opened for unset target check',
    );
    const presetSelectUnset = findNodes(drawerUnset, (n) => n.getAttribute('data-testid') === 'select')[0];
    assert.equal(presetSelectUnset.getAttribute('data-value'), '', 'unset target must not preselect fallback preset in drawer');
    // 只改 titleKey 不改未配置的目标群，模拟另一位管理员并发配置了 cid_main
    const titleKeyUnset = findNodes(
      findNodes(drawerUnset, (n) => n.getAttribute('data-form-item') === 'channel.titleKey')[0],
      (n) => n.tagName === 'INPUT',
    )[0];
    await React.act(async () => {
      clicks.get(titleKeyUnset.getAttribute('data-change-id'))({ target: { value: 'unset_title_only' } });
    });
    await saveGroupCardSettings(groupDb, { mode: 'channel', channel: { openConversationId: 'cid_main' } });
    const saveUnsetTitleOnlyBtn = findNodes(drawerUnset, (n) => n.tagName === 'BUTTON' && n.textContent === '保存配置')[0];
    await clickNode(saveUnsetTitleOnlyBtn);
    await waitFor(() => savedPayloads.length === 13, 'titleKey-only save from unset baseline posted');
    assert.deepEqual(savedPayloads[12].body.channel, { titleKey: 'unset_title_only' }, 'untouched empty target must not emit openConversationId: null');
    assert.equal((await getGroupCardSettings(groupDb)).channel.openConversationId, 'cid_main', 'concurrently configured target must not be cleared');

    // 再测普通刷新失败后在抽屉内点「重新加载」：应更新抽屉备份为最新服务端目标，取消抽屉不得恢复旧目标
    failNextGroupGet = true;
    const refreshFailBtn = findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '刷新' && !n.disabled)[0];
    await clickNode(refreshFailBtn);
    await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'alert' && n.textContent.includes('post-save reload failed'))[0],
      'ordinary refresh failure alert shown',
    );
    await upsertGroupCardPreset(groupDb, { name: '并发新目标群', openConversationId: 'cid_reloaded_target' });
    const drawerOpenReloadBtn = findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0];
    await clickNode(drawerOpenReloadBtn);
    const drawerReload = await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
      'drawer opened after ordinary refresh failure',
    );
    const titleKeyReloadDraft = findNodes(
      findNodes(drawerReload, (n) => n.getAttribute('data-form-item') === 'channel.titleKey')[0],
      (n) => n.tagName === 'INPUT',
    )[0];
    await React.act(async () => {
      clicks.get(titleKeyReloadDraft.getAttribute('data-change-id'))({ target: { value: 'draft_before_ordinary_retry' } });
    });
    const ordinaryDrawerRetryBtn = findNodes(drawerReload, (n) => n.tagName === 'BUTTON' && n.textContent === '重新加载')[0];
    await clickNode(ordinaryDrawerRetryBtn);
    await waitFor(
      () => getGroupPanel().textContent.includes('目标群：并发新目标群'),
      'ordinary in-drawer retry synced new server target',
    );
    // 普通抽屉内重载统一同步权威群配置；关闭抽屉后也保持最新服务端目标 cid_reloaded_target（而非旧 cid_main）
    assert.equal(titleKeyReloadDraft.value, 'unset_title_only', 'ordinary in-drawer retry must sync drawer to authoritative server channel');
    const closeDrawerReloadBtn = findNodes(drawerReload, (n) => n.tagName === 'BUTTON' && n.textContent === '关闭')[0];
    await clickNode(closeDrawerReloadBtn);
    assert.ok(getGroupPanel().textContent.includes('目标群：并发新目标群'), 'cancelling drawer after ordinary retry must restore latest server target');

    // 9) 主模板保存（save）在服务端提交后响应丢失：恢复同步最新基线后再改回原值并保存必须正确发出补丁
    const globalSwitch = findNodes(getGroupPanel(), (n) => n.getAttribute('role') === 'switch')[0];
    assert.equal(globalSwitch.getAttribute('data-checked'), 'true');
    await clickNode(globalSwitch); // true -> false
    dropAfterNextGroupPost = true;
    const saveTemplateDropBtn = findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '保存' && !n.disabled)[0];
    await clickNode(saveTemplateDropBtn);
    await waitFor(
      () => savedPayloads.length === 14 && !findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '保存')[0].disabled,
      'ambiguous template save recovered via authoritative GET',
    );
    assert.equal((await getGroupCardSettings(groupDb)).enabled, false);
    // 切回 true 并再次保存：因恢复已更新基线为 false，本次必须提交 enabled: true
    const globalSwitchAfterRecovery = findNodes(getGroupPanel(), (n) => n.getAttribute('role') === 'switch')[0];
    assert.equal(globalSwitchAfterRecovery.getAttribute('data-checked'), 'false');
    await clickNode(globalSwitchAfterRecovery); // false -> true
    const saveTemplateRevertBtn = findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '保存' && !n.disabled)[0];
    await clickNode(saveTemplateRevertBtn);
    await waitFor(() => savedPayloads.length === 15, 'reverted enabled saved after ambiguous recovery');
    assert.equal(savedPayloads[14].body.enabled, true, 'reverting field after ambiguous template save recovery must emit delta patch');
    assert.equal((await getGroupCardSettings(groupDb)).enabled, true);

    // 10) 本轮四个并发/边界回归场景：
    //     a) 未提交的预设删除发生传输中断（服务端仍保留预设 B）：恢复后应保留抽屉内对 B 的未保存选中状态
    await saveGroupCardSettings(groupDb, {
      enabled: true,
      channelPresets: [
        { name: '群A', openConversationId: 'cid_a' },
        { name: '群B', openConversationId: 'cid_b' },
      ],
      channel: { openConversationId: 'cid_a', broadcastAll: false },
      templates: buildTemplatesPayload(GROUP_KEYS),
    });
    const refreshR14Btn = findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '刷新' && !n.disabled)[0];
    await clickNode(refreshR14Btn);
    await waitFor(() => getGroupPanel().textContent.includes('目标群：群A'), 'loaded group A and B');
    const drawerOpenR14Btn = findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0];
    await clickNode(drawerOpenR14Btn);
    const drawerR14 = await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
      'drawer opened for r14 tests',
    );
    const presetSelectR14 = findNodes(drawerR14, (n) => n.getAttribute('data-testid') === 'select')[0];
    await React.act(async () => {
      clicks.get(presetSelectR14.getAttribute('data-change-id'))('cid_b');
    });
    assert.ok(getGroupPanel().textContent.includes('目标群：群B'));
    const managePresetR14Btn = findNodes(drawerR14, (n) => n.tagName === 'BUTTON' && n.textContent === '管理群预设')[0];
    await clickNode(managePresetR14Btn);
    const presetModalR14 = await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'modal' && n.getAttribute('data-title') === '管理群预设')[0],
      'preset modal opened for uncommitted delete check',
    );
    // 点删除群B（第二项），但请求未到服务端即断开连接
    dropBeforeNextGroupPost = true;
    const deleteBBtn = findNodes(presetModalR14, (n) => n.tagName === 'BUTTON' && n.textContent === '删除')[1];
    const confirmsBeforeUncommittedDel = globalThis.__MSG_TEST__.confirms.length;
    let uncommittedDelPromise;
    await React.act(async () => {
      uncommittedDelPromise = clicks.get(deleteBBtn.getAttribute('data-click-id'))();
    });
    await React.act(async () => {
      globalThis.__MSG_TEST__.confirms[confirmsBeforeUncommittedDel].onOk();
      await uncommittedDelPromise;
    });
    assert.ok(
      getGroupPanel().textContent.includes('目标群：群A'),
      'uncommitted delete_preset transport failure must sync drawer to authoritative server target A',
    );

    //     b) 另一位管理员并发激活 B 并删除 A，且环境变量有默认群；本地尝试删除 B 触发 409 冲突：
    //        必须自动刷新权威配置将界面从旧 A 更新为 B
    groupFallbackOpenConversationId = 'cid_env_fallback';
    await saveGroupCardSettings(groupDb, {
      enabled: true,
      channelPresets: [{ name: '群B', openConversationId: 'cid_b' }],
      channel: { openConversationId: 'cid_b', broadcastAll: false },
      templates: buildTemplatesPayload(GROUP_KEYS),
    });
    const deleteB409Btn = findNodes(presetModalR14, (n) => n.tagName === 'BUTTON' && n.textContent === '删除')[1];
    const confirmsBefore409Del = globalThis.__MSG_TEST__.confirms.length;
    let del409Promise;
    await React.act(async () => {
      del409Promise = clicks.get(deleteB409Btn.getAttribute('data-click-id'))();
    });
    await React.act(async () => {
      globalThis.__MSG_TEST__.confirms[confirmsBefore409Del].onOk();
      await del409Promise;
    });
    groupFallbackOpenConversationId = '';
    const closePresetModalR14 = findNodes(presetModalR14, (n) => n.tagName === 'BUTTON' && n.textContent === '关闭')[0];
    await clickNode(closePresetModalR14);
    const closeDrawerR14After409 = findNodes(drawerR14, (n) => n.tagName === 'BUTTON' && n.textContent === '关闭')[0];
    await clickNode(closeDrawerR14After409);
    assert.ok(
      getGroupPanel().textContent.includes('目标群：群B'),
      '409 on last-active-preset deletion must refresh authoritative target B before closing drawer',
    );

    //     c) 抽屉内发起普通重载 GET 期间用户关闭抽屉：GET 返回后必须保留未保存模板草稿，同时应用权威群配置
    const manualTitleR14 = findNodes(
      findNodes(getGroupPanel(), (n) => n.getAttribute('data-form-item') === 'templates.manual.title')[0],
      (n) => n.tagName === 'INPUT',
    )[0];
    await React.act(async () => {
      clicks.get(manualTitleR14.getAttribute('data-change-id'))({ target: { value: '抽屉重载关闭期间的模板草稿' } });
    });
    failNextGroupGet = true;
    await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '刷新' && !n.disabled)[0]);
    await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'alert')[0],
      'refresh error alert for drawer reload cancel test',
    );
    await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0]);
    const drawerCancelReload = await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
      'drawer opened for in-flight reload cancellation test',
    );
    const inFlightReload = createDeferred();
    deferredNextGroupGet = inFlightReload;
    const retryInsideDrawerBtn = findNodes(drawerCancelReload, (n) => n.tagName === 'BUTTON' && n.textContent === '重新加载')[0];
    let inFlightReloadPromise;
    await React.act(async () => {
      inFlightReloadPromise = clicks.get(retryInsideDrawerBtn.getAttribute('data-click-id'))();
    });
    // 重载 GET 尚未返回时关闭抽屉
    await clickNode(findNodes(drawerCancelReload, (n) => n.tagName === 'BUTTON' && n.textContent === '关闭')[0]);
    await React.act(async () => {
      inFlightReload.resolve();
      await inFlightReloadPromise;
    });
    const manualTitleAfterCancelReload = findNodes(
      findNodes(getGroupPanel(), (n) => n.getAttribute('data-form-item') === 'templates.manual.title')[0],
      (n) => n.tagName === 'INPUT',
    )[0];
    assert.equal(
      manualTitleAfterCancelReload.value,
      '抽屉重载关闭期间的模板草稿',
      'closing drawer during in-drawer reload must preserve unsaved template draft',
    );

    //     d) 钉钉选群已确认且 POST 正在执行期间切走 Tab：
    //        POST 完成后必须释放 selectingGroup 锁并自动关闭抽屉，切回 group Tab 时编辑/保存/刷新均恢复可用
    await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0]);
    const drawerPostInFlight = await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
      'drawer opened for deferred preset POST tab-switch test',
    );
    dingtalkChatQueue.push({ openConversationId: 'cid_post_inflight', title: '提交中切Tab群', chatType: 'group' });
    const deferredPost = createDeferred();
    deferredNextPresetPost = deferredPost;
    const pickInFlightBtn = findNodes(drawerPostInFlight, (n) => n.tagName === 'BUTTON' && n.textContent === '从钉钉选择群聊')[0];
    const confirmsBeforeInFlightPost = globalThis.__MSG_TEST__.confirms.length;
    let inFlightPostPromise;
    await React.act(async () => {
      inFlightPostPromise = clicks.get(pickInFlightBtn.getAttribute('data-click-id'))();
    });
    const confirmInFlight = await waitFor(
      () => globalThis.__MSG_TEST__.confirms[confirmsBeforeInFlightPost],
      'activation confirm for deferred POST test',
    );
    await React.act(async () => {
      confirmInFlight.onOk();
    });
    // POST 挂起期间切到 notify Tab
    await React.act(async () => {
      root.render(React.createElement(Messages, { me, initialTab: '' }));
    });
    // POST 完成后应释放锁并自动关闭抽屉
    await React.act(async () => {
      deferredPost.resolve();
      await inFlightPostPromise;
    });
    await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true').length === 0,
      'drawer must auto-close once deferred preset POST finishes while tab is inactive',
    );
    // 切回 group Tab：目标群已同步且保存/刷新按钮不再被锁死
    await React.act(async () => {
      root.render(React.createElement(Messages, { me, initialTab: 'group' }));
    });
    await waitFor(
      () => getGroupPanel().textContent.includes('目标群：提交中切Tab群')
        && !findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '保存')[0].disabled
        && !findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '刷新')[0].disabled,
      'group tab must be unlocked and synced after returning from deferred preset POST',
    );

    // 11) 接收人字符串/数组归一化对比 + 钉钉选群未提交失败保留抽屉草稿目标：
    //     a) 提交接收人后响应丢失恢复，另一位管理员并发修改接收人为 u_other_admin，本地仅改 titleKey 保存不得覆盖 u_other_admin
    await saveGroupCardSettings(groupDb, {
      enabled: true,
      channelPresets: [
        { name: '群A', openConversationId: 'cid_a' },
        { name: '群B', openConversationId: 'cid_b' },
      ],
      channel: { openConversationId: 'cid_a', broadcastAll: false, recipients: ['u_init'] },
      templates: buildTemplatesPayload(GROUP_KEYS),
    });
    await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '刷新' && !n.disabled)[0]);
    await waitFor(() => getGroupPanel().textContent.includes('目标群：群A'), 'loaded for r15 recipients check');
    await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0]);
    const drawerR15 = await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
      'drawer opened for r15 checks',
    );
    const recInputR15 = findNodes(
      findNodes(drawerR15, (n) => n.getAttribute('data-form-item') === 'channel.recipients')[0],
      (n) => n.tagName === 'TEXTAREA',
    )[0];
    await React.act(async () => {
      clicks.get(recInputR15.getAttribute('data-change-id'))({ target: { value: 'u_r15_a, u_r15_b' } });
    });
    dropAfterNextGroupPost = true;
    const payloadsBeforeR15Drop = savedPayloads.length;
    await clickNode(findNodes(drawerR15, (n) => n.tagName === 'BUTTON' && n.textContent === '保存配置')[0]);
    await waitFor(
      () => savedPayloads.length === payloadsBeforeR15Drop + 1 && !findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '保存')[0].disabled,
      'r15 ambiguous recipients save recovered',
    );
    // 此时另一位管理员将服务端 recipients 改为 ['u_other_admin']，本地仅编辑 titleKey 后点「保存配置」
    await saveGroupCardSettings(groupDb, { mode: 'channel', channel: { recipients: ['u_other_admin'] } });
    const titleKeyR15 = findNodes(
      findNodes(drawerR15, (n) => n.getAttribute('data-form-item') === 'channel.titleKey')[0],
      (n) => n.tagName === 'INPUT',
    )[0];
    await React.act(async () => {
      clicks.get(titleKeyR15.getAttribute('data-change-id'))({ target: { value: 'r15_title_only' } });
    });
    const payloadsBeforeR15Title = savedPayloads.length;
    await clickNode(findNodes(drawerR15, (n) => n.tagName === 'BUTTON' && n.textContent === '保存配置')[0]);
    await waitFor(() => savedPayloads.length === payloadsBeforeR15Title + 1, 'r15 title-only save posted');
    assert.deepEqual(savedPayloads[payloadsBeforeR15Title].body.channel, { titleKey: 'r15_title_only' }, 'equivalent string/array recipients must not be re-submitted');
    assert.deepEqual((await getGroupCardSettings(groupDb)).channel.recipients, ['u_other_admin'], 'concurrent recipients update must survive titleKey-only save');

    //     b) 抽屉内选中未保存草稿预设 B，随后确认钉钉选群 C 但 POST 未达服务端即中断：
    //        恢复后服务端仍是 A，必须保留抽屉内对有效预设 B 的选中草稿
    await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0]);
    const drawerR15b = await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
      'drawer opened for uncommitted group pick test',
    );
    const presetSelectR15b = findNodes(drawerR15b, (n) => n.getAttribute('data-testid') === 'select')[0];
    await React.act(async () => {
      clicks.get(presetSelectR15b.getAttribute('data-change-id'))('cid_b');
    });
    assert.ok(getGroupPanel().textContent.includes('目标群：群B'));
    dingtalkChatQueue.push({ openConversationId: 'cid_unreached_c', title: '未送达群C', chatType: 'group' });
    dropBeforeNextPresetPost = true;
    const confirmsBeforeUnreachedPick = globalThis.__MSG_TEST__.confirms.length;
    let unreachedPickPromise;
    await React.act(async () => {
      unreachedPickPromise = clicks.get(findNodes(drawerR15b, (n) => n.tagName === 'BUTTON' && n.textContent === '从钉钉选择群聊')[0].getAttribute('data-click-id'))();
    });
    const confirmUnreachedPick = await waitFor(
      () => globalThis.__MSG_TEST__.confirms[confirmsBeforeUnreachedPick],
      'confirm opened for unreached pick C',
    );
    await React.act(async () => {
      confirmUnreachedPick.onOk();
      await unreachedPickPromise;
    });
    assert.ok(
      getGroupPanel().textContent.includes('目标群：群A'),
      'uncommitted DingTalk group pick failure must reset drawer to authoritative server target A',
    );

    // 12) 本轮 3 项回归：
    //     a) 钉钉选群返回不完整响应：无论是否落库均不得报告「立即启用」，应发警告并同步服务端权威配置
    dingtalkChatQueue.push({ openConversationId: 'cid_unconfirmed_c', title: '未确认群C', chatType: 'group' });
    skipCommitNextPresetPost = true;
    customNextPresetPostData = {};
    const messagesBeforeUnconfirmedPick = globalThis.__MSG_TEST__.messages.length;
    const confirmsBeforeUnconfirmedPick = globalThis.__MSG_TEST__.confirms.length;
    let unconfirmedPickPromise;
    await React.act(async () => {
      unconfirmedPickPromise = clicks.get(findNodes(drawerR15b, (n) => n.tagName === 'BUTTON' && n.textContent === '从钉钉选择群聊')[0].getAttribute('data-click-id'))();
    });
    const confirmUnconfirmedPick = await waitFor(
      () => globalThis.__MSG_TEST__.confirms[confirmsBeforeUnconfirmedPick],
      'confirm opened for unconfirmed pick C',
    );
    await React.act(async () => {
      confirmUnconfirmedPick.onOk();
      await unconfirmedPickPromise;
    });
    const newMsgsAfterUnconfirmedPick = globalThis.__MSG_TEST__.messages.slice(messagesBeforeUnconfirmedPick);
    assert.equal(
      newMsgsAfterUnconfirmedPick.some((m) => m.type === 'success' && m.text.includes('立即启用为当前目标群')),
      false,
      'must not report activation success on incomplete response',
    );
    assert.ok(
      newMsgsAfterUnconfirmedPick.some((m) => m.type === 'warning' && m.text.includes('未能确认')),
      'must warn when activation response is incomplete',
    );
    assert.ok(getGroupPanel().textContent.includes('目标群：群A'), 'drawer must show authoritative server target A');

    //     a2) 不完整抽屉保存响应：恢复后不得报成功、不得关闭抽屉，应发警告并同步服务端权威配置
    await React.act(async () => {
      clicks.get(findNodes(drawerR15b, (n) => n.getAttribute('data-testid') === 'select')[0].getAttribute('data-change-id'))('cid_b');
    });
    skipCommitNextGroupPatch = true;
    customNextGroupPostData = {};
    const msgsBeforeUnconfirmedChannel = globalThis.__MSG_TEST__.messages.length;
    await clickNode(findNodes(drawerR15b, (n) => n.tagName === 'BUTTON' && n.textContent === '保存配置')[0]);
    await waitFor(
      () => globalThis.__MSG_TEST__.messages.slice(msgsBeforeUnconfirmedChannel).some((m) => m.type === 'warning' && m.text.includes('未能确认群发送配置')),
      'warning shown when channel save response is incomplete',
    );
    assert.equal(
      globalThis.__MSG_TEST__.messages.slice(msgsBeforeUnconfirmedChannel).some((m) => m.type === 'success' && m.text.includes('群发送配置已保存')),
      false,
      'must not report channel save success on incomplete response',
    );
    assert.equal(drawerR15b.getAttribute('data-open'), 'true', 'drawer must remain open after incomplete channel save');
    assert.ok(getGroupPanel().textContent.includes('目标群：群A'), 'drawer must sync to authoritative server target A after incomplete save');

    //     a3) 不完整删除预设响应：恢复后不得报「群预设已删除」，应发警告
    await clickNode(findNodes(drawerR15b, (n) => n.tagName === 'BUTTON' && n.textContent === '管理群预设')[0]);
    const presetModalUnconfirmed = await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'modal' && n.getAttribute('data-title') === '管理群预设')[0],
      'preset modal opened for unconfirmed delete check',
    );
    skipCommitNextGroupPatch = true;
    customNextGroupPostData = {};
    const msgsBeforeUnconfirmedDelete = globalThis.__MSG_TEST__.messages.length;
    const confirmsBeforeUnconfirmedDelete = globalThis.__MSG_TEST__.confirms.length;
    let unconfirmedDeletePromise;
    await React.act(async () => {
      unconfirmedDeletePromise = clicks.get(findNodes(presetModalUnconfirmed, (n) => n.tagName === 'BUTTON' && n.textContent === '删除')[0].getAttribute('data-click-id'))();
    });
    await React.act(async () => {
      globalThis.__MSG_TEST__.confirms[confirmsBeforeUnconfirmedDelete].onOk();
      await unconfirmedDeletePromise;
    });
    const newMsgsAfterUnconfirmedDelete = globalThis.__MSG_TEST__.messages.slice(msgsBeforeUnconfirmedDelete);
    assert.equal(
      newMsgsAfterUnconfirmedDelete.some((m) => m.type === 'success' && m.text.includes('群预设已删除')),
      false,
      'must not report preset deleted on incomplete response',
    );
    assert.ok(
      newMsgsAfterUnconfirmedDelete.some((m) => m.type === 'warning' && m.text.includes('未能确认群预设')),
      'must warn when preset deletion response is incomplete',
    );
    await clickNode(findNodes(presetModalUnconfirmed, (n) => n.tagName === 'BUTTON' && n.textContent === '关闭')[0]);

    //     a4) 滚动发布/回滚场景：GET 命中新后端（声明 supportedModes），但随后的局部 PATCH 路由到旧后端被 404 拒绝
    await React.act(async () => {
      clicks.get(findNodes(drawerR15b, (n) => n.getAttribute('data-testid') === 'select')[0].getAttribute('data-change-id'))('cid_b');
    });
    rejectNextPatchAsLegacy404 = true;
    const msgsBeforeLegacy404 = globalThis.__MSG_TEST__.messages.length;
    const beforeLegacy404Db = await getGroupCardSettings(groupDb);
    await clickNode(findNodes(drawerR15b, (n) => n.tagName === 'BUTTON' && n.textContent === '保存配置')[0]);
    await waitFor(
      () => globalThis.__MSG_TEST__.messages.slice(msgsBeforeLegacy404).some((m) => m.type === 'error' && m.text.includes('请求的资源不存在')),
      'PATCH hitting legacy backend rejected with 404',
    );
    assert.deepEqual(await getGroupCardSettings(groupDb), beforeLegacy404Db, 'legacy 404 rejection must leave server settings untouched');

    //     b) 旧后端未声明 supportedModes 时，必须禁止稀疏局部写入并锁定模板与抽屉输入控件
    await clickNode(findNodes(drawerR15b, (n) => n.tagName === 'BUTTON' && n.textContent === '关闭')[0]);
    const legacyGroupSnap = { ...toFrontendGroupCard(await getGroupCardSettings(groupDb)) };
    delete legacyGroupSnap.supportedModes;
    customNextGroupGetData = legacyGroupSnap;
    await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '刷新' && !n.disabled)[0]);
    await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'alert' && n.textContent.includes('不支持局部增量保存'))[0],
      'older backend capability warning displayed',
    );
    assert.equal(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '保存')[0].disabled, true, 'main save must be disabled against older backend');
    const legacyResetBtn = findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '恢复默认')[0];
    assert.equal(legacyResetBtn.disabled, true, 'reset button must be disabled during legacy read-only mode');
    const confirmsBeforeLegacyReset = globalThis.__MSG_TEST__.confirms.length;
    const payloadsBeforeLegacyReset = savedPayloads.length;
    await clickNode(legacyResetBtn);
    assert.equal(globalThis.__MSG_TEST__.confirms.length, confirmsBeforeLegacyReset, 'reset handler must not open confirm dialog during legacy read-only mode');
    assert.equal(savedPayloads.length, payloadsBeforeLegacyReset, 'reset must not submit any request against legacy backend');
    const legacyManualTitleInput = findNodes(
      findNodes(getGroupPanel(), (n) => n.getAttribute('data-form-item') === 'templates.manual.title')[0],
      (n) => n.tagName === 'INPUT',
    )[0];
    assert.equal(legacyManualTitleInput.disabled, true, 'template inputs must be disabled against older backend');
    await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0]);
    const legacyDrawer = await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
      'drawer opened on legacy backend',
    );
    assert.equal(findNodes(legacyDrawer, (n) => n.tagName === 'BUTTON' && n.textContent === '保存配置')[0].disabled, true, 'drawer channel save must be disabled against older backend');
    assert.equal(findNodes(legacyDrawer, (n) => n.tagName === 'BUTTON' && n.textContent === '管理群预设')[0].disabled, true, 'preset management must be disabled against older backend');
    const legacyRecipientsInput = findNodes(
      findNodes(legacyDrawer, (n) => n.getAttribute('data-form-item') === 'channel.recipients')[0],
      (n) => n.tagName === 'TEXTAREA',
    )[0];
    const legacyTitleKeyInput = findNodes(
      findNodes(legacyDrawer, (n) => n.getAttribute('data-form-item') === 'channel.titleKey')[0],
      (n) => n.tagName === 'INPUT',
    )[0];
    assert.equal(legacyRecipientsInput.disabled, true, 'drawer recipients input must be disabled against older backend');
    assert.equal(legacyTitleKeyInput.disabled, true, 'drawer advanced inputs must be disabled against older backend');
    // 校验所有稀疏写入确实通过独立的 /patch 端点发送
    assert.ok(
      savedPayloads.filter((p) => p.body?.mode).every((p) => p.path.endsWith('/patch')),
      'all sparse partial writes must use distinct /patch endpoints',
    );

    //     c) 私聊测试弹窗请求进行中切走 Tab 再切回重开弹窗：旧请求的完成回调不得关闭新会话弹窗
    await React.act(async () => {
      root.render(React.createElement(Messages, { me, initialTab: '' }));
    });
    const getNotifyPanel = () => findNodes(container, (n) => n.getAttribute('data-tab-panel-key') === 'notify')[0];
    await waitFor(
      () => findNodes(getNotifyPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '发送测试' && !n.disabled)[0],
      'notify test button ready',
    );
    await clickNode(findNodes(getNotifyPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '发送测试')[0]);
    const testModalS1 = await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'modal' && n.getAttribute('data-title') === '发送私聊测试')[0],
      'private test modal session 1 opened',
    );
    const userSelectS1 = findNodes(testModalS1, (n) => n.getAttribute('data-testid') === 'select' && clicks.get(n.getAttribute('data-search-id')))[0];
    await React.act(async () => {
      clicks.get(userSelectS1.getAttribute('data-change-id'))('u_session_1');
    });
    const deferredNotifyTest = createDeferred();
    deferredNextNotifyTestPost = deferredNotifyTest;
    const okBtnS1 = findNodes(testModalS1, (n) => n.tagName === 'BUTTON' && n.textContent === '确定')[0];
    await React.act(async () => {
      clicks.get(okBtnS1.getAttribute('data-click-id'))();
    });
    // 请求挂起时切去 group Tab（关闭弹窗）再切回 notify Tab 并重新打开测试弹窗（Session 2）
    await React.act(async () => {
      root.render(React.createElement(Messages, { me, initialTab: 'group' }));
    });
    await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'modal').length === 0,
      'session 1 modal closed on tab switch',
    );
    await React.act(async () => {
      root.render(React.createElement(Messages, { me, initialTab: '' }));
    });
    await clickNode(findNodes(getNotifyPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '发送测试')[0]);
    const testModalS2 = await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'modal' && n.getAttribute('data-title') === '发送私聊测试')[0],
      'private test modal session 2 reopened',
    );
    const userSelectS2 = findNodes(testModalS2, (n) => n.getAttribute('data-testid') === 'select' && clicks.get(n.getAttribute('data-search-id')))[0];
    await React.act(async () => {
      clicks.get(userSelectS2.getAttribute('data-change-id'))('u_session_2');
    });
    // 此时 Session 1 的请求完成，不得关闭 Session 2 弹窗或清空 u_session_2
    await React.act(async () => {
      deferredNotifyTest.resolve();
      await Promise.resolve();
    });
    const stillOpenModalS2 = findNodes(container, (n) => n.getAttribute('data-testid') === 'modal' && n.getAttribute('data-title') === '发送私聊测试')[0];
    assert.ok(stillOpenModalS2, 'completing an earlier test request must not close a newly reopened modal session');
    const stillSelectedUserS2 = findNodes(stillOpenModalS2, (n) => n.getAttribute('data-testid') === 'select' && clicks.get(n.getAttribute('data-search-id')))[0];
    assert.equal(stillSelectedUserS2.getAttribute('data-value'), 'u_session_2', 'new session recipient selection must stay intact');

    // 13) 本轮 4 项回归：
    //     a) 模板保存不完整响应且未落库：恢复后不得报「已保存」，应保留草稿并发出警告
    //     b) reset 不完整响应：不得报「已恢复默认」，恢复 GET 后应发出警告
    //     c) 选中命名预设 B 后切到「自定义群」：必须清空继承的 cid_b，避免绕过 409 冲突校验恢复已删群
    //     d) 现代 GET 后钉钉选群命中旧实例返回完整但无 supportedModes 的配置：必须同步降级 partialSupported 并禁用保存
    await React.act(async () => {
      root.render(React.createElement(Messages, { me, initialTab: 'group' }));
    });
    await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '刷新' && !n.disabled)[0]);
    await waitFor(
      () => !findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '保存')[0].disabled,
      'group panel refreshed with modern capabilities for r18 tests',
    );
    const manualTitleR18 = findNodes(
      findNodes(getGroupPanel(), (n) => n.getAttribute('data-form-item') === 'templates.manual.title')[0],
      (n) => n.tagName === 'INPUT',
    )[0];
    await React.act(async () => {
      clicks.get(manualTitleR18.getAttribute('data-change-id'))({ target: { value: '未确认落库的模板草稿' } });
    });
    skipCommitNextGroupPatch = true;
    customNextGroupPostData = {};
    const msgsBeforeUnconfirmedTpl = globalThis.__MSG_TEST__.messages.length;
    await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '保存' && !n.disabled)[0]);
    await waitFor(
      () => globalThis.__MSG_TEST__.messages.slice(msgsBeforeUnconfirmedTpl).some((m) => m.type === 'warning' && m.text.includes('未能确认')),
      'warning shown for unconfirmed template save',
    );
    assert.equal(
      globalThis.__MSG_TEST__.messages.slice(msgsBeforeUnconfirmedTpl).some((m) => m.type === 'success' && m.text.includes('已保存')),
      false,
      'must not report template save success when recovery GET does not confirm patch',
    );
    const manualTitleAfterUnconfirmedTpl = findNodes(
      findNodes(getGroupPanel(), (n) => n.getAttribute('data-form-item') === 'templates.manual.title')[0],
      (n) => n.tagName === 'INPUT',
    )[0];
    assert.equal(manualTitleAfterUnconfirmedTpl.value, '未确认落库的模板草稿', 'unsaved template draft must survive unconfirmed save recovery');

    //     b) reset 返回不完整响应：不得报「已恢复默认」，应发警告
    customNextGroupPostData = {};
    const msgsBeforeUnconfirmedReset = globalThis.__MSG_TEST__.messages.length;
    const confirmsBeforeUnconfirmedReset = globalThis.__MSG_TEST__.confirms.length;
    await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '恢复默认' && !n.disabled)[0]);
    await React.act(async () => {
      await globalThis.__MSG_TEST__.confirms[confirmsBeforeUnconfirmedReset].onOk();
    });
    const newMsgsAfterUnconfirmedReset = globalThis.__MSG_TEST__.messages.slice(msgsBeforeUnconfirmedReset);
    assert.equal(
      newMsgsAfterUnconfirmedReset.some((m) => m.type === 'success' && m.text.includes('已恢复默认')),
      false,
      'must not report reset success on incomplete response',
    );
    assert.ok(
      newMsgsAfterUnconfirmedReset.some((m) => m.type === 'warning' && m.text.includes('未能确认恢复默认')),
      'must warn when reset cannot be confirmed',
    );

    //     c) 选中命名预设 B 后切到自定义群：应清空继承的 cid_b，防止并发删 B 后以自定义群绕过 409 恢复 B
    await saveGroupCardSettings(groupDb, {
      enabled: true,
      channelPresets: [
        { name: '群A', openConversationId: 'cid_a' },
        { name: '群B', openConversationId: 'cid_b' },
      ],
      channel: { openConversationId: 'cid_a', broadcastAll: false },
      templates: buildTemplatesPayload(GROUP_KEYS),
    });
    await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '刷新' && !n.disabled)[0]);
    await waitFor(() => getGroupPanel().textContent.includes('目标群：群A'), 'reloaded A/B for custom mode switch test');
    await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0]);
    const drawerR18 = await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
      'drawer opened for custom mode switch test',
    );
    const presetSelectR18 = findNodes(drawerR18, (n) => n.getAttribute('data-testid') === 'select')[0];
    await React.act(async () => {
      clicks.get(presetSelectR18.getAttribute('data-change-id'))('cid_b');
    });
    await React.act(async () => {
      clicks.get(presetSelectR18.getAttribute('data-change-id'))('__custom__');
    });
    const customConvInputR18 = findNodes(
      findNodes(drawerR18, (n) => n.getAttribute('data-form-item') === 'channel.openConversationId')[0],
      (n) => n.tagName === 'INPUT',
    )[0];
    assert.equal(customConvInputR18.value, '', 'switching from named preset B to custom mode must clear inherited cid_b');

    //     d) 现代 GET 后钉钉选群响应命中旧实例（完整配置但无 supportedModes）：必须更新 partialSupported 为 false 并禁用保存
    dingtalkChatQueue.push({ openConversationId: 'cid_legacy_pick', title: '旧实例选群', chatType: 'group' });
    const legacyPresetResp = { ...toFrontendGroupCard(await getGroupCardSettings(groupDb)) };
    delete legacyPresetResp.supportedModes;
    legacyPresetResp.channel = { ...legacyPresetResp.channel, openConversationId: 'cid_legacy_pick' };
    legacyPresetResp.channelPresets = [{ name: '旧实例选群', openConversationId: 'cid_legacy_pick' }, ...legacyPresetResp.channelPresets];
    customNextPresetPostData = legacyPresetResp;
    const confirmsBeforeLegacyPick = globalThis.__MSG_TEST__.confirms.length;
    let legacyPickPromise;
    await React.act(async () => {
      legacyPickPromise = clicks.get(findNodes(drawerR18, (n) => n.tagName === 'BUTTON' && n.textContent === '从钉钉选择群聊')[0].getAttribute('data-click-id'))();
    });
    const confirmLegacyPick = await waitFor(
      () => globalThis.__MSG_TEST__.confirms[confirmsBeforeLegacyPick],
      'confirm opened for legacy preset response check',
    );
    await React.act(async () => {
      confirmLegacyPick.onOk();
      await legacyPickPromise;
    });
    await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'alert' && n.textContent.includes('不支持局部增量保存'))[0],
      'legacy preset response must refresh partialSupported and display compatibility warning',
    );
    assert.equal(findNodes(drawerR18, (n) => n.tagName === 'BUTTON' && n.textContent === '保存配置')[0].disabled, true);
    assert.equal(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '保存')[0].disabled, true);

    // 14) 本轮 3 项回归：
    //     a) 自定义群模式下空/空白群会话 ID 必须被前端拦截：不提交请求、弹出警告并自动展开高级配置；
    //        初始未配置目标群（未切自定义群）保存其他字段仍正常放行
    await clickNode(findNodes(drawerR18, (n) => n.tagName === 'BUTTON' && n.textContent === '关闭')[0]);
    await saveGroupCardSettings(groupDb, {
      enabled: true,
      channelPresets: [
        { name: '群A', openConversationId: 'cid_a' },
        { name: '群B', openConversationId: 'cid_b' },
      ],
      channel: { openConversationId: 'cid_a', broadcastAll: false, recipients: ['u_init'] },
      templates: buildTemplatesPayload(GROUP_KEYS),
    });
    await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '刷新' && !n.disabled)[0]);
    await waitFor(() => getGroupPanel().textContent.includes('目标群：群A') && !findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '保存')[0].disabled, 'reloaded for r19 checks');
    await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0]);
    const drawerR19 = await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
      'drawer opened for r19 checks',
    );
    const presetSelectR19 = findNodes(drawerR19, (n) => n.getAttribute('data-testid') === 'select')[0];
    await React.act(async () => {
      clicks.get(presetSelectR19.getAttribute('data-change-id'))('__custom__');
    });
    // 先在展开的高级配置中输入纯空白，再折叠后点「保存配置」：必须拦截、不发请求、自动展开高级配置并提示警告
    const advCollapseR19 = findNodes(drawerR19, (n) => n.getAttribute('data-testid') === 'collapse')[0];
    assert.equal(advCollapseR19.getAttribute('data-active-keys'), 'advanced', 'switching to custom mode must expand advanced section');
    const customConvInputR19 = findNodes(
      findNodes(drawerR19, (n) => n.getAttribute('data-form-item') === 'channel.openConversationId')[0],
      (n) => n.tagName === 'INPUT',
    )[0];
    await React.act(async () => {
      clicks.get(customConvInputR19.getAttribute('data-change-id'))({ target: { value: '   ' } });
    });
    await React.act(async () => {
      clicks.get(advCollapseR19.getAttribute('data-change-id'))([]);
    });
    assert.equal(
      findNodes(drawerR19, (n) => n.getAttribute('data-testid') === 'collapse')[0].getAttribute('data-active-keys'),
      '',
      'advanced section must be collapsed before saving the whitespace custom ID',
    );
    const payloadsBeforeEmptyCustom = savedPayloads.length;
    const msgsBeforeEmptyCustom = globalThis.__MSG_TEST__.messages.length;
    await clickNode(findNodes(drawerR19, (n) => n.tagName === 'BUTTON' && n.textContent === '保存配置')[0]);
    assert.equal(savedPayloads.length, payloadsBeforeEmptyCustom, 'empty/whitespace custom conversation ID must not submit a channel patch');
    assert.ok(
      globalThis.__MSG_TEST__.messages.slice(msgsBeforeEmptyCustom).some((m) => m.type === 'warning' && m.text.includes('请填写目标群会话 ID')),
      'validation warning must be shown for empty custom conversation ID',
    );
    const advCollapseAfterReject = findNodes(drawerR19, (n) => n.getAttribute('data-testid') === 'collapse')[0];
    assert.equal(advCollapseAfterReject.getAttribute('data-active-keys'), 'advanced', 'advanced section must expand when rejecting empty custom ID');

    //     b) 并发推送范围冲突检测：管理员看到受限推送到 A（broadcastAll=false），在抽屉里切到 B；
    //        另一位管理员并发将服务端 broadcastAll 改为 true；点击「保存配置」被 409 拦截，
    //        服务端仍为 A（未静默对 B 开启全员广播），抽屉同步显示 broadcastAll=true 与草稿 B，再次确认保存成功
    await React.act(async () => {
      clicks.get(presetSelectR19.getAttribute('data-change-id'))('cid_b');
    });
    await saveGroupCardSettings(groupDb, { mode: 'channel', channel: { broadcastAll: true } });
    const payloadsBeforeAudienceConflict = savedPayloads.length;
    await clickNode(findNodes(drawerR19, (n) => n.tagName === 'BUTTON' && n.textContent === '保存配置')[0]);
    await waitFor(
      () => savedPayloads.length === payloadsBeforeAudienceConflict + 1
        && findNodes(findNodes(drawerR19, (n) => n.getAttribute('data-form-item') === 'channel.broadcastAll')[0], (n) => n.getAttribute('role') === 'switch')[0].getAttribute('data-checked') === 'true',
      '409 audience conflict must reconcile server broadcastAll=true into drawer for admin confirmation',
    );
    assert.deepEqual(
      savedPayloads[payloadsBeforeAudienceConflict].body.expectedAudience,
      { openConversationId: 'cid_a', openConversationIdInherited: false, broadcastAll: false, recipients: ['u_init'] },
      'target group switch must include expected effective audience',
    );
    assert.equal((await getGroupCardSettings(groupDb)).channel.openConversationId, 'cid_a', '409 conflict must prevent silently broadcasting to B');
    assert.equal(drawerR19.getAttribute('data-open'), 'true', 'drawer must remain open so admin can review new broadcastAll');
    assert.ok(getGroupPanel().textContent.includes('目标群：群A'), '409 recovery must reset drawer to authoritative target A with broadcastAll=true');
    // 管理员核对 broadcastAll=true 后重新选择群B 并点击「保存配置」：携带更新后的 expectedAudience 成功生效
    await React.act(async () => {
      clicks.get(findNodes(drawerR19, (n) => n.getAttribute('data-testid') === 'select')[0].getAttribute('data-change-id'))('cid_b');
    });
    await clickNode(findNodes(drawerR19, (n) => n.tagName === 'BUTTON' && n.textContent === '保存配置')[0]);
    await waitFor(
      () => savedPayloads.length === payloadsBeforeAudienceConflict + 2
        && findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true').length === 0,
      'confirmed retry after reviewing reconciled broadcastAll must succeed and close drawer',
    );
    assert.equal((await getGroupCardSettings(groupDb)).channel.openConversationId, 'cid_b');
    assert.equal((await getGroupCardSettings(groupDb)).channel.broadcastAll, true);

    //     c) 私聊与群卡测试弹窗按会话代次隔离 loading 与取消状态：
    //        1) 群卡测试弹窗：Session 1 请求挂起时切走再重开 Session 2，在 Session 1 未结束前即处于可取消/可重新提交状态
    await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '发送测试' && !n.disabled)[0]);
    const groupModalS1 = await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'modal' && n.getAttribute('data-title') === '发送群卡片测试')[0],
      'group test modal session 1 opened',
    );
    const deferredGroupTest1 = createDeferred();
    deferredNextGroupTestPost = deferredGroupTest1;
    const groupCountBeforeS1 = groupTestPostCount;
    await React.act(async () => {
      clicks.get(findNodes(groupModalS1, (n) => n.tagName === 'BUTTON' && n.textContent === '确定')[0].getAttribute('data-click-id'))();
    });
    await waitFor(() => groupTestPostCount === groupCountBeforeS1 + 1, 'group test session 1 request in flight');
    assert.equal(groupModalS1.getAttribute('data-confirm-loading'), 'true');
    // 切去 notify Tab 再切回 group Tab 重开 Session 2（Session 1 仍未结束！）
    await React.act(async () => {
      root.render(React.createElement(Messages, { me, initialTab: '' }));
    });
    await React.act(async () => {
      root.render(React.createElement(Messages, { me, initialTab: 'group' }));
    });
    await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '发送测试' && !n.disabled)[0]);
    const groupModalS2 = await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'modal' && n.getAttribute('data-title') === '发送群卡片测试')[0],
      'group test modal session 2 reopened while session 1 stalled',
    );
    assert.equal(groupModalS2.getAttribute('data-confirm-loading'), 'false', 'reopened group test modal must not inherit stalled session loading');
    // Session 1 尚未结束时点击「取消」应立即关闭 Session 2
    await clickNode(findNodes(groupModalS2, (n) => n.tagName === 'BUTTON' && n.textContent === '取消')[0]);
    await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'modal' && n.getAttribute('data-title') === '发送群卡片测试').length === 0,
      'reopened group test modal must be cancellable while earlier request is still pending',
    );
    // 再次重开 Session 3 并在 Session 1 仍挂起时发起新请求；Session 1 结束不得关闭 Session 3 或清除其 loading
    await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '发送测试' && !n.disabled)[0]);
    const groupModalS3 = await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'modal' && n.getAttribute('data-title') === '发送群卡片测试')[0],
      'group test modal session 3 reopened',
    );
    const deferredGroupTest3 = createDeferred();
    deferredNextGroupTestPost = deferredGroupTest3;
    await React.act(async () => {
      clicks.get(findNodes(groupModalS3, (n) => n.tagName === 'BUTTON' && n.textContent === '确定')[0].getAttribute('data-click-id'))();
    });
    await waitFor(() => groupTestPostCount === groupCountBeforeS1 + 2, 'group test session 3 submitted while session 1 still pending');
    const msgsBeforeStaleGroupFail = globalThis.__MSG_TEST__.messages.length;
    const modalErrsBeforeStaleGroupFail = globalThis.__MSG_TEST__.modalErrors.length;
    await React.act(async () => {
      deferredGroupTest1.reject(new Error('stale group test failed'));
      await Promise.resolve();
    });
    const stillLoadingGroupS3 = findNodes(container, (n) => n.getAttribute('data-testid') === 'modal' && n.getAttribute('data-title') === '发送群卡片测试')[0];
    assert.ok(stillLoadingGroupS3, 'stale session 1 error must not close active session 3');
    assert.equal(stillLoadingGroupS3.getAttribute('data-confirm-loading'), 'true', 'stale session 1 error must not clear session 3 loading');
    assert.equal(globalThis.__MSG_TEST__.modalErrors.length, modalErrsBeforeStaleGroupFail, 'stale group test failure must not open an error modal over session 3');
    assert.equal(globalThis.__MSG_TEST__.messages.length, msgsBeforeStaleGroupFail, 'stale group test failure must not emit toast notifications');
    await React.act(async () => {
      deferredGroupTest3.resolve();
      await Promise.resolve();
    });
    await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'modal' && n.getAttribute('data-title') === '发送群卡片测试').length === 0,
      'group test session 3 closes when its own request completes',
    );

    //        2) 私聊测试弹窗同样按会话代次隔离 loading/cancel/submit 及结果通知
    await React.act(async () => {
      root.render(React.createElement(Messages, { me, initialTab: '' }));
    });
    await clickNode(findNodes(getNotifyPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '发送测试' && !n.disabled)[0]);
    const notifyModalR19S1 = await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'modal' && n.getAttribute('data-title') === '发送私聊测试')[0],
      'notify test modal r19 session 1 opened',
    );
    await React.act(async () => {
      clicks.get(findNodes(notifyModalR19S1, (n) => n.getAttribute('data-testid') === 'select' && clicks.get(n.getAttribute('data-search-id')))[0].getAttribute('data-change-id'))('u_r19_1');
    });
    const deferredNotifyR19S1 = createDeferred();
    deferredNextNotifyTestPost = deferredNotifyR19S1;
    const notifyCountBeforeS1 = notifyTestPostCount;
    await React.act(async () => {
      clicks.get(findNodes(notifyModalR19S1, (n) => n.tagName === 'BUTTON' && n.textContent === '确定')[0].getAttribute('data-click-id'))();
    });
    await waitFor(() => notifyTestPostCount === notifyCountBeforeS1 + 1, 'notify test r19 session 1 in flight');
    await React.act(async () => {
      root.render(React.createElement(Messages, { me, initialTab: 'group' }));
    });
    await React.act(async () => {
      root.render(React.createElement(Messages, { me, initialTab: '' }));
    });
    await clickNode(findNodes(getNotifyPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '发送测试' && !n.disabled)[0]);
    const notifyModalR19S2 = await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'modal' && n.getAttribute('data-title') === '发送私聊测试')[0],
      'notify test modal r19 session 2 reopened while session 1 stalled',
    );
    assert.equal(notifyModalR19S2.getAttribute('data-confirm-loading'), 'false', 'reopened notify test modal must not inherit stalled loading');
    await clickNode(findNodes(notifyModalR19S2, (n) => n.tagName === 'BUTTON' && n.textContent === '取消')[0]);
    await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'modal' && n.getAttribute('data-title') === '发送私聊测试').length === 0,
      'reopened notify test modal must be cancellable while earlier request is still pending',
    );
    await clickNode(findNodes(getNotifyPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '发送测试' && !n.disabled)[0]);
    const notifyModalR19S3 = await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'modal' && n.getAttribute('data-title') === '发送私聊测试')[0],
      'notify test modal r19 session 3 reopened',
    );
    await React.act(async () => {
      clicks.get(findNodes(notifyModalR19S3, (n) => n.getAttribute('data-testid') === 'select' && clicks.get(n.getAttribute('data-search-id')))[0].getAttribute('data-change-id'))('u_r19_3');
    });
    const deferredNotifyR19S3 = createDeferred();
    deferredNextNotifyTestPost = deferredNotifyR19S3;
    await React.act(async () => {
      clicks.get(findNodes(notifyModalR19S3, (n) => n.tagName === 'BUTTON' && n.textContent === '确定')[0].getAttribute('data-click-id'))();
    });
    await waitFor(() => notifyTestPostCount === notifyCountBeforeS1 + 2, 'notify test r19 session 3 submitted while session 1 still pending');
    const msgsBeforeStaleNotifyDone = globalThis.__MSG_TEST__.messages.length;
    await React.act(async () => {
      deferredNotifyR19S1.resolve();
      await Promise.resolve();
    });
    const stillLoadingNotifyS3 = findNodes(container, (n) => n.getAttribute('data-testid') === 'modal' && n.getAttribute('data-title') === '发送私聊测试')[0];
    assert.ok(stillLoadingNotifyS3, 'resolving stalled notify session 1 must not close session 3');
    assert.equal(stillLoadingNotifyS3.getAttribute('data-confirm-loading'), 'true', 'resolving stalled notify session 1 must not clear session 3 loading');
    assert.equal(globalThis.__MSG_TEST__.messages.length, msgsBeforeStaleNotifyDone, 'stale private test completion must not emit misleading success toast');
    await React.act(async () => {
      deferredNotifyR19S3.resolve();
      await Promise.resolve();
    });
    await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'modal' && n.getAttribute('data-title') === '发送私聊测试').length === 0,
      'notify test session 3 closes when its own request completes',
    );

    // 15) 本轮 2 项目标变更并发校验回归（钉钉直选群 + 删除当前生效预设）：
    //     a) 管理员在受限推送（broadcastAll=false）视图下通过钉钉选择新群 B，确认前另一位管理员开启 broadcastAll=true：
    //        服务端 409 拒绝立即激活 B，抽屉同步显示最新 broadcastAll=true 供核对；核对后再次选群确认成功
    await React.act(async () => {
      root.render(React.createElement(Messages, { me, initialTab: 'group' }));
    });
    await saveGroupCardSettings(groupDb, {
      enabled: true,
      channelPresets: [
        { name: '群A', openConversationId: 'cid_a' },
        { name: '群B', openConversationId: 'cid_b' },
        { name: '群C', openConversationId: 'cid_c' },
      ],
      channel: { openConversationId: 'cid_a', broadcastAll: false, recipients: ['u_init'] },
      templates: buildTemplatesPayload(GROUP_KEYS),
    });
    await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '刷新' && !n.disabled)[0]);
    await waitFor(() => getGroupPanel().textContent.includes('目标群：群A'), 'reloaded A/B/C for r20 checks');
    await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0]);
    const drawerR20 = await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
      'drawer opened for r20 dingtalk pick & active preset delete checks',
    );
    dingtalkChatQueue.push({ openConversationId: 'cid_dd_new', title: '钉钉新群D', chatType: 'group' });
    const confirmsBeforeR20Pick1 = globalThis.__MSG_TEST__.confirms.length;
    let r20PickPromise1;
    await React.act(async () => {
      r20PickPromise1 = clicks.get(findNodes(drawerR20, (n) => n.tagName === 'BUTTON' && n.textContent === '从钉钉选择群聊')[0].getAttribute('data-click-id'))();
    });
    const confirmR20Pick1 = await waitFor(
      () => globalThis.__MSG_TEST__.confirms[confirmsBeforeR20Pick1],
      'r20 dingtalk pick confirm opened',
    );
    // 确认前另一位管理员开启全员广播
    await saveGroupCardSettings(groupDb, { mode: 'channel', channel: { broadcastAll: true } });
    await React.act(async () => {
      confirmR20Pick1.onOk();
      await r20PickPromise1;
    });
    await waitFor(
      () => findNodes(findNodes(drawerR20, (n) => n.getAttribute('data-form-item') === 'channel.broadcastAll')[0], (n) => n.getAttribute('role') === 'switch')[0].getAttribute('data-checked') === 'true',
      '409 on DingTalk pick must reconcile broadcastAll=true into drawer',
    );
    assert.equal((await getGroupCardSettings(groupDb)).channel.openConversationId, 'cid_a', '409 on DingTalk pick must not activate unreviewed broadcast target');
    // 管理员核对 broadcastAll=true 后再次选择并确认，成功激活钉钉新群D
    dingtalkChatQueue.push({ openConversationId: 'cid_dd_new', title: '钉钉新群D', chatType: 'group' });
    const confirmsBeforeR20Pick2 = globalThis.__MSG_TEST__.confirms.length;
    let r20PickPromise2;
    await React.act(async () => {
      r20PickPromise2 = clicks.get(findNodes(drawerR20, (n) => n.tagName === 'BUTTON' && n.textContent === '从钉钉选择群聊')[0].getAttribute('data-click-id'))();
    });
    const confirmR20Pick2 = await waitFor(
      () => globalThis.__MSG_TEST__.confirms[confirmsBeforeR20Pick2],
      'r20 second dingtalk pick confirm opened',
    );
    await React.act(async () => {
      confirmR20Pick2.onOk();
      await r20PickPromise2;
    });
    await waitFor(() => getGroupPanel().textContent.includes('目标群：钉钉新群D'), 'second DingTalk pick after reviewing broadcastAll succeeds');

    //     b) 删除当前生效预设（钉钉新群D，预期替代群A）：另一位管理员并发删除群A并关闭 broadcastAll，
    //        服务端 409 拒绝静默切到群B；恢复刷新后确认框展示新替代群B，再次确认后删除成功并切到群B
    await clickNode(findNodes(drawerR20, (n) => n.tagName === 'BUTTON' && n.textContent === '管理群预设')[0]);
    const presetModalR20 = await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'modal' && n.getAttribute('data-title') === '管理群预设')[0],
      'preset modal opened for r20 active delete conflict check',
    );
    const confirmsBeforeR20Del1 = globalThis.__MSG_TEST__.confirms.length;
    let r20DelPromise1;
    await React.act(async () => {
      r20DelPromise1 = clicks.get(findNodes(presetModalR20, (n) => n.tagName === 'BUTTON' && n.textContent === '删除')[0].getAttribute('data-click-id'))();
    });
    const confirmR20Del1 = globalThis.__MSG_TEST__.confirms[confirmsBeforeR20Del1];
    assert.ok(String(confirmR20Del1.content).includes('群A'), 'initial delete confirm must show expected replacement 群A');
    await saveGroupCardSettings(groupDb, { mode: 'delete_preset', openConversationId: 'cid_a' });
    await saveGroupCardSettings(groupDb, { mode: 'channel', channel: { broadcastAll: false } });
    await React.act(async () => {
      confirmR20Del1.onOk();
      await r20DelPromise1;
    });
    await waitFor(
      () => findNodes(findNodes(drawerR20, (n) => n.getAttribute('data-form-item') === 'channel.broadcastAll')[0], (n) => n.getAttribute('role') === 'switch')[0].getAttribute('data-checked') === 'false',
      '409 on active preset delete must refresh broadcastAll and preset list',
    );
    assert.equal((await getGroupCardSettings(groupDb)).channel.openConversationId, 'cid_dd_new', '409 must keep active preset unchanged');
    const confirmsBeforeR20Del2 = globalThis.__MSG_TEST__.confirms.length;
    let r20DelPromise2;
    await React.act(async () => {
      r20DelPromise2 = clicks.get(findNodes(presetModalR20, (n) => n.tagName === 'BUTTON' && n.textContent === '删除')[0].getAttribute('data-click-id'))();
    });
    const confirmR20Del2 = globalThis.__MSG_TEST__.confirms[confirmsBeforeR20Del2];
    assert.ok(String(confirmR20Del2.content).includes('群B'), 'refreshed delete confirm must now show actual replacement 群B');
    await React.act(async () => {
      confirmR20Del2.onOk();
      await r20DelPromise2;
    });
    await waitFor(() => getGroupPanel().textContent.includes('目标群：群B'), 'second active delete confirmation succeeds and activates 群B');
    assert.equal((await getGroupCardSettings(groupDb)).channel.openConversationId, 'cid_b');

    // 16) 本轮 3 项回归：
    //     a) 钉钉直选激活必须走独立 /preset/patch 端点，滚动发布命中旧后端返回 404 时不得激活新群
    await clickNode(findNodes(presetModalR20, (n) => n.tagName === 'BUTTON' && n.textContent === '关闭')[0]);
    dingtalkChatQueue.push({ openConversationId: 'cid_legacy_404_dd', title: '旧实例拒绝群', chatType: 'group' });
    rejectNextPresetPatchAsLegacy404 = true;
    const msgsBeforeLegacyPreset404 = globalThis.__MSG_TEST__.messages.length;
    const confirmsBeforeLegacyPreset404 = globalThis.__MSG_TEST__.confirms.length;
    let legacyPreset404Promise;
    await React.act(async () => {
      legacyPreset404Promise = clicks.get(findNodes(drawerR20, (n) => n.tagName === 'BUTTON' && n.textContent === '从钉钉选择群聊')[0].getAttribute('data-click-id'))();
    });
    const confirmLegacyPreset404 = await waitFor(
      () => globalThis.__MSG_TEST__.confirms[confirmsBeforeLegacyPreset404],
      'legacy 404 preset confirm opened',
    );
    await React.act(async () => {
      confirmLegacyPreset404.onOk();
      await legacyPreset404Promise;
    });
    assert.ok(
      globalThis.__MSG_TEST__.messages.slice(msgsBeforeLegacyPreset404).some((m) => m.type === 'error' && m.text.includes('请求的资源不存在')),
      'legacy 404 on /preset/patch must surface error',
    );
    assert.equal((await getGroupCardSettings(groupDb)).channel.openConversationId, 'cid_b', 'legacy 404 on /preset/patch must not change active group');
    assert.ok(
      presetPostPaths.length > 0 && presetPostPaths.every((p) => p === '/admin/settings/group-card/preset/patch'),
      'all chooseDingtalkGroup writes must target the audience-checked /preset/patch endpoint',
    );

    //     b) 抽屉存在本地草稿 u_local 且另一位管理员并发修改服务端接收人为 u_remote：
    //        1) 钉钉激活命中 409 恢复后仍保留本地草稿 u_local，再次确认时弹窗必须明确列出服务端生效 u_remote 并区分未生效本地草稿 u_local
    const recInputR21 = findNodes(
      findNodes(drawerR20, (n) => n.getAttribute('data-form-item') === 'channel.recipients')[0],
      (n) => n.tagName === 'TEXTAREA',
    )[0];
    await React.act(async () => {
      clicks.get(recInputR21.getAttribute('data-change-id'))({ target: { value: 'u_local' } });
    });
    await saveGroupCardSettings(groupDb, { mode: 'channel', channel: { recipients: ['u_remote'] } });
    dingtalkChatQueue.push({ openConversationId: 'cid_r21_dd', title: 'R21钉钉群', chatType: 'group' });
    const confirmsBeforeR21Pick1 = globalThis.__MSG_TEST__.confirms.length;
    let r21PickPromise1;
    await React.act(async () => {
      r21PickPromise1 = clicks.get(findNodes(drawerR20, (n) => n.tagName === 'BUTTON' && n.textContent === '从钉钉选择群聊')[0].getAttribute('data-click-id'))();
    });
    const confirmR21Pick1 = await waitFor(() => globalThis.__MSG_TEST__.confirms[confirmsBeforeR21Pick1], 'r21 first pick confirm opened');
    assert.ok(String(confirmR21Pick1.content).includes('抽屉内未保存草稿') && String(confirmR21Pick1.content).includes('u_local') && String(confirmR21Pick1.content).includes('尚未生效'), 'first DingTalk confirm must separate local draft u_local from persisted audience');
    await React.act(async () => {
      confirmR21Pick1.onOk();
      await r21PickPromise1;
    });
    assert.equal((await getGroupCardSettings(groupDb)).channel.openConversationId, 'cid_b', '409 must block DingTalk activation when remote recipients changed');
    const recSyncedAfter409 = findNodes(
      findNodes(drawerR20, (n) => n.getAttribute('data-form-item') === 'channel.recipients')[0],
      (n) => n.tagName === 'TEXTAREA',
    )[0];
    assert.equal(recSyncedAfter409.value, 'u_remote', '409 recovery must sync drawer to authoritative u_remote instead of hiding it behind u_local');
    // 重试激活：确认弹窗必须清晰展示服务端已生效的 u_remote
    dingtalkChatQueue.push({ openConversationId: 'cid_r21_dd', title: 'R21钉钉群', chatType: 'group' });
    const confirmsBeforeR21Pick2 = globalThis.__MSG_TEST__.confirms.length;
    let r21PickPromise2;
    await React.act(async () => {
      r21PickPromise2 = clicks.get(findNodes(drawerR20, (n) => n.tagName === 'BUTTON' && n.textContent === '从钉钉选择群聊')[0].getAttribute('data-click-id'))();
    });
    const confirmR21Pick2 = await waitFor(() => globalThis.__MSG_TEST__.confirms[confirmsBeforeR21Pick2], 'r21 retry pick confirm opened');
    assert.ok(String(confirmR21Pick2.content).includes('指定接收人：u_remote'), 'retry DingTalk confirm must show actual persisted recipients u_remote');
    await React.act(async () => {
      confirmR21Pick2.onOk();
      await r21PickPromise2;
    });
    await waitFor(() => getGroupPanel().textContent.includes('目标群：R21钉钉群'), 'r21 retry pick succeeded');

    //        2) 删除当前生效预设：本地草稿 u_local 与服务端并发修改 u_remote_2 冲突时，首次确认区分未生效草稿，409 恢复后抽屉与确认框同步显示 u_remote_2
    const recInputR21Del = findNodes(
      findNodes(drawerR20, (n) => n.getAttribute('data-form-item') === 'channel.recipients')[0],
      (n) => n.tagName === 'TEXTAREA',
    )[0];
    await React.act(async () => {
      clicks.get(recInputR21Del.getAttribute('data-change-id'))({ target: { value: 'u_local' } });
    });
    await saveGroupCardSettings(groupDb, { mode: 'channel', channel: { recipients: ['u_remote_2'] } });
    await clickNode(findNodes(drawerR20, (n) => n.tagName === 'BUTTON' && n.textContent === '管理群预设')[0]);
    const presetModalR21 = await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'modal' && n.getAttribute('data-title') === '管理群预设')[0],
      'preset modal opened for r21 active delete audience confirm check',
    );
    const confirmsBeforeR21Del1 = globalThis.__MSG_TEST__.confirms.length;
    let r21DelPromise1;
    await React.act(async () => {
      r21DelPromise1 = clicks.get(findNodes(presetModalR21, (n) => n.tagName === 'BUTTON' && n.textContent === '删除')[0].getAttribute('data-click-id'))();
    });
    const confirmR21Del1 = globalThis.__MSG_TEST__.confirms[confirmsBeforeR21Del1];
    assert.ok(String(confirmR21Del1.content).includes('抽屉内未保存草稿') && String(confirmR21Del1.content).includes('u_local') && String(confirmR21Del1.content).includes('尚未生效'), 'active delete confirm must separate local draft u_local as not yet effective');
    await React.act(async () => {
      confirmR21Del1.onOk();
      await r21DelPromise1;
    });
    assert.equal((await getGroupCardSettings(groupDb)).channel.openConversationId, 'cid_r21_dd', '409 must block active preset deletion when remote recipients changed');
    const confirmsBeforeR21Del2 = globalThis.__MSG_TEST__.confirms.length;
    let r21DelPromise2;
    await React.act(async () => {
      r21DelPromise2 = clicks.get(findNodes(presetModalR21, (n) => n.tagName === 'BUTTON' && n.textContent === '删除')[0].getAttribute('data-click-id'))();
    });
    const confirmR21Del2 = globalThis.__MSG_TEST__.confirms[confirmsBeforeR21Del2];
    assert.ok(String(confirmR21Del2.content).includes('指定接收人：u_remote_2'), 'active delete confirm after 409 recovery must show actual persisted recipients u_remote_2');
    await React.act(async () => {
      confirmR21Del2.onCancel();
      await r21DelPromise2;
    });
    await clickNode(findNodes(presetModalR21, (n) => n.tagName === 'BUTTON' && n.textContent === '关闭')[0]);
    await clickNode(findNodes(drawerR20, (n) => n.tagName === 'BUTTON' && n.textContent === '关闭')[0]);

    //     c) 私聊测试搜索成功后再搜索另一关键词失败：必须清空旧搜索结果，避免误选之前搜出的同事
    await React.act(async () => {
      root.render(React.createElement(Messages, { me, initialTab: '' }));
    });
    await clickNode(findNodes(getNotifyPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '发送测试' && !n.disabled)[0]);
    const notifyModalR21 = await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'modal' && n.getAttribute('data-title') === '发送私聊测试')[0],
      'notify test modal opened for search failure clear test',
    );
    const searchSelectR21 = findNodes(notifyModalR21, (n) => n.getAttribute('data-testid') === 'select' && clicks.get(n.getAttribute('data-search-id')))[0];
    const okSearchDef = createDeferred();
    searchDeferreds.set('alice_r21', okSearchDef);
    await React.act(async () => {
      clicks.get(searchSelectR21.getAttribute('data-search-id'))('alice_r21');
    });
    await React.act(async () => {
      okSearchDef.resolve({ data: [{ userid: 'u_alice_r21', name: '爱丽丝' }] });
      await Promise.resolve();
    });
    await waitFor(
      () => findNodes(notifyModalR21, (n) => n.getAttribute('data-opt') === 'u_alice_r21').length === 1,
      'initial recipient search populated option',
    );
    const failSearchDef = createDeferred();
    searchDeferreds.set('bob_fail_r21', failSearchDef);
    const msgsBeforeSearchFail = globalThis.__MSG_TEST__.messages.length;
    await React.act(async () => {
      clicks.get(searchSelectR21.getAttribute('data-search-id'))('bob_fail_r21');
    });
    assert.equal(
      findNodes(notifyModalR21, (n) => n.getAttribute('data-opt') === 'u_alice_r21').length,
      0,
      'starting a new recipient search must immediately clear stale options before the request completes',
    );
    await React.act(async () => {
      failSearchDef.reject(new Error('user search unavailable'));
      await Promise.resolve();
    });
    await waitFor(
      () => globalThis.__MSG_TEST__.messages.slice(msgsBeforeSearchFail).some((m) => m.type === 'error' && m.text.includes('user search unavailable')),
      'failed recipient search surfaced error',
    );
    assert.equal(
      findNodes(notifyModalR21, (n) => n.getAttribute('data-opt') === 'u_alice_r21').length,
      0,
      'failed recipient search must keep stale options cleared',
    );

    // 17) 显式清除目标群选项（__clear__）：
    //     a) 已保存自定义目标群时，选择「清除目标群（恢复默认 / 未配置）」提交 openConversationId: null 与 expectedAudience，
    //        无环境变量默认群时变为「未配置」
    await React.act(async () => {
      root.render(React.createElement(Messages, { me, initialTab: 'group' }));
    });
    await saveGroupCardSettings(groupDb, {
      enabled: true,
      channelPresets: [{ name: '群A', openConversationId: 'cid_a' }],
      channel: { openConversationId: 'cid_custom_saved', broadcastAll: false, recipients: ['u_clear_test'] },
      templates: buildTemplatesPayload(GROUP_KEYS),
    });
    await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '刷新' && !n.disabled)[0]);
    await waitFor(() => getGroupPanel().textContent.includes('目标群：当前配置群'), 'loaded saved custom target for clear test');
    await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0]);
    const drawerR23 = await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
      'drawer opened for explicit clear target test',
    );
    const presetSelectR23 = findNodes(drawerR23, (n) => n.getAttribute('data-testid') === 'select')[0];
    await React.act(async () => {
      clicks.get(presetSelectR23.getAttribute('data-change-id'))('__clear__');
    });
    const payloadsBeforeClear = savedPayloads.length;
    await clickNode(findNodes(drawerR23, (n) => n.tagName === 'BUTTON' && n.textContent === '保存配置')[0]);
    await waitFor(
      () => savedPayloads.length === payloadsBeforeClear + 1
        && findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true').length === 0,
      'explicit clear target saved and closed drawer',
    );
    assert.deepEqual(savedPayloads[payloadsBeforeClear].body.channel, { openConversationId: null }, 'clear option must submit openConversationId: null');
    assert.equal(savedPayloads[payloadsBeforeClear].body.selectedPresetId, undefined, 'clear option must not send selectedPresetId');
    assert.deepEqual(
      savedPayloads[payloadsBeforeClear].body.expectedAudience,
      { openConversationId: 'cid_custom_saved', openConversationIdInherited: false, broadcastAll: false, recipients: ['u_clear_test'] },
      'clear option must include expectedAudience',
    );
    assert.equal((await getGroupCardSettings(groupDb)).channel.openConversationId, null);
    assert.ok(getGroupPanel().textContent.includes('目标群：未配置'), 'effective destination must display 未配置 after clearing without env fallback');

    //     b) 配置了环境变量默认群时，清除自定义覆盖且 POST 返回不完整响应：
    //        恢复 GET 通过 channelInherited.openConversationId 确认清除已生效，关闭抽屉并回退展示环境变量生效目标群
    testCfg.dingtalk.groupOpenConversationId = 'cid_env_default';
    groupFallbackOpenConversationId = 'cid_env_default';
    try {
      await saveGroupCardSettings(groupDb, {
        enabled: true,
        channelPresets: [
          { name: '环境默认群', openConversationId: 'cid_env_default' },
          { name: '群A', openConversationId: 'cid_a' },
        ],
        channel: { openConversationId: 'cid_custom_override', broadcastAll: false, recipients: ['u_clear_test'] },
        templates: buildTemplatesPayload(GROUP_KEYS),
      });
      await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '刷新' && !n.disabled)[0]);
      await waitFor(() => getGroupPanel().textContent.includes('目标群：当前配置群'), 'loaded custom override with env fallback');
      await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0]);
      const drawerR23b = await waitFor(
        () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
        'drawer opened for env-fallback revert test',
      );
      await React.act(async () => {
        clicks.get(findNodes(drawerR23b, (n) => n.getAttribute('data-testid') === 'select')[0].getAttribute('data-change-id'))('__clear__');
      });
      customNextGroupPostData = {};
      const payloadsBeforeEnvRevert = savedPayloads.length;
      const msgsBeforeEnvRevert = globalThis.__MSG_TEST__.messages.length;
      await clickNode(findNodes(drawerR23b, (n) => n.tagName === 'BUTTON' && n.textContent === '保存配置')[0]);
      await waitFor(
        () => savedPayloads.length === payloadsBeforeEnvRevert + 1
          && getGroupPanel().textContent.includes('目标群：环境默认群')
          && findNodes(drawerR23b, (n) => n.getAttribute('data-testid') === 'select')[0].getAttribute('data-value') === 'cid_env_default',
        'clearing override with incomplete POST response must reload authoritative env-configured default group and discard __clear__',
      );
      assert.equal(
        globalThis.__MSG_TEST__.messages.slice(msgsBeforeEnvRevert).some((m) => m.type === 'success' && m.text.includes('群发送配置已保存')),
        false,
        'incomplete response must never claim save success',
      );
      assert.ok(
        globalThis.__MSG_TEST__.messages.slice(msgsBeforeEnvRevert).some((m) => m.type === 'warning' && m.text.includes('未能确认群发送配置')),
        'incomplete response must warn admin to verify',
      );
      assert.equal((await getGroupCardSettings(groupDb)).channel.openConversationId, null, 'DB override must be cleared to null');
      await clickNode(findNodes(drawerR23b, (n) => n.tagName === 'BUTTON' && n.textContent === '关闭')[0]);
    } finally {
      testCfg.dingtalk.groupOpenConversationId = '';
      groupFallbackOpenConversationId = '';
    }

    // 18) 本轮 2 项补充回归：
    //     a) 预设管理弹窗不得将合成项「当前配置群」展示为可删除预设，避免触发无操作删除并误报成功
    await saveGroupCardSettings(groupDb, {
      enabled: true,
      channelPresets: [{ name: '群A', openConversationId: 'cid_a' }],
      channel: { openConversationId: 'cid_custom_synthetic_only', broadcastAll: false, recipients: [] },
      templates: buildTemplatesPayload(GROUP_KEYS),
    });
    await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '刷新' && !n.disabled)[0]);
    await waitFor(() => getGroupPanel().textContent.includes('目标群：当前配置群'), 'loaded synthetic custom destination');
    await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0]);
    const drawerR24 = await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
      'drawer opened for synthetic preset manager check',
    );
    await clickNode(findNodes(drawerR24, (n) => n.tagName === 'BUTTON' && n.textContent === '管理群预设')[0]);
    const presetModalR24 = await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'modal' && n.getAttribute('data-title') === '管理群预设')[0],
      'preset modal opened for synthetic check',
    );
    assert.equal(presetModalR24.textContent.includes('当前配置群'), false, 'preset manager must not list synthetic 当前配置群 for deletion');
    assert.ok(presetModalR24.textContent.includes('群A'), 'preset manager must still list real persisted presets');
    await clickNode(findNodes(presetModalR24, (n) => n.tagName === 'BUTTON' && n.textContent === '关闭')[0]);
    await clickNode(findNodes(drawerR24, (n) => n.tagName === 'BUTTON' && n.textContent === '关闭')[0]);

    //     b) 选择「清除目标群」并在抽屉恢复 GET 未完成前关闭抽屉：
    //        恢复完成时必须丢弃已取消的 __clear__，后续仅修改 titleKey 保存不得附带 openConversationId: null
    await saveGroupCardSettings(groupDb, {
      enabled: true,
      channelPresets: [{ name: '群A', openConversationId: 'cid_a' }],
      channel: { openConversationId: 'cid_a', broadcastAll: false, recipients: [] },
      templates: buildTemplatesPayload(GROUP_KEYS),
    });
    await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '刷新' && !n.disabled)[0]);
    await waitFor(() => getGroupPanel().textContent.includes('目标群：群A'), 'loaded 群A for cancelled clear recovery test');
    await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0]);
    const drawerR24b = await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
      'drawer opened for cancelled clear recovery test',
    );
    // 先选清除目标群并制造一次加载失败暴露抽屉内「重新加载」按钮，再发起挂起的重新加载并在完成前关闭抽屉
    await React.act(async () => {
      clicks.get(findNodes(drawerR24b, (n) => n.getAttribute('data-testid') === 'select')[0].getAttribute('data-change-id'))('__clear__');
    });
    dropBeforeNextGroupPost = true;
    failNextGroupGet = true;
    await clickNode(findNodes(drawerR24b, (n) => n.tagName === 'BUTTON' && n.textContent === '保存配置')[0]);
    const inDrawerReloadBtn = await waitFor(
      () => findNodes(drawerR24b, (n) => n.tagName === 'BUTTON' && n.textContent === '重新加载')[0],
      'in-drawer reload button visible after failed recovery GET',
    );
    const deferredCancelClearGet = createDeferred();
    deferredNextGroupGet = deferredCancelClearGet;
    let reloadPromise;
    await React.act(async () => {
      reloadPromise = clicks.get(inDrawerReloadBtn.getAttribute('data-click-id'))();
    });
    // 恢复 GET 挂起时点击「关闭」取消抽屉
    await clickNode(findNodes(drawerR24b, (n) => n.tagName === 'BUTTON' && n.textContent === '关闭')[0]);
    await React.act(async () => {
      deferredCancelClearGet.resolve();
      await reloadPromise;
    });
    await waitFor(
      () => getGroupPanel().textContent.includes('目标群：群A') && !findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '保存')[0].disabled,
      'authoritative target 群A restored after cancelled clear recovery GET',
    );
    // 重新打开抽屉仅修改 titleKey 保存：不得带出已取消的 openConversationId: null
    await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0]);
    const drawerR24c = await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
      'drawer reopened for metadata-only save after cancelled clear',
    );
    const titleKeyR24 = findNodes(
      findNodes(drawerR24c, (n) => n.getAttribute('data-form-item') === 'channel.titleKey')[0],
      (n) => n.tagName === 'INPUT',
    )[0];
    await React.act(async () => {
      clicks.get(titleKeyR24.getAttribute('data-change-id'))({ target: { value: 'meta_only_after_cancel_clear' } });
    });
    const payloadsBeforeMetaOnly = savedPayloads.length;
    await clickNode(findNodes(drawerR24c, (n) => n.tagName === 'BUTTON' && n.textContent === '保存配置')[0]);
    await waitFor(() => savedPayloads.length === payloadsBeforeMetaOnly + 1, 'metadata-only save posted');
    assert.deepEqual(
      savedPayloads[payloadsBeforeMetaOnly].body.channel,
      { titleKey: 'meta_only_after_cancel_clear' },
      'metadata-only save after cancelled clear must not include openConversationId',
    );
    assert.equal((await getGroupCardSettings(groupDb)).channel.openConversationId, 'cid_a', 'active destination 群A must stay intact');

    // 19) 本轮 2 项恢复确认回归：
    //     a) 环境变量默认群存在时：清除覆盖后遭遇传输中断（服务端已落库但响应丢失）以及首次恢复 GET 失败后手动重试，
    //        恢复成功后均必须确认清除已生效、切回环境变量默认群并丢弃 __clear__，后续仅改 titleKey 保存不得再发送 openConversationId: null
    testCfg.dingtalk.groupOpenConversationId = 'cid_env_default';
    groupFallbackOpenConversationId = 'cid_env_default';
    try {
      // a1) 传输中断后首次恢复 GET 直接成功
      await saveGroupCardSettings(groupDb, {
        enabled: true,
        channelPresets: [
          { name: '环境默认群', openConversationId: 'cid_env_default' },
          { name: '群A', openConversationId: 'cid_a' },
        ],
        channel: { openConversationId: 'cid_custom_drop', broadcastAll: false, recipients: [] },
        templates: buildTemplatesPayload(GROUP_KEYS),
      });
      await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '刷新' && !n.disabled)[0]);
      await waitFor(() => getGroupPanel().textContent.includes('目标群：当前配置群'), 'loaded override for transport-drop clear test');
      await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0]);
      const drawerR25a = await waitFor(
        () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
        'drawer opened for transport-drop clear test',
      );
      await React.act(async () => {
        clicks.get(findNodes(drawerR25a, (n) => n.getAttribute('data-testid') === 'select')[0].getAttribute('data-change-id'))('__clear__');
      });
      dropAfterNextGroupPost = true;
      await clickNode(findNodes(drawerR25a, (n) => n.tagName === 'BUTTON' && n.textContent === '保存配置')[0]);
      await waitFor(
        () => getGroupPanel().textContent.includes('目标群：环境默认群')
          && findNodes(drawerR25a, (n) => n.getAttribute('data-testid') === 'select')[0].getAttribute('data-value') === 'cid_env_default',
        'transport-drop clear recovery must confirm via channelInherited and discard __clear__',
      );
      const titleKeyR25a = findNodes(
        findNodes(drawerR25a, (n) => n.getAttribute('data-form-item') === 'channel.titleKey')[0],
        (n) => n.tagName === 'INPUT',
      )[0];
      await React.act(async () => {
        clicks.get(titleKeyR25a.getAttribute('data-change-id'))({ target: { value: 'meta_after_drop_clear' } });
      });
      const payloadsBeforeMetaAfterDrop = savedPayloads.length;
      await clickNode(findNodes(drawerR25a, (n) => n.tagName === 'BUTTON' && n.textContent === '保存配置')[0]);
      await waitFor(() => savedPayloads.length === payloadsBeforeMetaAfterDrop + 1, 'metadata save after transport-drop clear posted');
      assert.deepEqual(
        savedPayloads[payloadsBeforeMetaAfterDrop].body.channel,
        { titleKey: 'meta_after_drop_clear' },
        'subsequent metadata save must not re-send openConversationId: null after transport-drop clear recovery',
      );

      // a2) 清除覆盖遭遇传输中断且首次恢复 GET 失败，手动点击抽屉内「重新加载」恢复成功
      await saveGroupCardSettings(groupDb, {
        enabled: true,
        channelPresets: [
          { name: '环境默认群', openConversationId: 'cid_env_default' },
          { name: '群A', openConversationId: 'cid_a' },
        ],
        channel: { openConversationId: 'cid_custom_retry', broadcastAll: false, recipients: [] },
        templates: buildTemplatesPayload(GROUP_KEYS),
      });
      await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '刷新' && !n.disabled)[0]);
      await waitFor(() => getGroupPanel().textContent.includes('目标群：当前配置群'), 'loaded override for manual-retry clear test');
      await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0]);
      const drawerR25b = await waitFor(
        () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
        'drawer opened for manual-retry clear test',
      );
      await React.act(async () => {
        clicks.get(findNodes(drawerR25b, (n) => n.getAttribute('data-testid') === 'select')[0].getAttribute('data-change-id'))('__clear__');
      });
      dropAfterNextGroupPost = true;
      failNextGroupGet = true;
      await clickNode(findNodes(drawerR25b, (n) => n.tagName === 'BUTTON' && n.textContent === '保存配置')[0]);
      const manualRetryClearBtn = await waitFor(
        () => findNodes(drawerR25b, (n) => n.tagName === 'BUTTON' && n.textContent === '重新加载')[0],
        'in-drawer retry button visible after failed clear recovery GET',
      );
      await clickNode(manualRetryClearBtn);
      await waitFor(
        () => getGroupPanel().textContent.includes('目标群：环境默认群')
          && findNodes(drawerR25b, (n) => n.getAttribute('data-testid') === 'select')[0].getAttribute('data-value') === 'cid_env_default',
        'manual retry recovery must confirm committed clear and discard __clear__',
      );
      await clickNode(findNodes(drawerR25b, (n) => n.tagName === 'BUTTON' && n.textContent === '关闭')[0]);

      // a3) 同一次保存同时清除目标群并修改 titleKey，响应丢失且另一位管理员在恢复 GET 前改了 titleKey：
      //     必须独立确认目标群清除已生效（丢弃 __clear__、展示环境默认群）同时保留本地 titleKey 草稿，
      //     随后重提仅发送 titleKey，不得再带出 openConversationId: null 误删新建立的显式覆盖
      await saveGroupCardSettings(groupDb, {
        enabled: true,
        channelPresets: [
          { name: '环境默认群', openConversationId: 'cid_env_default' },
          { name: '群A', openConversationId: 'cid_a' },
        ],
        channel: { openConversationId: 'cid_custom_partial', broadcastAll: false, recipients: [], titleKey: 'init_key' },
        templates: buildTemplatesPayload(GROUP_KEYS),
      });
      await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '刷新' && !n.disabled)[0]);
      await waitFor(() => getGroupPanel().textContent.includes('目标群：当前配置群'), 'loaded override for partial-clear recovery test');
      await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0]);
      const drawerR26 = await waitFor(
        () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
        'drawer opened for partial-clear recovery test',
      );
      await React.act(async () => {
        clicks.get(findNodes(drawerR26, (n) => n.getAttribute('data-testid') === 'select')[0].getAttribute('data-change-id'))('__clear__');
      });
      const titleKeyR26 = findNodes(
        findNodes(drawerR26, (n) => n.getAttribute('data-form-item') === 'channel.titleKey')[0],
        (n) => n.tagName === 'INPUT',
      )[0];
      await React.act(async () => {
        clicks.get(titleKeyR26.getAttribute('data-change-id'))({ target: { value: 'local_title_key_r26' } });
      });
      dropAfterNextGroupPost = true;
      const deferredR26Get = createDeferred();
      deferredNextGroupGet = deferredR26Get;
      let r26SavePromise;
      await React.act(async () => {
        r26SavePromise = clicks.get(findNodes(drawerR26, (n) => n.tagName === 'BUTTON' && n.textContent === '保存配置')[0].getAttribute('data-click-id'))();
      });
      // 服务端已提交 clear + local_title_key_r26，等待恢复 GET 真正开始消费 deferredNextGroupGet 并验证已落库，
      // 再模拟另一位管理员在恢复 GET 返回前将 titleKey 改为 concurrent_title_key_r26
      await waitFor(
        () => deferredNextGroupGet === null,
        'recovery GET started and consumed deferredNextGroupGet',
      );
      const midRecoveryDb = await getGroupCardSettings(groupDb);
      assert.equal(midRecoveryDb.channel.openConversationId, null, 'original clear must already be committed before concurrent update');
      assert.equal(midRecoveryDb.channel.titleKey, 'local_title_key_r26', 'original titleKey must already be committed before concurrent update');
      await saveGroupCardSettings(groupDb, { mode: 'channel', channel: { titleKey: 'concurrent_title_key_r26' } });
      await React.act(async () => {
        deferredR26Get.resolve();
        await r26SavePromise;
      });
      await waitFor(
        () => getGroupPanel().textContent.includes('目标群：环境默认群')
          && findNodes(drawerR26, (n) => n.getAttribute('data-testid') === 'select')[0].getAttribute('data-value') === 'cid_env_default',
        'partial recovery must confirm destination clear independently of concurrent titleKey edit',
      );
      const titleKeyRetainedR26 = findNodes(
        findNodes(drawerR26, (n) => n.getAttribute('data-form-item') === 'channel.titleKey')[0],
        (n) => n.tagName === 'INPUT',
      )[0];
      assert.equal(titleKeyRetainedR26.value, 'concurrent_title_key_r26', 'recovery must sync drawer cleanly to authoritative server channel');
      // 此时另一位管理员重新写入显式覆盖 cid_env_default，本地仅编辑 titleKey 保存不得发送 openConversationId: null 清除该显式覆盖
      await saveGroupCardSettings(groupDb, { mode: 'channel', channel: { openConversationId: 'cid_env_default' } });
      await React.act(async () => {
        clicks.get(titleKeyRetainedR26.getAttribute('data-change-id'))({ target: { value: 'local_title_key_r26' } });
      });
      const payloadsBeforeR26Resubmit = savedPayloads.length;
      await clickNode(findNodes(drawerR26, (n) => n.tagName === 'BUTTON' && n.textContent === '保存配置')[0]);
      await waitFor(() => savedPayloads.length === payloadsBeforeR26Resubmit + 1, 'metadata resubmit after partial clear recovery posted');
      assert.deepEqual(
        savedPayloads[payloadsBeforeR26Resubmit].body.channel,
        { titleKey: 'local_title_key_r26' },
        'resubmitting metadata after clear recovery must not include openConversationId',
      );
      assert.equal((await getGroupCardSettings(groupDb)).channel.openConversationId, 'cid_env_default', 'new explicit override must remain intact');

      // a4) 当目标群来自环境变量继承（DB openConversationId=null）时：
      //     1) 仅修改 titleKey 保存不得隐式把继承目标钉死到 DB（DB 仍保持 null）
      //     2) 同值重选当前继承预设（仅触发 onSelect，不触发 onChange）：必须提交 openConversationId、selectedPresetId 与 expectedAudience 并钉死到 DB
      await saveGroupCardSettings(groupDb, {
        enabled: true,
        channelPresets: [
          { name: '环境默认群', openConversationId: 'cid_env_default' },
          { name: '群A', openConversationId: 'cid_a' },
        ],
        channel: { openConversationId: null, broadcastAll: false, recipients: [], titleKey: 'env_init' },
        templates: buildTemplatesPayload(GROUP_KEYS),
      });
      await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '刷新' && !n.disabled)[0]);
      await waitFor(() => getGroupPanel().textContent.includes('目标群：环境默认群'), 'loaded env-inherited target for pin test');
      await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0]);
      const drawerR27a = await waitFor(
        () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
        'drawer opened for metadata-only save on inherited target',
      );
      const titleKeyR27a = findNodes(
        findNodes(drawerR27a, (n) => n.getAttribute('data-form-item') === 'channel.titleKey')[0],
        (n) => n.tagName === 'INPUT',
      )[0];
      await React.act(async () => {
        clicks.get(titleKeyR27a.getAttribute('data-change-id'))({ target: { value: 'env_meta_only' } });
      });
      const payloadsBeforeEnvMetaOnly = savedPayloads.length;
      await clickNode(findNodes(drawerR27a, (n) => n.tagName === 'BUTTON' && n.textContent === '保存配置')[0]);
      await waitFor(() => savedPayloads.length === payloadsBeforeEnvMetaOnly + 1, 'metadata-only save on inherited target posted');
      assert.deepEqual(savedPayloads[payloadsBeforeEnvMetaOnly].body.channel, { titleKey: 'env_meta_only' }, 'metadata-only save must not implicitly pin inherited target');
      assert.equal((await getGroupCardSettings(groupDb)).channel.openConversationId, null, 'DB override must remain null after metadata-only save');

      // 使用 onSelect 同值重选已选中的 cid_env_default（模拟真实 AntD Select 点击当前选中项不触发 onChange）
      await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0]);
      const drawerR27b = await waitFor(
        () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
        'drawer opened for explicit same-value reselection pin of inherited preset',
      );
      const selectR27b = findNodes(drawerR27b, (n) => n.getAttribute('data-testid') === 'select')[0];
      assert.equal(selectR27b.getAttribute('data-value'), 'cid_env_default', 'inherited preset is already selected');
      await React.act(async () => {
        clicks.get(selectR27b.getAttribute('data-select-id'))('cid_env_default');
      });
      const payloadsBeforeExplicitPin = savedPayloads.length;
      await clickNode(findNodes(drawerR27b, (n) => n.tagName === 'BUTTON' && n.textContent === '保存配置')[0]);
      await waitFor(
        () => savedPayloads.length === payloadsBeforeExplicitPin + 1
          && findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true').length === 0,
        'explicit same-value reselection pin of inherited preset saved',
      );
      assert.deepEqual(savedPayloads[payloadsBeforeExplicitPin].body.channel, { openConversationId: 'cid_env_default' }, 'reselecting inherited preset via onSelect must submit openConversationId');
      assert.equal(savedPayloads[payloadsBeforeExplicitPin].body.selectedPresetId, 'cid_env_default', 'persisted inherited preset must include selectedPresetId');
      assert.deepEqual(
        savedPayloads[payloadsBeforeExplicitPin].body.expectedAudience,
        { openConversationId: 'cid_env_default', openConversationIdInherited: true, broadcastAll: false, recipients: [] },
        'explicit pin must include expectedAudience',
      );
      assert.equal((await getGroupCardSettings(groupDb)).channel.openConversationId, 'cid_env_default', 'explicit pin must persist override into DB');

      // a5) 环境变量继承目标不在持久化预设列表（以合成项「当前配置群」展示）：
      //     同值重选该合成项并保存，不得携带 selectedPresetId（避免服务端 409），应正常提交 openConversationId 与 expectedAudience 并持久化到 DB
      await saveGroupCardSettings(groupDb, {
        enabled: true,
        channelPresets: [{ name: '群A', openConversationId: 'cid_a' }],
        channel: { openConversationId: null, broadcastAll: false, recipients: [] },
        templates: buildTemplatesPayload(GROUP_KEYS),
      });
      await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '刷新' && !n.disabled)[0]);
      await waitFor(() => getGroupPanel().textContent.includes('目标群：当前配置群'), 'loaded synthetic env-inherited target');
      await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0]);
      const drawerR28a = await waitFor(
        () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
        'drawer opened for synthetic inherited pin test',
      );
      await React.act(async () => {
        clicks.get(findNodes(drawerR28a, (n) => n.getAttribute('data-testid') === 'select')[0].getAttribute('data-select-id'))('cid_env_default');
      });
      const payloadsBeforeSyntheticPin = savedPayloads.length;
      await clickNode(findNodes(drawerR28a, (n) => n.tagName === 'BUTTON' && n.textContent === '保存配置')[0]);
      await waitFor(
        () => savedPayloads.length === payloadsBeforeSyntheticPin + 1
          && findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true').length === 0,
        'explicit pin of synthetic inherited target saved without 409',
      );
      assert.deepEqual(savedPayloads[payloadsBeforeSyntheticPin].body.channel, { openConversationId: 'cid_env_default' });
      assert.equal(savedPayloads[payloadsBeforeSyntheticPin].body.selectedPresetId, undefined, 'synthetic target must not be sent as selectedPresetId');
      assert.equal((await getGroupCardSettings(groupDb)).channel.openConversationId, 'cid_env_default', 'synthetic inherited target must persist override into DB');

      // a6) 命名预设与环境变量继承目标相同，钉钉直选激活未落库且返回不完整 {}：不得误报成功，必须告警并同步权威状态
      await saveGroupCardSettings(groupDb, {
        enabled: true,
        channelPresets: [
          { name: '环境默认群', openConversationId: 'cid_env_default' },
          { name: '群A', openConversationId: 'cid_a' },
        ],
        channel: { openConversationId: null, broadcastAll: false, recipients: [] },
        templates: buildTemplatesPayload(GROUP_KEYS),
      });
      await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '刷新' && !n.disabled)[0]);
      await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0]);
      const drawerR28b = await waitFor(
        () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
        'drawer opened for uncommitted inherited named preset activation test',
      );
      dingtalkChatQueue.push({ openConversationId: 'cid_env_default', title: '环境默认群', chatType: 'group' });
      skipCommitNextPresetPost = true;
      customNextPresetPostData = {};
      const msgsBeforeUncommittedInheritedPick = globalThis.__MSG_TEST__.messages.length;
      const confirmsBeforeUncommittedInheritedPick = globalThis.__MSG_TEST__.confirms.length;
      let uncommittedInheritedPickPromise;
      await React.act(async () => {
        uncommittedInheritedPickPromise = clicks.get(findNodes(drawerR28b, (n) => n.tagName === 'BUTTON' && n.textContent === '从钉钉选择群聊')[0].getAttribute('data-click-id'))();
      });
      await React.act(async () => {
        globalThis.__MSG_TEST__.confirms[confirmsBeforeUncommittedInheritedPick].onOk();
        await uncommittedInheritedPickPromise;
      });
      const newMsgsInheritedPick = globalThis.__MSG_TEST__.messages.slice(msgsBeforeUncommittedInheritedPick);
      assert.equal(newMsgsInheritedPick.some((m) => m.type === 'success' && m.text.includes('已保存群预设')), false, 'must not report activation success on incomplete response for inherited preset');
      assert.ok(newMsgsInheritedPick.some((m) => m.type === 'warning' && m.text.includes('未能确认群预设')), 'must warn on incomplete response for inherited preset');
      await clickNode(findNodes(drawerR28b, (n) => n.tagName === 'BUTTON' && n.textContent === '关闭')[0]);
    } finally {
      testCfg.dingtalk.groupOpenConversationId = '';
      groupFallbackOpenConversationId = '';
    }

    //     b) 选择已生效的合成目标群另存为命名预设，但 POST 未落库且返回不完整 {}：
    //        恢复 GET 虽然生效 ID 相同，但 channelPresets 中无该预设，不得误报「已保存群预设」，必须告警
    await saveGroupCardSettings(groupDb, {
      enabled: true,
      channelPresets: [{ name: '群A', openConversationId: 'cid_a' }],
      channel: { openConversationId: 'cid_active_synthetic', broadcastAll: false, recipients: [] },
      templates: buildTemplatesPayload(GROUP_KEYS),
    });
    await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '刷新' && !n.disabled)[0]);
    await waitFor(() => getGroupPanel().textContent.includes('目标群：当前配置群'), 'loaded active synthetic destination for preset persistence test');
    await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0]);
    const drawerR25c = await waitFor(
      () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
      'drawer opened for uncommitted synthetic preset upsert test',
    );
    dingtalkChatQueue.push({ openConversationId: 'cid_active_synthetic', title: '正式命名群', chatType: 'group' });
    skipCommitNextPresetPost = true;
    customNextPresetPostData = {};
    const msgsBeforeSyntheticUncommitted = globalThis.__MSG_TEST__.messages.length;
    const confirmsBeforeSyntheticUncommitted = globalThis.__MSG_TEST__.confirms.length;
    let syntheticUncommittedPromise;
    await React.act(async () => {
      syntheticUncommittedPromise = clicks.get(findNodes(drawerR25c, (n) => n.tagName === 'BUTTON' && n.textContent === '从钉钉选择群聊')[0].getAttribute('data-click-id'))();
    });
    const confirmSyntheticUncommitted = await waitFor(
      () => globalThis.__MSG_TEST__.confirms[confirmsBeforeSyntheticUncommitted],
      'confirm opened for synthetic preset upsert',
    );
    await React.act(async () => {
      confirmSyntheticUncommitted.onOk();
      await syntheticUncommittedPromise;
    });
    const newMsgsSynthetic = globalThis.__MSG_TEST__.messages.slice(msgsBeforeSyntheticUncommitted);
    assert.equal(
      newMsgsSynthetic.some((m) => m.type === 'success' && m.text.includes('已保存群预设')),
      false,
      'must not report preset saved when uncommitted POST leaves channelPresets without the submitted preset',
    );
    assert.ok(
      newMsgsSynthetic.some((m) => m.type === 'warning' && m.text.includes('未能确认群预设')),
      'must warn when preset persistence cannot be confirmed against authoritative channelPresets',
    );
    await clickNode(findNodes(drawerR25c, (n) => n.tagName === 'BUTTON' && n.textContent === '关闭')[0]);

    // 20) 本轮 2 项补充回归：
    //     a) 声明 supportedModes 含 channel 但缺失 channelInherited.openConversationId 的响应必须视为不完整并锁编辑，
    //        旧服务端（无 supportedModes）仍允许只读加载
    testCfg.dingtalk.groupOpenConversationId = 'cid_env_default';
    groupFallbackOpenConversationId = 'cid_env_default';
    try {
      await saveGroupCardSettings(groupDb, {
        enabled: true,
        channelPresets: [
          { name: '环境默认群', openConversationId: 'cid_env_default' },
          { name: '备用群B', openConversationId: 'cid_b' },
        ],
        channel: { openConversationId: null, broadcastAll: false, recipients: [] },
        templates: buildTemplatesPayload(GROUP_KEYS),
      });
      // 先编辑一条模板草稿，随后刷新返回缺失 channelInherited 的不完整响应：
      // 必须立即清空可写基线并禁用编辑、保存、恢复默认与发送测试；点击重新加载恢复后草稿仍保留
      const manualTitleR30 = findNodes(
        findNodes(getGroupPanel(), (n) => n.getAttribute('data-form-item') === 'templates.manual.title')[0],
        (n) => n.tagName === 'INPUT',
      )[0];
      await React.act(async () => {
        clicks.get(manualTitleR30.getAttribute('data-change-id'))({ target: { value: '不完整刷新期间保留的模板草稿' } });
      });
      const missingInheritedSnap = { ...toFrontendGroupCard(await getGroupCardSettings(groupDb)) };
      delete missingInheritedSnap.channelInherited;
      customNextGroupGetData = missingInheritedSnap;
      await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '刷新' && !n.disabled)[0]);
      await waitFor(
        () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'alert' && n.textContent.includes('配置响应不完整'))[0],
        'group settings advertising channel mode without channelInherited.openConversationId must be rejected as incomplete',
      );
      assert.equal(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '保存')[0].disabled, true, 'save must be disabled after incomplete refresh');
      assert.equal(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '恢复默认')[0].disabled, true, 'reset must be disabled after incomplete refresh');
      assert.equal(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '发送测试')[0].disabled, true, 'test button must be disabled after incomplete refresh');
      assert.equal(
        findNodes(findNodes(getGroupPanel(), (n) => n.getAttribute('data-form-item') === 'templates.manual.title')[0], (n) => n.tagName === 'INPUT')[0].disabled,
        true,
        'template input must be disabled after incomplete refresh',
      );
      // 恢复正常加载后，模板草稿保留且编辑解锁
      await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '重新加载')[0]);
      await waitFor(
        () => getGroupPanel().textContent.includes('目标群：环境默认群')
          && !findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '保存')[0].disabled,
        'recovered after missing channelInherited',
      );
      assert.equal(
        findNodes(findNodes(getGroupPanel(), (n) => n.getAttribute('data-form-item') === 'templates.manual.title')[0], (n) => n.tagName === 'INPUT')[0].value,
        '不完整刷新期间保留的模板草稿',
        'template draft must survive incomplete refresh and recovery',
      );

      const emptyPresetsWithoutMarker = {
        ...toFrontendGroupCard(await getGroupCardSettings(groupDb)),
        channelPresets: [],
      };
      delete emptyPresetsWithoutMarker.channelPresetsEmpty;
      customNextGroupGetData = emptyPresetsWithoutMarker;
      await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '刷新' && !n.disabled)[0]);
      await waitFor(
        () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'alert' && n.textContent.includes('配置响应不完整'))[0],
        'empty channelPresets without boolean channelPresetsEmpty must be rejected as incomplete',
      );
      assert.equal(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '保存')[0].disabled, true, 'save must stay disabled after empty preset marker is missing');
      await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '重新加载')[0]);
      await waitFor(
        () => getGroupPanel().textContent.includes('目标群：环境默认群')
          && !findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '保存')[0].disabled,
        'recovered after missing empty-preset marker',
      );

      // b) 并发钉死冲突保护：管理员 A 加载继承目标 cid_env_default，管理员 B 并发显式钉死同一 cid_env_default，
      //    管理员 A 执行「清除目标群」必须因 openConversationIdInherited 不一致被 409 拒绝，不得静默移除新钉死覆盖
      await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0]);
      const drawerR30PinConflict = await waitFor(
        () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
        'drawer opened for inherited-vs-pinned clear conflict test',
      );
      await React.act(async () => {
        clicks.get(findNodes(drawerR30PinConflict, (n) => n.getAttribute('data-testid') === 'select')[0].getAttribute('data-select-id'))('__clear__');
      });
      // 另一位管理员并发显式钉死 cid_env_default（有效 ID 相同，但 DB 由 null 变为显式覆盖）
      await saveGroupCardSettings(groupDb, { mode: 'channel', channel: { openConversationId: 'cid_env_default' } });
      const payloadsBeforePinConflictClear = savedPayloads.length;
      const msgsBeforePinConflictClear = globalThis.__MSG_TEST__.messages.length;
      await clickNode(findNodes(drawerR30PinConflict, (n) => n.tagName === 'BUTTON' && n.textContent === '保存配置')[0]);
      await waitFor(
        () => savedPayloads.length === payloadsBeforePinConflictClear + 1
          && globalThis.__MSG_TEST__.messages.slice(msgsBeforePinConflictClear).some((m) => m.type === 'error' && m.text.includes('已被其他管理员修改')),
        'clearing inherited target after concurrent explicit pin of same ID must be rejected with 409',
      );
      assert.equal(
        savedPayloads[payloadsBeforePinConflictClear].body.expectedAudience.openConversationIdInherited,
        true,
        'stale clear request must carry openConversationIdInherited: true',
      );
      assert.equal(
        (await getGroupCardSettings(groupDb)).channel.openConversationId,
        'cid_env_default',
        '409 conflict must preserve the concurrent explicit pin in DB',
      );
      await clickNode(findNodes(drawerR30PinConflict, (n) => n.tagName === 'BUTTON' && n.textContent === '关闭')[0]);

      // c) 删除非当前生效预设（备用群B）时若抽屉存在未保存草稿，确认框必须明示未保存修改将被丢弃
      await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '群发送配置' && !n.disabled)[0]);
      const drawerR29 = await waitFor(
        () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true')[0],
        'drawer opened for inactive preset discard warning check',
      );
      const titleKeyR29 = findNodes(
        findNodes(drawerR29, (n) => n.getAttribute('data-form-item') === 'channel.titleKey')[0],
        (n) => n.tagName === 'INPUT',
      )[0];
      await React.act(async () => {
        clicks.get(titleKeyR29.getAttribute('data-change-id'))({ target: { value: 'unsaved_advanced_mapping' } });
      });
      await clickNode(findNodes(drawerR29, (n) => n.tagName === 'BUTTON' && n.textContent === '管理群预设')[0]);
      const presetModalR29 = await waitFor(
        () => findNodes(container, (n) => n.getAttribute('data-testid') === 'modal' && n.getAttribute('data-title') === '管理群预设')[0],
        'preset modal opened for inactive preset discard warning check',
      );
      const confirmsBeforeInactiveDel = globalThis.__MSG_TEST__.confirms.length;
      let inactiveDelPromise;
      await React.act(async () => {
        inactiveDelPromise = clicks.get(findNodes(presetModalR29, (n) => n.tagName === 'BUTTON' && n.textContent === '删除')[1].getAttribute('data-click-id'))();
      });
      const confirmInactiveDel = globalThis.__MSG_TEST__.confirms[confirmsBeforeInactiveDel];
      assert.ok(
        String(confirmInactiveDel.content).includes('将被丢弃') && String(confirmInactiveDel.content).includes('同步为服务端最新配置'),
        'inactive preset delete confirmation must warn that unsaved drawer edits will be discarded on sync',
      );
      await React.act(async () => {
        confirmInactiveDel.onOk();
        await inactiveDelPromise;
      });
      const titleKeyAfterInactiveDel = findNodes(
        findNodes(drawerR29, (n) => n.getAttribute('data-form-item') === 'channel.titleKey')[0],
        (n) => n.tagName === 'INPUT',
      )[0];
      assert.equal(titleKeyAfterInactiveDel.value, '', 'confirmed inactive preset delete syncs drawer to authoritative server config');
      await clickNode(findNodes(presetModalR29, (n) => n.tagName === 'BUTTON' && n.textContent === '关闭')[0]);
      await clickNode(findNodes(drawerR29, (n) => n.tagName === 'BUTTON' && n.textContent === '关闭')[0]);

      // d) 缺失高级通道字段（如 cardTemplateId）的响应必须视为不完整并锁定编辑
      const missingCardTemplateSnap = {
        ...toFrontendGroupCard(await getGroupCardSettings(groupDb)),
        channel: { ...toFrontendGroupCard(await getGroupCardSettings(groupDb)).channel },
      };
      delete missingCardTemplateSnap.channel.cardTemplateId;
      customNextGroupGetData = missingCardTemplateSnap;
      await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '刷新' && !n.disabled)[0]);
      await waitFor(
        () => findNodes(getGroupPanel(), (n) => n.getAttribute('data-testid') === 'alert' && n.textContent.includes('配置响应不完整'))[0],
        'group response missing advanced channel field cardTemplateId must be rejected as incomplete',
      );
      assert.equal(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '保存')[0].disabled, true);
      await clickNode(findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '重新加载')[0]);
      await waitFor(() => !findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '保存')[0].disabled, 'reloaded after missing cardTemplateId');

      // e) 切换模板时自动清空旧选区 activeField：在模板 A 标题选中文字 -> 切到模板 B -> 切回模板 A -> 点击变量胶囊，
      //    不得替换模板 A 标题文字，应追加到正文
      const manualNavBtnR31 = findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent.includes('手动群通知'))[0];
      const mallOpenNavBtnR31 = findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent.includes('商城开启'))[0];
      await clickNativeButton(manualNavBtnR31);
      const manualTitleR31 = findNodes(
        findNodes(getGroupPanel(), (n) => n.getAttribute('data-form-item') === 'templates.manual.title')[0],
        (n) => n.tagName === 'INPUT',
      )[0];
      const titleBeforeSwitchR31 = manualTitleR31.value;
      const manualContentR31Before = findNodes(
        findNodes(getGroupPanel(), (n) => n.getAttribute('data-form-item') === 'templates.manual.content')[0],
        (n) => n.tagName === 'TEXTAREA',
      )[0].value;
      await React.act(async () => {
        clicks.get(manualTitleR31.getAttribute('data-select-id'))({ target: { selectionStart: 0, selectionEnd: 4 } });
      });
      await clickNativeButton(mallOpenNavBtnR31);
      await clickNativeButton(manualNavBtnR31);
      const manualVarPillR31 = findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent.includes('{{title}}'))[0];
      await clickNativeButton(manualVarPillR31);
      const manualTitleR31After = findNodes(
        findNodes(getGroupPanel(), (n) => n.getAttribute('data-form-item') === 'templates.manual.title')[0],
        (n) => n.tagName === 'INPUT',
      )[0];
      const manualContentR31After = findNodes(
        findNodes(getGroupPanel(), (n) => n.getAttribute('data-form-item') === 'templates.manual.content')[0],
        (n) => n.tagName === 'TEXTAREA',
      )[0];
      assert.equal(manualTitleR31After.value, titleBeforeSwitchR31, 'switching templates away and back must clear stale title selection');
      assert.equal(manualContentR31After.value, `${manualContentR31Before}{{title}}`, 'variable pill after template switch must append to body');
    } finally {
      testCfg.dingtalk.groupOpenConversationId = '';
      groupFallbackOpenConversationId = '';
    }
  } finally {
    try {
      await React.act(async () => {
        root.unmount();
      });
    } catch {}
    await vite.close();
    fs.rmSync(cacheDir, { recursive: true, force: true });
    delete globalThis.__MSG_TEST__;
    dom.restore();
  }
});

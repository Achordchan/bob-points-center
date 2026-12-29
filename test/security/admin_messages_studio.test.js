import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { createServer } from 'vite';
import reactPlugin from '@vitejs/plugin-react';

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
                  opts.success?.(res);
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
                error: () => {},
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
          export const Collapse = ({ items = [] }) => React.createElement('div', null, items.map((it) => React.createElement('div', { key: it.key }, it.label, it.children)));
          export const Divider = () => React.createElement('hr');
          export const Drawer = ({ open, title, footer, children, forceRender }) => {
            if (!open && !forceRender) return null;
            return React.createElement('div', { 'data-testid': 'drawer', 'data-open': String(Boolean(open)), 'data-title': title || '' }, children, open ? footer : null);
          };
          export const Input = ({ value, onChange, disabled, readOnly }) => {
            const changeId = globalThis.__MSG_TEST__.registerClick(onChange);
            return React.createElement('input', { value: value ?? '', disabled: Boolean(disabled), readOnly: Boolean(readOnly), 'data-change-id': String(changeId), onChange: (e) => onChange?.(e) });
          };
          Input.TextArea = ({ value, onChange, disabled, readOnly }) => {
            const changeId = globalThis.__MSG_TEST__.registerClick(onChange);
            return React.createElement('textarea', { value: value ?? '', disabled: Boolean(disabled), readOnly: Boolean(readOnly), 'data-change-id': String(changeId), onChange: (e) => onChange?.(e) });
          };
          export const Modal = ({ open, title, onCancel, onOk, footer, children }) => {
            if (!open) return null;
            return React.createElement('div', { 'data-testid': 'modal', 'data-title': title || '' },
              children,
              footer || React.createElement('div', null,
                React.createElement('button', { type: 'button', 'data-click-id': String(globalThis.__MSG_TEST__.registerClick(onCancel)) }, '取消'),
                React.createElement('button', { type: 'button', 'data-click-id': String(globalThis.__MSG_TEST__.registerClick(onOk)) }, '确定')));
          };
          export const Select = ({ value, options = [], onChange, onSearch, disabled }) => {
            const changeId = globalThis.__MSG_TEST__.registerClick(onChange);
            const searchId = globalThis.__MSG_TEST__.registerClick(onSearch);
            return React.createElement('div', {
              'data-testid': 'select',
              'data-value': value ?? '',
              'data-disabled': String(Boolean(disabled)),
              'data-change-id': String(changeId),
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

test('通知模板双栏工作台：未加载锁保存、变量插入与提交、群配置抽屉取消回滚、测试搜索防竞态与 Tab Hash 重置', async () => {
  const dom = installFakeDom();
  const clicks = new Map();
  let clickSeq = 0;

  let notifyLoadMode = 'fail';
  const savedPayloads = [];
  const searchDeferreds = new Map();
  let presetResponseQueue = [];
  let dingtalkChatQueue = [];

  globalThis.__MSG_TEST__ = {
    messages: [],
    confirms: [],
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
        return {
          data: {
            enabled: true,
            templates: buildTemplatesPayload(NOTIFY_KEYS),
          },
        };
      }
      if (url === '/admin/settings/notify' && opts.method === 'POST') {
        savedPayloads.push({ path: url, body: opts.body });
        return { ok: true, data: opts.body };
      }
      if (url === '/admin/settings/group-card' && !opts.method) {
        return {
          data: {
            enabled: true,
            channelPresets: [
              { name: 'BOB大群', openConversationId: 'cid_main' },
              { name: '测试群', openConversationId: 'cid_test' },
            ],
            channel: { openConversationId: 'cid_main', broadcastAll: false },
            templates: buildTemplatesPayload(GROUP_KEYS),
          },
        };
      }
      if (url === '/admin/settings/group-card' && opts.method === 'POST') {
        savedPayloads.push({ path: url, body: opts.body });
        return { ok: true, data: opts.body };
      }
      if (url === '/admin/settings/group-card/preset' && opts.method === 'POST') {
        return { ok: true, data: presetResponseQueue.shift() };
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
    assert.equal(savedPayloads[0].path, '/admin/settings/notify');
    assert.equal(savedPayloads[0].body.templates.grant.title, '标题_grant', 'default variable insertion must not alter title');
    assert.equal(savedPayloads[0].body.templates.grant.content, '正文_grant{{amount}}', 'clicking {{amount}} pill must insert token into grant content');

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
    const saveGroupBtn = findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '保存' && !n.disabled)[0];
    await clickNode(saveGroupBtn);
    await waitFor(() => savedPayloads.length === 2, 'group settings saved');
    assert.equal(savedPayloads[1].body.channel.openConversationId, 'cid_main', 'cancelled drawer edit must not persist on main save');
    assert.equal(savedPayloads[1].body.channel.recipients, undefined, 'cancelled optional recipients field must be removed on drawer cancel');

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
    const saveChannelBtn = findNodes(drawer2, (n) => n.tagName === 'BUTTON' && n.textContent === '保存配置')[0];
    await clickNode(saveChannelBtn);
    await waitFor(() => savedPayloads.length === 3, 'drawer channel config saved independently');
    assert.equal(savedPayloads[2].body.channel.openConversationId, 'cid_test', 'drawer save must persist new target group');
    assert.equal(savedPayloads[2].body.templates.manual.title, '标题_manual', 'drawer save must not publish unsaved template draft');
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
    await clickNode(pickGroupBtn);
    await waitFor(
      () => getGroupPanel().textContent.includes('目标群：新钉钉群'),
      'picked dingtalk group applied',
    );
    // 校验：未编辑字段已同步服务端最新值，本地编辑字段仍保留
    const recipientsAfterPick = findNodes(
      findNodes(drawer3, (n) => n.getAttribute('data-form-item') === 'channel.recipients')[0],
      (n) => n.tagName === 'TEXTAREA',
    )[0];
    const titleKeyAfterPick = findNodes(
      findNodes(drawer3, (n) => n.getAttribute('data-form-item') === 'channel.titleKey')[0],
      (n) => n.tagName === 'INPUT',
    )[0];
    assert.equal(recipientsAfterPick.value, 'u_admin2', 'untouched recipients must adopt newer server channel value after group selection');
    assert.equal(titleKeyAfterPick.value, 'local_title_key', 'locally edited titleKey must be preserved after group selection');
    // 选群后点击「保存配置」，必须保留其他管理员的 broadcastAll/recipients 与本地 titleKey
    const saveChannelBtn3 = findNodes(drawer3, (n) => n.tagName === 'BUTTON' && n.textContent === '保存配置')[0];
    await clickNode(saveChannelBtn3);
    await waitFor(() => savedPayloads.length === 4, 'reconciled drawer channel config saved');
    assert.equal(savedPayloads[3].body.channel.openConversationId, 'cid_picked');
    assert.equal(savedPayloads[3].body.channel.broadcastAll, true, 'must not overwrite newer broadcastAll from server');
    assert.equal(savedPayloads[3].body.channel.recipients, 'u_admin2', 'must not overwrite newer recipients from server');
    assert.equal(savedPayloads[3].body.channel.titleKey, 'local_title_key', 'must keep locally edited titleKey');

    // 再测选群后取消抽屉：应回滚本地 titleKey，同时保留服务端返回的最新 recipients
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
    await clickNode(pickGroupBtn4);
    await waitFor(() => getGroupPanel().textContent.includes('目标群：二号钉钉群'), 'second picked dingtalk group applied');
    // 4) 同时打开群测试弹窗、恢复默认确认弹窗并保留抽屉打开，通过 initialTab 置空切回 notify Tab：
    //    应自动关闭浮层、销毁未决确认弹窗、回滚抽屉草稿，且保留未保存模板草稿与服务端最新未编辑模板/全局开关
    const groupTestBtn = findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '发送测试' && !n.disabled)[0];
    await clickNode(groupTestBtn);
    await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'modal' && n.getAttribute('data-title') === '发送群卡片测试')[0],
      'group test modal opened',
    );
    const groupResetBtn = findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '恢复默认' && !n.disabled)[0];
    await clickNode(groupResetBtn);
    assert.equal(globalThis.__MSG_TEST__.confirms.length, 1, 'reset confirm dialog opened');
    const resetConfirm = globalThis.__MSG_TEST__.confirms[0];
    assert.equal(resetConfirm.destroyed, false);
    await React.act(async () => {
      root.render(React.createElement(Messages, { me, initialTab: '' }));
    });
    await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'tabs' && n.getAttribute('data-active-tab') === 'notify')[0],
      'tab reset to notify when initialTab cleared',
    );
    await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'modal').length === 0
        && findNodes(container, (n) => n.getAttribute('data-testid') === 'drawer' && n.getAttribute('data-open') === 'true').length === 0,
      'group modal and drawer closed when group tab becomes inactive',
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
    let pendingDeletePromise;
    await React.act(async () => {
      pendingDeletePromise = clicks.get(deletePresetBtn.getAttribute('data-click-id'))();
    });
    assert.equal(globalThis.__MSG_TEST__.confirms.length, 2, 'preset delete confirm dialog opened');
    const deleteConfirm = globalThis.__MSG_TEST__.confirms[1];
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
    const saveGroupAfterBack = findNodes(getGroupPanel(), (n) => n.tagName === 'BUTTON' && n.textContent === '保存' && !n.disabled)[0];
    await clickNode(saveGroupAfterBack);
    await waitFor(() => savedPayloads.length === 5, 'group saved after switching back');
    assert.equal(savedPayloads[4].body.enabled, false, 'untouched global enabled must preserve newer server value after group selection');
    assert.equal(savedPayloads[4].body.templates.mall_open.title, '其他管理员更新的开市标题', 'untouched template must preserve newer server value after group selection');
    assert.equal(savedPayloads[4].body.templates.manual.title, '未保存草稿标题', 'locally edited template draft must be submitted');
    assert.equal(savedPayloads[4].body.channel.openConversationId, 'cid_picked_2');
    assert.equal(savedPayloads[4].body.channel.recipients, 'u_admin3', 'rollback after pick must restore latest server recipients');
    assert.equal(savedPayloads[4].body.channel.titleKey, 'local_title_key', 'rollback after pick must discard unconfirmed drawer titleKey edit');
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

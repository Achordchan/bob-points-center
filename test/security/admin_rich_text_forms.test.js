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
    this._innerHTML = '';
    if (this.tagName === 'TEMPLATE') {
      this.content = { querySelectorAll: () => [] };
    }
  }

  get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
  get firstChild() { return this.childNodes[0] || null; }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] || null; }
  get nextSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return this.parentNode.childNodes[idx + 1] || null;
  }

  get innerHTML() { return this._innerHTML; }
  set innerHTML(val) { this._innerHTML = String(val ?? ''); }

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
  }

  getAttribute(name) { return this.attributes.get(name) ?? null; }
  removeAttribute(name) { this.attributes.delete(name); }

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
  const doc = {
    nodeType: 9,
    documentElement: null,
    body: null,
    activeElement: null,
    defaultView: globalThis,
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

  const fakeWindow = {
    document: doc,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true; },
    HTMLElement: FakeNode,
    HTMLIFrameElement: class HTMLIFrameElement extends FakeNode {},
  };
  doc.defaultView = fakeWindow;

  const definedNavigator = typeof globalThis.navigator === 'undefined';
  if (definedNavigator) {
    Object.defineProperty(globalThis, 'navigator', {
      value: { userAgent: 'node' },
      configurable: true,
      writable: true,
    });
  }
  fakeWindow.navigator = globalThis.navigator;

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
      if (definedNavigator) delete globalThis.navigator;
    },
  };
}

function createHarnessPlugin() {
  return {
    name: 'bob-admin-rich-text-test-harness',
    enforce: 'pre',
    resolveId(source) {
      if (source === 'antd') return '\0virtual:antd-harness';
      if (source.endsWith('/RichTextEditor.jsx') || source === './RichTextEditor.jsx') return '\0virtual:mock-rich-text-editor';
      if (source.endsWith('/api.js') || source === '../api.js') return '\0virtual:mock-api';
      if (source.endsWith('/ProductImageEditor.jsx')) return '\0virtual:mock-image-editor';
      return null;
    },
    load(id) {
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
            return globalThis.__BOB_TEST_HARNESS__.api(url, opts);
          }
        `;
      }
      if (id === '\0virtual:mock-image-editor') {
        return `
          import React from 'react';
          export default function MockImageEditor({ value }) {
            return React.createElement('div', { 'data-testid': 'image-editor' }, value || '');
          }
        `;
      }
      if (id === '\0virtual:mock-rich-text-editor') {
        return `
          import React, { useEffect, useRef } from 'react';
          export default function MockRichTextEditor({ value, onChange, disabled, minHeight }) {
            const idRef = useRef(null);
            if (idRef.current === null) {
              idRef.current = globalThis.__BOB_TEST_HARNESS__.nextEditorId();
            }
            const id = idRef.current;
            const record = { id, value: value ?? '', onChange, disabled: Boolean(disabled), minHeight };
            globalThis.__BOB_TEST_HARNESS__.editors.set(id, record);
            useEffect(() => () => {
              globalThis.__BOB_TEST_HARNESS__.editors.delete(id);
            }, [id]);
            return React.createElement('div', {
              'data-testid': 'resolved-rich-text-editor',
              'data-editor-id': String(id),
              'data-value': value ?? '',
              'data-disabled': String(Boolean(disabled)),
            }, value ?? '');
          }
        `;
      }
      if (id === '\0virtual:antd-harness') {
        return `
          import React, { createContext, useContext } from 'react';
          import FieldFormPkg, { Field } from 'rc-field-form';

          const FieldForm = FieldFormPkg.default || FieldFormPkg;
          const FormDisabledContext = createContext(false);

          function Form({ form, onFinish, disabled = false, children }) {
            return React.createElement(
              FormDisabledContext.Provider,
              { value: Boolean(disabled) },
              React.createElement(FieldForm, {
                form,
                onFinish,
                onFinishFailed: (info) => { globalThis.__BOB_TEST_HARNESS__.finishFailed.push(info); },
              }, children),
            );
          }
          Form.useForm = FieldForm.useForm;
          Form.useWatch = FieldForm.useWatch;

          function FormItem({ name, rules, valuePropName, children, label }) {
            if (!name) return React.createElement('div', { 'data-label': label || '' }, children);
            return React.createElement(
              'div',
              { 'data-form-item': String(name), 'data-label': label || '' },
              React.createElement(Field, { name, rules, valuePropName }, children),
            );
          }
          Form.Item = FormItem;

          const passthrough = (tag) => ({ children, ...rest }) => React.createElement(tag, null, children);

          export const Alert = ({ message }) => React.createElement('div', null, message);
          export const App = {
            useApp: () => ({
              message: {
                success: (m) => globalThis.__BOB_TEST_HARNESS__.messages.push({ type: 'success', text: m }),
                error: (m) => globalThis.__BOB_TEST_HARNESS__.messages.push({ type: 'error', text: m }),
                warning: (m) => globalThis.__BOB_TEST_HARNESS__.messages.push({ type: 'warning', text: m }),
              },
              modal: { confirm: () => {} },
            }),
          };
          export const Button = ({ children, onClick, disabled }) => {
            const formDisabled = useContext(FormDisabledContext);
            const isDisabled = disabled !== undefined ? disabled : formDisabled;
            const handleId = globalThis.__BOB_TEST_HARNESS__.registerClick(onClick);
            return React.createElement(
              'button',
              { type: 'button', 'data-click-id': String(handleId), disabled: Boolean(isDisabled) },
              children,
            );
          };
          export const Card = ({ title, extra, children }) => React.createElement('div', null, title, extra, children);
          export const Col = passthrough('div');
          export const DatePicker = { RangePicker: () => React.createElement('input') };
          export const Descriptions = ({ items = [] }) => React.createElement('div', null, items.map((it) => React.createElement('div', { key: it.key }, it.children)));
          export const Drawer = ({ open, title, footer, children, destroyOnClose }) => {
            if (!open && destroyOnClose) return null;
            if (!open) return null;
            return React.createElement('div', { 'data-testid': 'drawer' }, title, children, footer);
          };
          export const Image = ({ src }) => React.createElement('img', { src });
          export const Input = ({ value, onChange }) => React.createElement('input', { value: value ?? '', onChange: (e) => onChange?.(e) });
          Input.TextArea = ({ value, onChange }) => React.createElement('textarea', { value: value ?? '', onChange: (e) => onChange?.(e) });
          Input.Search = ({ value, onChange }) => React.createElement('input', { value: value ?? '', onChange: (e) => onChange?.(e) });
          export const InputNumber = ({ value, onChange }) => React.createElement('input', { value: value ?? '', onChange: (e) => onChange?.(e) });
          export const Modal = ({ open, children }) => (open ? React.createElement('div', null, children) : null);
          export const Row = passthrough('div');
          export const Select = ({ value }) => React.createElement('div', { 'data-select-value': value ?? '' });
          export const Space = passthrough('div');
          Space.Compact = passthrough('div');
          export const Statistic = ({ title, value }) => React.createElement('div', null, title, ':', String(value ?? ''));
          export const Switch = ({ checked }) => React.createElement('input', { type: 'checkbox', checked: Boolean(checked), readOnly: true });
          export const Table = ({ dataSource = [], columns = [], rowKey = 'id' }) => React.createElement(
            'div',
            { 'data-testid': 'table' },
            (dataSource || []).map((row, rIdx) => React.createElement(
              'div',
              { key: typeof rowKey === 'function' ? rowKey(row) : (row[rowKey] ?? rIdx), 'data-row-key': String(row[rowKey] ?? rIdx) },
              columns.map((col, cIdx) => React.createElement(
                'span',
                { key: col.key || col.dataIndex || cIdx },
                col.render ? col.render(col.dataIndex ? row[col.dataIndex] : undefined, row, rIdx) : (col.dataIndex ? row[col.dataIndex] : null),
              )),
            )),
          );
          export const Tabs = ({ activeKey, items = [] }) => {
            const current = items.find((it) => it.key === activeKey) || items[0];
            return React.createElement('div', { 'data-active-tab': activeKey }, current ? current.children : null);
          };
          export const Tag = passthrough('span');
          export const Typography = {
            Text: passthrough('span'),
            Paragraph: passthrough('p'),
          };
          export { Form };
        `;
      }
      return null;
    },
  };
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

test('运行时受控富文本表单：公益编辑回显/提交/切换项目不串值/空内容拦截与反馈回复提交', async () => {
  const dom = installFakeDom();
  const clicks = new Map();
  let clickSeq = 0;
  let editorSeq = 0;

  const savedCharityPayloads = [];
  const feedbackHandlePayloads = [];
  const charityProjects = [
    {
      project_id: 'CHARITY_A',
      project_name: '山区图书角',
      target_bob_amount: 500,
      tier_options: [10, 20, 50],
      sort: 1,
      status: 'active',
      execution_status: 'in_progress',
      created_at: 1700000000,
      summary: '<p>项目一原有简介</p>',
      rules_text: '<p>项目一原有规则</p>',
      execution_note: '<p>项目一执行进展</p>',
    },
    {
      project_id: 'CHARITY_B',
      project_name: '流浪动物关爱',
      target_bob_amount: 800,
      tier_options: [20, 50, 100],
      sort: 2,
      status: 'active',
      execution_status: 'pending',
      created_at: 1700001000,
      summary: '<p>项目二原有简介</p>',
      rules_text: '<p>项目二原有规则</p>',
      execution_note: '<p>项目二执行进展</p>',
    },
  ];
  const feedbackRows = [
    {
      id: 101,
      userid: 'u_001',
      name: '张三',
      category: 'bug',
      content: '积分流水显示延迟',
      status: 'pending',
      reply: '',
      created_at: 1700002000,
      messages: [],
    },
  ];

  globalThis.__BOB_TEST_HARNESS__ = {
    editors: new Map(),
    messages: [],
    finishFailed: [],
    nextEditorId: () => ++editorSeq,
    registerClick(fn) {
      const id = ++clickSeq;
      clicks.set(String(id), fn);
      return id;
    },
    async api(url, opts = {}) {
      if (url === '/admin/charity/projects') return { data: charityProjects };
      if (url.startsWith('/admin/charity/contributions')) {
        return { data: [], summary: { total_bob_amount: 0, donor_count: 0, contribution_count: 0 } };
      }
      if (url === '/admin/charity/projects/save') {
        savedCharityPayloads.push(opts.body);
        return { ok: true };
      }
      if (url.startsWith('/admin/content/feedback?')) {
        return { data: feedbackRows };
      }
      if (url === '/admin/content/feedback/handle') {
        feedbackHandlePayloads.push(opts.body);
        return { ok: true };
      }
      return { data: [] };
    },
  };

  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bob-vite-richtext-'));
  const vite = await createServer({
    root: ADMIN_APP_DIR,
    cacheDir,
    configFile: false,
    logLevel: 'silent',
    server: { middlewareMode: true, watch: null, hmr: false, ws: false },
    ssr: { noExternal: ['antd'] },
    optimizeDeps: { noDiscovery: true },
    appType: 'custom',
    plugins: [createHarnessPlugin(), reactPlugin()],
  });

  const { createRoot } = await import('react-dom/client');
  const container = dom.doc.createElement('div');
  dom.doc.body.appendChild(container);
  const root = createRoot(container);

  const clickButton = async (btnNode) => {
    assert.ok(btnNode, 'expected button to exist');
    const handler = clicks.get(btnNode.getAttribute('data-click-id'));
    assert.equal(typeof handler, 'function');
    await React.act(async () => {
      await handler();
    });
  };

  const findFieldEditor = (fieldName) => {
    const fieldWrap = findNodes(container, (n) => n.nodeType === 1 && n.getAttribute('data-form-item') === fieldName)[0];
    if (!fieldWrap) return null;
    const editorNode = findNodes(fieldWrap, (n) => n.nodeType === 1 && n.getAttribute('data-testid') === 'resolved-rich-text-editor')[0];
    if (!editorNode) return null;
    const editorId = Number(editorNode.getAttribute('data-editor-id'));
    const record = globalThis.__BOB_TEST_HARNESS__.editors.get(editorId);
    if (!record) return null;
    return { node: editorNode, record };
  };

  const waitForFieldEditor = (fieldName, expectedValue) => waitFor(
    () => {
      const found = findFieldEditor(fieldName);
      if (!found) return null;
      if (expectedValue !== undefined && found.node.getAttribute('data-value') !== expectedValue) return null;
      return found;
    },
    expectedValue !== undefined
      ? `Form.Item(${fieldName}) resolved editor with value ${expectedValue}`
      : `Form.Item(${fieldName}) resolved editor`,
  );

  try {
    const { default: Activities } = await vite.ssrLoadModule('/src/pages/Activities.jsx');
    const { default: ContentOps } = await vite.ssrLoadModule('/src/pages/ContentOps.jsx');

    // 1) 挂载公益项目管理页并打开项目一
    await React.act(async () => {
      root.render(React.createElement(Activities, {
        initialTab: 'charity',
        me: { isSuperAdmin: true, permissions: ['activities:view', 'activities:edit'] },
      }));
    });

    const editBtnA = await waitFor(() => {
      const rowA = findNodes(container, (n) => n.nodeType === 1 && n.getAttribute('data-row-key') === 'CHARITY_A')[0];
      return rowA ? findNodes(rowA, (n) => n.tagName === 'BUTTON' && n.textContent === '编辑')[0] : null;
    }, 'charity project CHARITY_A edit button');
    await clickButton(editBtnA);

    // 验证懒加载编辑器解析后正确回显项目一原有 HTML
    const summaryA = await waitForFieldEditor('summary', '<p>项目一原有简介</p>');
    const rulesA = await waitForFieldEditor('rules_text', '<p>项目一原有规则</p>');
    await waitForFieldEditor('execution_note', '<p>项目一执行进展</p>');

    // 编辑富文本内容并提交，校验提交载荷包含编辑后的 HTML
    await React.act(async () => {
      summaryA.record.onChange('<p>更新后的项目一简介</p>');
      rulesA.record.onChange('<p>更新后的项目一规则</p>');
    });
    await waitForFieldEditor('summary', '<p>更新后的项目一简介</p>');

    const saveCharityBtn = await waitFor(
      () => findNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent === '保存项目')[0],
      'charity save button',
    );
    await clickButton(saveCharityBtn);
    await waitFor(() => savedCharityPayloads.length === 1, 'charity save payload for CHARITY_A');

    assert.equal(savedCharityPayloads[0].project_id, 'CHARITY_A');
    assert.equal(savedCharityPayloads[0].summary, '<p>更新后的项目一简介</p>');
    assert.equal(savedCharityPayloads[0].rules_text, '<p>更新后的项目一规则</p>');
    assert.equal(savedCharityPayloads[0].execution_note, '<p>项目一执行进展</p>');

    // 2) 重新打开项目二，验证三个富文本字段回显项目二内容且无项目一残留
    const editBtnB = await waitFor(() => {
      const rowB = findNodes(container, (n) => n.nodeType === 1 && n.getAttribute('data-row-key') === 'CHARITY_B')[0];
      return rowB ? findNodes(rowB, (n) => n.tagName === 'BUTTON' && n.textContent === '编辑')[0] : null;
    }, 'charity project CHARITY_B edit button');
    await clickButton(editBtnB);

    const summaryB = await waitForFieldEditor('summary', '<p>项目二原有简介</p>');
    await waitForFieldEditor('rules_text', '<p>项目二原有规则</p>');
    await waitForFieldEditor('execution_note', '<p>项目二执行进展</p>');

    // 将简介改为 WangEditor 空 HTML，提交应被表单校验拦截
    await React.act(async () => {
      summaryB.record.onChange('<p><br></p>');
    });
    await waitForFieldEditor('summary', '<p><br></p>');
    const saveCharityBtnB = await waitFor(
      () => findNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent === '保存项目')[0],
      'charity save button for CHARITY_B',
    );
    await clickButton(saveCharityBtnB);
    await waitFor(
      () => globalThis.__BOB_TEST_HARNESS__.finishFailed.length === 1,
      'empty rich-text validation failure on CHARITY_B',
    );
    assert.equal(savedCharityPayloads.length, 1, 'empty rich-text HTML should fail validation and not submit');

    // 3) 挂载内容运营-反馈页，打开反馈抽屉，输入富文本回复并提交
    await React.act(async () => {
      root.render(React.createElement(ContentOps, {
        initialTab: 'feedback',
        me: { isSuperAdmin: true, permissions: ['content:view', 'content:edit'] },
      }));
    });

    const handleBtn = await waitFor(() => {
      const fbRow = findNodes(container, (n) => n.nodeType === 1 && n.getAttribute('data-row-key') === '101')[0];
      return fbRow ? findNodes(fbRow, (n) => n.tagName === 'BUTTON' && n.textContent === '处理')[0] : null;
    }, 'feedback row 101 handle button');
    await clickButton(handleBtn);

    const replyEditor = await waitForFieldEditor('reply', '');
    await React.act(async () => {
      replyEditor.record.onChange('<p>已核实处理，积分已补发</p>');
    });
    await waitForFieldEditor('reply', '<p>已核实处理，积分已补发</p>');

    const sendReplyBtn = await waitFor(
      () => findNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent === '发送回复')[0],
      'feedback send reply button',
    );
    await clickButton(sendReplyBtn);
    await waitFor(() => feedbackHandlePayloads.length === 1, 'feedback handle payload');

    assert.deepEqual(feedbackHandlePayloads[0], {
      id: 101,
      status: 'pending',
      reply: '<p>已核实处理，积分已补发</p>',
    });
  } finally {
    try {
      await React.act(async () => {
        root.unmount();
      });
    } catch {}
    await vite.close();
    fs.rmSync(cacheDir, { recursive: true, force: true });
    delete globalThis.__BOB_TEST_HARNESS__;
    dom.restore();
  }
});

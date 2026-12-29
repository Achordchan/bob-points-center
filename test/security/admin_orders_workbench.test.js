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
    this.srcObject = null;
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

  getContext() {
    return {
      drawImage() {},
      getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(Math.max(1, w * h * 4)) }),
    };
  }

  play() { return Promise.resolve(); }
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

function encodeRedeemToken(payload) {
  const json = JSON.stringify({ payload });
  return Buffer.from(json, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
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
  const listeners = new Map();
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

  const fakeNavigator = {
    userAgent: 'node',
    mediaDevices: {
      getUserMedia: () => Promise.reject(new Error('not configured')),
    },
    clipboard: {},
  };

  Object.defineProperty(globalThis, 'navigator', {
    value: fakeNavigator,
    configurable: true,
    writable: true,
  });

  const fakeWindow = {
    document: doc,
    navigator: fakeNavigator,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    requestAnimationFrame: (fn) => globalThis.setTimeout(fn, 0),
    cancelAnimationFrame: (id) => globalThis.clearTimeout(id),
    addEventListener(type, fn) {
      const arr = listeners.get(type) || [];
      arr.push(fn);
      listeners.set(type, arr);
    },
    removeEventListener(type, fn) {
      const arr = listeners.get(type) || [];
      listeners.set(type, arr.filter((item) => item !== fn));
    },
    dispatchEvent(ev) {
      for (const fn of (listeners.get(ev.type) || [])) fn(ev);
      return true;
    },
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
    window: fakeWindow,
    navigator: fakeNavigator,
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
    name: 'bob-orders-workbench-test-harness',
    enforce: 'pre',
    resolveId(source) {
      if (source === 'antd') return '\0virtual:antd-harness';
      if (source === '@ant-design/icons') return '\0virtual:mock-icons';
      if (source === 'jsqr') return '\0virtual:mock-jsqr';
      if (source.endsWith('/api.js') || source === '../api.js') return '\0virtual:mock-api';
      if (source.endsWith('/utils.js') || source === '../utils.js') return '\0virtual:mock-utils';
      if (source.endsWith('/dingtalkJsapi.js') || source === '../utils/dingtalkJsapi.js') return '\0virtual:mock-dd';
      return null;
    },
    load(id) {
      if (id === '\0virtual:mock-icons') {
        return `
          import React from 'react';
          const Icon = () => React.createElement('span');
          export const CameraOutlined = Icon;
          export const CopyOutlined = Icon;
          export const FormOutlined = Icon;
          export const QrcodeOutlined = Icon;
          export const StopOutlined = Icon;
          export const UploadOutlined = Icon;
          export const CheckCircleFilled = Icon;
          export const CloseCircleFilled = Icon;
          export const DownloadOutlined = Icon;
          export const ExclamationCircleFilled = Icon;
          export const GiftOutlined = Icon;
        `;
      }
      if (id === '\0virtual:mock-dd') {
        return `
          export function isDingtalkClient() { return false; }
          export async function initDingtalkJsapi() { return {}; }
        `;
      }
      if (id === '\0virtual:mock-jsqr') {
        return `
          export default function mockJsQr() {
            return globalThis.__ORDERS_TEST__.jsqrResult();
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
          export function translateErrorMessage(msg) { return String(msg || '操作失败'); }
          export async function api(url, opts = {}) {
            return globalThis.__ORDERS_TEST__.api(url, opts);
          }
        `;
      }
      if (id === '\0virtual:mock-utils') {
        return `
          export function amountText(v) { return String(v ?? 0) + ' BOB 币'; }
          export function formatTs(v) { return v ? String(v) : '-'; }
          export function localTablePagination() { return false; }
          export function orderAmount(row) { return Number(row?.bob_amount || 0); }
          export function downloadText(filename, text) {
            globalThis.__ORDERS_TEST__.downloads.push({ filename, text });
          }
        `;
      }
      if (id === '\0virtual:antd-harness') {
        return `
          import React from 'react';
          const passthrough = (tag) => ({ children }) => React.createElement(tag, null, children);
          export const Alert = ({ message, action, type }) => React.createElement('div', { 'data-testid': 'alert', 'data-alert-type': type || '' }, message, action);
          export const App = {
            useApp: () => ({
              message: {
                success: (m) => globalThis.__ORDERS_TEST__.messages.push({ type: 'success', text: m }),
                error: (m) => globalThis.__ORDERS_TEST__.messages.push({ type: 'error', text: m }),
                warning: (m) => globalThis.__ORDERS_TEST__.messages.push({ type: 'warning', text: m }),
                info: (m) => globalThis.__ORDERS_TEST__.messages.push({ type: 'info', text: m }),
              },
            }),
          };
          export const Badge = ({ count }) => React.createElement('span', { 'data-testid': 'badge' }, String(count ?? ''));
          export const Button = ({ children, onClick, disabled, loading }) => {
            const clickId = globalThis.__ORDERS_TEST__.registerClick(onClick);
            return React.createElement('button', {
              type: 'button',
              'data-click-id': String(clickId),
              'data-loading': String(Boolean(loading)),
              disabled: Boolean(disabled),
            }, children);
          };
          export const Card = ({ title, extra, children }) => React.createElement('div', null, title, extra, children);
          export const Descriptions = ({ items = [] }) => React.createElement('div', null, items.map((it) => React.createElement('div', { key: it.key }, it.children)));
          export const Drawer = ({ open, children }) => (open ? React.createElement('div', { 'data-testid': 'drawer' }, children) : null);
          export const Empty = ({ description }) => React.createElement('div', { 'data-testid': 'empty' }, description);
          export const Grid = { useBreakpoint: () => ({ md: true }) };
          export const Image = ({ src }) => React.createElement('img', { src });
          export const Input = ({ value, onChange }) => React.createElement('input', { value: value ?? '', onChange: (e) => onChange?.(e) });
          Input.Search = ({ value, onChange, placeholder }) => {
            const changeId = globalThis.__ORDERS_TEST__.registerClick(onChange);
            return React.createElement('input', {
              'data-testid': 'search-input',
              'data-placeholder': placeholder || '',
              'data-change-id': String(changeId),
              value: value ?? '',
              onChange: (e) => onChange?.(e),
            });
          };
          Input.TextArea = ({ value, onChange, disabled }) => React.createElement('textarea', { value: value ?? '', disabled: Boolean(disabled), onChange: (e) => onChange?.(e) });
          export const Modal = ({ open, children }) => (open ? React.createElement('div', null, children) : null);
          export const Select = ({ value, options = [], onChange, placeholder }) => {
            const changeId = globalThis.__ORDERS_TEST__.registerClick(onChange);
            return React.createElement('div', { 'data-testid': 'select', 'data-placeholder': placeholder || '', 'data-value': value ?? '', 'data-change-id': String(changeId) },
              options.map((opt) => React.createElement('span', { key: opt.value, 'data-opt': opt.value }, opt.label)));
          };
          export const Space = passthrough('div');
          export const Spin = () => React.createElement('div', { 'data-testid': 'spin' }, 'loading');
          export const Table = ({ dataSource = [], columns = [], rowKey = 'id', locale }) => {
            if (!dataSource.length && locale?.emptyText) return locale.emptyText;
            return React.createElement('div', { 'data-testid': 'table' },
              dataSource.map((row, idx) => React.createElement('div', { key: row[rowKey] ?? idx, 'data-row-key': String(row[rowKey] ?? idx) },
                columns.map((col, cIdx) => React.createElement('span', { key: col.key || col.dataIndex || cIdx },
                  col.render ? col.render(col.dataIndex ? row[col.dataIndex] : undefined, row, idx) : (col.dataIndex ? row[col.dataIndex] : null))),
              )));
          };
          export const Tabs = ({ activeKey, onChange, items = [] }) => {
            const changeId = globalThis.__ORDERS_TEST__.registerClick(onChange);
            const current = items.find((it) => it.key === activeKey) || items[0];
            return React.createElement('div', { 'data-testid': 'tabs', 'data-active-tab': activeKey, 'data-tab-change-id': String(changeId) },
              React.createElement('div', { 'data-testid': 'tab-bar' },
                items.map((it) => React.createElement('button', {
                  key: it.key,
                  type: 'button',
                  'data-tab-key': it.key,
                  'data-click-id': String(globalThis.__ORDERS_TEST__.registerClick(() => onChange?.(it.key))),
                }, it.label))),
              React.createElement('div', { 'data-testid': 'tab-panel' }, current ? current.children : null));
          };
          export const Tag = passthrough('span');
          export const Typography = { Text: passthrough('span') };
          export const Upload = ({ beforeUpload, children }) => {
            globalThis.__ORDERS_TEST__.uploadHandler = beforeUpload;
            return React.createElement('div', { 'data-testid': 'upload' }, children);
          };
        `;
      }
      return null;
    },
  };
}

test('核销台并发扫码取消、防重复确认与待领多页完整导出/刷新失败保护', async () => {
  const dom = installFakeDom();
  const clicks = new Map();
  let clickSeq = 0;

  let currentBitmapQueue = [];
  dom.window.createImageBitmap = async (file) => {
    const next = currentBitmapQueue.shift();
    if (!next) return { width: 10, height: 10, close() {}, _code: file._code };
    return next(file);
  };

  let pendingPage1Mode = 'ok';
  let pendingPage2Mode = 'ok';
  let pendingPage2Deferred = null;
  let pendingPage2Requests = 0;
  let histDetailDeferred = null;
  let confirmDeferred = null;
  const confirmCalls = [];

  const tokenA = encodeRedeemToken({ exchange_id: 'ORD_A', product_name: '周边杯', bob_amount: 20, userid: 'u1' });
  const tokenB = encodeRedeemToken({ exchange_id: 'ORD_B', product_name: '周边杯', bob_amount: 30, userid: 'u2' });

  globalThis.__ORDERS_TEST__ = {
    downloads: [],
    messages: [],
    uploadHandler: null,
    nextQrCode: null,
    jsqrResult() {
      return { data: globalThis.__ORDERS_TEST__.nextQrCode || '' };
    },
    registerClick(fn) {
      const id = ++clickSeq;
      clicks.set(String(id), fn);
      return id;
    },
    async api(url, opts = {}) {
      if (url === '/admin/orders/ORD_A') {
        return { data: { order: { exchange_id: 'ORD_A', product_id: 'P1', product_name: '周边杯', bob_amount: 20, name: '张三', userid: 'u1' } } };
      }
      if (url === '/admin/orders/ORD_B') {
        return { data: { order: { exchange_id: 'ORD_B', product_id: 'P2', product_name: '周边杯', bob_amount: 30, name: '李四', userid: 'u2' } } };
      }
      if (url === '/admin/orders/ORD_HIST_1') {
        if (histDetailDeferred) return histDetailDeferred.promise;
        return { data: { order: { exchange_id: 'ORD_HIST_1', product_id: 'P9', product_name: '定制雨伞', bob_amount: 40, name: '员工甲', userid: 'emp_001', fulfilled_at: 1700005000, fulfilled_by: 'hr_verifier_88' } } };
      }
      if (url === '/admin/redeem/confirm') {
        confirmCalls.push(opts.body);
        if (confirmDeferred) return confirmDeferred.promise;
        return { ok: true, exchange_id: 'ORD_B', userid: 'u2', balance: 100 };
      }
      if (url.startsWith('/admin/redeem/pending?')) {
        const isPage2 = url.includes('cursor=');
        if (!isPage2) {
          if (pendingPage1Mode === 'fail') throw new Error('network down');
          if (pendingPage1Mode === 'changed_then_page2_fail') {
            return {
              data: [
                { exchange_id: 'ORD_CHANGED_P1', product_id: 'P7', product_name: '变更首单', bob_amount: 30, name: '新领人', userid: 'u7' },
              ],
              hasMore: true,
              nextCursor: 'c2',
            };
          }
          if (pendingPage1Mode === 'updated') {
            return {
              data: [
                { exchange_id: 'ORD_FRESH', product_id: 'P8', product_name: '最新下单礼盒', bob_amount: 50, name: '新同事', userid: 'u8' },
              ],
              hasMore: false,
              nextCursor: '',
            };
          }
          return {
            data: [
              { exchange_id: 'ORD_1 ', product_id: '00123', product_name: '同款礼盒', bob_amount: 10, name: '=cmd()', userid: '02396660622119994766' },
              { exchange_id: 'ORD_2', product_id: 'P2', product_name: '同款礼盒', bob_amount: 20, name: '王五', userid: 'u2' },
            ],
            hasMore: true,
            nextCursor: 'c2',
          };
        }
        if (pendingPage2Mode === 'fail') throw new Error('page2 failed');
        if (pendingPage2Mode === 'missing_has_more') {
          pendingPage2Requests += 1;
          return {
            ok: true,
            data: [
              { exchange_id: 'ORD_3', product_id: 'P3', product_name: '帆布袋', bob_amount: 15, name: '赵六', userid: 'u3' },
            ],
            nextCursor: 'c3',
          };
        }
        if (pendingPage2Mode === 'malformed') {
          pendingPage2Requests += 1;
          return { ok: true };
        }
        if (pendingPage2Mode === 'missing_id') {
          pendingPage2Requests += 1;
          return {
            data: [
              { exchange_id: '', product_id: 'P9', product_name: '异常订单', bob_amount: 10, name: '异常', userid: 'u9' },
            ],
            hasMore: true,
            nextCursor: `missing_id_${pendingPage2Requests}`,
          };
        }
        if (pendingPage2Mode === 'duplicate') {
          pendingPage2Requests += 1;
          return {
            data: [
              { exchange_id: ' ORD_1 ', product_id: 'P1', product_name: '同款礼盒', bob_amount: 10, name: '=cmd()', userid: 'u1' },
              { exchange_id: 'ORD_2', product_id: 'P2', product_name: '同款礼盒', bob_amount: 20, name: '王五', userid: 'u2' },
            ],
            hasMore: true,
            nextCursor: `fresh_iv_${pendingPage2Requests}`,
          };
        }
        pendingPage2Requests += 1;
        if (pendingPage2Deferred) return pendingPage2Deferred.promise;
        return {
          data: [
            { exchange_id: 'ORD_3', product_id: 'P3', product_name: '帆布袋', bob_amount: 15, name: '赵六', userid: 'u3' },
            // 同页内重复出现的新订单应被去重为 1 条
            { exchange_id: 'ORD_3', product_id: 'P3', product_name: '帆布袋', bob_amount: 15, name: '赵六', userid: 'u3' },
          ],
          hasMore: false,
          nextCursor: '',
        };
      }
      if (url.startsWith('/admin/redeem/history?')) {
        return {
          data: [
            {
              exchange_id: 'ORD_HIST_1',
              product_id: 'P9',
              product_name: '定制雨伞',
              bob_amount: 40,
              name: '员工甲',
              userid: 'emp_001',
              created_at: 1700004000,
              fulfilled_at: 1700005000,
              fulfilled_name: '',
              fulfilled_by: 'hr_verifier_88',
            },
          ],
          hasMore: false,
          nextCursor: '',
        };
      }
      return { data: [] };
    },
  };

  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bob-vite-orders-'));
  const vite = await createServer({
    root: ADMIN_APP_DIR,
    cacheDir,
    configFile: false,
    logLevel: 'silent',
    server: { middlewareMode: true, watch: null, hmr: false, ws: false },
    ssr: { noExternal: ['antd', '@ant-design/icons', 'jsqr'] },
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

  try {
    const { default: RedeemScanner } = await vite.ssrLoadModule('/src/components/RedeemScanner.jsx');
    const { default: Orders } = await vite.ssrLoadModule('/src/pages/Orders.jsx');

    // 1) RedeemScanner：较慢的截图识别被新截图覆盖时，旧结果必须被丢弃；摄像头超时不得重试且清空旧票据
    const encodedHistory = [];
    let currentEncoded = tokenA;
    const renderScanner = async (encodedVal) => {
      currentEncoded = encodedVal;
      await React.act(async () => {
        root.render(React.createElement(RedeemScanner, {
          encoded: currentEncoded,
          onEncodedChange: (val) => {
            encodedHistory.push(val);
            currentEncoded = val;
          },
          active: true,
          disabled: false,
        }));
      });
    };
    await renderScanner(tokenA);

    const slowFile = createDeferred();
    const fastFile = createDeferred();
    currentBitmapQueue = [
      async () => {
        await slowFile.promise;
        globalThis.__ORDERS_TEST__.nextQrCode = tokenA;
        return { width: 10, height: 10, close() {} };
      },
      async () => {
        await fastFile.promise;
        globalThis.__ORDERS_TEST__.nextQrCode = tokenB;
        return { width: 10, height: 10, close() {} };
      },
    ];

    let pSlow;
    let pFast;
    await React.act(async () => {
      pSlow = globalThis.__ORDERS_TEST__.uploadHandler({ type: 'image/png', name: 'slow.png' });
      pFast = globalThis.__ORDERS_TEST__.uploadHandler({ type: 'image/png', name: 'fast.png' });
    });
    // 启动图片识别时应立即清空旧票据，防止误确认
    assert.equal(encodedHistory[0], '');

    await React.act(async () => {
      fastFile.resolve();
      await pFast;
    });
    assert.equal(currentEncoded, tokenB);

    await React.act(async () => {
      slowFile.resolve();
      await pSlow;
    });
    // 旧的慢识别完成后不得覆盖 tokenB
    assert.equal(currentEncoded, tokenB);

    // 摄像头授权超时：不得回退发起第二次 getUserMedia，且清空旧票据并复位 loading
    await renderScanner(tokenB);
    let getUserMediaCalls = 0;
    dom.navigator.mediaDevices.getUserMedia = async () => {
      getUserMediaCalls += 1;
      throw new Error('摄像头授权超时，请重新点击扫码');
    };
    const scanBtn = await waitFor(
      () => findNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent.includes('扫码'))[0],
      'camera scan button',
    );
    await clickNode(scanBtn);
    await waitFor(
      () => findNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent.includes('扫码'))[0]?.getAttribute('data-loading') === 'false',
      'camera scan button loading reset after timeout',
    );
    assert.equal(getUserMediaCalls, 1, 'timeout must not trigger a fallback getUserMedia call');
    assert.equal(currentEncoded, '', 'starting camera scan must clear previous ticket');

    // 2) Orders：确认核销并发防重复提交
    await React.act(async () => {
      root.render(React.createElement(Orders, {
        me: { isSuperAdmin: true, permissions: ['orders:view', 'orders:redeem'] },
        initialTab: 'redeem',
      }));
    });
    const manualBtn = await waitFor(
      () => findNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent.includes('手动输入'))[0],
      'manual input toggle',
    );
    await clickNode(manualBtn);
    // 通过全局 paste 事件注入 tokenB（验证激活态全局粘贴与核验票据展示）
    await React.act(async () => {
      dom.window.dispatchEvent({
        type: 'paste',
        target: { tagName: 'BODY' },
        preventDefault() {},
        clipboardData: {
          items: [],
          getData: (t) => (t === 'text/plain' ? tokenB : ''),
        },
      });
    });

    const confirmBtn = await waitFor(
      () => findNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent === '确认核销' && !n.disabled)[0],
      'enabled confirm redeem button for ORD_B',
    );
    // 预检横幅不得在服务端验签前误报「校验通过」
    assert.ok(container.textContent.includes('验签完成后再发奖'), 'preview banner must clarify server verification happens on confirm');
    assert.ok(!container.textContent.includes('校验通过'), 'preview banner must not claim validation passed before confirm');

    confirmDeferred = createDeferred();
    const clickHandler = clicks.get(confirmBtn.getAttribute('data-click-id'));
    await React.act(async () => {
      clickHandler();
      clickHandler();
    });
    assert.equal(confirmCalls.length, 1, 'duplicate clicks while redeeming must only send one confirm request');
    await React.act(async () => {
      confirmDeferred.resolve({ ok: true, exchange_id: 'ORD_B', userid: 'u2', balance: 100 });
      await Promise.resolve();
    });

    // 3) 待领 Tab：分页加载失败不导出残缺清单；分页成功后导出包含全部页面且含同名不同 product_id 与公式转义；刷新失败禁导
    const pendingTabBtn = await waitFor(
      () => findNodes(container, (n) => n.tagName === 'BUTTON' && n.getAttribute('data-tab-key') === 'pending')[0],
      'pending tab button',
    );
    await clickNode(pendingTabBtn);
    await waitFor(
      () => findNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent === '加载全部并导出' && !n.disabled)[0],
      'load-all-and-export button when hasMore=true',
    );

    const reloadAfterFailure = async () => {
      const reloadBtn = await waitFor(
        () => findNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent === '重新加载' && !n.disabled)[0],
        'reload button after export failure marked list stale',
      );
      await clickNode(reloadBtn);
      await waitFor(
        () => findNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent === '加载全部并导出' && !n.disabled)[0],
        're-enabled export button after reload',
      );
    };

    // 3a) 首单变化且第二页失败时：禁止生成不完整 CSV，并标记旧数据过期、清空角标、禁用导出
    pendingPage1Mode = 'changed_then_page2_fail';
    pendingPage2Mode = 'fail';
    const exportFailBtn = findNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent === '加载全部并导出')[0];
    await clickNode(exportFailBtn);
    await waitFor(
      () => globalThis.__ORDERS_TEST__.messages.some((m) => m.type === 'error' && m.text.includes('page2 failed')),
      'page2 failure error message',
    );
    assert.equal(globalThis.__ORDERS_TEST__.downloads.length, 0, 'failed pagination must not export partial CSV');
    assert.equal(findNodes(container, (n) => n.getAttribute('data-testid') === 'badge').length, 0, 'pending badge must be cleared when from-scratch export fails after page 1');
    pendingPage1Mode = 'ok';
    await reloadAfterFailure();

    // 3a-2) 手动点击「加载更多」遇到重复分页应拒绝追加，不产生重复行
    pendingPage2Requests = 0;
    pendingPage2Mode = 'duplicate';
    const loadMoreBtn = await waitFor(
      () => findNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent === '加载更多' && !n.disabled)[0],
      'manual load more button before duplicate page test',
    );
    await clickNode(loadMoreBtn);
    await waitFor(
      () => globalThis.__ORDERS_TEST__.messages.some((m) => m.type === 'error' && m.text.includes('重复订单')),
      'manual load-more duplicate page error message',
    );
    assert.equal(findNodes(container, (n) => n.getAttribute('data-row-key')).length, 2, 'manual load-more must not append duplicate rows');

    // 3a-3) 批量导出遇到不同加密游标但全是重复订单时，必须立即中止并禁止导出 CSV
    pendingPage2Requests = 0;
    globalThis.__ORDERS_TEST__.messages.length = 0;
    const exportDupBtn = await waitFor(
      () => findNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent === '加载全部并导出' && !n.disabled)[0],
      'export button before duplicate page test',
    );
    await clickNode(exportDupBtn);
    await waitFor(
      () => globalThis.__ORDERS_TEST__.messages.some((m) => m.type === 'error' && m.text.includes('重复订单')),
      'duplicate page error message',
    );
    assert.equal(pendingPage2Requests, 1, 'duplicate page must stop immediately on first repeated page');
    assert.equal(globalThis.__ORDERS_TEST__.downloads.length, 0, 'duplicate page must not export CSV');
    await reloadAfterFailure();

    // 3a-4) 返回缺少 exchange_id 的异常分页时应立即中止批量加载且不导出 CSV
    pendingPage2Requests = 0;
    pendingPage2Mode = 'missing_id';
    globalThis.__ORDERS_TEST__.messages.length = 0;
    const exportMissingIdBtn = await waitFor(
      () => findNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent === '加载全部并导出' && !n.disabled)[0],
      'export button before missing exchange_id test',
    );
    await clickNode(exportMissingIdBtn);
    await waitFor(
      () => globalThis.__ORDERS_TEST__.messages.some((m) => m.type === 'error' && m.text.includes('缺少兑换单号')),
      'missing exchange_id error message',
    );
    assert.equal(pendingPage2Requests, 1, 'missing exchange_id page must stop bulk loading immediately');
    assert.equal(globalThis.__ORDERS_TEST__.downloads.length, 0, 'missing exchange_id page must not export CSV');
    await reloadAfterFailure();

    // 3a-5) 后续分页响应缺少 data 数组（如 { ok: true }）时必须报错并禁止导出残缺 CSV
    pendingPage2Requests = 0;
    pendingPage2Mode = 'malformed';
    globalThis.__ORDERS_TEST__.messages.length = 0;
    const exportMalformedBtn = await waitFor(
      () => findNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent === '加载全部并导出' && !n.disabled)[0],
      'export button before malformed response test',
    );
    await clickNode(exportMalformedBtn);
    await waitFor(
      () => globalThis.__ORDERS_TEST__.messages.some((m) => m.type === 'error' && m.text.includes('响应格式异常')),
      'malformed response error message',
    );
    assert.equal(pendingPage2Requests, 1, 'malformed page must stop bulk loading immediately');
    assert.equal(globalThis.__ORDERS_TEST__.downloads.length, 0, 'malformed page must not export CSV');
    await reloadAfterFailure();

    // 3a-6) 后续分页返回有效 data 和 nextCursor 但缺少布尔 hasMore 时必须报错并禁止导出残缺 CSV
    pendingPage2Requests = 0;
    pendingPage2Mode = 'missing_has_more';
    globalThis.__ORDERS_TEST__.messages.length = 0;
    const exportMissingHasMoreBtn = await waitFor(
      () => findNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent === '加载全部并导出' && !n.disabled)[0],
      'export button before missing hasMore test',
    );
    await clickNode(exportMissingHasMoreBtn);
    await waitFor(
      () => globalThis.__ORDERS_TEST__.messages.some((m) => m.type === 'error' && m.text.includes('响应格式异常')),
      'missing hasMore error message',
    );
    assert.equal(pendingPage2Requests, 1, 'missing hasMore page must stop bulk loading immediately');
    assert.equal(globalThis.__ORDERS_TEST__.downloads.length, 0, 'missing hasMore page must not export CSV');
    await reloadAfterFailure();

    // 3b) 分页恢复后导出应包含全部 3 单、同页重复 ORD_3 仅导出 1 次、含商品 ID 列以及公式注入转义
    pendingPage2Mode = 'ok';
    const exportOkBtn = await waitFor(
      () => findNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent === '加载全部并导出' && !n.disabled)[0],
      're-enabled export button',
    );
    await clickNode(exportOkBtn);
    await waitFor(() => globalThis.__ORDERS_TEST__.downloads.length === 1, 'complete CSV download');
    const csv = globalThis.__ORDERS_TEST__.downloads[0].text;
    assert.match(csv, /"商品","商品ID","领取人"/);
    assert.match(csv, /"ORD_1\s*"/);
    assert.match(csv, /"ORD_2"/);
    assert.equal((csv.match(/"ORD_3"/g) || []).length, 1, 'duplicate exchange_id within the same page must be exported only once');
    assert.match(csv, /"'=cmd\(\)"/, 'CSV cell starting with = must be formula-escaped');
    assert.match(csv, /"00123\t"/, 'leading-zero product ID must preserve exact text in spreadsheets without formulas');
    assert.match(csv, /"02396660622119994766\t"/, 'long numeric DingTalk user ID must preserve exact digits in spreadsheets without formulas');

    // 3b-2) 若其他同事在导出前核销了旧单并产生了新单，再次导出会从首页重拉最新队列而非导出旧缓存
    pendingPage1Mode = 'updated';
    const exportUpdatedBtn = await waitFor(
      () => findNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent === '导出备货清单' && !n.disabled)[0],
      'export button after all pages loaded',
    );
    await clickNode(exportUpdatedBtn);
    await waitFor(() => globalThis.__ORDERS_TEST__.downloads.length === 2, 'freshly refreshed CSV download');
    const freshCsv = globalThis.__ORDERS_TEST__.downloads[1].text;
    assert.match(freshCsv, /"ORD_FRESH"/, 'export must include orders added after initial load');
    assert.doesNotMatch(freshCsv, /"ORD_2"/, 'export must exclude orders redeemed by another operator before export');

    // 3c) 刷新失败标记数据过期并禁用导出按钮
    pendingPage1Mode = 'fail';
    const refreshBtn = findNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent === '刷新')[0];
    await clickNode(refreshBtn);
    await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-testid') === 'alert' && n.textContent.includes('可能已过期'))[0],
      'stale warning alert after failed refresh',
    );
    const staleExportBtn = findNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent.includes('导出'))[0];
    assert.equal(staleExportBtn.disabled, true, 'export button must be disabled while pending list is stale');

    // 4) 已核销 Tab：核销人无姓名仅存在 fulfilled_by 时，按核销人 ID 搜索能正确命中
    const historyTabBtn = await waitFor(
      () => findNodes(container, (n) => n.tagName === 'BUTTON' && n.getAttribute('data-tab-key') === 'history')[0],
      'history tab button',
    );
    await clickNode(historyTabBtn);
    await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-row-key') === 'ORD_HIST_1')[0],
      'history row ORD_HIST_1',
    );
    const historySearch = findNodes(container, (n) => n.getAttribute('data-testid') === 'search-input')[0];
    const onSearchChange = clicks.get(historySearch.getAttribute('data-change-id'));
    await React.act(async () => {
      onSearchChange({ target: { value: 'hr_verifier_88' } });
    });
    await waitFor(
      () => findNodes(container, (n) => n.getAttribute('data-row-key') === 'ORD_HIST_1')[0],
      'history row matched by fulfilled_by ID',
    );

    // 4b) 在已核销详情请求未返回时切换 Tab，延迟响应不得在核销台弹出旧订单详情抽屉
    histDetailDeferred = createDeferred();
    const detailBtn = findNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent === '详情')[0];
    const openDetailClick = clicks.get(detailBtn.getAttribute('data-click-id'));
    let detailPromise;
    await React.act(async () => {
      detailPromise = openDetailClick();
    });
    const redeemTabBtn = findNodes(container, (n) => n.tagName === 'BUTTON' && n.getAttribute('data-tab-key') === 'redeem')[0];
    await clickNode(redeemTabBtn);
    await React.act(async () => {
      histDetailDeferred.resolve({
        data: { order: { exchange_id: 'ORD_HIST_1', product_id: 'P9', product_name: '定制雨伞', bob_amount: 40, name: '员工甲', userid: 'emp_001', fulfilled_at: 1700005000, fulfilled_by: 'hr_verifier_88' } },
      });
      await detailPromise;
    });
    assert.equal(
      findNodes(container, (n) => n.getAttribute('data-testid') === 'drawer').length,
      0,
      'delayed history detail response must not open drawer after switching tabs',
    );

    // 5) 离开页面（卸载 Orders）时中止进行中的多页导出，不产生后台下载
    pendingPage1Mode = 'ok';
    pendingPage2Mode = 'ok';
    pendingPage2Requests = 0;
    pendingPage2Deferred = createDeferred();
    await React.act(async () => {
      root.render(React.createElement(Orders, {
        key: 'remount-unmount-check',
        me: { isSuperAdmin: true, permissions: ['orders:view'] },
        initialTab: 'pending',
      }));
    });
    const exportBeforeUnmount = await waitFor(
      () => findNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent === '加载全部并导出' && !n.disabled)[0],
      'export button before unmount test',
    );
    const downloadsBefore = globalThis.__ORDERS_TEST__.downloads.length;
    const exportClick = clicks.get(exportBeforeUnmount.getAttribute('data-click-id'));
    let exportPromise;
    await React.act(async () => {
      exportPromise = exportClick();
    });
    await waitFor(() => pendingPage2Requests === 1, 'pending page 2 request started');
    // 在分页请求未返回前卸载页面
    await React.act(async () => {
      root.render(null);
    });
    await React.act(async () => {
      pendingPage2Deferred.resolve({
        data: [{ exchange_id: 'ORD_LATE', product_id: 'P9', product_name: '迟到响应', bob_amount: 10, name: '乙', userid: 'u9' }],
        hasMore: false,
        nextCursor: '',
      });
      await exportPromise;
    });
    assert.equal(globalThis.__ORDERS_TEST__.downloads.length, downloadsBefore, 'unmounting Orders must cancel in-flight export download');
  } finally {
    try {
      await React.act(async () => {
        root.unmount();
      });
    } catch {}
    await vite.close();
    fs.rmSync(cacheDir, { recursive: true, force: true });
    delete globalThis.__ORDERS_TEST__;
    dom.restore();
  }
});

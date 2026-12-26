import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  LateOffsetError,
  applyLateOffsetWithOrder,
  clearLateOffsetCache,
  computeLateMinutes,
  computeLateOffsetWindow,
  defaultCallDingtalkApproveCheck,
  getLateOffsetCacheStats,
  listEligibleLateRecordsForOrder,
  parseDingtalkApproveCheckResponse,
  pruneLateOffsetCache,
  reconcilePendingLateOffsets,
  splitDateChunks,
} from '../../src/services/lateOffsetService.js';
import {
  evaluateAttendanceRewardRecord,
  handleCheckinEvent,
  isOnDutyEligible,
} from '../../src/services/attendanceRewardService.js';
import { confirmRedeemInTx } from '../../src/services/redeemService.js';
import { normalizeMallProductInput } from '../../src/services/mallService.js';
import { normalizeLateOffsetSettings } from '../../src/services/systemSettings.js';
import { sendOrQueueNotify } from '../../src/services/notifyOpsService.js';
import { purgeUserBusinessData } from '../../src/services/userDataPurgeService.js';

function createFakeDb({
  order,
  isExternal = false,
  offsets = [],
  settings = { lookbackDays: 14, currentMonthOnly: true },
  notifySettings = null,
  failFinalizeOnce = false,
} = {}) {
  const state = {
    order: order ? { ...order } : null,
    offsets: offsets.map((x, idx) => ({
      id: x.id ?? idx + 1,
      created_at: x.created_at ?? Math.floor(Date.now() / 1000) - 60,
      ...x,
    })),
    nextId: offsets.length + 1,
    audits: [],
    locks: [],
    failFinalizeRemaining: failFinalizeOnce ? 1 : 0,
  };

  const api = {
    state,
    async get(sql, params = []) {
      const s = String(sql);
      if (s.includes('FROM users WHERE userid')) {
        return { source: isExternal ? 'external' : 'dingtalk', name: '测试员工' };
      }
      if (s.includes('FROM system_settings WHERE key')) {
        if (params[0] === 'late_offset_settings') {
          return { value: JSON.stringify(settings) };
        }
        if (params[0] === 'notify_settings' && notifySettings) {
          return { value: JSON.stringify(notifySettings) };
        }
        return null;
      }
      if (s.includes('FROM redeems r')) {
        if (!state.order || state.order.exchange_id !== params[0]) return null;
        const hasPendingOffset = state.offsets.some(
          (x) => x.exchange_id === state.order.exchange_id && x.status === 'pending',
        ) ? 1 : 0;
        return { ...state.order, has_pending_offset: hasPendingOffset };
      }
      if (s.includes('FROM attendance_late_offsets WHERE id = ?')) {
        return state.offsets.find((x) => x.id === params[0]) || null;
      }
      if (s.includes('INSERT INTO attendance_late_offsets')) {
        const [exchangeId, userid, productId, productName, maxMinutes, workDate, punchId, planCheckTime, originalCheckTime, lateMinutes, origResult, approveId] = params;
        const dupExchange = state.offsets.find((x) => x.exchange_id === exchangeId && ['pending', 'succeeded'].includes(x.status));
        const dupPunch = state.offsets.find((x) => x.userid === userid && x.work_date === workDate && x.punch_id === punchId && ['pending', 'succeeded'].includes(x.status));
        if (dupExchange || dupPunch) {
          const err = new Error('duplicate key value violates unique constraint');
          err.code = '23505';
          throw err;
        }
        const row = {
          id: state.nextId++,
          exchange_id: exchangeId,
          userid,
          product_id: productId,
          product_name: productName,
          max_minutes: maxMinutes,
          work_date: workDate,
          punch_id: punchId,
          plan_check_time: planCheckTime,
          original_check_time: originalCheckTime,
          late_minutes: lateMinutes,
          original_time_result: origResult,
          dingtalk_approve_id: approveId,
          dingtalk_request_id: null,
          status: 'pending',
          error_message: null,
          created_at: Math.floor(Date.now() / 1000),
          completed_at: null,
        };
        state.offsets.push(row);
        return { id: row.id };
      }
      return null;
    },
    async all(sql, params = []) {
      const s = String(sql);
      if (s.includes("FROM attendance_late_offsets WHERE userid = ? AND status = 'pending'")) {
        const [userid, exchangeId] = params;
        return state.offsets
          .filter((x) => x.userid === userid && x.status === 'pending' && (!exchangeId || x.exchange_id === exchangeId))
          .map((x) => ({ ...x }));
      }
      if (s.includes('FROM attendance_late_offsets')) {
        const [userid, fromDate] = params;
        return state.offsets.filter((x) => x.userid === userid && x.work_date >= fromDate && ['pending', 'succeeded'].includes(x.status));
      }
      return [];
    },
    async run(sql, params = []) {
      const s = String(sql);
      if (s.includes("SET status = 'failed'")) {
        const [errMsg, id] = params;
        const row = state.offsets.find((x) => x.id === id && x.status === 'pending');
        if (row) { row.status = 'failed'; row.error_message = errMsg; }
        return { changes: row ? 1 : 0 };
      }
      if (s.includes('SET error_message = ? WHERE id = ?')) {
        const [errMsg, id] = params;
        const row = state.offsets.find((x) => x.id === id && x.status === 'pending');
        if (row) { row.error_message = errMsg; }
        return { changes: row ? 1 : 0 };
      }
      if (s.includes('SET dingtalk_request_id = COALESCE')) {
        const [reqId, errMsg, id] = params;
        const row = state.offsets.find((x) => x.id === id && x.status === 'pending');
        if (row) {
          if (reqId) row.dingtalk_request_id = reqId;
          row.error_message = errMsg;
        }
        return { changes: row ? 1 : 0 };
      }
      if (s.includes("SET status = 'succeeded'")) {
        if (state.failFinalizeRemaining > 0) {
          state.failFinalizeRemaining -= 1;
          throw new Error('simulated_db_finalize_failure');
        }
        const [reqId, completedAt, errMsg, id] = params;
        const row = state.offsets.find((x) => x.id === id);
        if (row) {
          row.status = 'succeeded';
          row.dingtalk_request_id = reqId || row.dingtalk_request_id;
          row.completed_at = completedAt;
          row.error_message = errMsg;
        }
        return { changes: row ? 1 : 0 };
      }
      if (s.includes('UPDATE redeems')) {
        const [fulfilledAt, exchangeId, userid] = params;
        if (
          state.order
          && state.order.exchange_id === exchangeId
          && String(state.order.userid) === String(userid)
          && state.order.fulfilled_at == null
        ) {
          state.order.fulfilled_at = fulfilledAt;
          state.order.fulfilled_by = 'system:late_offset';
          state.order.fulfilled_name = '迟到券自动核销';
          return { changes: 1 };
        }
        return { changes: 0 };
      }
      if (s.includes('INSERT INTO audit_logs')) {
        state.audits.push(params);
        return { changes: 1 };
      }
      return { changes: 0 };
    },
    async exec(sql, params = []) {
      if (String(sql).includes('pg_advisory_xact_lock')) {
        state.locks.push(params);
      }
    },
    async transaction(fn) {
      const orderSnapshot = state.order ? { ...state.order } : null;
      const offsetsSnapshot = state.offsets.map((x) => ({ ...x }));
      try {
        return await fn(api);
      } catch (err) {
        state.order = orderSnapshot;
        state.offsets = offsetsSnapshot;
        throw err;
      }
    },
  };
  return api;
}

const ts = (iso) => Date.parse(iso);

test('迟到券窗口计算：默认仅限当月近 14 天且自动按 7 天切片', () => {
  const winMid = computeLateOffsetWindow({ now: ts('2026-12-26T10:00:00+08:00'), lookbackDays: 14, currentMonthOnly: true });
  assert.equal(winMid.fromDate, '2026-12-13');
  assert.equal(winMid.toDate, '2026-12-26');
  assert.deepEqual(splitDateChunks(winMid.fromDate, winMid.toDate, 7), [
    { from: '2026-12-13 00:00:00', to: '2026-12-19 23:59:59' },
    { from: '2026-12-20 00:00:00', to: '2026-12-26 23:59:59' },
  ]);

  const winStart = computeLateOffsetWindow({ now: ts('2026-12-05T10:00:00+08:00'), lookbackDays: 14, currentMonthOnly: true });
  assert.equal(winStart.fromDate, '2026-12-01');
  assert.equal(winStart.toDate, '2026-12-05');

  const winCross = computeLateOffsetWindow({ now: ts('2026-12-05T10:00:00+08:00'), lookbackDays: 14, currentMonthOnly: false });
  assert.equal(winCross.fromDate, '2026-11-22');
});

test('迟到分钟计算与设置/商品参数校验，兼容旧客户端编辑商品保留原迟到抵扣配置', () => {
  assert.equal(computeLateMinutes(ts('2026-12-18T08:30:00+08:00'), ts('2026-12-18T08:36:06+08:00')), 6);
  assert.equal(computeLateMinutes(ts('2026-12-21T08:30:00+08:00'), ts('2026-12-21T08:35:27+08:00')), 5);

  assert.deepEqual(normalizeLateOffsetSettings({ lookbackDays: 99, currentMonthOnly: false }), {
    lookbackDays: 14,
    currentMonthOnly: false,
  });

  const prod = normalizeMallProductInput({
    product_id: 'P1',
    product_name: '迟到券-Plus',
    bob_amount: 300,
    late_offset_enabled: 1,
    late_offset_max_minutes: 20,
  });
  assert.equal(prod.late_offset_enabled, 1);
  assert.equal(prod.late_offset_max_minutes, 20);

  // 旧客户端只改价格/库存且省略迟到抵扣字段：保留已有配置
  const preserved = normalizeMallProductInput(
    { product_id: 'P1', product_name: '迟到券-Plus', bob_amount: 320, stock: 10 },
    { late_offset_enabled: 1, late_offset_max_minutes: 20 },
  );
  assert.equal(preserved.late_offset_enabled, 1);
  assert.equal(preserved.late_offset_max_minutes, 20);

  // 显式传关闭标志时仍可关闭
  const disabled = normalizeMallProductInput(
    { product_id: 'P1', product_name: '迟到券-Plus', bob_amount: 320, late_offset_enabled: 0 },
    { late_offset_enabled: 1, late_offset_max_minutes: 20 },
  );
  assert.equal(disabled.late_offset_enabled, 0);
  assert.equal(disabled.late_offset_max_minutes, null);

  assert.throws(() => normalizeMallProductInput({
    product_id: 'P1',
    product_name: '迟到券-Plus',
    bob_amount: 300,
    late_offset_enabled: 1,
    late_offset_max_minutes: 0,
  }), /late_offset_max_minutes/);
});

test('钉钉补卡接口响应严格校验：必须显式返回 errcode===0，缺失或异常结构视为待确认而非成功', async () => {
  assert.deepEqual(
    parseDingtalkApproveCheckResponse(true, 200, JSON.stringify({ errcode: 0, errmsg: 'ok', request_id: 'req_1' })),
    { ok: true, requestId: 'req_1' },
  );

  // HTTP 200 但缺 errcode -> ambiguous (definitive=false)
  assert.throws(
    () => parseDingtalkApproveCheckResponse(true, 200, JSON.stringify({})),
    (err) => err instanceof LateOffsetError && err.code === 'dingtalk_approve_check_ambiguous' && err.definitive === false,
  );
  assert.throws(
    () => parseDingtalkApproveCheckResponse(true, 200, JSON.stringify({ error: 'unexpected' })),
    (err) => err instanceof LateOffsetError && err.definitive === false,
  );
  assert.throws(
    () => parseDingtalkApproveCheckResponse(true, 200, '<html>502 Bad Gateway</html>'),
    (err) => err instanceof LateOffsetError && err.definitive === false,
  );

  // 明确非零 errcode -> definitive=true
  assert.throws(
    () => parseDingtalkApproveCheckResponse(true, 200, JSON.stringify({ errcode: 40035, errmsg: '考勤已封账' })),
    (err) => err instanceof LateOffsetError && err.definitive === true && err.message.includes('封账'),
  );

  // 直接通过 fetch 桩验证 defaultCallDingtalkApproveCheck 遇到空 JSON 对象不会误判成功
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      if (String(url).includes('/gettoken')) {
        const body = JSON.stringify({ errcode: 0, access_token: 'tok', expires_in: 7200 });
        return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    };
    const db = createFakeDb();
    await assert.rejects(
      () => defaultCallDingtalkApproveCheck(db, { dingtalk: { appKey: 'k_approve_test', appSecret: 's' } }, { userid: 'u1' }),
      (err) => err instanceof LateOffsetError && err.definitive === false,
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('可抵扣迟到列表：只含 Late/SeriousLate，过滤缺卡/APPROVE，高档券向下兼容且标出超限记录', async () => {
  const db = createFakeDb({
    order: {
      exchange_id: 'MALL_PLUS_1',
      userid: 'u_emp',
      product_id: 'P_PLUS',
      product_name: '迟到券-Plus',
      bob_amount: 300,
      fulfilled_at: null,
      late_offset_enabled: 1,
      late_offset_max_minutes: 20,
      is_listed: 0,
    },
    offsets: [
      { exchange_id: 'MALL_OLD', userid: 'u_emp', work_date: '2026-12-18', punch_id: '1001', status: 'succeeded' },
    ],
  });

  const rawRecords = [
    { checkType: 'OnDuty', timeResult: 'Late', sourceType: 'USER', workDate: ts('2026-12-18T00:00:00+08:00'), baseCheckTime: ts('2026-12-18T08:30:00+08:00'), userCheckTime: ts('2026-12-18T08:36:06+08:00'), planId: 1001 },
    { checkType: 'OnDuty', timeResult: 'NotSigned', sourceType: 'SYSTEM', workDate: ts('2026-12-19T00:00:00+08:00'), baseCheckTime: ts('2026-12-19T08:30:00+08:00'), userCheckTime: ts('2026-12-19T08:30:00+08:00'), planId: 1002 },
    { checkType: 'OnDuty', timeResult: 'Late', sourceType: 'APPROVE', workDate: ts('2026-12-20T00:00:00+08:00'), baseCheckTime: ts('2026-12-20T08:30:00+08:00'), userCheckTime: ts('2026-12-20T08:35:00+08:00'), planId: 1003 },
    { checkType: 'OnDuty', timeResult: 'Late', sourceType: 'AUTO_CHECK', workDate: ts('2026-12-21T00:00:00+08:00'), baseCheckTime: ts('2026-12-21T08:30:00+08:00'), userCheckTime: ts('2026-12-21T08:35:27+08:00'), planId: 1004 },
    { checkType: 'OnDuty', timeResult: 'SeriousLate', sourceType: 'USER', workDate: ts('2026-12-22T00:00:00+08:00'), baseCheckTime: ts('2026-12-22T08:30:00+08:00'), userCheckTime: ts('2026-12-22T08:55:10+08:00'), planId: 1005 },
  ];

  const res = await listEligibleLateRecordsForOrder(db, {}, {
    userid: 'u_emp',
    exchangeId: 'MALL_PLUS_1',
    now: ts('2026-12-26T10:00:00+08:00'),
    fetchAttendanceFn: async () => rawRecords,
  });

  assert.equal(res.records.length, 3);
  const byDate = Object.fromEntries(res.records.map((r) => [r.work_date, r]));
  assert.equal(byDate['2026-12-21'].eligible, true);
  assert.equal(byDate['2026-12-21'].late_minutes, 5);
  assert.equal(byDate['2026-12-22'].eligible, false);
  assert.equal(byDate['2026-12-22'].ineligible_reason, 'exceeds_limit');
  assert.equal(byDate['2026-12-18'].eligible, false);
  assert.equal(byDate['2026-12-18'].already_offset, true);
});

test('迟到抵扣闭环与通知契约：明确拒绝释放预占，成功通过真实 sendOrQueueNotify 渲染模板与兜底回执', async () => {
  const baseOrder = {
    exchange_id: 'MALL_MINI_1',
    userid: 'u_emp',
    product_id: 'P_MINI',
    product_name: '迟到券-Mini',
    bob_amount: 100,
    fulfilled_at: null,
    late_offset_enabled: 1,
    late_offset_max_minutes: 10,
    is_listed: 0,
  };
  const db = createFakeDb({
    order: baseOrder,
    notifySettings: {
      enabled: true,
      templates: {
        late_offset: {
          enabled: true,
          title: '【迟到抵扣】{{name}}',
          content: '{{product_name}} 已抵扣 {{work_date}}（迟到 {{late_minutes}} 分钟，原 {{original_check_time}} → {{plan_check_time}}）单号 {{exchange_id}}',
        },
      },
    },
  });
  const lateRec = [
    { checkType: 'OnDuty', timeResult: 'Late', sourceType: 'AUTO_CHECK', workDate: ts('2026-12-21T00:00:00+08:00'), baseCheckTime: ts('2026-12-21T08:30:00+08:00'), userCheckTime: ts('2026-12-21T08:35:27+08:00'), planId: 2001 },
  ];

  // 1. 钉钉明确业务拒绝 (definitive: true) -> 订单保持待核销，抵扣记录标 failed，可重试
  await assert.rejects(
    () => applyLateOffsetWithOrder(db, { serverBaseUrl: 'https://b.achord.cn' }, {
      userid: 'u_emp',
      exchangeId: 'MALL_MINI_1',
      workDate: '2026-12-21',
      punchId: '2001',
      now: ts('2026-12-26T10:00:00+08:00'),
      fetchAttendanceFn: async () => lateRec,
      approveCheckFn: async () => {
        throw new LateOffsetError('dingtalk_approve_check_failed', '该日期考勤已封账，无法抵扣', 502, { definitive: true });
      },
      notifyFn: null,
    }),
    /封账/,
  );
  assert.equal(db.state.order.fulfilled_at, null, '钉钉明确失败后订单不得被核销');
  assert.equal(db.state.offsets[0].status, 'failed');

  // 2. 重试成功 -> 验证传入 notifyFn 的参数完全符合 sendOrQueueNotify 契约，且模板与无模板兜底均能正确渲染
  const sentDingtalk = [];
  const capturedNotifyArgs = [];
  const okRes = await applyLateOffsetWithOrder(db, { serverBaseUrl: 'https://b.achord.cn' }, {
    userid: 'u_emp',
    exchangeId: 'MALL_MINI_1',
    workDate: '2026-12-21',
    punchId: '2001',
    now: ts('2026-12-26T10:00:00+08:00'),
    fetchAttendanceFn: async () => lateRec,
    approveCheckFn: async (payload) => {
      sentDingtalk.push(payload);
      return { ok: true, requestId: 'req_ok_1' };
    },
    notifyFn: async (msg) => { capturedNotifyArgs.push(msg); },
  });

  assert.equal(okRes.status, 'fulfilled');
  assert.equal(sentDingtalk.length, 1);
  assert.equal(sentDingtalk[0].user_check_time, '2026-12-21 08:30:00');
  assert.equal(sentDingtalk[0].punch_id, 2001);
  assert.equal(sentDingtalk[0].approve_id, 'MALL_MINI_1');
  assert.ok(db.state.order.fulfilled_at > 0);
  assert.equal(db.state.order.fulfilled_by, 'system:late_offset');
  assert.ok(db.state.locks.some((l) => l[0] === 'u_emp' && l[1] === '2026-12-21'), '必须参与 (userid, work_date) 槽位锁');

  assert.equal(capturedNotifyArgs.length, 1);
  const notifyCall = capturedNotifyArgs[0];
  assert.equal(notifyCall.event, 'late_offset');
  assert.equal(notifyCall.variables.late_minutes, 5);
  assert.equal(notifyCall.variables.product_name, '迟到券-Mini');
  assert.ok(typeof notifyCall.title === 'string' && notifyCall.title.includes('迟到券已自动核销'));
  assert.ok(Array.isArray(notifyCall.lines) && notifyCall.lines.length >= 4);

  // 使用真实 sendOrQueueNotify 验证（有模板 + 无模板兜底）
  const sentContents = [];
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url, opts) => {
      const u = String(url);
      if (u.includes('/oauth2/accessToken')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ accessToken: 't', expireIn: 7200 }) };
      }
      if (u.includes('/oToMessages/batchSend')) {
        const body = JSON.parse(opts.body);
        const param = JSON.parse(body.msgParam);
        sentContents.push(param.content);
        return { ok: true, status: 200, text: async () => JSON.stringify({ processQueryKey: 'q1' }) };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    };
    const fakeCfg = { dingtalk: { appKey: 'k_notify_tpl', appSecret: 's', robotCode: 'rc1' } };
    const rTpl = await sendOrQueueNotify({ ...notifyCall, db, cfg: fakeCfg, awaitNotify: true });
    assert.equal(rTpl.ok, true);
    assert.match(sentContents[0], /迟到券-Mini 已抵扣 2026-12-21（迟到 5 分钟，原 08:35 → 08:30）单号 MALL_MINI_1/);

    // 无 late_offset 模板时走 title + lines 兜底
    const noTplDb = createFakeDb({ order: baseOrder, notifySettings: { enabled: true, templates: {} } });
    const rFallback = await sendOrQueueNotify({ ...notifyCall, db: noTplDb, cfg: fakeCfg, awaitNotify: true });
    assert.equal(rFallback.ok, true);
    assert.match(sentContents[1], /迟到券已自动核销/);
    assert.match(sentContents[1], /订单号：MALL_MINI_1/);
  } finally {
    globalThis.fetch = origFetch;
  }

  // 3. 外部账号被拒绝
  const extDb = createFakeDb({ order: baseOrder, isExternal: true });
  await assert.rejects(
    () => listEligibleLateRecordsForOrder(extDb, {}, { userid: 'ext_1', exchangeId: 'MALL_MINI_1' }),
    (err) => err instanceof LateOffsetError && err.status === 403,
  );
});

test('不确定失败保留 pending 预占，并由 getupdatedata 对账收口（确认成功幂等核销 / 确认未生效释放预占 / 阶段3落盘失败恢复）', async () => {
  const baseOrder = {
    exchange_id: 'MALL_REC_1',
    userid: 'u_rec',
    product_id: 'P_MINI',
    product_name: '迟到券-Mini',
    bob_amount: 100,
    fulfilled_at: null,
    late_offset_enabled: 1,
    late_offset_max_minutes: 10,
    is_listed: 0,
  };
  const lateRec = [
    { checkType: 'OnDuty', timeResult: 'Late', sourceType: 'AUTO_CHECK', workDate: ts('2026-12-21T00:00:00+08:00'), baseCheckTime: ts('2026-12-21T08:30:00+08:00'), userCheckTime: ts('2026-12-21T08:35:00+08:00'), planId: 3001 },
  ];

  // 场景 A：网络中断（非明确拒绝）-> 必须保留 pending 预占，不得释放或核销
  const dbA = createFakeDb({ order: baseOrder });
  await assert.rejects(
    () => applyLateOffsetWithOrder(dbA, {}, {
      userid: 'u_rec',
      exchangeId: 'MALL_REC_1',
      workDate: '2026-12-21',
      punchId: '3001',
      now: ts('2026-12-26T10:00:00+08:00'),
      fetchAttendanceFn: async () => lateRec,
      approveCheckFn: async () => { throw new Error('socket hang up'); },
      notifyFn: null,
    }),
    (err) => err instanceof LateOffsetError && err.status === 503 && err.definitive === false,
  );
  assert.equal(dbA.state.offsets[0].status, 'pending', '不确定错误必须保留 pending 预占');
  assert.equal(dbA.state.order.fulfilled_at, null);

  // 对账发现钉钉已通过该审批 -> 自动幂等完成核销与状态落盘
  const recA = await reconcilePendingLateOffsets(dbA, {}, {
    userid: 'u_rec',
    getUpdateDataFn: async () => ({
      approve_list: [{ procInst_id: 'MALL_REC_1', biz_type: 4 }],
      attendance_result_list: [{ plan_id: 3001, source_type: 'APPROVE', time_result: 'Normal' }],
    }),
    notifyFn: null,
  });
  assert.equal(recA.reconciled[0].outcome, 'succeeded');
  assert.equal(dbA.state.offsets[0].status, 'succeeded');
  assert.ok(dbA.state.order.fulfilled_at > 0);

  // 场景 B：对账发现钉钉记录仍是未修正的 Late/AUTO_CHECK -> 安全释放预占
  const dbB = createFakeDb({
    order: { ...baseOrder, exchange_id: 'MALL_REC_2' },
    offsets: [{
      exchange_id: 'MALL_REC_2',
      userid: 'u_rec',
      product_id: 'P_MINI',
      product_name: '迟到券-Mini',
      max_minutes: 10,
      work_date: '2026-12-21',
      punch_id: '3002',
      plan_check_time: '2026-12-21 08:30:00',
      original_check_time: '2026-12-21 08:36:00',
      late_minutes: 6,
      dingtalk_approve_id: 'MALL_REC_2',
      status: 'pending',
      error_message: 'ambiguous:timeout',
    }],
  });
  const recB = await reconcilePendingLateOffsets(dbB, {}, {
    userid: 'u_rec',
    getUpdateDataFn: async () => ({
      approve_list: [],
      attendance_result_list: [{ plan_id: 3002, source_type: 'AUTO_CHECK', time_result: 'Late' }],
    }),
    notifyFn: null,
  });
  assert.equal(recB.reconciled[0].outcome, 'released');
  assert.equal(dbB.state.offsets[0].status, 'failed');
  assert.equal(dbB.state.offsets[0].error_message, 'reconciled_not_applied');
  assert.equal(dbB.state.order.fulfilled_at, null);

  // 场景 C：钉钉成功后阶段 3 数据库落盘失败 -> 保留 pending 且记 finalize_failed，下次对账直接幂等完成
  const dbC = createFakeDb({ order: { ...baseOrder, exchange_id: 'MALL_REC_3' }, failFinalizeOnce: true });
  await assert.rejects(
    () => applyLateOffsetWithOrder(dbC, {}, {
      userid: 'u_rec',
      exchangeId: 'MALL_REC_3',
      workDate: '2026-12-21',
      punchId: '3001',
      now: ts('2026-12-26T10:00:00+08:00'),
      fetchAttendanceFn: async () => lateRec,
      approveCheckFn: async () => ({ ok: true, requestId: 'req_c' }),
      notifyFn: null,
    }),
    (err) => err instanceof LateOffsetError && err.code === 'late_offset_finalize_pending',
  );
  assert.equal(dbC.state.offsets[0].status, 'pending');
  assert.match(dbC.state.offsets[0].error_message, /^finalize_failed:/);

  const recC = await reconcilePendingLateOffsets(dbC, {}, {
    userid: 'u_rec',
    getUpdateDataFn: async () => { throw new Error('should not even need dingtalk query for finalize_failed'); },
    notifyFn: null,
  });
  assert.equal(recC.reconciled[0].outcome, 'succeeded');
  assert.equal(dbC.state.offsets[0].status, 'succeeded');
  assert.ok(dbC.state.order.fulfilled_at > 0);
});

test('防并发双花与转售冲突：pending 抵扣阻止扫码核销，终态冲突绝不误消费买家订单', async () => {
  // 1. confirmRedeemInTx 在存在 pending 抵扣时必须拒绝核销
  const redeemMockDb = {
    async get(sql) {
      const s = String(sql);
      if (s.includes('FROM users WHERE userid')) {
        return { userid: 'u1' };
      }
      if (s.includes('FROM redeems WHERE exchange_id')) {
        return { exchange_id: 'MALL_LOCK_1', userid: 'u1', product_id: 'P1', bob_amount: 100, fulfilled_at: null };
      }
      if (s.includes('FROM mall_order_listings')) return null;
      if (s.includes('FROM attendance_late_offsets')) return { id: 9 };
      return null;
    },
    async run() { return { changes: 1 }; },
  };
  await assert.rejects(
    () => confirmRedeemInTx(redeemMockDb, {
      exchangeId: 'MALL_LOCK_1',
      userid: 'u1',
      productId: 'P1',
      bobAmount: 100,
    }),
    /order has pending late offset/,
  );

  // 2. 若钉钉通过后发生订单所有权变更，落盘绝不能核销新买家订单，而是记 succeeded + conflict 审计并抛 409
  const dbConflict = createFakeDb({
    order: {
      exchange_id: 'MALL_CONF_1',
      userid: 'u_seller',
      product_id: 'P_MINI',
      product_name: '迟到券-Mini',
      bob_amount: 100,
      fulfilled_at: null,
      late_offset_enabled: 1,
      late_offset_max_minutes: 10,
      is_listed: 0,
    },
  });
  const lateRec = [
    { checkType: 'OnDuty', timeResult: 'Late', sourceType: 'AUTO_CHECK', workDate: ts('2026-12-21T00:00:00+08:00'), baseCheckTime: ts('2026-12-21T08:30:00+08:00'), userCheckTime: ts('2026-12-21T08:35:00+08:00'), planId: 4001 },
  ];
  await assert.rejects(
    () => applyLateOffsetWithOrder(dbConflict, {}, {
      userid: 'u_seller',
      exchangeId: 'MALL_CONF_1',
      workDate: '2026-12-21',
      punchId: '4001',
      now: ts('2026-12-26T10:00:00+08:00'),
      fetchAttendanceFn: async () => lateRec,
      approveCheckFn: async () => {
        // 模拟外部并发把订单转给新买家
        dbConflict.state.order.userid = 'u_buyer';
        return { ok: true, requestId: 'req_conf' };
      },
      notifyFn: null,
    }),
    (err) => err instanceof LateOffsetError && err.code === 'order_state_conflict' && err.status === 409,
  );
  assert.equal(dbConflict.state.order.userid, 'u_buyer');
  assert.equal(dbConflict.state.order.fulfilled_at, null, '不得误核销新买家订单');
  assert.equal(dbConflict.state.offsets[0].status, 'succeeded', '钉钉已生效，需保留 succeeded 防刷奖励与防重复抵扣');
  assert.match(dbConflict.state.offsets[0].error_message, /^order_conflict:owner_changed/);
});

test('打卡奖励与迟到抵扣串行协调：pending 期间暂缓发奖，明确失败后重判可正常发奖，成功则永久跳过', async () => {
  const settings = { enabled: true, workStartTime: '08:30', lateGraceMinutes: 0, onlyCheckin: true, departmentMode: 'all', rewardMin: 5, rewardMax: 5, maxPerDay: 1 };
  const approveRecord = {
    userId: 'u_emp',
    checkType: 'OnDuty',
    timeResult: 'Normal',
    sourceType: 'APPROVE',
    userCheckTime: ts('2026-12-18T08:30:00+08:00'),
  };
  assert.equal(evaluateAttendanceRewardRecord(settings, approveRecord, { name: '测试员工' }).reason, 'skipped_approve_source');
  assert.equal(isOnDutyEligible({ userid: 'u_emp', check_time_ms: ts('2026-12-18T08:30:00+08:00'), check_type: 'on_duty', check_total_min: 510, source_type: 'APPROVE', time_result: 'Normal' }, settings).skipReason, 'skipped_approve_source');

  // 构造支持打卡奖励事务的桩 DB
  let offsetStatus = 'pending';
  let rewardRow = null;
  let balance = 0;
  const locks = [];
  const rewardDb = {
    async get(sql, params = []) {
      const s = String(sql);
      if (s.includes('system_settings')) return { value: JSON.stringify(settings) };
      if (s.includes('FROM users WHERE userid')) return { userid: 'u_ser', name: '张三' };
      if (s.includes('FROM attendance_reward_records') && s.includes('COUNT(*)')) {
        return { cnt: rewardRow?.status === 'rewarded' ? 1 : 0 };
      }
      if (s.includes('FROM attendance_reward_records')) return rewardRow ? { ...rewardRow } : null;
      if (s.includes('FROM attendance_late_offsets')) {
        if (offsetStatus === 'pending' || offsetStatus === 'succeeded') {
          return { id: 1, status: offsetStatus };
        }
        return null;
      }
      if (s.includes('FROM accounts')) return { balance };
      return null;
    },
    async run(sql, params = []) {
      const s = String(sql);
      if (s.includes('UPDATE accounts SET balance = balance +')) {
        balance += Number(params[0] || 0);
        return { changes: 1 };
      }
      if (s.includes('INSERT INTO attendance_reward_records')) {
        if (!rewardRow) {
          rewardRow = { id: 1, userid: params[0], work_date: params[2], check_time_ms: params[3], status: 'pending', skip_reason: null };
        }
        return { changes: 1 };
      }
      if (s.includes('UPDATE attendance_reward_records SET')) {
        // 解析动态 SET 字段
        const setPart = s.slice(s.indexOf('SET') + 3, s.indexOf(', updated_at'));
        const cols = setPart.split(',').map((c) => c.trim().split('=')[0].trim());
        cols.forEach((col, i) => { rewardRow[col] = params[i]; });
        return { changes: 1 };
      }
      return { changes: 1 };
    },
    async exec(sql, params = []) {
      if (String(sql).includes('pg_advisory_xact_lock')) locks.push(params);
    },
    async transaction(fn) { return await fn(rewardDb); },
  };

  const normalCheckin = {
    userId: 'u_ser',
    checkType: 'OnDuty',
    timeResult: 'Normal',
    sourceType: 'USER',
    userCheckTime: ts('2026-12-21T08:15:00+08:00'),
  };

  // 1. 存在 pending 抵扣 -> 暂缓发奖 (deferred_late_offset_pending)
  await handleCheckinEvent(rewardDb, {}, { data: normalCheckin });
  assert.equal(rewardRow.status, 'skipped');
  assert.equal(rewardRow.skip_reason, 'deferred_late_offset_pending');
  assert.equal(balance, 0);
  assert.ok(locks.some((l) => l[0] === 'u_ser' && l[1] === '2026-12-21'));

  // 2. 抵扣明确失败后重放 -> 重新判定并正常发放奖励
  offsetStatus = 'failed';
  await handleCheckinEvent(rewardDb, {}, { data: normalCheckin });
  assert.equal(rewardRow.status, 'rewarded');
  assert.equal(balance, 5);
});

test('缓存按用户复合键失效、过期驱逐与容量上限控制', async () => {
  clearLateOffsetCache();
  const db = createFakeDb({
    order: {
      exchange_id: 'MALL_CACHE_1',
      userid: 'u_c1',
      product_id: 'P_MINI',
      product_name: '迟到券-Mini',
      bob_amount: 100,
      fulfilled_at: null,
      late_offset_enabled: 1,
      late_offset_max_minutes: 10,
      is_listed: 0,
    },
  });

  // 通过默认缓存路径写入（mock globalThis.fetch）
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/gettoken')) {
        const body = JSON.stringify({ errcode: 0, access_token: 'tok', expires_in: 7200 });
        return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ errcode: 0, recordresult: [], hasMore: false }) };
    };
    const cfg = { dingtalk: { appKey: 'k_cache_test', appSecret: 's' } };
    // 跨午夜 20 秒内两次查询，为同一用户产生两个未过期的不同日期区间复合键
    await listEligibleLateRecordsForOrder(db, cfg, { userid: 'u_c1', exchangeId: 'MALL_CACHE_1', now: ts('2026-12-25T23:59:50+08:00') });
    await listEligibleLateRecordsForOrder(db, cfg, { userid: 'u_c1', exchangeId: 'MALL_CACHE_1', now: ts('2026-12-26T00:00:10+08:00') });

    const db2 = createFakeDb({ order: { ...db.state.order, exchange_id: 'MALL_CACHE_2', userid: 'u_c2' } });
    await listEligibleLateRecordsForOrder(db2, cfg, { userid: 'u_c2', exchangeId: 'MALL_CACHE_2', now: ts('2026-12-26T00:00:15+08:00') });

    assert.equal(getLateOffsetCacheStats().size, 3);
    // 清理 u_c1 应清除其全部日期区间复合键，不影响 u_c2
    clearLateOffsetCache('u_c1');
    assert.deepEqual(getLateOffsetCacheStats().keys, ['u_c2:2026-12-13:2026-12-26']);

    // 容量上限淘汰最旧项
    await listEligibleLateRecordsForOrder(db, cfg, { userid: 'u_c1', exchangeId: 'MALL_CACHE_1', now: ts('2026-12-26T00:00:20+08:00') });
    assert.equal(getLateOffsetCacheStats().size, 2);
    pruneLateOffsetCache(ts('2026-12-26T00:00:25+08:00'), { maxEntries: 1 });
    assert.deepEqual(getLateOffsetCacheStats().keys, ['u_c1:2026-12-13:2026-12-26']);

    // 超过 TTL 后自动驱逐
    pruneLateOffsetCache(ts('2026-12-26T00:02:00+08:00'));
    assert.equal(getLateOffsetCacheStats().size, 0);
  } finally {
    globalThis.fetch = origFetch;
    clearLateOffsetCache();
  }
});

test('用户数据清理同步清除 attendance_late_offsets 与缓存，并按序加锁', async () => {
  const executedSql = [];
  const tx = {
    async all(sql, params) {
      executedSql.push({ sql: String(sql), params });
      if (String(sql).includes('SELECT DISTINCT userid, work_date')) {
        return [{ userid: 'u_del', work_date: '2026-12-21' }];
      }
      return [];
    },
    async get(sql, params) {
      executedSql.push({ sql: String(sql), params });
      return { locked: 1 };
    },
    async run(sql, params) {
      executedSql.push({ sql: String(sql), params });
      if (String(sql).includes('DELETE FROM attendance_late_offsets')) return { changes: 2 };
      return { changes: 0 };
    },
    async exec(sql, params) {
      executedSql.push({ sql: String(sql), params });
    },
  };

  const out = await purgeUserBusinessData(tx, ['u_del']);
  assert.equal(out.counts.attendance_late_offsets, 2);
  const redeemsLockIdx = executedSql.findIndex((x) => x.sql.includes('SELECT exchange_id FROM redeems') && x.sql.includes('FOR UPDATE'));
  const slotLockIdx = executedSql.findIndex((x) => x.sql.includes('pg_advisory_xact_lock') && x.params?.[0] === 'u_del');
  const offsetLockIdx = executedSql.findIndex((x) => x.sql.includes('SELECT id FROM attendance_late_offsets') && x.sql.includes('FOR UPDATE'));
  const accountsLockIdx = executedSql.findIndex((x) => x.sql.includes('SELECT userid FROM accounts') && x.sql.includes('FOR UPDATE'));
  const deleteIdx = executedSql.findIndex((x) => x.sql.includes('DELETE FROM attendance_late_offsets'));
  assert.ok(redeemsLockIdx >= 0 && slotLockIdx > redeemsLockIdx && offsetLockIdx > slotLockIdx && accountsLockIdx > offsetLockIdx && deleteIdx > accountsLockIdx);
});

test('路由、备份与前端静态安全约束：订单归属限制、市场拦截、备份导出恢复与提交中 UI 锁定', () => {
  const mallRoute = readFileSync(fileURLToPath(new URL('../../src/routes/mall.js', import.meta.url)), 'utf8');
  const redeemRoute = readFileSync(fileURLToPath(new URL('../../src/routes/redeem.js', import.meta.url)), 'utf8');
  const adminRoute = readFileSync(fileURLToPath(new URL('../../src/routes/admin/index.js', import.meta.url)), 'utf8');
  const backupRoute = readFileSync(fileURLToPath(new URL('../../src/routes/admin/backupRoutes.js', import.meta.url)), 'utf8');
  const mallJs = readFileSync(fileURLToPath(new URL('../../src/pages/assets/mall.js', import.meta.url)), 'utf8');

  // 订单历史仅向原抵扣员工展示回执
  assert.match(mallRoute, /ON lo\.exchange_id = r\.exchange_id AND lo\.userid = r\.userid AND lo\.status = 'succeeded'/);
  // 市场上架与购买均拦截 pending/succeeded 抵扣
  assert.equal((mallRoute.match(/order has pending late offset/g) || []).length >= 4, true);
  // 扫码核销与后台核销均返回 409
  assert.match(redeemRoute, /message === 'order has pending late offset'[\s\S]*?status\(409\)/);
  assert.match(adminRoute, /message === 'order has pending late offset'[\s\S]*?status\(409\)/);
  // 后台编辑商品先查旧记录再调用 normalizeMallProductInput
  assert.match(adminRoute, /normalizeMallProductInput\(req\.body \|\| \{\}, exists \|\| null\)/);
  // 备份覆盖 FULL_TABLES、preflight、deleteOrder 与 restore + bumpSerial
  assert.match(backupRoute, /'attendance_reward_records',\s*'attendance_late_offsets'/);
  assert.match(backupRoute, /INSERT INTO attendance_late_offsets/);
  assert.match(backupRoute, /bumpSerial\(tx, 'attendance_late_offsets'\)/);
  // 前端提交中锁定关闭、刷新及备选操作，并按 submittedExchangeId 隔离异步收尾
  assert.match(mallJs, /syncLateOffsetActionDisabled\(\)/);
  assert.match(mallJs, /const submittedExchangeId = String\(order\.exchange_id\)/);
  assert.match(mallJs, /btnLateOffsetShowQr[\s\S]*?if \(state\.lateOffsetBusy\) return;/);
  assert.match(mallJs, /btnLateOffsetMarket[\s\S]*?if \(state\.lateOffsetBusy\) return;/);
  assert.match(mallJs, /btnLateOffsetRefund[\s\S]*?if \(state\.lateOffsetBusy\) return;/);
});

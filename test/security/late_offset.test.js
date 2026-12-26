import test from 'node:test';
import assert from 'node:assert/strict';

import {
  LateOffsetError,
  applyLateOffsetWithOrder,
  computeLateMinutes,
  computeLateOffsetWindow,
  listEligibleLateRecordsForOrder,
  splitDateChunks,
} from '../../src/services/lateOffsetService.js';
import { evaluateAttendanceRewardRecord, isOnDutyEligible } from '../../src/services/attendanceRewardService.js';
import { normalizeMallProductInput } from '../../src/services/mallService.js';
import { normalizeLateOffsetSettings } from '../../src/services/systemSettings.js';

function createFakeDb({
  order,
  isExternal = false,
  offsets = [],
  settings = { lookbackDays: 14, currentMonthOnly: true },
} = {}) {
  const state = {
    order: order ? { ...order } : null,
    offsets: offsets.map((x, idx) => ({ id: idx + 1, ...x })),
    nextId: offsets.length + 1,
    audits: [],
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
        return null;
      }
      if (s.includes('FROM redeems r')) {
        if (!state.order || state.order.exchange_id !== params[0]) return null;
        return { ...state.order };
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
          status: 'pending',
        };
        state.offsets.push(row);
        return { id: row.id };
      }
      return null;
    },
    async all(sql, params = []) {
      const s = String(sql);
      if (s.includes('FROM attendance_late_offsets')) {
        const [userid, fromDate] = params;
        return state.offsets.filter((x) => x.userid === userid && x.work_date >= fromDate && ['pending', 'succeeded'].includes(x.status));
      }
      return [];
    },
    async run(sql, params = []) {
      const s = String(sql);
      if (s.includes("UPDATE attendance_late_offsets SET status = 'failed'")) {
        const [errMsg, id] = params;
        const row = state.offsets.find((x) => x.id === id);
        if (row) { row.status = 'failed'; row.error_message = errMsg; }
        return { changes: row ? 1 : 0 };
      }
      if (s.includes("SET status = 'succeeded'")) {
        const [reqId, completedAt, id] = params;
        const row = state.offsets.find((x) => x.id === id);
        if (row) { row.status = 'succeeded'; row.dingtalk_request_id = reqId; row.completed_at = completedAt; }
        return { changes: row ? 1 : 0 };
      }
      if (s.includes('UPDATE redeems')) {
        const [fulfilledAt, exchangeId] = params;
        if (state.order && state.order.exchange_id === exchangeId && state.order.fulfilled_at == null) {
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
    async exec() {},
    async transaction(fn) {
      return await fn(api);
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

  // 月初第 5 天且 currentMonthOnly=true 时，不得跨入上月
  const winStart = computeLateOffsetWindow({ now: ts('2026-12-05T10:00:00+08:00'), lookbackDays: 14, currentMonthOnly: true });
  assert.equal(winStart.fromDate, '2026-12-01');
  assert.equal(winStart.toDate, '2026-12-05');

  // 允许跨月时可回到上月
  const winCross = computeLateOffsetWindow({ now: ts('2026-12-05T10:00:00+08:00'), lookbackDays: 14, currentMonthOnly: false });
  assert.equal(winCross.fromDate, '2026-11-22');
});

test('迟到分钟计算与设置/商品参数校验', () => {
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

  assert.throws(() => normalizeMallProductInput({
    product_id: 'P1',
    product_name: '迟到券-Plus',
    bob_amount: 300,
    late_offset_enabled: 1,
    late_offset_max_minutes: 0,
  }), /late_offset_max_minutes/);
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
    // 已抵扣的迟到
    { checkType: 'OnDuty', timeResult: 'Late', sourceType: 'USER', workDate: ts('2026-12-18T00:00:00+08:00'), baseCheckTime: ts('2026-12-18T08:30:00+08:00'), userCheckTime: ts('2026-12-18T08:36:06+08:00'), planId: 1001 },
    // 缺卡：应过滤
    { checkType: 'OnDuty', timeResult: 'NotSigned', sourceType: 'SYSTEM', workDate: ts('2026-12-19T00:00:00+08:00'), baseCheckTime: ts('2026-12-19T08:30:00+08:00'), userCheckTime: ts('2026-12-19T08:30:00+08:00'), planId: 1002 },
    // 审批来源：应过滤
    { checkType: 'OnDuty', timeResult: 'Late', sourceType: 'APPROVE', workDate: ts('2026-12-20T00:00:00+08:00'), baseCheckTime: ts('2026-12-20T08:30:00+08:00'), userCheckTime: ts('2026-12-20T08:35:00+08:00'), planId: 1003 },
    // 可向下兼容抵扣（5 分钟 <= 20 分钟）
    { checkType: 'OnDuty', timeResult: 'Late', sourceType: 'AUTO_CHECK', workDate: ts('2026-12-21T00:00:00+08:00'), baseCheckTime: ts('2026-12-21T08:30:00+08:00'), userCheckTime: ts('2026-12-21T08:35:27+08:00'), planId: 1004 },
    // 超出 Plus 20 分钟上限（25 分钟）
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

test('迟到抵扣闭环：钉钉失败时不核销且可重试，成功后原子核销并发机器人通知，外部账号被拒', async () => {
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
  const db = createFakeDb({ order: baseOrder });
  const lateRec = [
    { checkType: 'OnDuty', timeResult: 'Late', sourceType: 'AUTO_CHECK', workDate: ts('2026-12-21T00:00:00+08:00'), baseCheckTime: ts('2026-12-21T08:30:00+08:00'), userCheckTime: ts('2026-12-21T08:35:27+08:00'), planId: 2001 },
  ];

  // 1. 钉钉调用失败 -> 订单必须保持待核销，抵扣记录标 failed
  await assert.rejects(
    () => applyLateOffsetWithOrder(db, { serverBaseUrl: 'https://b.achord.cn' }, {
      userid: 'u_emp',
      exchangeId: 'MALL_MINI_1',
      workDate: '2026-12-21',
      punchId: '2001',
      now: ts('2026-12-26T10:00:00+08:00'),
      fetchAttendanceFn: async () => lateRec,
      approveCheckFn: async () => { throw new LateOffsetError('dingtalk_approve_check_failed', '该日期考勤已封账，无法抵扣', 502); },
      notifyFn: null,
    }),
    /封账/,
  );
  assert.equal(db.state.order.fulfilled_at, null, '钉钉失败后订单不得被核销');
  assert.equal(db.state.offsets[0].status, 'failed');

  // 2. 重试成功 -> 钉钉收到准点时间，订单被核销，机器人通知发出
  const sentDingtalk = [];
  const sentNotifies = [];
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
    notifyFn: async (msg) => { sentNotifies.push(msg); },
  });

  assert.equal(okRes.status, 'fulfilled');
  assert.equal(sentDingtalk.length, 1);
  assert.equal(sentDingtalk[0].user_check_time, '2026-12-21 08:30:00');
  assert.equal(sentDingtalk[0].punch_id, 2001);
  assert.equal(sentDingtalk[0].approve_id, 'MALL_MINI_1');
  assert.ok(db.state.order.fulfilled_at > 0);
  assert.equal(db.state.order.fulfilled_by, 'system:late_offset');
  assert.equal(sentNotifies.length, 1);
  assert.equal(sentNotifies[0].event, 'late_offset');
  assert.equal(sentNotifies[0].vars.late_minutes, 5);

  // 3. 外部账号被拒绝
  const extDb = createFakeDb({ order: baseOrder, isExternal: true });
  await assert.rejects(
    () => listEligibleLateRecordsForOrder(extDb, {}, { userid: 'ext_1', exchangeId: 'MALL_MINI_1' }),
    (err) => err instanceof LateOffsetError && err.status === 403,
  );
});

test('防刷打卡奖励：sourceType=APPROVE（含迟到券补卡修正）不会获得早起打卡奖励', () => {
  const settings = { enabled: true, workStartTime: '08:30', lateGraceMinutes: 0, onlyCheckin: true, departmentMode: 'all' };
  const approveRecord = {
    userId: 'u_emp',
    checkType: 'OnDuty',
    timeResult: 'Normal',
    sourceType: 'APPROVE',
    userCheckTime: ts('2026-12-18T08:30:00+08:00'),
  };
  const evalRes = evaluateAttendanceRewardRecord(settings, approveRecord, { name: '测试员工' });
  assert.equal(evalRes.wouldReward, false);
  assert.equal(evalRes.reason, 'skipped_approve_source');

  const direct = isOnDutyEligible({ userid: 'u_emp', check_time_ms: ts('2026-12-18T08:30:00+08:00'), check_type: 'on_duty', check_total_min: 510, source_type: 'APPROVE', time_result: 'Normal' }, settings);
  assert.equal(direct.ok, false);
  assert.equal(direct.skipReason, 'skipped_approve_source');
});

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
  defaultFetchDingtalkAttendance,
  defaultFetchDingtalkUpdateData,
  getLateOffsetCacheStats,
  listEligibleLateRecordsForOrder,
  parseCanonicalPunchId,
  parseDingtalkApproveCheckResponse,
  parseExplicitErrcode,
  pruneLateOffsetCache,
  raceWithDeadline,
  reconcileAllPendingLateOffsets,
  reconcilePendingLateOffsets,
  resetReconcileAttemptOrder,
  sanitizePersistedOffsetError,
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
import {
  registerAdminBackupRoutes,
  restoreLateOffsetsInTx,
  validateBackupProductLateOffset,
  validateLateOffsetRowPreflight,
} from '../../src/routes/admin/backupRoutes.js';

function createFakeDb({
  order,
  isExternal = false,
  offsets = [],
  settings = { lookbackDays: 14, currentMonthOnly: true },
  notifySettings = null,
  failFinalizeOnce = false,
  onLockOrder = null,
  onAcquireAttendanceLock = null,
} = {}) {
  const state = {
    order: order ? { ...order } : null,
    settings: { ...settings },
    offsets: offsets.map((x, idx) => ({
      id: x.id ?? idx + 1,
      created_at: x.created_at ?? Math.floor(Date.now() / 1000) - 120,
      original_time_result: x.original_time_result ?? 'Late',
      ...x,
    })),
    nextId: offsets.length + 1,
    audits: [],
    locks: [],
    queries: [],
    failFinalizeRemaining: failFinalizeOnce ? 1 : 0,
  };

  const api = {
    state,
    async get(sql, params = []) {
      const s = String(sql);
      state.queries.push({ op: 'get', sql: s, params });
      if (s.includes('FROM users WHERE userid')) {
        return { source: isExternal ? 'external' : 'dingtalk', name: '测试员工' };
      }
      if (s.includes('FROM system_settings WHERE key')) {
        if (params[0] === 'late_offset_settings') {
          return { value: JSON.stringify(state.settings) };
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
      if (s.includes('FROM redeems') && s.includes('FOR UPDATE')) {
        if (!state.order || state.order.exchange_id !== params[0]) return null;
        if (typeof onLockOrder === 'function') onLockOrder(state);
        return { ...state.order };
      }
      if (s.includes('FROM mall_order_listings')) {
        if (state.order && state.order.exchange_id === params[0] && Number(state.order.is_listed || 0) === 1) {
          return { listing_id: 'L_ACTIVE' };
        }
        return null;
      }
      if (s.includes('FROM mall_products')) {
        if (!state.order) return null;
        return {
          product_id: state.order.product_id,
          product_name: state.order.product_name,
          late_offset_enabled: state.order.late_offset_enabled,
          late_offset_max_minutes: state.order.late_offset_max_minutes,
        };
      }
      if (s.includes('FROM attendance_late_offsets') && s.includes('WHERE id = ?')) {
        return state.offsets.find((x) => x.id === params[0]) || null;
      }
      if (s.includes('FROM attendance_late_offsets') && s.includes('WHERE exchange_id = ?')) {
        return state.offsets.find((x) => x.exchange_id === params[0] && ['pending', 'succeeded'].includes(x.status)) || null;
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
        return { id: row.id, created_at: row.created_at };
      }
      return null;
    },
    async all(sql, params = []) {
      const s = String(sql);
      state.queries.push({ op: 'all', sql: s, params });
      if (s.includes('SELECT DISTINCT userid FROM attendance_late_offsets')) {
        const users = [...new Set(state.offsets.filter((x) => x.status === 'pending').map((x) => x.userid))].sort();
        return users.slice(0, Number(params[0] || users.length)).map((userid) => ({ userid }));
      }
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
      state.queries.push({ op: 'run', sql: s, params });
      if (s.includes("SET status = 'failed'")) {
        const [errMsg, id, exId, uid, wd, pid, approveId, expectedErr] = params;
        const row = state.offsets.find((x) => {
          if (x.id !== id || x.status !== 'pending') return false;
          const curErr = String(x.error_message || '');
          if (curErr.startsWith('finalize_failed:') || curErr.startsWith('confirmed:')) return false;
          if (s.includes("COALESCE(error_message, '') = ?") && curErr !== String(expectedErr || '')) {
            return false;
          }
          return exId === undefined || (
            String(x.exchange_id) === String(exId)
            && String(x.userid) === String(uid)
            && String(x.work_date) === String(wd)
            && String(x.punch_id) === String(pid)
            && String(x.dingtalk_approve_id) === String(approveId)
          );
        });
        if (row) { row.status = 'failed'; row.error_message = errMsg; }
        return { changes: row ? 1 : 0 };
      }
      if (s.includes('SET error_message = ?') && s.includes('WHERE id = ?')) {
        const [errMsg, id, exId, uid, wd, pid, approveId] = params;
        const row = state.offsets.find((x) => {
          if (x.id !== id || x.status !== 'pending') return false;
          const curErr = String(x.error_message || '');
          if (s.includes("NOT LIKE 'confirmed:%'") && curErr.startsWith('confirmed:')) return false;
          if (s.includes("NOT LIKE 'finalize_failed:%'") && curErr.startsWith('finalize_failed:')) return false;
          return exId === undefined || (
            String(x.exchange_id) === String(exId)
            && String(x.userid) === String(uid)
            && String(x.work_date) === String(wd)
            && String(x.punch_id) === String(pid)
            && String(x.dingtalk_approve_id) === String(approveId)
          );
        });
        if (row) { row.error_message = errMsg; }
        return { changes: row ? 1 : 0 };
      }
      if (s.includes('SET dingtalk_request_id = COALESCE')) {
        const reqId = params[0];
        const errMsg = params[1];
        const [id, exId, uid, wd, pid, approveId] = params.slice(2);
        const row = state.offsets.find((x) => (
          x.id === id
          && x.status === 'pending'
          && (exId === undefined || (
            String(x.exchange_id) === String(exId)
            && String(x.userid) === String(uid)
            && String(x.work_date) === String(wd)
            && String(x.punch_id) === String(pid)
            && String(x.dingtalk_approve_id) === String(approveId)
          ))
        ));
        if (row) {
          const usesNullIf = s.includes("NULLIF(dingtalk_request_id, '')");
          const curReq = usesNullIf && row.dingtalk_request_id === '' ? null : row.dingtalk_request_id;
          if (curReq == null && reqId != null) row.dingtalk_request_id = reqId;
          const preserveFinalizeFailed = s.includes("LIKE 'finalize_failed:%'") && String(row.error_message || '').startsWith('finalize_failed:');
          if (!preserveFinalizeFailed) row.error_message = errMsg;
        }
        return { changes: row ? 1 : 0 };
      }
      if (s.includes("SET status = 'succeeded'")) {
        if (state.failFinalizeRemaining > 0) {
          state.failFinalizeRemaining -= 1;
          throw new Error('simulated_db_finalize_failure');
        }
        const [reqId, completedAt, errMsg, id] = params;
        const row = state.offsets.find((x) => x.id === id && x.status === 'pending');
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
        if (typeof onAcquireAttendanceLock === 'function') {
          onAcquireAttendanceLock(state, params);
        }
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

test('迟到分钟计算与设置/商品参数校验，拒绝非法时间戳并兼容旧客户端编辑商品保留原配置', () => {
  assert.equal(computeLateMinutes(ts('2026-12-18T08:30:00+08:00'), ts('2026-12-18T08:36:06+08:00')), 6);
  assert.equal(computeLateMinutes(ts('2026-12-21T08:30:00+08:00'), ts('2026-12-21T08:35:27+08:00')), 5);
  // 缺失、0、早于或等于计划时间的打卡不得被夹紧为 1 分钟
  assert.equal(computeLateMinutes(ts('2026-12-21T08:30:00+08:00'), null), 0);
  assert.equal(computeLateMinutes(ts('2026-12-21T08:30:00+08:00'), ''), 0);
  assert.equal(computeLateMinutes(ts('2026-12-21T08:30:00+08:00'), 0), 0);
  assert.equal(computeLateMinutes(ts('2026-12-21T08:30:00+08:00'), ts('2026-12-21T08:25:00+08:00')), 0);
  assert.equal(computeLateMinutes(ts('2026-12-21T08:30:00+08:00'), ts('2026-12-21T08:30:00+08:00')), 0);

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

  const preserved = normalizeMallProductInput(
    { product_id: 'P1', product_name: '迟到券-Plus', bob_amount: 320, stock: 10 },
    { late_offset_enabled: 1, late_offset_max_minutes: 20 },
  );
  assert.equal(preserved.late_offset_enabled, 1);
  assert.equal(preserved.late_offset_max_minutes, 20);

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

test('钉钉补卡接口 errcode 严格校验：拒绝 false/[]/空白字符串等非整型值，明确非零才判定 definitive', async () => {
  assert.equal(parseExplicitErrcode({ errcode: 0 }), 0);
  assert.equal(parseExplicitErrcode({ errcode: '0' }), 0);
  assert.equal(parseExplicitErrcode({ errcode: 40035 }), 40035);
  assert.equal(parseExplicitErrcode({ errcode: '40035' }), 40035);
  // 畸形值不得隐式转为 0
  for (const bad of [false, true, [], {}, '', '   ', ' 0 ', null, undefined, 1.5, NaN]) {
    assert.equal(parseExplicitErrcode({ errcode: bad }), null, `应拒绝畸形 errcode: ${JSON.stringify(bad)}`);
    assert.throws(
      () => parseDingtalkApproveCheckResponse(true, 200, JSON.stringify({ errcode: bad })),
      (err) => err instanceof LateOffsetError && err.code === 'dingtalk_approve_check_ambiguous' && err.definitive === false,
    );
  }

  assert.deepEqual(
    parseDingtalkApproveCheckResponse(true, 200, JSON.stringify({ errcode: 0, errmsg: 'ok', request_id: 'req_1' })),
    { ok: true, requestId: 'req_1' },
  );
  assert.throws(
    () => parseDingtalkApproveCheckResponse(true, 200, JSON.stringify({})),
    (err) => err instanceof LateOffsetError && err.definitive === false,
  );
  assert.throws(
    () => parseDingtalkApproveCheckResponse(true, 200, '<html>502 Bad Gateway</html>'),
    (err) => err instanceof LateOffsetError && err.definitive === false,
  );
  assert.throws(
    () => parseDingtalkApproveCheckResponse(true, 200, JSON.stringify({ errcode: 40035, errmsg: '考勤已封账' })),
    (err) => err instanceof LateOffsetError && err.definitive === true && err.message.includes('封账'),
  );

  // 通过 fetch 桩验证 defaultCallDingtalkApproveCheck 遇到 errcode:false 不会误判成功
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      if (String(url).includes('/gettoken')) {
        const body = JSON.stringify({ errcode: 0, access_token: 'tok', expires_in: 7200 });
        return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ errcode: false }) };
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
    // 非法时间戳（缺失/0/早于计划打卡时间）与非法 planId（0 / 超安全整数 / 前导零）：应被严格过滤
    { checkType: 'OnDuty', timeResult: 'Late', sourceType: 'USER', workDate: ts('2026-12-23T00:00:00+08:00'), baseCheckTime: ts('2026-12-23T08:30:00+08:00'), userCheckTime: null, planId: 1006 },
    { checkType: 'OnDuty', timeResult: 'Late', sourceType: 'USER', workDate: ts('2026-12-24T00:00:00+08:00'), baseCheckTime: ts('2026-12-24T08:30:00+08:00'), userCheckTime: '', planId: 1007 },
    { checkType: 'OnDuty', timeResult: 'Late', sourceType: 'USER', workDate: ts('2026-12-25T00:00:00+08:00'), baseCheckTime: ts('2026-12-25T08:30:00+08:00'), userCheckTime: ts('2026-12-25T08:20:00+08:00'), planId: 1008 },
    { checkType: 'OnDuty', timeResult: 'Late', sourceType: 'USER', workDate: ts('2026-12-25T00:00:00+08:00'), baseCheckTime: ts('2026-12-25T08:30:00+08:00'), userCheckTime: ts('2026-12-25T08:35:00+08:00'), planId: 0 },
    { checkType: 'OnDuty', timeResult: 'Late', sourceType: 'USER', workDate: ts('2026-12-25T00:00:00+08:00'), baseCheckTime: ts('2026-12-25T08:30:00+08:00'), userCheckTime: ts('2026-12-25T08:35:00+08:00'), planId: '9007199254740993' },
  ];

  assert.equal(parseCanonicalPunchId(0), null);
  assert.equal(parseCanonicalPunchId('000123'), null);
  assert.equal(parseCanonicalPunchId('9007199254740993'), null);
  assert.equal(parseCanonicalPunchId('12345'), '12345');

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

  // 拉取考勤期间管理员缩短窗口（14 天 -> 3 天）：拉取后必须按最新窗口过滤掉 12-21/12-22 过期候选并返回最新 window_from
  const dbWinChange = createFakeDb({
    order: { ...db.state.order },
    settings: { lookbackDays: 14, currentMonthOnly: true },
  });
  const resShrunk = await listEligibleLateRecordsForOrder(dbWinChange, {}, {
    userid: 'u_emp',
    exchangeId: 'MALL_PLUS_1',
    now: ts('2026-12-26T10:00:00+08:00'),
    fetchAttendanceFn: async () => {
      dbWinChange.state.settings.lookbackDays = 3;
      return rawRecords;
    },
  });
  assert.equal(resShrunk.window_from, '2026-12-24');
  assert.equal(resShrunk.records.length, 0, '窗口缩窄后不应再向前端返回已超期候选');

  // 拉取考勤期间管理员扩大窗口（3 天 -> 14 天）：必须补拉新覆盖日期范围并返回 12-21 候选
  const dbWinExpand = createFakeDb({
    order: { ...db.state.order },
    settings: { lookbackDays: 3, currentMonthOnly: true },
  });
  const fetchedRanges = [];
  const resExpanded = await listEligibleLateRecordsForOrder(dbWinExpand, {}, {
    userid: 'u_emp',
    exchangeId: 'MALL_PLUS_1',
    now: ts('2026-12-26T10:00:00+08:00'),
    fetchAttendanceFn: async ({ fromDate, toDate }) => {
      fetchedRanges.push([fromDate, toDate]);
      if (fetchedRanges.length === 1) {
        dbWinExpand.state.settings.lookbackDays = 14;
        return [];
      }
      return rawRecords;
    },
  });
  assert.equal(fetchedRanges.length, 2, '窗口扩大后必须触发二次按新窗口拉取');
  assert.equal(resExpanded.window_from, '2026-12-13');
  assert.ok(resExpanded.records.some((r) => r.work_date === '2026-12-21' && r.eligible), '窗口扩大后应返回新包含日期的候选');

  // 拉取考勤期间另一设备把订单置为 pending -> 拉取后复查必须拒绝返回成功，防止清除前端未决锁
  await assert.rejects(
    () => listEligibleLateRecordsForOrder(db, {}, {
      userid: 'u_emp',
      exchangeId: 'MALL_PLUS_1',
      now: ts('2026-12-26T10:00:00+08:00'),
      fetchAttendanceFn: async () => {
        db.state.offsets.push({ id: 99, exchange_id: 'MALL_PLUS_1', userid: 'u_emp', work_date: '2026-12-21', punch_id: '1004', status: 'pending' });
        return rawRecords;
      },
    }),
    (err) => err instanceof LateOffsetError && err.code === 'late_offset_pending' && err.status === 409,
  );
  // 提交 0 或超安全整数 punchId 直接被 400 拒绝
  await assert.rejects(
    () => applyLateOffsetWithOrder(db, {}, { userid: 'u_emp', exchangeId: 'MALL_PLUS_1', workDate: '2026-12-21', punchId: '0' }),
    (err) => err instanceof LateOffsetError && err.code === 'invalid_punch_target' && err.status === 400,
  );
  await assert.rejects(
    () => applyLateOffsetWithOrder(db, {}, { userid: 'u_emp', exchangeId: 'MALL_PLUS_1', workDate: '2026-12-21', punchId: '9007199254740993' }),
    (err) => err instanceof LateOffsetError && err.code === 'invalid_punch_target' && err.status === 400,
  );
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

  // 1. 明确业务拒绝 -> 释放预占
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
  assert.equal(db.state.order.fulfilled_at, null);
  assert.equal(db.state.offsets[0].status, 'failed');

  // 2. 重试成功 + 真实 sendOrQueueNotify 渲染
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
  assert.equal(sentDingtalk[0].user_check_time, '2026-12-21 08:30:00');
  assert.ok(db.state.order.fulfilled_at > 0);
  assert.equal(db.state.order.fulfilled_by, 'system:late_offset');
  assert.ok(db.state.locks.some((l) => l[0] === 'u_emp' && l[1] === '2026-12-21'));

  const notifyCall = capturedNotifyArgs[0];
  assert.equal(notifyCall.event, 'late_offset');
  assert.equal(notifyCall.variables.late_minutes, 5);
  assert.ok(Array.isArray(notifyCall.lines) && notifyCall.lines.length >= 4);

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

test('对账严谨性：在途不释放、仅凭 approve_id 确认、无确凿未生效证据或未过租约不释放、已释放记录不复活', async () => {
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

  // 场景 1：进行中的 approve/check 请求绝不被并发对账释放（即使传入极大 now）
  const dbInFlight = createFakeDb({ order: baseOrder });
  let releaseApprove;
  const inFlightPromise = applyLateOffsetWithOrder(dbInFlight, {}, {
    userid: 'u_rec',
    exchangeId: 'MALL_REC_1',
    workDate: '2026-12-21',
    punchId: '3001',
    now: ts('2026-12-26T10:00:00+08:00'),
    fetchAttendanceFn: async () => lateRec,
    approveCheckFn: () => new Promise((resolve) => {
      releaseApprove = () => resolve({ ok: true, requestId: 'req_inflight' });
    }),
    notifyFn: null,
  });
  await new Promise((r) => setTimeout(r, 15));
  const recWhileActive = await reconcilePendingLateOffsets(dbInFlight, {}, {
    userid: 'u_rec',
    now: Date.now() + 120_000,
    getUpdateDataFn: async () => ({
      approve_list: [],
      attendance_result_list: [{ plan_id: 3001, source_type: 'AUTO_CHECK', time_result: 'Late' }],
    }),
    notifyFn: null,
  });
  assert.equal(recWhileActive.reconciled[0].outcome, 'in_flight');
  assert.equal(dbInFlight.state.offsets[0].status, 'pending', '在途审批绝不可被对账释放');
  releaseApprove();
  const inFlightDone = await inFlightPromise;
  assert.equal(inFlightDone.status, 'fulfilled');

  // 场景 2：无关手工审批（source_type=APPROVE 但 approve_list 不含本券 procInst_id）不得误消费迟到券
  const createdSec = Math.floor(ts('2026-12-26T10:00:00+08:00') / 1000);
  const dbUnrelated = createFakeDb({
    order: { ...baseOrder, exchange_id: 'MALL_REC_UNREL' },
    offsets: [{
      exchange_id: 'MALL_REC_UNREL',
      userid: 'u_rec',
      product_id: 'P_MINI',
      product_name: '迟到券-Mini',
      max_minutes: 10,
      work_date: '2026-12-21',
      punch_id: '3002',
      plan_check_time: '2026-12-21 08:30:00',
      original_check_time: '2026-12-21 08:36:00',
      late_minutes: 6,
      original_time_result: 'Late',
      dingtalk_approve_id: 'MALL_REC_UNREL',
      status: 'pending',
      error_message: 'ambiguous:timeout',
      created_at: createdSec,
    }],
  });
  const recUnrel = await reconcilePendingLateOffsets(dbUnrelated, {}, {
    userid: 'u_rec',
    now: (createdSec + 120) * 1000,
    getUpdateDataFn: async () => ({
      approve_list: [{ procInst_id: 'OTHER_MANUAL_APPROVE' }],
      attendance_result_list: [{ plan_id: 3002, source_type: 'APPROVE', time_result: 'Normal' }],
    }),
    notifyFn: null,
  });
  assert.equal(recUnrel.reconciled[0].outcome, 'still_pending');
  assert.equal(dbUnrelated.state.offsets[0].status, 'pending', '无关手工补卡不得自动核销迟到券');
  assert.equal(dbUnrelated.state.order.fulfilled_at, null);

  // 场景 3：无确凿证据或未过租约均不得释放（缺失目标打卡 / source_type 为空 / time_result 变化 / 租约未满）
  const makeUnsettledDb = () => createFakeDb({
    order: { ...baseOrder, exchange_id: 'MALL_REC_3' },
    offsets: [{
      exchange_id: 'MALL_REC_3',
      userid: 'u_rec',
      product_id: 'P_MINI',
      product_name: '迟到券-Mini',
      max_minutes: 10,
      work_date: '2026-12-21',
      punch_id: '3003',
      plan_check_time: '2026-12-21 08:30:00',
      original_check_time: '2026-12-21 08:36:00',
      late_minutes: 6,
      original_time_result: 'Late',
      dingtalk_approve_id: 'MALL_REC_3',
      status: 'pending',
      error_message: 'ambiguous:reset',
      created_at: createdSec,
    }],
  });

  // 3a: 标记了 error_message 但未满 60 秒租约 -> 不释放
  const dbTooSoon = makeUnsettledDb();
  const rSoon = await reconcilePendingLateOffsets(dbTooSoon, {}, {
    userid: 'u_rec',
    now: (createdSec + 10) * 1000,
    getUpdateDataFn: async () => ({
      approve_list: [],
      attendance_result_list: [{ plan_id: 3003, source_type: 'AUTO_CHECK', time_result: 'Late' }],
    }),
    notifyFn: null,
  });
  assert.equal(rSoon.reconciled[0].outcome, 'still_pending');

  // 3b: 目标打卡缺席 -> 不释放
  const dbMissing = makeUnsettledDb();
  const rMissing = await reconcilePendingLateOffsets(dbMissing, {}, {
    userid: 'u_rec',
    now: (createdSec + 120) * 1000,
    getUpdateDataFn: async () => ({
      approve_list: [],
      attendance_result_list: [{ plan_id: 9999, source_type: 'USER', time_result: 'Normal' }],
    }),
    notifyFn: null,
  });
  assert.equal(rMissing.reconciled[0].outcome, 'still_pending');

  // 3c: source_type 缺失或 time_result 不再是原 Late -> 不释放
  const dbChanged = makeUnsettledDb();
  const rChanged = await reconcilePendingLateOffsets(dbChanged, {}, {
    userid: 'u_rec',
    now: (createdSec + 120) * 1000,
    getUpdateDataFn: async () => ({
      approve_list: [],
      attendance_result_list: [{ plan_id: 3003, source_type: 'USER', time_result: 'Normal' }],
    }),
    notifyFn: null,
  });
  assert.equal(rChanged.reconciled[0].outcome, 'still_pending');

  // 3d: 租约已满 + approve_list 无本券 + 目标打卡仍在且来源/原迟到结果一致 -> 安全释放
  const dbConfirmedFail = makeUnsettledDb();
  const rReleased = await reconcilePendingLateOffsets(dbConfirmedFail, {}, {
    userid: 'u_rec',
    now: (createdSec + 120) * 1000,
    getUpdateDataFn: async () => ({
      approve_list: [],
      attendance_result_list: [{ plan_id: 3003, source_type: 'AUTO_CHECK', time_result: 'Late' }],
    }),
    notifyFn: null,
  });
  assert.equal(rReleased.reconciled[0].outcome, 'released');
  assert.equal(dbConfirmedFail.state.offsets[0].status, 'failed');

  // 场景 4：必须同时匹配 procInst_id 且目标打卡已转 APPROVE+Normal 才核销；不一致或打卡缺失时保持 pending
  const dbDisagree = makeUnsettledDb();
  const rDisagree = await reconcilePendingLateOffsets(dbDisagree, {}, {
    userid: 'u_rec',
    now: (createdSec + 10) * 1000,
    getUpdateDataFn: async () => ({
      approve_list: [{ procInst_id: 'MALL_REC_3', biz_type: 4 }],
      attendance_result_list: [{ plan_id: 3003, source_type: 'AUTO_CHECK', time_result: 'Late' }],
    }),
    notifyFn: null,
  });
  assert.equal(rDisagree.reconciled[0].outcome, 'still_pending', '审批与打卡状态不一致时不得提前核销');
  assert.equal(dbDisagree.state.order.fulfilled_at, null);

  const dbApproved = makeUnsettledDb();
  const rOk = await reconcilePendingLateOffsets(dbApproved, {}, {
    userid: 'u_rec',
    now: (createdSec + 10) * 1000,
    getUpdateDataFn: async () => ({
      approve_list: [{ procInst_id: 'MALL_REC_3', biz_type: 4 }],
      attendance_result_list: [{ plan_id: 3003, source_type: 'APPROVE', time_result: 'Normal' }],
    }),
    notifyFn: null,
  });
  assert.equal(rOk.reconciled[0].outcome, 'succeeded');
  assert.ok(dbApproved.state.order.fulfilled_at > 0);

  // 模拟竞态：读到 pending 后、落盘加锁前该 claim 已被另一协程标为 failed -> 不得复活或核销订单
  const dbRaced = createFakeDb({
    order: { ...baseOrder, exchange_id: 'MALL_REC_RACE' },
    offsets: [{
      exchange_id: 'MALL_REC_RACE',
      userid: 'u_rec',
      product_id: 'P_MINI',
      product_name: '迟到券-Mini',
      max_minutes: 10,
      work_date: '2026-12-21',
      punch_id: '3004',
      plan_check_time: '2026-12-21 08:30:00',
      original_check_time: '2026-12-21 08:36:00',
      late_minutes: 6,
      original_time_result: 'Late',
      dingtalk_approve_id: 'MALL_REC_RACE',
      status: 'pending',
      error_message: 'finalize_failed:transient',
      created_at: createdSec,
    }],
    onLockOrder: (st) => {
      st.offsets[0].status = 'failed';
    },
  });
  const rRaced = await reconcilePendingLateOffsets(dbRaced, {}, {
    userid: 'u_rec',
    now: (createdSec + 10) * 1000,
    notifyFn: null,
  });
  assert.equal(rRaced.reconciled[0].outcome, 'error');
  assert.equal(dbRaced.state.offsets[0].status, 'failed', '已释放的预占绝不可被复活为 succeeded');
  assert.equal(dbRaced.state.order.fulfilled_at, null, '已释放的预占绝不可消费订单');

  // 场景 4b：外部查询期间同 id 的记录被全量恢复替换为另一张券 -> 对账核销与释放均因身份不匹配被拒绝，绝不误伤新记录
  const dbReplacedForSuccess = createFakeDb({
    order: { ...baseOrder, exchange_id: 'MALL_NEW_ORDER' },
    offsets: [{
      id: 77,
      exchange_id: 'MALL_OLD_ORDER',
      userid: 'u_rec',
      product_id: 'P_MINI',
      product_name: '迟到券-Mini',
      max_minutes: 10,
      work_date: '2026-12-21',
      punch_id: '3007',
      plan_check_time: '2026-12-21 08:30:00',
      original_check_time: '2026-12-21 08:36:00',
      late_minutes: 6,
      original_time_result: 'Late',
      dingtalk_approve_id: 'MALL_OLD_ORDER',
      status: 'pending',
      error_message: 'ambiguous:timeout',
      created_at: createdSec,
    }],
  });
  const rIdMismatchOk = await reconcilePendingLateOffsets(dbReplacedForSuccess, {}, {
    userid: 'u_rec',
    now: (createdSec + 120) * 1000,
    getUpdateDataFn: async () => {
      // 模拟外部查询期间同 id=77 已被替换成另一张待确认券
      dbReplacedForSuccess.state.offsets[0].exchange_id = 'MALL_NEW_ORDER';
      dbReplacedForSuccess.state.offsets[0].dingtalk_approve_id = 'MALL_NEW_ORDER';
      return {
        approve_list: [{ procInst_id: 'MALL_OLD_ORDER', biz_type: 4 }],
        attendance_result_list: [{ plan_id: 3007, source_type: 'APPROVE', time_result: 'Normal' }],
      };
    },
    notifyFn: null,
  });
  assert.equal(rIdMismatchOk.reconciled[0].outcome, 'conflict');
  assert.equal(dbReplacedForSuccess.state.offsets[0].status, 'pending', '不得修改已被替换的同 ID 记录');
  assert.equal(dbReplacedForSuccess.state.order.fulfilled_at, null);

  const dbReplacedForRelease = createFakeDb({
    order: { ...baseOrder, exchange_id: 'MALL_NEW_ORDER_2' },
    offsets: [{
      id: 78,
      exchange_id: 'MALL_OLD_ORDER_2',
      userid: 'u_rec',
      product_id: 'P_MINI',
      product_name: '迟到券-Mini',
      max_minutes: 10,
      work_date: '2026-12-21',
      punch_id: '3008',
      plan_check_time: '2026-12-21 08:30:00',
      original_check_time: '2026-12-21 08:36:00',
      late_minutes: 6,
      original_time_result: 'Late',
      dingtalk_approve_id: 'MALL_OLD_ORDER_2',
      status: 'pending',
      error_message: 'ambiguous:timeout',
      created_at: createdSec,
    }],
  });
  const rIdMismatchRelease = await reconcilePendingLateOffsets(dbReplacedForRelease, {}, {
    userid: 'u_rec',
    now: (createdSec + 120) * 1000,
    getUpdateDataFn: async () => {
      dbReplacedForRelease.state.offsets[0].exchange_id = 'MALL_NEW_ORDER_2';
      dbReplacedForRelease.state.offsets[0].dingtalk_approve_id = 'MALL_NEW_ORDER_2';
      return {
        approve_list: [],
        attendance_result_list: [{ plan_id: 3008, source_type: 'AUTO_CHECK', time_result: 'Late' }],
      };
    },
    notifyFn: null,
  });
  assert.equal(rIdMismatchRelease.reconciled[0].outcome, 'stale_skipped');
  assert.equal(dbReplacedForRelease.state.offsets[0].status, 'pending', '过期释放不得把被替换的同 ID 新预占标为 failed');

  // 场景 4c：对账外部查询期间，同一预占被主流程写入 finalize_failed:（表示钉钉已确认成功）-> 陈旧对账快照绝不可将其释放
  const dbFinalizeInterleave = createFakeDb({
    order: { ...baseOrder, exchange_id: 'MALL_FIN_RACE' },
    offsets: [{
      id: 79,
      exchange_id: 'MALL_FIN_RACE',
      userid: 'u_rec',
      product_id: 'P_MINI',
      product_name: '迟到券-Mini',
      max_minutes: 10,
      work_date: '2026-12-21',
      punch_id: '3009',
      plan_check_time: '2026-12-21 08:30:00',
      original_check_time: '2026-12-21 08:36:00',
      late_minutes: 6,
      original_time_result: 'Late',
      dingtalk_approve_id: 'MALL_FIN_RACE',
      status: 'pending',
      error_message: null,
      created_at: createdSec,
    }],
  });
  const rFinInterleave = await reconcilePendingLateOffsets(dbFinalizeInterleave, {}, {
    userid: 'u_rec',
    now: (createdSec + 120) * 1000,
    getUpdateDataFn: async () => {
      // 模拟主流程拿到钉钉明确成功，但在落盘阶段写上了 finalize_failed:
      dbFinalizeInterleave.state.offsets[0].error_message = 'finalize_failed:40001';
      return {
        approve_list: [],
        attendance_result_list: [{ plan_id: 3009, source_type: 'AUTO_CHECK', time_result: 'Late' }],
      };
    },
    notifyFn: null,
  });
  assert.equal(rFinInterleave.reconciled[0].outcome, 'stale_skipped');
  assert.equal(dbFinalizeInterleave.state.offsets[0].status, 'pending', '带有 finalize_failed: 标记的已确认预占绝不可被陈旧对账释放');

  // 场景 4d：钉钉明确确认后、进入阶段 3 落盘前即持久化 confirmed: 标记且维持 inFlightClaimIds 保护，
  // 跨实例对账看到 confirmed: 标记也会直接核销而不是释放
  let markerAtFinalizeStart = null;
  const dbPreConfirm = createFakeDb({
    order: { ...baseOrder, exchange_id: 'MALL_PRE_CONF' },
    onLockOrder: (st) => {
      if (st.offsets.length > 0 && st.offsets[0].error_message) {
        markerAtFinalizeStart = st.offsets[0].error_message;
      }
    },
  });
  const okPreConf = await applyLateOffsetWithOrder(dbPreConfirm, {}, {
    userid: 'u_rec',
    exchangeId: 'MALL_PRE_CONF',
    workDate: '2026-12-21',
    punchId: '3001',
    now: ts('2026-12-26T10:00:00+08:00'),
    fetchAttendanceFn: async () => lateRec,
    approveCheckFn: async () => ({ ok: true, requestId: 'req_pre_conf' }),
    notifyFn: null,
  });
  assert.equal(okPreConf.status, 'fulfilled');
  assert.equal(markerAtFinalizeStart, 'confirmed:dingtalk_approved', '进入阶段 3 锁订单前必须已持久化 confirmed: 标记');

  // 对账遇到 confirmed: 标记直接走幂等核销，不调用外部查询也不释放
  const dbConfirmedRec = createFakeDb({
    order: { ...baseOrder, exchange_id: 'MALL_CONF_REC' },
    offsets: [{
      id: 80,
      exchange_id: 'MALL_CONF_REC',
      userid: 'u_rec',
      product_id: 'P_MINI',
      product_name: '迟到券-Mini',
      max_minutes: 10,
      work_date: '2026-12-21',
      punch_id: '3010',
      plan_check_time: '2026-12-21 08:30:00',
      original_check_time: '2026-12-21 08:36:00',
      late_minutes: 6,
      original_time_result: 'Late',
      dingtalk_approve_id: 'MALL_CONF_REC',
      dingtalk_request_id: 'req_c80',
      status: 'pending',
      error_message: 'confirmed:dingtalk_approved',
      created_at: createdSec,
    }],
  });
  const rConfRec = await reconcilePendingLateOffsets(dbConfirmedRec, {}, {
    userid: 'u_rec',
    now: (createdSec + 120) * 1000,
    getUpdateDataFn: async () => { throw new Error('confirmed: 标记不应再查钉钉'); },
    notifyFn: null,
  });
  assert.equal(rConfRec.reconciled[0].outcome, 'succeeded');
  assert.ok(dbConfirmedRec.state.order.fulfilled_at > 0);

  // 场景 4e：两条对账并发交错——正向对账在锁订单前先落盘 confirmed:reconciled，
  // 期间另一条陈旧负向对账收到 Late 快照并尝试释放，必须返回 stale_skipped 且正向对账成功核销
  const dbReconcileOverlap = createFakeDb({
    order: { ...baseOrder, exchange_id: 'MALL_REC_OVL' },
    offsets: [{
      id: 81,
      exchange_id: 'MALL_REC_OVL',
      userid: 'u_rec',
      product_id: 'P_MINI',
      product_name: '迟到券-Mini',
      max_minutes: 10,
      work_date: '2026-12-21',
      punch_id: '3011',
      plan_check_time: '2026-12-21 08:30:00',
      original_check_time: '2026-12-21 08:36:00',
      late_minutes: 6,
      original_time_result: 'Late',
      dingtalk_approve_id: 'MALL_REC_OVL',
      status: 'pending',
      error_message: null,
      created_at: createdSec,
    }],
  });
  let releaseNegativeLookup;
  const negativePromise = reconcilePendingLateOffsets(dbReconcileOverlap, {}, {
    userid: 'u_rec',
    now: (createdSec + 120) * 1000,
    getUpdateDataFn: () => new Promise((resolve) => {
      releaseNegativeLookup = () => resolve({
        approve_list: [],
        attendance_result_list: [{ plan_id: 3011, source_type: 'AUTO_CHECK', time_result: 'Late' }],
      });
    }),
    notifyFn: null,
  });
  await new Promise((r) => setTimeout(r, 15));
  // 正向对账到达，在锁订单瞬间触发负向对账收尾（此时 confirmed:reconciled 必须已经持久化）
  let negativeDoneWhilePositiveWaiting = null;
  const origGetOvl = dbReconcileOverlap.get.bind(dbReconcileOverlap);
  dbReconcileOverlap.get = async (sql, params) => {
    if (String(sql).includes('FROM redeems') && String(sql).includes('FOR UPDATE') && releaseNegativeLookup) {
      const trigger = releaseNegativeLookup;
      releaseNegativeLookup = null;
      trigger();
      negativeDoneWhilePositiveWaiting = await negativePromise;
    }
    return origGetOvl(sql, params);
  };
  const positiveDone = await reconcilePendingLateOffsets(dbReconcileOverlap, {}, {
    userid: 'u_rec',
    now: (createdSec + 120) * 1000,
    getUpdateDataFn: async () => ({
      approve_list: [{ procInst_id: 'MALL_REC_OVL', biz_type: 4 }],
      attendance_result_list: [{ plan_id: 3011, source_type: 'APPROVE', time_result: 'Normal' }],
    }),
    notifyFn: null,
  });
  assert.equal(negativeDoneWhilePositiveWaiting.reconciled[0].outcome, 'stale_skipped', '正向对账写 confirmed: 后陈旧负向对账绝不可释放');
  assert.equal(positiveDone.reconciled[0].outcome, 'succeeded');
  assert.ok(dbReconcileOverlap.state.order.fulfilled_at > 0);

  // 场景 4f：服务端后台定时对账（reconcileAllPendingLateOffsets）无需员工打开商城即可自动收口待确认预占
  const dbBg = createFakeDb({
    order: { ...baseOrder, exchange_id: 'MALL_BG_REC', userid: 'u_offline' },
    offsets: [{
      id: 82,
      exchange_id: 'MALL_BG_REC',
      userid: 'u_offline',
      product_id: 'P_MINI',
      product_name: '迟到券-Mini',
      max_minutes: 10,
      work_date: '2026-12-21',
      punch_id: '3012',
      plan_check_time: '2026-12-21 08:30:00',
      original_check_time: '2026-12-21 08:36:00',
      late_minutes: 6,
      original_time_result: 'Late',
      dingtalk_approve_id: 'MALL_BG_REC',
      status: 'pending',
      error_message: 'ambiguous:timeout',
      created_at: createdSec,
    }],
  });
  const bgOut = await reconcileAllPendingLateOffsets(dbBg, {}, {
    now: (createdSec + 120) * 1000,
    getUpdateDataFn: async () => ({
      approve_list: [{ procInst_id: 'MALL_BG_REC', biz_type: 4 }],
      attendance_result_list: [{ plan_id: 3012, source_type: 'APPROVE', time_result: 'Normal' }],
    }),
    notifyFn: null,
  });
  assert.equal(bgOut.usersProcessed, 1);
  assert.equal(bgOut.reconciled[0].outcome, 'succeeded');
  assert.ok(dbBg.state.order.fulfilled_at > 0, '后台定时对账应在员工离线时完成核销收口');

  // 场景 5：maxLookups 限流与轮转防饥饿，且 listEligibleLateRecordsForOrder 仅对账当前请求的券
  resetReconcileAttemptOrder();
  const dbMany = createFakeDb({
    order: { ...baseOrder, exchange_id: 'MALL_FRESH_ORDER' },
    offsets: [1, 2, 3, 4].map((idx) => ({
      id: idx,
      exchange_id: `MALL_MANY_${idx}`,
      userid: 'u_rec',
      product_id: 'P_MINI',
      product_name: '迟到券-Mini',
      max_minutes: 10,
      work_date: '2026-12-21',
      punch_id: String(4000 + idx),
      plan_check_time: '2026-12-21 08:30:00',
      original_check_time: '2026-12-21 08:36:00',
      late_minutes: 6,
      original_time_result: 'Late',
      dingtalk_approve_id: `MALL_MANY_${idx}`,
      status: 'pending',
      error_message: 'ambiguous:timeout',
      created_at: createdSec,
    })),
  });
  const checkedOrder = [];
  const rRound1 = await reconcilePendingLateOffsets(dbMany, {}, {
    userid: 'u_rec',
    maxLookups: 2,
    now: (createdSec + 10) * 1000,
    getUpdateDataFn: async () => {
      return { approve_list: [], attendance_result_list: [] };
    },
    notifyFn: null,
  });
  checkedOrder.push(...rRound1.reconciled.map((r) => r.id));
  const rRound2 = await reconcilePendingLateOffsets(dbMany, {}, {
    userid: 'u_rec',
    maxLookups: 2,
    now: (createdSec + 11) * 1000,
    getUpdateDataFn: async () => {
      return { approve_list: [], attendance_result_list: [] };
    },
    notifyFn: null,
  });
  checkedOrder.push(...rRound2.reconciled.map((r) => r.id));
  assert.deepEqual(checkedOrder, [1, 2, 3, 4], '轮转调度应覆盖全部 pending 记录，不饿死靠后的预占');

  // listEligibleLateRecordsForOrder 仅对账当前请求券，不得为其他 pending 券触发外部查询
  let unrelatedLookups = 0;
  await listEligibleLateRecordsForOrder(dbMany, {}, {
    userid: 'u_rec',
    exchangeId: 'MALL_FRESH_ORDER',
    now: ts('2026-12-26T10:00:00+08:00'),
    fetchAttendanceFn: async () => [],
    getUpdateDataFn: async () => {
      unrelatedLookups += 1;
      return { approve_list: [], attendance_result_list: [] };
    },
    notifyFn: null,
  });
  assert.equal(unrelatedLookups, 0, '查单张券的可抵扣列表不应遍历对账用户的其他 pending 券');
});

test('租约截止约束、派发前失败释放、对账鉴权预算、事务内重读窗口与错误脱敏持久化', async () => {
  // 1. 慢速 token 获取超过租约 deadline 时直接中止（preDispatch=true），绝不派发 approve/check，并自动释放预占
  let fetchCalled = false;
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => {
      fetchCalled = true;
      return { ok: true, status: 200, text: async () => JSON.stringify({ errcode: 0 }) };
    };
    const dbLease = createFakeDb({
      offsets: [{ id: 88, exchange_id: 'MALL_L', userid: 'u1', status: 'pending' }],
    });
    await assert.rejects(
      () => defaultCallDingtalkApproveCheck(dbLease, {}, { userid: 'u1' }, {
        deadlineMs: Date.now() + 40,
        claimId: 88,
        getAccessTokenFn: () => new Promise((resolve) => setTimeout(() => resolve('late_tok'), 120)),
      }),
      (err) => err instanceof LateOffsetError && err.code === 'dingtalk_approve_lease_expired' && err.preDispatch === true && err.definitive === true,
    );
    assert.equal(fetchCalled, false, '租约过期后绝不可向钉钉派发补卡请求');

    // 1b. 通过 applyLateOffsetWithOrder 端到端验证：派发前失败（如鉴权失败/超时）立即释放预占且落盘脱敏错误码
    const dbPreFail = createFakeDb({
      order: {
        exchange_id: 'MALL_PRE_1',
        userid: 'u_emp',
        product_id: 'P_MINI',
        product_name: '迟到券-Mini',
        bob_amount: 100,
        fulfilled_at: null,
        late_offset_enabled: 1,
        late_offset_max_minutes: 10,
        is_listed: 0,
      },
    });
    const fiveMinLate = [
      { checkType: 'OnDuty', timeResult: 'Late', sourceType: 'AUTO_CHECK', workDate: ts('2026-12-21T00:00:00+08:00'), baseCheckTime: ts('2026-12-21T08:30:00+08:00'), userCheckTime: ts('2026-12-21T08:35:00+08:00'), planId: 5000 },
    ];
    await assert.rejects(
      () => applyLateOffsetWithOrder(dbPreFail, {}, {
        userid: 'u_emp',
        exchangeId: 'MALL_PRE_1',
        workDate: '2026-12-21',
        punchId: '5000',
        now: ts('2026-12-26T10:00:00+08:00'),
        fetchAttendanceFn: async () => fiveMinLate,
        approveCheckFn: () => defaultCallDingtalkApproveCheck(dbPreFail, {}, { userid: 'u_emp' }, {
          deadlineMs: Date.now() + 5000,
          getAccessTokenFn: async () => { throw new Error('dingtalk gettoken failed: {"secret_body":"SHOULD_NOT_PERSIST"}'); },
        }),
        notifyFn: null,
      }),
      (err) => err instanceof LateOffsetError && err.code === 'dingtalk_pre_dispatch_failed' && err.preDispatch === true,
    );
    assert.equal(dbPreFail.state.offsets[0].status, 'failed', '派发前鉴权失败必须释放预占');
    assert.equal(dbPreFail.state.offsets[0].error_message, 'dingtalk_pre_dispatch_failed');
    assert.ok(!dbPreFail.state.offsets[0].error_message.includes('SHOULD_NOT_PERSIST'), '持久化错误不得包含上游原始响应体');

    // 1c. 对账阶段 getAccessToken 同样受 deadlineMs 预算约束
    await assert.rejects(
      () => defaultFetchDingtalkUpdateData(dbLease, {}, {
        userid: 'u1',
        workDate: '2026-12-21',
        timeoutMs: 2000,
        deadlineMs: Date.now() + 40,
        getAccessTokenFn: () => new Promise((resolve) => setTimeout(() => resolve('slow_tok'), 150)),
      }),
      (err) => err instanceof LateOffsetError && err.code === 'dingtalk_reconcile_timeout',
    );
    assert.equal(fetchCalled, false, '对账鉴权超时后不得继续发起 getupdatedata');

    // 1d. 实时考勤查询 defaultFetchDingtalkAttendance：鉴权超时、共享 pacing、以及 fetch 中途超时均映射为可恢复 504
    let pacedCount = 0;
    await assert.rejects(
      () => defaultFetchDingtalkAttendance(dbLease, {}, {
        userid: 'u1',
        fromDate: '2026-12-21',
        toDate: '2026-12-21',
        timeoutMs: 2000,
        deadlineMs: Date.now() + 40,
        getAccessTokenFn: () => new Promise((resolve) => setTimeout(() => resolve('slow_tok'), 150)),
        paceFn: async () => { pacedCount += 1; },
      }),
      (err) => err instanceof LateOffsetError && err.code === 'dingtalk_attendance_query_failed' && err.status === 504,
    );
    assert.equal(fetchCalled, false, '考勤查询鉴权超时后不得发起 attendance/list');

    // token 成功后经过共享 paceFn，若 fetch 因 AbortSignal.timeout 中断必须映射为 504 LateOffsetError
    globalThis.fetch = (_url, opts) => new Promise((_resolve, reject) => {
      if (opts?.signal) {
        opts.signal.addEventListener('abort', () => {
          const e = new Error('The operation was aborted due to timeout');
          e.name = 'TimeoutError';
          reject(e);
        });
      }
    });
    await assert.rejects(
      () => defaultFetchDingtalkAttendance(dbLease, {}, {
        userid: 'u1',
        fromDate: '2026-12-21',
        toDate: '2026-12-21',
        timeoutMs: 80,
        deadlineMs: Date.now() + 120,
        getAccessTokenFn: async () => 'tok_ok',
        paceFn: async () => { pacedCount += 1; },
      }),
      (err) => err instanceof LateOffsetError && err.code === 'dingtalk_attendance_query_failed' && err.status === 504,
    );
    assert.equal(pacedCount, 1, '考勤查询必须经过共享 paceDingtalkRequest');

    // paceFn 在截止时间前直接抛出原生 TimeoutError 时同样映射为 504 dingtalk_attendance_query_failed
    await assert.rejects(
      () => defaultFetchDingtalkAttendance(dbLease, {}, {
        userid: 'u1',
        fromDate: '2026-12-21',
        toDate: '2026-12-21',
        timeoutMs: 2000,
        deadlineMs: Date.now() + 2000,
        getAccessTokenFn: async () => 'tok_ok',
        paceFn: async () => {
          const e = new Error('dingtalk_pace_deadline_exceeded');
          e.name = 'TimeoutError';
          throw e;
        },
      }),
      (err) => err instanceof LateOffsetError && err.code === 'dingtalk_attendance_query_failed' && err.status === 504,
    );

    // getAccessTokenFn 在截止前抛出原生 TimeoutError 或上游鉴权失败，分别翻译为 504 / 502 dingtalk_attendance_query_failed
    await assert.rejects(
      () => defaultFetchDingtalkAttendance(dbLease, {}, {
        userid: 'u1',
        fromDate: '2026-12-21',
        toDate: '2026-12-21',
        timeoutMs: 2000,
        deadlineMs: Date.now() + 2000,
        getAccessTokenFn: async () => {
          const e = new Error('token fetch timeout');
          e.name = 'TimeoutError';
          throw e;
        },
      }),
      (err) => err instanceof LateOffsetError && err.code === 'dingtalk_attendance_query_failed' && err.status === 504,
    );
    await assert.rejects(
      () => defaultFetchDingtalkAttendance(dbLease, {}, {
        userid: 'u1',
        fromDate: '2026-12-21',
        toDate: '2026-12-21',
        timeoutMs: 2000,
        deadlineMs: Date.now() + 2000,
        getAccessTokenFn: async () => { throw new Error('dingtalk gettoken http 500 {"secret":"x"}'); },
      }),
      (err) => err instanceof LateOffsetError && err.code === 'dingtalk_attendance_query_failed' && err.status === 502 && !err.message.includes('secret'),
    );
    globalThis.fetch = async () => {
      fetchCalled = true;
      return { ok: true, status: 200, text: async () => JSON.stringify({ errcode: 0 }) };
    };

    // 1e. raceWithDeadline：已过期截止时间绝不启动工厂函数，进行中超时后的迟到拒绝不会变成未捕获异常
    let startedAfterExpiry = false;
    await assert.rejects(
      () => raceWithDeadline(
        () => {
          startedAfterExpiry = true;
          return Promise.reject(new Error('should_never_start'));
        },
        Date.now() - 10,
        () => new LateOffsetError('expired_test', 'expired', 504),
      ),
      (err) => err instanceof LateOffsetError && err.code === 'expired_test',
    );
    assert.equal(startedAfterExpiry, false, '截止时间已过期时绝不可启动异步操作');

    await assert.rejects(
      () => raceWithDeadline(
        () => new Promise((_resolve, reject) => setTimeout(() => reject(new Error('late_reject_handled')), 40)),
        Date.now() + 10,
        () => new LateOffsetError('timed_out_test', 'timeout', 504),
      ),
      (err) => err instanceof LateOffsetError && err.code === 'timed_out_test',
    );
    await new Promise((r) => setTimeout(r, 60));

    // 2. token 获取完成后发现数据库中该预占已被释放(failed) -> 拒绝派发
    dbLease.state.offsets[0].status = 'failed';
    await assert.rejects(
      () => defaultCallDingtalkApproveCheck(dbLease, {}, { userid: 'u1' }, {
        deadlineMs: Date.now() + 5000,
        claimId: 88,
        getAccessTokenFn: async () => 'tok_ok',
      }),
      (err) => err instanceof LateOffsetError && err.code === 'claim_already_released',
    );
    assert.equal(fetchCalled, false, '预占已释放时绝不可向钉钉派发补卡请求');
  } finally {
    globalThis.fetch = origFetch;
  }

  // 2b. 持久化错误脱敏：派发后不确定错误与阶段3失败均只写安全类别/错误码，绝不落库原始异常正文
  assert.equal(
    sanitizePersistedOffsetError(new Error('HTTP 500 {"appsecret":"leak"}'), 'ambiguous:'),
    'ambiguous:Error',
  );
  assert.equal(
    sanitizePersistedOffsetError(Object.assign(new Error('pg detail sensitive'), { code: '40001' }), 'finalize_failed:'),
    'finalize_failed:40001',
  );

  // 3. 拉取考勤期间管理员把商品上限从 20 分钟调低到 5 分钟 -> 预占事务内锁表复查并拒绝 8 分钟迟到
  const dbLimitDrop = createFakeDb({
    order: {
      exchange_id: 'MALL_DROP_1',
      userid: 'u_emp',
      product_id: 'P_PLUS',
      product_name: '迟到券-Plus',
      bob_amount: 300,
      fulfilled_at: null,
      late_offset_enabled: 1,
      late_offset_max_minutes: 20,
      is_listed: 0,
    },
    onLockOrder: (st) => {
      st.order.late_offset_max_minutes = 5;
    },
  });
  const eightMinLate = [
    { checkType: 'OnDuty', timeResult: 'Late', sourceType: 'AUTO_CHECK', workDate: ts('2026-12-21T00:00:00+08:00'), baseCheckTime: ts('2026-12-21T08:30:00+08:00'), userCheckTime: ts('2026-12-21T08:38:00+08:00'), planId: 5001 },
  ];
  await assert.rejects(
    () => applyLateOffsetWithOrder(dbLimitDrop, {}, {
      userid: 'u_emp',
      exchangeId: 'MALL_DROP_1',
      workDate: '2026-12-21',
      punchId: '5001',
      now: ts('2026-12-26T10:00:00+08:00'),
      fetchAttendanceFn: async () => eightMinLate,
      approveCheckFn: async () => { throw new Error('不应调用钉钉'); },
      notifyFn: null,
    }),
    (err) => err instanceof LateOffsetError && err.code === 'exceeds_voucher_limit',
  );
  assert.equal(dbLimitDrop.state.offsets.length, 0);

  // 4. 在获取考勤槽位锁(pg_advisory_xact_lock)期间窗口被缩窄到 3 天 -> 锁后重读窗口并拒绝 5 天前的记录
  const dbWinShrink = createFakeDb({
    order: {
      exchange_id: 'MALL_WIN_1',
      userid: 'u_emp',
      product_id: 'P_PLUS',
      product_name: '迟到券-Plus',
      bob_amount: 300,
      fulfilled_at: null,
      late_offset_enabled: 1,
      late_offset_max_minutes: 20,
      is_listed: 0,
    },
    settings: { lookbackDays: 14, currentMonthOnly: true },
    onAcquireAttendanceLock: (st) => {
      st.settings.lookbackDays = 3;
    },
  });
  await assert.rejects(
    () => applyLateOffsetWithOrder(dbWinShrink, {}, {
      userid: 'u_emp',
      exchangeId: 'MALL_WIN_1',
      workDate: '2026-12-21',
      punchId: '5001',
      now: ts('2026-12-26T10:00:00+08:00'),
      fetchAttendanceFn: async () => eightMinLate,
      approveCheckFn: async () => { throw new Error('不应调用钉钉'); },
      notifyFn: null,
    }),
    (err) => err instanceof LateOffsetError && err.code === 'date_out_of_window',
  );
  assert.equal(dbWinShrink.state.offsets.length, 0);
});

test('防并发双花与转售冲突：锁订单后独立复查挂单、pending 阻止扫码核销、终态冲突绝不误消费买家订单', async () => {
  // 1. confirmRedeemInTx 在存在 pending 抵扣时拒绝核销
  const redeemMockDb = {
    async get(sql) {
      const s = String(sql);
      if (s.includes('FROM users WHERE userid')) return { userid: 'u1' };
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

  // 2. 等锁期间并发上架：锁完 redeems 后另起语句复查 mall_order_listings 必须拦截
  const lateRec = [
    { checkType: 'OnDuty', timeResult: 'Late', sourceType: 'AUTO_CHECK', workDate: ts('2026-12-21T00:00:00+08:00'), baseCheckTime: ts('2026-12-21T08:30:00+08:00'), userCheckTime: ts('2026-12-21T08:35:00+08:00'), planId: 4001 },
  ];
  const dbConcurrentList = createFakeDb({
    order: {
      exchange_id: 'MALL_LIST_RACE',
      userid: 'u_seller',
      product_id: 'P_MINI',
      product_name: '迟到券-Mini',
      bob_amount: 100,
      fulfilled_at: null,
      late_offset_enabled: 1,
      late_offset_max_minutes: 10,
      is_listed: 0,
    },
    onLockOrder: (st) => {
      // 模拟在获取 FOR UPDATE 锁的瞬间，并发上架事务提交了新挂单
      st.order.is_listed = 1;
    },
  });
  await assert.rejects(
    () => applyLateOffsetWithOrder(dbConcurrentList, {}, {
      userid: 'u_seller',
      exchangeId: 'MALL_LIST_RACE',
      workDate: '2026-12-21',
      punchId: '4001',
      now: ts('2026-12-26T10:00:00+08:00'),
      fetchAttendanceFn: async () => lateRec,
      approveCheckFn: async () => { throw new Error('不应调用钉钉'); },
      notifyFn: null,
    }),
    (err) => err instanceof LateOffsetError && err.code === 'order_listed_in_market' && err.status === 409,
  );
  assert.equal(dbConcurrentList.state.offsets.length, 0);

  // 3. 钉钉通过后发生所有权变更 -> 不误核销新买家订单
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
  await assert.rejects(
    () => applyLateOffsetWithOrder(dbConflict, {}, {
      userid: 'u_seller',
      exchangeId: 'MALL_CONF_1',
      workDate: '2026-12-21',
      punchId: '4001',
      now: ts('2026-12-26T10:00:00+08:00'),
      fetchAttendanceFn: async () => lateRec,
      approveCheckFn: async () => {
        dbConflict.state.order.userid = 'u_buyer';
        return { ok: true, requestId: 'req_conf' };
      },
      notifyFn: null,
    }),
    (err) => err instanceof LateOffsetError && err.code === 'order_state_conflict' && err.status === 409,
  );
  assert.equal(dbConflict.state.order.userid, 'u_buyer');
  assert.equal(dbConflict.state.order.fulfilled_at, null);
  assert.equal(dbConflict.state.offsets[0].status, 'succeeded');
  assert.match(dbConflict.state.offsets[0].error_message, /^order_conflict:owner_changed/);

  // 4. 双设备并发预占同一张券：锁订单后独立语句查到 pending 预占，必须返回 late_offset_pending 而非 duplicate_offset
  const dbConcurrentPending = createFakeDb({
    order: {
      exchange_id: 'MALL_CONC_PEND',
      userid: 'u_emp',
      product_id: 'P_MINI',
      product_name: '迟到券-Mini',
      bob_amount: 100,
      fulfilled_at: null,
      late_offset_enabled: 1,
      late_offset_max_minutes: 10,
      is_listed: 0,
    },
    onLockOrder: (st) => {
      st.offsets.push({
        id: 901,
        exchange_id: 'MALL_CONC_PEND',
        userid: 'u_emp',
        work_date: '2026-12-21',
        punch_id: '4001',
        dingtalk_approve_id: 'MALL_CONC_PEND',
        status: 'pending',
        created_at: Math.floor(Date.now() / 1000),
      });
    },
  });
  await assert.rejects(
    () => applyLateOffsetWithOrder(dbConcurrentPending, {}, {
      userid: 'u_emp',
      exchangeId: 'MALL_CONC_PEND',
      workDate: '2026-12-21',
      punchId: '4001',
      now: ts('2026-12-26T10:00:00+08:00'),
      fetchAttendanceFn: async () => lateRec,
      approveCheckFn: async () => { throw new Error('不应调用钉钉'); },
      notifyFn: null,
    }),
    (err) => err instanceof LateOffsetError && err.code === 'late_offset_pending' && err.status === 409,
  );

  // 5. 阶段 3 落盘时同 ID 预占被替换为另一单号 -> 直接抛出 claim_identity_mismatch，绝不给新记录写 finalize_failed:
  const dbIdSwapApply = createFakeDb({
    order: {
      exchange_id: 'MALL_SWAP_A',
      userid: 'u_emp',
      product_id: 'P_MINI',
      product_name: '迟到券-Mini',
      bob_amount: 100,
      fulfilled_at: null,
      late_offset_enabled: 1,
      late_offset_max_minutes: 10,
      is_listed: 0,
    },
  });
  await assert.rejects(
    () => applyLateOffsetWithOrder(dbIdSwapApply, {}, {
      userid: 'u_emp',
      exchangeId: 'MALL_SWAP_A',
      workDate: '2026-12-21',
      punchId: '4001',
      now: ts('2026-12-26T10:00:00+08:00'),
      fetchAttendanceFn: async () => lateRec,
      approveCheckFn: async () => {
        // 模拟外部调用期间同 ID 记录被替换为另一张待确认券
        dbIdSwapApply.state.offsets[0].exchange_id = 'MALL_SWAP_B';
        dbIdSwapApply.state.offsets[0].dingtalk_approve_id = 'MALL_SWAP_B';
        return { ok: true, requestId: 'req_swap' };
      },
      notifyFn: null,
    }),
    (err) => err instanceof LateOffsetError && err.code === 'claim_identity_mismatch' && err.status === 409,
  );
  assert.equal(dbIdSwapApply.state.offsets[0].error_message, null, '绝不可给被替换的同 ID 新记录写 finalize_failed:');
  assert.equal(dbIdSwapApply.state.offsets[0].status, 'pending');

  // 6. 钉钉明确拒绝后释放预占时数据库故障 -> 向上返回 409 late_offset_pending 保持前端未决锁定，不返回可重试的普通业务错误
  const dbReleaseFail = createFakeDb({
    order: {
      exchange_id: 'MALL_REL_FAIL',
      userid: 'u_emp',
      product_id: 'P_MINI',
      product_name: '迟到券-Mini',
      bob_amount: 100,
      fulfilled_at: null,
      late_offset_enabled: 1,
      late_offset_max_minutes: 10,
      is_listed: 0,
    },
  });
  const origRun = dbReleaseFail.run.bind(dbReleaseFail);
  dbReleaseFail.run = async (sql, params) => {
    if (String(sql).includes("SET status = 'failed'")) {
      throw new Error('db_release_unavailable');
    }
    return origRun(sql, params);
  };
  await assert.rejects(
    () => applyLateOffsetWithOrder(dbReleaseFail, {}, {
      userid: 'u_emp',
      exchangeId: 'MALL_REL_FAIL',
      workDate: '2026-12-21',
      punchId: '4001',
      now: ts('2026-12-26T10:00:00+08:00'),
      fetchAttendanceFn: async () => lateRec,
      approveCheckFn: async () => {
        throw new LateOffsetError('dingtalk_approve_check_failed', '该日期考勤已封账，无法抵扣', 502, { definitive: true });
      },
      notifyFn: null,
    }),
    (err) => err instanceof LateOffsetError && err.code === 'late_offset_pending' && err.status === 409,
  );
  assert.equal(dbReleaseFail.state.offsets[0].status, 'pending');

  // 7. 确认标记持久化持续失败（3次重试皆 DB 错）时绝不进入阻塞的阶段 3 落盘，直接返 503；瞬时失败 1 次后重试成功则正常核销
  const dbMarkFail = createFakeDb({
    order: {
      exchange_id: 'MALL_MARK_FAIL',
      userid: 'u_emp',
      product_id: 'P_MINI',
      product_name: '迟到券-Mini',
      bob_amount: 100,
      fulfilled_at: null,
      late_offset_enabled: 1,
      late_offset_max_minutes: 10,
      is_listed: 0,
    },
  });
  let finalizeTouched = false;
  const origRunMF = dbMarkFail.run.bind(dbMarkFail);
  dbMarkFail.run = async (sql, params) => {
    if (String(sql).includes('SET dingtalk_request_id = COALESCE')) {
      throw new Error('transient_db_down');
    }
    if (String(sql).includes("SET status = 'succeeded'")) {
      finalizeTouched = true;
    }
    return origRunMF(sql, params);
  };
  await assert.rejects(
    () => applyLateOffsetWithOrder(dbMarkFail, {}, {
      userid: 'u_emp',
      exchangeId: 'MALL_MARK_FAIL',
      workDate: '2026-12-21',
      punchId: '4001',
      now: ts('2026-12-26T10:00:00+08:00'),
      fetchAttendanceFn: async () => lateRec,
      approveCheckFn: async () => ({ ok: true, requestId: 'req_mf' }),
      notifyFn: null,
    }),
    (err) => err instanceof LateOffsetError && err.code === 'late_offset_finalize_pending' && err.status === 503,
  );
  assert.equal(finalizeTouched, false, '确认标记未持久化前绝不可进入可能阻塞等锁的阶段 3 落盘');

  // 8. 请求在途期间外部合并写入 confirmed: 标记后，请求超时写 ambiguous: 绝不降级已确认标记
  const dbNoDowngrade = createFakeDb({
    order: {
      exchange_id: 'MALL_NO_DG',
      userid: 'u_emp',
      product_id: 'P_MINI',
      product_name: '迟到券-Mini',
      bob_amount: 100,
      fulfilled_at: null,
      late_offset_enabled: 1,
      late_offset_max_minutes: 10,
      is_listed: 0,
    },
  });
  await assert.rejects(
    () => applyLateOffsetWithOrder(dbNoDowngrade, {}, {
      userid: 'u_emp',
      exchangeId: 'MALL_NO_DG',
      workDate: '2026-12-21',
      punchId: '4001',
      now: ts('2026-12-26T10:00:00+08:00'),
      fetchAttendanceFn: async () => lateRec,
      approveCheckFn: async () => {
        dbNoDowngrade.state.offsets[0].error_message = 'confirmed:merged_backup';
        throw new Error('socket timeout');
      },
      notifyFn: null,
    }),
    (err) => err instanceof LateOffsetError && err.code === 'dingtalk_approve_check_uncertain',
  );
  assert.equal(dbNoDowngrade.state.offsets[0].error_message, 'confirmed:merged_backup', '超时写 ambiguous: 绝不可覆盖已确认标记');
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

  let offsetStatus = 'pending';
  let rewardRow = null;
  let balance = 0;
  const locks = [];
  const rewardDb = {
    async get(sql) {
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

  await handleCheckinEvent(rewardDb, {}, { data: normalCheckin });
  assert.equal(rewardRow.status, 'skipped');
  assert.equal(rewardRow.skip_reason, 'deferred_late_offset_pending');
  assert.equal(balance, 0);
  assert.ok(locks.some((l) => l[0] === 'u_ser' && l[1] === '2026-12-21'));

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
    await listEligibleLateRecordsForOrder(db, cfg, { userid: 'u_c1', exchangeId: 'MALL_CACHE_1', now: ts('2026-12-25T23:59:50+08:00') });
    await listEligibleLateRecordsForOrder(db, cfg, { userid: 'u_c1', exchangeId: 'MALL_CACHE_1', now: ts('2026-12-26T00:00:10+08:00') });

    const db2 = createFakeDb({ order: { ...db.state.order, exchange_id: 'MALL_CACHE_2', userid: 'u_c2' } });
    await listEligibleLateRecordsForOrder(db2, cfg, { userid: 'u_c2', exchangeId: 'MALL_CACHE_2', now: ts('2026-12-26T00:00:15+08:00') });

    assert.equal(getLateOffsetCacheStats().size, 3);
    clearLateOffsetCache('u_c1');
    assert.deepEqual(getLateOffsetCacheStats().keys, ['u_c2:2026-12-13:2026-12-26']);

    await listEligibleLateRecordsForOrder(db, cfg, { userid: 'u_c1', exchangeId: 'MALL_CACHE_1', now: ts('2026-12-26T00:00:20+08:00') });
    assert.equal(getLateOffsetCacheStats().size, 2);
    pruneLateOffsetCache(ts('2026-12-26T00:00:25+08:00'), { maxEntries: 1 });
    assert.deepEqual(getLateOffsetCacheStats().keys, ['u_c1:2026-12-13:2026-12-26']);

    pruneLateOffsetCache(ts('2026-12-26T00:02:00+08:00'));
    assert.equal(getLateOffsetCacheStats().size, 0);
  } finally {
    globalThis.fetch = origFetch;
    clearLateOffsetCache();
  }
});

test('用户数据清理保护进行中的 pending 迟到抵扣，并正常清理终态记录与缓存', async () => {
  // 1. 存在 pending 抵扣时必须拒绝清理（409 pending_late_offset），且不得执行任何 DELETE
  let deleteCalled = false;
  const txPending = {
    async all(sql) {
      const s = String(sql);
      if (s.includes('SELECT DISTINCT userid, work_date')) return [{ userid: 'u_p', work_date: '2026-12-21' }];
      if (s.includes('SELECT id, status FROM attendance_late_offsets')) return [{ id: 1, status: 'pending' }];
      return [];
    },
    async get() { return { locked: 1 }; },
    async run(sql) {
      if (String(sql).includes('DELETE FROM')) deleteCalled = true;
      return { changes: 0 };
    },
    async exec() {},
  };
  await assert.rejects(
    () => purgeUserBusinessData(txPending, ['u_p']),
    (err) => err.code === 'pending_late_offset' && err.status === 409,
  );
  assert.equal(deleteCalled, false, '存在 pending 抵扣时不得删除任何用户业务数据');

  // 2. 仅有 succeeded/failed 记录时按序加锁并正常清理
  const executedSql = [];
  const txClean = {
    async all(sql, params) {
      const s = String(sql);
      executedSql.push({ sql: s, params });
      if (s.includes('SELECT DISTINCT userid, work_date')) return [{ userid: 'u_del', work_date: '2026-12-21' }];
      if (s.includes('SELECT id, status FROM attendance_late_offsets')) return [{ id: 1, status: 'succeeded' }, { id: 2, status: 'failed' }];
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

  const out = await purgeUserBusinessData(txClean, ['u_del']);
  assert.equal(out.counts.attendance_late_offsets, 2);
  const redeemsLockIdx = executedSql.findIndex((x) => x.sql.includes('SELECT exchange_id FROM redeems') && x.sql.includes('FOR UPDATE'));
  const slotLockIdx = executedSql.findIndex((x) => x.sql.includes('pg_advisory_xact_lock') && x.params?.[0] === 'u_del');
  const offsetLockIdx = executedSql.findIndex((x) => x.sql.includes('SELECT id, status FROM attendance_late_offsets') && x.sql.includes('FOR UPDATE'));
  const accountsLockIdx = executedSql.findIndex((x) => x.sql.includes('SELECT userid FROM accounts') && x.sql.includes('FOR UPDATE'));
  const deleteIdx = executedSql.findIndex((x) => x.sql.includes('DELETE FROM attendance_late_offsets'));
  assert.ok(redeemsLockIdx >= 0 && slotLockIdx > redeemsLockIdx && offsetLockIdx > slotLockIdx && accountsLockIdx > offsetLockIdx && deleteIdx > accountsLockIdx);
});

test('备份恢复行为验证：同秒同错误多次 failed 保留重数且重复合并幂等、状态与订单一致性校验、旧版无抵扣表全量覆盖流程', async () => {
  // 1. 行为测试：restoreLateOffsetsInTx 合并两条同秒同错误的 failed 记录，两次导入保持 2 条不丢也不重复
  const rowsInDb = [];
  const redeemsInDb = new Map([
    ['MALL_F1', { exchange_id: 'MALL_F1', userid: 'u1', fulfilled_at: null }],
    ['MALL_OK1', { exchange_id: 'MALL_OK1', userid: 'u1', fulfilled_at: 1700000100 }],
  ]);
  let seqId = 1;
  const listedExchanges = new Set(['MALL_LISTED']);
  redeemsInDb.set('MALL_LISTED', { exchange_id: 'MALL_LISTED', userid: 'u1', fulfilled_at: null });
  const mergeSqlLog = [];
  const mergeTx = {
    async get(sql, params = []) {
      const s = String(sql);
      mergeSqlLog.push(s);
      if (s.includes('FROM redeems WHERE exchange_id')) {
        return redeemsInDb.get(String(params[0])) || null;
      }
      if (s.includes('FROM mall_order_listings')) {
        return listedExchanges.has(String(params[0])) ? { listing_id: 'L1' } : null;
      }
      if (s.includes('INSERT INTO attendance_late_offsets')) {
        const row = {
          id: seqId++,
          exchange_id: params[0],
          userid: params[1],
          work_date: params[5],
          punch_id: params[6],
          dingtalk_approve_id: params[11],
          dingtalk_request_id: params[12],
          status: params[13],
          error_message: params[14],
          created_at: params[15],
        };
        rowsInDb.push(row);
        return { id: row.id };
      }
      return null;
    },
    async all(sql, params = []) {
      if (String(sql).includes('FROM attendance_late_offsets')) {
        const [ex, uid, wd, pid] = params;
        return rowsInDb.filter(
          (r) => r.exchange_id === ex || (r.userid === uid && r.work_date === wd && r.punch_id === pid),
        );
      }
      return [];
    },
    async run(sql, params = []) {
      if (String(sql).includes('UPDATE attendance_late_offsets') && String(sql).includes('SET error_message = CASE')) {
        const [upgradeMarker, newMarker, incomingReqId, id] = params;
        const target = rowsInDb.find((r) => r.id === id && r.status === 'pending');
        if (target) {
          if (upgradeMarker) target.error_message = newMarker;
          // 严格模拟 PostgreSQL：仅在 SQL 使用 NULLIF(dingtalk_request_id, '') 时空字符串才被替换，否则保留空串
          const usesNullIf = String(sql).includes("NULLIF(dingtalk_request_id, '')");
          const currentReq = usesNullIf && target.dingtalk_request_id === '' ? null : target.dingtalk_request_id;
          if (currentReq == null && incomingReqId != null) target.dingtalk_request_id = incomingReqId;
          return { changes: 1 };
        }
        return { changes: 0 };
      }
      return { changes: 1 };
    },
    async exec() {},
  };

  const twoIdenticalFailed = [
    {
      id: 1,
      exchange_id: 'MALL_F1',
      userid: 'u1',
      work_date: '2026-12-21',
      punch_id: '7001',
      dingtalk_approve_id: 'MALL_F1',
      status: 'failed',
      error_message: 'dingtalk_approve_check_failed',
      created_at: 1700000050,
    },
    {
      id: 2,
      exchange_id: 'MALL_F1',
      userid: 'u1',
      work_date: '2026-12-21',
      punch_id: '7001',
      dingtalk_approve_id: 'MALL_F1',
      status: 'failed',
      error_message: 'dingtalk_approve_check_failed',
      created_at: 1700000050,
    },
  ];
  const firstCount = await restoreLateOffsetsInTx(mergeTx, twoIdenticalFailed, { mode: 'merge' });
  assert.equal(firstCount, 2, '首次合并应保留两条同秒同错误的失败记录');
  assert.equal(rowsInDb.length, 2);

  const secondCount = await restoreLateOffsetsInTx(mergeTx, twoIdenticalFailed, { mode: 'merge' });
  assert.equal(secondCount, 0, '重复合并同一备份应完全幂等');
  assert.equal(rowsInDb.length, 2);

  // 1b. 无 created_at 的两条相同 failed 记录在不同秒数下重复合并依然保持 2 条不重复
  const twoTimelessFailed = [
    { exchange_id: 'MALL_F1', userid: 'u1', work_date: '2026-12-22', punch_id: '7002', dingtalk_approve_id: 'MALL_F1', status: 'failed', error_message: 'dingtalk_approve_check_failed' },
    { exchange_id: 'MALL_F1', userid: 'u1', work_date: '2026-12-22', punch_id: '7002', dingtalk_approve_id: 'MALL_F1', status: 'failed', error_message: 'dingtalk_approve_check_failed' },
  ];
  assert.equal(await restoreLateOffsetsInTx(mergeTx, twoTimelessFailed, { mode: 'merge', nowTs: () => 1700000100 }), 2);
  assert.equal(await restoreLateOffsetsInTx(mergeTx, twoTimelessFailed, { mode: 'merge', nowTs: () => 1700000999 }), 0, '跨秒重复合并无时间戳 failed 记录必须幂等');
  assert.equal(rowsInDb.filter((r) => r.punch_id === '7002').length, 2);

  // 2. 预检与落库校验拒绝非法 status、pending 的非正 created_at（如 0）、以及订单状态不匹配的活跃记录
  assert.match(
    validateLateOffsetRowPreflight({ exchange_id: 'M1', userid: 'u1', work_date: '2026-12-21', punch_id: '1', status: 'suceeded' }, { mode: 'overwrite', redeemMap: redeemsInDb }),
    /不支持的 status/,
  );
  assert.match(
    validateLateOffsetRowPreflight({ exchange_id: 'MALL_F1', userid: 'u1', work_date: '2026-12-21', punch_id: '1', status: 'pending', created_at: 0, error_message: null }, { mode: 'overwrite', redeemMap: redeemsInDb }),
    /created_at 必须为正整数秒级时间戳/,
  );
  assert.match(
    validateLateOffsetRowPreflight({ exchange_id: 'MALL_F1', userid: 'u1', work_date: '2026-12-21', punch_id: '1', status: 'pending', created_at: 1798243200000, error_message: null }, { mode: 'overwrite', redeemMap: redeemsInDb, nowSec: 1700000000 }),
    /不得晚于当前秒级时间/,
  );
  assert.match(
    validateLateOffsetRowPreflight({ exchange_id: 'MALL_F1', userid: 'u1', work_date: '2026-02-30', punch_id: '1', status: 'pending', created_at: 1700000000 }, { mode: 'overwrite', redeemMap: redeemsInDb, nowSec: 1700000100 }),
    /work_date 非法/,
  );
  assert.match(
    validateLateOffsetRowPreflight({ exchange_id: 'MALL_F1', userid: 'u1', work_date: '2026-12-21', punch_id: 'not-a-num', status: 'pending', created_at: 1700000000 }, { mode: 'overwrite', redeemMap: redeemsInDb, nowSec: 1700000100 }),
    /punch_id 必须为正整数/,
  );
  // 拒绝前导零、首尾空格等非规范日期/打卡 ID
  assert.match(
    validateLateOffsetRowPreflight({ exchange_id: 'MALL_F1', userid: 'u1', work_date: ' 2026-12-21', punch_id: '123', status: 'pending', created_at: 1700000000 }, { mode: 'overwrite', redeemMap: redeemsInDb, nowSec: 1700000100 }),
    /work_date 非法/,
  );
  assert.match(
    validateLateOffsetRowPreflight({ exchange_id: 'MALL_F1', userid: 'u1', work_date: '2026-12-21', punch_id: '000123', status: 'pending', created_at: 1700000000 }, { mode: 'overwrite', redeemMap: redeemsInDb, nowSec: 1700000100 }),
    /punch_id 必须为正整数/,
  );
  assert.match(
    validateLateOffsetRowPreflight({ exchange_id: 'MALL_F1', userid: 'u1', work_date: '2026-12-21', punch_id: ' 123 ', status: 'pending', created_at: 1700000000 }, { mode: 'overwrite', redeemMap: redeemsInDb, nowSec: 1700000100 }),
    /punch_id 必须为正整数/,
  );
  // 拒绝显式空白 dingtalk_approve_id 以及 overwrite 模式下关联活跃挂单的 pending 记录
  assert.match(
    validateLateOffsetRowPreflight({ exchange_id: 'MALL_F1', userid: 'u1', work_date: '2026-12-21', punch_id: '123', dingtalk_approve_id: '   ', status: 'pending', created_at: 1700000000 }, { mode: 'overwrite', redeemMap: redeemsInDb, nowSec: 1700000100 }),
    /dingtalk_approve_id 不得为空白/,
  );
  assert.match(
    validateLateOffsetRowPreflight({ exchange_id: 'MALL_F1', userid: 'u1', work_date: '2026-12-21', punch_id: '123', original_time_result: 'Normal', status: 'pending', created_at: 1700000000 }, { mode: 'overwrite', redeemMap: redeemsInDb, nowSec: 1700000100 }),
    /original_time_result 必须为 Late 或 SeriousLate/,
  );
  assert.match(
    validateLateOffsetRowPreflight(
      { exchange_id: 'MALL_LISTED', userid: 'u1', work_date: '2026-12-21', punch_id: '123', status: 'pending', created_at: 1700000000 },
      { mode: 'overwrite', redeemMap: redeemsInDb, activeListingExchangeIds: listedExchanges, nowSec: 1700000100 },
    ),
    /正在市场上架/,
  );
  assert.match(
    validateLateOffsetRowPreflight({ exchange_id: 'MALL_OK1', userid: 'u1', work_date: '2026-12-21', punch_id: '1', status: 'pending' }, { mode: 'overwrite', redeemMap: redeemsInDb }),
    /pending 迟到抵扣必须关联同一用户的未核销订单/,
  );
  assert.equal(
    validateLateOffsetRowPreflight({ exchange_id: 'MALL_OK1', userid: 'u1', work_date: '2026-12-21', punch_id: '1', status: 'succeeded' }, { mode: 'overwrite', redeemMap: redeemsInDb }),
    null,
  );
  await assert.rejects(
    () => restoreLateOffsetsInTx(mergeTx, [{ exchange_id: 'MALL_F1', userid: 'u1', work_date: '2026-12-21', punch_id: '7002', status: 'bad_status' }], { mode: 'merge' }),
    /不支持的迟到抵扣状态/,
  );
  await assert.rejects(
    () => restoreLateOffsetsInTx(mergeTx, [{ exchange_id: 'MALL_F1', userid: 'u1', work_date: '2026-12-21', punch_id: '7002', status: 'pending', created_at: 0, error_message: null }], { mode: 'merge' }),
    /created_at 必须为正整数秒级时间戳/,
  );
  await assert.rejects(
    () => restoreLateOffsetsInTx(mergeTx, [{ exchange_id: 'MALL_F1', userid: 'u1', work_date: '2026-12-21', punch_id: '7002', status: 'pending', created_at: 1798243200000 }], { mode: 'merge', nowTs: () => 1700000000 }),
    /不得晚于当前秒级时间/,
  );
  await assert.rejects(
    () => restoreLateOffsetsInTx(mergeTx, [{ exchange_id: 'MALL_F1', userid: 'u1', work_date: '2026-02-30', punch_id: '7002', status: 'pending', created_at: 1700000000 }], { mode: 'merge', nowTs: () => 1700000100 }),
    /work_date 非法/,
  );
  await assert.rejects(
    () => restoreLateOffsetsInTx(mergeTx, [{ exchange_id: 'MALL_F1', userid: 'u1', work_date: '2026-12-21', punch_id: '000123', status: 'pending', created_at: 1700000000 }], { mode: 'merge', nowTs: () => 1700000100 }),
    /punch_id 必须为规范正整数/,
  );
  // merge 与 overwrite 模式均拒绝关联正在上架订单的 pending 记录及空白 dingtalk_approve_id
  await assert.rejects(
    () => restoreLateOffsetsInTx(mergeTx, [{ exchange_id: 'MALL_F1', userid: 'u1', work_date: '2026-12-21', punch_id: '7003', dingtalk_approve_id: '', status: 'pending', created_at: 1700000000 }], { mode: 'merge', nowTs: () => 1700000100 }),
    /dingtalk_approve_id 不得为空白/,
  );
  await assert.rejects(
    () => restoreLateOffsetsInTx(mergeTx, [{ exchange_id: 'MALL_LISTED', userid: 'u1', work_date: '2026-12-21', punch_id: '7003', status: 'pending', created_at: 1700000000 }], { mode: 'merge', nowTs: () => 1700000100 }),
    /正在市场上架/,
  );
  await assert.rejects(
    () => restoreLateOffsetsInTx(mergeTx, [{ exchange_id: 'MALL_LISTED', userid: 'u1', work_date: '2026-12-21', punch_id: '7003', status: 'pending', created_at: 1700000000 }], { mode: 'overwrite', nowTs: () => 1700000100 }),
    /正在市场上架/,
  );
  assert.ok(mergeSqlLog.some((s) => s.includes('FROM redeems WHERE exchange_id') && s.includes('FOR UPDATE')), 'merge 活跃抵扣必须锁关联 redeems 行');

  // merge 合并等价 pending 时升级保留更强确认证据并替换空字符串 dingtalk_request_id，且反向合并不降级
  await assert.rejects(
    () => restoreLateOffsetsInTx(mergeTx, [{ exchange_id: 'MALL_F1', userid: 'u1', work_date: '2026-12-21', punch_id: '7011', original_time_result: 'Normal', status: 'pending', created_at: 1700000000 }], { mode: 'merge', nowTs: () => 1700000100 }),
    /original_time_result 必须为 Late 或 SeriousLate/,
  );
  await restoreLateOffsetsInTx(mergeTx, [{
    exchange_id: 'MALL_F1',
    userid: 'u1',
    work_date: '2026-12-21',
    punch_id: '7010',
    dingtalk_approve_id: 'MALL_F1',
    dingtalk_request_id: '',
    status: 'pending',
    error_message: null,
    created_at: 1700000000,
  }], { mode: 'merge', nowTs: () => 1700000100 });
  const pendingMergedRow = rowsInDb.find((r) => r.punch_id === '7010');
  assert.equal(pendingMergedRow.error_message, null);
  assert.equal(pendingMergedRow.dingtalk_request_id, '');
  await restoreLateOffsetsInTx(mergeTx, [{
    exchange_id: 'MALL_F1',
    userid: 'u1',
    work_date: '2026-12-21',
    punch_id: '7010',
    dingtalk_approve_id: 'MALL_F1',
    dingtalk_request_id: 'req_upgrade_1',
    status: 'pending',
    error_message: 'finalize_failed:40001',
    created_at: 1700000000,
  }], { mode: 'merge', nowTs: () => 1700000100 });
  assert.equal(pendingMergedRow.error_message, 'finalize_failed:40001', '应升级保留确认标记');
  assert.equal(pendingMergedRow.dingtalk_request_id, 'req_upgrade_1', '应通过 NULLIF 替换空字符串 request_id');
  // 再次用旧的无标记 pending 合并不得降级已确认记录
  await restoreLateOffsetsInTx(mergeTx, [{
    exchange_id: 'MALL_F1',
    userid: 'u1',
    work_date: '2026-12-21',
    punch_id: '7010',
    dingtalk_approve_id: 'MALL_F1',
    status: 'pending',
    error_message: null,
    created_at: 1700000000,
  }], { mode: 'merge', nowTs: () => 1700000100 });
  assert.equal(pendingMergedRow.error_message, 'finalize_failed:40001', '绝不可把已确认 pending 降级为未确认');
  await assert.rejects(
    () => restoreLateOffsetsInTx(mergeTx, [{ exchange_id: 'MALL_OK1', userid: 'u1', work_date: '2026-12-21', punch_id: '7002', status: 'pending' }], { mode: 'merge' }),
    /pending 迟到抵扣必须关联同一用户的未核销订单/,
  );

  // 2b. 备份商品迟到上限校验：拒绝开启态超 240 分钟或 <=0，旧备份省略列保留现存有效配置
  assert.match(
    validateBackupProductLateOffset({ product_id: 'P1', late_offset_enabled: 1, late_offset_max_minutes: 300 }).error,
    /1\.\.240/,
  );
  assert.match(
    validateBackupProductLateOffset({ product_id: 'P1', late_offset_enabled: 1, late_offset_max_minutes: 0 }).error,
    /1\.\.240/,
  );
  const mergedPreserved = validateBackupProductLateOffset(
    { product_id: 'P1', product_name: '迟到券-Plus', bob_amount: 300 },
    { late_offset_enabled: 1, late_offset_max_minutes: 20 },
  );
  assert.equal(mergedPreserved.error, null);
  assert.equal(mergedPreserved.late_offset_enabled, 1);
  assert.equal(mergedPreserved.late_offset_max_minutes, 20);

  // 3. 真实调用 POST /backup/import 路由验证省略 attendance_late_offsets 的旧版全量覆盖导入：
  //    a) 在线库有现存抵扣且未确认 -> 返回 400 confirm_clear_late_offsets_required（不被完整性校验阻断）
  //    b) 传入 confirm_clear_late_offsets=true 且在线库存在 pending -> 在排他锁事务内返回 409 pending_late_offsets_active
  const routes = {};
  const fakeRouter = {
    get(p, ...handlers) { routes[`GET ${p}`] = handlers[handlers.length - 1]; },
    post(p, ...handlers) { routes[`POST ${p}`] = handlers[handlers.length - 1]; },
    delete(p, ...handlers) { routes[`DELETE ${p}`] = handlers[handlers.length - 1]; },
  };
  registerAdminBackupRoutes(fakeRouter);
  const importHandler = routes['POST /backup/import'];
  assert.equal(typeof importHandler, 'function');

  const legacyFullTables = [
    'users', 'accounts', 'external_accounts', 'bob_tokens', 'ledger', 'redeems', 'mall_order_listings', 'redeem_cdks',
    'mall_products', 'charity_projects', 'charity_contributions', 'attendance_reward_records',
    'mall_opening_schedule', 'red_packet_activity', 'red_packet_items', 'auction_activities', 'auction_bids',
    'gala_events', 'gala_pools', 'gala_participants', 'gala_rounds', 'gala_round_winners', 'gala_reserved_slots',
    'content_faq', 'content_announcements', 'content_announcement_revisions', 'content_announcement_acknowledgements',
    'system_versions', 'user_feedback', 'user_feedback_messages', 'audit_logs',
    'admin_roles', 'admin_user_roles', 'system_settings',
  ];
  const legacyData = Object.fromEntries(legacyFullTables.map((t) => [t, []]));
  const legacyMetaTables = Object.fromEntries(legacyFullTables.map((t) => [t, 0]));
  const legacyBackup = {
    _meta: { version: 2, mode: 'full', galaFormat: 1, tables: legacyMetaTables },
    data: legacyData,
  };

  async function runImport({ body, liveTotal = 0, liveTotalInTx = liveTotal, livePending = 0 }) {
    let inTx = false;
    const makeHandle = (scopedTx) => ({
      async get(sql) {
        const s = String(sql);
        if (s.includes("FROM attendance_late_offsets WHERE status = 'pending'")) return { cnt: livePending };
        if (s.includes('FROM attendance_late_offsets')) return { cnt: scopedTx ? liveTotalInTx : liveTotal };
        if (s.includes('pg_advisory_xact_lock')) return { locked: 1 };
        return null;
      },
      async all() { return []; },
      async run() { return { changes: 0 }; },
      async exec() {},
      async transaction(fn) {
        inTx = true;
        try {
          return await fn(makeHandle(true));
        } finally {
          inTx = false;
        }
      },
    });
    const dbMock = makeHandle(inTx);
    const resOut = { statusCode: 200, body: null };
    const req = {
      body,
      adminSession: { userid: 'admin1', name: '超管', isSuperAdmin: true },
      app: { locals: { db: dbMock, cfg: { adminUserids: ['admin1'] } } },
    };
    const res = {
      status(code) { resOut.statusCode = code; return res; },
      json(payload) { resOut.body = payload; return res; },
    };
    await importHandler(req, res);
    return resOut;
  }

  // a) 省略 attendance_late_offsets 且在线库有 1 条记录，未传 confirm_clear_late_offsets -> 400 confirm_clear_late_offsets_required
  const resNeedConfirm = await runImport({
    body: { mode: 'overwrite', backup: legacyBackup },
    liveTotal: 1,
    livePending: 0,
  });
  assert.equal(resNeedConfirm.statusCode, 400);
  assert.equal(resNeedConfirm.body?.reason, 'confirm_clear_late_offsets_required');
  assert.deepEqual(resNeedConfirm.body?.extraClearedTables, ['attendance_late_offsets']);

  // b) 预检时为空，但拿到排他表锁时新增了 1 条已生效抵扣 -> 锁内复核拦截并返回 400 confirm_clear_late_offsets_required
  const resRaceConfirm = await runImport({
    body: { mode: 'overwrite', backup: legacyBackup },
    liveTotal: 0,
    liveTotalInTx: 1,
    livePending: 0,
  });
  assert.equal(resRaceConfirm.statusCode, 400);
  assert.equal(resRaceConfirm.body?.reason, 'confirm_clear_late_offsets_required');

  // c) 传入 confirm_clear_late_offsets=true 但在线库存在 pending 抵扣 -> 409 pending_late_offsets_active
  const resBlockedPending = await runImport({
    body: { mode: 'overwrite', confirm_clear_late_offsets: true, backup: legacyBackup },
    liveTotal: 1,
    livePending: 1,
  });
  assert.equal(resBlockedPending.statusCode, 409);
  assert.equal(resBlockedPending.body?.reason, 'pending_late_offsets_active');
});

test('路由、备份与前端静态安全约束：时间预算对账、备份确认与合并防撞、未决态 UI 锁定', () => {
  const mallRoute = readFileSync(fileURLToPath(new URL('../../src/routes/mall.js', import.meta.url)), 'utf8');
  const redeemRoute = readFileSync(fileURLToPath(new URL('../../src/routes/redeem.js', import.meta.url)), 'utf8');
  const adminRoute = readFileSync(fileURLToPath(new URL('../../src/routes/admin/index.js', import.meta.url)), 'utf8');
  const backupRoute = readFileSync(fileURLToPath(new URL('../../src/routes/admin/backupRoutes.js', import.meta.url)), 'utf8');
  const dbInit = readFileSync(fileURLToPath(new URL('../../src/db/init.js', import.meta.url)), 'utf8');
  const appSrc = readFileSync(fileURLToPath(new URL('../../src/app.js', import.meta.url)), 'utf8');
  const mallJs = readFileSync(fileURLToPath(new URL('../../src/pages/assets/mall.js', import.meta.url)), 'utf8');

  // 非部分索引支持 merge 历史记录按 exchange_id 高效查询；应用启动时挂载后台定时对账任务
  assert.match(dbInit, /CREATE INDEX IF NOT EXISTS idx_late_offsets_exchange_id\s+ON attendance_late_offsets\(exchange_id\)/);
  assert.match(appSrc, /startLateOffsetReconcileScheduler\(\{ db, cfg \}\)/);

  // 订单历史仅向原抵扣员工展示回执，且对账受时间预算与查询上限约束；未知异常不向员工泄露原始报错
  assert.match(mallRoute, /ON lo\.exchange_id = r\.exchange_id AND lo\.userid = r\.userid AND lo\.status = 'succeeded'/);
  assert.match(mallRoute, /Promise\.race\([\s\S]*?maxLookups:\s*3[\s\S]*?budgetMs:\s*1500/);
  assert.equal((mallRoute.match(/order has pending late offset/g) || []).length >= 4, true);
  assert.match(mallRoute, /\[LateOffset\] list late records unexpected error/);
  assert.match(mallRoute, /\[LateOffset\] apply late offset unexpected error/);

  // 扫码核销、后台核销与用户清理 pending 抵扣均映射 409；后台编辑商品事务内 FOR UPDATE 且省略两列时不覆写迟到列
  assert.match(redeemRoute, /message === 'order has pending late offset'[\s\S]*?status\(409\)/);
  assert.match(adminRoute, /message === 'order has pending late offset'[\s\S]*?status\(409\)/);
  assert.match(adminRoute, /err\?\.code === 'pending_late_offset'[\s\S]*?status\(409\)/);
  assert.match(adminRoute, /SELECT id, cdk_enabled, late_offset_enabled, late_offset_max_minutes FROM mall_products WHERE product_id = \? LIMIT 1 FOR UPDATE/);
  assert.match(adminRoute, /if \(!creating && !hasLateEnabled && !hasLateMax\)/);
  assert.match(adminRoute, /normalizeMallProductInput\(body, exists \|\| null\)/);

  // 备份：旧备份可选省略表 + 排他锁内二次清空确认 + 状态/时间戳/商品限额校验 + 同秒多次 failed 保留重数
  assert.match(backupRoute, /optionalFullTables = new Set\(\['auction_activities', 'auction_bids', 'external_accounts', 'attendance_late_offsets'\]\)/);
  assert.match(backupRoute, /pending_late_offsets_active/);
  assert.match(backupRoute, /confirmClearLateOffsetsRequired/);
  assert.match(backupRoute, /VALID_LATE_OFFSET_STATUSES = new Set\(\['pending', 'succeeded', 'failed'\]\)/);
  assert.match(backupRoute, /validateBackupProductLateOffset/);
  assert.match(backupRoute, /pending 迟到抵扣必须关联同一用户的未核销订单/);
  assert.match(backupRoute, /succeeded 迟到抵扣必须关联同一用户的已核销订单/);
  assert.match(backupRoute, /matchedExistingFailedIds/);
  assert.match(backupRoute, /insertedThisImportIds/);
  assert.match(backupRoute, /迟到券抵扣记录冲突/);
  assert.match(backupRoute, /bumpSerial\(tx, 'attendance_late_offsets'\)/);

  // 备份：旧备份省略两列直接保留目标库列、部分列提供时加 FOR UPDATE 锁行
  assert.match(backupRoute, /SELECT late_offset_enabled, late_offset_max_minutes FROM mall_products WHERE product_id = \$1 LIMIT 1 FOR UPDATE/);
  assert.match(backupRoute, /if \(mode !== 'overwrite' && !hasLateEnabled && !hasLateMax\)/);

  // 前端：按订单持久化未决锁、单调递增请求序号防旧响应覆盖、动态同步 max_minutes 胶囊、终态（含已上架/关闭抵扣）关闭并刷新、资格失效刷新候选
  assert.match(mallJs, /UNRESOLVED_LATE_OFFSET_CODES/);
  assert.match(mallJs, /TERMINAL_LATE_OFFSET_CODES = new Set\(\[[\s\S]*?'order_listed_in_market'[\s\S]*?'product_not_late_offset'/);
  assert.match(mallJs, /STALE_ELIGIBILITY_CODES = new Set\(\[[\s\S]*?'duplicate_offset'/);
  assert.match(mallJs, /handleTerminalLateOffsetError/);
  assert.match(mallJs, /lateOffsetUnresolvedIds = new Set\(\)/);
  assert.match(mallJs, /let lateOffsetLoadSeq = 0;/);
  assert.match(mallJs, /const reqSeq = \+\+lateOffsetLoadSeq;/);
  assert.match(mallJs, /state\.lateOffsetOrder\.late_offset_max_minutes = liveMaxMinutes;/);
  assert.match(mallJs, /const submittedExchangeId = String\(order\.exchange_id\)/);
  assert.match(mallJs, /btnLateOffsetShowQr[\s\S]*?if \(state\.lateOffsetBusy \|\| state\.lateOffsetUnresolved\) return;/);
  assert.match(mallJs, /btnLateOffsetMarket[\s\S]*?if \(state\.lateOffsetBusy \|\| state\.lateOffsetUnresolved\) return;/);
  assert.match(mallJs, /btnLateOffsetRefund[\s\S]*?if \(state\.lateOffsetBusy \|\| state\.lateOffsetUnresolved\) return;/);
});

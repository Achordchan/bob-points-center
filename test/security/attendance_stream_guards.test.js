import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { WebSocketServer } from 'ws';

import {
  handleAttendanceRecord,
  handleCheckinEvent,
  reconcileAttendanceRewards,
  seedAttendanceRewardRecordsFromAudit,
  shouldDeferStreamSourceCheck,
} from '../../src/services/attendanceRewardService.js';
import { startDingtalkStream } from '../../src/services/dingtalkStreamService.js';

function cstMs(isoWithoutTz) {
  return Date.parse(`${isoWithoutTz}+08:00`);
}

function createAttendanceMemoryDb(settings = {}) {
  const effectiveSettings = {
    enabled: true,
    testMode: false,
    onlyCheckin: true,
    workStartTime: '08:30',
    lateGraceMinutes: 0,
    maxPerDay: 1,
    rewardMin: 5,
    rewardMax: 5,
    reason: '打卡奖励',
    departmentMode: 'all',
    ...settings,
  };
  const state = {
    records: [],
    nextId: 1,
    balance: 0,
    audits: [],
    offsets: [],
  };

  const api = {
    state,
    async get(sql, params = []) {
      const s = String(sql);
      if (s.includes('FROM system_settings')) {
        return { value: JSON.stringify(effectiveSettings) };
      }
      if (s.includes('FROM users WHERE userid')) {
        return { userid: params[0], name: '测试员工' };
      }
      if (s.includes('FROM attendance_reward_records') && s.includes('COUNT(*)')) {
        const [userid, workDate] = params;
        const cnt = state.records.filter((r) => r.userid === userid && r.work_date === workDate && r.status === 'rewarded').length;
        return { cnt };
      }
      if (s.includes('FROM attendance_reward_records') && s.includes('check_time_ms > ?')) {
        const [userid, workDate, checkTimeMs] = params;
        return state.records.find(
          (r) => r.userid === userid && r.work_date === workDate && r.check_type === 'on_duty' && r.check_time_ms > Number(checkTimeMs),
        ) || null;
      }
      if (s.includes('COUNT(*)') && s.includes('FROM attendance_reward_records')) {
        const [userid, workDate] = params;
        const cnt = state.records.filter(
          (r) => r.userid === userid && r.work_date === workDate && r.status === 'rewarded',
        ).length;
        return { cnt };
      }
      if (s.includes('FROM attendance_reward_records') && s.includes("skip_reason = 'max_per_day'") && s.includes('SELECT id')) {
        const [userid, workDate] = params;
        return state.records.find(
          (r) => r.userid === userid && r.work_date === workDate && r.status === 'skipped' && r.skip_reason === 'max_per_day',
        ) || null;
      }
      if (s.includes('FROM attendance_reward_records') && s.includes("notify_status = 'historical'")) {
        const [userid, workDate, checkTimeMs, effectiveWorkDate] = params;
        return state.records.find(
          (r) => r.userid === userid
            && r.work_date === workDate
            && r.check_time_ms === Number(checkTimeMs)
            && r.notify_status === 'historical'
            && r.work_date !== effectiveWorkDate,
        ) || null;
      }
      if (s.includes('FROM attendance_reward_records')) {
        const [userid, workDate, checkTimeMs] = params;
        return state.records.find(
          (r) => r.userid === userid && r.work_date === workDate && r.check_time_ms === Number(checkTimeMs),
        ) || null;
      }
      if (s.includes('FROM attendance_late_offsets')) {
        const [userid, workDate] = params;
        const includesPending = /status\s+IN\s*\(\s*'pending'\s*,\s*'succeeded'\s*\)/i.test(s);
        const allowed = includesPending ? ['pending', 'succeeded'] : ['succeeded'];
        const matched = state.offsets.filter(
          (o) => o.userid === userid && o.work_date === workDate && allowed.includes(o.status),
        );
        matched.sort((a, b) => (a.status === 'succeeded' ? 0 : 1) - (b.status === 'succeeded' ? 0 : 1));
        return matched[0] || null;
      }
      if (s.includes('FROM accounts')) {
        return { balance: state.balance };
      }
      return null;
    },
    async all(sql) {
      const s = String(sql);
      if (s.includes('FROM audit_logs')) return [];
      if (s.includes('FROM users')) return [{ userid: 'u1' }];
      if (s.includes('FROM attendance_reward_records') && s.includes("skip_reason = 'max_per_day'")) {
        return state.records.filter((r) => r.status === 'skipped' && r.skip_reason === 'max_per_day');
      }
      if (s.includes('FROM attendance_reward_records')) return [];
      return [];
    },
    async run(sql, params = []) {
      const s = String(sql);
      if (s.includes('INSERT INTO attendance_reward_records')) {
        const [userid, name, workDate, checkTimeMs, checkTimeText, checkType, sourceType, timeResult, eventSource] = params;
        const exists = state.records.find(
          (r) => r.userid === userid && r.work_date === workDate && r.check_time_ms === Number(checkTimeMs),
        );
        if (!exists) {
          state.records.push({
            id: state.nextId++,
            userid,
            user_name_snapshot: name,
            work_date: workDate,
            check_time_ms: Number(checkTimeMs),
            check_time_text: checkTimeText,
            check_type: checkType,
            source_type: sourceType,
            time_result: timeResult,
            event_source: eventSource,
            status: 'pending',
            skip_reason: null,
            reward_amount: null,
            reward_reason: null,
            notify_status: null,
          });
        }
        return { changes: exists ? 0 : 1 };
      }
      if (s.includes('UPDATE attendance_reward_records') && s.includes("skip_reason = 'max_per_day'")) {
        const [userid, workDate] = params;
        let changes = 0;
        for (const r of state.records) {
          if (r.userid === userid && r.work_date === workDate && r.status === 'skipped' && r.skip_reason === 'max_per_day') {
            r.status = 'pending';
            r.skip_reason = null;
            r.notify_status = null;
            changes += 1;
          }
        }
        return { changes };
      }
      if (s.includes('UPDATE attendance_reward_records SET')) {
        const setPart = s.slice(s.indexOf('SET') + 3, s.indexOf(', updated_at'));
        const cols = setPart.split(',').map((c) => c.trim().split('=')[0].trim());
        const id = params[params.length - 1];
        const row = state.records.find((r) => r.id === id);
        if (row) {
          cols.forEach((col, i) => { row[col] = params[i]; });
        }
        return { changes: row ? 1 : 0 };
      }
      if (s.includes('UPDATE accounts SET balance = balance +')) {
        state.balance += Number(params[0] || 0);
        return { changes: 1 };
      }
      if (s.includes('INSERT INTO audit_logs')) {
        state.audits.push(params);
        return { changes: 1 };
      }
      return { changes: 1 };
    },
    async exec() {},
    async transaction(fn) {
      return await fn(api);
    },
  };
  return api;
}

test('Stream 来源校验判定：实时正常打卡立即放行，跨天/延迟/整分延迟/倒序补卡全部暂缓核验', () => {
  const normal = {
    work_date: '2026-12-29',
    check_time_ms: cstMs('2026-12-29T08:25:17'),
    source_type: '',
  };
  assert.deepEqual(
    shouldDeferStreamSourceCheck(normal, { nowMs: cstMs('2026-12-29T08:25:20') }),
    { defer: false, reason: '' },
  );

  // 整分整秒但在 15 秒内实时到达：放行
  const exactMinuteRealtime = {
    work_date: '2026-12-29',
    check_time_ms: cstMs('2026-12-29T08:30:00'),
    source_type: '',
  };
  assert.deepEqual(
    shouldDeferStreamSourceCheck(exactMinuteRealtime, { nowMs: cstMs('2026-12-29T08:30:03') }),
    { defer: false, reason: '' },
  );

  // 整分整秒且超过 15 秒延迟：暂缓
  assert.deepEqual(
    shouldDeferStreamSourceCheck(exactMinuteRealtime, { nowMs: cstMs('2026-12-29T08:30:30') }),
    { defer: true, reason: 'round_minute_delayed' },
  );

  // 跨天补卡：暂缓
  assert.deepEqual(
    shouldDeferStreamSourceCheck(
      { work_date: '2026-12-18', check_time_ms: cstMs('2026-12-18T08:30:00'), source_type: '' },
      { nowMs: cstMs('2026-12-26T23:45:10') },
    ),
    { defer: true, reason: 'cross_day' },
  );

  // 当天延迟超过 2 分钟：暂缓
  assert.deepEqual(
    shouldDeferStreamSourceCheck(
      { work_date: '2026-12-29', check_time_ms: cstMs('2026-12-29T08:29:15'), source_type: '' },
      { nowMs: cstMs('2026-12-29T08:39:16') },
    ),
    { defer: true, reason: 'delayed_stream_event' },
  );

  // 当天已有更晚的上班打卡（例如先迟到后补卡）：即使 1 分钟内也暂缓
  assert.deepEqual(
    shouldDeferStreamSourceCheck(
      { work_date: '2026-12-29', check_time_ms: cstMs('2026-12-29T08:29:43'), source_type: '' },
      { nowMs: cstMs('2026-12-29T08:30:30'), hasLaterOnDutyRecord: true },
    ),
    { defer: true, reason: 'earlier_than_existing_on_duty' },
  );

  // 显式携带 sourceType 时不走暂缓
  assert.deepEqual(
    shouldDeferStreamSourceCheck(
      { work_date: '2026-12-18', check_time_ms: cstMs('2026-12-18T08:30:00'), source_type: 'USER' },
      { nowMs: cstMs('2026-12-26T23:45:10') },
    ),
    { defer: false, reason: '' },
  );
});

test('手工补卡/HR 改考勤经 Stream 推送时不误发币，reconcile 按权威 sourceType 分别拦截 APPROVE 与放行真实延迟打卡', async () => {
  // 场景 A：跨天手工补卡（模拟 12-26 23:45 修正 12-18 08:30）-> Stream 直接暂缓不发币
  const crossDayDb = createAttendanceMemoryDb();
  await handleCheckinEvent(crossDayDb, {}, {
    data: { userId: 'u1', checkTime: cstMs('2026-12-18T08:30:00') },
    nowMs: cstMs('2026-12-26T23:45:10'),
  });
  assert.equal(crossDayDb.state.balance, 0);
  assert.equal(crossDayDb.state.records[0].status, 'skipped');
  assert.equal(crossDayDb.state.records[0].skip_reason, 'deferred_stream_source_check');

  // 场景 B：当天先迟到（08:31:10），15 秒后 HR 手工改为非整分 08:29:43（延迟 < 2 分钟）-> 命中倒序上班卡暂缓 -> reconcile 查到 APPROVE 彻底拦截
  const patchDb = createAttendanceMemoryDb();
  await handleCheckinEvent(patchDb, {}, {
    data: { userId: 'u1', checkTime: cstMs('2026-12-29T08:31:10') },
    nowMs: cstMs('2026-12-29T08:31:12'),
  });
  assert.equal(patchDb.state.records[0].skip_reason, 'skipped_late');

  await handleCheckinEvent(patchDb, {}, {
    data: { userId: 'u1', checkTime: cstMs('2026-12-29T08:29:43') },
    nowMs: cstMs('2026-12-29T08:31:25'),
  });
  assert.equal(patchDb.state.balance, 0);
  assert.equal(patchDb.state.records[1].status, 'skipped');
  assert.equal(patchDb.state.records[1].skip_reason, 'deferred_stream_source_check');

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      if (String(url).includes('/gettoken')) {
        const body = { errcode: 0, access_token: 'tok', expires_in: 7200 };
        return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
      }
      const body = {
        errcode: 0,
        recordresult: [{
          userId: 'u1',
          userCheckTime: cstMs('2026-12-29T08:29:43'),
          checkType: 'OnDuty',
          sourceType: 'APPROVE',
          timeResult: 'Normal',
        }],
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    };
    await reconcileAttendanceRewards(
      patchDb,
      { dingtalk: { appKey: 'stream-guard-k1', appSecret: 's' } },
      { date: '2026-12-29', userids: ['u1'] },
    );
    assert.equal(patchDb.state.balance, 0);
    assert.equal(patchDb.state.records[1].status, 'skipped');
    assert.equal(patchDb.state.records[1].skip_reason, 'skipped_approve_source');
    assert.equal(patchDb.state.records[1].source_type, 'APPROVE');

    // 场景 C：reconcile 返回空/空白 sourceType 时不得提前解除暂缓；待后续明确返回 APPROVE 或 USER 才收口
    const missingSourceDb = createAttendanceMemoryDb();
    await handleCheckinEvent(missingSourceDb, {}, {
      data: { userId: 'u1', checkTime: cstMs('2026-12-29T08:25:12') },
      nowMs: cstMs('2026-12-29T09:06:31'),
    });
    assert.equal(missingSourceDb.state.balance, 0);
    assert.equal(missingSourceDb.state.records[0].skip_reason, 'deferred_stream_source_check');

    // reconcile 缺少 sourceType（空白字符串）：必须保持暂缓、不发币
    globalThis.fetch = async (url) => {
      if (String(url).includes('/gettoken')) {
        const body = { errcode: 0, access_token: 'tok', expires_in: 7200 };
        return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
      }
      const body = {
        errcode: 0,
        recordresult: [{
          userId: 'u1',
          userCheckTime: cstMs('2026-12-29T08:25:12'),
          checkType: 'OnDuty',
          sourceType: '   ',
          timeResult: 'Normal',
        }],
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    };
    await reconcileAttendanceRewards(
      missingSourceDb,
      { dingtalk: { appKey: 'stream-guard-k-empty', appSecret: 's' } },
      { date: '2026-12-29', userids: ['u1'] },
    );
    assert.equal(missingSourceDb.state.balance, 0, 'reconcile 缺少 sourceType 时不得绕过暂缓发币');
    assert.equal(missingSourceDb.state.records[0].status, 'skipped');
    assert.equal(missingSourceDb.state.records[0].skip_reason, 'deferred_stream_source_check');

    // 后续 reconcile 明确返回 sourceType=USER（真实延迟打卡）：解除暂缓并正常发币
    globalThis.fetch = async (url) => {
      if (String(url).includes('/gettoken')) {
        const body = { errcode: 0, access_token: 'tok', expires_in: 7200 };
        return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
      }
      const body = {
        errcode: 0,
        recordresult: [{
          userId: 'u1',
          userCheckTime: cstMs('2026-12-29T08:25:12'),
          checkType: 'OnDuty',
          sourceType: 'USER',
          timeResult: 'Normal',
        }],
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    };
    await reconcileAttendanceRewards(
      missingSourceDb,
      { dingtalk: { appKey: 'stream-guard-k2', appSecret: 's' } },
      { date: '2026-12-29', userids: ['u1'] },
    );
    assert.equal(missingSourceDb.state.balance, 5);
    assert.equal(missingSourceDb.state.records[0].status, 'rewarded');
    assert.equal(missingSourceDb.state.records[0].source_type, 'USER');

    // 场景 D：APPROVE 打卡先因部门不符被记为 department_not_allowed（同时落库 source_type=APPROVE），
    // 随后部门放开且再次重判时未携带 sourceType -> 必须保留已核验的 APPROVE 来源并拦截，绝不发币
    let currentSettings = {
      enabled: true,
      testMode: false,
      onlyCheckin: true,
      workStartTime: '08:30',
      lateGraceMinutes: 0,
      maxPerDay: 1,
      rewardMin: 5,
      rewardMax: 5,
      reason: '打卡奖励',
      departmentMode: 'selected',
      departmentIds: ['999'],
      departmentExpandedIds: ['999'],
    };
    const deptReevalDb = createAttendanceMemoryDb(currentSettings);
    const origGet = deptReevalDb.get.bind(deptReevalDb);
    deptReevalDb.get = async (sql, params) => {
      if (String(sql).includes('FROM system_settings')) {
        return { value: JSON.stringify(currentSettings) };
      }
      return await origGet(sql, params);
    };

    // 第 1 轮：reconcile 返回 APPROVE，但员工部门不在白名单 -> 记录 department_not_allowed 且保留 source_type=APPROVE
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/gettoken')) {
        const body = { errcode: 0, access_token: 'tok', expires_in: 7200 };
        return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
      }
      if (u.includes('/user/get')) {
        const body = { errcode: 0, result: { userid: 'u1', name: '测试员工', dept_id_list: [111] } };
        return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
      }
      const body = {
        errcode: 0,
        recordresult: [{
          userId: 'u1',
          userCheckTime: cstMs('2026-12-29T08:30:00'),
          checkType: 'OnDuty',
          sourceType: 'APPROVE',
          timeResult: 'Normal',
        }],
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    };
    await reconcileAttendanceRewards(
      deptReevalDb,
      { dingtalk: { appKey: 'stream-guard-dept-1', appSecret: 's' } },
      { date: '2026-12-29', userids: ['u1'] },
    );
    assert.equal(deptReevalDb.state.balance, 0);
    assert.equal(deptReevalDb.state.records[0].skip_reason, 'department_not_allowed');
    assert.equal(deptReevalDb.state.records[0].source_type, 'APPROVE');

    // 第 2 轮：员工进入白名单部门（改为全员模式），reconcile 重放同一打卡但缺少 sourceType -> 必须沿用库内 APPROVE 拦截
    currentSettings = { ...currentSettings, departmentMode: 'all' };
    globalThis.fetch = async (url) => {
      if (String(url).includes('/gettoken')) {
        const body = { errcode: 0, access_token: 'tok', expires_in: 7200 };
        return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
      }
      const body = {
        errcode: 0,
        recordresult: [{
          userId: 'u1',
          userCheckTime: cstMs('2026-12-29T08:30:00'),
          checkType: 'OnDuty',
          sourceType: '',
          timeResult: 'Normal',
        }],
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    };
    await reconcileAttendanceRewards(
      deptReevalDb,
      { dingtalk: { appKey: 'stream-guard-dept-2', appSecret: 's' } },
      { date: '2026-12-29', userids: ['u1'] },
    );
    assert.equal(deptReevalDb.state.balance, 0, '重判缺少 sourceType 时必须保留已核验的 APPROVE 来源，绝不发币');
    assert.equal(deptReevalDb.state.records[0].status, 'skipped');
    assert.equal(deptReevalDb.state.records[0].skip_reason, 'skipped_approve_source');
    assert.equal(deptReevalDb.state.records[0].source_type, 'APPROVE');

    // 场景 E：可疑无来源 Stream 事件分别在「部门暂不命中」与「迟到抵扣 pending」期间到达 ->
    // 均必须先落盘 deferred_stream_source_check，临时排除解除后遇到无 sourceType 的 reconcile 仍不得发币
    // E1) 部门暂不命中期间收到延迟无来源 Stream 修正卡
    let tempDeptSettings = {
      enabled: true,
      testMode: false,
      onlyCheckin: true,
      workStartTime: '08:30',
      lateGraceMinutes: 0,
      maxPerDay: 1,
      rewardMin: 5,
      rewardMax: 5,
      reason: '打卡奖励',
      departmentMode: 'selected',
      departmentIds: ['999'],
      departmentExpandedIds: ['999'],
    };
    const tempDeptDb = createAttendanceMemoryDb(tempDeptSettings);
    const origTempDeptGet = tempDeptDb.get.bind(tempDeptDb);
    tempDeptDb.get = async (sql, params) => {
      if (String(sql).includes('FROM system_settings')) return { value: JSON.stringify(tempDeptSettings) };
      return await origTempDeptGet(sql, params);
    };
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/gettoken')) {
        const body = { errcode: 0, access_token: 'tok', expires_in: 7200 };
        return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
      }
      if (u.includes('/user/get')) {
        const body = { errcode: 0, result: { userid: 'u1', name: '测试员工', dept_id_list: [111] } };
        return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
      }
      const body = {
        errcode: 0,
        recordresult: [{
          userId: 'u1',
          userCheckTime: cstMs('2026-12-29T08:30:00'),
          checkType: 'OnDuty',
          sourceType: '',
          timeResult: 'Normal',
        }],
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    };
    await handleCheckinEvent(tempDeptDb, { dingtalk: { appKey: 'stream-temp-dept-1', appSecret: 's' } }, {
      data: { userId: 'u1', checkTime: cstMs('2026-12-29T08:30:00') },
      nowMs: cstMs('2026-12-29T08:40:00'),
    });
    assert.equal(tempDeptDb.state.balance, 0);
    assert.equal(tempDeptDb.state.records[0].skip_reason, 'deferred_stream_source_check');

    // 放开部门后 reconcile 仍不带 sourceType -> 必须保持暂缓、不发币
    tempDeptSettings = { ...tempDeptSettings, departmentMode: 'all' };
    await reconcileAttendanceRewards(
      tempDeptDb,
      { dingtalk: { appKey: 'stream-temp-dept-2', appSecret: 's' } },
      { date: '2026-12-29', userids: ['u1'] },
    );
    assert.equal(tempDeptDb.state.balance, 0, '部门放开后无 sourceType 的 reconcile 不得绕过来源校验发币');
    assert.equal(tempDeptDb.state.records[0].skip_reason, 'deferred_stream_source_check');

    // E2) pending 迟到抵扣期间收到延迟无来源 Stream 修正卡
    const tempOffsetDb = createAttendanceMemoryDb();
    tempOffsetDb.state.offsets.push({
      id: 1,
      userid: 'u1',
      work_date: '2026-12-29',
      status: 'pending',
    });
    await handleCheckinEvent(tempOffsetDb, {}, {
      data: { userId: 'u1', checkTime: cstMs('2026-12-29T08:30:00') },
      nowMs: cstMs('2026-12-29T08:40:00'),
    });
    assert.equal(tempOffsetDb.state.balance, 0);
    assert.equal(tempOffsetDb.state.records[0].skip_reason, 'deferred_stream_source_check');

    // pending 抵扣随后失败，reconcile 返回无 sourceType -> 必须继续暂缓、不发币
    tempOffsetDb.state.offsets[0].status = 'failed';
    await reconcileAttendanceRewards(
      tempOffsetDb,
      { dingtalk: { appKey: 'stream-temp-offset-1', appSecret: 's' } },
      { date: '2026-12-29', userids: ['u1'] },
    );
    assert.equal(tempOffsetDb.state.balance, 0, 'pending 抵扣失败后无 sourceType 的 reconcile 不得绕过来源校验发币');
    assert.equal(tempOffsetDb.state.records[0].skip_reason, 'deferred_stream_source_check');

    // 随后 reconcile 明确返回 APPROVE -> 彻底拦截为 skipped_approve_source
    globalThis.fetch = async (url) => {
      if (String(url).includes('/gettoken')) {
        const body = { errcode: 0, access_token: 'tok', expires_in: 7200 };
        return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
      }
      const body = {
        errcode: 0,
        recordresult: [{
          userId: 'u1',
          userCheckTime: cstMs('2026-12-29T08:30:00'),
          checkType: 'OnDuty',
          sourceType: 'APPROVE',
          timeResult: 'Normal',
        }],
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    };
    await reconcileAttendanceRewards(
      tempOffsetDb,
      { dingtalk: { appKey: 'stream-temp-offset-2', appSecret: 's' } },
      { date: '2026-12-29', userids: ['u1'] },
    );
    assert.equal(tempOffsetDb.state.balance, 0);
    assert.equal(tempOffsetDb.state.records[0].skip_reason, 'skipped_approve_source');

    // E3) 正常实时（非可疑）Stream 打卡在 pending 抵扣期间必须被拦住为 deferred_late_offset_pending，不得误发币
    const realtimePendingOffsetDb = createAttendanceMemoryDb();
    realtimePendingOffsetDb.state.offsets.push({
      id: 2,
      userid: 'u1',
      work_date: '2026-12-29',
      status: 'pending',
    });
    await handleCheckinEvent(realtimePendingOffsetDb, {}, {
      data: { userId: 'u1', checkTime: cstMs('2026-12-29T08:20:15') },
      nowMs: cstMs('2026-12-29T08:20:18'),
    });
    assert.equal(realtimePendingOffsetDb.state.balance, 0, 'pending 抵扣期间实时正常打卡不得发币');
    assert.equal(realtimePendingOffsetDb.state.records[0].status, 'skipped');
    assert.equal(realtimePendingOffsetDb.state.records[0].skip_reason, 'deferred_late_offset_pending');

    // E4) 部门不命中且当前超过 08:30 截止时间的延迟无来源 Stream 修正卡（如 08:35）：
    // 必须先记为 deferred_stream_source_check；后续放开部门且调大宽限期到 10 分钟后，无 sourceType 的 reconcile 仍不得发币
    let graceDeptSettings = {
      enabled: true,
      testMode: false,
      onlyCheckin: true,
      workStartTime: '08:30',
      lateGraceMinutes: 0,
      maxPerDay: 1,
      rewardMin: 5,
      rewardMax: 5,
      reason: '打卡奖励',
      departmentMode: 'selected',
      departmentIds: ['999'],
      departmentExpandedIds: ['999'],
    };
    const graceDeptDb = createAttendanceMemoryDb(graceDeptSettings);
    const origGraceGet = graceDeptDb.get.bind(graceDeptDb);
    graceDeptDb.get = async (sql, params) => {
      if (String(sql).includes('FROM system_settings')) return { value: JSON.stringify(graceDeptSettings) };
      return await origGraceGet(sql, params);
    };
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/gettoken')) {
        const body = { errcode: 0, access_token: 'tok', expires_in: 7200 };
        return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
      }
      if (u.includes('/user/get')) {
        const body = { errcode: 0, result: { userid: 'u1', name: '测试员工', dept_id_list: [111] } };
        return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
      }
      const body = {
        errcode: 0,
        recordresult: [{
          userId: 'u1',
          userCheckTime: cstMs('2026-12-29T08:35:00'),
          checkType: 'OnDuty',
          sourceType: '',
          timeResult: 'Normal',
        }],
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    };
    await handleCheckinEvent(graceDeptDb, { dingtalk: { appKey: 'stream-grace-dept-1', appSecret: 's' } }, {
      data: { userId: 'u1', checkTime: cstMs('2026-12-29T08:35:00') },
      nowMs: cstMs('2026-12-29T08:45:00'),
    });
    assert.equal(graceDeptDb.state.balance, 0);
    assert.equal(graceDeptDb.state.records[0].skip_reason, 'deferred_stream_source_check');

    // 放开部门且将宽限期调大为 10 分钟（08:40 截止），reconcile 仍无 sourceType -> 必须保持暂缓、不发币
    graceDeptSettings = { ...graceDeptSettings, departmentMode: 'all', lateGraceMinutes: 10 };
    await reconcileAttendanceRewards(
      graceDeptDb,
      { dingtalk: { appKey: 'stream-grace-dept-2', appSecret: 's' } },
      { date: '2026-12-29', userids: ['u1'] },
    );
    assert.equal(graceDeptDb.state.balance, 0, '放开部门并调大宽限期后，无 sourceType 的 reconcile 不得误发币');
    assert.equal(graceDeptDb.state.records[0].skip_reason, 'deferred_stream_source_check');

    // E5) NotSigned + USER 先因部门不命中写入审计日志（携带 timeResult=NotSigned），
    // 随后记录丢失并从审计恢复，放开部门后 reconcile 若缺少 timeResult 仍必须拦截为 not_signed
    let notSignedSettings = {
      enabled: true,
      testMode: false,
      onlyCheckin: true,
      workStartTime: '08:30',
      lateGraceMinutes: 0,
      maxPerDay: 1,
      rewardMin: 5,
      rewardMax: 5,
      reason: '打卡奖励',
      departmentMode: 'selected',
      departmentIds: ['999'],
      departmentExpandedIds: ['999'],
    };
    const notSignedDb = createAttendanceMemoryDb(notSignedSettings);
    const origNotSignedGet = notSignedDb.get.bind(notSignedDb);
    notSignedDb.get = async (sql, params) => {
      if (String(sql).includes('FROM system_settings')) return { value: JSON.stringify(notSignedSettings) };
      return await origNotSignedGet(sql, params);
    };
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/gettoken')) {
        const body = { errcode: 0, access_token: 'tok', expires_in: 7200 };
        return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
      }
      if (u.includes('/user/get')) {
        const body = { errcode: 0, result: { userid: 'u1', name: '测试员工', dept_id_list: [111] } };
        return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
      }
      const body = {
        errcode: 0,
        recordresult: [{
          userId: 'u1',
          userCheckTime: cstMs('2026-12-29T08:30:00'),
          checkType: 'OnDuty',
          sourceType: 'USER',
          timeResult: 'NotSigned',
        }],
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    };
    await reconcileAttendanceRewards(
      notSignedDb,
      { dingtalk: { appKey: 'stream-notsigned-1', appSecret: 's' } },
      { date: '2026-12-29', userids: ['u1'] },
    );
    assert.equal(notSignedDb.state.records[0].skip_reason, 'department_not_allowed');
    // 审计日志必须包含 timeResult=NotSigned
    const deptAuditParams = notSignedDb.state.audits[notSignedDb.state.audits.length - 1];
    const deptAuditPayloadStr = deptAuditParams.find((p) => typeof p === 'string' && p.includes('department_not_allowed'));
    const deptAuditPayload = JSON.parse(deptAuditPayloadStr);
    assert.equal(deptAuditPayload.timeResult, 'NotSigned');

    // 模拟 reward 记录丢失，从上述审计日志恢复到新库
    const restoredDb = createAttendanceMemoryDb({ ...notSignedSettings, departmentMode: 'all' });
    restoredDb.all = async (sql, params = []) => {
      const s = String(sql);
      if (s.includes('FROM audit_logs')) {
        const afterId = s.includes('actor_id IN')
          ? Number(params[params.length - 2] || 0)
          : (s.includes('actor_id =') ? Number(params[2] || 0) : Number(params[1] || 0));
        if (afterId >= 1) return [];
        return [{
          id: 1,
          actor_id: 'u1',
          actor_name: '测试员工',
          event_type: 'attendance_skip',
          message: 'department_not_allowed',
          payload: deptAuditPayloadStr,
        }];
      }
      if (s.includes('FROM users')) return [{ userid: 'u1' }];
      return [];
    };
    const origRestoredRun = restoredDb.run.bind(restoredDb);
    restoredDb.run = async (sql, params = []) => {
      const s = String(sql);
      if (s.includes('INSERT INTO attendance_reward_records') && params.length >= 14) {
        const [userid, name, workDate, checkTimeMs, checkTimeText, checkType, sourceType, timeResult, eventSource, status, skipReason, rewardAmount, rewardReason, notifyStatus] = params;
        const exists = restoredDb.state.records.find(
          (r) => r.userid === userid && r.work_date === workDate && r.check_time_ms === Number(checkTimeMs),
        );
        if (!exists) {
          restoredDb.state.records.push({
            id: restoredDb.state.nextId++,
            userid,
            user_name_snapshot: name,
            work_date: workDate,
            check_time_ms: Number(checkTimeMs),
            check_time_text: checkTimeText,
            check_type: checkType,
            source_type: sourceType,
            time_result: timeResult,
            event_source: eventSource,
            status,
            skip_reason: skipReason,
            reward_amount: rewardAmount,
            reward_reason: rewardReason,
            notify_status: notifyStatus,
          });
        }
        return { changes: exists ? 0 : 1 };
      }
      return await origRestoredRun(sql, params);
    };

    // 放开部门后 reconcile 重放该打卡但缺少 timeResult -> 必须保留从审计恢复的 NotSigned 并拒绝发币
    globalThis.fetch = async (url) => {
      if (String(url).includes('/gettoken')) {
        const body = { errcode: 0, access_token: 'tok', expires_in: 7200 };
        return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
      }
      const body = {
        errcode: 0,
        recordresult: [{
          userId: 'u1',
          userCheckTime: cstMs('2026-12-29T08:30:00'),
          checkType: 'OnDuty',
          sourceType: 'USER',
          timeResult: '',
        }],
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    };
    await reconcileAttendanceRewards(
      restoredDb,
      { dingtalk: { appKey: 'stream-notsigned-2', appSecret: 's' } },
      { date: '2026-12-29', userids: ['u1'] },
    );
    assert.equal(restoredDb.state.balance, 0, '从审计恢复的 NotSigned 部门跳过在重判缺少 timeResult 时不得发币');
    assert.equal(restoredDb.state.records[0].status, 'skipped');
    assert.equal(restoredDb.state.records[0].skip_reason, 'not_signed');
    assert.equal(restoredDb.state.records[0].time_result, 'NotSigned');

    // E6) 已暂缓的 deferred_stream_source_check 收到无 sourceType 但带 timeResult=NotSigned 的事件后必须落盘该元数据；
    // 随后再收到带 sourceType=USER 但缺少 timeResult 的 reconcile 时，仍必须被 NotSigned 拒绝、不得发币
    let deferMetaSettings = {
      enabled: true,
      testMode: false,
      onlyCheckin: true,
      workStartTime: '08:30',
      lateGraceMinutes: 0,
      maxPerDay: 1,
      rewardMin: 5,
      rewardMax: 5,
      reason: '打卡奖励',
      departmentMode: 'selected',
      departmentIds: ['999'],
      departmentExpandedIds: ['999'],
    };
    const deferMetaDb = createAttendanceMemoryDb(deferMetaSettings);
    const origDeferMetaGet = deferMetaDb.get.bind(deferMetaDb);
    deferMetaDb.get = async (sql, params) => {
      if (String(sql).includes('FROM system_settings')) return { value: JSON.stringify(deferMetaSettings) };
      return await origDeferMetaGet(sql, params);
    };
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/gettoken')) {
        const body = { errcode: 0, access_token: 'tok', expires_in: 7200 };
        return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
      }
      if (u.includes('/user/get')) {
        const body = { errcode: 0, result: { userid: 'u1', name: '测试员工', dept_id_list: [111] } };
        return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
      }
      const body = {
        errcode: 0,
        recordresult: [{
          userId: 'u1',
          userCheckTime: cstMs('2026-12-29T08:30:00'),
          checkType: 'OnDuty',
          sourceType: '',
          timeResult: 'NotSigned',
        }],
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    };
    // 第 1 步：延迟无来源 Stream 落盘 deferred_stream_source_check（部门暂不命中）
    await handleCheckinEvent(deferMetaDb, { dingtalk: { appKey: 'stream-defer-meta-1', appSecret: 's' } }, {
      data: { userId: 'u1', checkTime: cstMs('2026-12-29T08:30:00') },
      nowMs: cstMs('2026-12-29T08:40:00'),
    });
    assert.equal(deferMetaDb.state.records[0].skip_reason, 'deferred_stream_source_check');
    // 第 2 步：无 sourceType 但带 timeResult=NotSigned 的 reconcile -> 必须落盘 time_result=NotSigned、补写审计并保持暂缓
    await reconcileAttendanceRewards(
      deferMetaDb,
      { dingtalk: { appKey: 'stream-defer-meta-2', appSecret: 's' } },
      { date: '2026-12-29', userids: ['u1'] },
    );
    assert.equal(deferMetaDb.state.balance, 0);
    assert.equal(deferMetaDb.state.records[0].skip_reason, 'deferred_stream_source_check');
    assert.equal(deferMetaDb.state.records[0].time_result, 'NotSigned', '等待来源核验期间收到 NotSigned 必须落盘保存');
    const deferMetaAudits = deferMetaDb.state.audits
      .map((params, idx) => ({
        id: idx + 1,
        actor_id: 'u1',
        actor_name: '测试员工',
        event_type: params[0],
        message: params[8],
        payload: params[9],
        created_at: Math.floor(cstMs('2026-12-29T08:50:00') / 1000),
      }))
      .filter((a) => a.event_type === 'attendance_skip');
    assert.ok(
      deferMetaAudits.some((a) => JSON.parse(a.payload).timeResult === 'NotSigned'),
      '暂缓期间写入新的 NotSigned 元数据时必须同步写入审计日志',
    );
    // 第 3 步：模拟记录丢失并从上述审计日志恢复，放开部门后再收到 sourceType=USER 但省略 timeResult 的 reconcile -> 仍必须按恢复的 NotSigned 拒绝
    const restoredDeferDb = createAttendanceMemoryDb({ ...deferMetaSettings, departmentMode: 'all' });
    restoredDeferDb.all = async (sql, params = []) => {
      const s = String(sql);
      if (s.includes('FROM audit_logs')) {
        const afterId = s.includes('actor_id IN')
          ? Number(params[params.length - 2] || 0)
          : (s.includes('actor_id =') ? Number(params[2] || 0) : Number(params[1] || 0));
        return deferMetaAudits.filter((a) => a.id > afterId);
      }
      if (s.includes('FROM users')) return [{ userid: 'u1' }];
      return [];
    };
    const origRestoredDeferRun = restoredDeferDb.run.bind(restoredDeferDb);
    restoredDeferDb.run = async (sql, params = []) => {
      const s = String(sql);
      if (s.includes('INSERT INTO attendance_reward_records') && params.length >= 14) {
        const [userid, name, workDate, checkTimeMs, checkTimeText, checkType, sourceType, timeResult, eventSource, status, skipReason, rewardAmount, rewardReason, notifyStatus] = params;
        const exists = restoredDeferDb.state.records.find(
          (r) => r.userid === userid && r.work_date === workDate && r.check_time_ms === Number(checkTimeMs),
        );
        if (!exists) {
          restoredDeferDb.state.records.push({
            id: restoredDeferDb.state.nextId++,
            userid,
            user_name_snapshot: name,
            work_date: workDate,
            check_time_ms: Number(checkTimeMs),
            check_time_text: checkTimeText,
            check_type: checkType,
            source_type: sourceType,
            time_result: timeResult,
            event_source: eventSource,
            status,
            skip_reason: skipReason,
            reward_amount: rewardAmount,
            reward_reason: rewardReason,
            notify_status: notifyStatus,
          });
        }
        return { changes: exists ? 0 : 1 };
      }
      return await origRestoredDeferRun(sql, params);
    };
    globalThis.fetch = async (url) => {
      if (String(url).includes('/gettoken')) {
        const body = { errcode: 0, access_token: 'tok', expires_in: 7200 };
        return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
      }
      const body = {
        errcode: 0,
        recordresult: [{
          userId: 'u1',
          userCheckTime: cstMs('2026-12-29T08:30:00'),
          checkType: 'OnDuty',
          sourceType: 'USER',
          timeResult: '',
        }],
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    };
    await reconcileAttendanceRewards(
      restoredDeferDb,
      { dingtalk: { appKey: 'stream-defer-meta-3', appSecret: 's' } },
      { date: '2026-12-29', userids: ['u1'] },
    );
    assert.equal(restoredDeferDb.state.balance, 0, '从审计恢复 NotSigned 后，带 USER 但无 timeResult 的重判仍必须拦截');
    assert.equal(restoredDeferDb.state.records[0].status, 'skipped');
    assert.equal(restoredDeferDb.state.records[0].skip_reason, 'not_signed');

    // E8) 延迟 Stream 打卡先落盘 deferred_stream_source_check，随后在 pending 抵扣期间经 reconcile 核验为 USER（写 pending 审计），
    // 模拟记录丢失并从审计恢复后抵扣失败，再收到无 sourceType 的 reconcile 时必须沿用恢复出的 USER 正常发币
    const pendingVerifyDb = createAttendanceMemoryDb();
    pendingVerifyDb.state.offsets.push({ id: 10, userid: 'u1', work_date: '2026-12-29', status: 'pending' });
    await handleCheckinEvent(pendingVerifyDb, {}, {
      data: { userId: 'u1', checkTime: cstMs('2026-12-29T08:25:12') },
      nowMs: cstMs('2026-12-29T09:05:00'),
    });
    assert.equal(pendingVerifyDb.state.records[0].skip_reason, 'deferred_stream_source_check');
    globalThis.fetch = async (url) => {
      if (String(url).includes('/gettoken')) {
        const body = { errcode: 0, access_token: 'tok', expires_in: 7200 };
        return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
      }
      const body = {
        errcode: 0,
        recordresult: [{
          userId: 'u1',
          userCheckTime: cstMs('2026-12-29T08:25:12'),
          checkType: 'OnDuty',
          sourceType: 'USER',
          timeResult: 'Normal',
        }],
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    };
    await reconcileAttendanceRewards(
      pendingVerifyDb,
      { dingtalk: { appKey: 'stream-pend-meta-1', appSecret: 's' } },
      { date: '2026-12-29', userids: ['u1'] },
    );
    assert.equal(pendingVerifyDb.state.records[0].skip_reason, 'deferred_late_offset_pending');
    const pendingAudits = pendingVerifyDb.state.audits.map((params, idx) => ({
      id: idx + 1,
      actor_id: 'u1',
      actor_name: '测试员工',
      event_type: params[0],
      message: params[8],
      payload: params[9],
      created_at: Math.floor(cstMs('2026-12-29T09:10:00') / 1000),
    }));
    assert.ok(
      pendingAudits.some((a) => {
        const p = JSON.parse(a.payload);
        return p.reason === 'deferred_late_offset_pending' && p.sourceType === 'USER' && p.timeResult === 'Normal' && p.checkType === 'on_duty';
      }),
      'pending 抵扣跳过审计必须携带已核验的 sourceType/timeResult/checkType',
    );
    // 记录丢失 -> 从审计恢复 -> 抵扣已失败 -> 无 sourceType 的 reconcile 仍可凭恢复出的 sourceType=USER 正常发币
    const restoredPendingDb = createAttendanceMemoryDb();
    restoredPendingDb.all = async (sql, params = []) => {
      const s = String(sql);
      if (s.includes('FROM audit_logs')) {
        const afterId = s.includes('actor_id IN')
          ? Number(params[params.length - 2] || 0)
          : (s.includes('actor_id =') ? Number(params[2] || 0) : Number(params[1] || 0));
        return pendingAudits.filter((a) => a.id > afterId);
      }
      if (s.includes('FROM users')) return [{ userid: 'u1' }];
      return [];
    };
    const origRestoredPendRun = restoredPendingDb.run.bind(restoredPendingDb);
    restoredPendingDb.run = async (sql, params = []) => {
      const s = String(sql);
      if (s.includes('INSERT INTO attendance_reward_records') && params.length >= 14) {
        const [userid, name, workDate, checkTimeMs, checkTimeText, checkType, sourceType, timeResult, eventSource, status, skipReason, rewardAmount, rewardReason, notifyStatus] = params;
        const exists = restoredPendingDb.state.records.find(
          (r) => r.userid === userid && r.work_date === workDate && r.check_time_ms === Number(checkTimeMs),
        );
        if (!exists) {
          restoredPendingDb.state.records.push({
            id: restoredPendingDb.state.nextId++,
            userid,
            user_name_snapshot: name,
            work_date: workDate,
            check_time_ms: Number(checkTimeMs),
            check_time_text: checkTimeText,
            check_type: checkType,
            source_type: sourceType,
            time_result: timeResult,
            event_source: eventSource,
            status,
            skip_reason: skipReason,
            reward_amount: rewardAmount,
            reward_reason: rewardReason,
            notify_status: notifyStatus,
          });
        }
        return { changes: exists ? 0 : 1 };
      }
      return await origRestoredPendRun(sql, params);
    };
    globalThis.fetch = async (url) => {
      if (String(url).includes('/gettoken')) {
        const body = { errcode: 0, access_token: 'tok', expires_in: 7200 };
        return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
      }
      const body = {
        errcode: 0,
        recordresult: [{
          userId: 'u1',
          userCheckTime: cstMs('2026-12-29T08:25:12'),
          checkType: 'OnDuty',
          sourceType: '',
          timeResult: 'Normal',
        }],
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    };
    await reconcileAttendanceRewards(
      restoredPendingDb,
      { dingtalk: { appKey: 'stream-pend-meta-2', appSecret: 's' } },
      { date: '2026-12-29', userids: ['u1'] },
    );
    assert.equal(restoredPendingDb.state.balance, 5, '从 pending 审计恢复已核验 USER 来源后，抵扣失败且无来源重判应正常发币');
    assert.equal(restoredPendingDb.state.records[0].status, 'rewarded');

    // E7) 显式 OffDuty + USER（08:20）先因部门不命中落盘，放开部门后收到无 checkType 的 Stream 重放 ->
    // 必须保留已核验的 check_type=off_duty，不得按时间推断为 on_duty 误发币
    let offDutyDeptSettings = {
      enabled: true,
      testMode: false,
      onlyCheckin: true,
      workStartTime: '08:30',
      lateGraceMinutes: 0,
      maxPerDay: 1,
      rewardMin: 5,
      rewardMax: 5,
      reason: '打卡奖励',
      departmentMode: 'selected',
      departmentIds: ['999'],
      departmentExpandedIds: ['999'],
    };
    const offDutyDb = createAttendanceMemoryDb(offDutyDeptSettings);
    const origOffDutyGet = offDutyDb.get.bind(offDutyDb);
    offDutyDb.get = async (sql, params) => {
      if (String(sql).includes('FROM system_settings')) return { value: JSON.stringify(offDutyDeptSettings) };
      return await origOffDutyGet(sql, params);
    };
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/gettoken')) {
        const body = { errcode: 0, access_token: 'tok', expires_in: 7200 };
        return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
      }
      if (u.includes('/user/get')) {
        const body = { errcode: 0, result: { userid: 'u1', name: '测试员工', dept_id_list: [111] } };
        return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
      }
      const body = {
        errcode: 0,
        recordresult: [{
          userId: 'u1',
          userCheckTime: cstMs('2026-12-29T08:20:00'),
          checkType: 'OffDuty',
          sourceType: 'USER',
          timeResult: 'Normal',
        }],
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    };
    await reconcileAttendanceRewards(
      offDutyDb,
      { dingtalk: { appKey: 'stream-offduty-1', appSecret: 's' } },
      { date: '2026-12-29', userids: ['u1'] },
    );
    assert.equal(offDutyDb.state.records[0].skip_reason, 'department_not_allowed');
    assert.equal(offDutyDb.state.records[0].check_type, 'off_duty');

    // 放开部门后，无 checkType 的 Stream 重放（08:20 会被时间推断为 on_duty）-> 必须保留 off_duty 并跳过
    offDutyDeptSettings = { ...offDutyDeptSettings, departmentMode: 'all' };
    await handleCheckinEvent(offDutyDb, {}, {
      data: { userId: 'u1', checkTime: cstMs('2026-12-29T08:20:00') },
      nowMs: cstMs('2026-12-29T08:20:05'),
    });
    assert.equal(offDutyDb.state.balance, 0, '重判无 checkType 时必须保留已核验的 off_duty，绝不误发币');
    assert.equal(offDutyDb.state.records[0].status, 'skipped');
    assert.equal(offDutyDb.state.records[0].skip_reason, 'skipped_off_duty');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('同批次 dataList 内包含修正卡与原迟到卡时，无论先后顺序都拦截不误发币', async () => {
  const corrected = { userId: 'u1', checkTime: cstMs('2026-12-29T08:29:43') };
  const originalLate = { userId: 'u1', checkTime: cstMs('2026-12-29T08:31:10') };
  const arrivedAt = cstMs('2026-12-29T08:31:25');

  // 顺序 1：修正卡在前、原迟到卡在后
  const dbCorrectedFirst = createAttendanceMemoryDb();
  await handleCheckinEvent(dbCorrectedFirst, {}, {
    data: { dataList: [corrected, originalLate] },
    nowMs: arrivedAt,
  });
  assert.equal(dbCorrectedFirst.state.balance, 0);
  const recFirst = dbCorrectedFirst.state.records.find((r) => r.check_time_ms === corrected.checkTime);
  assert.equal(recFirst?.status, 'skipped');
  assert.equal(recFirst?.skip_reason, 'deferred_stream_source_check');

  // 顺序 2：原迟到卡在前、修正卡在后
  const dbLateFirst = createAttendanceMemoryDb();
  await handleCheckinEvent(dbLateFirst, {}, {
    data: { dataList: [originalLate, corrected] },
    nowMs: arrivedAt,
  });
  assert.equal(dbLateFirst.state.balance, 0);
  const recSecond = dbLateFirst.state.records.find((r) => r.check_time_ms === corrected.checkTime);
  assert.equal(recSecond?.status, 'skipped');
  assert.equal(recSecond?.skip_reason, 'deferred_stream_source_check');
});

test('seedAttendanceRewardRecordsFromAudit 按主键分页扫描并按真实打卡工作日回填跨天审计日志', async () => {
  const auditLogs = [
    // 12-27 产生的日志，但打卡时间是 12-21（迟到券抵扣）
    {
      id: 101,
      actor_id: 'u1',
      actor_name: '员工甲',
      event_type: 'attendance_skip',
      message: 'skipped_late_offset',
      created_at: Math.floor(cstMs('2026-12-27T02:15:39') / 1000),
      payload: JSON.stringify({
        userid: 'u1',
        workDate: '2026-12-21',
        checkTimeMs: cstMs('2026-12-21T08:30:00'),
        checkTimeText: '2026-12-21 08:30',
        reason: 'skipped_late_offset',
      }),
    },
    // 打卡时间确实属于 12-27
    {
      id: 102,
      actor_id: 'u2',
      actor_name: '员工乙',
      event_type: 'attendance_reward',
      message: 'rewarded',
      created_at: Math.floor(cstMs('2026-12-27T08:15:05') / 1000),
      payload: JSON.stringify({
        userid: 'u2',
        checkTimeMs: cstMs('2026-12-27T08:15:00'),
        amount: 4,
        reason: '打卡奖励',
      }),
    },
    // 12-27 产生的跨天奖励日志（放在后续分页），没有显式 workDate，但 checkTimeMs 属于 12-26
    {
      id: 103,
      actor_id: 'u1',
      actor_name: '员工甲',
      event_type: 'attendance_reward',
      message: 'rewarded',
      created_at: Math.floor(cstMs('2026-12-27T10:00:00') / 1000),
      payload: JSON.stringify({
        userid: 'u1',
        checkTimeMs: cstMs('2026-12-26T08:20:00'),
        amount: 5,
        reason: '打卡奖励',
      }),
    },
    // 12-28 产生的常规日志，用于验证分页边界不会把 12-28 混入 12-26 / 12-27
    {
      id: 104,
      actor_id: 'u3',
      actor_name: '员工丙',
      event_type: 'attendance_reward',
      message: 'rewarded',
      created_at: Math.floor(cstMs('2026-12-28T08:10:05') / 1000),
      payload: JSON.stringify({
        userid: 'u3',
        checkTimeMs: cstMs('2026-12-28T08:10:00'),
        amount: 6,
        reason: '打卡奖励',
      }),
    },
    // 12-29 产生的跨天日志（第 3 页），验证跨多页仍能恢复 12-26
    {
      id: 105,
      actor_id: 'u4',
      actor_name: '员工丁',
      event_type: 'attendance_skip',
      message: 'skipped_late_offset',
      created_at: Math.floor(cstMs('2026-12-29T09:00:00') / 1000),
      payload: JSON.stringify({
        userid: 'u4',
        workDate: '2026-12-26',
        checkTimeMs: cstMs('2026-12-26T08:30:00'),
        reason: 'skipped_late_offset',
      }),
    },
  ];

  const makeSeedDb = (initialRecords = []) => {
    const inserted = [];
    const deleted = [];
    const queries = [];
    const records = initialRecords.map((r) => ({ ...r }));
    return {
      inserted,
      deleted,
      queries,
      records,
      async get(sql, params = []) {
        const s = String(sql);
        if (s.includes("skip_reason = 'max_per_day'") && s.includes('SELECT id')) {
          const [userid, workDate] = params;
          return records.find(
            (r) => r.userid === userid && r.work_date === workDate && r.skip_reason === 'max_per_day',
          ) || null;
        }
        if (s.includes("notify_status = 'historical'")) {
          const [userid, workDate, checkTimeMs, effectiveWorkDate] = params;
          return records.find(
            (r) => r.userid === userid
              && r.work_date === workDate
              && r.check_time_ms === Number(checkTimeMs)
              && r.notify_status === 'historical'
              && r.work_date !== effectiveWorkDate,
          ) || null;
        }
        const [userid, workDate, checkTimeMs] = params;
        return records.find(
          (r) => r.userid === userid && r.work_date === workDate && r.check_time_ms === Number(checkTimeMs),
        ) || null;
      },
      async all(sql, params = []) {
        const s = String(sql);
        if (s.includes('FROM attendance_reward_records')) {
          return records.filter((r) => r.status === 'skipped' && r.skip_reason === 'max_per_day');
        }
        const limit = Number(params[params.length - 1] || 500);
        let page;
        const verificationScan = s.includes('actor_id IN');
        const lowerTs = verificationScan ? 0 : Number(params[0] || 0);
        const afterId = verificationScan ? Number(params[params.length - 2] || 0) : Number(params[1] || 0);
        page = auditLogs
          .filter((row) => row.created_at >= lowerTs && row.id > afterId)
          .sort((a, b) => a.id - b.id)
          .slice(0, limit);
        queries.push({ sql: s, params, returnedCount: page.length });
        return page;
      },
      async run(sql, params) {
        const s = String(sql);
        if (s.includes('DELETE FROM attendance_reward_records')) {
          deleted.push({ userid: params[0], misdatedWorkDate: params[1], checkTimeMs: params[2], effectiveWorkDate: params[3] });
          return { changes: 1 };
        }
        if (s.includes('UPDATE attendance_reward_records')) {
          return { changes: 0 };
        }
        const rec = {
          id: records.length + 1,
          userid: params[0],
          work_date: params[2],
          check_time_ms: Number(params[3]),
          status: params[9],
          notify_status: params[13],
        };
        if (!records.some((r) => r.userid === rec.userid && r.work_date === rec.work_date && r.check_time_ms === rec.check_time_ms)) {
          records.push(rec);
        }
        inserted.push({ userid: params[0], workDate: params[2], checkTimeMs: params[3], status: params[9] });
        return { changes: 1 };
      },
    };
  };

  // 回填 12-27（每页上限 2 行）：验证走有界 keyset 分页、不把跨天日志写入 12-27，并先修复目标日再清理 12-27 错日副本
  const db27 = makeSeedDb([
    { id: 901, userid: 'u1', work_date: '2026-12-27', check_time_ms: cstMs('2026-12-21T08:30:00'), status: 'skipped', notify_status: 'historical' },
    { id: 902, userid: 'u1', work_date: '2026-12-27', check_time_ms: cstMs('2026-12-26T08:20:00'), status: 'rewarded', notify_status: 'historical' },
  ]);
  await seedAttendanceRewardRecordsFromAudit(db27, { date: '2026-12-27', pageSize: 2 });
  const db27PageQueries = db27.queries.filter((q) => q.sql.includes('payload LIKE') && q.sql.includes('workDate') && !q.sql.includes('actor_id IN'));
  assert.match(db27PageQueries[0].sql, /payload LIKE/);
  assert.match(db27PageQueries[0].sql, /workDate/);
  assert.match(db27PageQueries[0].sql, /id\s*>\s*\?[\s\S]*LIMIT\s*\?/i);
  assert.equal(db27PageQueries.length, 3, '5 条候选日志按 pageSize=2 应分 3 页读取');
  assert.ok(db27PageQueries.every((q) => q.returnedCount <= 2), '每页返回行数不得超过 pageSize');
  assert.deepEqual(
    db27.inserted.filter((r) => r.workDate === '2026-12-27'),
    [{ userid: 'u2', workDate: '2026-12-27', checkTimeMs: cstMs('2026-12-27T08:15:00'), status: 'rewarded' }],
  );
  assert.deepEqual(db27.deleted, [
    { userid: 'u1', misdatedWorkDate: '2026-12-27', checkTimeMs: cstMs('2026-12-21T08:30:00'), effectiveWorkDate: '2026-12-21' },
    { userid: 'u1', misdatedWorkDate: '2026-12-27', checkTimeMs: cstMs('2026-12-26T08:20:00'), effectiveWorkDate: '2026-12-26' },
  ]);

  // 回填 12-26（每页上限 2 行）：必须跨多页捞回 12-27 和 12-29 产生的跨天日志并恢复到 12-26
  const db26 = makeSeedDb([
    { id: 903, userid: 'u1', work_date: '2026-12-27', check_time_ms: cstMs('2026-12-26T08:20:00'), status: 'rewarded', notify_status: 'historical' },
    { id: 904, userid: 'u4', work_date: '2026-12-29', check_time_ms: cstMs('2026-12-26T08:30:00'), status: 'skipped', notify_status: 'historical' },
  ]);
  await seedAttendanceRewardRecordsFromAudit(db26, { date: '2026-12-26', pageSize: 2 });
  assert.equal(db26.queries.filter((q) => q.sql.includes('payload LIKE') && q.sql.includes('workDate') && !q.sql.includes('actor_id IN')).length, 3);
  assert.deepEqual(db26.inserted, [
    { userid: 'u1', workDate: '2026-12-26', checkTimeMs: cstMs('2026-12-26T08:20:00'), status: 'rewarded' },
    { userid: 'u4', workDate: '2026-12-26', checkTimeMs: cstMs('2026-12-26T08:30:00'), status: 'skipped' },
  ]);
  assert.deepEqual(db26.deleted, [
    { userid: 'u1', misdatedWorkDate: '2026-12-27', checkTimeMs: cstMs('2026-12-26T08:20:00'), effectiveWorkDate: '2026-12-26' },
    { userid: 'u4', misdatedWorkDate: '2026-12-29', checkTimeMs: cstMs('2026-12-26T08:30:00'), effectiveWorkDate: '2026-12-26' },
  ]);

  // 回填 12-21：必须能捞回 12-27 产生的跨天迟到抵扣日志并恢复到 12-21
  const db21 = makeSeedDb();
  await seedAttendanceRewardRecordsFromAudit(db21, { date: '2026-12-21', pageSize: 2 });
  assert.deepEqual(db21.inserted, [
    { userid: 'u1', workDate: '2026-12-21', checkTimeMs: cstMs('2026-12-21T08:30:00'), status: 'skipped' },
  ]);
});

test('seedAttendanceRewardRecordsFromAudit 跨页合并时 rewarded 优先于早期 deferred 跳过且不覆盖已有活记录，reconcile 不重复发币', async () => {
  const checkMs = cstMs('2026-12-26T08:25:12');
  const crossPageAudits = [
    // 第 1 页：Stream 先记录 deferred_stream_source_check
    {
      id: 201,
      actor_id: 'u1',
      actor_name: '员工甲',
      event_type: 'attendance_skip',
      message: 'deferred_stream_source_check',
      created_at: Math.floor(cstMs('2026-12-26T09:06:31') / 1000),
      payload: JSON.stringify({
        userid: 'u1',
        workDate: '2026-12-26',
        checkTimeMs: checkMs,
        checkTimeText: '2026-12-26 08:25',
        reason: 'deferred_stream_source_check',
        sourceType: '',
        eventSource: 'stream',
      }),
    },
    // 第 1 页占位：另一条无关记录，强制把后续奖励推到第 2 页
    {
      id: 202,
      actor_id: 'u9',
      actor_name: '员工九',
      event_type: 'attendance_skip',
      message: 'skipped_off_duty',
      created_at: Math.floor(cstMs('2026-12-26T18:00:00') / 1000),
      payload: JSON.stringify({
        userid: 'u9',
        workDate: '2026-12-26',
        checkTimeMs: cstMs('2026-12-26T18:00:00'),
        reason: 'skipped_off_duty',
      }),
    },
    // 第 2 页（且跨天 12-27）：reconcile 核验 sourceType=USER 后实际发放了奖励
    {
      id: 203,
      actor_id: 'u1',
      actor_name: '员工甲',
      event_type: 'attendance_reward',
      message: 'rewarded',
      created_at: Math.floor(cstMs('2026-12-27T08:20:00') / 1000),
      payload: JSON.stringify({
        userid: 'u1',
        workDate: '2026-12-26',
        checkTimeMs: checkMs,
        checkTimeText: '2026-12-26 08:25',
        amount: 5,
        reason: '打卡奖励',
        sourceType: 'USER',
        eventSource: 'reconcile',
      }),
    },
  ];

  // 模拟：1) u1 先前已被旧版回填为 historical + department_not_allowed，需被后续 reward 审计升级为 rewarded；
  //       2) u9 是已有活记录（notify_status='sent'），绝不可被审计回填覆盖。
  const db = createAttendanceMemoryDb();
  db.state.records.push({
    id: 98,
    userid: 'u1',
    user_name_snapshot: '员工甲',
    work_date: '2026-12-26',
    check_time_ms: checkMs,
    check_type: '',
    source_type: '',
    time_result: '',
    event_source: 'audit_seed',
    status: 'skipped',
    skip_reason: 'department_not_allowed',
    reward_amount: null,
    reward_reason: null,
    notify_status: 'historical',
  });
  db.state.records.push({
    id: 99,
    userid: 'u9',
    user_name_snapshot: '员工九',
    work_date: '2026-12-26',
    check_time_ms: cstMs('2026-12-26T18:00:00'),
    status: 'skipped',
    skip_reason: 'department_not_allowed',
    reward_amount: null,
    notify_status: 'sent', // 非 historical 活记录，哪怕是 skipped 也绝不可被回填覆盖
  });
  const seedSqls = [];
  db.all = async (sql, params = []) => {
    const s = String(sql);
    if (s.includes('FROM audit_logs')) {
      const limit = Number(params[params.length - 1] || 500);
      if (s.includes('actor_id IN')) {
        const afterId = Number(params[params.length - 2] || 0);
        return crossPageAudits.filter((row) => row.id > afterId).sort((a, b) => a.id - b.id).slice(0, limit);
      }
      if (s.includes('actor_id =')) {
        const userid = String(params[0] || '');
        const afterId = Number(params[2] || 0);
        return crossPageAudits
          .filter((row) => String(row.actor_id) === userid && row.id > afterId)
          .sort((a, b) => a.id - b.id)
          .slice(0, limit);
      }
      const lowerTs = Number(params[0] || 0);
      const afterId = Number(params[1] || 0);
      return crossPageAudits
        .filter((row) => row.created_at >= lowerTs && row.id > afterId)
        .sort((a, b) => a.id - b.id)
        .slice(0, limit);
    }
    if (s.includes('FROM users')) return [{ userid: 'u1' }];
    return [];
  };
  const origRun = db.run.bind(db);
  db.run = async (sql, params = []) => {
    const s = String(sql);
    if (s.includes('INSERT INTO attendance_reward_records') && params.length >= 14) {
      seedSqls.push(s);
      const [userid, name, workDate, checkTimeMs, checkTimeText, checkType, sourceType, timeResult, eventSource, status, skipReason, rewardAmount, rewardReason, notifyStatus] = params;
      const exists = db.state.records.find(
        (r) => r.userid === userid && r.work_date === workDate && r.check_time_ms === Number(checkTimeMs),
      );
      if (!exists) {
        db.state.records.push({
          id: db.state.nextId++,
          userid,
          user_name_snapshot: name,
          work_date: workDate,
          check_time_ms: Number(checkTimeMs),
          check_time_text: checkTimeText,
          check_type: checkType,
          source_type: sourceType,
          time_result: timeResult,
          event_source: eventSource,
          status,
          skip_reason: skipReason,
          reward_amount: rewardAmount,
          reward_reason: rewardReason,
          notify_status: notifyStatus,
        });
        return { changes: 1 };
      }
      // 模拟 ON CONFLICT DO UPDATE ... WHERE notify_status='historical' AND status='skipped' AND skip_reason IN (...) AND EXCLUDED.status='rewarded'
      if (
        s.includes('DO UPDATE')
        && exists.notify_status === 'historical'
        && exists.status === 'skipped'
        && ['department_not_allowed', 'deferred_late_offset_pending', 'deferred_stream_source_check'].includes(exists.skip_reason)
        && status === 'rewarded'
      ) {
        exists.check_type = exists.check_type || checkType;
        exists.source_type = exists.source_type || sourceType;
        exists.time_result = exists.time_result || timeResult;
        exists.event_source = eventSource;
        exists.status = status;
        exists.skip_reason = skipReason;
        exists.reward_amount = rewardAmount;
        exists.reward_reason = rewardReason;
        return { changes: 1 };
      }
      return { changes: 0 };
    }
    return await origRun(sql, params);
  };

  // 用 pageSize=2 验证：既有 historical 临时跳过会被升级为 rewarded，而活记录 u9 不被覆盖
  await seedAttendanceRewardRecordsFromAudit(db, { date: '2026-12-26', pageSize: 2 });
  assert.match(seedSqls[0], /ON CONFLICT\(userid, work_date, check_time_ms\) DO UPDATE[\s\S]*attendance_reward_records\.notify_status = 'historical'/);
  const restoredU1 = db.state.records.find((r) => r.userid === 'u1' && r.check_time_ms === checkMs);
  assert.equal(restoredU1?.status, 'rewarded', '已有 historical 临时跳过必须被后续 attendance_reward 升级为 rewarded');
  assert.equal(restoredU1?.skip_reason, null);
  assert.equal(restoredU1?.reward_amount, 5);
  assert.equal(restoredU1?.source_type, 'USER');
  const liveU9 = db.state.records.find((r) => r.userid === 'u9');
  assert.equal(liveU9?.notify_status, 'sent', '非 historical 活记录不得被审计回填覆盖');
  assert.equal(liveU9?.skip_reason, 'department_not_allowed');

  // 随后 reconcile 重放同一条已核验 USER 打卡，不得二次发币
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      if (String(url).includes('/gettoken')) {
        const body = { errcode: 0, access_token: 'tok', expires_in: 7200 };
        return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
      }
      const body = {
        errcode: 0,
        recordresult: [{
          userId: 'u1',
          userCheckTime: checkMs,
          checkType: 'OnDuty',
          sourceType: 'USER',
          timeResult: 'Normal',
        }],
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    };
    await reconcileAttendanceRewards(
      db,
      { dingtalk: { appKey: 'stream-seed-prio-k', appSecret: 's' } },
      { date: '2026-12-26', userids: ['u1'] },
    );
    assert.equal(db.state.balance, 0, '从审计恢复 rewarded 记录后 reconcile 不得重复发币');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('seedAttendanceRewardRecordsFromAudit 终态拒绝审计可修复既有的 historical 临时跳过，且不覆盖活记录', async () => {
  const checkMs = cstMs('2026-12-26T08:30:00');
  const audits = [
    {
      id: 301,
      actor_id: 'u1',
      actor_name: '员工甲',
      event_type: 'attendance_skip',
      message: 'skipped_approve_source',
      created_at: Math.floor(cstMs('2026-12-26T08:50:00') / 1000),
      payload: JSON.stringify({
        userid: 'u1',
        workDate: '2026-12-26',
        checkTimeMs: checkMs,
        checkTimeText: '2026-12-26 08:30',
        reason: 'skipped_approve_source',
        sourceType: 'APPROVE',
        timeResult: 'Normal',
        checkType: 'on_duty',
        eventSource: 'reconcile',
      }),
    },
  ];

  const db = createAttendanceMemoryDb();
  // 旧版已回填的 historical + department_not_allowed（无 source_type）
  db.state.records.push({
    id: 1,
    userid: 'u1',
    user_name_snapshot: '员工甲',
    work_date: '2026-12-26',
    check_time_ms: checkMs,
    check_type: 'on_duty',
    source_type: '',
    time_result: '',
    event_source: 'audit_seed',
    status: 'skipped',
    skip_reason: 'department_not_allowed',
    reward_amount: null,
    reward_reason: null,
    notify_status: 'historical',
  });

  const sqlLog = [];
  db.all = async (sql, params = []) => {
    const s = String(sql);
    if (s.includes('FROM audit_logs')) {
      const limit = Number(params[params.length - 1] || 500);
      if (s.includes('actor_id IN')) {
        const afterId = Number(params[params.length - 2] || 0);
        return audits.filter((r) => r.id > afterId).slice(0, limit);
      }
      if (s.includes('actor_id =')) {
        const userid = String(params[0] || '');
        const afterId = Number(params[2] || 0);
        return audits.filter((r) => String(r.actor_id) === userid && r.id > afterId).slice(0, limit);
      }
      const lowerTs = Number(params[0] || 0);
      const afterId = Number(params[1] || 0);
      return audits.filter((r) => r.created_at >= lowerTs && r.id > afterId).slice(0, limit);
    }
    if (s.includes('FROM users')) return [{ userid: 'u1' }];
    return [];
  };
  const origRun = db.run.bind(db);
  db.run = async (sql, params = []) => {
    const s = String(sql);
    if (s.includes('INSERT INTO attendance_reward_records') && params.length >= 14) {
      sqlLog.push(s);
      const [userid, _name, workDate, checkTimeMs, _text, checkType, sourceType, timeResult, eventSource, status, skipReason, rewardAmount, rewardReason] = params;
      const exists = db.state.records.find(
        (r) => r.userid === userid && r.work_date === workDate && r.check_time_ms === Number(checkTimeMs),
      );
      const isReevaluatable = ['department_not_allowed', 'deferred_late_offset_pending', 'deferred_stream_source_check'].includes(exists?.skip_reason);
      const isTerminalSkip = status === 'skipped' && skipReason && !['department_not_allowed', 'deferred_late_offset_pending', 'deferred_stream_source_check'].includes(skipReason);
      if (exists && s.includes('DO UPDATE') && exists.notify_status === 'historical' && exists.status === 'skipped' && isReevaluatable && (status === 'rewarded' || isTerminalSkip)) {
        exists.check_type = checkType || exists.check_type;
        exists.source_type = sourceType || exists.source_type;
        exists.time_result = timeResult || exists.time_result;
        exists.event_source = eventSource;
        exists.status = status;
        exists.skip_reason = skipReason;
        exists.reward_amount = rewardAmount;
        exists.reward_reason = rewardReason;
        return { changes: 1 };
      }
      return { changes: 0 };
    }
    return await origRun(sql, params);
  };

  // 随后放开部门并用无 sourceType 的 reconcile 重放 -> 审计修复必须已将其升级为终态 skipped_approve_source，绝不发币
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      if (String(url).includes('/gettoken')) {
        const body = { errcode: 0, access_token: 'tok', expires_in: 7200 };
        return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
      }
      const body = {
        errcode: 0,
        recordresult: [{
          userId: 'u1',
          userCheckTime: checkMs,
          checkType: 'OnDuty',
          sourceType: '',
          timeResult: 'Normal',
        }],
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    };
    await reconcileAttendanceRewards(
      db,
      { dingtalk: { appKey: 'stream-term-repair-k', appSecret: 's' } },
      { date: '2026-12-26', userids: ['u1'] },
    );
    assert.match(sqlLog[0], /ON CONFLICT\(userid, work_date, check_time_ms\) DO UPDATE[\s\S]*attendance_reward_records\.notify_status = 'historical'/);
    assert.equal(db.state.balance, 0, '终态审批拒绝审计修复旧 historical 部门跳过后，无来源 reconcile 不得发币');
    assert.equal(db.state.records[0].status, 'skipped');
    assert.equal(db.state.records[0].skip_reason, 'skipped_approve_source');
    assert.equal(db.state.records[0].source_type, 'APPROVE');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('seedAttendanceRewardRecordsFromAudit 向既有的 historical 临时跳过补全 APPROVE 元数据、升级来源暂缓且不降级强暂缓', async () => {
  const checkMs1 = cstMs('2026-12-26T08:30:00');
  const checkMs2 = cstMs('2026-12-26T08:25:00');
  const audits = [
    // 同为 department_not_allowed，但带上了已核验的 sourceType=APPROVE
    {
      id: 351,
      actor_id: 'u1',
      actor_name: '员工甲',
      event_type: 'attendance_skip',
      message: 'department_not_allowed',
      created_at: Math.floor(cstMs('2026-12-26T08:50:00') / 1000),
      payload: JSON.stringify({
        userid: 'u1',
        workDate: '2026-12-26',
        checkTimeMs: checkMs1,
        checkTimeText: '2026-12-26 08:30',
        reason: 'department_not_allowed',
        sourceType: 'APPROVE',
        timeResult: 'Normal',
        checkType: 'on_duty',
      }),
    },
    // u2 的 deferred_stream_source_check 应把旧 historical department_not_allowed 升级为 deferred_stream_source_check
    {
      id: 352,
      actor_id: 'u2',
      actor_name: '员工乙',
      event_type: 'attendance_skip',
      message: 'deferred_stream_source_check',
      created_at: Math.floor(cstMs('2026-12-26T08:55:00') / 1000),
      payload: JSON.stringify({
        userid: 'u2',
        workDate: '2026-12-26',
        checkTimeMs: checkMs2,
        checkTimeText: '2026-12-26 08:25',
        reason: 'deferred_stream_source_check',
        sourceType: '',
      }),
    },
  ];

  const rankOf = (status, skipReason) => {
    if (status === 'rewarded') return 4;
    if (status === 'skipped' && skipReason === 'max_per_day') return 2;
    if (status === 'skipped' && skipReason && !['department_not_allowed', 'deferred_late_offset_pending', 'deferred_stream_source_check', 'max_per_day'].includes(skipReason)) return 3;
    if (status === 'skipped' && skipReason === 'deferred_stream_source_check') return 1;
    return 0;
  };

  const db = createAttendanceMemoryDb();
  db.state.records.push(
    {
      id: 1,
      userid: 'u1',
      work_date: '2026-12-26',
      check_time_ms: checkMs1,
      check_type: 'on_duty',
      source_type: '',
      time_result: '',
      status: 'skipped',
      skip_reason: 'department_not_allowed',
      notify_status: 'historical',
    },
    {
      id: 2,
      userid: 'u2',
      work_date: '2026-12-26',
      check_time_ms: checkMs2,
      check_type: 'on_duty',
      source_type: '',
      time_result: '',
      status: 'skipped',
      skip_reason: 'department_not_allowed',
      notify_status: 'historical',
    },
  );
  db.all = async (sql, params = []) => {
    const s = String(sql);
    if (s.includes('FROM audit_logs')) {
      if (s.includes('actor_id IN')) {
        const afterId = Number(params[params.length - 2] || 0);
        return audits.filter((a) => a.id > afterId);
      }
      if (s.includes('actor_id =')) {
        const userid = String(params[0] || '');
        const afterId = Number(params[2] || 0);
        return audits.filter((a) => String(a.actor_id) === userid && a.id > afterId);
      }
      const afterId = Number(params[1] || 0);
      return audits.filter((a) => a.id > afterId);
    }
    if (s.includes('FROM users')) return [{ userid: 'u1' }, { userid: 'u2' }];
    return [];
  };
  const origRun = db.run.bind(db);
  db.run = async (sql, params = []) => {
    const s = String(sql);
    if (s.includes('INSERT INTO attendance_reward_records') && params.length >= 14) {
      const [userid, _name, workDate, checkTimeMs, _text, checkType, sourceType, timeResult, eventSource, status, skipReason, rewardAmount, rewardReason] = params;
      const exists = db.state.records.find(
        (r) => r.userid === userid && r.work_date === workDate && r.check_time_ms === Number(checkTimeMs),
      );
      if (exists && exists.notify_status === 'historical') {
        const curRank = rankOf(exists.status, exists.skip_reason);
        const newRank = rankOf(status, skipReason);
        const reevaluatable = exists.status === 'skipped' && ['department_not_allowed', 'deferred_late_offset_pending', 'deferred_stream_source_check'].includes(exists.skip_reason);
        const hasMissingMeta = reevaluatable && (
          (!exists.source_type && sourceType)
          || (!exists.time_result && timeResult)
          || (!exists.check_type && checkType)
        );
        if (newRank > curRank || hasMissingMeta) {
          exists.check_type = checkType || exists.check_type;
          exists.source_type = sourceType || exists.source_type;
          exists.time_result = timeResult || exists.time_result;
          if (newRank > curRank) {
            exists.event_source = eventSource;
            exists.status = status;
            exists.skip_reason = skipReason;
            exists.reward_amount = rewardAmount;
            exists.reward_reason = rewardReason;
          }
          return { changes: 1 };
        }
      }
      return { changes: 0 };
    }
    return await origRun(sql, params);
  };

  // 放开部门并用无 sourceType 的 reconcile 重放 u1（应被恢复的 APPROVE 拦截）和 u2（应因升级为 deferred_stream_source_check 保持暂缓）
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      if (String(url).includes('/gettoken')) {
        const body = { errcode: 0, access_token: 'tok', expires_in: 7200 };
        return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
      }
      const body = {
        errcode: 0,
        recordresult: [
          { userId: 'u1', userCheckTime: checkMs1, checkType: 'OnDuty', sourceType: '', timeResult: 'Normal' },
          { userId: 'u2', userCheckTime: checkMs2, checkType: 'OnDuty', sourceType: '', timeResult: 'Normal' },
        ],
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    };
    await reconcileAttendanceRewards(
      db,
      { dingtalk: { appKey: 'stream-meta-enrich-k', appSecret: 's' } },
      { date: '2026-12-26', userids: ['u1', 'u2'] },
    );
    assert.equal(db.state.balance, 0);
    assert.equal(db.state.records[0].source_type, 'APPROVE');
    assert.equal(db.state.records[0].skip_reason, 'skipped_approve_source');
    assert.equal(db.state.records[1].skip_reason, 'deferred_stream_source_check');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('seedAttendanceRewardRecordsFromAudit 提升冲突的 historical 终态跳过并确认落盘后再删错日奖励，同时重置被占额的 max_per_day', async () => {
  const dec26CheckMs = cstMs('2026-12-26T08:20:00');
  const dec27CheckMs = cstMs('2026-12-27T08:15:00');
  const audits = [
    // 12-27 产生的跨天奖励审计，对应 12-26 的打卡
    {
      id: 401,
      actor_id: 'u1',
      actor_name: '员工甲',
      event_type: 'attendance_reward',
      message: 'rewarded',
      created_at: Math.floor(cstMs('2026-12-27T09:00:00') / 1000),
      payload: JSON.stringify({
        userid: 'u1',
        workDate: '2026-12-26',
        checkTimeMs: dec26CheckMs,
        checkTimeText: '2026-12-26 08:20',
        amount: 5,
        reason: '打卡奖励',
        sourceType: 'USER',
      }),
    },
  ];

  const rankOf = (status, skipReason) => {
    if (status === 'rewarded') return 4;
    if (status === 'skipped' && skipReason === 'max_per_day') return 2;
    if (status === 'skipped' && skipReason && !['department_not_allowed', 'deferred_late_offset_pending', 'deferred_stream_source_check', 'max_per_day'].includes(skipReason)) return 3;
    if (status === 'skipped' && skipReason === 'deferred_stream_source_check') return 1;
    return 0;
  };

  const db = createAttendanceMemoryDb({ maxPerDay: 1 });
  // 1) 12-26 已有冲突的 historical 终态跳过（如旧版错写），必须能被 verified reward 审计提升为 rewarded
  db.state.records.push({
    id: 49,
    userid: 'u1',
    user_name_snapshot: '员工甲',
    work_date: '2026-12-26',
    check_time_ms: dec26CheckMs,
    status: 'skipped',
    skip_reason: 'skipped_late',
    reward_amount: null,
    notify_status: 'historical',
  });
  // 2) 旧版把 12-26 奖励错填到日志产生日 12-27（historical）
  db.state.records.push({
    id: 50,
    userid: 'u1',
    user_name_snapshot: '员工甲',
    work_date: '2026-12-27',
    check_time_ms: dec26CheckMs,
    status: 'rewarded',
    skip_reason: null,
    reward_amount: 5,
    notify_status: 'historical',
  });
  // 3) 员工 12-27 真实打卡此前因被上述错日奖励占额，已被记为 max_per_day
  db.state.records.push({
    id: 51,
    userid: 'u1',
    user_name_snapshot: '员工甲',
    work_date: '2026-12-27',
    check_time_ms: dec27CheckMs,
    check_type: 'on_duty',
    source_type: 'USER',
    time_result: 'Normal',
    status: 'skipped',
    skip_reason: 'max_per_day',
    reward_amount: null,
    notify_status: null,
  });

  const opOrder = [];
  db.all = async (sql, params = []) => {
    const s = String(sql);
    if (s.includes('FROM audit_logs')) {
      const limit = Number(params[params.length - 1] || 500);
      if (s.includes('actor_id IN')) {
        const afterId = Number(params[params.length - 2] || 0);
        return audits.filter((r) => r.id > afterId).slice(0, limit);
      }
      if (s.includes('actor_id =')) {
        const userid = String(params[0] || '');
        const afterId = Number(params[2] || 0);
        return audits.filter((r) => String(r.actor_id) === userid && r.id > afterId).slice(0, limit);
      }
      const lowerTs = Number(params[0] || 0);
      const afterId = Number(params[1] || 0);
      return audits.filter((r) => r.created_at >= lowerTs && r.id > afterId).slice(0, limit);
    }
    if (s.includes('FROM users')) return [{ userid: 'u1' }];
    if (s.includes('FROM attendance_reward_records')) {
      return db.state.records.filter((r) => r.status === 'skipped' && r.skip_reason === 'max_per_day');
    }
    return [];
  };
  const origRun = db.run.bind(db);
  db.run = async (sql, params = []) => {
    const s = String(sql);
    if (s.includes('INSERT INTO attendance_reward_records') && params.length >= 14) {
      const [userid, name, workDate, checkTimeMs, checkTimeText, checkType, sourceType, timeResult, eventSource, status, skipReason, rewardAmount, rewardReason, notifyStatus] = params;
      opOrder.push(`upsert:${workDate}`);
      const exists = db.state.records.find(
        (r) => r.userid === userid && r.work_date === workDate && r.check_time_ms === Number(checkTimeMs),
      );
      if (!exists) {
        db.state.records.push({
          id: db.state.nextId++,
          userid,
          user_name_snapshot: name,
          work_date: workDate,
          check_time_ms: Number(checkTimeMs),
          check_time_text: checkTimeText,
          check_type: checkType,
          source_type: sourceType,
          time_result: timeResult,
          event_source: eventSource,
          status,
          skip_reason: skipReason,
          reward_amount: rewardAmount,
          reward_reason: rewardReason,
          notify_status: notifyStatus,
        });
        return { changes: 1 };
      }
      if (exists.notify_status === 'historical' && rankOf(status, skipReason) > rankOf(exists.status, exists.skip_reason)) {
        exists.check_type = checkType || exists.check_type;
        exists.source_type = sourceType || exists.source_type;
        exists.time_result = timeResult || exists.time_result;
        exists.event_source = eventSource;
        exists.status = status;
        exists.skip_reason = skipReason;
        exists.reward_amount = rewardAmount;
        exists.reward_reason = rewardReason;
        return { changes: 1 };
      }
      return { changes: 0 };
    }
    if (s.includes('DELETE FROM attendance_reward_records')) {
      const [userid, misdatedWorkDate, checkTimeMs, effectiveWorkDate] = params;
      opOrder.push(`delete:${misdatedWorkDate}`);
      const before = db.state.records.length;
      db.state.records = db.state.records.filter(
        (r) => !(
          r.userid === userid
          && r.work_date === misdatedWorkDate
          && r.check_time_ms === Number(checkTimeMs)
          && r.notify_status === 'historical'
          && r.work_date !== effectiveWorkDate
        ),
      );
      return { changes: before - db.state.records.length };
    }
    if (s.includes('UPDATE attendance_reward_records') && s.includes("skip_reason = 'max_per_day'")) {
      opOrder.push(`reopen_max_per_day:${params[1]}`);
    }
    return await origRun(sql, params);
  };

  // 运行 12-27 的 reconcile：先将 12-26 冲突的 historical 终态跳过提升为 rewarded 并确认，再删 12-27 错日奖励并重开 max_per_day，使 12-27 真实打卡正常拿奖
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      if (String(url).includes('/gettoken')) {
        const body = { errcode: 0, access_token: 'tok', expires_in: 7200 };
        return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
      }
      const body = {
        errcode: 0,
        recordresult: [{
          userId: 'u1',
          userCheckTime: dec27CheckMs,
          checkType: 'OnDuty',
          sourceType: 'USER',
          timeResult: 'Normal',
        }],
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    };
    await reconcileAttendanceRewards(
      db,
      { dingtalk: { appKey: 'stream-misdated-fix-k', appSecret: 's' } },
      { date: '2026-12-27', userids: ['u1'] },
    );
    assert.deepEqual(opOrder, [
      'upsert:2026-12-26',
      'delete:2026-12-27',
      'reopen_max_per_day:2026-12-27',
    ]);
    const rec26 = db.state.records.find((r) => r.work_date === '2026-12-26' && r.check_time_ms === dec26CheckMs);
    assert.equal(rec26?.status, 'rewarded', '12-26 冲突的 historical 终态跳过必须被奖励审计提升为 rewarded');
    assert.equal(
      db.state.records.some((r) => r.work_date === '2026-12-27' && r.check_time_ms === dec26CheckMs),
      false,
      '12-27 上错日的 historical 奖励记录必须已清理',
    );
    const rec27 = db.state.records.find((r) => r.work_date === '2026-12-27' && r.check_time_ms === dec27CheckMs);
    assert.equal(rec27?.status, 'rewarded', '原先因错日占额被记为 max_per_day 的 12-27 真实打卡必须重判并获发奖励');
    assert.equal(db.state.balance, 5);
  } finally {
    globalThis.fetch = origFetch;
  }

  // 补充校验：若 12-26 存在不可覆盖的在线非 rewarded 活记录，则确认失败，不得删除 12-27 错日记录
  const blockedDb = createAttendanceMemoryDb({ maxPerDay: 1 });
  blockedDb.state.records.push(
    { id: 1, userid: 'u1', work_date: '2026-12-26', check_time_ms: dec26CheckMs, status: 'skipped', skip_reason: 'skipped_late', notify_status: null },
    { id: 2, userid: 'u1', work_date: '2026-12-27', check_time_ms: dec26CheckMs, status: 'rewarded', notify_status: 'historical' },
  );
  blockedDb.all = async (sql, params = []) => {
    if (String(sql).includes('FROM audit_logs')) {
      if (String(sql).includes('actor_id IN')) {
        const afterId = Number(params[params.length - 2] || 0);
        return audits.filter((a) => a.id > afterId);
      }
      if (String(sql).includes('actor_id =')) {
        const userid = String(params[0] || '');
        const afterId = Number(params[2] || 0);
        return audits.filter((a) => String(a.actor_id) === userid && a.id > afterId);
      }
      const afterId = Number(params[1] || 0);
      return audits.filter((a) => a.id > afterId);
    }
    return [];
  };
  let deleteCalled = false;
  const origBlockedRun = blockedDb.run.bind(blockedDb);
  blockedDb.run = async (sql, params = []) => {
    const s = String(sql);
    if (s.includes('INSERT INTO attendance_reward_records') && params.length >= 14) return { changes: 0 };
    if (s.includes('DELETE FROM attendance_reward_records')) { deleteCalled = true; return { changes: 1 }; }
    return await origBlockedRun(sql, params);
  };
  await seedAttendanceRewardRecordsFromAudit(blockedDb, { date: '2026-12-27' });
  assert.equal(deleteCalled, false, '目标日未确认为 rewarded 时绝不得删除错日 historical 奖励');
});

test('钉钉 Stream 心跳看门狗：服务端无响应（半开假死）自动断开重连；正常响应 pong 保持长连接', async () => {
  // 1) 模拟半开假死服务端：完成 WebSocket 握手后彻底沉默（不回复 ping 也不发任何帧）
  let silentConnections = 0;
  const silentSockets = new Set();
  const silentServer = net.createServer((socket) => {
    silentSockets.add(socket);
    socket.on('close', () => silentSockets.delete(socket));
    let handshakeDone = false;
    socket.on('data', (chunk) => {
      if (handshakeDone) return;
      const req = chunk.toString('utf8');
      const match = req.match(/Sec-WebSocket-Key:\s*([^\r\n]+)/i);
      if (!match) return;
      handshakeDone = true;
      silentConnections += 1;
      const accept = crypto
        .createHash('sha1')
        .update(`${match[1].trim()}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n'
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
    });
  });

  await new Promise((resolve) => silentServer.listen(0, '127.0.0.1', resolve));
  const silentPort = silentServer.address().port;
  const streamSilent = startDingtalkStream(
    {},
    {},
    {
      openConnectionFn: async () => ({ endpoint: `ws://127.0.0.1:${silentPort}`, ticket: 't1' }),
      reconnectInitialMs: 50,
      reconnectMaxMs: 100,
      heartbeatCheckIntervalMs: 30,
      heartbeatPingAfterMs: 40,
      heartbeatTimeoutMs: 120,
    },
  );
  try {
    const deadline = Date.now() + 2000;
    while (silentConnections < 2 && Date.now() < deadline) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(silentConnections >= 2, `假死连接应触发心跳超时并重连，实际连接次数=${silentConnections}`);
  } finally {
    streamSilent.stop();
    for (const s of silentSockets) s.destroy();
    await new Promise((resolve) => silentServer.close(resolve));
  }

  // 2) 正常 WebSocket 服务端（ws 自动回复 pong）：超过 heartbeatTimeoutMs 仍保持同一连接不断开
  let healthyConnections = 0;
  let pingsReceived = 0;
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  wss.on('connection', (sock) => {
    healthyConnections += 1;
    sock.on('ping', () => { pingsReceived += 1; });
  });
  await new Promise((resolve) => wss.once('listening', resolve));
  const healthyPort = wss.address().port;

  const streamHealthy = startDingtalkStream(
    {},
    {},
    {
      openConnectionFn: async () => ({ endpoint: `ws://127.0.0.1:${healthyPort}`, ticket: 't2' }),
      reconnectInitialMs: 50,
      heartbeatCheckIntervalMs: 25,
      heartbeatPingAfterMs: 40,
      heartbeatTimeoutMs: 120,
    },
  );
  try {
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(healthyConnections, 1, '正常响应 pong 的连接不应被误判超时重连');
    assert.ok(pingsReceived >= 2, `客户端应持续发送心跳 ping 探测，实际收到=${pingsReceived}`);
  } finally {
    streamHealthy.stop();
    await new Promise((resolve) => wss.close(resolve));
  }
});

test('钉钉 Stream 建连总超时覆盖 Token 获取阶段：Token 卡死后在超时内自动重试并建连成功', async () => {
  let tokenAttempts = 0;
  let wsConnected = 0;
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  wss.on('connection', () => { wsConnected += 1; });
  await new Promise((resolve) => wss.once('listening', resolve));
  const port = wss.address().port;

  const origFetch = globalThis.fetch;
  let stream;
  try {
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ endpoint: `ws://127.0.0.1:${port}`, ticket: 'tk-retry' }),
    });

    stream = startDingtalkStream(
      { dingtalk: { appKey: 'stream-token-timeout-k', appSecret: 's' } },
      {},
      {
        openTimeoutMs: 70,
        reconnectInitialMs: 50,
        reconnectMaxMs: 100,
        heartbeatCheckIntervalMs: 500,
        heartbeatPingAfterMs: 500,
        heartbeatTimeoutMs: 2000,
        getV1AccessTokenFn: () => {
          tokenAttempts += 1;
          if (tokenAttempts === 1) {
            return new Promise(() => {}); // 首次获取 token 永久卡死
          }
          return Promise.resolve('valid-v1-token');
        },
      },
    );

    const deadline = Date.now() + 1500;
    while (wsConnected < 1 && Date.now() < deadline) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(tokenAttempts >= 2, `首次获取 token 卡死应在超时后重试，实际尝试=${tokenAttempts}`);
    assert.equal(wsConnected, 1, '重试后应成功建立 WebSocket 连接');
  } finally {
    stream?.stop();
    globalThis.fetch = origFetch;
    await new Promise((resolve) => wss.close(resolve));
  }
});

// 真实 SQLite 数据库测试适配器（优先使用 Node 内置 node:sqlite，Node 20 CI 环境自动回退到 python3 sqlite3），
// 直接执行生产代码里的实际 SQL（ON CONFLICT DO UPDATE / CASE / WHERE / DELETE / UPDATE / 事务回滚），不用 JS 重写谓词。
const REAL_SQL_SCHEMA = `
CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  userid TEXT NOT NULL UNIQUE,
  name TEXT,
  source TEXT NOT NULL DEFAULT 'dingtalk',
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE TABLE accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  userid TEXT NOT NULL UNIQUE,
  balance INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE TABLE ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  userid TEXT NOT NULL,
  delta INTEGER NOT NULL,
  reason TEXT NOT NULL,
  ref_id TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE TABLE system_settings (
  key TEXT PRIMARY KEY,
  value TEXT,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE TABLE audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type TEXT NOT NULL,
  actor_type TEXT,
  actor_id TEXT,
  actor_name TEXT,
  ip TEXT,
  method TEXT,
  path TEXT,
  status_code INTEGER,
  message TEXT,
  payload TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_actor_id_created_at ON audit_logs(actor_id, created_at, id);
CREATE TABLE attendance_reward_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  userid TEXT NOT NULL,
  user_name_snapshot TEXT,
  work_date TEXT NOT NULL,
  check_time_ms INTEGER NOT NULL,
  check_time_text TEXT,
  check_type TEXT,
  source_type TEXT,
  time_result TEXT,
  event_source TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  skip_reason TEXT,
  reward_amount INTEGER,
  reward_reason TEXT,
  notify_status TEXT,
  error_message TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE(userid, work_date, check_time_ms)
);
CREATE TABLE attendance_late_offsets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  exchange_id TEXT NOT NULL,
  userid TEXT NOT NULL,
  work_date TEXT NOT NULL,
  punch_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
`;

function translatePgForSqlite(sql) {
  return String(sql)
    .replace(/\bFOR\s+(?:UPDATE|SHARE)\b/gi, '')
    .trim();
}

function normalizeSqlParams(params = []) {
  return (Array.isArray(params) ? params : []).map((v) => (v === undefined ? null : v));
}

async function createRealSqlAttendanceDb({ forcePython = false } = {}) {
  let useNodeSqlite = false;
  let NodeDatabaseSync = null;
  if (!forcePython) {
    try {
      const mod = await import('node:sqlite');
      if (typeof mod?.DatabaseSync === 'function') {
        NodeDatabaseSync = mod.DatabaseSync;
        useNodeSqlite = true;
      }
    } catch {
      useNodeSqlite = false;
    }
  }

  let runHook = null;

  if (useNodeSqlite) {
    const raw = new NodeDatabaseSync(':memory:');
    raw.exec(REAL_SQL_SCHEMA);
    let txDepth = 0;
    const db = {
      setRunHook(fn) { runHook = fn; },
      async exec(sql) {
        const s = String(sql || '');
        if (s.includes('pg_advisory_xact_lock')) return;
        raw.exec(translatePgForSqlite(s));
      },
      async get(sql, params = []) {
        const s = translatePgForSqlite(sql);
        const row = raw.prepare(s).get(...normalizeSqlParams(params));
        return row ? { ...row } : null;
      },
      async all(sql, params = []) {
        const s = translatePgForSqlite(sql);
        return raw.prepare(s).all(...normalizeSqlParams(params)).map((r) => ({ ...r }));
      },
      async run(sql, params = []) {
        const s = translatePgForSqlite(sql);
        if (typeof runHook === 'function') await runHook(s, params);
        const res = raw.prepare(s).run(...normalizeSqlParams(params));
        return { changes: Number(res?.changes || 0), lastInsertRowid: res?.lastInsertRowid };
      },
      async transaction(fn) {
        const depth = txDepth++;
        const sp = `sp_${depth}`;
        raw.exec(depth === 0 ? 'BEGIN' : `SAVEPOINT ${sp}`);
        try {
          const out = await fn(db);
          raw.exec(depth === 0 ? 'COMMIT' : `RELEASE SAVEPOINT ${sp}`);
          return out;
        } catch (err) {
          try {
            if (depth === 0) raw.exec('ROLLBACK');
            else {
              raw.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
              raw.exec(`RELEASE SAVEPOINT ${sp}`);
            }
          } catch {}
          throw err;
        } finally {
          txDepth -= 1;
        }
      },
      async close() {
        raw.close();
      },
    };
    return db;
  }

  // Node 20 回退：使用常驻 python3 sqlite3 子进程执行完全相同的真实 SQLite 语句与事务。
  const pyScript = `
import json, sqlite3, sys
conn = sqlite3.connect(":memory:", isolation_level=None)
conn.row_factory = sqlite3.Row
for line in sys.stdin:
    req = json.loads(line)
    op = req["op"]
    sql = req.get("sql", "")
    params = req.get("params", [])
    try:
        if op == "exec":
            conn.executescript(sql)
            resp = {"ok": True}
        elif op == "get":
            cur = conn.execute(sql, params)
            row = cur.fetchone()
            resp = {"ok": True, "data": dict(row) if row is not None else None}
        elif op == "all":
            cur = conn.execute(sql, params)
            resp = {"ok": True, "data": [dict(r) for r in cur.fetchall()]}
        elif op == "run":
            cur = conn.execute(sql, params)
            resp = {"ok": True, "changes": cur.rowcount}
        else:
            resp = {"ok": False, "error": "unknown op"}
    except Exception as e:
        resp = {"ok": False, "error": str(e)}
    sys.stdout.write(json.dumps(resp) + "\\n")
    sys.stdout.flush()
`;
  const proc = spawn('python3', ['-u', '-c', pyScript], { stdio: ['pipe', 'pipe', 'pipe'] });
  const rl = createInterface({ input: proc.stdout });
  const pending = [];
  rl.on('line', (line) => {
    const next = pending.shift();
    if (!next) return;
    try {
      const msg = JSON.parse(line);
      if (msg.ok) next.resolve(msg);
      else next.reject(new Error(msg.error || 'sqlite error'));
    } catch (err) {
      next.reject(err);
    }
  });
  const callPy = (payload) => new Promise((resolve, reject) => {
    pending.push({ resolve, reject });
    proc.stdin.write(`${JSON.stringify(payload)}\n`);
  });

  await callPy({ op: 'exec', sql: REAL_SQL_SCHEMA });

  let pyTxDepth = 0;
  const db = {
    setRunHook(fn) { runHook = fn; },
    async exec(sql) {
      const s = String(sql || '');
      if (s.includes('pg_advisory_xact_lock')) return;
      await callPy({ op: 'exec', sql: translatePgForSqlite(s) });
    },
    async get(sql, params = []) {
      const res = await callPy({ op: 'get', sql: translatePgForSqlite(sql), params: normalizeSqlParams(params) });
      return res.data ?? null;
    },
    async all(sql, params = []) {
      const res = await callPy({ op: 'all', sql: translatePgForSqlite(sql), params: normalizeSqlParams(params) });
      return res.data || [];
    },
    async run(sql, params = []) {
      const s = translatePgForSqlite(sql);
      if (typeof runHook === 'function') await runHook(s, params);
      const res = await callPy({ op: 'run', sql: s, params: normalizeSqlParams(params) });
      return { changes: Number(res.changes || 0) };
    },
    async transaction(fn) {
      const depth = pyTxDepth++;
      const sp = `sp_${depth}`;
      await callPy({ op: 'run', sql: depth === 0 ? 'BEGIN' : `SAVEPOINT ${sp}` });
      try {
        const out = await fn(db);
        await callPy({ op: 'run', sql: depth === 0 ? 'COMMIT' : `RELEASE SAVEPOINT ${sp}` });
        return out;
      } catch (err) {
        try {
          if (depth === 0) await callPy({ op: 'run', sql: 'ROLLBACK' });
          else {
            await callPy({ op: 'run', sql: `ROLLBACK TO SAVEPOINT ${sp}` });
            await callPy({ op: 'run', sql: `RELEASE SAVEPOINT ${sp}` });
          }
        } catch {}
        throw err;
      } finally {
        pyTxDepth -= 1;
      }
    },
    async close() {
      rl.close();
      proc.stdin.end();
      proc.kill();
    },
  };
  return db;
}

test('真实 SQL 数据库回归：验证 historical 冲突元数据修正、test_passed 恢复、原子回滚与跨日 max_per_day 重开', async () => {
  const db = await createRealSqlAttendanceDb();
  const origFetch = globalThis.fetch;
  try {
    const baseSettings = {
      enabled: true,
      testMode: false,
      onlyCheckin: true,
      workStartTime: '08:30',
      lateGraceMinutes: 0,
      maxPerDay: 1,
      rewardMin: 5,
      rewardMax: 5,
      reason: '打卡奖励',
      departmentMode: 'all',
    };
    await db.run(
      'INSERT INTO system_settings(key, value) VALUES(?, ?)',
      ['attendance_reward_settings', JSON.stringify(baseSettings)],
    );
    for (const [uid, name] of [['u1', '员工一'], ['u2', '员工二'], ['u3', '员工三'], ['u4', '员工四'], ['u5', '员工五'], ['u6', '员工六'], ['u7', '员工七'], ['u8', '员工八'], ['u9', '员工九'], ['u10', '员工十'], ['u11', '员工十一']]) {
      await db.run('INSERT INTO users(userid, name, source) VALUES(?, ?, ?)', [uid, name, 'dingtalk']);
      await db.run('INSERT INTO accounts(userid, balance) VALUES(?, 0)', [uid]);
    }
    const lockSqls = [];
    const origExec = db.exec.bind(db);
    db.exec = async (sql, params = []) => {
      if (String(sql).includes('pg_advisory_xact_lock')) lockSqls.push({ sql: String(sql), params });
      return origExec(sql, params);
    };

    // ------------------------------------------------------------------
    // 场景 1：已填满 USER/Normal/on_duty 的 historical department_not_allowed 行，
    // 被后续带 APPROVE 的部门拒绝审计修正；在线活记录不被覆盖；强暂缓不被低级审计降级。
    // ------------------------------------------------------------------
    const ts1 = cstMs('2026-12-26T08:30:00');
    const tsLive = cstMs('2026-12-26T08:22:00');
    const tsStrong = cstMs('2026-12-26T08:28:00');

    // u1: 已有 historical department_not_allowed，且三个元数据列全部非空（旧值 USER/Normal/on_duty）
    await db.run(
      `INSERT INTO attendance_reward_records(
        userid, user_name_snapshot, work_date, check_time_ms, check_time_text,
        check_type, source_type, time_result, event_source, status, skip_reason, notify_status
      ) VALUES(?, '员工一', '2026-12-26', ?, '2026-12-26 08:30', 'on_duty', 'USER', 'Normal', 'audit_seed', 'skipped', 'department_not_allowed', 'historical')`,
      ['u1', ts1],
    );
    // u2: 已有在线活记录（notify_status='sent'），绝不可被 historical 审计覆盖
    await db.run(
      `INSERT INTO attendance_reward_records(
        userid, user_name_snapshot, work_date, check_time_ms, check_time_text,
        check_type, source_type, time_result, event_source, status, skip_reason, notify_status
      ) VALUES(?, '员工二', '2026-12-26', ?, '2026-12-26 08:22', 'on_duty', 'USER', 'Normal', 'stream', 'skipped', 'department_not_allowed', 'sent')`,
      ['u2', tsLive],
    );
    // u3: 已有更强的 historical deferred_stream_source_check，不能被低级 department_not_allowed 降级，但可吸收新元数据
    await db.run(
      `INSERT INTO attendance_reward_records(
        userid, user_name_snapshot, work_date, check_time_ms, check_time_text,
        check_type, source_type, time_result, event_source, status, skip_reason, notify_status
      ) VALUES(?, '员工三', '2026-12-26', ?, '2026-12-26 08:28', 'on_duty', '', '', 'stream', 'skipped', 'deferred_stream_source_check', 'historical')`,
      ['u3', tsStrong],
    );

    const dec26Ts = Math.floor(cstMs('2026-12-26T08:50:00') / 1000);
    // u1 审计：先有较旧的带 APPROVE 的完整审计，再有较新的局部空 sourceType 审计 -> 合并后仍保留 APPROVE，替换库内旧 USER
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u1', '员工一', 'dept', ?, ?)`,
      [JSON.stringify({ userid: 'u1', workDate: '2026-12-26', checkTimeMs: ts1, reason: 'department_not_allowed', sourceType: 'APPROVE', timeResult: 'Normal', checkType: 'on_duty' }), dec26Ts],
    );
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u1', '员工一', 'dept-partial', ?, ?)`,
      [JSON.stringify({ userid: 'u1', workDate: '2026-12-26', checkTimeMs: ts1, reason: 'department_not_allowed', sourceType: '', timeResult: '', checkType: '' }), dec26Ts + 5],
    );
    // u2 审计：rewarded 审计，但 u2 是活记录（notify_status='sent'），不得被覆盖
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_reward', 'system', 'u2', '员工二', 'reward', ?, ?)`,
      [JSON.stringify({ userid: 'u2', workDate: '2026-12-26', checkTimeMs: tsLive, amount: 5, reason: '打卡奖励', sourceType: 'USER' }), dec26Ts],
    );
    // u3 审计：较低级的 department_not_allowed 但携带 timeResult=NotSigned -> 吸收 NotSigned 且保持 deferred_stream_source_check
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u3', '员工三', 'dept', ?, ?)`,
      [JSON.stringify({ userid: 'u3', workDate: '2026-12-26', checkTimeMs: tsStrong, reason: 'department_not_allowed', sourceType: '', timeResult: 'NotSigned', checkType: 'on_duty' }), dec26Ts],
    );

    await seedAttendanceRewardRecordsFromAudit(db, { date: '2026-12-26' });

    const u1Row = await db.get('SELECT * FROM attendance_reward_records WHERE userid = ? AND work_date = ? AND check_time_ms = ?', ['u1', '2026-12-26', ts1]);
    assert.equal(u1Row.source_type, 'APPROVE', '真实 SQL 必须用后续修正的 APPROVE 替换已填满 historical 行中的旧 USER');
    assert.equal(u1Row.skip_reason, 'department_not_allowed');

    const u2Row = await db.get('SELECT * FROM attendance_reward_records WHERE userid = ? AND work_date = ? AND check_time_ms = ?', ['u2', '2026-12-26', tsLive]);
    assert.equal(u2Row.status, 'skipped', '非 historical 活记录绝不可被真实 SQL 回填覆盖');
    assert.equal(u2Row.notify_status, 'sent');

    const u3Row = await db.get('SELECT * FROM attendance_reward_records WHERE userid = ? AND work_date = ? AND check_time_ms = ?', ['u3', '2026-12-26', tsStrong]);
    assert.equal(u3Row.skip_reason, 'deferred_stream_source_check', '低级部门跳过审计不得降级已有的强暂缓 deferred_stream_source_check');
    assert.equal(u3Row.time_result, 'NotSigned', '强暂缓记录仍应吸收新增的 NotSigned 元数据');

    // u1 放开部门后收到无 sourceType 的 reconcile -> 凭修正后的 APPROVE 拦截，绝不发币
    globalThis.fetch = async (url) => {
      if (String(url).includes('/gettoken')) {
        const body = { errcode: 0, access_token: 'tok', expires_in: 7200 };
        return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
      }
      const body = {
        errcode: 0,
        recordresult: [{ userId: 'u1', userCheckTime: ts1, checkType: 'OnDuty', sourceType: '', timeResult: 'Normal' }],
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    };
    await reconcileAttendanceRewards(
      db,
      { dingtalk: { appKey: 'real-sql-k1', appSecret: 's' } },
      { date: '2026-12-26', userids: ['u1'] },
    );
    const u1After = await db.get('SELECT status, skip_reason FROM attendance_reward_records WHERE userid = ? AND work_date = ? AND check_time_ms = ?', ['u1', '2026-12-26', ts1]);
    const u1Acc = await db.get('SELECT balance FROM accounts WHERE userid = ?', ['u1']);
    assert.equal(u1After.skip_reason, 'skipped_approve_source');
    assert.equal(Number(u1Acc.balance), 0);

    // ------------------------------------------------------------------
    // 场景 2：试运行模式（attendance_test_passed）审计核验的 USER 来源可从审计恢复，
    // 关闭试运行后无 sourceType 的 reconcile 正常发币。
    // ------------------------------------------------------------------
    const tsTest = cstMs('2026-12-26T08:18:00');
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u4', '员工四', 'defer', ?, ?)`,
      [JSON.stringify({ userid: 'u4', workDate: '2026-12-26', checkTimeMs: tsTest, reason: 'deferred_stream_source_check', sourceType: '' }), dec26Ts],
    );
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_test_passed', 'system', 'u4', '员工四', 'test', ?, ?)`,
      [JSON.stringify({ userid: 'u4', workDate: '2026-12-26', checkTimeMs: tsTest, sourceType: 'USER', timeResult: 'Normal', checkType: 'on_duty' }), dec26Ts + 10],
    );
    globalThis.fetch = async (url) => {
      if (String(url).includes('/gettoken')) {
        const body = { errcode: 0, access_token: 'tok', expires_in: 7200 };
        return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
      }
      const body = {
        errcode: 0,
        recordresult: [{ userId: 'u4', userCheckTime: tsTest, checkType: 'OnDuty', sourceType: '', timeResult: 'Normal' }],
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    };
    await reconcileAttendanceRewards(
      db,
      { dingtalk: { appKey: 'real-sql-k2', appSecret: 's' } },
      { date: '2026-12-26', userids: ['u4'] },
    );
    const u4Row = await db.get('SELECT status, source_type FROM attendance_reward_records WHERE userid = ? AND work_date = ? AND check_time_ms = ?', ['u4', '2026-12-26', tsTest]);
    const u4Acc = await db.get('SELECT balance FROM accounts WHERE userid = ?', ['u4']);
    assert.equal(u4Row.status, 'rewarded', '从 attendance_test_passed 恢复 USER 来源后，关闭试运行且无来源重判应正常发币');
    assert.equal(u4Row.source_type, 'USER');
    assert.equal(Number(u4Acc.balance), 5);

    // ------------------------------------------------------------------
    // 场景 3：原子性回滚 + historical max_per_day 重开后跨两日独立回填不被旧审计覆写。
    // ------------------------------------------------------------------
    const u5Dec26 = cstMs('2026-12-26T08:19:00');
    const u5Dec27 = cstMs('2026-12-27T08:16:00');
    const dec27Ts = Math.floor(cstMs('2026-12-27T09:00:00') / 1000);

    // 12-26 跨天奖励审计写于 12-27；12-27 真实打卡因被占额写过 max_per_day 审计
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_reward', 'system', 'u5', '员工五', 'reward', ?, ?)`,
      [JSON.stringify({ userid: 'u5', workDate: '2026-12-26', checkTimeMs: u5Dec26, amount: 5, reason: '打卡奖励', sourceType: 'USER', timeResult: 'Normal', checkType: 'on_duty' }), dec27Ts],
    );
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u5', '员工五', 'max', ?, ?)`,
      [JSON.stringify({ userid: 'u5', workDate: '2026-12-27', checkTimeMs: u5Dec27, reason: 'max_per_day', sourceType: 'USER', timeResult: 'Normal', checkType: 'on_duty' }), dec27Ts + 60],
    );
    // 初始表态：12-27 上同时存在「错日 historical 奖励」和「先前历史回填的 historical max_per_day 拒绝」
    await db.run(
      `INSERT INTO attendance_reward_records(
        userid, user_name_snapshot, work_date, check_time_ms, check_time_text,
        status, reward_amount, notify_status
      ) VALUES('u5', '员工五', '2026-12-27', ?, '2026-12-26 08:19', 'rewarded', 5, 'historical')`,
      [u5Dec26],
    );
    await db.run(
      `INSERT INTO attendance_reward_records(
        userid, user_name_snapshot, work_date, check_time_ms, check_time_text,
        check_type, source_type, time_result, status, skip_reason, notify_status
      ) VALUES('u5', '员工五', '2026-12-27', ?, '2026-12-27 08:16', 'on_duty', 'USER', 'Normal', 'skipped', 'max_per_day', 'historical')`,
      [u5Dec27],
    );

    // 3a) 注入重开 max_per_day 更新失败 -> 事务必须回滚错日删除，保留原错日行以供重试
    let failOnce = true;
    let sawU5Delete = false;
    db.setRunHook(async (sql, params = []) => {
      if (String(sql).includes('DELETE FROM attendance_reward_records') && params[0] === 'u5') {
        sawU5Delete = true;
      }
      if (failOnce && sql.includes("skip_reason = 'max_per_day'") && params[0] === 'u5') {
        assert.equal(sawU5Delete, true, '注入失败前必须已经执行 u5 的错日删除');
        failOnce = false;
        throw new Error('simulated_reopen_failure');
      }
    });
    await assert.rejects(
      () => seedAttendanceRewardRecordsFromAudit(db, { date: '2026-12-26' }),
      /simulated_reopen_failure/,
    );
    db.setRunHook(null);
    const stillMisdated = await db.get(
      'SELECT id, status FROM attendance_reward_records WHERE userid = ? AND work_date = ? AND check_time_ms = ?',
      ['u5', '2026-12-27', u5Dec26],
    );
    assert.ok(stillMisdated, '重开 max_per_day 失败时事务必须回滚，不能提前删掉错日记录');

    // 3b) 重试 12-26 回填：原子删除 12-27 错日奖励并重开 12-27 historical max_per_day（清掉 historical 标记）
    await seedAttendanceRewardRecordsFromAudit(db, { date: '2026-12-26' });
    const removedMisdated = await db.get(
      'SELECT id FROM attendance_reward_records WHERE userid = ? AND work_date = ? AND check_time_ms = ?',
      ['u5', '2026-12-27', u5Dec26],
    );
    assert.equal(removedMisdated, null, '重试成功后应清理 12-27 错日 historical 奖励');
    const reopenedRow = await db.get(
      'SELECT status, skip_reason, notify_status FROM attendance_reward_records WHERE userid = ? AND work_date = ? AND check_time_ms = ?',
      ['u5', '2026-12-27', u5Dec27],
    );
    assert.equal(reopenedRow.status, 'pending');
    assert.equal(reopenedRow.skip_reason, null);
    assert.equal(reopenedRow.notify_status, null, '重开时必须清除 historical 标记防止被后续审计回填覆写');

    // 3c) 紧接着独立运行 12-27 的回填（库里仍有旧 max_per_day 审计）-> 重开的 pending 记录绝不能被覆写回 max_per_day
    await seedAttendanceRewardRecordsFromAudit(db, { date: '2026-12-27' });
    const afterDec27Seed = await db.get(
      'SELECT status, skip_reason, notify_status FROM attendance_reward_records WHERE userid = ? AND work_date = ? AND check_time_ms = ?',
      ['u5', '2026-12-27', u5Dec27],
    );
    assert.equal(afterDec27Seed.status, 'pending', '后续 12-27 回填不得将已重开的 pending 覆盖回 max_per_day');

    // 3d) 运行 12-27 reconcile -> 真实 12-27 打卡正常获发奖励
    globalThis.fetch = async (url) => {
      if (String(url).includes('/gettoken')) {
        const body = { errcode: 0, access_token: 'tok', expires_in: 7200 };
        return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
      }
      const body = {
        errcode: 0,
        recordresult: [{ userId: 'u5', userCheckTime: u5Dec27, checkType: 'OnDuty', sourceType: 'USER', timeResult: 'Normal' }],
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    };
    await reconcileAttendanceRewards(
      db,
      { dingtalk: { appKey: 'real-sql-k3', appSecret: 's' } },
      { date: '2026-12-27', userids: ['u5'] },
    );
    const u5Final = await db.get(
      'SELECT status, reward_amount FROM attendance_reward_records WHERE userid = ? AND work_date = ? AND check_time_ms = ?',
      ['u5', '2026-12-27', u5Dec27],
    );
    const u5Acc = await db.get('SELECT balance FROM accounts WHERE userid = ?', ['u5']);
    assert.equal(u5Final.status, 'rewarded');
    assert.equal(Number(u5Acc.balance), 5);

    // ------------------------------------------------------------------
    // 场景 4：先按真实工作日回填，再按更早的审计创建日回填，旧 USER 不得覆盖后续 APPROVE。
    // ------------------------------------------------------------------
    const u6Check = cstMs('2026-12-26T08:27:00');
    const u6Dec27Created = Math.floor(cstMs('2026-12-27T11:00:00') / 1000);
    const u6Dec28Created = Math.floor(cstMs('2026-12-28T11:00:00') / 1000);
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u6', '员工六', 'user-verified', ?, ?)`,
      [JSON.stringify({ userid: 'u6', workDate: '2026-12-26', checkTimeMs: u6Check, reason: 'department_not_allowed', sourceType: 'USER', timeResult: 'Normal', checkType: 'on_duty' }), u6Dec27Created],
    );
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u6', '员工六', 'approve-corrected', ?, ?)`,
      [JSON.stringify({ userid: 'u6', workDate: '2026-12-26', checkTimeMs: u6Check, reason: 'department_not_allowed', sourceType: 'APPROVE', timeResult: 'Normal', checkType: 'on_duty' }), u6Dec28Created],
    );
    await seedAttendanceRewardRecordsFromAudit(db, { date: '2026-12-26' });
    const u6AfterWorkDate = await db.get(
      'SELECT source_type FROM attendance_reward_records WHERE userid = ? AND work_date = ? AND check_time_ms = ?',
      ['u6', '2026-12-26', u6Check],
    );
    assert.equal(u6AfterWorkDate.source_type, 'APPROVE', '真实工作日回填必须合并后续修正的 APPROVE');
    await seedAttendanceRewardRecordsFromAudit(db, { date: '2026-12-27' });
    const u6AfterAuditDate = await db.get(
      'SELECT source_type, skip_reason FROM attendance_reward_records WHERE userid = ? AND work_date = ? AND check_time_ms = ?',
      ['u6', '2026-12-26', u6Check],
    );
    assert.equal(u6AfterAuditDate.source_type, 'APPROVE', '随后按更早审计创建日回填时，旧 USER 不得覆盖已修正的 APPROVE');

    // ------------------------------------------------------------------
    // 场景 5：错日奖励清理时若 max_per_day 拒绝行尚不存在，后续回填不得把拒绝恢复成终态。
    // ------------------------------------------------------------------
    const u7Dec26 = cstMs('2026-12-26T08:21:00');
    const u7Dec27 = cstMs('2026-12-27T08:17:00');
    const u7Dec27Created = Math.floor(cstMs('2026-12-27T12:00:00') / 1000);
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_reward', 'system', 'u7', '员工七', 'reward', ?, ?)`,
      [JSON.stringify({ userid: 'u7', workDate: '2026-12-26', checkTimeMs: u7Dec26, amount: 5, reason: '打卡奖励', sourceType: 'USER', timeResult: 'Normal', checkType: 'on_duty' }), u7Dec27Created],
    );
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u7', '员工七', 'max', ?, ?)`,
      [JSON.stringify({ userid: 'u7', workDate: '2026-12-27', checkTimeMs: u7Dec27, reason: 'max_per_day', sourceType: 'USER', timeResult: 'Normal', checkType: 'on_duty' }), u7Dec27Created + 30],
    );
    await db.run(
      `INSERT INTO attendance_reward_records(
        userid, user_name_snapshot, work_date, check_time_ms, check_time_text,
        status, reward_amount, notify_status
      ) VALUES('u7', '员工七', '2026-12-27', ?, '2026-12-26 08:21', 'rewarded', 5, 'historical')`,
      [u7Dec26],
    );
    await seedAttendanceRewardRecordsFromAudit(db, { date: '2026-12-26' });
    const u7Misdated = await db.get(
      'SELECT id FROM attendance_reward_records WHERE userid = ? AND work_date = ? AND check_time_ms = ?',
      ['u7', '2026-12-27', u7Dec26],
    );
    assert.equal(u7Misdated, null, '12-26 回填应清理 12-27 上的错日 historical 奖励');
    const u7RejectBefore = await db.get(
      'SELECT status, skip_reason, notify_status FROM attendance_reward_records WHERE userid = ? AND work_date = ? AND check_time_ms = ?',
      ['u7', '2026-12-27', u7Dec27],
    );
    assert.equal(u7RejectBefore.status, 'pending', '清理错日占额后应先恢复 12-27 审计，并在名额空闲时重开为 pending');
    assert.equal(u7RejectBefore.skip_reason, null);
    await seedAttendanceRewardRecordsFromAudit(db, { date: '2026-12-27' });
    const u7Restored = await db.get(
      'SELECT status, skip_reason, notify_status FROM attendance_reward_records WHERE userid = ? AND work_date = ? AND check_time_ms = ?',
      ['u7', '2026-12-27', u7Dec27],
    );
    assert.equal(u7Restored.status, 'pending', '错日占额已清除后，后续回填不得把 max_per_day 恢复成终态拒绝');
    assert.equal(u7Restored.skip_reason, null);
    assert.ok(
      lockSqls.some((item) => Array.isArray(item.params) && item.params[0] === 'u7' && item.params[1] === '2026-12-26'),
      '历史回填写入真实工作日奖励前必须按该工作日加与在线发奖相同的槽位锁',
    );
    assert.ok(
      lockSqls.some((item) => Array.isArray(item.params) && item.params[0] === 'u7' && item.params[1] === '2026-12-27'),
      '清理错日 historical 奖励时必须锁住错日工作日槽位',
    );

    // ------------------------------------------------------------------
    // 场景 6：较新的局部审计缺少 sourceType 时，不得挡住更早但更新的 APPROVE 修正。
    // ------------------------------------------------------------------
    const u8Check = cstMs('2026-12-26T08:29:00');
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u8', '员工八', 'user', ?, ?)`,
      [JSON.stringify({ userid: 'u8', workDate: '2026-12-26', checkTimeMs: u8Check, reason: 'department_not_allowed', sourceType: 'USER', timeResult: 'Normal', checkType: 'on_duty' }), Math.floor(cstMs('2026-12-27T13:00:00') / 1000)],
    );
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u8', '员工八', 'approve', ?, ?)`,
      [JSON.stringify({ userid: 'u8', workDate: '2026-12-26', checkTimeMs: u8Check, reason: 'department_not_allowed', sourceType: 'APPROVE', timeResult: 'Normal', checkType: 'on_duty' }), Math.floor(cstMs('2026-12-28T13:00:00') / 1000)],
    );
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u8', '员工八', 'partial-newer', ?, ?)`,
      [JSON.stringify({ userid: 'u8', workDate: '2026-12-26', checkTimeMs: u8Check, reason: 'department_not_allowed', timeResult: 'Normal' }), Math.floor(cstMs('2026-12-29T13:00:00') / 1000)],
    );
    await seedAttendanceRewardRecordsFromAudit(db, { date: '2026-12-29' });
    const u8Row = await db.get(
      'SELECT source_type FROM attendance_reward_records WHERE userid = ? AND work_date = ? AND check_time_ms = ?',
      ['u8', '2026-12-26', u8Check],
    );
    assert.equal(u8Row.source_type, 'APPROVE', '较新的局部审计不得让更早的 USER 盖住后续 APPROVE 修正');

    // ------------------------------------------------------------------
    // 场景 7：同一员工同一天两笔打卡，必须先恢复奖励再重开 max_per_day。
    // ------------------------------------------------------------------
    const u9PunchA = cstMs('2026-12-27T08:12:00');
    const u9PunchB = cstMs('2026-12-27T08:18:00');
    const u9Created = Math.floor(cstMs('2026-12-27T14:00:00') / 1000);
    await db.run(
      `INSERT INTO attendance_reward_records(
        userid, user_name_snapshot, work_date, check_time_ms, check_time_text,
        check_type, source_type, time_result, status, skip_reason, notify_status
      ) VALUES('u9', '员工九', '2026-12-27', ?, '2026-12-27 08:18', 'on_duty', 'USER', 'Normal', 'skipped', 'max_per_day', 'historical')`,
      [u9PunchB],
    );
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u9', '员工九', 'dept', ?, ?)`,
      [JSON.stringify({ userid: 'u9', workDate: '2026-12-27', checkTimeMs: u9PunchA, reason: 'department_not_allowed', sourceType: 'USER', timeResult: 'Normal', checkType: 'on_duty' }), u9Created],
    );
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_reward', 'system', 'u9', '员工九', 'reward', ?, ?)`,
      [JSON.stringify({ userid: 'u9', workDate: '2026-12-27', checkTimeMs: u9PunchB, amount: 5, reason: '打卡奖励', sourceType: 'USER', timeResult: 'Normal', checkType: 'on_duty' }), u9Created + 10],
    );
    await seedAttendanceRewardRecordsFromAudit(db, { date: '2026-12-27' });
    const u9B = await db.get(
      'SELECT status, skip_reason, notify_status FROM attendance_reward_records WHERE userid = ? AND work_date = ? AND check_time_ms = ?',
      ['u9', '2026-12-27', u9PunchB],
    );
    assert.equal(u9B.status, 'rewarded', '带奖励审计的 historical max_per_day 必须先提升为 rewarded，不能被另一笔打卡提前重开成 pending');
    assert.equal(u9B.skip_reason, null);

    // 场景 8：核验审计早于请求日前多天时，仍须恢复非空 sourceType
    const u10Check = cstMs('2026-12-26T08:24:00');
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u10', '员工十', 'approve', ?, ?)`,
      [JSON.stringify({ userid: 'u10', workDate: '2026-12-26', checkTimeMs: u10Check, reason: 'skipped_approve_source', sourceType: 'APPROVE', timeResult: 'Normal', checkType: 'on_duty' }), Math.floor(cstMs('2026-12-27T08:40:00') / 1000)],
    );
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u10', '员工十', 'partial', ?, ?)`,
      [JSON.stringify({ userid: 'u10', workDate: '2026-12-26', checkTimeMs: u10Check, reason: 'department_not_allowed', timeResult: 'Normal' }), Math.floor(cstMs('2026-12-29T15:00:00') / 1000)],
    );
    await seedAttendanceRewardRecordsFromAudit(db, { date: '2026-12-29' });
    const u10Row = await db.get(
      'SELECT source_type, skip_reason FROM attendance_reward_records WHERE userid = ? AND work_date = ? AND check_time_ms = ?',
      ['u10', '2026-12-26', u10Check],
    );
    assert.equal(u10Row.source_type, 'APPROVE', '请求日前多天的 APPROVE 核验不得因回看窗口被丢掉');

    // 场景 9：回填 12-26 清理 12-27 错日奖励前，必须先恢复 12-27 自己的奖励审计
    const u11Dec26 = cstMs('2026-12-26T08:19:00');
    const u11Dec27 = cstMs('2026-12-27T08:14:00');
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_reward', 'system', 'u11', '员工十一', 'cross', ?, ?)`,
      [JSON.stringify({ userid: 'u11', workDate: '2026-12-26', checkTimeMs: u11Dec26, amount: 5, reason: '打卡奖励', sourceType: 'USER' }), Math.floor(cstMs('2026-12-27T09:10:00') / 1000)],
    );
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_reward', 'system', 'u11', '员工十一', 'paid', ?, ?)`,
      [JSON.stringify({ userid: 'u11', workDate: '2026-12-27', checkTimeMs: u11Dec27, amount: 5, reason: '打卡奖励', sourceType: 'USER' }), Math.floor(cstMs('2026-12-27T09:20:00') / 1000)],
    );
    await db.run(
      `INSERT INTO attendance_reward_records(
        userid, user_name_snapshot, work_date, check_time_ms, status, reward_amount, notify_status
      ) VALUES('u11', '员工十一', '2026-12-27', ?, 'rewarded', 5, 'historical')`,
      [u11Dec26],
    );
    await db.run(
      `INSERT INTO attendance_reward_records(
        userid, user_name_snapshot, work_date, check_time_ms, status, skip_reason, notify_status
      ) VALUES('u11', '员工十一', '2026-12-27', ?, 'skipped', 'max_per_day', 'historical')`,
      [u11Dec27],
    );
    await seedAttendanceRewardRecordsFromAudit(db, { date: '2026-12-26' });
    const u11Paid = await db.get(
      'SELECT status, skip_reason FROM attendance_reward_records WHERE userid = ? AND work_date = ? AND check_time_ms = ?',
      ['u11', '2026-12-27', u11Dec27],
    );
    assert.equal(u11Paid.status, 'rewarded', '清理错日奖励前必须先按 12-27 奖励审计恢复已支付打卡，不能先清 historical 再重开');

    // 场景 10：actor_id 为空的旧核验审计仍须恢复 APPROVE
    const u13Check = cstMs('2026-12-26T08:26:00');
    await db.run('INSERT INTO users(userid, name, source) VALUES(?, ?, ?)', ['u13', '员工十三', 'dingtalk']);
    await db.run('INSERT INTO accounts(userid, balance) VALUES(?, 0)', ['u13']);
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', NULL, '员工十三', 'approve', ?, ?)`,
      [JSON.stringify({ userid: 'u13', workDate: '2026-12-26', checkTimeMs: u13Check, reason: 'skipped_approve_source', sourceType: 'APPROVE', timeResult: 'Normal', checkType: 'on_duty' }), Math.floor(cstMs('2026-12-27T08:40:00') / 1000)],
    );
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u13', '员工十三', 'partial', ?, ?)`,
      [JSON.stringify({ userid: 'u13', workDate: '2026-12-26', checkTimeMs: u13Check, reason: 'department_not_allowed', timeResult: 'Normal' }), Math.floor(cstMs('2026-12-29T15:10:00') / 1000)],
    );
    await seedAttendanceRewardRecordsFromAudit(db, { date: '2026-12-29' });
    const u13Row = await db.get(
      'SELECT source_type FROM attendance_reward_records WHERE userid = ? AND work_date = ? AND check_time_ms = ?',
      ['u13', '2026-12-26', u13Check],
    );
    assert.equal(u13Row.source_type, 'APPROVE', 'actor_id 为空的旧 APPROVE 核验不得被二次扫描漏掉');

    // 场景 11：historical max_per_day 之后若有 skipped_approve_source，名额空闲时不得重开成 pending
    const u14Check = cstMs('2026-12-26T08:12:00');
    await db.run('INSERT INTO users(userid, name, source) VALUES(?, ?, ?)', ['u14', '员工十四', 'dingtalk']);
    await db.run('INSERT INTO accounts(userid, balance) VALUES(?, 0)', ['u14']);
    await db.run(
      `INSERT INTO attendance_reward_records(
        userid, user_name_snapshot, work_date, check_time_ms, check_type, source_type, time_result,
        status, skip_reason, notify_status
      ) VALUES('u14', '员工十四', '2026-12-26', ?, 'on_duty', 'USER', 'Normal', 'skipped', 'max_per_day', 'historical')`,
      [u14Check],
    );
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u14', '员工十四', 'limit', ?, ?)`,
      [JSON.stringify({ userid: 'u14', workDate: '2026-12-26', checkTimeMs: u14Check, reason: 'max_per_day', sourceType: 'USER', timeResult: 'Normal', checkType: 'on_duty' }), Math.floor(cstMs('2026-12-26T09:00:00') / 1000)],
    );
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u14', '员工十四', 'approve', ?, ?)`,
      [JSON.stringify({ userid: 'u14', workDate: '2026-12-26', checkTimeMs: u14Check, reason: 'skipped_approve_source', sourceType: 'APPROVE', timeResult: 'Normal', checkType: 'on_duty' }), Math.floor(cstMs('2026-12-26T10:00:00') / 1000)],
    );
    await seedAttendanceRewardRecordsFromAudit(db, { date: '2026-12-26' });
    const u14Row = await db.get(
      'SELECT status, skip_reason, source_type FROM attendance_reward_records WHERE userid = ? AND work_date = ? AND check_time_ms = ?',
      ['u14', '2026-12-26', u14Check],
    );
    assert.equal(u14Row.status, 'skipped');
    assert.equal(u14Row.skip_reason, 'skipped_approve_source', '终态审批拒绝必须覆盖 historical max_per_day，不能在名额空闲时被重开');
    assert.equal(u14Row.source_type, 'APPROVE');

    const u19Check = cstMs('2026-12-26T08:27:00');
    await db.run('INSERT INTO users(userid, name, source) VALUES(?, ?, ?)', ['u19', '员工十九', 'dingtalk']);
    await db.run('INSERT INTO accounts(userid, balance) VALUES(?, 0)', ['u19']);
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u19', '员工十九', 'approve', ?, ?)`,
      [JSON.stringify({ userid: 'u19', workDate: '2026-12-26', checkTimeMs: String(u19Check), reason: 'skipped_approve_source', sourceType: 'APPROVE', timeResult: 'Normal', checkType: 'on_duty' }), Math.floor(cstMs('2026-12-27T08:40:00') / 1000)],
    );
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u19', '员工十九', 'partial', ?, ?)`,
      [JSON.stringify({ userid: 'u19', workDate: '2026-12-26', checkTimeMs: u19Check, reason: 'department_not_allowed', timeResult: 'Normal' }), Math.floor(cstMs('2026-12-29T15:20:00') / 1000)],
    );
    await seedAttendanceRewardRecordsFromAudit(db, { date: '2026-12-29' });
    const u19Row = await db.get(
      'SELECT source_type FROM attendance_reward_records WHERE userid = ? AND work_date = ? AND check_time_ms = ?',
      ['u19', '2026-12-26', u19Check],
    );
    assert.equal(u19Row.source_type, 'APPROVE', '字符串形式的 checkTimeMs 核验审计不得被二次扫描漏掉');
  } finally {
    globalThis.fetch = origFetch;
    await db.close();
  }
});

test('已有支付审计的 historical 行在在线重判时必须恢复为 rewarded，不能清掉 historical 后再次发奖', async () => {
  const db = await createRealSqlAttendanceDb();
  try {
    const settings = {
      enabled: true,
      testMode: false,
      onlyCheckin: true,
      workStartTime: '08:30',
      lateGraceMinutes: 0,
      maxPerDay: 1,
      rewardMin: 5,
      rewardMax: 5,
      reason: '打卡奖励',
      departmentMode: 'selected',
      departmentIds: ['dept_allow'],
    };
    await db.run('INSERT INTO system_settings(key, value) VALUES(?, ?)', ['attendance_reward_settings', JSON.stringify(settings)]);
    await db.run('INSERT INTO users(userid, name, source) VALUES(?, ?, ?)', ['u15', '员工十五', 'dingtalk']);
    await db.run('INSERT INTO accounts(userid, balance) VALUES(?, 0)', ['u15']);
    const checkTimeMs = cstMs('2026-12-26T08:18:00');
    await db.run(
      `INSERT INTO attendance_reward_records(
        userid, user_name_snapshot, work_date, check_time_ms, check_type, source_type, time_result,
        status, skip_reason, notify_status
      ) VALUES('u15', '员工十五', '2026-12-26', ?, 'on_duty', 'USER', 'Normal', 'skipped', 'department_not_allowed', 'historical')`,
      [checkTimeMs],
    );
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_reward', 'system', NULL, '员工十五', 'paid', ?, ?)`,
      [JSON.stringify({ userid: 'u15', workDate: '2026-12-26', checkTimeMs, amount: 5, reason: '打卡奖励', sourceType: 'USER' }), Math.floor(cstMs('2026-12-26T09:00:00') / 1000)],
    );
    await handleAttendanceRecord(
      db,
      {},
      settings,
      { userId: 'u15', userCheckTime: checkTimeMs, checkType: 'OnDuty', sourceType: 'USER', timeResult: 'Normal' },
      { eventSource: 'reconcile', notifyOnReward: false },
    );
    const restored = await db.get(
      'SELECT status, notify_status FROM attendance_reward_records WHERE userid = ? AND work_date = ? AND check_time_ms = ?',
      ['u15', '2026-12-26', checkTimeMs],
    );
    assert.equal(restored.status, 'rewarded', '在线重判前必须识别尚未回填的支付审计并恢复 rewarded');
    assert.notEqual(restored.notify_status, 'historical');
    const openSettings = { ...settings, departmentMode: 'all', departmentIds: [] };
    await handleAttendanceRecord(
      db,
      {},
      openSettings,
      { userId: 'u15', userCheckTime: checkTimeMs, checkType: 'OnDuty', timeResult: 'Normal' },
      { eventSource: 'reconcile', notifyOnReward: false },
    );
    const balance = await db.get('SELECT balance FROM accounts WHERE userid = ?', ['u15']);
    assert.equal(Number(balance.balance), 0, '已恢复的支付记录不得因部门放开再次发币');
  } finally {
    await db.close();
  }
});

test('回填扫描之后、落盘之前若在线核验已写入 APPROVE，过期 USER 候选不得回退来源', async () => {
  const db = await createRealSqlAttendanceDb();
  const origFetch = globalThis.fetch;
  try {
    const blockedSettings = {
      enabled: true,
      testMode: false,
      onlyCheckin: true,
      workStartTime: '08:30',
      lateGraceMinutes: 0,
      maxPerDay: 1,
      rewardMin: 5,
      rewardMax: 5,
      reason: '打卡奖励',
      departmentMode: 'selected',
      departmentIds: ['dept_allow'],
    };
    const openSettings = { ...blockedSettings, departmentMode: 'all', departmentIds: [] };
    await db.run(
      'INSERT INTO system_settings(key, value) VALUES(?, ?)',
      ['attendance_reward_settings', JSON.stringify(blockedSettings)],
    );
    await db.run('INSERT INTO users(userid, name, source) VALUES(?, ?, ?)', ['u12', '员工十二', 'dingtalk']);
    await db.run('INSERT INTO accounts(userid, balance) VALUES(?, 0)', ['u12']);
    const checkTimeMs = cstMs('2026-12-26T08:18:00');
    await db.run(
      `INSERT INTO attendance_reward_records(
        userid, user_name_snapshot, work_date, check_time_ms, check_time_text,
        check_type, source_type, time_result, event_source, status, skip_reason, notify_status
      ) VALUES(?, '员工十二', '2026-12-26', ?, '2026-12-26 08:18', 'on_duty', 'USER', 'Normal', 'audit_seed', 'skipped', 'department_not_allowed', 'historical')`,
      ['u12', checkTimeMs],
    );
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u12', '员工十二', 'stale', ?, ?)`,
      [
        JSON.stringify({
          userid: 'u12',
          workDate: '2026-12-26',
          checkTimeMs,
          reason: 'department_not_allowed',
          sourceType: 'USER',
          timeResult: 'Normal',
          checkType: 'on_duty',
        }),
        Math.floor(cstMs('2026-12-26T12:00:00') / 1000),
      ],
    );

    const origTransaction = db.transaction.bind(db);
    let interleaved = false;
    db.transaction = async (fn) => {
      if (!interleaved) {
        interleaved = true;
        await handleAttendanceRecord(
          db,
          {},
          blockedSettings,
          {
            userId: 'u12',
            userCheckTime: checkTimeMs,
            checkType: 'OnDuty',
            sourceType: 'APPROVE',
            timeResult: 'Normal',
          },
          { eventSource: 'reconcile', notifyOnReward: false },
        );
      }
      return origTransaction(fn);
    };

    await seedAttendanceRewardRecordsFromAudit(db, { date: '2026-12-26' });
    assert.equal(interleaved, true, '必须在审计扫描完成后、回填落盘前插入在线核验');
    const afterBackfill = await db.get(
      'SELECT source_type, skip_reason, notify_status, status FROM attendance_reward_records WHERE userid = ? AND work_date = ? AND check_time_ms = ?',
      ['u12', '2026-12-26', checkTimeMs],
    );
    assert.equal(afterBackfill.source_type, 'APPROVE', '在线核验写入的 APPROVE 不得被扫描阶段的过期 USER 候选覆盖');
    assert.notEqual(afterBackfill.notify_status, 'historical');

    await db.run(
      'UPDATE system_settings SET value = ? WHERE key = ?',
      [JSON.stringify(openSettings), 'attendance_reward_settings'],
    );
    const replay = await handleAttendanceRecord(
      db,
      {},
      openSettings,
      {
        userId: 'u12',
        userCheckTime: checkTimeMs,
        checkType: 'OnDuty',
        timeResult: 'Normal',
      },
      { eventSource: 'reconcile', notifyOnReward: false },
    );
    const afterReplay = await db.get(
      'SELECT status, skip_reason, source_type FROM attendance_reward_records WHERE userid = ? AND work_date = ? AND check_time_ms = ?',
      ['u12', '2026-12-26', checkTimeMs],
    );
    const balance = await db.get('SELECT balance FROM accounts WHERE userid = ?', ['u12']);
    assert.equal(replay.reason || afterReplay.skip_reason, 'skipped_approve_source');
    assert.equal(afterReplay.status, 'skipped');
    assert.equal(afterReplay.source_type, 'APPROVE');
    assert.equal(Number(balance.balance), 0, '保留 APPROVE 后，部门放开的无来源重放不得发币');
  } finally {
    globalThis.fetch = origFetch;
    await db.close();
  }
});

test('记录缺失时的延迟重放若已有支付审计，不得再次发币', async () => {
  const db = await createRealSqlAttendanceDb();
  try {
    const settings = {
      enabled: true, testMode: false, onlyCheckin: true, workStartTime: '08:30', lateGraceMinutes: 0,
      maxPerDay: 1, rewardMin: 5, rewardMax: 5, reason: '打卡奖励', departmentMode: 'all',
    };
    await db.run('INSERT INTO system_settings(key, value) VALUES(?, ?)', ['attendance_reward_settings', JSON.stringify(settings)]);
    await db.run('INSERT INTO users(userid, name, source) VALUES(?, ?, ?)', ['u16', '员工十六', 'dingtalk']);
    await db.run('INSERT INTO accounts(userid, balance) VALUES(?, 0)', ['u16']);
    const checkTimeMs = cstMs('2026-12-26T08:18:00');
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_reward', 'system', 'u16', '员工十六', 'paid', ?, ?)`,
      [JSON.stringify({ userid: 'u16', workDate: '2026-12-26', checkTimeMs: String(checkTimeMs), amount: 5, reason: '打卡奖励', sourceType: 'USER' }), Math.floor(cstMs('2026-12-26T09:00:00') / 1000)],
    );
    await handleAttendanceRecord(
      db, {}, settings,
      { userId: 'u16', userCheckTime: checkTimeMs, checkType: 'OnDuty', sourceType: 'USER', timeResult: 'Normal' },
      { eventSource: 'reconcile', notifyOnReward: false },
    );
    const row = await db.get(
      'SELECT status FROM attendance_reward_records WHERE userid = ? AND work_date = ? AND check_time_ms = ?',
      ['u16', '2026-12-26', checkTimeMs],
    );
    const balance = await db.get('SELECT balance FROM accounts WHERE userid = ?', ['u16']);
    assert.equal(row.status, 'rewarded');
    assert.equal(Number(balance.balance), 0, '已有支付审计时，记录缺失的重放只能恢复 rewarded，不能再次入账');
  } finally {
    await db.close();
  }
});

test('无来源重放须吸收尚未回填的 APPROVE 核验，部门放开后不得发币', async () => {
  const db = await createRealSqlAttendanceDb();
  try {
    const blocked = {
      enabled: true, testMode: false, onlyCheckin: true, workStartTime: '08:30', lateGraceMinutes: 0,
      maxPerDay: 1, rewardMin: 5, rewardMax: 5, reason: '打卡奖励', departmentMode: 'selected', departmentIds: ['dept_allow'],
    };
    await db.run('INSERT INTO system_settings(key, value) VALUES(?, ?)', ['attendance_reward_settings', JSON.stringify(blocked)]);
    await db.run('INSERT INTO users(userid, name, source) VALUES(?, ?, ?)', ['u17', '员工十七', 'dingtalk']);
    await db.run('INSERT INTO accounts(userid, balance) VALUES(?, 0)', ['u17']);
    const checkTimeMs = cstMs('2026-12-26T08:18:00');
    await db.run(
      `INSERT INTO attendance_reward_records(
        userid, user_name_snapshot, work_date, check_time_ms, check_type, source_type, time_result, status, skip_reason, notify_status
      ) VALUES('u17', '员工十七', '2026-12-26', ?, 'on_duty', 'USER', 'Normal', 'skipped', 'department_not_allowed', 'historical')`,
      [checkTimeMs],
    );
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u17', '员工十七', 'approve', ?, ?)`,
      [JSON.stringify({ userid: 'u17', workDate: '2026-12-26', checkTimeMs: ` ${checkTimeMs} `, reason: 'skipped_approve_source', sourceType: 'APPROVE' }), Math.floor(cstMs('2026-12-27T08:00:00') / 1000)],
    );
    await handleAttendanceRecord(
      db, {}, blocked,
      { userId: 'u17', userCheckTime: checkTimeMs, checkType: 'OnDuty', timeResult: 'Normal' },
      { eventSource: 'reconcile', notifyOnReward: false },
    );
    const merged = await db.get(
      'SELECT source_type, notify_status FROM attendance_reward_records WHERE userid = ? AND check_time_ms = ?',
      ['u17', checkTimeMs],
    );
    assert.equal(merged.source_type, 'APPROVE');
    const open = { ...blocked, departmentMode: 'all', departmentIds: [] };
    await handleAttendanceRecord(
      db, {}, open,
      { userId: 'u17', userCheckTime: checkTimeMs, checkType: 'OnDuty', timeResult: 'Normal' },
      { eventSource: 'reconcile', notifyOnReward: false },
    );
    const balance = await db.get('SELECT balance FROM accounts WHERE userid = ?', ['u17']);
    assert.equal(Number(balance.balance), 0);
  } finally {
    await db.close();
  }
});

test('historical max_per_day 须吸收后续 APPROVE 元数据，名额空闲重开后仍不得发币', async () => {
  const db = await createRealSqlAttendanceDb();
  try {
    const settings = {
      enabled: true, testMode: false, onlyCheckin: true, workStartTime: '08:30', lateGraceMinutes: 0,
      maxPerDay: 1, rewardMin: 5, rewardMax: 5, reason: '打卡奖励', departmentMode: 'all',
    };
    await db.run('INSERT INTO system_settings(key, value) VALUES(?, ?)', ['attendance_reward_settings', JSON.stringify(settings)]);
    await db.run('INSERT INTO users(userid, name, source) VALUES(?, ?, ?)', ['u18', '员工十八', 'dingtalk']);
    await db.run('INSERT INTO accounts(userid, balance) VALUES(?, 0)', ['u18']);
    const checkTimeMs = cstMs('2026-12-26T08:18:00');
    await db.run(
      `INSERT INTO attendance_reward_records(
        userid, user_name_snapshot, work_date, check_time_ms, check_type, source_type, time_result, status, skip_reason, notify_status
      ) VALUES('u18', '员工十八', '2026-12-26', ?, 'on_duty', 'USER', 'Normal', 'skipped', 'max_per_day', 'historical')`,
      [checkTimeMs],
    );
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u18', '员工十八', 'limit', ?, ?)`,
      [JSON.stringify({ userid: 'u18', workDate: '2026-12-26', checkTimeMs, reason: 'max_per_day', sourceType: 'USER' }), Math.floor(cstMs('2026-12-26T09:00:00') / 1000)],
    );
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u18', '员工十八', 'dept', ?, ?)`,
      [JSON.stringify({ userid: 'u18', workDate: '2026-12-26', checkTimeMs, reason: 'department_not_allowed', sourceType: 'APPROVE' }), Math.floor(cstMs('2026-12-26T10:00:00') / 1000)],
    );
    await seedAttendanceRewardRecordsFromAudit(db, { date: '2026-12-26' });
    const row = await db.get(
      'SELECT status, skip_reason, source_type FROM attendance_reward_records WHERE userid = ? AND check_time_ms = ?',
      ['u18', checkTimeMs],
    );
    assert.equal(row.source_type, 'APPROVE', '重开前必须把后续 APPROVE 写回 historical max_per_day 行');
    await handleAttendanceRecord(
      db, {}, settings,
      { userId: 'u18', userCheckTime: checkTimeMs, checkType: 'OnDuty', timeResult: 'Normal' },
      { eventSource: 'reconcile', notifyOnReward: false },
    );
    const balance = await db.get('SELECT balance FROM accounts WHERE userid = ?', ['u18']);
    assert.equal(Number(balance.balance), 0, '吸收 APPROVE 后，即使每日上限行被重开也不得发币');
  } finally {
    await db.close();
  }
});

test('部分核验审计不得冲掉更早的 APPROVE 来源', async () => {
  const db = await createRealSqlAttendanceDb();
  try {
    const settings = {
      enabled: true, testMode: false, onlyCheckin: true, workStartTime: '08:30', lateGraceMinutes: 0,
      maxPerDay: 1, rewardMin: 5, rewardMax: 5, reason: '打卡奖励', departmentMode: 'all',
    };
    await db.run('INSERT INTO system_settings(key, value) VALUES(?, ?)', ['attendance_reward_settings', JSON.stringify(settings)]);
    await db.run('INSERT INTO users(userid, name, source) VALUES(?, ?, ?)', ['u20', '员工二十', 'dingtalk']);
    await db.run('INSERT INTO accounts(userid, balance) VALUES(?, 0)', ['u20']);
    const checkTimeMs = cstMs('2026-12-26T08:18:00');
    await db.run(
      `INSERT INTO attendance_reward_records(
        userid, user_name_snapshot, work_date, check_time_ms, check_type, source_type, time_result, status, skip_reason, notify_status
      ) VALUES('u20', '员工二十', '2026-12-26', ?, 'on_duty', 'USER', 'Normal', 'skipped', 'department_not_allowed', 'historical')`,
      [checkTimeMs],
    );
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u20', '员工二十', 'approve', ?, ?)`,
      [JSON.stringify({ userid: 'u20', workDate: '2026-12-26', checkTimeMs, reason: 'skipped_approve_source', sourceType: 'APPROVE' }), Math.floor(cstMs('2026-12-27T08:00:00') / 1000)],
    );
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u20', '员工二十', 'partial', ?, ?)`,
      [JSON.stringify({ userid: 'u20', workDate: '2026-12-26', checkTimeMs, reason: 'department_not_allowed', timeResult: 'Normal' }), Math.floor(cstMs('2026-12-28T08:00:00') / 1000)],
    );
    await handleAttendanceRecord(
      db, {}, settings,
      { userId: 'u20', userCheckTime: checkTimeMs, checkType: 'OnDuty', timeResult: 'Normal' },
      { eventSource: 'reconcile', notifyOnReward: false },
    );
    const row = await db.get(
      'SELECT source_type, status FROM attendance_reward_records WHERE userid = ? AND check_time_ms = ?',
      ['u20', checkTimeMs],
    );
    const balance = await db.get('SELECT balance FROM accounts WHERE userid = ?', ['u20']);
    assert.equal(row.source_type, 'APPROVE');
    assert.equal(Number(balance.balance), 0, '后续只有 timeResult 的审计不得让无来源重放按 USER 发币');
  } finally {
    await db.close();
  }
});

test('来源未变时仍须吸收后续 NotSigned 核验', async () => {
  const db = await createRealSqlAttendanceDb();
  try {
    const settings = {
      enabled: true, testMode: false, onlyCheckin: true, workStartTime: '08:30', lateGraceMinutes: 0,
      maxPerDay: 1, rewardMin: 5, rewardMax: 5, reason: '打卡奖励', departmentMode: 'all',
    };
    await db.run('INSERT INTO system_settings(key, value) VALUES(?, ?)', ['attendance_reward_settings', JSON.stringify(settings)]);
    await db.run('INSERT INTO users(userid, name, source) VALUES(?, ?, ?)', ['u21', '员工二十一', 'dingtalk']);
    await db.run('INSERT INTO accounts(userid, balance) VALUES(?, 0)', ['u21']);
    const checkTimeMs = cstMs('2026-12-26T08:18:00');
    await db.run(
      `INSERT INTO attendance_reward_records(
        userid, user_name_snapshot, work_date, check_time_ms, check_type, source_type, time_result, status, skip_reason, notify_status
      ) VALUES('u21', '员工二十一', '2026-12-26', ?, 'on_duty', 'USER', 'Normal', 'skipped', 'department_not_allowed', 'historical')`,
      [checkTimeMs],
    );
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u21', '员工二十一', 'not-signed', ?, ?)`,
      [JSON.stringify({ userid: 'u21', workDate: '2026-12-26', checkTimeMs, reason: 'skipped_not_signed', sourceType: 'USER', timeResult: 'NotSigned', checkType: 'on_duty' }), Math.floor(cstMs('2026-12-27T08:00:00') / 1000)],
    );
    await handleAttendanceRecord(
      db, {}, settings,
      { userId: 'u21', userCheckTime: checkTimeMs, checkType: 'OnDuty' },
      { eventSource: 'reconcile', notifyOnReward: false },
    );
    const row = await db.get(
      'SELECT time_result, status, skip_reason FROM attendance_reward_records WHERE userid = ? AND check_time_ms = ?',
      ['u21', checkTimeMs],
    );
    const balance = await db.get('SELECT balance FROM accounts WHERE userid = ?', ['u21']);
    assert.equal(row.time_result, 'NotSigned');
    assert.equal(Number(balance.balance), 0, '来源仍为 USER 时，后续 NotSigned 也必须阻止发币');
  } finally {
    await db.close();
  }
});

test('较旧审计不得覆盖在线行上更新的 APPROVE', async () => {
  const db = await createRealSqlAttendanceDb();
  try {
    const settings = {
      enabled: true, testMode: false, onlyCheckin: true, workStartTime: '08:30', lateGraceMinutes: 0,
      maxPerDay: 1, rewardMin: 5, rewardMax: 5, reason: '打卡奖励', departmentMode: 'all',
    };
    await db.run('INSERT INTO system_settings(key, value) VALUES(?, ?)', ['attendance_reward_settings', JSON.stringify(settings)]);
    await db.run('INSERT INTO users(userid, name, source) VALUES(?, ?, ?)', ['u22', '员工二十二', 'dingtalk']);
    await db.run('INSERT INTO accounts(userid, balance) VALUES(?, 0)', ['u22']);
    const checkTimeMs = cstMs('2026-12-26T08:18:00');
    const rowUpdatedAt = Math.floor(cstMs('2026-12-28T12:00:00') / 1000);
    await db.run(
      `INSERT INTO attendance_reward_records(
        userid, user_name_snapshot, work_date, check_time_ms, check_type, source_type, time_result, status, skip_reason, notify_status, updated_at
      ) VALUES('u22', '员工二十二', '2026-12-26', ?, 'on_duty', 'APPROVE', 'Normal', 'skipped', 'department_not_allowed', NULL, ?)`,
      [checkTimeMs, rowUpdatedAt],
    );
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u22', '员工二十二', 'user', ?, ?)`,
      [JSON.stringify({ userid: 'u22', workDate: '2026-12-26', checkTimeMs, reason: 'department_not_allowed', sourceType: 'USER', timeResult: 'Normal', checkType: 'on_duty' }), Math.floor(cstMs('2026-12-27T08:00:00') / 1000)],
    );
    await handleAttendanceRecord(
      db, {}, settings,
      { userId: 'u22', userCheckTime: checkTimeMs, checkType: 'OnDuty', timeResult: 'Normal' },
      { eventSource: 'reconcile', notifyOnReward: false },
    );
    const row = await db.get(
      'SELECT source_type, status, skip_reason FROM attendance_reward_records WHERE userid = ? AND check_time_ms = ?',
      ['u22', checkTimeMs],
    );
    const balance = await db.get('SELECT balance FROM accounts WHERE userid = ?', ['u22']);
    assert.equal(row.source_type, 'APPROVE');
    assert.equal(row.skip_reason, 'skipped_approve_source');
    assert.equal(Number(balance.balance), 0, '较旧的 USER 审计不得把在线 APPROVE 覆盖回去');
  } finally {
    await db.close();
  }
});

test('另一笔尚未回填的支付审计必须占用每日名额', async () => {
  const db = await createRealSqlAttendanceDb();
  try {
    const settings = {
      enabled: true, testMode: false, onlyCheckin: true, workStartTime: '08:30', lateGraceMinutes: 0,
      maxPerDay: 1, rewardMin: 5, rewardMax: 5, reason: '打卡奖励', departmentMode: 'all',
    };
    await db.run('INSERT INTO system_settings(key, value) VALUES(?, ?)', ['attendance_reward_settings', JSON.stringify(settings)]);
    await db.run('INSERT INTO users(userid, name, source) VALUES(?, ?, ?)', ['u23', '员工二十三', 'dingtalk']);
    await db.run('INSERT INTO accounts(userid, balance) VALUES(?, 0)', ['u23']);
    const paidPunch = cstMs('2026-12-26T08:10:00');
    const livePunch = cstMs('2026-12-26T08:20:00');
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_reward', 'system', 'u23', '员工二十三', 'paid', ?, ?)`,
      [JSON.stringify({ userid: 'u23', workDate: '2026-12-26', checkTimeMs: paidPunch, amount: 5, reason: '打卡奖励', sourceType: 'USER', timeResult: 'Normal', checkType: 'on_duty' }), Math.floor(cstMs('2026-12-26T09:00:00') / 1000)],
    );
    const result = await handleAttendanceRecord(
      db, {}, settings,
      { userId: 'u23', userCheckTime: livePunch, checkType: 'OnDuty', sourceType: 'USER', timeResult: 'Normal' },
      { eventSource: 'stream', notifyOnReward: false },
    );
    const live = await db.get(
      'SELECT status, skip_reason FROM attendance_reward_records WHERE userid = ? AND check_time_ms = ?',
      ['u23', livePunch],
    );
    const balance = await db.get('SELECT balance FROM accounts WHERE userid = ?', ['u23']);
    assert.equal(result.reason, 'max_per_day');
    assert.equal(live.skip_reason, 'max_per_day');
    assert.equal(Number(balance.balance), 0, '未回填的支付审计必须阻止同一天再次发币');
  } finally {
    await db.close();
  }
});

test('省略 checkType 的重放须吸收审计中的 off_duty', async () => {
  const db = await createRealSqlAttendanceDb();
  try {
    const settings = {
      enabled: true, testMode: false, onlyCheckin: true, workStartTime: '08:30', lateGraceMinutes: 0,
      maxPerDay: 1, rewardMin: 5, rewardMax: 5, reason: '打卡奖励', departmentMode: 'all',
    };
    await db.run('INSERT INTO system_settings(key, value) VALUES(?, ?)', ['attendance_reward_settings', JSON.stringify(settings)]);
    await db.run('INSERT INTO users(userid, name, source) VALUES(?, ?, ?)', ['u24', '员工二十四', 'dingtalk']);
    await db.run('INSERT INTO accounts(userid, balance) VALUES(?, 0)', ['u24']);
    const checkTimeMs = cstMs('2026-12-26T08:18:00');
    await db.run(
      `INSERT INTO attendance_reward_records(
        userid, user_name_snapshot, work_date, check_time_ms, check_type, source_type, time_result, status, skip_reason, notify_status
      ) VALUES('u24', '员工二十四', '2026-12-26', ?, 'on_duty', 'USER', 'Normal', 'skipped', 'department_not_allowed', 'historical')`,
      [checkTimeMs],
    );
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u24', '员工二十四', 'off-duty', ?, ?)`,
      [JSON.stringify({ userid: 'u24', workDate: '2026-12-26', checkTimeMs, reason: 'skipped_not_onduty', sourceType: 'USER', timeResult: 'Normal', checkType: 'off_duty' }), Math.floor(cstMs('2026-12-27T08:00:00') / 1000)],
    );
    await handleAttendanceRecord(
      db, {}, settings,
      { userId: 'u24', userCheckTime: checkTimeMs, sourceType: 'USER', timeResult: 'Normal' },
      { eventSource: 'reconcile', notifyOnReward: false },
    );
    const row = await db.get(
      'SELECT check_type, status FROM attendance_reward_records WHERE userid = ? AND check_time_ms = ?',
      ['u24', checkTimeMs],
    );
    const balance = await db.get('SELECT balance FROM accounts WHERE userid = ?', ['u24']);
    assert.equal(row.check_type, 'off_duty');
    assert.equal(Number(balance.balance), 0, '推断出的 on_duty 不得挡住审计里的 off_duty 修正');
  } finally {
    await db.close();
  }
});

test('重开在线 max_per_day 前须吸收更新的 APPROVE', async () => {
  const db = await createRealSqlAttendanceDb();
  try {
    const settings = {
      enabled: true, testMode: false, onlyCheckin: true, workStartTime: '08:30', lateGraceMinutes: 0,
      maxPerDay: 1, rewardMin: 5, rewardMax: 5, reason: '打卡奖励', departmentMode: 'all',
    };
    await db.run('INSERT INTO system_settings(key, value) VALUES(?, ?)', ['attendance_reward_settings', JSON.stringify(settings)]);
    await db.run('INSERT INTO users(userid, name, source) VALUES(?, ?, ?)', ['u25', '员工二十五', 'dingtalk']);
    await db.run('INSERT INTO accounts(userid, balance) VALUES(?, 0)', ['u25']);
    const checkTimeMs = cstMs('2026-12-26T08:18:00');
    const rowUpdatedAt = Math.floor(cstMs('2026-12-26T09:00:00') / 1000);
    await db.run(
      `INSERT INTO attendance_reward_records(
        userid, user_name_snapshot, work_date, check_time_ms, check_type, source_type, time_result, status, skip_reason, notify_status, updated_at
      ) VALUES('u25', '员工二十五', '2026-12-26', ?, 'on_duty', 'USER', 'Normal', 'skipped', 'max_per_day', NULL, ?)`,
      [checkTimeMs, rowUpdatedAt],
    );
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u25', '员工二十五', 'limit', ?, ?)`,
      [JSON.stringify({ userid: 'u25', workDate: '2026-12-26', checkTimeMs, reason: 'max_per_day', sourceType: 'USER', timeResult: 'Normal', checkType: 'on_duty' }), rowUpdatedAt],
    );
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u25', '员工二十五', 'approve', ?, ?)`,
      [JSON.stringify({ userid: 'u25', workDate: '2026-12-26', checkTimeMs, reason: 'department_not_allowed', sourceType: 'APPROVE', timeResult: 'Normal', checkType: 'on_duty' }), Math.floor(cstMs('2026-12-26T10:00:00') / 1000)],
    );
    await seedAttendanceRewardRecordsFromAudit(db, { date: '2026-12-26' });
    const reopened = await db.get(
      'SELECT source_type, status, skip_reason FROM attendance_reward_records WHERE userid = ? AND check_time_ms = ?',
      ['u25', checkTimeMs],
    );
    assert.equal(reopened.source_type, 'APPROVE', '重开在线每日上限前必须写入更新的 APPROVE');
    await handleAttendanceRecord(
      db, {}, settings,
      { userId: 'u25', userCheckTime: checkTimeMs, checkType: 'OnDuty', timeResult: 'Normal' },
      { eventSource: 'reconcile', notifyOnReward: false },
    );
    const balance = await db.get('SELECT balance FROM accounts WHERE userid = ?', ['u25']);
    assert.equal(Number(balance.balance), 0, '重开后的无来源重放不得按旧 USER 发币');
  } finally {
    await db.close();
  }
});

test('错日 rewarded 副本在正确日期尚未恢复奖励前不得删除', async () => {
  const db = await createRealSqlAttendanceDb();
  try {
    const settings = {
      enabled: true, testMode: false, onlyCheckin: true, workStartTime: '08:30', lateGraceMinutes: 0,
      maxPerDay: 1, rewardMin: 5, rewardMax: 5, reason: '打卡奖励', departmentMode: 'all',
    };
    await db.run('INSERT INTO system_settings(key, value) VALUES(?, ?)', ['attendance_reward_settings', JSON.stringify(settings)]);
    await db.run('INSERT INTO users(userid, name, source) VALUES(?, ?, ?)', ['u26', '员工二十六', 'dingtalk']);
    await db.run('INSERT INTO accounts(userid, balance) VALUES(?, 0)', ['u26']);
    const paidPunch = cstMs('2026-12-26T08:18:00');
    await db.run(
      `INSERT INTO attendance_reward_records(
        userid, user_name_snapshot, work_date, check_time_ms, check_type, source_type, time_result, status, skip_reason, notify_status
      ) VALUES('u26', '员工二十六', '2026-12-26', ?, 'on_duty', 'USER', 'Normal', 'skipped', 'department_not_allowed', 'historical')`,
      [paidPunch],
    );
    await db.run(
      `INSERT INTO attendance_reward_records(
        userid, user_name_snapshot, work_date, check_time_ms, check_type, source_type, time_result, status, skip_reason, reward_amount, notify_status
      ) VALUES('u26', '员工二十六', '2026-12-27', ?, 'on_duty', 'USER', 'Normal', 'rewarded', NULL, 5, 'historical')`,
      [paidPunch],
    );
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u26', '员工二十六', 'skip', ?, ?)`,
      [JSON.stringify({ userid: 'u26', workDate: '2026-12-26', checkTimeMs: paidPunch, reason: 'department_not_allowed', sourceType: 'USER', timeResult: 'Normal', checkType: 'on_duty' }), Math.floor(cstMs('2026-12-27T09:00:00') / 1000)],
    );
    await seedAttendanceRewardRecordsFromAudit(db, { date: '2026-12-26' });
    const misdated = await db.get(
      'SELECT status FROM attendance_reward_records WHERE userid = ? AND work_date = ? AND check_time_ms = ?',
      ['u26', '2026-12-27', paidPunch],
    );
    assert.equal(misdated?.status, 'rewarded', '正确日期尚未恢复 rewarded 时，不得删除错日已支付副本');
    const otherPunch = cstMs('2026-12-26T08:24:00');
    const other = await handleAttendanceRecord(
      db, {}, settings,
      { userId: 'u26', userCheckTime: otherPunch, checkType: 'OnDuty', sourceType: 'USER', timeResult: 'Normal' },
      { eventSource: 'stream', notifyOnReward: false },
    );
    assert.equal(other.reason, 'max_per_day', '错日 rewarded 必须占用其打卡所属工作日的名额');
    await seedAttendanceRewardRecordsFromAudit(db, { date: '2026-12-26' });
    const otherAfterBackfill = await db.get(
      'SELECT status, skip_reason FROM attendance_reward_records WHERE userid = ? AND check_time_ms = ?',
      ['u26', otherPunch],
    );
    assert.equal(otherAfterBackfill?.status, 'skipped');
    assert.equal(otherAfterBackfill?.skip_reason, 'max_per_day', '原支付尚未恢复前，回填不得重开仍被错日支付占额的打卡');
    await handleAttendanceRecord(
      db, {}, settings,
      { userId: 'u26', userCheckTime: paidPunch, checkType: 'OnDuty', sourceType: 'USER', timeResult: 'Normal' },
      { eventSource: 'reconcile', notifyOnReward: false },
    );
    const balance = await db.get('SELECT balance FROM accounts WHERE userid = ?', ['u26']);
    assert.equal(Number(balance.balance), 0, '其他工作日已 rewarded 的同一打卡不得再次发币');
  } finally {
    await db.close();
  }
});

test('缺失记录的重放须用审计 off_duty 覆盖刚插入的推断类型', async () => {
  const db = await createRealSqlAttendanceDb();
  try {
    const settings = {
      enabled: true, testMode: false, onlyCheckin: true, workStartTime: '08:30', lateGraceMinutes: 0,
      maxPerDay: 1, rewardMin: 5, rewardMax: 5, reason: '打卡奖励', departmentMode: 'all',
    };
    await db.run('INSERT INTO system_settings(key, value) VALUES(?, ?)', ['attendance_reward_settings', JSON.stringify(settings)]);
    await db.run('INSERT INTO users(userid, name, source) VALUES(?, ?, ?)', ['u29', '员工二十九', 'dingtalk']);
    await db.run('INSERT INTO accounts(userid, balance) VALUES(?, 0)', ['u29']);
    const checkTimeMs = cstMs('2026-12-26T08:18:00');
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u29', '员工二十九', 'off-duty', ?, ?)`,
      [JSON.stringify({ userid: 'u29', workDate: '2026-12-26', checkTimeMs, reason: 'skipped_not_onduty', sourceType: 'USER', timeResult: 'Normal', checkType: 'off_duty' }), Math.floor(cstMs('2026-12-26T09:00:00') / 1000)],
    );
    await handleAttendanceRecord(
      db, {}, settings,
      { userId: 'u29', userCheckTime: checkTimeMs, sourceType: 'USER', timeResult: 'Normal' },
      { eventSource: 'stream', notifyOnReward: false },
    );
    const row = await db.get(
      'SELECT check_type, status FROM attendance_reward_records WHERE userid = ? AND check_time_ms = ?',
      ['u29', checkTimeMs],
    );
    const balance = await db.get('SELECT balance FROM accounts WHERE userid = ?', ['u29']);
    assert.equal(row.check_type, 'off_duty');
    assert.equal(Number(balance.balance), 0, '新插入行不得因插入时间更新而忽略审计中的 off_duty');
  } finally {
    await db.close();
  }
});

test('仅有冒号前空白 workDate 的跨天审计仍须被回填发现', async () => {
  const db = await createRealSqlAttendanceDb();
  try {
    const checkTimeMs = cstMs('2026-12-26T08:18:00');
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u30', '员工三十', 'approve', ?, ?)`,
      [`{"userid":"u30","workDate" : "2026-12-26","checkTimeMs":${checkTimeMs},"reason":"skipped_approve_source","sourceType":"APPROVE","timeResult":"Normal","checkType":"on_duty"}`, Math.floor(cstMs('2026-12-27T09:00:00') / 1000)],
    );
    await seedAttendanceRewardRecordsFromAudit(db, { date: '2026-12-26' });
    const row = await db.get(
      'SELECT work_date, source_type, status FROM attendance_reward_records WHERE userid = ? AND check_time_ms = ?',
      ['u30', checkTimeMs],
    );
    assert.equal(row?.work_date, '2026-12-26');
    assert.equal(row?.source_type, 'APPROVE');
  } finally {
    await db.close();
  }
});

test('冒号前有空格的支付与核验审计仍须命中', async () => {
  const db = await createRealSqlAttendanceDb();
  try {
    const settings = {
      enabled: true, testMode: false, onlyCheckin: true, workStartTime: '08:30', lateGraceMinutes: 0,
      maxPerDay: 1, rewardMin: 5, rewardMax: 5, reason: '打卡奖励', departmentMode: 'all',
    };
    await db.run('INSERT INTO system_settings(key, value) VALUES(?, ?)', ['attendance_reward_settings', JSON.stringify(settings)]);
    await db.run('INSERT INTO users(userid, name, source) VALUES(?, ?, ?)', ['u27', '员工二十七', 'dingtalk']);
    await db.run('INSERT INTO accounts(userid, balance) VALUES(?, 0)', ['u27']);
    const paidPunch = cstMs('2026-12-26T08:18:00');
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_reward', 'system', 'u27', '员工二十七', 'paid', ?, ?)`,
      [`{"userid":"u27","workDate":"2026-12-26","checkTimeMs"  : ${paidPunch},"amount":5,"reason":"打卡奖励","sourceType":"USER"}`, Math.floor(cstMs('2026-12-26T09:00:00') / 1000)],
    );
    await handleAttendanceRecord(
      db, {}, settings,
      { userId: 'u27', userCheckTime: paidPunch, checkType: 'OnDuty', sourceType: 'USER', timeResult: 'Normal' },
      { eventSource: 'reconcile', notifyOnReward: false },
    );
    const paidRow = await db.get(
      'SELECT status FROM attendance_reward_records WHERE userid = ? AND check_time_ms = ?',
      ['u27', paidPunch],
    );
    const paidBalance = await db.get('SELECT balance FROM accounts WHERE userid = ?', ['u27']);
    assert.equal(paidRow.status, 'rewarded');
    assert.equal(Number(paidBalance.balance), 0, '冒号前有空格的支付审计不得导致重复发币');

    const verifyPunch = cstMs('2026-12-26T08:28:00');
    await db.run('INSERT INTO users(userid, name, source) VALUES(?, ?, ?)', ['u28', '员工二十八', 'dingtalk']);
    await db.run('INSERT INTO accounts(userid, balance) VALUES(?, 0)', ['u28']);
    await db.run(
      `INSERT INTO attendance_reward_records(
        userid, user_name_snapshot, work_date, check_time_ms, check_type, source_type, time_result, status, skip_reason, notify_status
      ) VALUES('u28', '员工二十八', '2026-12-26', ?, 'on_duty', 'USER', 'Normal', 'skipped', 'department_not_allowed', 'historical')`,
      [verifyPunch],
    );
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u28', '员工二十八', 'approve', ?, ?)`,
      [`{"userid":"u28","workDate":"2026-12-26","checkTimeMs"\t: ${verifyPunch},"reason":"skipped_approve_source","sourceType":"APPROVE","timeResult":"Normal","checkType":"on_duty"}`, Math.floor(cstMs('2026-12-27T08:00:00') / 1000)],
    );
    await handleAttendanceRecord(
      db, {}, settings,
      { userId: 'u28', userCheckTime: verifyPunch, checkType: 'OnDuty', timeResult: 'Normal' },
      { eventSource: 'reconcile', notifyOnReward: false },
    );
    const verifyRow = await db.get(
      'SELECT source_type FROM attendance_reward_records WHERE userid = ? AND check_time_ms = ?',
      ['u28', verifyPunch],
    );
    const verifyBalance = await db.get('SELECT balance FROM accounts WHERE userid = ?', ['u28']);
    assert.equal(verifyRow.source_type, 'APPROVE');
    assert.equal(Number(verifyBalance.balance), 0, '冒号前有空格的核验审计不得被漏掉');
  } finally {
    await db.close();
  }
});

test('重开后的 pending 行不得被更旧 USER 审计覆盖 APPROVE', async () => {
  const db = await createRealSqlAttendanceDb();
  try {
    const settings = {
      enabled: true, testMode: false, onlyCheckin: true, workStartTime: '08:30', lateGraceMinutes: 0,
      maxPerDay: 1, rewardMin: 5, rewardMax: 5, reason: '打卡奖励', departmentMode: 'all',
    };
    await db.run('INSERT INTO system_settings(key, value) VALUES(?, ?)', ['attendance_reward_settings', JSON.stringify(settings)]);
    await db.run('INSERT INTO users(userid, name, source) VALUES(?, ?, ?)', ['u31', '员工三十一', 'dingtalk']);
    await db.run('INSERT INTO accounts(userid, balance) VALUES(?, 0)', ['u31']);
    const checkTimeMs = cstMs('2026-12-26T08:18:00');
    const rowUpdatedAt = Math.floor(cstMs('2026-12-28T12:00:00') / 1000);
    await db.run(
      `INSERT INTO attendance_reward_records(
        userid, user_name_snapshot, work_date, check_time_ms, check_type, source_type, time_result, status, skip_reason, notify_status, updated_at
      ) VALUES('u31', '员工三十一', '2026-12-26', ?, 'on_duty', 'APPROVE', 'Normal', 'pending', NULL, NULL, ?)`,
      [checkTimeMs, rowUpdatedAt],
    );
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u31', '员工三十一', 'user', ?, ?)`,
      [JSON.stringify({ userid: 'u31', workDate: '2026-12-26', checkTimeMs, reason: 'max_per_day', sourceType: 'USER', timeResult: 'Normal', checkType: 'on_duty' }), Math.floor(cstMs('2026-12-27T08:00:00') / 1000)],
    );
    await handleAttendanceRecord(
      db, {}, settings,
      { userId: 'u31', userCheckTime: checkTimeMs, timeResult: 'Normal' },
      { eventSource: 'reconcile', notifyOnReward: false },
    );
    const row = await db.get(
      'SELECT source_type, status, skip_reason FROM attendance_reward_records WHERE userid = ? AND check_time_ms = ?',
      ['u31', checkTimeMs],
    );
    const balance = await db.get('SELECT balance FROM accounts WHERE userid = ?', ['u31']);
    assert.equal(row.source_type, 'APPROVE');
    assert.equal(Number(balance.balance), 0, '重开后的 pending 行必须保留更新的 APPROVE');
  } finally {
    await db.close();
  }
});

test('旧版 not_signed 审计在记录缺失的重放中仍须拦截', async () => {
  const db = await createRealSqlAttendanceDb();
  try {
    const settings = {
      enabled: true, testMode: false, onlyCheckin: true, workStartTime: '08:30', lateGraceMinutes: 0,
      maxPerDay: 1, rewardMin: 5, rewardMax: 5, reason: '打卡奖励', departmentMode: 'all',
    };
    await db.run('INSERT INTO system_settings(key, value) VALUES(?, ?)', ['attendance_reward_settings', JSON.stringify(settings)]);
    await db.run('INSERT INTO users(userid, name, source) VALUES(?, ?, ?)', ['u32', '员工三十二', 'dingtalk']);
    await db.run('INSERT INTO accounts(userid, balance) VALUES(?, 0)', ['u32']);
    const checkTimeMs = cstMs('2026-12-26T08:18:00');
    await db.run(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', 'u32', '员工三十二', 'not-signed', ?, ?)`,
      [JSON.stringify({ userid: 'u32', workDate: '2026-12-26', checkTimeMs, reason: 'not_signed', sourceType: 'USER' }), Math.floor(cstMs('2026-12-26T09:00:00') / 1000)],
    );
    await handleAttendanceRecord(
      db, {}, settings,
      { userId: 'u32', userCheckTime: checkTimeMs, checkType: 'OnDuty', sourceType: 'USER' },
      { eventSource: 'stream', notifyOnReward: false },
    );
    const row = await db.get(
      'SELECT time_result, status, skip_reason FROM attendance_reward_records WHERE userid = ? AND check_time_ms = ?',
      ['u32', checkTimeMs],
    );
    const balance = await db.get('SELECT balance FROM accounts WHERE userid = ?', ['u32']);
    assert.equal(row.time_result, 'NotSigned');
    assert.equal(Number(balance.balance), 0, '旧版 not_signed 审计不得因缺少 timeResult 而再次发币');
  } finally {
    await db.close();
  }
});

test('记录丢失后重放未来打卡须保留未解除的来源暂缓', async () => {
  const db = await createRealSqlAttendanceDb();
  try {
    const settings = {
      enabled: true, testMode: false, onlyCheckin: true, workStartTime: '08:30', lateGraceMinutes: 0,
      maxPerDay: 1, rewardMin: 5, rewardMax: 5, reason: '打卡奖励', departmentMode: 'all',
    };
    await db.run('INSERT INTO system_settings(key, value) VALUES(?, ?)', ['attendance_reward_settings', JSON.stringify(settings)]);
    await db.run('INSERT INTO users(userid, name, source) VALUES(?, ?, ?)', ['u33', '员工三十三', 'dingtalk']);
    await db.run('INSERT INTO accounts(userid, balance) VALUES(?, 0)', ['u33']);
    const checkTimeMs = cstMs('2026-12-26T08:18:00');
    const deferred = await handleAttendanceRecord(
      db, {}, settings,
      { userId: 'u33', userCheckTime: checkTimeMs, checkType: 'OnDuty', timeResult: 'Normal' },
      { eventSource: 'stream', notifyOnReward: false, nowMs: checkTimeMs - 120000 },
    );
    assert.equal(deferred.reason, 'deferred_stream_source_check');
    await db.run('DELETE FROM attendance_reward_records WHERE userid = ? AND check_time_ms = ?', ['u33', checkTimeMs]);
    const replay = await handleAttendanceRecord(
      db, {}, settings,
      { userId: 'u33', userCheckTime: checkTimeMs, checkType: 'OnDuty', timeResult: 'Normal' },
      { eventSource: 'stream', notifyOnReward: false, nowMs: checkTimeMs + 5000 },
    );
    const row = await db.get(
      'SELECT status, skip_reason FROM attendance_reward_records WHERE userid = ? AND check_time_ms = ?',
      ['u33', checkTimeMs],
    );
    const balance = await db.get('SELECT balance FROM accounts WHERE userid = ?', ['u33']);
    assert.equal(replay.reason, 'deferred_stream_source_check');
    assert.equal(row.status, 'skipped');
    assert.equal(row.skip_reason, 'deferred_stream_source_check');
    assert.equal(Number(balance.balance), 0, '未解除的来源暂缓不得因重放时刻接近打卡时间而发币');
  } finally {
    await db.close();
  }
});

test('回填核验按员工批量查询，而不是每个员工单独扫描', async () => {
  const db = await createRealSqlAttendanceDb();
  try {
    const settings = {
      enabled: true, testMode: false, onlyCheckin: true, workStartTime: '08:30', lateGraceMinutes: 0,
      maxPerDay: 1, rewardMin: 5, rewardMax: 5, reason: '打卡奖励', departmentMode: 'all',
    };
    await db.run('INSERT INTO system_settings(key, value) VALUES(?, ?)', ['attendance_reward_settings', JSON.stringify(settings)]);
    const employeeCount = 25;
    for (let i = 0; i < employeeCount; i += 1) {
      const userid = `batch${i}`;
      const checkTimeMs = cstMs('2026-12-26T08:18:00') + i;
      await db.run(
        `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
         VALUES('attendance_skip', 'system', ?, ?, 'skip', ?, ?)`,
        [
          userid,
          userid,
          JSON.stringify({ userid, workDate: '2026-12-26', checkTimeMs, reason: 'department_not_allowed', sourceType: 'USER', timeResult: 'Normal', checkType: 'on_duty' }),
          Math.floor(cstMs('2026-12-26T09:00:00') / 1000),
        ],
      );
    }
    let auditQueries = 0;
    let perUserVerificationQueries = 0;
    const originalAll = db.all.bind(db);
    db.all = async (sql, params = []) => {
      const text = String(sql);
      if (text.includes('FROM audit_logs')) {
        auditQueries += 1;
        if (text.includes('actor_id = ?')) perUserVerificationQueries += 1;
      }
      return originalAll(sql, params);
    };
    await seedAttendanceRewardRecordsFromAudit(db, { date: '2026-12-26' });
    assert.equal(perUserVerificationQueries, 0, '核验扫描不得再按单个 actor_id 逐人查询');
    assert.ok(auditQueries < employeeCount, `批量核验后的审计查询次数应少于员工数，实际 ${auditQueries}`);
  } finally {
    await db.close();
  }
});

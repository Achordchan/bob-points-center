import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';

import {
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
      if (s.includes('FROM attendance_reward_records')) {
        const [userid, workDate, checkTimeMs] = params;
        return state.records.find(
          (r) => r.userid === userid && r.work_date === workDate && r.check_time_ms === Number(checkTimeMs),
        ) || null;
      }
      if (s.includes('FROM attendance_late_offsets')) {
        const [userid, workDate] = params;
        return state.offsets.find(
          (o) => o.userid === userid && o.work_date === workDate && ['pending', 'succeeded'].includes(o.status),
        ) || null;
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

test('seedAttendanceRewardRecordsFromAudit 按真实打卡工作日回填跨天审计日志，不写入日志产生当天且回填目标日可恢复', async () => {
  const auditLogs = [
    // 12-27 产生的日志，但打卡时间是 12-21（迟到券抵扣）
    {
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
    // 12-27 产生的跨天奖励日志，没有显式 workDate，但 checkTimeMs 属于 12-26
    {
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
    // 打卡时间确实属于 12-27
    {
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
  ];

  const makeSeedDb = () => {
    const inserted = [];
    const queries = [];
    return {
      inserted,
      queries,
      async all(sql, params = []) {
        queries.push({ sql: String(sql), params });
        const lowerTs = Number(params[0] || 0);
        return auditLogs.filter((row) => row.created_at >= lowerTs);
      },
      async run(_sql, params) {
        inserted.push({ userid: params[0], workDate: params[2], checkTimeMs: params[3], status: params[9] });
        return { changes: 1 };
      },
    };
  };

  // 回填 12-27：仅写入 12-27 真实打卡，不写入 12-21 / 12-26 的跨天日志
  const db27 = makeSeedDb();
  await seedAttendanceRewardRecordsFromAudit(db27, { date: '2026-12-27' });
  assert.doesNotMatch(db27.queries[0].sql, /created_at\s*<=/);
  assert.deepEqual(db27.inserted, [
    { userid: 'u2', workDate: '2026-12-27', checkTimeMs: cstMs('2026-12-27T08:15:00'), status: 'rewarded' },
  ]);

  // 回填 12-26：必须能捞回 12-27 产生的跨天奖励日志并恢复到 12-26
  const db26 = makeSeedDb();
  await seedAttendanceRewardRecordsFromAudit(db26, { date: '2026-12-26' });
  assert.deepEqual(db26.inserted, [
    { userid: 'u1', workDate: '2026-12-26', checkTimeMs: cstMs('2026-12-26T08:20:00'), status: 'rewarded' },
  ]);

  // 回填 12-21：必须能捞回 12-27 产生的跨天迟到抵扣日志并恢复到 12-21
  const db21 = makeSeedDb();
  await seedAttendanceRewardRecordsFromAudit(db21, { date: '2026-12-21' });
  assert.deepEqual(db21.inserted, [
    { userid: 'u1', workDate: '2026-12-21', checkTimeMs: cstMs('2026-12-21T08:30:00'), status: 'skipped' },
  ]);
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

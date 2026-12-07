import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import express from 'express';

import { createWebSessionToken } from '../../src/services/webSession.js';
import { webRouter } from '../../src/routes/web.js';
import { mallRouter } from '../../src/routes/mall.js';
import { ledgerRouter } from '../../src/routes/ledger.js';
import { matchPathPermission } from '../../src/services/adminPermissionService.js';
import {
  allowMallRealtimeUser,
  getKickGuardSize,
  getMallRealtimeStats,
  kickMallRealtimeUser,
  registerMallRealtimeClient,
} from '../../src/services/mallRealtimeService.js';
import {
  assertUserNotBanned,
  banUser,
  normalizeBanReason,
  runUserBanTransition,
  unbanUser,
  UserBanError,
  USER_BANNED_ERROR,
} from '../../src/services/userBanService.js';

const BANNED_AT = 1_765_000_000;

/** 会话校验用的最小假库：users 里带 banned_at 即视为封禁。 */
function createSessionDb(users) {
  return {
    async get(sql, params = []) {
      if (sql.includes('FROM system_settings')) return null;
      if (sql.includes('FROM users u') && sql.includes('LEFT JOIN external_accounts')) {
        const user = users[params[0]];
        return user ? { source: 'dingtalk', external_status: null, ...user } : null;
      }
      if (sql.includes('FROM users WHERE userid')) {
        const user = users[params[0]];
        return user ? { userid: params[0], ...user } : null;
      }
      return null;
    },
    async all() { return []; },
    async run() { return { changes: 0 }; },
    async exec() {},
  };
}

async function startApp(t, db) {
  const cfg = { webSessionSecret: 'user-ban-test', sessionGlobalVersion: 0 };
  const app = express();
  app.use(express.json());
  app.locals.db = db;
  app.locals.cfg = cfg;
  app.use('/web', webRouter());
  app.use('/mall', mallRouter());
  app.use('/ledger', ledgerRouter());
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const cookieFor = (userid) => `bob_web_session=${createWebSessionToken(cfg.webSessionSecret, { userid, name: userid, sv: 0 }, 3600)}`;
  return { base, cookieFor };
}

test('封禁用户的会话：接口与 SSE 都返回 403 user_banned（带原因），正常用户不受影响', async (t) => {
  const db = createSessionDb({
    bad: { banned_at: BANNED_AT, ban_reason: '违规刷单' },
    good: {},
  });
  const { base, cookieFor } = await startApp(t, db);

  for (const path of ['/web/me', '/mall/events', '/ledger/balance']) {
    const resp = await fetch(`${base}${path}`, { headers: { Cookie: cookieFor('bad') } });
    const body = await resp.json();
    assert.equal(resp.status, 403, `${path} 应拒绝封禁用户`);
    assert.equal(body.error, USER_BANNED_ERROR, path);
    assert.equal(body.reason, '违规刷单', path);
    assert.equal(body.banned_at, BANNED_AT, path);
    assert.ok(body.message, path);
  }

  const me = await fetch(`${base}/web/me`, { headers: { Cookie: cookieFor('good') } });
  assert.equal(me.status, 200);
  assert.equal((await me.json()).userid, 'good');

  const anonymous = await fetch(`${base}/web/me`);
  assert.equal(anonymous.status, 401, '没有会话仍是 401，不能和封禁混淆');
});

function makeSseClient({ ip, userid, scope = 'mall' }) {
  const closers = [];
  const chunks = [];
  const res = {
    statusCode: 0,
    ended: false,
    body: null,
    status(code) { this.statusCode = code; return this; },
    setHeader() {},
    flushHeaders() {},
    json(body) { this.body = body; return this; },
    write(chunk) { chunks.push(String(chunk)); return true; },
    end() { this.ended = true; },
    on: () => {},
  };
  const req = {
    ip,
    socket: { remoteAddress: ip },
    app: { locals: { cfg: {} }, get: () => false },
    on: (evt, fn) => { if (evt === 'close') closers.push(fn); },
  };
  const ok = registerMallRealtimeClient({ req, res, scope, userid });
  return { ok, res, chunks, close: () => closers.forEach((fn) => fn()) };
}

test('封禁时先推 banned 事件再断开该用户全部 SSE，其他人和大屏不受影响', (t) => {
  const phone1 = makeSseClient({ ip: '10.1.0.1', userid: 'kick_me' });
  const phone2 = makeSseClient({ ip: '10.1.0.2', userid: 'kick_me' });
  const other = makeSseClient({ ip: '10.1.0.3', userid: 'someone' });
  const screen = makeSseClient({ ip: '10.1.0.4', scope: 'screen' });
  t.after(() => {
    [phone1, phone2, other, screen].forEach((c) => c.close());
    allowMallRealtimeUser('kick_me');
  });
  const before = getMallRealtimeStats().total;

  const closed = kickMallRealtimeUser('kick_me', { payload: { reason: '违规', banned_at: BANNED_AT } });
  assert.equal(closed, 2);
  for (const c of [phone1, phone2]) {
    const banned = c.chunks.find((chunk) => chunk.startsWith('event: banned\n'));
    assert.ok(banned, '被封禁的连接要先收到 banned 事件');
    const payload = JSON.parse(banned.slice(banned.indexOf('data: ') + 6));
    assert.equal(payload.error, 'user_banned');
    assert.equal(payload.reason, '违规');
    assert.equal(c.res.ended, true, '服务端主动结束响应');
  }
  assert.equal(other.res.ended, false);
  assert.equal(screen.res.ended, false);
  assert.equal(other.chunks.some((chunk) => chunk.startsWith('event: banned')), false);
  assert.equal(getMallRealtimeStats().total, before - 2);

  // 鉴权刚放行、封禁紧接着生效的那一瞬间：新连接直接 403，不会漏网。
  const racing = makeSseClient({ ip: '10.1.0.5', userid: 'kick_me' });
  assert.equal(racing.ok, false);
  assert.equal(racing.res.statusCode, 403);
  assert.equal(racing.res.body.error, 'user_banned');

  allowMallRealtimeUser('kick_me');
  const after = makeSseClient({ ip: '10.1.0.6', userid: 'kick_me' });
  t.after(() => after.close());
  assert.equal(after.ok, true, '解封后可以重新建立实时连接');
});

test('封禁/解封接口只认 POST 精确路径并要求 users:edit', () => {
  assert.equal(matchPathPermission('POST', '/users/ban'), 'users:edit');
  assert.equal(matchPathPermission('POST', '/users/unban/'), 'users:edit');
  assert.equal(matchPathPermission('POST', '/USERS/BAN'), 'users:edit');
  assert.equal(matchPathPermission('GET', '/users/ban'), 'users:view', 'GET 是 userid 为 ban 的用户详情');
});

function createBanDb({ users = {}, roles = {} } = {}) {
  const state = { users: structuredClone(users), locks: 0 };
  const tx = {
    async exec(sql) { if (sql.includes('pg_advisory_xact_lock')) state.locks += 1; },
    async get(sql, params = []) {
      const uid = params[0];
      const user = state.users[uid];
      if (sql.includes('has_role')) {
        assert.doesNotMatch(sql, /is_enabled/, '停用的后台角色同样不能被封禁（角色随时可能被重新启用）');
        return user ? { is_admin: user.is_admin || 0, has_role: Boolean(roles[uid]) } : null;
      }
      if (sql.includes('FROM users WHERE userid')) return user ? { userid: uid, ...user } : null;
      return null;
    },
    async run(sql, params = []) {
      if (sql.includes('SET banned_at = COALESCE')) {
        const [reason, by, byName, uid] = params;
        const user = state.users[uid];
        if (!user) return { changes: 0 };
        user.banned_at = user.banned_at || BANNED_AT;
        Object.assign(user, { ban_reason: reason, banned_by: by, banned_by_name: byName });
        return { changes: 1 };
      }
      if (sql.includes('SET banned_at = NULL')) {
        const user = state.users[params[0]];
        if (!user) return { changes: 0 };
        Object.assign(user, { banned_at: null, ban_reason: null, banned_by: null, banned_by_name: null });
        return { changes: 1 };
      }
      return { changes: 0 };
    },
  };
  return { state, ...tx, async transaction(fn) { return fn(tx); } };
}

test('封禁服务：拒绝封禁管理员和自己，重复封禁保留首次时间，解封清空', async () => {
  const db = createBanDb({
    users: { emp: { name: '员工' }, boss: { name: '超管' }, ops: { name: '运营' }, legacy: { is_admin: 1 } },
    roles: { ops: true },
  });
  const cfg = { adminUserids: ['boss'] };
  const operator = { userid: 'admin1', name: '管理员甲' };

  await assert.rejects(banUser(db, cfg, { userid: 'boss', operator }), (err) => err instanceof UserBanError && err.code === 'cannot_ban_admin' && err.status === 409);
  await assert.rejects(banUser(db, cfg, { userid: 'ops', operator }), (err) => err.code === 'cannot_ban_admin');
  await assert.rejects(banUser(db, cfg, { userid: 'legacy', operator }), (err) => err.code === 'cannot_ban_admin');
  await assert.rejects(banUser(db, cfg, { userid: 'admin1', operator }), (err) => err.code === 'cannot_ban_self');
  await assert.rejects(banUser(db, cfg, { userid: 'nobody', operator }), (err) => err.status === 404);
  await assert.rejects(banUser(db, cfg, { userid: '  ', operator }), (err) => err.code === 'missing userid');

  const row = await banUser(db, cfg, { userid: 'emp', reason: '  违规\n刷单  ', operator });
  assert.equal(row.banned_at, BANNED_AT);
  assert.equal(row.ban_reason, '违规 刷单');
  assert.equal(row.banned_by, 'admin1');
  assert.equal(row.banned_by_name, '管理员甲');
  assert.ok(db.state.locks >= 1, '与角色分配共用管理员账号保护锁');

  db.state.users.emp.banned_at = BANNED_AT - 100;
  const again = await banUser(db, cfg, { userid: 'emp', reason: '新原因', operator });
  assert.equal(again.banned_at, BANNED_AT - 100, '重复封禁不改首次封禁时间');
  assert.equal(again.ban_reason, '新原因');

  await assert.rejects(assertUserNotBanned(db, 'emp'), (err) => err.code === 'user_banned' && err.body.reason === '新原因');
  await unbanUser(db, { userid: 'emp' });
  await assertUserNotBanned(db, 'emp');
  await assert.rejects(unbanUser(db, { userid: 'nobody' }), (err) => err.status === 404);

  assert.equal(normalizeBanReason('x'.repeat(300)).length, 200);
  assert.equal(normalizeBanReason(null), '');
});

test('前台 BOB.fetchJson：收到 user_banned 后广播一次，之后的请求不再发出', async () => {
  const source = readFileSync(fileURLToPath(new URL('../../src/pages/assets/base.js', import.meta.url)), 'utf8');
  const events = [];
  const calls = [];
  const window = {
    dispatchEvent(evt) { events.push(evt); return true; },
  };
  class CustomEvent {
    constructor(type, init) { this.type = type; this.detail = init?.detail; }
  }
  const fetch = async (url) => {
    calls.push(url);
    const banned = url === '/mall/me';
    return {
      status: banned ? 403 : 200,
      async text() { return JSON.stringify(banned ? { error: 'user_banned', reason: '违规', message: '已封禁' } : { ok: true }); },
    };
  };
  runInNewContext(source, { window, CustomEvent, fetch, AbortController, setTimeout, clearTimeout, JSON, Number, Math, Error, String, Boolean });

  const ok = await window.BOB.fetchJson('/mall/products');
  assert.equal(ok.status, 200);
  assert.equal(window.BOB.isUserBanned(), false);

  const banned = await window.BOB.fetchJson('/mall/me');
  assert.equal(banned.status, 403);
  assert.equal(window.BOB.isUserBanned(), true);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'bob:user-banned');
  assert.equal(events[0].detail.reason, '违规');

  const blocked = await window.BOB.postJson('/mall/buy', { product_id: 1 });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.data.error, 'user_banned');
  assert.deepEqual(calls, ['/mall/products', '/mall/me'], '封禁后不再访问服务端');

  window.BOB.markUserBanned({ reason: '再次' });
  assert.equal(events.length, 1, '只广播一次');
});

test('前台商城：封禁后关闭实时连接、不再重连，并订阅 SSE banned 事件', () => {
  const mall = readFileSync(fileURLToPath(new URL('../../src/pages/assets/mall.js', import.meta.url)), 'utf8');
  const html = readFileSync(fileURLToPath(new URL('../../src/pages/mall.html', import.meta.url)), 'utf8');
  assert.match(mall, /source\.addEventListener\('banned'/);
  assert.match(mall, /window\.addEventListener\('bob:user-banned'/);
  assert.match(mall, /function ensureMallRealtime\(forceReconnect = false\) \{\n\s+if \(state\.userBanned\) return null;/);
  assert.match(mall, /function scheduleMallRealtimeRetry\(\) \{\n\s+if \([^)]*state\.userBanned\) return;/);
  assert.match(html, /id="bannedGate"/);
  assert.match(html, /id="bannedGateReason"/);
});

test('真实 HTTP：在线的 SSE 长连接收到 banned 事件后被服务端关闭，重连被 403 拒绝', async (t) => {
  const users = { live: {} };
  const db = createSessionDb(users);
  const { base, cookieFor } = await startApp(t, db);
  t.after(() => allowMallRealtimeUser('live'));

  const resp = await fetch(`${base}/mall/events`, { headers: { Cookie: cookieFor('live') } });
  assert.equal(resp.status, 200);
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  while (!text.includes('event: snapshot')) {
    const { value } = await reader.read();
    text += decoder.decode(value, { stream: true });
  }

  // 模拟后台封禁：库里落状态，再踢掉在线连接。
  users.live = { banned_at: BANNED_AT, ban_reason: '测试封禁' };
  assert.equal(kickMallRealtimeUser('live', { payload: { reason: '测试封禁', banned_at: BANNED_AT } }), 1);

  let done = false;
  while (!done) {
    const chunk = await reader.read();
    done = chunk.done;
    if (chunk.value) text += decoder.decode(chunk.value, { stream: true });
  }
  assert.match(text, /event: banned\ndata: \{[^\n]*"reason":"测试封禁"/);

  allowMallRealtimeUser('live');
  const retry = await fetch(`${base}/mall/events`, { headers: { Cookie: cookieFor('live') } });
  assert.equal(retry.status, 403, '过了防漏窗口后由鉴权查库拒绝');
  assert.equal((await retry.json()).error, 'user_banned');
});

test('同一用户的封禁/解封连同实时副作用按到达顺序串行，不会出现“库里已解封、页面却被锁屏”', async () => {
  const events = [];
  let releaseBan;
  const banGate = new Promise((resolve) => { releaseBan = resolve; });
  const ban = runUserBanTransition('race_user', async () => {
    events.push('ban:db');
    await banGate; // 封禁已写库，踢连接之前被挂起
    events.push('ban:kick');
  });
  const unban = runUserBanTransition('race_user', async () => {
    events.push('unban:db');
    events.push('unban:allow');
  });
  const other = runUserBanTransition('someone_else', async () => { events.push('other'); });
  await other;
  assert.deepEqual(events, ['ban:db', 'other'], '解封必须等封禁的副作用做完；别的用户不受影响');
  releaseBan();
  await Promise.all([ban, unban]);
  assert.deepEqual(events, ['ban:db', 'other', 'ban:kick', 'unban:db', 'unban:allow']);

  // 前一个失败不阻塞后一个
  await assert.rejects(runUserBanTransition('race_user', async () => { throw new Error('boom'); }));
  assert.equal(await runUserBanTransition('race_user', async () => 'ok'), 'ok');
});

test('防漏记录过期后会在下一次封禁时被清掉，不随封禁人数无限增长', (t) => {
  const realNow = Date.now;
  t.after(() => { Date.now = realNow; });
  let now = realNow();
  Date.now = () => now;
  for (let i = 0; i < 5; i += 1) kickMallRealtimeUser(`old_${i}`);
  const withOld = getKickGuardSize();
  assert.ok(withOld >= 5);
  now += 31_000;
  kickMallRealtimeUser('fresh');
  assert.equal(getKickGuardSize(), 1, '只剩最近 30 秒内封禁的人');
  allowMallRealtimeUser('fresh');
});

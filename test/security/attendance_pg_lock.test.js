import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { initDb } from '../../src/db/init.js';
import {
  handleAttendanceRecord,
  seedAttendanceRewardRecordsFromAudit,
} from '../../src/services/attendanceRewardService.js';

const PG = {
  host: process.env.PG_HOST || '127.0.0.1',
  port: Number(process.env.PG_PORT || 5432),
  user: process.env.PG_USER || 'bob',
  password: process.env.PG_PASSWORD || 'bob123456',
};

function cstMs(text) {
  return new Date(`${text}+08:00`).getTime();
}

test('PostgreSQL 并发：在线重判与历史回填对同一打卡串行，不死锁且不重复发币', async (t) => {
  const admin = new pg.Client({ ...PG, database: 'postgres' });
  try {
    await admin.connect();
  } catch {
    t.skip('本地 PostgreSQL 不可用，跳过并发锁回归');
    return;
  }

  const dbName = `bob_review_lock_${Date.now()}`;
  let db;
  const origFetch = globalThis.fetch;
  try {
    await admin.query(`CREATE DATABASE ${dbName}`);
    db = await initDb({ kind: 'postgres', ...PG, database: dbName, poolMax: 6 });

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
      departmentMode: 'all',
    };
    const userid = 'pg_lock_u1';
    const checkTimeMs = cstMs('2026-12-26T08:20:00');
    await db.exec(
      'INSERT INTO system_settings(key, value, updated_at) VALUES(?, ?, unixepoch())',
      ['attendance_reward_settings', JSON.stringify(settings)],
    );
    await db.exec(
      'INSERT INTO users(userid, name, source, created_at) VALUES(?, ?, ?, unixepoch())',
      [userid, '并发员工', 'dingtalk'],
    );
    await db.exec(
      'INSERT INTO accounts(userid, balance, updated_at) VALUES(?, 0, unixepoch())',
      [userid],
    );
    await db.exec(
      `INSERT INTO attendance_reward_records(
        userid, user_name_snapshot, work_date, check_time_ms, check_time_text,
        check_type, source_type, time_result, event_source, status, skip_reason, notify_status, created_at, updated_at
      ) VALUES(?, '并发员工', '2026-12-26', ?, '2026-12-26 08:20', 'on_duty', 'USER', 'Normal', 'audit_seed', 'skipped', 'department_not_allowed', 'historical', unixepoch(), unixepoch())`,
      [userid, checkTimeMs],
    );
    await db.exec(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', ?, '并发员工', 'dept', ?, ?)`,
      [
        userid,
        JSON.stringify({
          userid,
          workDate: '2026-12-26',
          checkTimeMs,
          reason: 'department_not_allowed',
          sourceType: 'USER',
          timeResult: 'Normal',
          checkType: 'on_duty',
        }),
        Math.floor(cstMs('2026-12-26T09:00:00') / 1000),
      ],
    );

    globalThis.fetch = async () => {
      throw new Error('pg lock test should not call DingTalk');
    };

    const live = handleAttendanceRecord(
      db,
      {},
      settings,
      {
        userId: userid,
        userCheckTime: checkTimeMs,
        checkType: 'OnDuty',
        sourceType: 'USER',
        timeResult: 'Normal',
      },
      { eventSource: 'reconcile', notifyOnReward: false },
    );
    const seed = seedAttendanceRewardRecordsFromAudit(db, { date: '2026-12-26' });
    const raced = await Promise.race([
      Promise.all([live, seed]).then((value) => ({ ok: true, value })),
      new Promise((resolve) => setTimeout(() => resolve({ ok: false }), 8000)),
    ]);
    assert.equal(raced.ok, true, '在线重判与历史回填并发时不得死锁或长时间互相等待');

    const row = await db.get(
      'SELECT status, reward_amount FROM attendance_reward_records WHERE userid = ? AND work_date = ? AND check_time_ms = ?',
      [userid, '2026-12-26', checkTimeMs],
    );
    const acc = await db.get('SELECT balance FROM accounts WHERE userid = ?', [userid]);
    const rewardedCount = await db.get(
      `SELECT COUNT(*) AS cnt FROM attendance_reward_records
        WHERE userid = ? AND work_date = ? AND status = 'rewarded'`,
      [userid, '2026-12-26'],
    );
    assert.equal(row.status, 'rewarded');
    assert.equal(Number(rewardedCount.cnt), 1);
    assert.equal(Number(acc.balance), 5, '并发回填与在线重判只能发放一次奖励');
  } finally {
    globalThis.fetch = origFetch;
    if (db) await db.close();
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } catch {}
    await admin.end();
  }
});

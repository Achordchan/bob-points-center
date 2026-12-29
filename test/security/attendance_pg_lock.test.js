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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('PostgreSQL 并发：历史奖励回填占住日槽位后，另一笔在线发奖必须等待并被每日上限拒绝', async (t) => {
  const admin = new pg.Client({ ...PG, database: 'postgres' });
  try {
    await admin.connect();
  } catch {
    t.skip('本地 PostgreSQL 不可用，跳过并发锁回归');
    return;
  }

  const dbName = `bob_review_lock_${Date.now()}`;
  let db;
  try {
    await admin.query(`CREATE DATABASE ${dbName}`);
    db = await initDb({ kind: 'postgres', ...PG, database: dbName, poolMax: 8 });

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
    const paidPunch = cstMs('2026-12-26T08:16:00');
    const livePunch = cstMs('2026-12-26T08:22:00');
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
    const rejectedPunch = cstMs('2026-12-26T08:10:00');
    await db.exec(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_skip', 'system', ?, '并发员工', 'reject', ?, ?)`,
      [
        userid,
        JSON.stringify({
          userid,
          workDate: '2026-12-26',
          checkTimeMs: rejectedPunch,
          reason: 'department_not_allowed',
          sourceType: 'USER',
          timeResult: 'Normal',
          checkType: 'on_duty',
        }),
        Math.floor(cstMs('2026-12-26T08:40:00') / 1000),
      ],
    );
    await db.exec(
      `INSERT INTO audit_logs(event_type, actor_type, actor_id, actor_name, message, payload, created_at)
       VALUES('attendance_reward', 'system', ?, '并发员工', 'reward', ?, ?)`,
      [
        userid,
        JSON.stringify({
          userid,
          workDate: '2026-12-26',
          checkTimeMs: paidPunch,
          amount: 5,
          reason: '打卡奖励',
          sourceType: 'USER',
          timeResult: 'Normal',
          checkType: 'on_duty',
        }),
        Math.floor(cstMs('2026-12-26T09:00:00') / 1000),
      ],
    );

    let releaseSeed;
    const seedMayContinue = new Promise((resolve) => { releaseSeed = resolve; });
    let seedLocked;
    const seedHasLock = new Promise((resolve) => { seedLocked = resolve; });
    const gatedDb = {
      get: (...args) => db.get(...args),
      all: (...args) => db.all(...args),
      run: (...args) => db.run(...args),
      exec: (...args) => db.exec(...args),
      transaction: (fn) => db.transaction(async (tx) => {
        const origExec = tx.exec.bind(tx);
        let announced = false;
        tx.exec = async (sql, params = []) => {
          const result = await origExec(sql, params);
          if (!announced && String(sql).includes('pg_advisory_xact_lock')) {
            announced = true;
            seedLocked();
            await seedMayContinue;
          }
          return result;
        };
        return fn(tx);
      }),
    };

    const seedPromise = seedAttendanceRewardRecordsFromAudit(gatedDb, { date: '2026-12-26' });
    seedPromise.catch(() => {});
    let livePromise = Promise.resolve();
    let settled = null;
    try {
      await Promise.race([
        seedHasLock,
        sleep(5000).then(() => { throw new Error('historical restoration did not acquire slot lock'); }),
      ]);

      livePromise = handleAttendanceRecord(
        db,
        {},
        settings,
        {
          userId: userid,
          userCheckTime: livePunch,
          checkType: 'OnDuty',
          sourceType: 'USER',
          timeResult: 'Normal',
        },
        { eventSource: 'reconcile', notifyOnReward: false },
      );
      livePromise.catch(() => {});

      const waitDeadline = Date.now() + 4000;
      let liveWaiting = false;
      while (Date.now() < waitDeadline) {
        const waiting = await admin.query(
          `SELECT COUNT(*)::int AS cnt
             FROM pg_locks l
             JOIN pg_database d ON d.oid = l.database
            WHERE l.locktype = 'advisory'
              AND NOT l.granted
              AND d.datname = $1
              AND l.objsubid = 2
              AND l.classid = (((hashtext($2)::bigint % 4294967296) + 4294967296) % 4294967296)::oid
              AND l.objid = (((hashtext($3)::bigint % 4294967296) + 4294967296) % 4294967296)::oid`,
          [dbName, userid, '2026-12-26'],
        );
        if (Number(waiting.rows[0]?.cnt || 0) > 0) {
          liveWaiting = true;
          break;
        }
        await sleep(50);
      }
      assert.equal(liveWaiting, true, '历史回填持锁期间，在线发奖必须等待同一日槽位锁');
    } finally {
      releaseSeed();
      settled = await Promise.race([
        Promise.allSettled([seedPromise, livePromise]).then((value) => ({ ok: true, value })),
        sleep(8000).then(() => ({ ok: false })),
      ]);
    }
    assert.equal(settled?.ok, true, '历史奖励回填与在线发奖并发时不得死锁');
    assert.equal(settled.value[0].status, 'fulfilled', '历史回填必须完成');
    assert.equal(settled.value[1].status, 'fulfilled', '在线发奖必须完成');

    const paid = await db.get(
      'SELECT status FROM attendance_reward_records WHERE userid = ? AND work_date = ? AND check_time_ms = ?',
      [userid, '2026-12-26', paidPunch],
    );
    const live = await db.get(
      'SELECT status, skip_reason FROM attendance_reward_records WHERE userid = ? AND work_date = ? AND check_time_ms = ?',
      [userid, '2026-12-26', livePunch],
    );
    const rewarded = await db.get(
      `SELECT COUNT(*) AS cnt FROM attendance_reward_records
        WHERE userid = ? AND work_date = ? AND status = 'rewarded'`,
      [userid, '2026-12-26'],
    );
    const rejected = await db.get(
      'SELECT status, skip_reason FROM attendance_reward_records WHERE userid = ? AND work_date = ? AND check_time_ms = ?',
      [userid, '2026-12-26', rejectedPunch],
    );
    assert.equal(rejected.status, 'skipped', '同一槽位里先出现的部门拒绝也必须在释放锁前落盘');
    assert.equal(paid.status, 'rewarded', '历史奖励审计必须先恢复为 rewarded');
    assert.equal(Number(rewarded.cnt), 1, '同一天只能保留一笔 rewarded');
    assert.equal(live.status, 'skipped');
    assert.equal(live.skip_reason, 'max_per_day');
  } finally {
    if (db) await db.close();
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } catch {}
    await admin.end();
  }
});

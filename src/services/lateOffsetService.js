// 迟到券自动抵扣钉钉考勤服务。
// 流程：校验待核销迟到券 → 对账未决预占 → 查询钉钉近期迟到上班卡（仅 Late/SeriousLate，不含缺卡）→
// 预占防重记录（参与考勤奖励槽位锁）→ 调用钉钉 topapi/attendance/approve/check 写回准点打卡 →
// 明确确认成功后原子核销订单、写审计日志、发送 BOB 币机器人私聊回执；
// 遇不确定网络/响应失败保留预占，由 getupdatedata 对账收口。
import { getAccessToken } from './dingtalkService.js';
import { getDingtalkConnectionSettings, applyDingtalkConnectionSettings, getLateOffsetSettings } from './systemSettings.js';
import { getUserName, sendOrQueueNotify } from './notifyOpsService.js';
import { isExternalUser } from './externalAccountService.js';
import { safeAppendAuditLog } from './auditLogService.js';
import { lockAttendanceRewardSlot } from './attendanceRewardService.js';

const CST_OFFSET_MS = 8 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;
const LIST_CACHE_TTL_MS = 60 * 1000;
const LIST_CACHE_MAX_ENTRIES = 500;
const DEFAULT_STALE_PENDING_SECONDS = 15;
const ELIGIBLE_LATE_RESULTS = new Set(['Late', 'SeriousLate']);

const userLateListCache = new Map();

export class LateOffsetError extends Error {
  constructor(code, message, status = 400, { definitive = false } = {}) {
    super(message || code);
    this.code = code;
    this.status = status;
    this.definitive = Boolean(definitive);
  }
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function formatCstDate(ms) {
  const d = new Date(Number(ms) + CST_OFFSET_MS);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

export function formatCstDateTime(ms) {
  const d = new Date(Number(ms) + CST_OFFSET_MS);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
}

export function computeLateOffsetWindow({ now = Date.now(), lookbackDays = 14, currentMonthOnly = true } = {}) {
  const days = Math.min(31, Math.max(1, Math.floor(Number(lookbackDays) || 14)));
  const toDate = formatCstDate(now);
  const fromMs = Number(now) - (days - 1) * DAY_MS;
  let fromDate = formatCstDate(fromMs);
  if (currentMonthOnly) {
    const monthStart = `${toDate.slice(0, 7)}-01`;
    if (fromDate < monthStart) fromDate = monthStart;
  }
  return { fromDate, toDate, lookbackDays: days, currentMonthOnly: Boolean(currentMonthOnly) };
}

// 钉钉 attendance/list 单次查询跨度上限为 7 天，自动切块查询。
export function splitDateChunks(fromDate, toDate, maxDays = 7) {
  const start = Date.parse(`${fromDate}T00:00:00Z`);
  const end = Date.parse(`${toDate}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) return [];
  const step = Math.max(1, Math.floor(maxDays));
  const chunks = [];
  let cursor = start;
  while (cursor <= end) {
    const chunkEnd = Math.min(end, cursor + (step - 1) * DAY_MS);
    const fmt = (ms) => new Date(ms).toISOString().slice(0, 10);
    chunks.push({ from: `${fmt(cursor)} 00:00:00`, to: `${fmt(chunkEnd)} 23:59:59` });
    cursor = chunkEnd + DAY_MS;
  }
  return chunks;
}

export function computeLateMinutes(baseCheckTimeMs, userCheckTimeMs) {
  const base = Number(baseCheckTimeMs);
  const actual = Number(userCheckTimeMs);
  if (!Number.isFinite(base) || !Number.isFinite(actual)) return 0;
  const diffMin = Math.floor((actual - base) / 60000);
  return Math.max(1, diffMin);
}

export function pruneLateOffsetCache(now = Date.now(), { maxEntries = LIST_CACHE_MAX_ENTRIES, ttlMs = LIST_CACHE_TTL_MS } = {}) {
  for (const [key, entry] of userLateListCache.entries()) {
    if (!entry || now - Number(entry.at || 0) >= ttlMs) {
      userLateListCache.delete(key);
    }
  }
  while (userLateListCache.size > maxEntries) {
    const oldestKey = userLateListCache.keys().next().value;
    if (oldestKey === undefined) break;
    userLateListCache.delete(oldestKey);
  }
}

export function clearLateOffsetCache(userid) {
  if (userid) {
    const prefix = `${String(userid)}:`;
    for (const key of userLateListCache.keys()) {
      if (key.startsWith(prefix)) {
        userLateListCache.delete(key);
      }
    }
  } else {
    userLateListCache.clear();
  }
}

export function getLateOffsetCacheStats() {
  return {
    size: userLateListCache.size,
    keys: [...userLateListCache.keys()],
  };
}

function setLateOffsetCacheEntry(key, records, now = Date.now()) {
  pruneLateOffsetCache(now);
  if (userLateListCache.has(key)) {
    userLateListCache.delete(key);
  }
  userLateListCache.set(key, { at: now, records });
  pruneLateOffsetCache(now);
}

async function resolveEffectiveDingtalkCfg(db, cfg) {
  const dtSettings = await getDingtalkConnectionSettings(db, cfg);
  return applyDingtalkConnectionSettings(cfg, dtSettings);
}

function hasExplicitErrcode(data) {
  return Boolean(
    data
    && typeof data === 'object'
    && !Array.isArray(data)
    && Object.prototype.hasOwnProperty.call(data, 'errcode')
    && data.errcode !== null
    && data.errcode !== ''
    && Number.isInteger(Number(data.errcode)),
  );
}

export function parseDingtalkApproveCheckResponse(respOk, status, rawText) {
  let data = null;
  try {
    data = rawText ? JSON.parse(rawText) : null;
  } catch {
    throw new LateOffsetError(
      'dingtalk_approve_check_ambiguous',
      '钉钉考勤响应格式异常，状态待确认，请稍后刷新查看',
      502,
      { definitive: false },
    );
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new LateOffsetError(
      'dingtalk_approve_check_ambiguous',
      '钉钉考勤响应异常，状态待确认，请稍后刷新查看',
      502,
      { definitive: false },
    );
  }
  const hasCode = hasExplicitErrcode(data);
  if (hasCode && Number(data.errcode) !== 0) {
    const code = Number(data.errcode);
    const rawMsg = String(data.errmsg || `HTTP ${status}`);
    throw new LateOffsetError(
      'dingtalk_approve_check_failed',
      humanizeDingtalkError(code, rawMsg, '钉钉考勤修正失败'),
      502,
      { definitive: true },
    );
  }
  if (!respOk || !hasCode || Number(data.errcode) !== 0) {
    throw new LateOffsetError(
      'dingtalk_approve_check_ambiguous',
      '钉钉考勤未返回明确确认，状态待确认，请稍后刷新查看',
      502,
      { definitive: false },
    );
  }
  return {
    ok: true,
    requestId: data.request_id ? String(data.request_id) : '',
  };
}

async function defaultFetchDingtalkAttendance(db, cfg, { userid, fromDate, toDate }) {
  const effCfg = await resolveEffectiveDingtalkCfg(db, cfg);
  const token = await getAccessToken(effCfg);
  const chunks = splitDateChunks(fromDate, toDate, 7);
  const all = [];
  for (const chunk of chunks) {
    let offset = 0;
    const limit = 50;
    while (offset < 200) {
      const resp = await fetch(`https://oapi.dingtalk.com/attendance/list?access_token=${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workDateFrom: chunk.from,
          workDateTo: chunk.to,
          userIdList: [userid],
          offset,
          limit,
        }),
      });
      const text = await resp.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = null; }
      if (!resp.ok || !hasExplicitErrcode(data) || Number(data.errcode) !== 0) {
        const code = hasExplicitErrcode(data) ? Number(data.errcode) : 0;
        const rawMsg = String(data?.errmsg || `HTTP ${resp.status}`);
        throw new LateOffsetError('dingtalk_attendance_query_failed', humanizeDingtalkError(code, rawMsg, '查询钉钉考勤失败'), 502);
      }
      const rows = Array.isArray(data?.recordresult) ? data.recordresult : [];
      all.push(...rows);
      if (!data?.hasMore || rows.length < limit) break;
      offset += limit;
    }
  }
  return all;
}

export async function defaultCallDingtalkApproveCheck(db, cfg, payload) {
  const effCfg = await resolveEffectiveDingtalkCfg(db, cfg);
  const token = await getAccessToken(effCfg);
  const resp = await fetch(`https://oapi.dingtalk.com/topapi/attendance/approve/check?access_token=${encodeURIComponent(token)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const text = await resp.text();
  return parseDingtalkApproveCheckResponse(resp.ok, resp.status, text);
}

async function defaultFetchDingtalkUpdateData(db, cfg, { userid, workDate }) {
  const effCfg = await resolveEffectiveDingtalkCfg(db, cfg);
  const token = await getAccessToken(effCfg);
  const resp = await fetch(`https://oapi.dingtalk.com/topapi/attendance/getupdatedata?access_token=${encodeURIComponent(token)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      userid: String(userid),
      work_date: `${String(workDate).slice(0, 10)} 00:00:00`,
    }),
  });
  const text = await resp.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!resp.ok || !hasExplicitErrcode(data) || Number(data.errcode) !== 0 || !data.result || typeof data.result !== 'object') {
    const code = hasExplicitErrcode(data) ? Number(data.errcode) : 0;
    const rawMsg = String(data?.errmsg || `HTTP ${resp.status}`);
    throw new LateOffsetError('dingtalk_reconcile_query_failed', humanizeDingtalkError(code, rawMsg, '对账钉钉考勤状态失败'), 502);
  }
  return data.result;
}

function humanizeDingtalkError(errcode, errmsg, prefix = '钉钉考勤处理失败') {
  const msg = String(errmsg || '');
  if (errcode === 60020) return '当前服务 IP 不在钉钉白名单内，暂无法直连考勤';
  if (errcode === 60011) return '应用缺少钉钉考勤权限，请联系管理员';
  if (msg.includes('封账') || msg.includes('锁定')) return '该日期考勤已封账，无法抵扣';
  return `${prefix}，请稍后重试或使用核销二维码`;
}

function normalizeLateCandidates(rawRecords = [], { fromDate, toDate }) {
  const seen = new Set();
  const out = [];
  for (const r of rawRecords || []) {
    if (!r || String(r.checkType || '') !== 'OnDuty') continue;
    const timeResult = String(r.timeResult || '').trim();
    if (!ELIGIBLE_LATE_RESULTS.has(timeResult)) continue;
    if (String(r.sourceType || '').trim().toUpperCase() === 'APPROVE') continue;

    const workDateMs = Number(r.workDate);
    const baseMs = Number(r.baseCheckTime);
    const userMs = Number(r.userCheckTime);
    const punchId = r.planId !== undefined && r.planId !== null ? String(r.planId).trim() : '';
    if (!Number.isFinite(workDateMs) || !Number.isFinite(baseMs) || !Number.isFinite(userMs) || !punchId) continue;

    const workDate = formatCstDate(workDateMs);
    if (workDate < fromDate || workDate > toDate) continue;

    const key = `${workDate}:${punchId}`;
    if (seen.has(key)) continue;
    seen.add(key);

    out.push({
      work_date: workDate,
      punch_id: punchId,
      plan_check_time: formatCstDateTime(baseMs),
      user_check_time: formatCstDateTime(userMs),
      late_minutes: computeLateMinutes(baseMs, userMs),
      time_result: timeResult,
    });
  }
  out.sort((a, b) => (a.work_date === b.work_date ? b.user_check_time.localeCompare(a.user_check_time) : b.work_date.localeCompare(a.work_date)));
  return out;
}

async function loadOrderWithLateConfig(db, { userid, exchangeId }) {
  const eid = String(exchangeId || '').trim();
  if (!eid) throw new LateOffsetError('missing_exchange_id', '缺少订单号', 400);
  const row = await db.get(
    `SELECT r.exchange_id, r.userid, r.product_id, r.product_name, r.bob_amount, r.fulfilled_at,
            p.late_offset_enabled, p.late_offset_max_minutes,
            CASE WHEN l.listing_id IS NOT NULL THEN 1 ELSE 0 END AS is_listed,
            CASE WHEN lo.id IS NOT NULL THEN 1 ELSE 0 END AS has_pending_offset
       FROM redeems r
       LEFT JOIN mall_products p ON p.product_id = r.product_id
       LEFT JOIN mall_order_listings l ON l.exchange_id = r.exchange_id AND l.status = 'active'
       LEFT JOIN attendance_late_offsets lo ON lo.exchange_id = r.exchange_id AND lo.status = 'pending'
      WHERE r.exchange_id = ?
      LIMIT 1`,
    [eid],
  );
  if (!row || String(row.userid || '') !== String(userid || '')) {
    throw new LateOffsetError('order_not_found', '订单不存在', 404);
  }
  if (row.fulfilled_at !== null && row.fulfilled_at !== undefined) {
    throw new LateOffsetError('order_already_fulfilled', '该订单已核销', 409);
  }
  if (Number(row.has_pending_offset || 0) === 1) {
    throw new LateOffsetError('late_offset_pending', '该订单正在同步钉钉考勤或状态待确认，请稍后刷新查看', 409);
  }
  if (Number(row.is_listed || 0) === 1) {
    throw new LateOffsetError('order_listed_in_market', '该订单正在市场上架，请先下架后再抵扣', 409);
  }
  const enabled = Number(row.late_offset_enabled || 0) === 1;
  const maxMinutes = Number(row.late_offset_max_minutes || 0);
  if (!enabled || !Number.isInteger(maxMinutes) || maxMinutes <= 0) {
    throw new LateOffsetError('product_not_late_offset', '该商品未开启迟到自动抵扣', 400);
  }
  return {
    exchangeId: String(row.exchange_id),
    userid: String(row.userid),
    productId: String(row.product_id),
    productName: String(row.product_name || row.product_id),
    bobAmount: Number(row.bob_amount || 0),
    maxMinutes,
  };
}

async function fetchCachedUserLateRecords(
  db,
  cfg,
  { userid, fromDate, toDate, forceRefresh = false, fetchAttendanceFn, useCache = !fetchAttendanceFn, now = Date.now() },
) {
  const cacheKey = `${userid}:${fromDate}:${toDate}`;
  if (useCache) {
    pruneLateOffsetCache(now);
    if (!forceRefresh) {
      const cached = userLateListCache.get(cacheKey);
      if (cached && now - cached.at < LIST_CACHE_TTL_MS) {
        return cached.records;
      }
    }
  }
  const fetcher = fetchAttendanceFn || ((args) => defaultFetchDingtalkAttendance(db, cfg, args));
  const raw = await fetcher({ userid, fromDate, toDate });
  const normalized = normalizeLateCandidates(raw, { fromDate, toDate });
  if (useCache) {
    setLateOffsetCacheEntry(cacheKey, normalized, now);
  }
  return normalized;
}

async function finalizeConfirmedLateOffset(
  db,
  cfg,
  { claim, requestId = null, notifyFn = sendOrQueueNotify, now = Date.now(), source = 'apply' },
) {
  const completedAt = Math.floor(Number(now) / 1000);
  const txResult = await db.transaction(async (tx) => {
    // 加锁顺序与预约/清理一致：redeems → attendance_reward_slot → attendance_late_offsets
    const lockedOrder = await tx.get(
      `SELECT r.exchange_id, r.userid, r.fulfilled_at, r.fulfilled_by,
              CASE WHEN l.listing_id IS NOT NULL THEN 1 ELSE 0 END AS is_listed
         FROM redeems r
         LEFT JOIN mall_order_listings l ON l.exchange_id = r.exchange_id AND l.status = 'active'
        WHERE r.exchange_id = ?
        LIMIT 1
        FOR UPDATE OF r`,
      [claim.exchange_id],
    );
    await lockAttendanceRewardSlot(tx, { userid: claim.userid, work_date: claim.work_date });
    const lockedClaim = await tx.get(
      `SELECT * FROM attendance_late_offsets WHERE id = ? LIMIT 1 FOR UPDATE`,
      [claim.id],
    );
    if (!lockedClaim) {
      throw new LateOffsetError('claim_not_found', '抵扣记录不存在', 404);
    }
    if (String(lockedClaim.status || '') === 'succeeded') {
      return {
        alreadySucceeded: true,
        conflictReason: lockedClaim.error_message && String(lockedClaim.error_message).startsWith('order_conflict:')
          ? String(lockedClaim.error_message)
          : null,
        completedAt: Number(lockedClaim.completed_at || completedAt),
      };
    }

    let conflictReason = null;
    if (!lockedOrder) {
      conflictReason = 'order_conflict:order_missing';
    } else if (String(lockedOrder.userid || '') !== String(claim.userid || '')) {
      conflictReason = 'order_conflict:owner_changed';
    } else if (Number(lockedOrder.is_listed || 0) === 1) {
      conflictReason = 'order_conflict:order_listed';
    } else if (lockedOrder.fulfilled_at !== null && lockedOrder.fulfilled_at !== undefined) {
      if (String(lockedOrder.fulfilled_by || '') !== 'system:late_offset') {
        conflictReason = 'order_conflict:already_fulfilled_externally';
      }
    } else {
      const redeemUpd = await tx.run(
        `UPDATE redeems
            SET fulfilled_at = ?, fulfilled_by = 'system:late_offset', fulfilled_name = '迟到券自动核销'
          WHERE exchange_id = ?
            AND userid = ?
            AND fulfilled_at IS NULL`,
        [completedAt, claim.exchange_id, claim.userid],
      );
      if (Number(redeemUpd?.changes || 0) !== 1) {
        conflictReason = 'order_conflict:redeem_update_zero_rows';
      }
    }

    await tx.run(
      `UPDATE attendance_late_offsets
          SET status = 'succeeded',
              dingtalk_request_id = COALESCE(?, dingtalk_request_id),
              completed_at = ?,
              error_message = ?
        WHERE id = ?`,
      [requestId || claim.dingtalk_request_id || null, completedAt, conflictReason, claim.id],
    );

    return { alreadySucceeded: false, conflictReason, completedAt };
  });

  clearLateOffsetCache(claim.userid);

  if (txResult.conflictReason) {
    const userName = await getUserName(db, claim.userid).catch(() => claim.userid);
    await safeAppendAuditLog(db, {
      eventType: 'late_offset_conflict',
      actorType: source === 'reconcile' ? 'system' : 'web',
      actorId: claim.userid,
      actorName: userName,
      method: 'POST',
      path: `/mall/orders/${claim.exchange_id}/late-offset`,
      statusCode: 409,
      message: `迟到券抵扣对账冲突（${txResult.conflictReason}）：钉钉考勤已修正 ${claim.work_date}，但订单状态异常未重复修改`,
      payload: {
        exchange_id: claim.exchange_id,
        userid: claim.userid,
        work_date: claim.work_date,
        punch_id: claim.punch_id,
        conflict_reason: txResult.conflictReason,
        source,
      },
    });
    throw new LateOffsetError(
      'order_state_conflict',
      '钉钉考勤已修正，但该订单状态已变更，请联系管理员核对',
      409,
    );
  }

  if (!txResult.alreadySucceeded) {
    const userName = await getUserName(db, claim.userid).catch(() => claim.userid);
    await safeAppendAuditLog(db, {
      eventType: 'late_offset_apply',
      actorType: source === 'reconcile' ? 'system' : 'web',
      actorId: claim.userid,
      actorName: userName,
      method: 'POST',
      path: `/mall/orders/${claim.exchange_id}/late-offset`,
      statusCode: 200,
      message: `迟到券自动抵扣：${claim.product_name} 抵扣 ${claim.work_date}（迟到 ${claim.late_minutes} 分钟）`,
      payload: {
        exchange_id: claim.exchange_id,
        product_id: claim.product_id,
        product_name: claim.product_name,
        work_date: claim.work_date,
        punch_id: claim.punch_id,
        original_check_time: claim.original_check_time,
        plan_check_time: claim.plan_check_time,
        late_minutes: claim.late_minutes,
        dingtalk_request_id: requestId || claim.dingtalk_request_id || null,
        source,
      },
    });

    // 异步推送 BOB 币机器人私聊回执，不阻塞接口返回。
    if (typeof notifyFn === 'function') {
      const origClock = String(claim.original_check_time || '').slice(11, 16);
      const planClock = String(claim.plan_check_time || '').slice(11, 16);
      Promise.resolve(
        notifyFn({
          db,
          cfg,
          userid: claim.userid,
          event: 'late_offset',
          variables: {
            name: userName || claim.userid,
            product_name: claim.product_name,
            work_date: claim.work_date,
            original_check_time: origClock,
            plan_check_time: planClock,
            late_minutes: claim.late_minutes,
            exchange_id: claim.exchange_id,
          },
          title: `【BOB币中心】迟到券已自动核销 ${userName || claim.userid}`,
          lines: [
            `商品：${claim.product_name}`,
            `抵扣日期：${claim.work_date}`,
            `原打卡：${origClock}（迟到 ${claim.late_minutes} 分钟）`,
            `已修正为：${planClock} 正常`,
            `订单号：${claim.exchange_id}`,
          ],
        }),
      ).catch(() => {});
    }
  }

  return {
    exchange_id: claim.exchange_id,
    product_name: claim.product_name,
    work_date: claim.work_date,
    punch_id: claim.punch_id,
    plan_check_time: claim.plan_check_time,
    original_check_time: claim.original_check_time,
    late_minutes: Number(claim.late_minutes || 0),
    completed_at: txResult.completedAt,
    status: 'fulfilled',
  };
}

async function releasePendingLateOffset(db, claim, errorMessage) {
  await db.transaction(async (tx) => {
    await lockAttendanceRewardSlot(tx, { userid: claim.userid, work_date: claim.work_date });
    await tx.run(
      `UPDATE attendance_late_offsets
          SET status = 'failed', error_message = ?
        WHERE id = ? AND status = 'pending'`,
      [String(errorMessage || 'failed').slice(0, 500), claim.id],
    );
  });
}

export async function reconcilePendingLateOffsets(
  db,
  cfg,
  {
    userid,
    exchangeId = null,
    getUpdateDataFn,
    notifyFn = sendOrQueueNotify,
    now = Date.now(),
    staleSeconds = DEFAULT_STALE_PENDING_SECONDS,
  } = {},
) {
  const uid = String(userid || '').trim();
  if (!uid) return { reconciled: [] };
  const nowSec = Math.floor(Number(now) / 1000);
  const params = [uid];
  let where = `WHERE userid = ? AND status = 'pending'`;
  if (exchangeId) {
    where += ` AND exchange_id = ?`;
    params.push(String(exchangeId).trim());
  }
  const pendingRows = await db.all(
    `SELECT * FROM attendance_late_offsets ${where} ORDER BY id ASC`,
    params,
  );
  if (!pendingRows || !pendingRows.length) return { reconciled: [] };

  const fetcher = getUpdateDataFn || ((args) => defaultFetchDingtalkUpdateData(db, cfg, args));
  const reconciled = [];

  for (const claim of pendingRows) {
    const errText = String(claim.error_message || '');
    const createdAt = Number(claim.created_at || 0);
    const isMarkedError = Boolean(errText);
    const isStale = createdAt > 0 && nowSec - createdAt >= staleSeconds;
    if (!isMarkedError && !isStale) {
      continue;
    }

    // 阶段 3 落盘失败的记录已经拿到钉钉确认，直接重试原子落盘即可。
    if (errText.startsWith('finalize_failed:')) {
      try {
        const res = await finalizeConfirmedLateOffset(db, cfg, {
          claim,
          requestId: claim.dingtalk_request_id || null,
          notifyFn,
          now,
          source: 'reconcile',
        });
        reconciled.push({ id: claim.id, exchange_id: claim.exchange_id, outcome: 'succeeded', result: res });
      } catch (err) {
        reconciled.push({ id: claim.id, exchange_id: claim.exchange_id, outcome: 'error', error: String(err?.message || err) });
      }
      continue;
    }

    let updateData;
    try {
      updateData = await fetcher({ userid: claim.userid, workDate: claim.work_date });
    } catch (err) {
      reconciled.push({ id: claim.id, exchange_id: claim.exchange_id, outcome: 'still_pending', error: String(err?.message || err) });
      continue;
    }

    const approveList = Array.isArray(updateData?.approve_list) ? updateData.approve_list : [];
    const attendanceList = Array.isArray(updateData?.attendance_result_list) ? updateData.attendance_result_list : null;
    const approvedById = approveList.some((a) => String(a?.procInst_id || '') === String(claim.dingtalk_approve_id || ''));
    const punchRow = Array.isArray(attendanceList)
      ? attendanceList.find((r) => String(r?.plan_id ?? '') === String(claim.punch_id))
      : null;
    const punchApproved = Boolean(
      punchRow
      && String(punchRow.source_type || '').trim().toUpperCase() === 'APPROVE'
      && String(punchRow.time_result || '').trim() === 'Normal',
    );

    if (approvedById || punchApproved) {
      try {
        const res = await finalizeConfirmedLateOffset(db, cfg, {
          claim,
          requestId: claim.dingtalk_request_id || null,
          notifyFn,
          now,
          source: 'reconcile',
        });
        reconciled.push({ id: claim.id, exchange_id: claim.exchange_id, outcome: 'succeeded', result: res });
      } catch (err) {
        reconciled.push({ id: claim.id, exchange_id: claim.exchange_id, outcome: 'conflict', error: String(err?.message || err) });
      }
      continue;
    }

    const punchConfirmedUnchanged = Boolean(
      punchRow && String(punchRow.source_type || '').trim().toUpperCase() !== 'APPROVE',
    );
    const listAuthoritativelyClean = Boolean(
      Array.isArray(attendanceList)
      && attendanceList.length > 0
      && !punchRow
      && isStale,
    );
    if (punchConfirmedUnchanged || listAuthoritativelyClean) {
      await releasePendingLateOffset(db, claim, 'reconciled_not_applied');
      reconciled.push({ id: claim.id, exchange_id: claim.exchange_id, outcome: 'released' });
    } else {
      reconciled.push({ id: claim.id, exchange_id: claim.exchange_id, outcome: 'still_pending' });
    }
  }

  return { reconciled };
}

export async function listEligibleLateRecordsForOrder(
  db,
  cfg,
  { userid, exchangeId, forceRefresh = false, fetchAttendanceFn, getUpdateDataFn, notifyFn = sendOrQueueNotify, now } = {},
) {
  if (await isExternalUser(db, userid)) {
    throw new LateOffsetError('external_user_not_supported', '外部活动账号暂不支持钉钉考勤自动抵扣', 403);
  }
  const nowMs = now ?? Date.now();
  await reconcilePendingLateOffsets(db, cfg, { userid, getUpdateDataFn, notifyFn, now: nowMs }).catch(() => {});

  const order = await loadOrderWithLateConfig(db, { userid, exchangeId });
  const settings = await getLateOffsetSettings(db);
  const win = computeLateOffsetWindow({
    now: nowMs,
    lookbackDays: settings.lookbackDays,
    currentMonthOnly: settings.currentMonthOnly,
  });

  const candidates = await fetchCachedUserLateRecords(db, cfg, {
    userid,
    fromDate: win.fromDate,
    toDate: win.toDate,
    forceRefresh,
    fetchAttendanceFn,
    now: nowMs,
  });

  const existingRows = await db.all(
    `SELECT work_date, punch_id, status FROM attendance_late_offsets
      WHERE userid = ? AND work_date >= ? AND status IN ('pending', 'succeeded')`,
    [userid, win.fromDate],
  );
  const usedKeys = new Set((existingRows || []).map((r) => `${r.work_date}:${r.punch_id}`));

  const records = candidates.map((rec) => {
    const alreadyOffset = usedKeys.has(`${rec.work_date}:${rec.punch_id}`);
    const exceedsLimit = rec.late_minutes > order.maxMinutes;
    return {
      ...rec,
      already_offset: alreadyOffset,
      eligible: !alreadyOffset && !exceedsLimit,
      ineligible_reason: alreadyOffset ? 'already_offset' : (exceedsLimit ? 'exceeds_limit' : null),
    };
  });

  return {
    exchange_id: order.exchangeId,
    product_id: order.productId,
    product_name: order.productName,
    max_minutes: order.maxMinutes,
    window_from: win.fromDate,
    window_to: win.toDate,
    lookback_days: win.lookbackDays,
    current_month_only: win.currentMonthOnly,
    records,
  };
}

export async function applyLateOffsetWithOrder(
  db,
  cfg,
  {
    userid,
    exchangeId,
    workDate,
    punchId,
    fetchAttendanceFn,
    approveCheckFn,
    getUpdateDataFn,
    notifyFn = sendOrQueueNotify,
    now,
  } = {},
) {
  if (await isExternalUser(db, userid)) {
    throw new LateOffsetError('external_user_not_supported', '外部活动账号暂不支持钉钉考勤自动抵扣', 403);
  }
  const targetDate = String(workDate || '').trim();
  const targetPunchId = String(punchId || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(targetDate) || !/^\d+$/.test(targetPunchId)) {
    throw new LateOffsetError('invalid_punch_target', '请选择有效的迟到记录', 400);
  }

  const nowMs = now ?? Date.now();
  // 先对账可能存在的陈旧/未决抵扣，若之前已实际生效则直接幂等返回或释放失败预占。
  const recOut = await reconcilePendingLateOffsets(db, cfg, {
    userid,
    exchangeId,
    getUpdateDataFn,
    notifyFn,
    now: nowMs,
  }).catch(() => ({ reconciled: [] }));
  const matchedReconciled = (recOut.reconciled || []).find(
    (item) => item.outcome === 'succeeded'
      && item.result
      && String(item.result.exchange_id) === String(exchangeId)
      && String(item.result.work_date) === targetDate
      && String(item.result.punch_id) === targetPunchId,
  );
  if (matchedReconciled) {
    return matchedReconciled.result;
  }

  const order = await loadOrderWithLateConfig(db, { userid, exchangeId });
  const settings = await getLateOffsetSettings(db);
  const win = computeLateOffsetWindow({
    now: nowMs,
    lookbackDays: settings.lookbackDays,
    currentMonthOnly: settings.currentMonthOnly,
  });
  if (targetDate < win.fromDate || targetDate > win.toDate) {
    throw new LateOffsetError('date_out_of_window', `仅支持抵扣 ${win.fromDate} 至 ${win.toDate} 期间的迟到记录`, 400);
  }

  // 每次抵扣都强制从钉钉实时拉取核验，不信任前端提交的时间或分钟数。
  const candidates = await fetchCachedUserLateRecords(db, cfg, {
    userid,
    fromDate: targetDate,
    toDate: targetDate,
    forceRefresh: true,
    fetchAttendanceFn,
    now: nowMs,
  });
  const matched = candidates.find((c) => c.work_date === targetDate && c.punch_id === targetPunchId);
  if (!matched) {
    throw new LateOffsetError('late_record_not_found', '未找到对应的有效迟到打卡记录，可能已被修正或非迟到状态', 404);
  }
  if (matched.late_minutes > order.maxMinutes) {
    throw new LateOffsetError(
      'exceeds_voucher_limit',
      `该次迟到 ${matched.late_minutes} 分钟，超出「${order.productName}」最高 ${order.maxMinutes} 分钟上限`,
      400,
    );
  }

  // 第一阶段事务：按「redeems → attendance_reward_slot」顺序加锁并预占 pending 记录，
  // 防止与扫码核销、二手转售或早起打卡奖励并发竞态。
  let claim = null;
  await db.transaction(async (tx) => {
    const locked = await tx.get(
      `SELECT r.exchange_id, r.userid, r.fulfilled_at,
              CASE WHEN l.listing_id IS NOT NULL THEN 1 ELSE 0 END AS is_listed
         FROM redeems r
         LEFT JOIN mall_order_listings l ON l.exchange_id = r.exchange_id AND l.status = 'active'
        WHERE r.exchange_id = ?
        LIMIT 1
        FOR UPDATE OF r`,
      [order.exchangeId],
    );
    if (!locked || String(locked.userid) !== String(userid)) {
      throw new LateOffsetError('order_not_found', '订单不存在', 404);
    }
    if (locked.fulfilled_at !== null && locked.fulfilled_at !== undefined) {
      throw new LateOffsetError('order_already_fulfilled', '该订单已核销', 409);
    }
    if (Number(locked.is_listed || 0) === 1) {
      throw new LateOffsetError('order_listed_in_market', '该订单正在市场上架，请先下架后再抵扣', 409);
    }

    await lockAttendanceRewardSlot(tx, { userid, work_date: matched.work_date });

    try {
      const inserted = await tx.get(
        `INSERT INTO attendance_late_offsets(
          exchange_id, userid, product_id, product_name, max_minutes,
          work_date, punch_id, plan_check_time, original_check_time, late_minutes,
          original_time_result, dingtalk_approve_id, status
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
        RETURNING id`,
        [
          order.exchangeId,
          userid,
          order.productId,
          order.productName,
          order.maxMinutes,
          matched.work_date,
          matched.punch_id,
          matched.plan_check_time,
          matched.user_check_time,
          matched.late_minutes,
          matched.time_result,
          order.exchangeId,
        ],
      );
      claim = {
        id: inserted?.id ?? null,
        exchange_id: order.exchangeId,
        userid,
        product_id: order.productId,
        product_name: order.productName,
        max_minutes: order.maxMinutes,
        work_date: matched.work_date,
        punch_id: matched.punch_id,
        plan_check_time: matched.plan_check_time,
        original_check_time: matched.user_check_time,
        late_minutes: matched.late_minutes,
        dingtalk_approve_id: order.exchangeId,
        dingtalk_request_id: null,
      };
    } catch (err) {
      if (String(err?.code || '') === '23505') {
        throw new LateOffsetError('duplicate_offset', '该订单或该条迟到记录已抵扣，请勿重复操作', 409);
      }
      throw err;
    }
  });

  // 第二阶段：调用钉钉通知补卡通过。
  // 仅当钉钉返回明确业务拒绝（definitive=true）时才释放预占；
  // 网络断开、超时、解析异常或缺少明确 errcode 时保留 pending 预占，等待 getupdatedata 对账。
  const baseUrl = String(cfg?.serverBaseUrl || 'https://b.achord.cn').replace(/\/+$/, '');
  const dingtalkPayload = {
    userid,
    work_date: matched.work_date,
    punch_id: Number(matched.punch_id),
    punch_check_time: matched.plan_check_time,
    user_check_time: matched.plan_check_time,
    approve_id: order.exchangeId,
    jump_url: `${baseUrl}/mall?tab=orders`,
    tag_name: 'BOB币迟到券抵扣',
  };

  let dtResult;
  try {
    const caller = approveCheckFn || ((p) => defaultCallDingtalkApproveCheck(db, cfg, p));
    dtResult = await caller(dingtalkPayload);
    if (!dtResult || dtResult.ok !== true) {
      throw new LateOffsetError(
        'dingtalk_approve_check_ambiguous',
        '钉钉考勤未返回明确确认，状态待确认，请稍后刷新查看',
        502,
        { definitive: false },
      );
    }
  } catch (err) {
    if (err instanceof LateOffsetError && err.definitive === true) {
      if (claim?.id != null) {
        await releasePendingLateOffset(db, claim, err.message).catch(() => {});
      }
      throw err;
    }
    if (claim?.id != null) {
      await db.run(
        `UPDATE attendance_late_offsets SET error_message = ? WHERE id = ? AND status = 'pending'`,
        [`ambiguous:${String(err?.message || err)}`.slice(0, 500), claim.id],
      ).catch(() => {});
    }
    throw new LateOffsetError(
      'dingtalk_approve_check_uncertain',
      '钉钉考勤响应超时或状态待确认，该迟到券已暂锁保护，请稍后刷新订单查看结果',
      503,
      { definitive: false },
    );
  }

  // 第三阶段事务：钉钉明确确认成功后原子完成核销与抵扣落盘。
  try {
    return await finalizeConfirmedLateOffset(db, cfg, {
      claim,
      requestId: dtResult?.requestId || null,
      notifyFn,
      now: Date.now(),
      source: 'apply',
    });
  } catch (err) {
    if (err instanceof LateOffsetError && err.code === 'order_state_conflict') {
      throw err;
    }
    if (claim?.id != null) {
      await db.run(
        `UPDATE attendance_late_offsets
            SET dingtalk_request_id = COALESCE(?, dingtalk_request_id),
                error_message = ?
          WHERE id = ? AND status = 'pending'`,
        [dtResult?.requestId || null, `finalize_failed:${String(err?.message || err)}`.slice(0, 500), claim.id],
      ).catch(() => {});
    }
    throw new LateOffsetError(
      'late_offset_finalize_pending',
      '钉钉考勤已修正，订单核销同步中，请稍后刷新订单查看结果',
      503,
      { definitive: false },
    );
  }
}

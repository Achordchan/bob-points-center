// 迟到券自动抵扣钉钉考勤服务。
// 流程：校验待核销迟到券 → 查询钉钉近期迟到上班卡（仅 Late/SeriousLate，不含缺卡）→
// 预占防重记录 → 调用钉钉 topapi/attendance/approve/check 写回准点打卡 →
// 钉钉成功后原子核销订单、写审计日志、发送 BOB 币机器人私聊回执。
import { getAccessToken } from './dingtalkService.js';
import { getDingtalkConnectionSettings, applyDingtalkConnectionSettings, getLateOffsetSettings } from './systemSettings.js';
import { getUserName, sendOrQueueNotify } from './notifyOpsService.js';
import { isExternalUser } from './externalAccountService.js';
import { safeAppendAuditLog } from './auditLogService.js';

const CST_OFFSET_MS = 8 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;
const LIST_CACHE_TTL_MS = 60 * 1000;
const ELIGIBLE_LATE_RESULTS = new Set(['Late', 'SeriousLate']);

const userLateListCache = new Map();

export class LateOffsetError extends Error {
  constructor(code, message, status = 400) {
    super(message || code);
    this.code = code;
    this.status = status;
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

export function clearLateOffsetCache(userid) {
  if (userid) {
    userLateListCache.delete(String(userid));
  } else {
    userLateListCache.clear();
  }
}

async function resolveEffectiveDingtalkCfg(db, cfg) {
  const dtSettings = await getDingtalkConnectionSettings(db, cfg);
  return applyDingtalkConnectionSettings(cfg, dtSettings);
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
      const data = await resp.json();
      if (!resp.ok || (data?.errcode && Number(data.errcode) !== 0)) {
        const code = Number(data?.errcode || 0);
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

async function defaultCallDingtalkApproveCheck(db, cfg, payload) {
  const effCfg = await resolveEffectiveDingtalkCfg(db, cfg);
  const token = await getAccessToken(effCfg);
  const resp = await fetch(`https://oapi.dingtalk.com/topapi/attendance/approve/check?access_token=${encodeURIComponent(token)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await resp.json();
  if (!resp.ok || (data?.errcode && Number(data.errcode) !== 0)) {
    const code = Number(data?.errcode || 0);
    const rawMsg = String(data?.errmsg || `HTTP ${resp.status}`);
    throw new LateOffsetError('dingtalk_approve_check_failed', humanizeDingtalkError(code, rawMsg, '钉钉考勤修正失败'), 502);
  }
  return {
    ok: true,
    requestId: data?.request_id ? String(data.request_id) : '',
  };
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
            CASE WHEN l.listing_id IS NOT NULL THEN 1 ELSE 0 END AS is_listed
       FROM redeems r
       LEFT JOIN mall_products p ON p.product_id = r.product_id
       LEFT JOIN mall_order_listings l ON l.exchange_id = r.exchange_id AND l.status = 'active'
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

async function fetchCachedUserLateRecords(db, cfg, { userid, fromDate, toDate, forceRefresh = false, fetchAttendanceFn }) {
  const cacheKey = `${userid}:${fromDate}:${toDate}`;
  const now = Date.now();
  if (!forceRefresh && !fetchAttendanceFn) {
    const cached = userLateListCache.get(cacheKey);
    if (cached && now - cached.at < LIST_CACHE_TTL_MS) {
      return cached.records;
    }
  }
  const fetcher = fetchAttendanceFn || ((args) => defaultFetchDingtalkAttendance(db, cfg, args));
  const raw = await fetcher({ userid, fromDate, toDate });
  const normalized = normalizeLateCandidates(raw, { fromDate, toDate });
  if (!fetchAttendanceFn) {
    userLateListCache.set(cacheKey, { at: now, records: normalized });
  }
  return normalized;
}

export async function listEligibleLateRecordsForOrder(db, cfg, { userid, exchangeId, forceRefresh = false, fetchAttendanceFn, now } = {}) {
  if (await isExternalUser(db, userid)) {
    throw new LateOffsetError('external_user_not_supported', '外部活动账号暂不支持钉钉考勤自动抵扣', 403);
  }
  const order = await loadOrderWithLateConfig(db, { userid, exchangeId });
  const settings = await getLateOffsetSettings(db);
  const win = computeLateOffsetWindow({
    now: now ?? Date.now(),
    lookbackDays: settings.lookbackDays,
    currentMonthOnly: settings.currentMonthOnly,
  });

  const candidates = await fetchCachedUserLateRecords(db, cfg, {
    userid,
    fromDate: win.fromDate,
    toDate: win.toDate,
    forceRefresh,
    fetchAttendanceFn,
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
  { userid, exchangeId, workDate, punchId, fetchAttendanceFn, approveCheckFn, notifyFn = sendOrQueueNotify, now } = {},
) {
  if (await isExternalUser(db, userid)) {
    throw new LateOffsetError('external_user_not_supported', '外部活动账号暂不支持钉钉考勤自动抵扣', 403);
  }
  const targetDate = String(workDate || '').trim();
  const targetPunchId = String(punchId || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(targetDate) || !/^\d+$/.test(targetPunchId)) {
    throw new LateOffsetError('invalid_punch_target', '请选择有效的迟到记录', 400);
  }

  const order = await loadOrderWithLateConfig(db, { userid, exchangeId });
  const settings = await getLateOffsetSettings(db);
  const win = computeLateOffsetWindow({
    now: now ?? Date.now(),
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

  // 第一阶段事务：锁订单并预占一条 pending 抵扣记录，防并发双花/重复抵扣。
  let claimId = null;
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
      claimId = inserted?.id ?? null;
    } catch (err) {
      if (String(err?.code || '') === '23505') {
        throw new LateOffsetError('duplicate_offset', '该订单或该条迟到记录已抵扣，请勿重复操作', 409);
      }
      throw err;
    }
  });

  // 第二阶段：调用钉钉通知补卡通过，失败则释放预占记录且绝不核销订单。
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
  } catch (err) {
    if (claimId !== null) {
      await db.run(
        `UPDATE attendance_late_offsets SET status = 'failed', error_message = ? WHERE id = ?`,
        [String(err?.message || err).slice(0, 500), claimId],
      ).catch(() => {});
    }
    throw err instanceof LateOffsetError
      ? err
      : new LateOffsetError('dingtalk_approve_check_failed', String(err?.message || err), 502);
  }

  // 第三阶段事务：钉钉确认成功后原子完成核销与抵扣落盘。
  const completedAt = Math.floor(Date.now() / 1000);
  await db.transaction(async (tx) => {
    await tx.run(
      `UPDATE attendance_late_offsets
          SET status = 'succeeded', dingtalk_request_id = ?, completed_at = ?, error_message = NULL
        WHERE id = ?`,
      [dtResult?.requestId || null, completedAt, claimId],
    );
    await tx.run(
      `UPDATE redeems
          SET fulfilled_at = ?, fulfilled_by = 'system:late_offset', fulfilled_name = '迟到券自动核销'
        WHERE exchange_id = ? AND fulfilled_at IS NULL`,
      [completedAt, order.exchangeId],
    );
  });

  clearLateOffsetCache(userid);

  const userName = await getUserName(db, userid).catch(() => userid);
  await safeAppendAuditLog(db, {
    eventType: 'late_offset_apply',
    actorType: 'web',
    actorId: userid,
    actorName: userName,
    method: 'POST',
    path: `/mall/orders/${order.exchangeId}/late-offset`,
    statusCode: 200,
    message: `迟到券自动抵扣：${order.productName} 抵扣 ${matched.work_date}（迟到 ${matched.late_minutes} 分钟）`,
    payload: {
      exchange_id: order.exchangeId,
      product_id: order.productId,
      product_name: order.productName,
      work_date: matched.work_date,
      punch_id: matched.punch_id,
      original_check_time: matched.user_check_time,
      plan_check_time: matched.plan_check_time,
      late_minutes: matched.late_minutes,
      dingtalk_request_id: dtResult?.requestId || null,
    },
  });

  // 异步推送 BOB 币机器人私聊回执，不阻塞接口返回。
  if (typeof notifyFn === 'function') {
    Promise.resolve(
      notifyFn({
        db,
        cfg,
        userid,
        event: 'late_offset',
        vars: {
          name: userName || userid,
          product_name: order.productName,
          work_date: matched.work_date,
          original_check_time: matched.user_check_time.slice(11, 16),
          plan_check_time: matched.plan_check_time.slice(11, 16),
          late_minutes: matched.late_minutes,
          exchange_id: order.exchangeId,
        },
        fallbackTitle: `【BOB币中心】迟到券已自动核销 ${userName || userid}`,
        fallbackContent:
          `商品：${order.productName}\n` +
          `抵扣日期：${matched.work_date}\n` +
          `原打卡：${matched.user_check_time.slice(11, 16)}（迟到 ${matched.late_minutes} 分钟）\n` +
          `已修正为：${matched.plan_check_time.slice(11, 16)} 正常\n` +
          `订单号：${order.exchangeId}`,
      }),
    ).catch(() => {});
  }

  return {
    exchange_id: order.exchangeId,
    product_name: order.productName,
    work_date: matched.work_date,
    punch_id: matched.punch_id,
    plan_check_time: matched.plan_check_time,
    original_check_time: matched.user_check_time,
    late_minutes: matched.late_minutes,
    completed_at: completedAt,
    status: 'fulfilled',
  };
}

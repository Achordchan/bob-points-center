// 迟到券自动抵扣钉钉考勤服务。
// 流程：校验待核销迟到券 → 对账未决预占 → 查询钉钉近期迟到上班卡（仅 Late/SeriousLate，不含缺卡）→
// 预占防重记录（锁订单、复查挂单、锁商品配置、复查窗口与考勤奖励槽位）→ 在租约截止前调用钉钉 topapi/attendance/approve/check →
// 明确确认成功后原子核销订单、写审计日志、发送 BOB 币机器人私聊回执；
// 派发前失败（如鉴权/租约前置超时）直接释放预占；派发后不确定失败保留预占，由 getupdatedata 核验 approve_id 与打卡已转 Normal 后对账收口。
import { getAccessToken, paceDingtalkRequest } from './dingtalkService.js';
import { getDingtalkConnectionSettings, applyDingtalkConnectionSettings, getLateOffsetSettings } from './systemSettings.js';
import { getUserName, sendOrQueueNotify } from './notifyOpsService.js';
import { isExternalUser } from './externalAccountService.js';
import { safeAppendAuditLog } from './auditLogService.js';
import { lockAttendanceRewardSlot } from './attendanceRewardService.js';

const CST_OFFSET_MS = 8 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;
const LIST_CACHE_TTL_MS = 60 * 1000;
const LIST_CACHE_MAX_ENTRIES = 500;
const RECONCILE_ATTEMPT_CACHE_MAX = 2000;
// 整个外部审批阶段（含配置读取、token 获取与补卡提交）受总截止时间约束，
// 且严格小于 60 秒租约（预留 >= 15 秒安全边界），避免跨实例租约过期后仍发出补卡请求。
const DINGTALK_APPROVE_TIMEOUT_MS = 15 * 1000;
const APPROVAL_OPERATION_DEADLINE_MS = 30 * 1000;
const APPROVAL_LEASE_SAFETY_MARGIN_MS = 15 * 1000;
const DINGTALK_QUERY_TIMEOUT_MS = 10 * 1000;
const DINGTALK_RECONCILE_TIMEOUT_MS = 5 * 1000;
const DEFAULT_STALE_PENDING_SECONDS = 60;
const ELIGIBLE_LATE_RESULTS = new Set(['Late', 'SeriousLate']);

const userLateListCache = new Map();
// 记录本进程正在执行外部 approve/check 的 claim id，防止并发对账误释放进行中的预占。
const inFlightClaimIds = new Set();
// 记录各 pending claim 最近一次外部对账时间，避免在有界查询配额下靠后的 claim 长期饥饿。
const lastReconcileAttemptAt = new Map();

export class LateOffsetError extends Error {
  constructor(code, message, status = 400, { definitive = false, preDispatch = false } = {}) {
    super(message || code);
    this.code = code;
    this.status = status;
    this.definitive = Boolean(definitive);
    this.preDispatch = Boolean(preDispatch);
  }
}

// 仅持久化已知安全的错误码/类别，绝不把可能包含上游响应体的原始 err.message 写入数据库与备份文件。
export function sanitizePersistedOffsetError(err, prefix = '') {
  let code = 'unknown_error';
  if (err instanceof LateOffsetError && err.code && /^[A-Za-z0-9_.:-]{1,64}$/.test(String(err.code))) {
    code = String(err.code);
  } else if (err && typeof err === 'object') {
    const rawCode = err.code !== undefined && err.code !== null ? String(err.code) : '';
    const rawName = err.name !== undefined && err.name !== null ? String(err.name) : '';
    if (/^[A-Za-z0-9_.:-]{1,64}$/.test(rawCode)) {
      code = rawCode;
    } else if (/^[A-Za-z0-9_.-]{1,64}$/.test(rawName)) {
      code = rawName;
    }
  }
  const combined = prefix ? `${prefix}${code}` : code;
  return combined.slice(0, 120);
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

function parsePositiveTimestamp(raw) {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// 统一校验规范的正安全整数 punch_id（拒绝 0、负数、前导零、超出安全整数范围及非数字）。
export function parseCanonicalPunchId(raw) {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 ? String(raw) : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^[1-9]\d*$/.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n > 0 ? String(n) : null;
  }
  return null;
}

export function computeLateMinutes(baseCheckTimeMs, userCheckTimeMs) {
  const base = parsePositiveTimestamp(baseCheckTimeMs);
  const actual = parsePositiveTimestamp(userCheckTimeMs);
  if (base === null || actual === null || actual <= base) return 0;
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

function recordReconcileAttempt(claimId, atMs = Date.now()) {
  if (claimId === null || claimId === undefined) return;
  const key = String(claimId);
  if (lastReconcileAttemptAt.has(key)) lastReconcileAttemptAt.delete(key);
  lastReconcileAttemptAt.set(key, atMs);
  while (lastReconcileAttemptAt.size > RECONCILE_ATTEMPT_CACHE_MAX) {
    const oldest = lastReconcileAttemptAt.keys().next().value;
    if (oldest === undefined) break;
    lastReconcileAttemptAt.delete(oldest);
  }
}

function clearReconcileAttempt(claimId) {
  if (claimId === null || claimId === undefined) return;
  lastReconcileAttemptAt.delete(String(claimId));
}

export function resetReconcileAttemptOrder() {
  lastReconcileAttemptAt.clear();
}

async function resolveEffectiveDingtalkCfg(db, cfg) {
  const dtSettings = await getDingtalkConnectionSettings(db, cfg);
  return applyDingtalkConnectionSettings(cfg, dtSettings);
}

// 仅在截止前才调用工厂函数启动异步工作；若超时先触发，为进行中的 promise 挂空 catch 防止未捕获拒绝拖垮进程。
export async function raceWithDeadline(startOperation, deadlineMs, makeTimeoutError) {
  const remaining = Number(deadlineMs) - Date.now();
  if (remaining <= 0) {
    throw makeTimeoutError();
  }
  let opPromise;
  try {
    opPromise = Promise.resolve().then(() => startOperation());
  } catch (err) {
    throw err;
  }
  let timerId = null;
  let timedOut = false;
  try {
    return await Promise.race([
      opPromise,
      new Promise((_resolve, reject) => {
        timerId = setTimeout(() => {
          timedOut = true;
          reject(makeTimeoutError());
        }, remaining);
      }),
    ]);
  } finally {
    if (timerId) clearTimeout(timerId);
    if (timedOut) {
      opPromise.catch(() => {});
    }
  }
}

// 严格解析钉钉 errcode：仅接受安全整数或纯整数字符串，拒绝 false / [] / 空白字符串 / null 等隐式转为 0 的畸形值。
export function parseExplicitErrcode(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  if (!Object.prototype.hasOwnProperty.call(data, 'errcode')) return null;
  const raw = data.errcode;
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) ? raw : null;
  }
  if (typeof raw === 'string' && /^-?\d+$/.test(raw)) {
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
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
  const errcode = parseExplicitErrcode(data);
  if (errcode !== null && errcode !== 0) {
    const rawMsg = String(data.errmsg || `HTTP ${status}`);
    throw new LateOffsetError(
      'dingtalk_approve_check_failed',
      humanizeDingtalkError(errcode, rawMsg, '钉钉考勤修正失败'),
      502,
      { definitive: true },
    );
  }
  if (!respOk || errcode !== 0) {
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

function buildTimeoutSignal(timeoutMs) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' && Number(timeoutMs) > 0) {
    return AbortSignal.timeout(Number(timeoutMs));
  }
  return undefined;
}

function isConfirmedPendingMarker(errorMessage) {
  const s = String(errorMessage || '');
  return s.startsWith('confirmed:') || s.startsWith('finalize_failed:');
}

function isTimeoutOrAbortError(err) {
  const name = String(err?.name || '');
  const code = String(err?.code || '');
  return name === 'TimeoutError' || name === 'AbortError' || code === 'ABORT_ERR' || code === 'UND_ERR_HEADERS_TIMEOUT';
}

export async function defaultFetchDingtalkAttendance(
  db,
  cfg,
  {
    userid,
    fromDate,
    toDate,
    timeoutMs = DINGTALK_QUERY_TIMEOUT_MS,
    deadlineMs = Date.now() + timeoutMs,
    getAccessTokenFn = getAccessToken,
    paceFn = paceDingtalkRequest,
  },
) {
  const effectiveDeadline = Number.isFinite(Number(deadlineMs))
    ? Number(deadlineMs)
    : Date.now() + Number(timeoutMs || DINGTALK_QUERY_TIMEOUT_MS);
  const makeQueryTimeoutError = () => new LateOffsetError(
    'dingtalk_attendance_query_failed',
    '查询钉钉考勤超时，请稍后重试或使用核销二维码',
    504,
  );

  // 配置读取、token 获取、全局 QPS 限速槽位与每次分块拉取均纳入有限截止时间与统一错误翻译。
  let effCfg;
  let token;
  try {
    effCfg = await raceWithDeadline(() => resolveEffectiveDingtalkCfg(db, cfg), effectiveDeadline, makeQueryTimeoutError);
    token = await raceWithDeadline(() => getAccessTokenFn(effCfg), effectiveDeadline, makeQueryTimeoutError);
  } catch (err) {
    if (err instanceof LateOffsetError) throw err;
    if (isTimeoutOrAbortError(err)) throw makeQueryTimeoutError();
    throw new LateOffsetError(
      'dingtalk_attendance_query_failed',
      '查询钉钉考勤失败，请稍后重试或使用核销二维码',
      502,
    );
  }
  const chunks = splitDateChunks(fromDate, toDate, 7);
  const all = [];
  for (const chunk of chunks) {
    let offset = 0;
    const limit = 50;
    while (offset < 200) {
      let resp;
      let text;
      try {
        await raceWithDeadline(() => paceFn({ deadlineMs: effectiveDeadline }), effectiveDeadline, makeQueryTimeoutError);
        const remaining = effectiveDeadline - Date.now();
        if (remaining <= 50) {
          throw makeQueryTimeoutError();
        }
        const fetchTimeout = Math.max(50, Math.min(Number(timeoutMs) || DINGTALK_QUERY_TIMEOUT_MS, remaining));
        resp = await fetch(`https://oapi.dingtalk.com/attendance/list?access_token=${encodeURIComponent(token)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: buildTimeoutSignal(fetchTimeout),
          body: JSON.stringify({
            workDateFrom: chunk.from,
            workDateTo: chunk.to,
            userIdList: [userid],
            offset,
            limit,
          }),
        });
        text = await raceWithDeadline(() => resp.text(), effectiveDeadline, makeQueryTimeoutError);
      } catch (err) {
        if (err instanceof LateOffsetError) throw err;
        if (isTimeoutOrAbortError(err)) throw makeQueryTimeoutError();
        throw new LateOffsetError(
          'dingtalk_attendance_query_failed',
          '查询钉钉考勤失败，请稍后重试或使用核销二维码',
          502,
        );
      }
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = null; }
      const errcode = parseExplicitErrcode(data);
      if (!resp.ok || errcode !== 0) {
        const code = errcode !== null ? errcode : 0;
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

export async function defaultCallDingtalkApproveCheck(
  db,
  cfg,
  payload,
  {
    timeoutMs = DINGTALK_APPROVE_TIMEOUT_MS,
    deadlineMs = Date.now() + APPROVAL_OPERATION_DEADLINE_MS,
    claimId = null,
    getAccessTokenFn = getAccessToken,
    paceFn = paceDingtalkRequest,
  } = {},
) {
  const makePreDispatchExpiredError = () => new LateOffsetError(
    'dingtalk_approve_lease_expired',
    '钉钉考勤鉴权或准备超时，未提交修正，请稍后重试',
    503,
    { definitive: true, preDispatch: true },
  );

  let token;
  let fetchTimeout;
  try {
    // 配置读取、token 获取、状态复查与共享 QPS 限速排队全部纳入租约截止时间；
    // 在此阶段任何失败均发生在派发 approve/check 之前（preDispatch=true），可安全释放预占。
    const effCfg = await raceWithDeadline(() => resolveEffectiveDingtalkCfg(db, cfg), deadlineMs, makePreDispatchExpiredError);
    token = await raceWithDeadline(() => getAccessTokenFn(effCfg), deadlineMs, makePreDispatchExpiredError);

    const remainingBeforeDispatch = Number(deadlineMs) - Date.now();
    if (remainingBeforeDispatch <= 500) {
      throw makePreDispatchExpiredError();
    }
    if (claimId !== null && claimId !== undefined) {
      const liveClaim = await raceWithDeadline(
        () => db.get(`SELECT status FROM attendance_late_offsets WHERE id = ? LIMIT 1`, [claimId]),
        deadlineMs,
        makePreDispatchExpiredError,
      );
      if (!liveClaim || String(liveClaim.status || '') !== 'pending') {
        throw new LateOffsetError(
          'claim_already_released',
          '该抵扣预占状态已变更，未向钉钉提交请求',
          409,
          { definitive: false, preDispatch: true },
        );
      }
    }
    await raceWithDeadline(() => paceFn({ deadlineMs }), deadlineMs, makePreDispatchExpiredError);
    const finalRemaining = Number(deadlineMs) - Date.now();
    if (finalRemaining <= 500) {
      throw makePreDispatchExpiredError();
    }
    fetchTimeout = Math.max(500, Math.min(Number(timeoutMs) || DINGTALK_APPROVE_TIMEOUT_MS, finalRemaining));
  } catch (err) {
    if (err instanceof LateOffsetError && err.code === 'claim_already_released') {
      throw err;
    }
    if (err instanceof LateOffsetError && err.preDispatch) {
      throw err;
    }
    throw new LateOffsetError(
      'dingtalk_pre_dispatch_failed',
      '钉钉考勤鉴权失败，未提交修正，请稍后重试或使用核销二维码',
      502,
      { definitive: true, preDispatch: true },
    );
  }

  // 一旦进入 fetch，外部请求已派发：此后网络断开、超时或缺少明确 errcode 均视为待确认（definitive=false）。
  const resp = await fetch(`https://oapi.dingtalk.com/topapi/attendance/approve/check?access_token=${encodeURIComponent(token)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: buildTimeoutSignal(fetchTimeout),
    body: JSON.stringify(payload),
  });
  const text = await resp.text();
  return parseDingtalkApproveCheckResponse(resp.ok, resp.status, text);
}

export async function defaultFetchDingtalkUpdateData(
  db,
  cfg,
  {
    userid,
    workDate,
    timeoutMs = DINGTALK_RECONCILE_TIMEOUT_MS,
    deadlineMs = Date.now() + timeoutMs,
    getAccessTokenFn = getAccessToken,
    paceFn = paceDingtalkRequest,
  },
) {
  const effectiveDeadline = Number.isFinite(Number(deadlineMs)) ? Number(deadlineMs) : Date.now() + Number(timeoutMs || DINGTALK_RECONCILE_TIMEOUT_MS);
  const makeBudgetError = () => new LateOffsetError('dingtalk_reconcile_timeout', '对账钉钉考勤超时', 504);

  // 配置读取、token 获取与共享 QPS 限速槽位同样纳入对账预算截止时间，避免慢鉴权拖垮弹窗与订单列表响应。
  let effCfg;
  let token;
  try {
    effCfg = await raceWithDeadline(() => resolveEffectiveDingtalkCfg(db, cfg), effectiveDeadline, makeBudgetError);
    token = await raceWithDeadline(() => getAccessTokenFn(effCfg), effectiveDeadline, makeBudgetError);
  } catch (err) {
    if (err instanceof LateOffsetError) throw err;
    if (isTimeoutOrAbortError(err)) throw makeBudgetError();
    throw new LateOffsetError('dingtalk_reconcile_query_failed', '对账钉钉考勤状态失败', 502);
  }

  let resp;
  let text;
  try {
    await raceWithDeadline(() => paceFn({ deadlineMs: effectiveDeadline }), effectiveDeadline, makeBudgetError);
    const remaining = effectiveDeadline - Date.now();
    if (remaining <= 50) {
      throw makeBudgetError();
    }
    const fetchTimeout = Math.max(50, Math.min(Number(timeoutMs) || DINGTALK_RECONCILE_TIMEOUT_MS, remaining));
    resp = await fetch(`https://oapi.dingtalk.com/topapi/attendance/getupdatedata?access_token=${encodeURIComponent(token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: buildTimeoutSignal(fetchTimeout),
      body: JSON.stringify({
        userid: String(userid),
        work_date: `${String(workDate).slice(0, 10)} 00:00:00`,
      }),
    });
    text = await raceWithDeadline(() => resp.text(), effectiveDeadline, makeBudgetError);
  } catch (err) {
    if (err instanceof LateOffsetError) throw err;
    if (isTimeoutOrAbortError(err)) throw makeBudgetError();
    throw new LateOffsetError('dingtalk_reconcile_query_failed', '对账钉钉考勤状态失败', 502);
  }
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  const errcode = parseExplicitErrcode(data);
  if (!resp.ok || errcode !== 0 || !data?.result || typeof data.result !== 'object') {
    const code = errcode !== null ? errcode : 0;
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

    // 严格要求三项时间戳均为正整数毫秒、实际打卡晚于计划打卡，且 planId 为规范正安全整数。
    const workDateMs = parsePositiveTimestamp(r.workDate);
    const baseMs = parsePositiveTimestamp(r.baseCheckTime);
    const userMs = parsePositiveTimestamp(r.userCheckTime);
    const punchId = parseCanonicalPunchId(r.planId);
    if (workDateMs === null || baseMs === null || userMs === null || userMs <= baseMs || !punchId) continue;

    const lateMinutes = computeLateMinutes(baseMs, userMs);
    if (lateMinutes <= 0) continue;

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
      late_minutes: lateMinutes,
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
  if (!enabled || !Number.isInteger(maxMinutes) || maxMinutes < 1 || maxMinutes > 240) {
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
    // 加锁顺序与预约/清理一致：先单独锁 redeems，再另起语句查上架状态，确保 READ COMMITTED 看到等锁期间新提交的挂单。
    const lockedOrder = await tx.get(
      `SELECT exchange_id, userid, fulfilled_at, fulfilled_by
         FROM redeems
        WHERE exchange_id = ?
        LIMIT 1
        FOR UPDATE`,
      [claim.exchange_id],
    );
    const activeListing = lockedOrder
      ? await tx.get(
          `SELECT listing_id FROM mall_order_listings WHERE exchange_id = ? AND status = 'active' LIMIT 1`,
          [claim.exchange_id],
        )
      : null;
    await lockAttendanceRewardSlot(tx, { userid: claim.userid, work_date: claim.work_date });
    const lockedClaim = await tx.get(
      `SELECT * FROM attendance_late_offsets WHERE id = ? LIMIT 1 FOR UPDATE`,
      [claim.id],
    );
    if (!lockedClaim) {
      throw new LateOffsetError('claim_not_found', '抵扣记录不存在', 404);
    }
    // 校验完整业务身份，防止并发覆盖恢复后旧对账结果误操作同 ID 的另一条预占或订单。
    const sameClaimIdentity = String(lockedClaim.exchange_id || '') === String(claim.exchange_id || '')
      && String(lockedClaim.userid || '') === String(claim.userid || '')
      && String(lockedClaim.work_date || '') === String(claim.work_date || '')
      && String(lockedClaim.punch_id || '') === String(claim.punch_id || '')
      && String(lockedClaim.dingtalk_approve_id || '') === String(claim.dingtalk_approve_id || '');
    if (!sameClaimIdentity) {
      throw new LateOffsetError('claim_identity_mismatch', '该抵扣记录已变更，已放弃过期对账写入', 409);
    }
    const currentStatus = String(lockedClaim.status || '');
    if (currentStatus === 'succeeded') {
      return {
        alreadySucceeded: true,
        releasedConflict: false,
        conflictReason: lockedClaim.error_message && String(lockedClaim.error_message).startsWith('order_conflict:')
          ? String(lockedClaim.error_message)
          : null,
        completedAt: Number(lockedClaim.completed_at || completedAt),
      };
    }
    // 只允许 pending -> succeeded；若预占已被释放(failed)，绝不复活或二次消费订单。
    if (currentStatus !== 'pending') {
      return {
        alreadySucceeded: false,
        releasedConflict: true,
        conflictReason: `claim_status_${currentStatus || 'unknown'}`,
        completedAt,
      };
    }

    let conflictReason = null;
    if (!lockedOrder) {
      conflictReason = 'order_conflict:order_missing';
    } else if (String(lockedOrder.userid || '') !== String(claim.userid || '')) {
      conflictReason = 'order_conflict:owner_changed';
    } else if (activeListing) {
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
              dingtalk_request_id = COALESCE(NULLIF(dingtalk_request_id, ''), ?),
              completed_at = ?,
              error_message = ?
        WHERE id = ?
          AND exchange_id = ?
          AND userid = ?
          AND work_date = ?
          AND punch_id = ?
          AND dingtalk_approve_id = ?
          AND status = 'pending'`,
      [
        requestId || claim.dingtalk_request_id || null,
        completedAt,
        conflictReason,
        claim.id,
        claim.exchange_id,
        claim.userid,
        claim.work_date,
        claim.punch_id,
        claim.dingtalk_approve_id,
      ],
    );

    return { alreadySucceeded: false, releasedConflict: false, conflictReason, completedAt };
  });

  clearLateOffsetCache(claim.userid);
  clearReconcileAttempt(claim.id);

  if (txResult.releasedConflict) {
    const userName = await getUserName(db, claim.userid).catch(() => claim.userid);
    await safeAppendAuditLog(db, {
      eventType: 'late_offset_conflict',
      actorType: source === 'reconcile' ? 'system' : 'web',
      actorId: claim.userid,
      actorName: userName,
      method: 'POST',
      path: `/mall/orders/${claim.exchange_id}/late-offset`,
      statusCode: 409,
      message: `迟到券抵扣对账冲突（${txResult.conflictReason}）：原预占已释放，拒绝覆盖或消费订单`,
      payload: {
        exchange_id: claim.exchange_id,
        claim_id: claim.id,
        userid: claim.userid,
        work_date: claim.work_date,
        punch_id: claim.punch_id,
        conflict_reason: txResult.conflictReason,
        source,
      },
    });
    throw new LateOffsetError(
      'claim_already_released',
      '该抵扣预占已释放，无法继续落盘，请联系管理员核对或重新发起',
      409,
    );
  }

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

// 在进入可能等待订单锁的核销落盘事务前，带有限次重试持久写入确认标记（confirmed:），
// 并显式校验更新结果，防止瞬时写失败或跨实例陈旧对账误释放已获钉钉确认的预占。
async function persistConfirmedMarker(
  db,
  claim,
  { requestId = null, marker = 'confirmed:dingtalk_approved', maxAttempts = 3 } = {},
) {
  if (claim?.id === null || claim?.id === undefined) {
    return { persisted: false, alreadySucceeded: false };
  }
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const res = await db.run(
        `UPDATE attendance_late_offsets
            SET dingtalk_request_id = COALESCE(NULLIF(dingtalk_request_id, ''), ?),
                error_message = CASE
                  WHEN COALESCE(error_message, '') LIKE 'finalize_failed:%' THEN error_message
                  ELSE ?
                END
          WHERE id = ?
            AND exchange_id = ?
            AND userid = ?
            AND work_date = ?
            AND punch_id = ?
            AND dingtalk_approve_id = ?
            AND status = 'pending'`,
        [
          requestId || claim.dingtalk_request_id || null,
          marker,
          claim.id,
          claim.exchange_id,
          claim.userid,
          claim.work_date,
          claim.punch_id,
          claim.dingtalk_approve_id,
        ],
      );
      if (Number(res?.changes || 0) === 1) {
        return { persisted: true, alreadySucceeded: false };
      }
      // 更新影响 0 行：检查该记录当前状态以区分并发已完成、已释放或被替换。
      const live = await db.get(
        `SELECT id, exchange_id, userid, work_date, punch_id, dingtalk_approve_id, status
           FROM attendance_late_offsets
          WHERE id = ?
          LIMIT 1`,
        [claim.id],
      );
      if (!live) {
        throw new LateOffsetError('claim_not_found', '抵扣记录不存在', 404);
      }
      const sameIdentity = String(live.exchange_id || '') === String(claim.exchange_id || '')
        && String(live.userid || '') === String(claim.userid || '')
        && String(live.work_date || '') === String(claim.work_date || '')
        && String(live.punch_id || '') === String(claim.punch_id || '')
        && String(live.dingtalk_approve_id || '') === String(claim.dingtalk_approve_id || '');
      if (!sameIdentity) {
        throw new LateOffsetError('claim_identity_mismatch', '该抵扣记录已变更，已放弃过期写入', 409);
      }
      const st = String(live.status || '');
      if (st === 'succeeded') {
        return { persisted: true, alreadySucceeded: true };
      }
      if (st !== 'pending') {
        throw new LateOffsetError('claim_already_released', '该抵扣预占已释放，无法继续落盘，请联系管理员核对或重新发起', 409);
      }
    } catch (err) {
      if (err instanceof LateOffsetError) throw err;
      lastErr = err;
    }
    if (attempt < maxAttempts) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, 20 * attempt));
    }
  }
  return { persisted: false, alreadySucceeded: false, error: lastErr };
}

async function releasePendingLateOffset(db, claim, errorCode, { expectedErrorMessage } = {}) {
  let released = false;
  await db.transaction(async (tx) => {
    await lockAttendanceRewardSlot(tx, { userid: claim.userid, work_date: claim.work_date });
    const hasExpectedErr = expectedErrorMessage !== undefined;
    const sql = hasExpectedErr
      ? `UPDATE attendance_late_offsets
            SET status = 'failed', error_message = ?
          WHERE id = ?
            AND exchange_id = ?
            AND userid = ?
            AND work_date = ?
            AND punch_id = ?
            AND dingtalk_approve_id = ?
            AND status = 'pending'
            AND COALESCE(error_message, '') NOT LIKE 'finalize_failed:%'
            AND COALESCE(error_message, '') NOT LIKE 'confirmed:%'
            AND COALESCE(error_message, '') = ?`
      : `UPDATE attendance_late_offsets
            SET status = 'failed', error_message = ?
          WHERE id = ?
            AND exchange_id = ?
            AND userid = ?
            AND work_date = ?
            AND punch_id = ?
            AND dingtalk_approve_id = ?
            AND status = 'pending'
            AND COALESCE(error_message, '') NOT LIKE 'finalize_failed:%'
            AND COALESCE(error_message, '') NOT LIKE 'confirmed:%'`;
    const params = [
      String(errorCode || 'failed').slice(0, 120),
      claim.id,
      claim.exchange_id,
      claim.userid,
      claim.work_date,
      claim.punch_id,
      claim.dingtalk_approve_id,
    ];
    if (hasExpectedErr) params.push(String(expectedErrorMessage || ''));
    const res = await tx.run(sql, params);
    released = Number(res?.changes || 0) === 1;
  });
  clearReconcileAttempt(claim.id);
  return released;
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
    maxLookups = Infinity,
    timeoutMs = DINGTALK_RECONCILE_TIMEOUT_MS,
    budgetMs = Infinity,
  } = {},
) {
  const uid = String(userid || '').trim();
  if (!uid) return { reconciled: [] };
  const nowSec = Math.floor(Number(now) / 1000);
  const startWall = Date.now();
  const opDeadlineMs = Number.isFinite(budgetMs) ? startWall + Number(budgetMs) : Infinity;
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

  // 按上次外部对账时间轮转排序，确保有限 maxLookups 配额不会总被最前面的未决记录占满而饿死后续记录。
  const orderedRows = [...pendingRows].sort((a, b) => {
    const aLast = lastReconcileAttemptAt.get(String(a.id)) || 0;
    const bLast = lastReconcileAttemptAt.get(String(b.id)) || 0;
    if (aLast !== bLast) return aLast - bLast;
    return Number(a.id || 0) - Number(b.id || 0);
  });

  const fetcher = getUpdateDataFn || ((args) => defaultFetchDingtalkUpdateData(db, cfg, args));
  const reconciled = [];
  let externalLookups = 0;

  for (const claim of orderedRows) {
    if (Number.isFinite(opDeadlineMs) && Date.now() >= opDeadlineMs) {
      break;
    }
    // 仍在当前进程执行 approve/check 的预占绝不允许对账释放或提前干预。
    if (claim.id != null && inFlightClaimIds.has(claim.id)) {
      reconciled.push({ id: claim.id, exchange_id: claim.exchange_id, outcome: 'in_flight' });
      continue;
    }

    const errText = String(claim.error_message || '');
    const createdAt = Number(claim.created_at || 0);
    const isMarkedError = Boolean(errText);
    const leaseExpired = createdAt > 0 && nowSec - createdAt >= staleSeconds;
    if (!isMarkedError && !leaseExpired) {
      continue;
    }

    // 已拿到钉钉明确确认（confirmed: 或 finalize_failed:）的记录直接重试原子落盘即可。
    if (isConfirmedPendingMarker(errText)) {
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
        reconciled.push({ id: claim.id, exchange_id: claim.exchange_id, outcome: 'error', error: sanitizePersistedOffsetError(err) });
      }
      continue;
    }

    if (externalLookups >= maxLookups) {
      break;
    }
    externalLookups += 1;
    recordReconcileAttempt(claim.id, Date.now());

    const lookupDeadlineMs = Math.min(opDeadlineMs, Date.now() + Number(timeoutMs || DINGTALK_RECONCILE_TIMEOUT_MS));
    let updateData;
    try {
      updateData = await fetcher({
        userid: claim.userid,
        workDate: claim.work_date,
        timeoutMs,
        deadlineMs: lookupDeadlineMs,
      });
    } catch (err) {
      reconciled.push({ id: claim.id, exchange_id: claim.exchange_id, outcome: 'still_pending', error: sanitizePersistedOffsetError(err) });
      continue;
    }

    // 同时核验：1) approve_list 中存在匹配的本券 dingtalk_approve_id；
    // 2) attendance_result_list 中目标 punch_id 已明确变为 APPROVE + Normal。
    // 两者缺一或相互矛盾时均保留 pending，绝不提前核销或误消费。
    const hasApproveList = Array.isArray(updateData?.approve_list);
    const approveList = hasApproveList ? updateData.approve_list : [];
    const attendanceList = Array.isArray(updateData?.attendance_result_list) ? updateData.attendance_result_list : null;
    const expectedApproveId = String(claim.dingtalk_approve_id || '').trim();
    const approvedById = Boolean(
      expectedApproveId
      && approveList.some((a) => String(a?.procInst_id || '').trim() === expectedApproveId),
    );
    const punchRow = Array.isArray(attendanceList)
      ? attendanceList.find((r) => String(r?.plan_id ?? '') === String(claim.punch_id))
      : null;
    const punchSource = punchRow ? String(punchRow.source_type || '').trim().toUpperCase() : '';
    const punchResult = punchRow ? String(punchRow.time_result || '').trim() : '';
    const punchConfirmedNormal = Boolean(punchRow && punchSource === 'APPROVE' && punchResult === 'Normal');

    if (approvedById && punchConfirmedNormal) {
      try {
        // 先持久写入确认标记再获取订单锁，防止并发另一条陈旧对账在等锁期间将其误释放。
        const mark = await persistConfirmedMarker(db, claim, {
          requestId: claim.dingtalk_request_id || null,
          marker: 'confirmed:reconciled',
        });
        if (!mark.persisted && !mark.alreadySucceeded) {
          reconciled.push({ id: claim.id, exchange_id: claim.exchange_id, outcome: 'still_pending', error: sanitizePersistedOffsetError(mark.error) });
          continue;
        }
        const res = await finalizeConfirmedLateOffset(db, cfg, {
          claim,
          requestId: claim.dingtalk_request_id || null,
          notifyFn,
          now,
          source: 'reconcile',
        });
        reconciled.push({ id: claim.id, exchange_id: claim.exchange_id, outcome: 'succeeded', result: res });
      } catch (err) {
        reconciled.push({ id: claim.id, exchange_id: claim.exchange_id, outcome: 'conflict', error: sanitizePersistedOffsetError(err) });
      }
      continue;
    }

    // 仅当租约已到期、approve_list 明确不含本券 approve_id、目标打卡存在且来源非空非 APPROVE、
    // 且考勤结果仍与原迟到结果一致时，才确信本次补卡未生效并释放预占；其余情况一律保留 pending。
    const expectedOriginalResult = String(claim.original_time_result || '').trim();
    const matchesOriginalLate = Boolean(
      punchResult
      && ELIGIBLE_LATE_RESULTS.has(punchResult)
      && (!expectedOriginalResult || punchResult === expectedOriginalResult),
    );

    if (leaseExpired && hasApproveList && !approvedById && punchRow && punchSource && punchSource !== 'APPROVE' && matchesOriginalLate) {
      // 要求释放时错误态与查询前观察到的一致，且绝不释放已被落盘确认标记 finalize_failed: 的记录。
      const released = await releasePendingLateOffset(db, claim, 'reconciled_not_applied', {
        expectedErrorMessage: errText,
      });
      reconciled.push({ id: claim.id, exchange_id: claim.exchange_id, outcome: released ? 'released' : 'stale_skipped' });
    } else {
      reconciled.push({ id: claim.id, exchange_id: claim.exchange_id, outcome: 'still_pending' });
    }
  }

  return { reconciled };
}

// 服务端周期性对账：无需员工重新登录或打开页面，自动扫表收口已确认(confirmed:/finalize_failed:)或过租约的 pending 预占。
export async function reconcileAllPendingLateOffsets(
  db,
  cfg,
  {
    maxUsers = 10,
    maxLookupsPerUser = 3,
    timeoutMs = DINGTALK_RECONCILE_TIMEOUT_MS,
    budgetMs = 15 * 1000,
    now,
    getUpdateDataFn,
    notifyFn = sendOrQueueNotify,
  } = {},
) {
  const limit = Math.max(1, Math.min(50, Math.floor(Number(maxUsers) || 10)));
  const rows = await db.all(
    `SELECT DISTINCT userid FROM attendance_late_offsets WHERE status = 'pending' ORDER BY userid ASC LIMIT ?`,
    [limit],
  );
  if (!rows || !rows.length) {
    return { usersProcessed: 0, reconciled: [] };
  }
  const startWall = Date.now();
  const allReconciled = [];
  let usersProcessed = 0;
  for (const row of rows) {
    const uid = row?.userid ? String(row.userid).trim() : '';
    if (!uid) continue;
    const remainingBudget = Number.isFinite(budgetMs) ? Number(budgetMs) - (Date.now() - startWall) : Infinity;
    if (Number.isFinite(remainingBudget) && remainingBudget <= 100) break;
    usersProcessed += 1;
    try {
      // eslint-disable-next-line no-await-in-loop
      const out = await reconcilePendingLateOffsets(db, cfg, {
        userid: uid,
        maxLookups: maxLookupsPerUser,
        timeoutMs,
        budgetMs: remainingBudget,
        now: now ?? Date.now(),
        getUpdateDataFn,
        notifyFn,
      });
      if (Array.isArray(out?.reconciled)) allReconciled.push(...out.reconciled);
    } catch {
      // 单个用户对账异常不中断其他用户
    }
  }
  return { usersProcessed, reconciled: allReconciled };
}

export function startLateOffsetReconcileScheduler({ db, cfg, intervalMs = 2 * 60 * 1000 } = {}) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await reconcileAllPendingLateOffsets(db, cfg);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn('[LateOffset] scheduled reconcile failed:', err?.code || err?.name || 'Error');
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, Math.max(30 * 1000, Number(intervalMs) || 2 * 60 * 1000));
  timer.unref?.();
  return {
    stop() {
      clearInterval(timer);
    },
  };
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
  // 仅对当前查看的这张迟到券做有界对账，其他券的占位仍由下方本地库查询排除，避免阻塞当前弹窗刷新。
  await reconcilePendingLateOffsets(db, cfg, {
    userid,
    exchangeId,
    getUpdateDataFn,
    notifyFn,
    now: nowMs,
    maxLookups: 1,
    timeoutMs: 2500,
    budgetMs: 3000,
  }).catch(() => {});

  const order = await loadOrderWithLateConfig(db, { userid, exchangeId });
  const settings = await getLateOffsetSettings(db);
  const win = computeLateOffsetWindow({
    now: nowMs,
    lookbackDays: settings.lookbackDays,
    currentMonthOnly: settings.currentMonthOnly,
  });

  let candidates = await fetchCachedUserLateRecords(db, cfg, {
    userid,
    fromDate: win.fromDate,
    toDate: win.toDate,
    forceRefresh,
    fetchAttendanceFn,
    now: nowMs,
  });

  // 拉取钉钉考勤后复查最新日期窗口：若窗口扩大或跨日覆盖了未查询日期，按新窗口补拉；若窗口缩窄则过滤过期记录。
  let freshSettings = await getLateOffsetSettings(db);
  let freshWin = computeLateOffsetWindow({
    now: now ?? Date.now(),
    lookbackDays: freshSettings.lookbackDays,
    currentMonthOnly: freshSettings.currentMonthOnly,
  });
  if (freshWin.fromDate < win.fromDate || freshWin.toDate > win.toDate) {
    candidates = await fetchCachedUserLateRecords(db, cfg, {
      userid,
      fromDate: freshWin.fromDate,
      toDate: freshWin.toDate,
      forceRefresh: true,
      fetchAttendanceFn,
      now: now ?? Date.now(),
    });
    freshSettings = await getLateOffsetSettings(db);
    freshWin = computeLateOffsetWindow({
      now: now ?? Date.now(),
      lookbackDays: freshSettings.lookbackDays,
      currentMonthOnly: freshSettings.currentMonthOnly,
    });
  }

  // 复查订单可用状态与最新商品上限，防止查询期间订单被预占/核销/上架或限额下调。
  const freshOrder = await loadOrderWithLateConfig(db, { userid, exchangeId });
  const scopedCandidates = candidates.filter(
    (rec) => rec.work_date >= freshWin.fromDate && rec.work_date <= freshWin.toDate,
  );

  const existingRows = await db.all(
    `SELECT work_date, punch_id, status FROM attendance_late_offsets
      WHERE userid = ? AND work_date >= ? AND status IN ('pending', 'succeeded')`,
    [userid, freshWin.fromDate],
  );
  const usedKeys = new Set((existingRows || []).map((r) => `${r.work_date}:${r.punch_id}`));

  const records = scopedCandidates.map((rec) => {
    const alreadyOffset = usedKeys.has(`${rec.work_date}:${rec.punch_id}`);
    const exceedsLimit = rec.late_minutes > freshOrder.maxMinutes;
    return {
      ...rec,
      already_offset: alreadyOffset,
      eligible: !alreadyOffset && !exceedsLimit,
      ineligible_reason: alreadyOffset ? 'already_offset' : (exceedsLimit ? 'exceeds_limit' : null),
    };
  });

  return {
    exchange_id: freshOrder.exchangeId,
    product_id: freshOrder.productId,
    product_name: freshOrder.productName,
    max_minutes: freshOrder.maxMinutes,
    window_from: freshWin.fromDate,
    window_to: freshWin.toDate,
    lookback_days: freshWin.lookbackDays,
    current_month_only: freshWin.currentMonthOnly,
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
  const targetPunchId = parseCanonicalPunchId(punchId);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(targetDate) || !targetPunchId) {
    throw new LateOffsetError('invalid_punch_target', '请选择有效的迟到记录', 400);
  }

  const nowMs = now ?? Date.now();
  // 先对账当前订单可能存在的未决抵扣，若之前已实际生效则直接幂等返回或释放已证实未生效的预占。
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

  // 第一阶段事务：锁 redeems → 独立语句复查活跃挂单 → 锁并复查商品配置与上限 → 复查当前窗口配置 → 锁考勤槽位并预占 pending 记录。
  let claim = null;
  let leaseDeadlineMs = Date.now() + APPROVAL_OPERATION_DEADLINE_MS;
  await db.transaction(async (tx) => {
    const locked = await tx.get(
      `SELECT exchange_id, userid, product_id, product_name, fulfilled_at
         FROM redeems
        WHERE exchange_id = ?
        LIMIT 1
        FOR UPDATE`,
      [order.exchangeId],
    );
    if (!locked || String(locked.userid) !== String(userid)) {
      throw new LateOffsetError('order_not_found', '订单不存在', 404);
    }
    if (locked.fulfilled_at !== null && locked.fulfilled_at !== undefined) {
      throw new LateOffsetError('order_already_fulfilled', '该订单已核销', 409);
    }
    const activeListing = await tx.get(
      `SELECT listing_id FROM mall_order_listings WHERE exchange_id = ? AND status = 'active' LIMIT 1`,
      [order.exchangeId],
    );
    if (activeListing) {
      throw new LateOffsetError('order_listed_in_market', '该订单正在市场上架，请先下架后再抵扣', 409);
    }

    // 锁订单后独立语句复查该订单是否已有活跃抵扣，区分并发 pending 预占（返回 late_offset_pending 保持前端禁用锁）与已核销。
    const activeOrderOffset = await tx.get(
      `SELECT id, status FROM attendance_late_offsets
        WHERE exchange_id = ? AND status IN ('pending', 'succeeded')
        LIMIT 1`,
      [order.exchangeId],
    );
    if (activeOrderOffset) {
      if (String(activeOrderOffset.status || '') === 'pending') {
        throw new LateOffsetError('late_offset_pending', '该订单正在同步钉钉考勤或状态待确认，请稍后刷新查看', 409);
      }
      throw new LateOffsetError('order_already_fulfilled', '该订单已核销', 409);
    }

    // 事务内重新读取并锁定当前商品配置，防止管理员在拉取钉钉考勤期间关闭抵扣或调低分钟上限。
    const lockedProduct = await tx.get(
      `SELECT product_id, product_name, late_offset_enabled, late_offset_max_minutes
         FROM mall_products
        WHERE product_id = ?
        LIMIT 1
        FOR SHARE`,
      [locked.product_id || order.productId],
    );
    const liveEnabled = Number(lockedProduct?.late_offset_enabled || 0) === 1;
    const liveMaxMinutes = Number(lockedProduct?.late_offset_max_minutes || 0);
    const liveProductName = String(lockedProduct?.product_name || locked.product_name || order.productName);
    if (!liveEnabled || !Number.isInteger(liveMaxMinutes) || liveMaxMinutes < 1 || liveMaxMinutes > 240) {
      throw new LateOffsetError('product_not_late_offset', '该商品未开启迟到自动抵扣', 400);
    }
    if (matched.late_minutes > liveMaxMinutes) {
      throw new LateOffsetError(
        'exceeds_voucher_limit',
        `该次迟到 ${matched.late_minutes} 分钟，超出「${liveProductName}」最高 ${liveMaxMinutes} 分钟上限`,
        400,
      );
    }

    // 先获取 (userid, work_date) 考勤槽位锁，再重读当前窗口配置并按当前时间重算，
    // 防止等锁期间管理端缩窗或跨越 CST 月边界后仍写入已失效日期的预占。
    await lockAttendanceRewardSlot(tx, { userid, work_date: matched.work_date });

    const liveSettings = await getLateOffsetSettings(tx);
    const liveWin = computeLateOffsetWindow({
      now: now ?? Date.now(),
      lookbackDays: liveSettings.lookbackDays,
      currentMonthOnly: liveSettings.currentMonthOnly,
    });
    if (matched.work_date < liveWin.fromDate || matched.work_date > liveWin.toDate) {
      throw new LateOffsetError(
        'date_out_of_window',
        `仅支持抵扣 ${liveWin.fromDate} 至 ${liveWin.toDate} 期间的迟到记录`,
        400,
      );
    }

    try {
      const inserted = await tx.get(
        `INSERT INTO attendance_late_offsets(
          exchange_id, userid, product_id, product_name, max_minutes,
          work_date, punch_id, plan_check_time, original_check_time, late_minutes,
          original_time_result, dingtalk_approve_id, status
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
        RETURNING id, created_at`,
        [
          order.exchangeId,
          userid,
          locked.product_id || order.productId,
          liveProductName,
          liveMaxMinutes,
          matched.work_date,
          matched.punch_id,
          matched.plan_check_time,
          matched.user_check_time,
          matched.late_minutes,
          matched.time_result,
          order.exchangeId,
        ],
      );
      const createdSec = Number(inserted?.created_at || 0);
      const nowWall = Date.now();
      const leaseCapMs = createdSec > 0
        ? createdSec * 1000 + Math.max(5000, DEFAULT_STALE_PENDING_SECONDS * 1000 - APPROVAL_LEASE_SAFETY_MARGIN_MS)
        : nowWall + APPROVAL_OPERATION_DEADLINE_MS;
      leaseDeadlineMs = Math.min(leaseCapMs, nowWall + APPROVAL_OPERATION_DEADLINE_MS);
      claim = {
        id: inserted?.id ?? null,
        exchange_id: order.exchangeId,
        userid,
        product_id: locked.product_id || order.productId,
        product_name: liveProductName,
        max_minutes: liveMaxMinutes,
        work_date: matched.work_date,
        punch_id: matched.punch_id,
        plan_check_time: matched.plan_check_time,
        original_check_time: matched.user_check_time,
        late_minutes: matched.late_minutes,
        original_time_result: matched.time_result,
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

  // 第二阶段：调用钉钉通知补卡通过（整个阶段受租约截止时间约束，派发前失败可安全释放预占）。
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
  if (claim?.id != null) inFlightClaimIds.add(claim.id);
  try {
    try {
      const caller = approveCheckFn
        || ((p) => defaultCallDingtalkApproveCheck(db, cfg, p, { deadlineMs: leaseDeadlineMs, claimId: claim?.id }));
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
      if (err instanceof LateOffsetError && err.code === 'claim_already_released') {
        throw err;
      }
      if (err instanceof LateOffsetError && (err.definitive === true || err.preDispatch === true)) {
        if (claim?.id != null) {
          let released = false;
          try {
            released = await releasePendingLateOffset(db, claim, sanitizePersistedOffsetError(err));
          } catch {
            released = false;
          }
          if (!released) {
            throw new LateOffsetError(
              'late_offset_pending',
              '该订单抵扣状态正在确认中，请稍后刷新查看',
              409,
              { definitive: false },
            );
          }
        }
        throw err;
      }
      if (claim?.id != null) {
        await db.run(
          `UPDATE attendance_late_offsets
              SET error_message = ?
            WHERE id = ?
              AND exchange_id = ?
              AND userid = ?
              AND work_date = ?
              AND punch_id = ?
              AND dingtalk_approve_id = ?
              AND status = 'pending'
              AND COALESCE(error_message, '') NOT LIKE 'confirmed:%'
              AND COALESCE(error_message, '') NOT LIKE 'finalize_failed:%'`,
          [
            sanitizePersistedOffsetError(err, 'ambiguous:'),
            claim.id,
            claim.exchange_id,
            claim.userid,
            claim.work_date,
            claim.punch_id,
            claim.dingtalk_approve_id,
          ],
        ).catch(() => {});
      }
      throw new LateOffsetError(
        'dingtalk_approve_check_uncertain',
        '钉钉考勤响应超时或状态待确认，该迟到券已暂锁保护，请稍后刷新订单查看结果',
        503,
        { definitive: false },
      );
    }

    // 钉钉明确返回成功后、进入可能等待订单锁的阶段 3 事务之前，带有限次重试持久写入 confirmed: 标记与 request_id；
    // 若持久化确认失败则直接返回 503，避免在无跨实例确认保护下进入阻塞等锁。
    if (claim?.id != null) {
      const mark = await persistConfirmedMarker(db, claim, {
        requestId: dtResult?.requestId || null,
        marker: 'confirmed:dingtalk_approved',
      });
      if (!mark.persisted && !mark.alreadySucceeded) {
        throw new LateOffsetError(
          'late_offset_finalize_pending',
          '钉钉考勤已修正，订单核销同步中，请稍后刷新订单查看结果',
          503,
          { definitive: false },
        );
      }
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
      if (
        err instanceof LateOffsetError
        && (err.code === 'order_state_conflict' || err.code === 'claim_already_released' || err.code === 'claim_identity_mismatch')
      ) {
        throw err;
      }
      if (claim?.id != null) {
        await db.run(
          `UPDATE attendance_late_offsets
              SET dingtalk_request_id = COALESCE(NULLIF(dingtalk_request_id, ''), ?),
                  error_message = ?
            WHERE id = ?
              AND exchange_id = ?
              AND userid = ?
              AND work_date = ?
              AND punch_id = ?
              AND dingtalk_approve_id = ?
              AND status = 'pending'`,
          [
            dtResult?.requestId || null,
            sanitizePersistedOffsetError(err, 'finalize_failed:'),
            claim.id,
            claim.exchange_id,
            claim.userid,
            claim.work_date,
            claim.punch_id,
            claim.dingtalk_approve_id,
          ],
        ).catch(() => {});
      }
      throw new LateOffsetError(
        'late_offset_finalize_pending',
        '钉钉考勤已修正，订单核销同步中，请稍后刷新订单查看结果',
        503,
        { definitive: false },
      );
    }
  } finally {
    if (claim?.id != null) inFlightClaimIds.delete(claim.id);
  }
}

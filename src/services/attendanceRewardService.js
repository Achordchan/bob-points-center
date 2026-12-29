import { getAttendanceRewardSettings } from './systemSettings.js';
import { ensureAccount, getBalance, grantBob } from './ledgerService.js';
import { getUserName, sendOrQueueNotify } from './notifyOpsService.js';
import { safeAppendAuditLog } from './auditLogService.js';
import { getAccessToken, getUserProfile, listSubDepartments } from './dingtalkService.js';
import { beginUserSnapshot, isUserSnapshotSuperseded, persistDingtalkUserDetail } from './dingtalkUserSyncService.js';

const RECONCILE_BATCH_SIZE = 20;
const AUDIT_SEED_PAGE_SIZE = 500;
const DEFAULT_WORK_START_MIN = 8 * 60 + 30; // 默认 08:30 前算有效
const DEPARTMENT_EXPANSION_CACHE_MS = 5 * 60 * 1000;
// 正常实时 Stream 打卡 99.7%+ 在 10 秒内到达、极少数 ≤60 秒；超过阈值且无 sourceType 的事件
// 可能是补卡/审批修正（钉钉 Stream 不带 sourceType），暂缓发奖等待 reconcile 核验权威 sourceType。
const STREAM_SOURCE_VERIFY_LAG_MS = 2 * 60 * 1000;
const STREAM_ROUND_MINUTE_VERIFY_LAG_MS = 15 * 1000;
const STREAM_FUTURE_SKEW_MS = 60 * 1000;
const departmentExpansionCache = new Map();

// 通讯录部门变更事件到达时调用，下次判定重新展开部门树。
export function clearAttendanceDepartmentCache() {
  departmentExpansionCache.clear();
}

function randomInt(min, max) {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return Math.floor(Math.random() * (hi - lo + 1)) + lo;
}

function renderReason(template, vars) {
  return String(template || '打卡奖励').replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_m, key) => {
    const value = vars?.[key];
    return value === null || value === undefined ? '' : String(value);
  });
}

async function sendAttendanceNotify(db, cfg, { userid, amount, rewardReason, balance }) {
  const displayName = await resolveAttendanceDisplayName(db, cfg, userid);
  const currentBalance = balance === null || balance === undefined
    ? await getBalance(db, { userid, name: displayName || '' })
    : balance;
  return await sendOrQueueNotify({
    db,
    cfg,
    userid,
    title: displayName ? `【BOB币中心】恭喜你！${displayName}` : '【BOB币中心】恭喜你！',
    lines: [
      `类型：收入`,
      `原因：${rewardReason || '-'}`,
      `金额：${String(amount)} BOB 币`,
      `当前余额：${String(currentBalance)} BOB 币`,
    ].filter(Boolean),
    awaitNotify: true,
    event: 'grant',
    variables: {
      name: displayName || userid,
      userid,
      reason: rewardReason || '-',
      amount: String(amount),
      balance: String(currentBalance),
    },
  });
}

function formatCstTime(checkTimeMs, withSeconds = false) {
  const ts = Number(checkTimeMs);
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const d = new Date(ts + 8 * 60 * 60 * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  return withSeconds ? `${y}-${m}-${day} ${hh}:${mm}:${ss}` : `${y}-${m}-${day} ${hh}:${mm}`;
}

function getCstParts(checkTimeMs) {
  const ts = Number(checkTimeMs);
  if (!Number.isFinite(ts) || ts <= 0) {
    return {
      checkHourCST: null,
      checkMinuteCST: null,
      checkTotalMin: null,
      workDate: '',
    };
  }
  const d = new Date(ts + 8 * 60 * 60 * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const checkHourCST = d.getUTCHours();
  const checkMinuteCST = d.getUTCMinutes();
  return {
    checkHourCST,
    checkMinuteCST,
    checkTotalMin: checkHourCST * 60 + checkMinuteCST,
    workDate: `${y}-${m}-${day}`,
  };
}

function normalizeCheckType(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const normalized = raw.replace(/[_\s-]+/g, '').toLowerCase();
  if (['onduty', 'checkin', 'startwork', '上班', '上班打卡'].includes(normalized)) return 'on_duty';
  if (['offduty', 'checkout', 'endwork', '下班', '下班打卡'].includes(normalized)) return 'off_duty';
  return '';
}

function resolveCheckType(record, checkTotalMin) {
  const candidates = [
    record?.checkType,
    record?.type,
    record?.attendanceType,
    record?.dutyType,
    record?.checkTypeName,
    record?.attendanceTypeName,
  ];
  for (const candidate of candidates) {
    const normalized = normalizeCheckType(candidate);
    if (normalized) return { checkType: normalized, source: 'field', raw: String(candidate) };
  }
  if (Number.isFinite(checkTotalMin)) {
    if (checkTotalMin >= 12 * 60) return { checkType: 'off_duty', source: 'time_inferred', raw: '' };
    return { checkType: 'on_duty', source: 'time_inferred', raw: '' };
  }
  return { checkType: 'unknown', source: 'unknown', raw: '' };
}

export function normalizeAttendanceRecord(record, fallbackUserName = '') {
  const userid = record?.userId ? String(record.userId).trim() : '';
  const checkTimeMs = Number(record?.checkTime || record?.userCheckTime) || 0;
  const checkTimeText = formatCstTime(checkTimeMs);
  const { checkHourCST, checkMinuteCST, checkTotalMin, workDate } = getCstParts(checkTimeMs);
  const checkTypeMeta = resolveCheckType(record, checkTotalMin);
  return {
    userid,
    user_name_snapshot: String(fallbackUserName || '').trim(),
    check_time_ms: checkTimeMs,
    check_time_text: checkTimeText,
    work_date: workDate,
    check_hour_cst: checkHourCST,
    check_minute_cst: checkMinuteCST,
    check_total_min: checkTotalMin,
    check_type: checkTypeMeta.checkType,
    check_type_source: checkTypeMeta.source,
    check_type_raw: checkTypeMeta.raw,
    source_type: record?.sourceType ? String(record.sourceType).trim() : '',
    time_result: record?.timeResult ? String(record.timeResult).trim() : '',
  };
}

function parseTimeToMinutes(text) {
  const m = typeof text === 'string' ? text.trim().match(/^(\d{1,2}):(\d{2})$/) : null;
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isFinite(h) || !Number.isFinite(min)) return null;
  return h * 60 + min;
}

function getWorkStartMinutes(settings) {
  const parsed = parseTimeToMinutes(settings?.workStartTime);
  return parsed === null ? DEFAULT_WORK_START_MIN : parsed;
}

export function isOnDutyEligible(normalized, settings) {
  if (!normalized.userid) return { ok: false, skipReason: 'missing_userid' };
  if (!normalized.check_time_ms) return { ok: false, skipReason: 'missing_check_time' };
  if (String(normalized.source_type || '').trim().toUpperCase() === 'APPROVE') {
    return { ok: false, skipReason: 'skipped_approve_source' };
  }
  if (String(normalized.time_result || '').trim().toLowerCase() === 'notsigned') {
    return { ok: false, skipReason: 'not_signed' };
  }
  const startMin = getWorkStartMinutes(settings);
  const grace = Number(settings.lateGraceMinutes) || 0;
  const cutoff = startMin + grace;

  if (normalized.check_type === 'off_duty') {
    return settings.onlyCheckin ? { ok: false, skipReason: 'skipped_off_duty' } : { ok: true, skipReason: '' };
  }

  if (Number(normalized.check_total_min) > cutoff) {
    return { ok: false, skipReason: 'skipped_late', cutoffMin: cutoff };
  }
  if (normalized.check_type !== 'on_duty') return { ok: false, skipReason: 'not_on_duty' };
  return { ok: true, skipReason: '' };
}

export function isAttendanceDepartmentAllowed(userProfile, settings) {
  const mode = String(settings?.departmentMode || 'all');
  if (mode !== 'selected') return { ok: true, skipReason: '' };
  const expandedIds = Array.isArray(settings?.departmentExpandedIds) && settings.departmentExpandedIds.length
    ? settings.departmentExpandedIds
    : settings?.departmentIds;
  const allow = new Set((Array.isArray(expandedIds) ? expandedIds : [])
    .map((id) => String(id || '').trim())
    .filter(Boolean));
  if (allow.size === 0) return { ok: false, skipReason: 'department_not_allowed' };
  const userDeptIds = Array.isArray(userProfile?.deptIds) ? userProfile.deptIds.map((id) => String(id || '').trim()) : [];
  const matched = userDeptIds.some((id) => allow.has(id));
  return matched ? { ok: true, skipReason: '' } : { ok: false, skipReason: 'department_not_allowed' };
}

export function isAttendanceRewardDateActive(settings, workDate) {
  const startDate = String(settings?.startDate || '').trim();
  const date = String(workDate || '').trim();
  if (!startDate) return true;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  return date >= startDate;
}

export function evaluateAttendanceRewardRecord(settings = {}, record = {}, userProfile = {}) {
  const userid = record?.userId ? String(record.userId).trim() : '';
  const normalized = normalizeAttendanceRecord(record, userProfile?.name || userid);
  if (!isAttendanceRewardDateActive(settings, normalized.work_date)) {
    return { ok: true, wouldReward: false, status: 'skipped', reason: 'before_start_date', normalized };
  }
  const deptEligibility = isAttendanceDepartmentAllowed(userProfile, settings);
  if (!deptEligibility.ok) {
    return { ok: true, wouldReward: false, status: 'skipped', reason: deptEligibility.skipReason, normalized };
  }
  const eligibility = isOnDutyEligible(normalized, settings);
  if (!eligibility.ok) {
    return { ok: true, wouldReward: false, status: 'skipped', reason: eligibility.skipReason, normalized };
  }
  if (settings?.testMode === true) {
    return { ok: true, wouldReward: true, status: 'would_reward', reason: 'test_mode', normalized };
  }
  return { ok: true, wouldReward: true, status: 'would_reward', reason: '', normalized };
}

async function collectDepartmentAndChildren(cfg, departmentIds = []) {
  const roots = [...new Set((Array.isArray(departmentIds) ? departmentIds : [])
    .map((id) => String(id || '').trim())
    .filter(Boolean))];
  if (!roots.length) return [];
  const cacheKey = `${cfg?.dingtalk?.corpId || ''}:${cfg?.dingtalk?.appKey || ''}:${roots.sort().join(',')}`;
  const cached = departmentExpansionCache.get(cacheKey);
  const now = Date.now();
  if (cached && now - cached.at < DEPARTMENT_EXPANSION_CACHE_MS) return cached.ids;

  const out = new Set(roots);
  const queue = [...roots];
  while (queue.length) {
    const parent = queue.shift();
    const subs = await listSubDepartments(cfg, { deptId: Number(parent) });
    for (const dept of Array.isArray(subs) ? subs : []) {
      const id = String(dept?.dept_id || '').trim();
      if (!id || out.has(id)) continue;
      out.add(id);
      queue.push(id);
    }
  }
  const ids = [...out];
  departmentExpansionCache.set(cacheKey, { at: now, ids });
  return ids;
}

async function expandAttendanceDepartmentSettings(cfg, settings) {
  if (String(settings?.departmentMode || 'all') !== 'selected') return settings;
  if (Array.isArray(settings?.departmentExpandedIds) && settings.departmentExpandedIds.length) return settings;
  if (!cfg?.dingtalk?.appKey || !cfg?.dingtalk?.appSecret) return settings;
  try {
    const departmentExpandedIds = await collectDepartmentAndChildren(cfg, settings.departmentIds || []);
    return { ...settings, departmentExpandedIds };
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn('[AttendanceReward] expand departments failed:', err?.message || err);
    return settings;
  }
}

function humanizeSkipMessage(skipReason, normalized, settings = {}) {
  const timeSuffix = normalized.check_time_text ? `（${normalized.check_time_text}）` : '';
  if (skipReason === 'skipped_off_duty') return `下班打卡已按规则忽略${timeSuffix}`;
  if (skipReason === 'skipped_approve_source') return `补卡/审批修正记录不发放打卡奖励${timeSuffix}`;
  if (skipReason === 'skipped_late_offset') return `当日已使用迟到券抵扣，跳过打卡奖励${timeSuffix}`;
  if (skipReason === 'deferred_late_offset_pending') return `当日存在进行中的迟到券抵扣，暂缓判定打卡奖励${timeSuffix}`;
  if (skipReason === 'deferred_stream_source_check') return `实时事件缺少来源且疑似补卡/延迟，暂缓发奖等待考勤对账核验${timeSuffix}`;
  if (skipReason === 'not_signed') return `未打卡，跳过奖励${timeSuffix}`;
  if (skipReason === 'skipped_late') return `打卡晚于 ${settings.workStartTime || '08:30'}（含宽限），跳过奖励${timeSuffix}`;
  if (skipReason === 'max_per_day') return `今日已奖励 1 次，跳过${timeSuffix}`;
  if (skipReason === 'department_not_allowed') return `未命中奖励部门${timeSuffix}`;
  if (skipReason === 'before_start_date') return `打卡日期早于生效日期 ${settings.startDate || '-'}，跳过奖励${timeSuffix}`;
  if (skipReason === 'missing_check_time') return '缺少打卡时间，跳过奖励';
  return `未满足奖励条件，跳过${timeSuffix}`;
}

export function shouldDeferStreamSourceCheck(normalized, { nowMs = Date.now(), hasLaterOnDutyRecord = false } = {}) {
  if (!normalized || String(normalized.source_type || '').trim()) {
    return { defer: false, reason: '' };
  }
  const checkTimeMs = Number(normalized.check_time_ms || 0);
  if (!Number.isFinite(checkTimeMs) || checkTimeMs <= 0) {
    return { defer: false, reason: '' };
  }
  const todayCst = getCstParts(nowMs).workDate;
  if (normalized.work_date && todayCst && normalized.work_date !== todayCst) {
    return { defer: true, reason: 'cross_day' };
  }
  if (hasLaterOnDutyRecord) {
    return { defer: true, reason: 'earlier_than_existing_on_duty' };
  }
  const lagMs = Number(nowMs) - checkTimeMs;
  if (lagMs > STREAM_SOURCE_VERIFY_LAG_MS) {
    return { defer: true, reason: 'delayed_stream_event' };
  }
  if (lagMs < -STREAM_FUTURE_SKEW_MS) {
    return { defer: true, reason: 'future_stream_event' };
  }
  if (checkTimeMs % 60_000 === 0 && lagMs > STREAM_ROUND_MINUTE_VERIFY_LAG_MS) {
    return { defer: true, reason: 'round_minute_delayed' };
  }
  return { defer: false, reason: '' };
}

function hasNewVerificationMetadata(incomingNormalized, storedRow) {
  if (!incomingNormalized || !storedRow) return false;
  const storedTimeResult = storedRow?.time_result ? String(storedRow.time_result).trim() : '';
  if (incomingNormalized.time_result && incomingNormalized.time_result !== storedTimeResult) {
    return true;
  }
  const storedCheckType = storedRow?.check_type ? String(storedRow.check_type).trim() : '';
  if (
    incomingNormalized.check_type_source === 'field'
    && incomingNormalized.check_type
    && incomingNormalized.check_type !== 'unknown'
    && incomingNormalized.check_type !== storedCheckType
  ) {
    return true;
  }
  return false;
}

function isReevaluatablePrior(status, skipReason, { hasSourceType, hasNewMetadata = false }) {
  if (status === 'test_passed') return true; // 试运行结果不是终态：关闭测试模式后需按正式规则重新判定
  if (status !== 'skipped') return false;
  if (skipReason === 'department_not_allowed' || skipReason === 'deferred_late_offset_pending') return true;
  if (skipReason === 'deferred_stream_source_check') {
    // 只有明确拿到非空 source_type 时才解除暂缓发奖；
    // 若仍缺少 source_type 但携带了新的核验元数据（如 timeResult=NotSigned 或显式 checkType），也允许进事务落盘元数据并维持暂缓/终态拒绝。
    return Boolean(hasSourceType || hasNewMetadata);
  }
  return false;
}

async function getExistingRecordForUpdate(tx, normalized) {
  return await tx.get(
    `SELECT * FROM attendance_reward_records
      WHERE userid = ? AND work_date = ? AND check_time_ms = ?
      LIMIT 1
      FOR UPDATE`,
    [normalized.userid, normalized.work_date, normalized.check_time_ms],
  );
}

async function ensureAttendanceRewardRow(tx, normalized, { eventSource }) {
  const existing = await getExistingRecordForUpdate(tx, normalized);
  if (existing) return { row: existing, inserted: false };
  await tx.run(
    `INSERT INTO attendance_reward_records(
      userid, user_name_snapshot, work_date, check_time_ms, check_time_text,
      check_type, source_type, time_result, event_source, status, created_at, updated_at
    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', unixepoch(), unixepoch())
    ON CONFLICT(userid, work_date, check_time_ms) DO NOTHING`,
    [
      normalized.userid,
      normalized.user_name_snapshot || null,
      normalized.work_date,
      normalized.check_time_ms,
      normalized.check_time_text || null,
      normalized.check_type || null,
      normalized.source_type || null,
      normalized.time_result || null,
      eventSource,
    ],
  );
  return { row: await getExistingRecordForUpdate(tx, normalized), inserted: true };
}

async function countRewardedToday(tx, normalized) {
  const row = await tx.get(
    `SELECT COUNT(*) AS cnt
       FROM attendance_reward_records
      WHERE userid = ? AND work_date = ? AND status = 'rewarded'`,
    [normalized.userid, normalized.work_date],
  );
  return Number(row?.cnt || 0);
}

export async function lockAttendanceRewardSlot(tx, normalized) {
  // PostgreSQL 事务级 advisory lock：同一用户同一天串行发币与迟到券抵扣，避免竞态。
  await tx.exec(
    `SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))`,
    [String(normalized.userid || ''), String(normalized.work_date || '')],
  );
}

function punchTimestampLikePatterns(checkTimeMs) {
  const stamp = String(Number(checkTimeMs));
  return [`%"checkTimeMs"%${stamp}%`];
}

function punchTimestampLikeSql() {
  return punchTimestampLikePatterns(0).map(() => 'payload LIKE ?').join(' OR ');
}

function punchAuditLookbackTs(checkTimeMs) {
  const workDate = getCstParts(Number(checkTimeMs)).workDate;
  return getDateRange(workDate).fromTs - 86400;
}

async function findPaidAttendanceAudit(db, userid, checkTimeMs) {
  if (!userid || !Number.isFinite(Number(checkTimeMs)) || typeof db?.all !== 'function') return null;
  const cacheKey = `${userid}:${Number(checkTimeMs)}`;
  if (db.__paidAuditCache?.has(cacheKey)) return db.__paidAuditCache.get(cacheKey);
  const patterns = punchTimestampLikePatterns(checkTimeMs);
  const rows = await db.all(
    `SELECT id, actor_id, actor_name, event_type, message, payload, created_at
       FROM audit_logs
      WHERE event_type = 'attendance_reward'
        AND (actor_id = ? OR actor_id IS NULL OR actor_id = '')
        AND (${punchTimestampLikeSql()})
        AND created_at >= ?
      ORDER BY id ASC`,
    [userid, ...patterns, punchAuditLookbackTs(checkTimeMs)],
  );
  let paid = null;
  for (const row of rows || []) {
    const parsed = parseSeedAuditRow(row);
    if (!parsed || parsed.userid !== userid || Number(parsed.checkTimeMs) !== Number(checkTimeMs)) continue;
    if (parsed.incoming.status !== 'rewarded') continue;
    paid = parsed.incoming;
  }
  if (db && typeof db === 'object') {
    if (!db.__paidAuditCache) db.__paidAuditCache = new Map();
    db.__paidAuditCache.set(cacheKey, paid);
  }
  return paid;
}

async function findLatestPunchVerification(db, userid, checkTimeMs) {
  if (!userid || !Number.isFinite(Number(checkTimeMs)) || typeof db?.all !== 'function') return null;
  const patterns = punchTimestampLikePatterns(checkTimeMs);
  const rows = await db.all(
    `SELECT id, actor_id, actor_name, event_type, message, payload, created_at
       FROM audit_logs
      WHERE event_type IN ('attendance_reward', 'attendance_skip', 'attendance_test_passed')
        AND (actor_id = ? OR actor_id IS NULL OR actor_id = '')
        AND (${punchTimestampLikeSql()})
        AND created_at >= ?
      ORDER BY id ASC`,
    [userid, ...patterns, punchAuditLookbackTs(checkTimeMs)],
  );
  let merged = null;
  for (const row of rows || []) {
    const parsed = parseSeedAuditRow(row);
    if (!parsed || parsed.userid !== userid || Number(parsed.checkTimeMs) !== Number(checkTimeMs)) continue;
    if (!parsed.incoming.source_type && !parsed.incoming.time_result && !parsed.incoming.check_type) continue;
    merged = merged
      ? { ...merged, ...mergeSeedMetadata(merged, parsed.incoming) }
      : { ...parsed.incoming, ...mergeSeedMetadata({
        check_type: '',
        source_type: '',
        time_result: '',
        audit_created_at: 0,
        audit_id: 0,
      }, parsed.incoming) };
  }
  return merged;
}

async function hasUnresolvedStreamDeferral(db, userid, checkTimeMs) {
  if (!userid || !Number.isFinite(Number(checkTimeMs)) || typeof db?.all !== 'function') return false;
  const patterns = punchTimestampLikePatterns(checkTimeMs);
  const rows = await db.all(
    `SELECT id, actor_id, actor_name, event_type, message, payload, created_at
       FROM audit_logs
      WHERE event_type IN ('attendance_reward', 'attendance_skip', 'attendance_test_passed')
        AND (actor_id = ? OR actor_id IS NULL OR actor_id = '')
        AND (${punchTimestampLikeSql()})
        AND created_at >= ?
      ORDER BY id ASC`,
    [userid, ...patterns, punchAuditLookbackTs(checkTimeMs)],
  );
  let unresolved = false;
  for (const row of rows || []) {
    const parsed = parseSeedAuditRow(row);
    if (!parsed || parsed.userid !== userid || Number(parsed.checkTimeMs) !== Number(checkTimeMs)) continue;
    if (parsed.incoming.status === 'rewarded' || String(parsed.incoming.source_type || '').trim()) {
      unresolved = false;
      continue;
    }
    if (String(parsed.incoming.skip_reason || '') === 'deferred_stream_source_check') unresolved = true;
  }
  return unresolved;
}

async function applyPunchVerification(tx, existing, normalized, { inserted = false } = {}) {
  if (!existing || typeof tx?.run !== 'function') return;
  const verification = await findLatestPunchVerification(tx, existing.userid, existing.check_time_ms);
  if (!verification) return;
  const historical = String(existing.notify_status || '') === 'historical';
  const rowUpdatedAt = Number(existing.updated_at || 0);
  const next = {};
  for (const field of ['source_type', 'time_result', 'check_type']) {
    if (field === 'check_type') {
      if (normalized?.check_type_source === 'field' && String(normalized.check_type || '').trim() && normalized.check_type !== 'unknown') continue;
    } else if (String(normalized?.[field] || '').trim()) continue;
    const audited = String(verification[field] || '').trim();
    if (!audited || audited === 'unknown') continue;
    const stored = String(existing[field] || '').trim();
    if (stored === audited) continue;
    const auditTs = Number(verification[`${field}_audit_created_at`] || 0);
    const mayReplace = !stored || stored === 'unknown' || historical || (inserted && field === 'check_type') || auditTs > rowUpdatedAt;
    if (!mayReplace) continue;
    next[field] = audited;
  }
  const fields = Object.keys(next);
  if (!fields.length) return;
  const sets = fields.map((field) => `${field} = ?`).join(', ');
  await tx.run(
    `UPDATE attendance_reward_records SET ${sets}, updated_at = unixepoch() WHERE id = ?`,
    [...fields.map((field) => next[field]), existing.id],
  );
  Object.assign(existing, next);
}

async function countUnrestoredPaidPunches(tx, normalized) {
  if (!normalized?.userid || !normalized?.work_date || typeof tx?.all !== 'function') return 0;
  const rows = await tx.all(
    `SELECT id, actor_id, actor_name, event_type, message, payload, created_at
       FROM audit_logs
      WHERE event_type = 'attendance_reward'
        AND (actor_id = ? OR actor_id IS NULL OR actor_id = '')
        AND created_at >= ?
      ORDER BY id ASC`,
    [normalized.userid, getDateRange(normalized.work_date).fromTs - 86400],
  );
  const paidTimes = new Set();
  for (const row of rows || []) {
    const parsed = parseSeedAuditRow(row);
    if (!parsed || parsed.userid !== normalized.userid || parsed.derivedWorkDate !== normalized.work_date) continue;
    if (Number(parsed.checkTimeMs) === Number(normalized.check_time_ms)) continue;
    paidTimes.add(Number(parsed.checkTimeMs));
  }
  const range = getDateRange(normalized.work_date);
  const misdatedRewards = await tx.all(
    `SELECT check_time_ms FROM attendance_reward_records
      WHERE userid = ? AND status = 'rewarded' AND work_date <> ?
        AND check_time_ms >= ? AND check_time_ms <= ?`,
    [normalized.userid, normalized.work_date, range.fromTs * 1000, range.toTs * 1000 + 999],
  );
  for (const row of misdatedRewards || []) {
    const checkTimeMs = Number(row.check_time_ms);
    if (!Number.isFinite(checkTimeMs) || checkTimeMs === Number(normalized.check_time_ms)) continue;
    paidTimes.add(checkTimeMs);
  }
  if (!paidTimes.size) return 0;
  const rewardedRows = await tx.all(
    `SELECT check_time_ms FROM attendance_reward_records
      WHERE userid = ? AND work_date = ? AND status = 'rewarded'`,
    [normalized.userid, normalized.work_date],
  );
  const restored = new Set((rewardedRows || []).map((row) => Number(row.check_time_ms)));
  let unrestored = 0;
  for (const checkTimeMs of paidTimes) {
    if (!restored.has(checkTimeMs)) unrestored += 1;
  }
  return unrestored;
}

async function finalizeAttendanceRecord(tx, recordId, fields) {
  const nextFields = { ...(fields || {}) };
  if (!Object.prototype.hasOwnProperty.call(nextFields, 'notify_status') && typeof tx?.get === 'function') {
    const current = await tx.get(
      'SELECT userid, check_time_ms, notify_status FROM attendance_reward_records WHERE id = ? LIMIT 1',
      [recordId],
    );
    if (String(current?.notify_status || '') === 'historical') {
      const paid = await findPaidAttendanceAudit(tx, current?.userid, current?.check_time_ms);
      // 已有支付审计时保留 historical，交给回填提升为 rewarded，避免在线跳过把已支付打卡变成可再次发奖。
      if (!paid) {
        const verification = await findLatestPunchVerification(tx, current?.userid, current?.check_time_ms);
        if (verification?.source_type && !nextFields.source_type) nextFields.source_type = verification.source_type;
        if (verification?.time_result && !nextFields.time_result) nextFields.time_result = verification.time_result;
        if (verification?.check_type && !nextFields.check_type) nextFields.check_type = verification.check_type;
        nextFields.notify_status = null;
      }
    }
  }
  const keys = Object.keys(nextFields);
  if (!keys.length) return;
  const sets = keys.map((key) => `${key} = ?`).join(', ');
  const values = keys.map((key) => nextFields[key]);
  await tx.run(`UPDATE attendance_reward_records SET ${sets}, updated_at = unixepoch() WHERE id = ?`, [...values, recordId]);
}

async function writeAttendanceAudit(db, { eventType, userid, actorName, message, payload }) {
  await safeAppendAuditLog(db, {
    eventType,
    actorType: 'system',
    actorId: userid,
    actorName: actorName || '',
    message,
    payload,
  });
}

// 姓名可用本地已知值；“指定部门奖励”所需的部门一律向钉钉实时取（user/get 不计量，
// 请求已限速并带 10 分钟缓存，通讯录事件会作废缓存），不使用本地缓存的部门做资格判定。
// 取不到时部门为空（失败即拒绝，稍后重判）。
export async function resolveAttendanceUserProfile(db, cfg, userid, { needDepartments = true } = {}) {
  const localName = await getUserName(db, userid);
  const fallback = { name: localName || '', deptIds: [] };

  if (!needDepartments && localName) return fallback;

  if (!cfg?.dingtalk?.appKey || !cfg?.dingtalk?.appSecret) {
    return fallback;
  }

  try {
    const snapshotVersion = beginUserSnapshot();
    const profile = await getUserProfile(cfg, userid);
    const profileName = profile?.name ? String(profile.name).trim() : '';
    let written = false;
    let persistSuperseded = false;
    // 只有本次调用自己发起的请求取得的资料才写回：缓存命中/合并的请求，取数时间早于本次的版本号。
    if (profile?.raw && profile.freshFetch) {
      // 姓名与部门在同一个按员工串行、带版本检查的写入里落库，供后台展示使用。
      // 不在这里单独改 users.name：进行中的旧请求返回时可能把刚被事件更新的新名字覆盖回去。
      try {
        const out = await persistDingtalkUserDetail(db, cfg, profile.raw, { snapshotVersion });
        written = Boolean(out?.ok && !out.skipped);
        persistSuperseded = out?.reason === 'superseded';
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn('[AttendanceReward] persist user profile failed for ' + userid + ':', err?.message || err);
      }
    }
    // 没有成功写入时仅保证账户存在（不改名），发奖流程依赖它。
    if (!written) await ensureAccount(db, { userid, name: '', createUser: true });
    // 取数期间有通讯录事件到达：这份资料可能已过期，不用于资格判定，稍后重判。
    // 对每个调用者独立判断（包括缓存命中、合并到他人请求的调用者），与是否写库无关。
    if (profile?.invalidated || persistSuperseded || isUserSnapshotSuperseded(userid, snapshotVersion)) return { name: profileName || localName || '', deptIds: [] };
    return {
      name: profileName || localName || '',
      deptIds: Array.isArray(profile?.deptIds) ? profile.deptIds.map((id) => String(id)).filter(Boolean) : [],
    };
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn('[AttendanceReward] resolve user profile failed for ' + userid + ':', err?.message || err);
  }

  return fallback;
}

async function resolveAttendanceDisplayName(db, cfg, userid) {
  const profile = await resolveAttendanceUserProfile(db, cfg, userid, { needDepartments: false });
  return profile.name || '';
}

export async function handleAttendanceRecord(
  db,
  cfg,
  settings,
  record,
  { eventSource = 'stream', notifyOnReward = false, nowMs = Date.now(), batchHasLaterOnDuty = false } = {},
) {
  if (settings?.testMode === true) notifyOnReward = false;
  const userid = record?.userId ? String(record.userId).trim() : '';
  if (!userid) return { ok: false, skipped: true, reason: 'missing_userid' };
  const preliminary = normalizeAttendanceRecord(record, userid);
  if (!isAttendanceRewardDateActive(settings, preliminary.work_date)) {
    return { ok: true, skipped: true, reason: 'before_start_date' };
  }

  // 已有终态记录时直接复用，不再为它查询用户信息或部门（补偿任务每轮都会重放当天全部打卡记录）。
  if (preliminary.check_time_ms > 0) {
    const prior = await db.get(
      `SELECT id, status, skip_reason, source_type, time_result, check_type, notify_status, reward_reason, reward_amount
         FROM attendance_reward_records
        WHERE userid = ? AND work_date = ? AND check_time_ms = ?
        LIMIT 1`,
      [preliminary.userid, preliminary.work_date, preliminary.check_time_ms],
    );
    const priorStatus = String(prior?.status || '');
    if (prior && priorStatus && priorStatus !== 'pending') {
      const priorSourceType = prior?.source_type ? String(prior.source_type).trim() : '';
      const needsReevaluate = isReevaluatablePrior(priorStatus, String(prior.skip_reason || ''), {
        hasSourceType: Boolean(preliminary.source_type || priorSourceType),
        hasNewMetadata: hasNewVerificationMetadata(preliminary, prior),
      });
      const needsNotifyRetry = notifyOnReward && priorStatus === 'rewarded' && String(prior.notify_status || '') !== 'sent';
      if (!needsReevaluate && !needsNotifyRetry) {
        return {
          ok: true,
          reused: true,
          status: priorStatus,
          recordId: prior.id,
          notify_status: prior.notify_status,
          rewardReason: prior.reward_reason,
          amount: prior.reward_amount,
        };
      }
    }
  }

  const userProfile = await resolveAttendanceUserProfile(db, cfg, userid, {
    needDepartments: String(settings?.departmentMode || 'all') === 'selected',
  });
  const displayName = userProfile.name || '';
  const normalized = normalizeAttendanceRecord(record, displayName || userid);
  if (!normalized.user_name_snapshot) normalized.user_name_snapshot = displayName || userid;
  const departmentAwareSettings = await expandAttendanceDepartmentSettings(cfg, settings);

  const result = await db.transaction(async (tx) => {
    // 与历史回填保持同一锁序：先拿工作日 advisory lock，再锁打卡行，避免和 seed 并发时死锁。
    await lockAttendanceRewardSlot(tx, normalized);
    const ensured = await ensureAttendanceRewardRow(tx, normalized, { eventSource });
    const existing = ensured.row;
    await applyPunchVerification(tx, existing, normalized, { inserted: ensured.inserted });
    if (existing && String(existing.status || '') !== 'rewarded') {
      const paid = await findPaidAttendanceAudit(tx, existing.userid, existing.check_time_ms);
      const paidElsewhere = !paid && typeof tx?.get === 'function'
        ? await tx.get(
          `SELECT id, status, reward_amount, reward_reason, source_type, time_result, check_type
             FROM attendance_reward_records
            WHERE userid = ? AND check_time_ms = ? AND status = 'rewarded' AND work_date <> ?
            LIMIT 1`,
          [existing.userid, existing.check_time_ms, existing.work_date],
        )
        : null;
      const paidDuplicate = paidElsewhere && String(paidElsewhere.status || '') === 'rewarded'
        ? paidElsewhere
        : null;
      if (paid || paidDuplicate) {
        const payment = paid || paidDuplicate;
        await tx.run(
          `UPDATE attendance_reward_records
              SET status = 'rewarded',
                  skip_reason = NULL,
                  reward_amount = COALESCE(?, reward_amount),
                  reward_reason = COALESCE(?, reward_reason),
                  source_type = COALESCE(NULLIF(?, ''), source_type),
                  time_result = COALESCE(NULLIF(?, ''), time_result),
                  check_type = COALESCE(NULLIF(?, ''), check_type),
                  notify_status = NULL,
                  updated_at = unixepoch()
            WHERE id = ?`,
          [
            payment.reward_amount,
            payment.reward_reason,
            payment.source_type || '',
            payment.time_result || '',
            payment.check_type || '',
            existing.id,
          ],
        );
        return {
          ok: true,
          reused: true,
          status: 'rewarded',
          recordId: existing.id,
          amount: payment.reward_amount,
          rewardReason: payment.reward_reason,
        };
      }
    }
    // 重判已有记录时保留先前已核验落库的 source_type / time_result / check_type（如 APPROVE / NotSigned / OffDuty），
    // 防止后续不带来源或类型元数据的事件覆盖或绕过已确认的拦截。
    const persistedSourceType = existing?.source_type ? String(existing.source_type).trim() : '';
    const persistedTimeResult = existing?.time_result ? String(existing.time_result).trim() : '';
    const persistedCheckType = existing?.check_type ? String(existing.check_type).trim() : '';
    const usePersistedCheckType = Boolean(
      persistedCheckType
      && persistedCheckType !== 'unknown'
      && normalized.check_type_source !== 'field',
    );
    const effectiveNormalized = {
      ...normalized,
      source_type: normalized.source_type || persistedSourceType,
      time_result: normalized.time_result || persistedTimeResult,
      check_type: usePersistedCheckType ? persistedCheckType : normalized.check_type,
      check_type_source: usePersistedCheckType ? 'persisted' : normalized.check_type_source,
    };
    const existingStatus = String(existing?.status || '');
    const existingSkipReason = String(existing?.skip_reason || '');
    if (existing && existingStatus && existingStatus !== 'pending') {
      const shouldReevaluate = isReevaluatablePrior(existingStatus, existingSkipReason, {
        hasSourceType: Boolean(effectiveNormalized.source_type),
        hasNewMetadata: hasNewVerificationMetadata(normalized, existing),
      });
      if (!shouldReevaluate) {
        return {
          ok: true,
          reused: true,
          status: existingStatus,
          recordId: existing.id,
          notify_status: existing.notify_status,
          rewardReason: existing.reward_reason,
          amount: existing.reward_amount,
        };
      }
    }

    const enrichedMetaFields = {};
    if (effectiveNormalized.source_type) enrichedMetaFields.source_type = effectiveNormalized.source_type;
    if (effectiveNormalized.time_result) enrichedMetaFields.time_result = effectiveNormalized.time_result;
    if (
      effectiveNormalized.check_type
      && effectiveNormalized.check_type !== 'unknown'
      && effectiveNormalized.check_type_source === 'field'
    ) {
      enrichedMetaFields.check_type = effectiveNormalized.check_type;
    }

    const eligibility = isOnDutyEligible(effectiveNormalized, settings);
    const deptEligibility = isAttendanceDepartmentAllowed(userProfile, departmentAwareSettings);
    let slotLocked = true;

    // 记录丢失后的重放：若审计仍是未解除的来源暂缓，且本次没有权威 source_type，不得因当前时刻接近打卡时间而发币。
    if (
      ensured.inserted
      && !String(effectiveNormalized.source_type || '').trim()
      && await hasUnresolvedStreamDeferral(tx, userid, effectiveNormalized.check_time_ms)
    ) {
      await finalizeAttendanceRecord(tx, existing.id, {
        status: 'skipped',
        skip_reason: 'deferred_stream_source_check',
        event_source: eventSource,
        ...enrichedMetaFields,
      });
      return { ok: true, skipped: true, deferred: true, reason: 'deferred_stream_source_check' };
    }

    // 此前已处于 deferred_stream_source_check 且本次仍缺少权威 source_type：
    // 若部门命中且已由新元数据明确判定为终态拒绝（如 NotSigned / OffDuty），直接放行到下方落盘终态跳过；
    // 否则持久化新收到的元数据（如 timeResult / 显式 checkType）并补写审计日志，继续保持 deferred_stream_source_check，绝不无来源发币。
    if (
      existingStatus === 'skipped'
      && existingSkipReason === 'deferred_stream_source_check'
      && !effectiveNormalized.source_type
      && !(deptEligibility.ok && !eligibility.ok)
    ) {
      if (Object.keys(enrichedMetaFields).length > 0) {
        await finalizeAttendanceRecord(tx, existing.id, {
          status: 'skipped',
          skip_reason: 'deferred_stream_source_check',
          event_source: eventSource,
          ...enrichedMetaFields,
        });
        await writeAttendanceAudit(tx, {
          eventType: 'attendance_skip',
          userid,
          actorName: effectiveNormalized.user_name_snapshot,
          message: humanizeSkipMessage('deferred_stream_source_check', effectiveNormalized, settings),
          payload: {
            reason: 'deferred_stream_source_check',
            userid,
            name: effectiveNormalized.user_name_snapshot,
            workDate: effectiveNormalized.work_date,
            checkTimeMs: effectiveNormalized.check_time_ms,
            checkTimeText: effectiveNormalized.check_time_text,
            checkType: effectiveNormalized.check_type,
            sourceType: effectiveNormalized.source_type,
            timeResult: effectiveNormalized.time_result,
            eventSource,
          },
        });
      }
      return { ok: true, skipped: true, deferred: true, reason: 'deferred_stream_source_check' };
    }

    // 钉钉 Stream 实时事件不带 sourceType，手工补卡/HR 修改考勤也会触发该事件；
    // 只要后续会落盘可重判的临时跳过（department_not_allowed / deferred_late_offset_pending）或进入发奖路径，
    // 必须先处理已确认成功的迟到抵扣（终态）与可疑无来源 Stream 事件（即使当前考勤宽限期未命中，防止后续调大宽限期且放开部门后被无 sourceType 的 reconcile 绕过）；
    // 若部门已命中且属于终态打卡跳过（如 skipped_late / skipped_off_duty / not_signed），则直接保留终态跳过。
    if (eventSource === 'stream' && !effectiveNormalized.source_type && (eligibility.ok || !deptEligibility.ok)) {
      await lockAttendanceRewardSlot(tx, effectiveNormalized);
      slotLocked = true;

      const succeededOffset = await tx.get(
        `SELECT id, status FROM attendance_late_offsets
          WHERE userid = ? AND work_date = ? AND status = 'succeeded'
          LIMIT 1`,
        [userid, effectiveNormalized.work_date],
      );
      if (succeededOffset?.id) {
        const skipReason = 'skipped_late_offset';
        await finalizeAttendanceRecord(tx, existing.id, {
          status: 'skipped',
          skip_reason: skipReason,
          event_source: eventSource,
          ...enrichedMetaFields,
        });
        const message = humanizeSkipMessage(skipReason, effectiveNormalized, settings);
        await writeAttendanceAudit(tx, {
          eventType: 'attendance_skip',
          userid,
          actorName: effectiveNormalized.user_name_snapshot,
          message,
          payload: {
            reason: skipReason,
            userid,
            name: effectiveNormalized.user_name_snapshot,
            workDate: effectiveNormalized.work_date,
            offsetId: succeededOffset.id,
            offsetStatus: succeededOffset.status,
            checkTimeMs: effectiveNormalized.check_time_ms,
            checkTimeText: effectiveNormalized.check_time_text,
            checkType: effectiveNormalized.check_type,
            sourceType: effectiveNormalized.source_type,
            timeResult: effectiveNormalized.time_result,
            eventSource,
          },
        });
        return { ok: true, skipped: true, deferred: false, reason: skipReason };
      }

      let streamCheck = shouldDeferStreamSourceCheck(effectiveNormalized, {
        nowMs,
        hasLaterOnDutyRecord: Boolean(batchHasLaterOnDuty && effectiveNormalized.check_type === 'on_duty'),
      });
      if (!streamCheck.defer && effectiveNormalized.check_type === 'on_duty') {
        const laterOnDuty = await tx.get(
          `SELECT id, check_time_ms FROM attendance_reward_records
            WHERE userid = ? AND work_date = ? AND check_type = 'on_duty' AND check_time_ms > ?
            LIMIT 1`,
          [userid, effectiveNormalized.work_date, effectiveNormalized.check_time_ms],
        );
        if (laterOnDuty?.id) {
          streamCheck = shouldDeferStreamSourceCheck(effectiveNormalized, { nowMs, hasLaterOnDutyRecord: true });
        }
      }
      if (streamCheck.defer) {
        await finalizeAttendanceRecord(tx, existing.id, {
          status: 'skipped',
          skip_reason: 'deferred_stream_source_check',
          event_source: eventSource,
          ...enrichedMetaFields,
        });
        const message = humanizeSkipMessage('deferred_stream_source_check', effectiveNormalized, settings);
        await writeAttendanceAudit(tx, {
          eventType: 'attendance_skip',
          userid,
          actorName: effectiveNormalized.user_name_snapshot,
          message,
          payload: {
            reason: 'deferred_stream_source_check',
            deferDetail: streamCheck.reason,
            userid,
            name: effectiveNormalized.user_name_snapshot,
            workDate: effectiveNormalized.work_date,
            checkTimeMs: effectiveNormalized.check_time_ms,
            checkTimeText: effectiveNormalized.check_time_text,
            checkType: effectiveNormalized.check_type,
            lagMs: Math.round(nowMs - effectiveNormalized.check_time_ms),
            sourceType: effectiveNormalized.source_type,
            timeResult: effectiveNormalized.time_result,
            eventSource,
          },
        });
        return { ok: true, skipped: true, deferred: true, reason: 'deferred_stream_source_check', deferDetail: streamCheck.reason };
      }
    }

    if (!deptEligibility.ok) {
      await finalizeAttendanceRecord(tx, existing.id, {
        status: 'skipped',
        skip_reason: deptEligibility.skipReason,
        event_source: eventSource,
        ...enrichedMetaFields,
      });
      const message = humanizeSkipMessage(deptEligibility.skipReason, effectiveNormalized, settings);
      await writeAttendanceAudit(tx, {
        eventType: 'attendance_skip',
        userid,
        actorName: effectiveNormalized.user_name_snapshot,
        message,
        payload: {
          reason: deptEligibility.skipReason,
          userid,
          name: effectiveNormalized.user_name_snapshot,
          workDate: effectiveNormalized.work_date,
          checkTimeMs: effectiveNormalized.check_time_ms,
          checkTimeText: effectiveNormalized.check_time_text,
          checkType: effectiveNormalized.check_type,
          sourceType: effectiveNormalized.source_type,
          timeResult: effectiveNormalized.time_result,
          userDeptIds: userProfile.deptIds,
          selectedDepartmentIds: settings.departmentIds,
          allowedDepartmentIds: departmentAwareSettings.departmentExpandedIds || settings.departmentIds,
          eventSource,
        },
      });
      return { ok: true, skipped: true, reason: deptEligibility.skipReason };
    }

    if (!eligibility.ok) {
      await finalizeAttendanceRecord(tx, existing.id, {
        status: 'skipped',
        skip_reason: eligibility.skipReason,
        event_source: eventSource,
        ...enrichedMetaFields,
      });
      const message = humanizeSkipMessage(eligibility.skipReason, effectiveNormalized, settings);
      await writeAttendanceAudit(tx, {
        eventType: 'attendance_skip',
        userid,
        actorName: effectiveNormalized.user_name_snapshot,
        message,
        payload: {
          reason: eligibility.skipReason,
          userid,
          name: effectiveNormalized.user_name_snapshot,
          workDate: effectiveNormalized.work_date,
          checkTimeMs: effectiveNormalized.check_time_ms,
          checkTimeText: effectiveNormalized.check_time_text,
          checkHourCST: effectiveNormalized.check_hour_cst,
          checkMinuteCST: effectiveNormalized.check_minute_cst,
          checkType: effectiveNormalized.check_type,
          checkTypeSource: effectiveNormalized.check_type_source,
          checkTypeRaw: effectiveNormalized.check_type_raw,
          sourceType: effectiveNormalized.source_type,
          timeResult: effectiveNormalized.time_result,
          eventSource,
        },
      });
      return { ok: true, skipped: true, reason: eligibility.skipReason };
    }

    // 在检查迟到券抵扣与每日上限前先持有 (userid, work_date) 槽位锁，与迟到券预占/落盘严格串行。
    if (!slotLocked) {
      await lockAttendanceRewardSlot(tx, effectiveNormalized);
      slotLocked = true;
    }

    const activeOffset = await tx.get(
      `SELECT id, status FROM attendance_late_offsets
        WHERE userid = ? AND work_date = ? AND status IN ('pending', 'succeeded')
        ORDER BY CASE WHEN status = 'succeeded' THEN 0 ELSE 1 END
        LIMIT 1`,
      [userid, effectiveNormalized.work_date],
    );
    if (activeOffset?.id) {
      const isPending = String(activeOffset.status || '') === 'pending';
      const skipReason = isPending ? 'deferred_late_offset_pending' : 'skipped_late_offset';
      await finalizeAttendanceRecord(tx, existing.id, {
        status: 'skipped',
        skip_reason: skipReason,
        event_source: eventSource,
        ...enrichedMetaFields,
      });
      const message = humanizeSkipMessage(skipReason, effectiveNormalized, settings);
      await writeAttendanceAudit(tx, {
        eventType: 'attendance_skip',
        userid,
        actorName: effectiveNormalized.user_name_snapshot,
        message,
        payload: {
          reason: skipReason,
          userid,
          name: effectiveNormalized.user_name_snapshot,
          workDate: effectiveNormalized.work_date,
          offsetId: activeOffset.id,
          offsetStatus: activeOffset.status,
          checkTimeMs: effectiveNormalized.check_time_ms,
          checkTimeText: effectiveNormalized.check_time_text,
          checkType: effectiveNormalized.check_type,
          sourceType: effectiveNormalized.source_type,
          timeResult: effectiveNormalized.time_result,
          eventSource,
        },
      });
      return { ok: true, skipped: true, deferred: isPending, reason: skipReason };
    }

    const isTestMode = settings.testMode === true;
    if (!isTestMode) {
      const maxPerDay = Number(settings.maxPerDay || 1);
      let todayCount = await countRewardedToday(tx, effectiveNormalized);
      if (todayCount < maxPerDay) {
        todayCount += await countUnrestoredPaidPunches(tx, effectiveNormalized);
      }
      if (todayCount >= maxPerDay) {
        await finalizeAttendanceRecord(tx, existing.id, {
          status: 'skipped',
          skip_reason: 'max_per_day',
          event_source: eventSource,
          ...enrichedMetaFields,
        });
        await writeAttendanceAudit(tx, {
          eventType: 'attendance_skip',
          userid,
          actorName: effectiveNormalized.user_name_snapshot,
          message: humanizeSkipMessage('max_per_day', effectiveNormalized, settings),
          payload: {
            reason: 'max_per_day',
            userid,
            name: effectiveNormalized.user_name_snapshot,
            workDate: effectiveNormalized.work_date,
            checkTimeMs: effectiveNormalized.check_time_ms,
            checkTimeText: effectiveNormalized.check_time_text,
            checkType: effectiveNormalized.check_type,
            todayCount,
            maxPerDay: settings.maxPerDay,
            sourceType: effectiveNormalized.source_type,
            timeResult: effectiveNormalized.time_result,
            eventSource,
          },
        });
        return { ok: true, skipped: true, reason: 'max_per_day' };
      }
    }

    if (isTestMode) {
      await finalizeAttendanceRecord(tx, existing.id, {
        status: 'test_passed',
        skip_reason: 'test_mode',
        notify_status: 'not_sent',
        error_message: null,
        event_source: eventSource,
        ...enrichedMetaFields,
      });
      await writeAttendanceAudit(tx, {
        eventType: 'attendance_test_passed',
        userid,
        actorName: effectiveNormalized.user_name_snapshot,
        message: `打卡奖励测试通过，未发放 BOB 币，未发送通知${effectiveNormalized.check_time_text ? `（${effectiveNormalized.check_time_text}）` : ''}`,
        payload: {
          userid,
          name: effectiveNormalized.user_name_snapshot,
          workDate: effectiveNormalized.work_date,
          checkTimeMs: effectiveNormalized.check_time_ms,
          checkTimeText: effectiveNormalized.check_time_text,
          checkType: effectiveNormalized.check_type,
          sourceType: effectiveNormalized.source_type,
          timeResult: effectiveNormalized.time_result,
          eventSource,
        },
      });
      return { ok: true, skipped: true, dryRun: true, reason: 'test_mode', recordId: existing.id };
    }

    const amount = randomInt(
      Math.max(1, Number(settings.rewardMin) || 1),
      Math.max(Number(settings.rewardMin) || 1, Number(settings.rewardMax) || 1),
    );
    const rewardReason = renderReason(settings.reason, { name: effectiveNormalized.user_name_snapshot || userid, userid });

    try {
      const grant = await grantBob(tx, { userid, amount, reason: rewardReason });
      await finalizeAttendanceRecord(tx, existing.id, {
        status: 'rewarded',
        skip_reason: null,
        reward_amount: amount,
        reward_reason: rewardReason,
        notify_status: notifyOnReward ? 'pending' : 'queued',
        error_message: null,
        event_source: eventSource,
        ...enrichedMetaFields,
      });
      await writeAttendanceAudit(tx, {
        eventType: 'attendance_reward',
        userid,
        actorName: effectiveNormalized.user_name_snapshot,
        message: `打卡奖励 ${amount} BOB 币（${rewardReason}）${effectiveNormalized.check_time_text ? `（${effectiveNormalized.check_time_text}）` : ''}`,
        payload: {
          userid,
          name: effectiveNormalized.user_name_snapshot,
          workDate: effectiveNormalized.work_date,
          amount,
          reason: rewardReason,
          checkTimeMs: effectiveNormalized.check_time_ms,
          checkTimeText: effectiveNormalized.check_time_text,
          checkType: effectiveNormalized.check_type,
          sourceType: effectiveNormalized.source_type,
          timeResult: effectiveNormalized.time_result,
          eventSource,
        },
      });
      return { ok: true, rewarded: true, amount, recordId: existing.id, rewardReason, balance: grant?.balance };
    } catch (err) {
      await finalizeAttendanceRecord(tx, existing.id, {
        status: 'error',
        error_message: String(err?.message || err),
        event_source: eventSource,
      });
      return { ok: false, error: String(err?.message || err) };
    }
  });

  // 事务外发送通知，避免回滚后通知已发
  if (result?.ok && result.rewarded && notifyOnReward) {
    try {
      const notify = await sendAttendanceNotify(db, cfg, {
        userid,
        amount: result.amount,
        rewardReason: result.rewardReason,
        balance: result.balance,
      });
      await db.run(
        'UPDATE attendance_reward_records SET notify_status = ?, error_message = NULL, updated_at = unixepoch() WHERE id = ?',
        [notify?.ok ? 'sent' : 'failed', result.recordId],
      );
    } catch (err) {
      await db.run(
        'UPDATE attendance_reward_records SET notify_status = ?, error_message = ?, updated_at = unixepoch() WHERE id = ?',
        ['failed', String(err?.message || err), result.recordId],
      );
    }
  }

  if (
    result?.ok &&
    result.reused &&
    notifyOnReward &&
    result.status === 'rewarded' &&
    result.notify_status !== 'sent'
  ) {
    try {
      const notify = await sendAttendanceNotify(db, cfg, {
        userid,
        amount: result.amount,
        rewardReason: result.rewardReason,
        balance: result.balance,
      });
      await db.run(
        'UPDATE attendance_reward_records SET notify_status = ?, error_message = NULL, updated_at = unixepoch() WHERE id = ?',
        [notify?.ok ? 'sent' : 'failed', result.recordId],
      );
    } catch (err) {
      await db.run(
        'UPDATE attendance_reward_records SET notify_status = ?, error_message = ?, updated_at = unixepoch() WHERE id = ?',
        ['failed', String(err?.message || err), result.recordId],
      );
    }
  }

  return result;
}

export async function handleCheckinEvent(db, cfg, { data, nowMs = Date.now() } = {}) {
  const settings = await getAttendanceRewardSettings(db);
  if (!settings?.enabled) return;
  let parsed = data;
  if (typeof data === 'string') {
    try { parsed = JSON.parse(data); } catch { parsed = {}; }
  }
  if (!parsed || typeof parsed !== 'object') return;
  const records = Array.isArray(parsed?.dataList) && parsed.dataList.length > 0 ? parsed.dataList : [parsed];
  const notifyOnReward = shouldNotifyAttendanceReward(getCurrentCstInfo(nowMs));

  // 预扫描同批次 dataList 中同一员工同一天最晚的上班打卡时间，避免批次内“修正卡在前、原迟到卡在后”绕过倒序校验。
  const maxOnDutyCheckTimeBySlot = new Map();
  for (const record of records) {
    const pre = normalizeAttendanceRecord(record);
    if (!pre.userid || !pre.work_date || pre.check_type !== 'on_duty' || !(pre.check_time_ms > 0)) continue;
    const slotKey = `${pre.userid}:${pre.work_date}`;
    const prevMax = maxOnDutyCheckTimeBySlot.get(slotKey) || 0;
    if (pre.check_time_ms > prevMax) {
      maxOnDutyCheckTimeBySlot.set(slotKey, pre.check_time_ms);
    }
  }

  for (const record of records) {
    const pre = normalizeAttendanceRecord(record);
    const slotKey = pre.userid && pre.work_date ? `${pre.userid}:${pre.work_date}` : '';
    const batchHasLaterOnDuty = Boolean(
      slotKey
      && pre.check_type === 'on_duty'
      && pre.check_time_ms > 0
      && (maxOnDutyCheckTimeBySlot.get(slotKey) || 0) > pre.check_time_ms,
    );
    // eslint-disable-next-line no-await-in-loop
    await handleAttendanceRecord(db, cfg, settings, record, {
      eventSource: 'stream',
      notifyOnReward,
      nowMs,
      batchHasLaterOnDuty,
    });
  }
}

async function fetchAttendanceRecords(cfg, { from, to, userids, batchSize = RECONCILE_BATCH_SIZE } = {}) {
  const token = await getAccessToken(cfg);
  const ids = Array.isArray(userids) ? userids.filter(Boolean) : [];
  const result = [];
  for (let i = 0; i < ids.length; i += batchSize) {
    const batch = ids.slice(i, i + batchSize);
    const resp = await fetch(`https://oapi.dingtalk.com/attendance/list?access_token=${encodeURIComponent(token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workDateFrom: from,
        workDateTo: to,
        userIdList: batch,
        offset: 0,
        limit: 50,
      }),
    });
    const data = await resp.json();
    if (!resp.ok || Number(data?.errcode || 0) !== 0) {
      throw new Error(`attendance_api_failed: ${JSON.stringify(data)}`);
    }
    result.push(...(Array.isArray(data?.recordresult) ? data.recordresult : []));
  }
  return result;
}

function getDateRange(dateText) {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(dateText || ''))
    ? String(dateText)
    : new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  return {
    date,
    from: `${date} 00:00:00`,
    to: `${date} 23:59:59`,
    fromTs: Math.floor(new Date(`${date}T00:00:00+08:00`).getTime() / 1000),
    toTs: Math.floor(new Date(`${date}T23:59:59+08:00`).getTime() / 1000),
  };
}

function getCurrentCstInfo(nowMs = Date.now()) {
  const now = new Date(Number(nowMs) + 8 * 3600 * 1000);
  return {
    date: now.toISOString().slice(0, 10),
    minutes: now.getUTCHours() * 60 + now.getUTCMinutes(),
  };
}

export function shouldNotifyAttendanceReward(now = getCurrentCstInfo()) {
  const minutes = Number(now?.minutes);
  return Number.isFinite(minutes) && minutes >= 8 * 60 && minutes < 9 * 60;
}

// skipRewardedUsers：定时任务使用，当天已领满奖励的人不再查询钉钉考勤（attendance/list 按次计量，配额有限）。
export async function reconcileAttendanceRewards(db, cfg, { date, userids, notifyOnReward = false, skipRewardedUsers = false } = {}) {
  const settings = await getAttendanceRewardSettings(db);
  if (!settings?.enabled) return { ok: true, skipped: true, reason: 'disabled' };
  if (settings.testMode === true) notifyOnReward = false;

  const range = getDateRange(date);
  if (!isAttendanceRewardDateActive(settings, range.date)) {
    return { ok: true, skipped: true, reason: 'before_start_date', date: range.date };
  }
  const nowCst = getCurrentCstInfo();
  if (range.date === nowCst.date && nowCst.minutes >= 9 * 60) {
    notifyOnReward = false; // 9 点后补发不推送，只记账
  }
  await seedAttendanceRewardRecordsFromAudit(db, { date: range.date });
  let users = Array.isArray(userids) && userids.length > 0
    ? userids.map((x) => String(x || '').trim()).filter(Boolean)
    // 外部活动账号没有钉钉考勤，不能进入按次计量的 attendance/list 查询。
    : (await db.all("SELECT userid FROM users WHERE COALESCE(source, 'dingtalk') <> 'external' ORDER BY userid ASC")).map((row) => String(row?.userid || '')).filter(Boolean);

  const totalUsers = users.length;
  if (skipRewardedUsers && settings.testMode !== true) {
    // 推送窗口内，只要有任何一条已发放的奖励通知还没发成功，就保留该用户（不受当前 maxPerDay 影响），
    // 由 handleAttendanceRecord 走通知补发。
    const doneRows = await db.all(
      `SELECT userid FROM attendance_reward_records
        WHERE work_date = ? AND status = 'rewarded'
        GROUP BY userid
        HAVING COUNT(*) >= ?
           AND (? = 0 OR SUM(CASE WHEN notify_status = 'sent' THEN 0 ELSE 1 END) = 0)`,
      [range.date, Math.max(1, Number(settings.maxPerDay) || 1), notifyOnReward ? 1 : 0],
    );
    const done = new Set((doneRows || []).map((row) => String(row?.userid || '')));
    users = users.filter((id) => !done.has(id));
  }
  if (users.length === 0) {
    // eslint-disable-next-line no-console
    console.log(`[AttendanceReward] reconcile date=${range.date} users=0/${totalUsers} attendanceListCalls=0 scheduled=${skipRewardedUsers}（全员已领奖，跳过）`);
    const summary = await getAttendanceRewardDailySummary(db, { days: 7, date: range.date });
    return { ok: true, date: range.date, count: 0, results: [], summary };
  }

  const attendanceRows = await fetchAttendanceRecords(cfg, { from: range.from, to: range.to, userids: users });
  // attendance/list 按次计量：记录每轮实际请求次数，便于和钉钉后台调用统计核对。
  // eslint-disable-next-line no-console
  console.log(
    `[AttendanceReward] reconcile date=${range.date} users=${users.length}/${totalUsers} `
    + `attendanceListCalls=${Math.ceil(users.length / RECONCILE_BATCH_SIZE)} records=${attendanceRows.length} `
    + `scheduled=${skipRewardedUsers}`,
  );
  const results = [];
  for (const record of attendanceRows) {
    // eslint-disable-next-line no-await-in-loop
    const result = await handleAttendanceRecord(db, cfg, settings, record, { eventSource: 'reconcile', notifyOnReward });
    results.push({
      userid: String(record?.userId || ''),
      check_time_ms: Number(record?.userCheckTime || record?.checkTime || 0),
      result,
    });
  }

  const summary = await getAttendanceRewardDailySummary(db, { days: 7, date: range.date });
  return { ok: true, date: range.date, count: attendanceRows.length, results, summary };
}

function auditSeedPriority(status, skipReason) {
  if (status === 'rewarded') return 4;
  if (status === 'test_passed') return 0;
  if (skipReason === 'deferred_stream_source_check') return 1;
  if (skipReason === 'department_not_allowed' || skipReason === 'deferred_late_offset_pending') return 0;
  if (skipReason === 'max_per_day') return 2;
  return 3; // 终态跳过（如 skipped_approve_source / skipped_late_offset / skipped_late 等）
}

function seedFieldIsNewer(nextTs, nextId, prevTs, prevId) {
  if (Number(nextTs || 0) !== Number(prevTs || 0)) return Number(nextTs || 0) > Number(prevTs || 0);
  return Number(nextId || 0) >= Number(prevId || 0);
}

function mergeSeedField(prevValue, prevTs, prevId, nextValue, nextTs, nextId) {
  const incoming = String(nextValue || '');
  const existing = String(prevValue || '');
  if (!incoming) return { value: existing, ts: Number(prevTs || 0), id: Number(prevId || 0) };
  if (!existing || seedFieldIsNewer(nextTs, nextId, prevTs, prevId)) {
    return { value: incoming, ts: Number(nextTs || 0), id: Number(nextId || 0) };
  }
  return { value: existing, ts: Number(prevTs || 0), id: Number(prevId || 0) };
}

function seedFieldStamp(candidate, field) {
  const value = String(candidate?.[field] || '');
  if (!value) return { ts: 0, id: 0 };
  return {
    ts: Number(candidate?.[`${field}_audit_created_at`] || candidate?.audit_created_at || 0),
    id: Number(candidate?.[`${field}_audit_id`] || candidate?.audit_id || 0),
  };
}

function mergeSeedMetadata(prev, incoming) {
  const incomingTs = Number(incoming?.audit_created_at || 0);
  const incomingId = Number(incoming?.audit_id || 0);
  const checkStamp = seedFieldStamp(prev, 'check_type');
  const sourceStamp = seedFieldStamp(prev, 'source_type');
  const timeStamp = seedFieldStamp(prev, 'time_result');
  const check = mergeSeedField(prev.check_type, checkStamp.ts, checkStamp.id, incoming.check_type, incomingTs, incomingId);
  const source = mergeSeedField(prev.source_type, sourceStamp.ts, sourceStamp.id, incoming.source_type, incomingTs, incomingId);
  const time = mergeSeedField(prev.time_result, timeStamp.ts, timeStamp.id, incoming.time_result, incomingTs, incomingId);
  return {
    check_type: check.value,
    source_type: source.value,
    time_result: time.value,
    check_type_audit_created_at: check.ts,
    check_type_audit_id: check.id,
    source_type_audit_created_at: source.ts,
    source_type_audit_id: source.id,
    time_result_audit_created_at: time.ts,
    time_result_audit_id: time.id,
    audit_created_at: Math.max(Number(prev.audit_created_at || 0), incomingTs),
    audit_id: incomingTs >= Number(prev.audit_created_at || 0) ? incomingId : Number(prev.audit_id || 0),
  };
}

function mergeSeedCandidate(map, key, incoming, misdatedWorkDate = '') {
  const prev = map.get(key);
  if (!prev) {
    const misdatedWorkDates = new Set();
    if (misdatedWorkDate) misdatedWorkDates.add(misdatedWorkDate);
    const seeded = mergeSeedMetadata({
      check_type: '',
      source_type: '',
      time_result: '',
      audit_created_at: 0,
      audit_id: 0,
    }, incoming);
    map.set(key, { ...incoming, ...seeded, misdatedWorkDates });
    return;
  }
  if (misdatedWorkDate) prev.misdatedWorkDates.add(misdatedWorkDate);
  const prevPrio = auditSeedPriority(prev.status, prev.skip_reason);
  const nextPrio = auditSeedPriority(incoming.status, incoming.skip_reason);
  const mergedMeta = {
    ...mergeSeedMetadata(prev, incoming),
    misdatedWorkDates: prev.misdatedWorkDates,
  };
  if (nextPrio >= prevPrio) {
    map.set(key, { ...incoming, ...mergedMeta });
  } else {
    map.set(key, { ...prev, ...mergedMeta });
  }
}

function findSeedCandidateByPunch(candidatesByKey, misdatedCandidatesByKey, discoveredPunches, userid, checkTimeMs) {
  const punch = discoveredPunches?.get(`${userid}:${checkTimeMs}`);
  if (!punch?.map || !punch?.key) return null;
  const value = punch.map.get(punch.key);
  if (!value) return null;
  return { map: punch.map, key: punch.key, value };
}

const SEED_RANK_SQL = (alias) => `CASE
  WHEN ${alias}.status = 'rewarded' THEN 4
  WHEN ${alias}.status = 'skipped' AND COALESCE(${alias}.skip_reason, '') = 'max_per_day' THEN 2
  WHEN ${alias}.status = 'skipped' AND COALESCE(${alias}.skip_reason, '') NOT IN ('', 'department_not_allowed', 'deferred_late_offset_pending', 'deferred_stream_source_check', 'max_per_day') THEN 3
  WHEN ${alias}.status = 'skipped' AND ${alias}.skip_reason = 'deferred_stream_source_check' THEN 1
  ELSE 0
END`;

async function upsertSeedCandidate(db, candidate) {
  const existingRank = SEED_RANK_SQL('attendance_reward_records');
  const excludedRank = SEED_RANK_SQL('EXCLUDED');
  await db.run(
    `INSERT INTO attendance_reward_records(
      userid, user_name_snapshot, work_date, check_time_ms, check_time_text,
      check_type, source_type, time_result, event_source, status,
      skip_reason, reward_amount, reward_reason, notify_status, error_message, created_at, updated_at
    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, unixepoch(), unixepoch())
    ON CONFLICT(userid, work_date, check_time_ms) DO UPDATE
       SET check_type = COALESCE(NULLIF(EXCLUDED.check_type, ''), attendance_reward_records.check_type),
           source_type = COALESCE(NULLIF(EXCLUDED.source_type, ''), attendance_reward_records.source_type),
           time_result = COALESCE(NULLIF(EXCLUDED.time_result, ''), attendance_reward_records.time_result),
           event_source = CASE WHEN (${excludedRank}) > (${existingRank}) THEN EXCLUDED.event_source ELSE attendance_reward_records.event_source END,
           status = CASE WHEN (${excludedRank}) > (${existingRank}) THEN EXCLUDED.status ELSE attendance_reward_records.status END,
           skip_reason = CASE WHEN (${excludedRank}) > (${existingRank}) THEN EXCLUDED.skip_reason ELSE attendance_reward_records.skip_reason END,
           reward_amount = CASE WHEN (${excludedRank}) > (${existingRank}) THEN EXCLUDED.reward_amount ELSE attendance_reward_records.reward_amount END,
           reward_reason = CASE WHEN (${excludedRank}) > (${existingRank}) THEN EXCLUDED.reward_reason ELSE attendance_reward_records.reward_reason END,
           updated_at = unixepoch()
     WHERE attendance_reward_records.notify_status = 'historical'
       AND (
         (${excludedRank}) > (${existingRank})
         OR (
           (
             attendance_reward_records.status = 'test_passed'
             OR (
               attendance_reward_records.status = 'skipped'
               AND attendance_reward_records.skip_reason IN (
                 'department_not_allowed',
                 'deferred_late_offset_pending',
                 'deferred_stream_source_check',
                 'max_per_day'
               )
             )
           )
           AND (
             (COALESCE(EXCLUDED.source_type, '') <> '' AND COALESCE(attendance_reward_records.source_type, '') <> EXCLUDED.source_type)
             OR (COALESCE(EXCLUDED.time_result, '') <> '' AND COALESCE(attendance_reward_records.time_result, '') <> EXCLUDED.time_result)
             OR (COALESCE(EXCLUDED.check_type, '') <> '' AND COALESCE(attendance_reward_records.check_type, '') <> EXCLUDED.check_type)
           )
         )
       )`,
    [
      candidate.userid,
      candidate.user_name_snapshot,
      candidate.work_date,
      candidate.check_time_ms,
      candidate.check_time_text,
      candidate.check_type || null,
      candidate.source_type || null,
      candidate.time_result || null,
      candidate.event_source,
      candidate.status,
      candidate.skip_reason,
      candidate.reward_amount,
      candidate.reward_reason,
      'historical',
      null,
    ],
  );
}

async function confirmCorrectWorkDateRecord(db, candidate, misdatedRow = null) {
  if (typeof db?.get !== 'function') return false;
  const row = await db.get(
    `SELECT id, status FROM attendance_reward_records
      WHERE userid = ? AND work_date = ? AND check_time_ms = ?
      LIMIT 1`,
    [candidate.userid, candidate.work_date, candidate.check_time_ms],
  );
  if (!row) return false;
  const paidDuplicate = String(misdatedRow?.status || '') === 'rewarded' || candidate.status === 'rewarded';
  if (paidDuplicate) {
    return String(row.status || '') === 'rewarded';
  }
  return true;
}

async function restoreMaxPerDayIfSlotFree(db, { userid, workDate, maxPerDay }) {
  if (!userid || !workDate || typeof db?.get !== 'function') return;
  const row = await db.get(
    `SELECT COUNT(*) AS cnt
       FROM attendance_reward_records
      WHERE userid = ? AND work_date = ? AND status = 'rewarded'`,
    [userid, workDate],
  );
  // 内存 mock 的 get() 可能返回普通记录行；只有真实 COUNT 结果才据此重开。
  if (!row || !Object.prototype.hasOwnProperty.call(row, 'cnt')) return;
  let occupied = Number(row.cnt || 0);
  if (occupied < Number(maxPerDay || 1) && typeof db?.all === 'function') {
    occupied += await countUnrestoredPaidPunches(db, { userid, work_date: workDate, check_time_ms: null });
  }
  if (occupied >= Number(maxPerDay || 1)) return;
  if (typeof db?.all === 'function') {
    const limitRows = await db.all(
      `SELECT * FROM attendance_reward_records
        WHERE userid = ? AND work_date = ? AND status = 'skipped' AND skip_reason = 'max_per_day'`,
      [userid, workDate],
    );
    for (const limitRow of limitRows || []) {
      // eslint-disable-next-line no-await-in-loop
      await applyPunchVerification(db, limitRow, {
        source_type: '',
        time_result: '',
        check_type: '',
        check_type_source: 'unknown',
      });
    }
  }
  await db.run(
    `UPDATE attendance_reward_records
        SET status = 'pending',
            skip_reason = NULL,
            notify_status = NULL,
            updated_at = unixepoch()
      WHERE userid = ?
        AND work_date = ?
        AND status = 'skipped'
        AND skip_reason = 'max_per_day'`,
    [userid, workDate],
  );
}

async function deleteMisdatedHistoricalRow(db, { candidate, misdatedWorkDate }) {
  const effectiveWorkDate = candidate?.work_date || '';
  if (!misdatedWorkDate || !effectiveWorkDate || misdatedWorkDate === effectiveWorkDate) return;

  // 生产库 scoped 事务的 transaction() 会另开连接；已在事务内时必须复用当前连接，才能保住 advisory lock。
  const runInTx = (db?.__txScoped === true || typeof db?.transaction !== 'function')
    ? (fn) => fn(db)
    : (fn) => db.transaction(fn);
  await runInTx(async (tx) => {
    if (typeof tx?.exec === 'function') {
      const lockDates = [...new Set([effectiveWorkDate, misdatedWorkDate].filter(Boolean))].sort();
      for (const workDate of lockDates) {
        // eslint-disable-next-line no-await-in-loop
        await lockAttendanceRewardSlot(tx, { userid: candidate.userid, work_date: workDate });
      }
    }
    const misdatedRow = await tx.get(
      `SELECT id, status FROM attendance_reward_records
        WHERE userid = ?
          AND work_date = ?
          AND check_time_ms = ?
          AND notify_status = 'historical'
          AND work_date <> ?
        LIMIT 1
        FOR UPDATE`,
      [candidate.userid, misdatedWorkDate, candidate.check_time_ms, effectiveWorkDate],
    );
    if (!misdatedRow) return;

    // 错日行本身若是 rewarded，正确工作日也必须已是 rewarded，不能只看候选审计的状态。
    const confirmed = await confirmCorrectWorkDateRecord(tx, candidate, misdatedRow);
    if (!confirmed) return;

    const delRes = await tx.run(
      `DELETE FROM attendance_reward_records
        WHERE userid = ?
          AND work_date = ?
          AND check_time_ms = ?
          AND notify_status = 'historical'
          AND work_date <> ?`,
      [candidate.userid, misdatedWorkDate, candidate.check_time_ms, effectiveWorkDate],
    );
    // 若清理的是错日 historical 奖励，先恢复该员工该日已有奖励审计，再仅在名额空闲时重开 max_per_day。
    if (String(misdatedRow.status || '') === 'rewarded' && Number(delRes?.changes || 0) > 0) {
      await restoreRewardAuditsForUserDate(tx, {
        userid: candidate.userid,
        workDate: misdatedWorkDate,
      });
      const settings = await getAttendanceRewardSettings(tx);
      await restoreMaxPerDayIfSlotFree(tx, {
        userid: candidate.userid,
        workDate: misdatedWorkDate,
        maxPerDay: Number(settings?.maxPerDay || 1),
      });
    }
  });
}

async function restoreRewardAuditsForUserDate(db, { userid, workDate }) {
  if (!userid || !workDate || typeof db?.all !== 'function') return;
  const range = getDateRange(workDate);
  const lowerBoundTs = range.fromTs - 86400;
  const limit = AUDIT_SEED_PAGE_SIZE;
  const candidatesByKey = new Map();
  await scanSeedAuditPages(db, {
    sql: `SELECT id, actor_id, actor_name, event_type, message, payload, created_at
         FROM audit_logs
        WHERE event_type IN ('attendance_reward', 'attendance_skip', 'attendance_test_passed')
          AND (actor_id = ? OR actor_id IS NULL OR actor_id = '')
          AND created_at >= ?
          AND id > ?
        ORDER BY id ASC
        LIMIT ?`,
    limit,
    paramsForPage: (lastId, pageLimit) => [userid, lowerBoundTs, lastId, pageLimit],
    onRows: (auditRows) => {
      for (const row of auditRows) {
        const parsed = parseSeedAuditRow(row);
        if (!parsed || parsed.userid !== userid || parsed.derivedWorkDate !== workDate) continue;
        mergeSeedCandidate(
          candidatesByKey,
          `${parsed.userid}:${parsed.derivedWorkDate}:${parsed.checkTimeMs}`,
          parsed.incoming,
        );
      }
    },
  });
  const ordered = [...candidatesByKey.values()].sort((a, b) => {
    const rank = (item) => (item.status === 'rewarded' ? 0 : 1);
    return rank(a) - rank(b);
  });
  for (const item of ordered) {
    // eslint-disable-next-line no-await-in-loop
    await upsertSeedCandidate(db, item);
  }
}

function parseSeedAuditRow(row) {
  let payload = null;
  try { payload = row?.payload ? JSON.parse(String(row.payload)) : null; } catch { payload = null; }
  const userid = String(row?.actor_id || payload?.userid || '').trim();
  const checkTimeMs = Number(payload?.checkTimeMs || 0);
  if (!userid || !Number.isFinite(checkTimeMs) || checkTimeMs <= 0) return null;

  // 按打卡时间本身对应的工作日归属，绝不把跨天补发/迟到抵扣的日志回填到日志产生当天。
  const payloadWorkDate = typeof payload?.workDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(payload.workDate.trim())
    ? payload.workDate.trim()
    : '';
  const derivedWorkDate = payloadWorkDate || getCstParts(checkTimeMs).workDate;
  if (!derivedWorkDate) return null;

  const createdAtSec = Number(row?.created_at || 0);
  const auditCreatedDate = Number.isFinite(createdAtSec) && createdAtSec > 0
    ? getCstParts(createdAtSec * 1000).workDate
    : '';
  const eventType = String(row?.event_type || '');
  const isReward = eventType === 'attendance_reward';
  const isTestPassed = eventType === 'attendance_test_passed';
  return {
    userid,
    checkTimeMs,
    derivedWorkDate,
    auditCreatedDate,
    incoming: {
      userid,
      user_name_snapshot: String(row?.actor_name || payload?.name || userid),
      work_date: derivedWorkDate,
      check_time_ms: checkTimeMs,
      check_time_text: payload?.checkTimeText ? String(payload.checkTimeText) : formatCstTime(checkTimeMs),
      check_type: payload?.checkType ? String(payload.checkType) : '',
      source_type: payload?.sourceType ? String(payload.sourceType).trim() : '',
      time_result: payload?.timeResult
        ? String(payload.timeResult).trim()
        : (String(payload?.reason || '') === 'not_signed' ? 'NotSigned' : ''),
      event_source: payload?.eventSource ? String(payload.eventSource) : 'audit_seed',
      status: isReward ? 'rewarded' : (isTestPassed ? 'test_passed' : 'skipped'),
      skip_reason: isReward ? null : (isTestPassed ? 'test_mode' : (payload?.reason ? String(payload.reason) : null)),
      reward_amount: isReward ? Number(payload?.amount || 0) : null,
      reward_reason: isReward ? (payload?.reason ? String(payload.reason) : null) : null,
      audit_created_at: Number.isFinite(createdAtSec) ? createdAtSec : 0,
      audit_id: Number(row?.id || 0),
    },
  };
}

function classifySeedAudit(parsed, rangeDate) {
  const isTargetWorkDate = parsed.derivedWorkDate === rangeDate;
  const isMisdatedCreatedOnRangeDate = !isTargetWorkDate && parsed.auditCreatedDate === rangeDate;
  return { isTargetWorkDate, isMisdatedCreatedOnRangeDate };
}

async function scanSeedAuditPages(db, { sql, paramsForPage, limit, onRows }) {
  let lastId = 0;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const auditRows = await db.all(sql, paramsForPage(lastId, limit));
    if (!Array.isArray(auditRows) || auditRows.length === 0) break;
    onRows(auditRows);
    if (auditRows.length < limit) break;
    const nextLastId = Number(auditRows[auditRows.length - 1]?.id);
    if (!Number.isFinite(nextLastId) || nextLastId <= lastId) break;
    lastId = nextLastId;
  }
}

async function persistSeedCandidates(db, candidates) {
  const groups = new Map();
  for (const candidate of candidates) {
    const key = `${candidate.userid}:${candidate.work_date}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(candidate);
  }
  const runInTx = typeof db?.transaction === 'function' ? (fn) => db.transaction(fn) : (fn) => fn(db);
  for (const group of groups.values()) {
    const userid = group[0]?.userid;
    const lockDates = [...new Set(group.flatMap((candidate) => [candidate.work_date, ...candidate.misdatedWorkDates].filter(Boolean)))].sort();
    const ordered = [...group].sort((a, b) => {
      const rank = (item) => (item.status === 'rewarded' ? 0 : 1);
      return rank(a) - rank(b);
    });
    // eslint-disable-next-line no-await-in-loop
    await runInTx(async (tx) => {
      if (typeof tx?.exec === 'function') {
        for (const workDate of lockDates) {
          // eslint-disable-next-line no-await-in-loop
          await lockAttendanceRewardSlot(tx, { userid, work_date: workDate });
        }
      }
      for (const candidate of ordered) {
        // eslint-disable-next-line no-await-in-loop
        await upsertSeedCandidate(tx, candidate);
      }
    });
  }
}

export async function seedAttendanceRewardRecordsFromAudit(db, { date, pageSize = AUDIT_SEED_PAGE_SIZE } = {}) {
  const range = getDateRange(date);
  // 审计扫描按显式 workDate、请求日 created_at、以及缺少 workDate 的旧载荷收窄，
  // 同时按主键 id 分页；对已发现的打卡再补扫后续核验日志，避免旧审计覆盖更新后的元数据。
  // 1) 按 (userid, work_date, check_time_ms) 合并单日目标候选（rewarded > 终态跳过 > deferred > 临时跳过/试运行），
  //    通过受限 ON CONFLICT DO UPDATE 仅更新旧版回填的 historical 记录，不动在线活记录；
  // 2) 对确凿跨天错写的 historical 重复行，先确保真实工作日的记录已建立，再原子清理错日 historical 副本并重开受影响的 max_per_day。
  const lowerBoundTs = range.fromTs - 86400;
  const limit = Math.max(1, Math.min(2000, Math.floor(Number(pageSize) || AUDIT_SEED_PAGE_SIZE)));
  const settings = await getAttendanceRewardSettings(db);
  const maxPerDay = Number(settings?.maxPerDay || 1);
  const candidatesByKey = new Map();
  const misdatedCandidatesByKey = new Map();
  const discoveredPunches = new Map();
  const workDateLike = `%"workDate":"${range.date}"%`;
  const workDateLikeSpaced = `%"workDate": "${range.date}"%`;
  const workDateLikeLoose = `%"workDate"%${range.date}%`;

  const ingestParsed = (parsed, { allowExistingPunch = false } = {}) => {
    const { isTargetWorkDate, isMisdatedCreatedOnRangeDate } = classifySeedAudit(parsed, range.date);
    const existing = findSeedCandidateByPunch(
      candidatesByKey,
      misdatedCandidatesByKey,
      discoveredPunches,
      parsed.userid,
      parsed.checkTimeMs,
    );
    if (!isTargetWorkDate && !isMisdatedCreatedOnRangeDate && !(allowExistingPunch && existing)) return;

    const key = `${parsed.userid}:${parsed.derivedWorkDate}:${parsed.checkTimeMs}`;
    let storedMap = misdatedCandidatesByKey;
    let storedKey = existing && existing.map === misdatedCandidatesByKey ? existing.key : key;
    if (isTargetWorkDate || (existing && existing.map === candidatesByKey)) {
      const misdated = parsed.auditCreatedDate && parsed.auditCreatedDate !== parsed.derivedWorkDate
        ? parsed.auditCreatedDate
        : '';
      storedMap = candidatesByKey;
      storedKey = existing && existing.map === candidatesByKey ? existing.key : key;
      mergeSeedCandidate(candidatesByKey, storedKey, parsed.incoming, misdated);
    } else {
      mergeSeedCandidate(
        misdatedCandidatesByKey,
        storedKey,
        parsed.incoming,
        range.date,
      );
    }
    discoveredPunches.set(`${parsed.userid}:${parsed.checkTimeMs}`, {
      userid: parsed.userid,
      checkTimeMs: parsed.checkTimeMs,
      workDate: parsed.derivedWorkDate,
      map: storedMap,
      key: storedKey,
    });
  };

  await scanSeedAuditPages(db, {
    sql: `SELECT id, actor_id, actor_name, event_type, message, payload, created_at
         FROM audit_logs
        WHERE event_type IN ('attendance_reward', 'attendance_skip', 'attendance_test_passed')
          AND created_at >= ?
          AND id > ?
          AND (
            payload LIKE ?
            OR payload LIKE ?
            OR payload LIKE ?
            OR (created_at >= ? AND created_at <= ?)
            OR payload NOT LIKE '%"workDate"%'
          )
        ORDER BY id ASC
        LIMIT ?`,
    limit,
    paramsForPage: (lastId, pageLimit) => [
      lowerBoundTs,
      lastId,
      workDateLike,
      workDateLikeSpaced,
      workDateLikeLoose,
      range.fromTs,
      range.toTs,
      pageLimit,
    ],
    onRows: (auditRows) => {
      for (const row of auditRows) {
        const parsed = parseSeedAuditRow(row);
        if (parsed) ingestParsed(parsed);
      }
    },
  });

  if (discoveredPunches.size > 0) {
    const discoveredPunchTimes = [...new Set([...discoveredPunches.values()].map((item) => Number(item.checkTimeMs)).filter((value) => Number.isFinite(value) && value > 0))];
    let verifyLowerBoundTs = lowerBoundTs;
    for (const punch of discoveredPunches.values()) {
      const punchRange = getDateRange(punch.workDate || range.date);
      verifyLowerBoundTs = Math.min(verifyLowerBoundTs, punchRange.fromTs - 86400);
    }
    const punchesByUser = new Map();
    for (const punch of discoveredPunches.values()) {
      if (!punchesByUser.has(punch.userid)) punchesByUser.set(punch.userid, []);
      punchesByUser.get(punch.userid).push(Number(punch.checkTimeMs));
    }
    const scanVerification = async (actorSql, actorParams, punchTimes) => {
      const uniqueTimes = [...new Set(punchTimes.filter((value) => Number.isFinite(value) && value > 0))];
      const punchBatchSize = 40;
      for (let offset = 0; offset < uniqueTimes.length; offset += punchBatchSize) {
        const punchBatch = uniqueTimes.slice(offset, offset + punchBatchSize);
        const likeSql = punchTimestampLikeSql();
        const punchPredicates = punchBatch
          .map(() => `(${likeSql})`)
          .join(' OR ');
        const punchParams = punchBatch.flatMap((checkTimeMs) => punchTimestampLikePatterns(checkTimeMs));
        // eslint-disable-next-line no-await-in-loop
        await scanSeedAuditPages(db, {
          sql: `SELECT id, actor_id, actor_name, event_type, message, payload, created_at
               FROM audit_logs
              WHERE event_type IN ('attendance_reward', 'attendance_skip', 'attendance_test_passed')
                AND ${actorSql}
                AND (${punchPredicates})
                AND created_at >= ?
                AND id > ?
              ORDER BY id ASC
              LIMIT ?`,
          limit,
          paramsForPage: (lastId, pageLimit) => [...actorParams, ...punchParams, verifyLowerBoundTs, lastId, pageLimit],
          onRows: (auditRows) => {
            for (const row of auditRows) {
              const parsed = parseSeedAuditRow(row);
              if (!parsed) continue;
              if (!discoveredPunches.has(`${parsed.userid}:${parsed.checkTimeMs}`)) continue;
              ingestParsed(parsed, { allowExistingPunch: true });
            }
          },
        });
      }
    };
    const userEntries = [...punchesByUser.entries()];
    const userBatchSize = 40;
    for (let offset = 0; offset < userEntries.length; offset += userBatchSize) {
      const batch = userEntries.slice(offset, offset + userBatchSize);
      const actorIds = batch.map(([userid]) => userid);
      const punchTimes = batch.flatMap(([, times]) => times);
      const actorSql = `actor_id IN (${actorIds.map(() => '?').join(', ')})`;
      // eslint-disable-next-line no-await-in-loop
      await scanVerification(actorSql, actorIds, punchTimes);
    }
    await scanVerification("(actor_id IS NULL OR actor_id = '')", [], discoveredPunchTimes);
  }

  const allCandidates = [...candidatesByKey.values(), ...misdatedCandidatesByKey.values()];
  await persistSeedCandidates(db, allCandidates);

  for (const candidate of allCandidates) {
    for (const misdatedWorkDate of candidate.misdatedWorkDates) {
      // eslint-disable-next-line no-await-in-loop
      await deleteMisdatedHistoricalRow(db, { candidate, misdatedWorkDate });
    }
  }

  const reopenSlots = new Map();
  for (const candidate of allCandidates) {
    reopenSlots.set(`${candidate.userid}:${candidate.work_date}`, {
      userid: candidate.userid,
      workDate: candidate.work_date,
    });
    for (const misdatedWorkDate of candidate.misdatedWorkDates) {
      reopenSlots.set(`${candidate.userid}:${misdatedWorkDate}`, {
        userid: candidate.userid,
        workDate: misdatedWorkDate,
      });
    }
  }
  let reopenCandidates = [...reopenSlots.values()];
  if (typeof db?.all === 'function' && reopenCandidates.length) {
    const limited = new Set();
    const slotBatchSize = 40;
    for (let offset = 0; offset < reopenCandidates.length; offset += slotBatchSize) {
      const batch = reopenCandidates.slice(offset, offset + slotBatchSize);
      const predicates = batch.map(() => '(userid = ? AND work_date = ?)').join(' OR ');
      const params = batch.flatMap((slot) => [slot.userid, slot.workDate]);
      // eslint-disable-next-line no-await-in-loop
      const limitRows = await db.all(
        `SELECT DISTINCT userid, work_date FROM attendance_reward_records
          WHERE status = 'skipped' AND skip_reason = 'max_per_day'
            AND (${predicates})`,
        params,
      );
      for (const row of limitRows || []) limited.add(`${row.userid}:${row.work_date}`);
    }
    reopenCandidates = reopenCandidates.filter((slot) => limited.has(`${slot.userid}:${slot.workDate}`));
  }
  for (const slot of reopenCandidates) {
    const runInTx = typeof db?.transaction === 'function' ? (fn) => db.transaction(fn) : (fn) => fn(db);
    // eslint-disable-next-line no-await-in-loop
    await runInTx(async (tx) => {
      if (typeof tx?.exec === 'function') {
        await lockAttendanceRewardSlot(tx, { userid: slot.userid, work_date: slot.workDate });
      }
      const limitRow = typeof tx?.get === 'function'
        ? await tx.get(
          `SELECT id FROM attendance_reward_records
            WHERE userid = ? AND work_date = ? AND status = 'skipped' AND skip_reason = 'max_per_day'
            LIMIT 1`,
          [slot.userid, slot.workDate],
        )
        : null;
      if (!limitRow?.id) return;
      await restoreRewardAuditsForUserDate(tx, {
        userid: slot.userid,
        workDate: slot.workDate,
      });
      await restoreMaxPerDayIfSlotFree(tx, {
        userid: slot.userid,
        workDate: slot.workDate,
        maxPerDay,
      });
    });
  }
}

export async function getAttendanceRewardDailySummary(db, { days = 7, date = '' } = {}) {
  const limit = Math.min(31, Math.max(1, Number(days) || 7));
  const params = [];
  let where = '';
  if (date) {
    where = 'WHERE work_date = ?';
    params.push(String(date));
  }
  const rows = await db.all(
    `SELECT work_date,
        COUNT(*) AS total_records,
        SUM(CASE WHEN status = 'rewarded' THEN 1 ELSE 0 END) AS rewarded_count,
        SUM(CASE WHEN status = 'skipped' THEN 1 ELSE 0 END) AS skipped_count,
        SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS error_count,
        SUM(CASE WHEN event_source = 'reconcile' AND status = 'rewarded' THEN 1 ELSE 0 END) AS auto_compensated_count,
        COALESCE(SUM(CASE WHEN status = 'rewarded' THEN reward_amount ELSE 0 END), 0) AS total_reward_amount,
        MAX(updated_at) AS updated_at
      FROM attendance_reward_records
      ${where}
      GROUP BY work_date
      ORDER BY work_date DESC
      LIMIT ?`,
    [...params, limit],
  );
  return (rows || []).map((row) => ({
    work_date: String(row?.work_date || ''),
    total_records: Number(row?.total_records || 0),
    rewarded_count: Number(row?.rewarded_count || 0),
    skipped_count: Number(row?.skipped_count || 0),
    error_count: Number(row?.error_count || 0),
    anomaly_count: Number(row?.error_count || 0),
    auto_compensated_count: Number(row?.auto_compensated_count || 0),
    total_reward_amount: Number(row?.total_reward_amount || 0),
    updated_at: Number(row?.updated_at || 0),
    has_anomaly: Number(row?.error_count || 0) > 0,
  }));
}

export async function getAttendanceRewardDayDetail(db, { date } = {}) {
  const range = getDateRange(date);
  const rows = await db.all(
    `SELECT userid, user_name_snapshot, work_date, check_time_ms, check_time_text, check_type,
        source_type, time_result, event_source, status, skip_reason, reward_amount,
        reward_reason, notify_status, error_message, updated_at
      FROM attendance_reward_records
      WHERE work_date = ?
      ORDER BY check_time_ms ASC, userid ASC`,
    [range.date],
  );
  return {
    work_date: range.date,
    rows: (rows || []).map((row) => ({
      userid: String(row?.userid || ''),
      user_name_snapshot: row?.user_name_snapshot ? String(row.user_name_snapshot) : String(row?.userid || ''),
      check_time_ms: Number(row?.check_time_ms || 0),
      check_time_text: row?.check_time_text ? String(row.check_time_text) : formatCstTime(row?.check_time_ms, true),
      check_type: row?.check_type ? String(row.check_type) : '',
      source_type: row?.source_type ? String(row.source_type) : '',
      time_result: row?.time_result ? String(row.time_result) : '',
      event_source: row?.event_source ? String(row.event_source) : '',
      status: row?.status ? String(row.status) : '',
      skip_reason: row?.skip_reason ? String(row.skip_reason) : '',
      reward_amount: Number(row?.reward_amount || 0),
      reward_reason: row?.reward_reason ? String(row.reward_reason) : '',
      notify_status: row?.notify_status ? String(row.notify_status) : '',
      error_message: row?.error_message ? String(row.error_message) : '',
      updated_at: Number(row?.updated_at || 0),
    })),
  };
}

// 补偿只是 Stream 实时事件的兜底，按固定时间点各跑一次（attendance/list 按次计量）。
// notify=true 的时间点仍在 8–9 点推送窗口内。
export const ATTENDANCE_RECONCILE_SLOTS = [
  { key: 'morning-1', minutes: 8 * 60 + 20, notify: true },
  { key: 'morning-2', minutes: 8 * 60 + 50, notify: true },
  { key: 'midday', minutes: 11 * 60 + 5, notify: false },
  { key: 'evening', minutes: 18 * 60 + 5, notify: false },
];
const RECONCILE_SLOT_GRACE_MIN = 10;
const RECONCILE_SLOT_MAX_ATTEMPTS = 2;

export function getDueReconcileSlot(now, attempts = new Map()) {
  const minutes = Number(now?.minutes);
  if (!Number.isFinite(minutes)) return null;
  for (const slot of ATTENDANCE_RECONCILE_SLOTS) {
    if (minutes < slot.minutes || minutes >= slot.minutes + RECONCILE_SLOT_GRACE_MIN) continue;
    if ((attempts.get(`${now.date}:${slot.key}`) || 0) >= RECONCILE_SLOT_MAX_ATTEMPTS) continue;
    return slot;
  }
  return null;
}

export function startAttendanceRewardReconcileScheduler({ db, cfg } = {}) {
  let inFlight = false;
  const attempts = new Map();
  async function runOnce() {
    if (inFlight) return;
    const now = getCurrentCstInfo();
    const slot = getDueReconcileSlot(now, attempts);
    if (!slot) return;

    inFlight = true;
    const attemptKey = `${now.date}:${slot.key}`;
    attempts.set(attemptKey, (attempts.get(attemptKey) || 0) + 1);
    try {
      await reconcileAttendanceRewards(db, cfg, { notifyOnReward: slot.notify, skipRewardedUsers: true });
      attempts.set(attemptKey, RECONCILE_SLOT_MAX_ATTEMPTS);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[AttendanceReward] reconcile failed:', err?.message || err);
    } finally {
      inFlight = false;
      for (const key of attempts.keys()) {
        if (!key.startsWith(`${now.date}:`)) attempts.delete(key);
      }
    }
  }
  setTimeout(runOnce, 15000);
  setInterval(runOnce, 60 * 1000);
}

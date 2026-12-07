import { lockAdminAccountProtection } from './adminPermissionService.js';

/**
 * 用户封禁：后台封禁后，该用户的前台会话（含已建立的 SSE 长连接）立即失效。
 * - 前台接口统一返回 403 { error: 'user_banned' }，前端据此弹出封禁提示并停止一切访问（不再重连、不再轮询）；
 * - 已在线的 SSE 连接由路由层在封禁成功后推送 banned 事件并主动断开；
 * - 重新登录（钉钉免登 / OAuth / 外部账号）同样被拒。
 * 封禁只作用于前台身份，不影响后台管理员会话，因此管理员必须先撤掉后台角色才能被封禁。
 */

export const USER_BANNED_ERROR = 'user_banned';
export const USER_BANNED_MESSAGE = '你的账号已被封禁，暂时无法使用 BOB币中心。如有疑问请联系管理员。';
export const MAX_BAN_REASON_LENGTH = 200;

export class UserBanError extends Error {
  constructor(code, message, status = 400) {
    super(message || code);
    this.code = code;
    this.status = status;
  }
}

export function isBannedRow(row) {
  return Number(row?.banned_at || 0) > 0;
}

/** 前台统一的封禁响应体：原因由管理员填写，可为空。 */
export function buildUserBannedBody(row) {
  const reason = row?.ban_reason ? String(row.ban_reason) : '';
  return {
    error: USER_BANNED_ERROR,
    message: USER_BANNED_MESSAGE,
    reason,
    banned_at: Number(row?.banned_at || 0) || null,
  };
}

export function normalizeBanReason(value) {
  const text = value === null || value === undefined ? '' : String(value).replace(/\s+/g, ' ').trim();
  return text.slice(0, MAX_BAN_REASON_LENGTH);
}

/** 读取封禁状态；用户不存在返回 null。 */
export async function getUserBanState(db, userid) {
  const uid = String(userid ?? '').trim();
  if (!db || !uid) return null;
  const row = await db.get(
    'SELECT userid, banned_at, ban_reason, banned_by, banned_by_name FROM users WHERE userid = ? LIMIT 1',
    [uid],
  );
  return row || null;
}

/** 登录入口用：已封禁就抛错，由调用方转成 403 user_banned。 */
export async function assertUserNotBanned(db, userid) {
  const row = await getUserBanState(db, userid);
  if (isBannedRow(row)) {
    const err = new UserBanError(USER_BANNED_ERROR, USER_BANNED_MESSAGE, 403);
    err.body = buildUserBannedBody(row);
    throw err;
  }
}

// 同一用户的封禁/解封在本进程内排队：库里的状态与实时连接上的副作用（推送 banned 并断开 / 放行重连）
// 必须按同一顺序发生，否则“封禁已提交 → 解封提交并放行 → 封禁才去踢人”会让已解封的人被锁屏。
// 生产是单进程（bob.service），实时连接也只在本进程内，所以进程内排队即可覆盖。
const userTransitionQueues = new Map();

export async function runUserBanTransition(userid, fn) {
  const uid = String(userid ?? '').trim();
  const prev = userTransitionQueues.get(uid) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  userTransitionQueues.set(uid, tail);
  try {
    return await run;
  } finally {
    if (userTransitionQueues.get(uid) === tail) userTransitionQueues.delete(uid);
  }
}

async function isAdminIdentity(tx, cfg, userid) {
  const fixed = (Array.isArray(cfg?.adminUserids) ? cfg.adminUserids : []).map((id) => String(id || '').trim());
  if (fixed.includes(userid)) return true;
  const row = await tx.get(
    `SELECT COALESCE(u.is_admin, 0) AS is_admin,
            -- 角色停用也算：停用的角色随时可能被重新启用，那时被封禁的人就同时拥有后台权限。
            EXISTS (SELECT 1 FROM admin_user_roles ur WHERE ur.userid = u.userid) AS has_role
       FROM users u WHERE u.userid = ? LIMIT 1`,
    [userid],
  );
  return Number(row?.is_admin || 0) === 1 || row?.has_role === true || Number(row?.has_role || 0) === 1;
}

/**
 * 封禁用户。与角色分配共用管理员账号保护锁，避免“刚封禁就被授予后台角色”的交错。
 * 重复封禁只更新原因，不改首次封禁时间。
 */
export async function banUser(db, cfg, { userid, reason, operator } = {}) {
  const uid = String(userid ?? '').trim();
  if (!uid) throw new UserBanError('missing userid', '缺少用户 ID');
  const operatorId = String(operator?.userid || '').trim();
  if (operatorId && operatorId === uid) throw new UserBanError('cannot_ban_self', '不能封禁自己');
  const banReason = normalizeBanReason(reason);

  return db.transaction(async (tx) => {
    await lockAdminAccountProtection(tx);
    const user = await tx.get('SELECT userid, banned_at FROM users WHERE userid = ? LIMIT 1', [uid]);
    if (!user) throw new UserBanError('user not found', '用户不存在', 404);
    if (await isAdminIdentity(tx, cfg, uid)) {
      throw new UserBanError('cannot_ban_admin', '该用户是后台管理员，请先撤销其后台角色再封禁', 409);
    }
    await tx.run(
      `UPDATE users
          SET banned_at = COALESCE(banned_at, unixepoch()),
              ban_reason = ?,
              banned_by = ?,
              banned_by_name = ?
        WHERE userid = ?`,
      [banReason, operatorId, String(operator?.name || ''), uid],
    );
    return tx.get(
      'SELECT userid, name, banned_at, ban_reason, banned_by, banned_by_name FROM users WHERE userid = ? LIMIT 1',
      [uid],
    );
  });
}

export async function unbanUser(db, { userid } = {}) {
  const uid = String(userid ?? '').trim();
  if (!uid) throw new UserBanError('missing userid', '缺少用户 ID');
  const result = await db.run(
    `UPDATE users
        SET banned_at = NULL, ban_reason = NULL, banned_by = NULL, banned_by_name = NULL
      WHERE userid = ?`,
    [uid],
  );
  if (Number(result?.changes || 0) < 1) throw new UserBanError('user not found', '用户不存在', 404);
  return { userid: uid };
}

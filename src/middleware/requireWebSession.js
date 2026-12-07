import { parseCookies } from '../services/adminSession.js';
import { getWebSessionLiveState, verifyWebSessionToken } from '../services/webSession.js';
import { buildUserBannedBody } from '../services/userBanService.js';
import { webSessionSigningSecret } from '../utils/sessionCrypto.js';

export function requireWebSession() {
  return async function requireWebSessionMiddleware(req, res, next) {
    const cfg = req.app?.locals?.cfg;
    const db = req.app?.locals?.db;
    const cookies = parseCookies(req.header('cookie'));
    const token = cookies.bob_web_session;

    const secret = webSessionSigningSecret(cfg);

    let payload;
    try {
      payload = verifyWebSessionToken(secret, token);
      if (!payload) return res.status(401).json({ error: 'unauthorized' });
      const live = await getWebSessionLiveState(payload, db, cfg);
      if (live.state === 'banned') {
        // 403 而非 401：前端看到 user_banned 就锁屏停止访问，不会当成登录过期去重新登录。
        res.setHeader('Cache-Control', 'no-store');
        return res.status(403).json(buildUserBannedBody(live.ban));
      }
      if (live.state !== 'ok') return res.status(401).json({ error: 'unauthorized' });
    } catch (err) {
      return res.status(500).json({ error: String(err?.message || err) });
    }

    req.webSession = payload;
    return next();
  };
}

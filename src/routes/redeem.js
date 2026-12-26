import { Router } from 'express';

import { verifyEncoded, QRSignError } from '../utils/qr.js';
import { listRedeemsByUserid } from '../services/redeemService.js';
import { extractBobToken, requireBobToken } from '../middleware/requireBobToken.js';
import { requireSiteEnabled } from '../middleware/requireSiteEnabled.js';
import { requireAnnouncementAccess } from '../middleware/requireAnnouncementAccess.js';
import { verifyBobToken } from '../services/bobTokenService.js';
import { parseCookies } from '../services/adminSession.js';
import { getWebSessionLiveState, verifyWebSessionToken } from '../services/webSession.js';
import { buildUserBannedBody } from '../services/userBanService.js';
import { webSessionSigningSecret } from '../utils/sessionCrypto.js';
import { toBool } from '../services/notifyOpsService.js';
import { redeemConfirmWithNotify } from '../services/bobOpsService.js';
import { publishMallRealtimeEvent } from '../services/mallRealtimeService.js';

export function redeemRouter() {
  const router = Router();
  router.use(requireSiteEnabled());

  router.post('/confirm', requireBobToken(), async (req, res) => {
    const secret = req.app?.locals?.cfg?.qrSignSecret;
    const cfg = req.app?.locals?.cfg;
    const encoded = req.body?.encoded;
    const awaitNotify = toBool(req.query?.await_notify) || toBool(req.body?.await_notify);

    if (!encoded) {
      return res.status(400).json({ error: 'missing encoded' });
    }

    let payload;
    try {
      payload = verifyEncoded(encoded, secret);
    } catch (err) {
      const message = String(err?.message || err);
      if (err instanceof QRSignError) {
        return res.status(400).json({ error: message });
      }
      return res.status(500).json({ error: message });
    }

    try {
      const db = req.app.locals.db;
      const result = await redeemConfirmWithNotify(db, cfg, {
        exchangeId: payload.exchange_id,
        userid: payload.userid,
        productId: payload.product_id,
        productName: payload.product_name,
        bobAmount: payload.bob_amount,
        reason: 'redeem',
        awaitNotify,
      });
      publishMallRealtimeEvent('order_updated', {
        userid: String(payload.userid || ''),
        exchange_id: String(payload.exchange_id || ''),
        status: 'fulfilled',
        source: 'redeem_confirm',
      });
      publishMallRealtimeEvent('balance_changed', {
        userid: String(payload.userid || ''),
        reason: 'redeem_confirm',
      });
      if (result?.market_listing_cancelled) {
        publishMallRealtimeEvent('market_changed', {
          listing_id: String(result.market_listing_id || ''),
          exchange_id: String(payload.exchange_id || ''),
          reason: 'redeem_confirm',
        });
      }

      if (awaitNotify) {
        return res.json(result);
      }
      return res.json({ ok: true, userid: result.userid, balance: result.balance, exchange_id: result.exchange_id });
    } catch (err) {
      const message = String(err?.message || err);
      if (message === 'order has pending late offset') {
        return res.status(409).json({ error: message });
      }
      const status = [
        'missing exchange_id',
        'missing userid',
        'missing product_id',
        'bob_amount must be positive integer',
        'insufficient balance',
        'exchange already redeemed',
        'payload mismatch',
        'order listed on market',
      ].includes(message)
        ? 400
        : 500;
      return res.status(status).json({ error: message });
    }
  });

  async function attachOptionalWebSession(req) {
    if (req.webSession?.userid) return;
    try {
      const cfg = req.app?.locals?.cfg;
      const db = req.app?.locals?.db;
      const cookies = parseCookies(req.header('cookie'));
      const token = cookies.bob_web_session;
      const secret = webSessionSigningSecret(cfg);
      const payload = verifyWebSessionToken(secret, token);
      if (!payload?.userid) return;
      const live = await getWebSessionLiveState(payload, db, cfg);
      if (live.state === 'ok') req.webSession = payload;
      // 封禁用户带着会话 Cookie 来查：不退回到 bob_token 分支，直接按封禁拒绝。
      else if (live.state === 'banned') req.webSessionBan = live.ban;
    } catch {
      // optional
    }
  }

  router.get('/', async (req, res) => {
    const page = req.query.page ? Number(req.query.page) : 1;
    const pageSize = req.query.page_size ? Number(req.query.page_size) : 20;
    try {
      await attachOptionalWebSession(req);
      if (req.webSessionBan) return res.status(403).json(buildUserBannedBody(req.webSessionBan));
      if (req.webSession?.userid) {
        let allowed = false;
        await requireAnnouncementAccess()(req, res, () => { allowed = true; });
        if (!allowed) return;
      }
      const db = req.app.locals.db;
      let userid = req.webSession?.userid ? String(req.webSession.userid).trim() : '';
      if (!userid) {
        const token = extractBobToken(req, { allowBody: false });
        if (!token) return res.status(401).json({ error: 'unauthorized', message: '需要 web session 或 Header X-BOB-Token' });
        const ok = await verifyBobToken(db, token);
        if (!ok) return res.status(401).json({ error: 'invalid bob_token' });
        userid = req.query.userid ? String(req.query.userid).trim() : '';
        if (!userid) return res.status(400).json({ error: 'missing userid' });
      }
      const result = await listRedeemsByUserid(db, { userid, page, pageSize });
      return res.json(result);
    } catch (err) {
      return res.status(500).json({ error: String(err?.message || err) });
    }
  });

  return router;
}

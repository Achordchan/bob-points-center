(function () {
  function pretty(obj) {
    try {
      return JSON.stringify(obj, null, 2);
    } catch (_) {
      return String(obj);
    }
  }

  // 账号被封禁后锁死本页：此后的接口请求一律不再发出，直接返回封禁结果（停止访问）。
  let bannedPayload = null;

  function markUserBanned(payload) {
    if (bannedPayload) return;
    bannedPayload = { error: 'user_banned', ...(payload && typeof payload === 'object' ? payload : {}) };
    try {
      window.dispatchEvent(new CustomEvent('bob:user-banned', { detail: { ...bannedPayload } }));
    } catch (_) {
      // 旧 WebView 不支持 CustomEvent 构造时忽略，页面仍会因请求被拦而停止访问
    }
  }

  function isUserBanned() {
    return Boolean(bannedPayload);
  }

  async function fetchJson(url, opts) {
    if (bannedPayload) return { status: 403, data: { ...bannedPayload } };
    const source = opts || {};
    const timeoutMsRaw = source.timeoutMs;
    const timeoutMs = Number.isFinite(Number(timeoutMsRaw)) ? Number(timeoutMsRaw) : 8000;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error('timeout')), Math.max(1000, timeoutMs));
    const init = { cache: 'no-store', ...source, signal: controller.signal };
    delete init.timeoutMs;
    let resp;
    try {
      resp = await fetch(url, init);
    } finally {
      clearTimeout(timeout);
    }
    const text = await resp.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch (_) {
      data = text;
    }
    if (resp.status === 403 && data && data.error === 'user_banned') markUserBanned(data);
    return { status: resp.status, data };
  }

  async function postJson(url, body, opts) {
    return fetchJson(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
      ...(opts || {}),
    });
  }

  function escapeHtml(s) {
    return String(s)
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
  }

  window.BOB = {
    pretty,
    fetchJson,
    postJson,
    escapeHtml,
    markUserBanned,
    isUserBanned,
  };
})();

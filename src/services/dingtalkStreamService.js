import WebSocket from 'ws';
import { getV1AccessToken } from './dingtalkService.js';

const GATEWAY_ENDPOINT = 'https://api.dingtalk.com/v1.0/gateway/connections/open';

const RECONNECT_INITIAL_MS = 2000;
const RECONNECT_MAX_MS = 64000;
const STABLE_CONNECTION_MS = 30000;
const OPEN_CONNECTION_TIMEOUT_MS = 15000;
const CONNECT_TIMEOUT_MS = 30000;
const HEARTBEAT_CHECK_INTERVAL_MS = 15000;
const HEARTBEAT_PING_AFTER_MS = 45000;
const HEARTBEAT_TIMEOUT_MS = 120000;

function sleep(ms, onCancel) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, Math.max(0, Number(ms) || 0));
    timer.unref?.();
    if (typeof onCancel === 'function') {
      onCancel(() => {
        clearTimeout(timer);
        resolve();
      });
    }
  });
}

function tryParseJson(value, fallback = null) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string' || !value) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function toJsonString(value, fallback = '{}') {
  try {
    return JSON.stringify(value);
  } catch {
    return fallback;
  }
}

function normalizeReason(value) {
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  if (value instanceof ArrayBuffer) return Buffer.from(value).toString('utf8');
  return String(value);
}

function sendProtocolMessage(ws, { messageId, data }) {
  if (ws.readyState !== WebSocket.OPEN) return;
  ws.send(toJsonString({
    code: 200,
    headers: {
      messageId,
      contentType: 'application/json',
    },
    message: 'OK',
    data: toJsonString(data),
  }));
}

async function raceWithDeadline(promise, deadlineMs, errorMessage) {
  if (!Number.isFinite(deadlineMs)) return await promise;
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0) {
    promise.catch(() => {});
    throw new Error(errorMessage);
  }
  let timer = null;
  let timedOut = false;
  try {
    return await Promise.race([
      promise,
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error(errorMessage));
        }, remaining);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (timedOut) promise.catch(() => {});
  }
}

async function openConnection(cfg, { openTimeoutMs = OPEN_CONNECTION_TIMEOUT_MS, getTokenFn = getV1AccessToken } = {}) {
  const appKey = cfg?.dingtalk?.appKey;
  const appSecret = cfg?.dingtalk?.appSecret;
  if (!appKey || !appSecret) {
    throw new Error('DINGTALK_APP_KEY or DINGTALK_APP_SECRET missing');
  }

  const timeoutMs = Number(openTimeoutMs) > 0 ? Number(openTimeoutMs) : Infinity;
  const deadlineMs = Number.isFinite(timeoutMs) ? Date.now() + timeoutMs : Infinity;

  const token = await raceWithDeadline(
    Promise.resolve().then(() => getTokenFn(cfg)),
    deadlineMs,
    `dingtalk stream open timeout (${openTimeoutMs}ms) during token acquisition`,
  );

  const remainingMs = Number.isFinite(deadlineMs) ? deadlineMs - Date.now() : Infinity;
  if (remainingMs <= 0) {
    throw new Error(`dingtalk stream open timeout (${openTimeoutMs}ms) before gateway request`);
  }
  const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' && Number.isFinite(remainingMs)
    ? AbortSignal.timeout(Math.max(1, Math.ceil(remainingMs)))
    : undefined;
  const resp = await raceWithDeadline(
    fetch(GATEWAY_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-acs-dingtalk-access-token': token,
      },
      signal,
      body: JSON.stringify({
        clientId: appKey,
        clientSecret: appSecret,
        subscriptions: [
          { type: 'EVENT', topic: '*' },
          { type: 'CALLBACK', topic: '/v1.0/im/bot/messages/get' },
        ],
        ua: 'bob-server/1.0',
      }),
    }),
    deadlineMs,
    `dingtalk stream open timeout (${openTimeoutMs}ms) during gateway request`,
  );

  const text = await raceWithDeadline(
    resp.text(),
    deadlineMs,
    `dingtalk stream open timeout (${openTimeoutMs}ms) reading gateway response`,
  );
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`dingtalk stream gateway invalid json: ${text}`);
  }
  if (!resp.ok) {
    throw new Error(`dingtalk stream gateway http ${resp.status}: ${text}`);
  }

  const endpoint = data?.endpoint;
  const ticket = data?.ticket;
  if (!endpoint || !ticket) {
    throw new Error(`dingtalk stream gateway missing endpoint/ticket: ${text}`);
  }
  return { endpoint, ticket };
}

export function connectWebSocket({
  endpoint,
  ticket,
  handlers,
  onDisconnect,
  connectTimeoutMs = CONNECT_TIMEOUT_MS,
  heartbeatCheckIntervalMs = HEARTBEAT_CHECK_INTERVAL_MS,
  heartbeatPingAfterMs = HEARTBEAT_PING_AFTER_MS,
  heartbeatTimeoutMs = HEARTBEAT_TIMEOUT_MS,
} = {}) {
  const url = ticket ? `${endpoint}?ticket=${encodeURIComponent(ticket)}` : String(endpoint);
  console.log('[DingtalkStream] connecting…');

  const ws = new WebSocket(url);
  let openedAt = 0;
  let lastActivityAt = Date.now();
  let lastSystemTopic = '';
  let lastDisconnectReason = '';
  let heartbeatTimedOut = false;
  let connectTimedOut = false;
  let disconnectNotified = false;
  let heartbeatTimer = null;
  let connectTimer = null;

  function clearTimers() {
    if (connectTimer) {
      clearTimeout(connectTimer);
      connectTimer = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function touchActivity() {
    lastActivityAt = Date.now();
  }

  if (Number(connectTimeoutMs) > 0) {
    connectTimer = setTimeout(() => {
      if (ws.readyState === WebSocket.CONNECTING) {
        connectTimedOut = true;
        console.warn(`[DingtalkStream] connect timeout (${connectTimeoutMs}ms), terminating socket`);
        try { ws.terminate(); } catch {}
      }
    }, Number(connectTimeoutMs));
    connectTimer.unref?.();
  }

  ws.on('pong', () => {
    touchActivity();
  });

  ws.on('ping', () => {
    touchActivity();
  });

  ws.addEventListener('open', () => {
    openedAt = Date.now();
    touchActivity();
    if (connectTimer) {
      clearTimeout(connectTimer);
      connectTimer = null;
    }
    console.log('[DingtalkStream] connected');

    if (Number(heartbeatTimeoutMs) > 0 && Number(heartbeatCheckIntervalMs) > 0) {
      heartbeatTimer = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) return;
        const idleMs = Date.now() - lastActivityAt;
        if (idleMs >= Number(heartbeatTimeoutMs)) {
          heartbeatTimedOut = true;
          console.warn(`[DingtalkStream] heartbeat timeout (idleMs=${idleMs}), terminating stale connection`);
          clearTimers();
          try { ws.terminate(); } catch {}
          return;
        }
        if (Number(heartbeatPingAfterMs) > 0 && idleMs >= Number(heartbeatPingAfterMs)) {
          try { ws.ping(); } catch {}
        }
      }, Number(heartbeatCheckIntervalMs));
      heartbeatTimer.unref?.();
    }
  });

  ws.addEventListener('message', (ev) => {
    touchActivity();
    let msg;
    try {
      msg = JSON.parse(String(ev.data || ''));
    } catch {
      return;
    }

    const type = msg?.type;
    const headers = msg?.headers || {};
    const messageId = headers?.messageId || headers?.message_id || '';
    const topic = headers?.topic || '';
    const eventType = headers?.eventType || topic;

    if (type === 'SYSTEM') {
      lastSystemTopic = topic;
      const systemData = tryParseJson(msg?.data, {});

      if (topic === 'ping') {
        sendProtocolMessage(ws, {
          messageId,
          data: { opaque: systemData?.opaque || '' },
        });
        return;
      }

      if (topic === 'disconnect') {
        lastDisconnectReason = String(systemData?.reason || '');
        console.warn(`[DingtalkStream] server requested disconnect${lastDisconnectReason ? ` reason=${JSON.stringify(lastDisconnectReason)}` : ''}`);
        return;
      }
    }

    if (type === 'EVENT' || type === 'CALLBACK') {
      sendProtocolMessage(ws, {
        messageId,
        data: type === 'CALLBACK'
          ? { response: null }
          : { status: 'SUCCESS', message: 'success' },
      });

      const handler = handlers?.[eventType] || handlers?.[topic] || handlers?.['*'];
      if (typeof handler === 'function') {
        Promise.resolve()
          .then(() => handler({ topic: eventType, headers, data: msg?.data, raw: msg }))
          .catch((err) => console.error('[DingtalkStream] handler error:', err));
      }
    }
  });

  ws.addEventListener('error', (ev) => {
    console.error('[DingtalkStream] websocket error:', ev?.message || ev);
  });

  ws.addEventListener('close', (ev) => {
    clearTimers();
    if (disconnectNotified) return;
    disconnectNotified = true;
    const uptimeMs = openedAt > 0 ? Date.now() - openedAt : 0;
    const closeReason = normalizeReason(ev?.reason);
    const reasonParts = [];
    if (closeReason) reasonParts.push(`reason=${JSON.stringify(closeReason)}`);
    if (lastDisconnectReason) reasonParts.push(`serverReason=${JSON.stringify(lastDisconnectReason)}`);
    if (lastSystemTopic) reasonParts.push(`lastSystemTopic=${JSON.stringify(lastSystemTopic)}`);
    if (heartbeatTimedOut) reasonParts.push('heartbeatTimeout=true');
    if (connectTimedOut) reasonParts.push('connectTimeout=true');
    reasonParts.push(`uptimeMs=${uptimeMs}`);
    console.warn(`[DingtalkStream] disconnected (code=${ev.code}${reasonParts.length ? ` ${reasonParts.join(' ')}` : ''})`);
    if (typeof onDisconnect === 'function') {
      onDisconnect({
        code: ev.code,
        reason: closeReason,
        serverReason: lastDisconnectReason,
        lastSystemTopic,
        heartbeatTimedOut,
        connectTimedOut,
        uptimeMs,
      });
    }
  });

  return ws;
}

export function startDingtalkStream(cfg, handlers = {}, options = {}) {
  let stopped = false;
  let ws = null;
  let cancelSleep = null;
  const initialDelay = Math.max(50, Number(options.reconnectInitialMs) || RECONNECT_INITIAL_MS);
  const maxDelay = Math.max(initialDelay, Number(options.reconnectMaxMs) || RECONNECT_MAX_MS);
  const stableMs = Math.max(0, Number(options.stableConnectionMs ?? STABLE_CONNECTION_MS));
  const openTimeoutMs = options.openTimeoutMs ?? OPEN_CONNECTION_TIMEOUT_MS;
  const getTokenFn = typeof options.getV1AccessTokenFn === 'function' ? options.getV1AccessTokenFn : getV1AccessToken;
  const openFn = typeof options.openConnectionFn === 'function'
    ? (c) => raceWithDeadline(
        Promise.resolve().then(() => options.openConnectionFn(c)),
        Number(openTimeoutMs) > 0 ? Date.now() + Number(openTimeoutMs) : Infinity,
        `dingtalk stream open timeout (${openTimeoutMs}ms)`,
      )
    : (c) => openConnection(c, { openTimeoutMs, getTokenFn });
  let reconnectDelay = initialDelay;

  async function connect() {
    while (!stopped) {
      let session = { uptimeMs: 0 };
      try {
        const { endpoint, ticket } = await openFn(cfg);
        if (stopped) break;

        await new Promise((resolve) => {
          ws = connectWebSocket({
            endpoint,
            ticket,
            handlers,
            connectTimeoutMs: options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS,
            heartbeatCheckIntervalMs: options.heartbeatCheckIntervalMs ?? HEARTBEAT_CHECK_INTERVAL_MS,
            heartbeatPingAfterMs: options.heartbeatPingAfterMs ?? HEARTBEAT_PING_AFTER_MS,
            heartbeatTimeoutMs: options.heartbeatTimeoutMs ?? HEARTBEAT_TIMEOUT_MS,
            onDisconnect: (meta) => {
              session = meta || { uptimeMs: 0 };
              resolve();
            },
          });
        });
      } catch (err) {
        if (!stopped) {
          console.error('[DingtalkStream] connection failed:', err?.message || err);
        }
      }

      if (!stopped) {
        const stable = Number(session?.uptimeMs || 0) >= stableMs;
        console.log(`[DingtalkStream] reconnecting in ${reconnectDelay / 1000}s…`);
        await sleep(reconnectDelay, (cancel) => { cancelSleep = cancel; });
        cancelSleep = null;
        reconnectDelay = stable
          ? initialDelay
          : Math.min(reconnectDelay * 2, maxDelay);
      }
    }
  }

  connect();

  return {
    stop() {
      stopped = true;
      if (typeof cancelSleep === 'function') {
        cancelSleep();
        cancelSleep = null;
      }
      try { ws?.terminate(); } catch {
        try { ws?.close(); } catch {}
      }
    },
  };
}

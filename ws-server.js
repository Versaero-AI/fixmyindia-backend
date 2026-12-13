// ws-server.js
// Realtime WebSocket fan-out for FixMyIndia.
//
// Multi-instance safe:
//   - Socket registry lives in Redis (user:sockets:<userId>), not in process.
//   - Each node only writes/evicts ITS OWN socket ids.
//   - Every node subscribes to Redis pattern `evt:*` and forwards an event
//     only to the local sockets that SUBSCRIBED to that scope, so an event
//     reaches exactly the sockets authorised for it — never everyone.
//
// Protocol (client -> server):
//   { type: 'ping' }                                       -> { type: 'pong' }
//   { type: 'subscribe', scope, reqId? }                   -> subscribed | error
//   { type: 'unsubscribe', scope, reqId? }                 -> unsubscribed
//   { type: 'subscriptions', reqId? }                      -> { type:'subscriptions', scopes:[...] }
//   { type: 'resume', scope?, lastEventId?, limit?, reqId? } -> replayed
//   { type: 'ack', messageId, event, deviceId? }           -> ack:ok
// Protocol (server -> client):
//   { type: 'connected', userId, socketId, sessionId, scopes:[...] }
//   { type: 'subscribed', scope, lastEventId, reqId? }
//   { type: 'error', code, scope?, reqId? }
//   { type: 'replayed', scope, count, lastEventId, hasMore, expired, reqId? }
//   ...domain event envelopes (see src/lib/events/envelope.js)
//
// Legacy compatibility: `notification.created` is delivered in the historical
// shape ({ type:'notification', id, title, body, data, sentAt, eventId }) so
// existing mobile/web clients keep working. `eventId` on those frames is the
// Redis stream cursor, exactly as before.
require('dotenv').config();

const crypto = require('crypto');
const http = require('http');
const path = require('path');
const WebSocket = require('ws');
const jwt = require('jsonwebtoken');

const log = require('./src/lib/logger');
const { validateConfig } = require('./src/lib/config');
const { redis, redisSub, quit: quitRedis } = require('./src/lib/redis');
const { readScopeEvents, streamTail } = require('./src/lib/events/bus');
const { authorizeScope } = require('./src/lib/events/authorization');
const { parseScope } = require('./src/lib/events/scopes');
const { createRateLimiter } = require('./src/lib/throttle');
const { extractToken, selectProtocol } = require('./src/lib/ws-auth');
const prisma = require(path.join(__dirname, 'src', 'config', 'prisma'));
const metrics = require('./src/lib/metrics');

validateConfig();

const NODE_ID = `${process.env.HOSTNAME || 'node'}:${process.pid}:${crypto.randomBytes(3).toString('hex')}`;

const __wsPortRaw = process.env.WS_PORT || process.env.PORT_WS || process.env.PORT || '4001';
const parsed = parseInt(String(__wsPortRaw).replace(/[^0-9]/g, ''), 10);
const WS_PORT = Number.isFinite(parsed) && parsed > 0 ? parsed : 4001;

// --- limits -----------------------------------------------------------------
// Overridable via env so operators can tune per deployment and the test
// harness can open many connections from one IP. Defaults are production-safe.
function envInt(name, fallback) {
  const raw = parseInt(String(process.env[name] || ''), 10);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

const MAX_FRAME_BYTES = 4 * 1024;        // inbound client frame cap
const MAX_SUBSCRIPTIONS = 50;            // per socket
const MAX_REPLAY_LIMIT = 200;            // per resume request
const CONN_LIMIT = {
  windowMs: envInt('WS_CONN_WINDOW_MS', 10 * 1000),
  max: envInt('WS_CONN_LIMIT', 30)
};                                      // per IP
const MSG_LIMIT = {
  windowMs: envInt('WS_MSG_WINDOW_MS', 10 * 1000),
  max: envInt('WS_MSG_LIMIT', 120)
};                                      // per socket
const SUB_LIMIT = {
  windowMs: envInt('WS_SUB_WINDOW_MS', 60 * 1000),
  max: envInt('WS_SUB_LIMIT', 60)
};                                      // subscribe churn per socket

const connLimiter = createRateLimiter(CONN_LIMIT);
const msgLimiter = createRateLimiter(MSG_LIMIT);
const subLimiter = createRateLimiter(SUB_LIMIT);

// Browser origins. Same defaults as the API so local dev works out of the box.
const allowedOrigins = (process.env.CORS_ORIGINS ||
  'http://localhost:3000,http://localhost:5173,http://localhost:4000')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

function originAllowed(origin) {
  // Non-browser clients (mobile apps, curl) send no Origin header.
  if (!origin) return true;
  return allowedOrigins.includes(origin);
}

// In-process registry of sockets owned by THIS node only.
const socketMap = new Map(); // socketId -> { ws, userId, sessionId, scopes:Set }

function makeSocketId(userId) {
  return `${userId}:${Date.now()}:${crypto.randomInt(1e6)}`;
}

function extractUserIdFromPayload(payload) {
  if (!payload) return null;
  return payload.sub || payload.id || null;
}

function sendJson(ws, obj) {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj));
    metrics.inc('ws_frames_sent_total', {}, 1);
  } catch (err) {
    log.warn({ mod: 'ws' }, 'send failed', err.message);
  }
}

/** Shape an envelope for the wire (legacy notification compat). */
function toClientFrame(envelope) {
  if (envelope.type === 'notification.created') {
    const p = envelope.payload || {};
    return JSON.stringify({
      type: 'notification',
      id: p.notificationId || null,
      category: p.category || null,
      title: p.title || null,
      body: p.body || null,
      data: p.data || {},
      sentAt: Date.parse(envelope.occurredAt) || Date.now(),
      eventId: envelope.streamId || envelope.eventId || null,
      eventType: 'notification.created'
    });
  }
  return JSON.stringify(envelope);
}

// ---------------------------------------------------------------------------
// HTTP server (health) + WebSocket upgrade with origin validation
// ---------------------------------------------------------------------------
const server = http.createServer((req, res) => {
  if (req.url === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ status: 'ok', uptime: process.uptime(), nodeId: NODE_ID }));
  }
  if (req.url === '/readyz') {
    // Readiness: can we fan events out? (DB is only needed for auth/subscribes)
    Promise.race([
      redis.ping(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 1500))
    ])
      .then(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ready', checks: { redis: 'ok' } }));
      })
      .catch(() => {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'unavailable', checks: { redis: 'error' } }));
      });
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not Found' }));
});

// handleProtocols: echo `fixmyindia.v1` only — never the JWT a client may
// have offered as a second subprotocol (it would land in proxy access logs).
const wss = new WebSocket.Server({
  noServer: true,
  maxPayload: MAX_FRAME_BYTES,
  handleProtocols: selectProtocol
});

server.on('upgrade', (req, socket, head) => {
  const origin = req.headers.origin || null;

  if (!originAllowed(origin)) {
    log.warn({ mod: 'ws' }, 'upgrade rejected: origin not allowed', origin);
    metrics.inc('ws_upgrade_rejected_total', { reason: 'origin' }, 1);
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  const ip = (req.socket && req.socket.remoteAddress) || 'unknown';
  const verdict = connLimiter.check(`conn:${ip}`);
  if (!verdict.allowed) {
    metrics.inc('ws_upgrade_rejected_total', { reason: 'rate' }, 1);
    socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

server.listen(WS_PORT, () => {
  log.info({ mod: 'ws', nodeId: NODE_ID }, `listening on ws://0.0.0.0:${WS_PORT}`);
});
server.on('error', (err) => {
  log.error({ mod: 'ws' }, 'http server error', err);
  process.exit(1);
});
metrics.setGauge('ws_nodes_total', {}, 1);

// ---------------------------------------------------------------------------
// Redis pub/sub -> forward to local sockets SUBSCRIBED to that scope
// ---------------------------------------------------------------------------
redisSub.psubscribe('evt:*').then(() => {
  log.info({ mod: 'ws' }, 'subscribed to pattern evt:*');
}).catch((err) => log.error({ mod: 'ws' }, 'psubscribe failed', err));

redisSub.on('pmessage', (pattern, channel, message) => {
  try {
    // `evt:<scope>` is the single event path (outbox worker -> bus -> here).
    const scope = channel.startsWith('evt:') ? channel.slice(4) : channel;
    if (!parseScope(scope)) return;

    for (const [socketId, ent] of socketMap) {
      if (!ent.scopes.has(scope)) continue;
      if (ent.ws.readyState !== WebSocket.OPEN) continue;
      try {
        ent.ws.send(message);
        metrics.inc('ws_events_sent_total', {}, 1);
      } catch (err) {
        log.warn({ mod: 'ws' }, 'send error for', socketId, err.message);
      }
    }
  } catch (err) {
    log.error({ mod: 'ws' }, 'error handling redis message', err);
  }
});

// ---------------------------------------------------------------------------
// Sweeper: remove socket ids whose owning node is gone (crash / scale-in).
// A socket id is stale when its `socket:<id>` heartbeat key has expired.
// ---------------------------------------------------------------------------
const SWEEP_INTERVAL_MS = 60 * 1000;
setInterval(async () => {
  try {
    // SCAN, not KEYS — KEYS blocks the whole Redis instance
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', 'user:sockets:*', 'COUNT', 100);
      cursor = next;
      for (const key of keys) {
        const socketIds = await redis.smembers(key);
        for (const sid of socketIds) {
          const alive = await redis.exists(`socket:${sid}`);
          if (!alive) {
            await redis.srem(key, sid);
            log.info({ mod: 'ws' }, 'swept stale socket', sid, 'from', key);
          }
        }
        const left = await redis.scard(key);
        if (left === 0) await redis.del(key);
      }
    } while (cursor !== '0');
  } catch (err) {
    log.warn({ mod: 'ws' }, 'sweep error', err.message);
  }
}, SWEEP_INTERVAL_MS);

// ---------------------------------------------------------------------------
// Client frame validation
// ---------------------------------------------------------------------------
const FRAME_TYPES = new Set(['ping', 'subscribe', 'unsubscribe', 'subscriptions', 'resume', 'ack']);

function parseFrame(raw) {
  if (!Buffer.isBuffer(raw)) raw = Buffer.from(String(raw));
  if (raw.length > MAX_FRAME_BYTES) return { error: 'frame_too_large' };

  let msg;
  try {
    msg = JSON.parse(raw.toString('utf8'));
  } catch {
    return { error: 'bad_json' };
  }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return { error: 'bad_shape' };
  if (typeof msg.type !== 'string' || !FRAME_TYPES.has(msg.type)) return { error: 'unknown_type' };
  return { msg };
}

// ---------------------------------------------------------------------------
// Connection handling
// ---------------------------------------------------------------------------
wss.on('connection', async (ws, req) => {
  let socketId = null;
  let userId = null;
  let role = null;

  try {
    // Authorization header > Sec-WebSocket-Protocol > legacy ?token=
    const { token, source } = extractToken(req);
    if (!token) {
      log.warn({ mod: 'ws' }, 'connection rejected — no token provided');
      metrics.inc('ws_conn_rejected_total', { reason: 'no_token' }, 1);
      ws.close(4001, 'no_token');
      return;
    }
    metrics.inc('ws_token_source_total', { source }, 1);

    let payload;
    try {
      payload = jwt.verify(token, process.env.JWT_SECRET);
    } catch (err) {
      log.warn({ mod: 'ws' }, 'token verify failed:', err.message);
      metrics.inc('ws_conn_rejected_total', { reason: 'bad_token' }, 1);
      ws.close(4002, 'invalid_token');
      return;
    }

    userId = extractUserIdFromPayload(payload);
    if (!userId) {
      log.warn({ mod: 'ws' }, 'token payload missing user id');
      ws.close(4003, 'invalid_payload');
      return;
    }

    // Roles and status always come from the database — never from the token.
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, status: true, role: true }
    });

    if (!user) {
      log.warn({ mod: 'ws' }, 'auth failed: user not found', userId);
      ws.close(4004, 'user_not_found');
      return;
    }
    if (['banned', 'deleted'].includes(user.status)) {
      log.warn({ mod: 'ws' }, 'auth failed: user banned/deleted', userId, user.status);
      ws.close(4005, 'forbidden');
      return;
    }
    if (user.status === 'disabled') {
      log.warn({ mod: 'ws' }, 'auth failed: user disabled', userId);
      ws.close(4006, 'disabled');
      return;
    }
    role = user.role;

    socketId = makeSocketId(userId);
    const sessionId = crypto.randomUUID();

    // Every socket is implicitly subscribed to its own private channel so
    // existing clients that never send `subscribe` keep receiving
    // notifications exactly as before.
    const scopes = new Set([`user:${userId}`]);

    socketMap.set(socketId, { ws, userId, role, sessionId, scopes, connectedAt: Date.now() });

    await redis.sadd(`user:sockets:${userId}`, socketId);
    await redis.set(
      `socket:${socketId}`,
      JSON.stringify({ userId, nodeId: NODE_ID, sessionId }),
      'EX', 60 * 60 * 24
    );

    ws.__socketId = socketId;
    ws.__userId = userId;
    ws.isAlive = true;
    ws.__lastFrame = Date.now();

    metrics.inc('ws_connections_total', {}, 1);
    metrics.setGauge('ws_active_connections', {}, socketMap.size);
    log.info({ mod: 'ws' }, 'connected', { userId, socketId, sessionId, node: NODE_ID });

    ws.on('pong', () => { ws.isAlive = true; });

    ws.on('message', async (raw) => {
      const verdict = msgLimiter.check(`msg:${socketId}`);
      if (!verdict.allowed) {
        metrics.inc('ws_frame_rejected_total', { reason: 'rate' }, 1);
        return sendJson(ws, { type: 'error', code: 'rate_limited' });
      }

      const { msg, error } = parseFrame(raw);
      if (error) {
        metrics.inc('ws_frame_rejected_total', { reason: error }, 1);
        return sendJson(ws, { type: 'error', code: error });
      }

      const ent = socketMap.get(socketId);
      if (!ent) return;

      try {
        switch (msg.type) {
          case 'ping':
            return sendJson(ws, { type: 'pong', ts: Date.now() });

          case 'subscriptions':
            return sendJson(ws, {
              type: 'subscriptions',
              scopes: [...ent.scopes],
              reqId: msg.reqId || null
            });

          case 'subscribe':
            return await handleSubscribe(ws, ent, msg);

          case 'unsubscribe': {
            const scope = String(msg.scope || '');
            ent.scopes.delete(scope);
            metrics.inc('ws_unsubscribes_total', {}, 1);
            return sendJson(ws, { type: 'unsubscribed', scope, reqId: msg.reqId || null });
          }

          case 'resume':
            return await handleResume(ws, ent, msg);

          case 'ack': {
            if (typeof msg.messageId !== 'string') {
              return sendJson(ws, { type: 'error', code: 'bad_shape', reqId: msg.reqId || null });
            }
            const field = msg.event === 'read' ? 'readAt' : 'deliveredAt';
            await prisma.messageDelivery.updateMany({
              where: {
                messageId: msg.messageId,
                userId,
                ...(typeof msg.deviceId === 'string' ? { deviceId: msg.deviceId } : {})
              },
              data: { [field]: new Date() }
            });
            metrics.inc('ws_acks_total', { event: msg.event || 'delivered' }, 1);
            return sendJson(ws, {
              type: 'ack:ok',
              messageId: msg.messageId,
              event: msg.event || 'delivered'
            });
          }

          default:
            return sendJson(ws, { type: 'error', code: 'unknown_type' });
        }
      } catch (err) {
        log.warn({ mod: 'ws' }, 'message handler error', err.message);
        sendJson(ws, { type: 'error', code: 'server_error' });
      }
    });

    ws.on('close', async (code, reason) => {
      log.info({ mod: 'ws' }, 'closed', { userId, socketId, code, reason: String(reason || '') });
      try {
        // Only remove OUR socket id — never another node's.
        await redis.srem(`user:sockets:${userId}`, socketId);
        await redis.del(`socket:${socketId}`);
      } catch (err) {
        log.warn({ mod: 'ws' }, 'redis cleanup err', err.message);
      }
      socketMap.delete(socketId);
      metrics.setGauge('ws_active_connections', {}, socketMap.size);
    });

    ws.on('error', (err) => log.warn({ mod: 'ws' }, 'socket error', err && err.message));

    sendJson(ws, {
      type: 'connected',
      userId,
      socketId,
      sessionId,
      nodeId: NODE_ID,
      scopes: [...scopes]
    });
  } catch (err) {
    log.error({ mod: 'ws' }, 'unexpected connection error', err);
    try { ws.close(1011, 'server_error'); } catch { /* ignore */ }
    if (socketId) socketMap.delete(socketId);
  }

  // --- handlers (declared after connection setup so they close over state) ---

  async function handleSubscribe(ws2, ent2, msg) {
    const scope = typeof msg.scope === 'string' ? msg.scope : '';
    const reqId = msg.reqId || null;

    const churn = subLimiter.check(`sub:${socketId}`);
    if (!churn.allowed) {
      metrics.inc('ws_subscribe_denied_total', { reason: 'rate' }, 1);
      return sendJson(ws2, { type: 'error', code: 'rate_limited', scope, reqId });
    }

    if (ent2.scopes.has(scope)) {
      // Already subscribed — idempotent ack with the current cursor.
      const tail = await streamTail(scope);
      return sendJson(ws2, { type: 'subscribed', scope, lastEventId: tail, reqId });
    }

    if (ent2.scopes.size >= MAX_SUBSCRIPTIONS) {
      metrics.inc('ws_subscribe_denied_total', { reason: 'limit' }, 1);
      return sendJson(ws2, { type: 'error', code: 'too_many_subscriptions', scope, reqId });
    }

    let verdict;
    try {
      verdict = await authorizeScope(scope, { userId, role }, { prisma });
    } catch (err) {
      log.error({ mod: 'ws' }, 'authorizeScope failed', err);
      return sendJson(ws2, { type: 'error', code: 'server_error', scope, reqId });
    }

    if (!verdict.ok) {
      metrics.inc('ws_subscribe_denied_total', { reason: verdict.code }, 1);
      // One indistinguishable answer for "does not exist" and "not allowed"
      // so subscription attempts cannot be used to enumerate ids.
      log.info({ mod: 'ws' }, 'subscription denied', { userId, scope, code: verdict.code });
      return sendJson(ws2, { type: 'error', code: 'denied', scope, reqId });
    }

    ent2.scopes.add(scope);
    metrics.inc('ws_subscribes_total', { scope: parseScope(scope)?.kind || 'unknown' }, 1);

    // Hand back the current tail so the client has a resume cursor before
    // any live event arrives (snapshot -> subscribe -> resume pattern).
    const tail = await streamTail(scope);
    sendJson(ws2, { type: 'subscribed', scope, lastEventId: tail, reqId });
  }

  async function handleResume(ws2, ent2, msg) {
    const scope = typeof msg.scope === 'string' && msg.scope ? msg.scope : `user:${userId}`;
    const reqId = msg.reqId || null;

    if (!ent2.scopes.has(scope)) {
      metrics.inc('ws_resume_denied_total', {}, 1);
      return sendJson(ws2, { type: 'error', code: 'denied', scope, reqId });
    }

    const limit = Math.max(1, Math.min(Number(msg.limit) || 50, MAX_REPLAY_LIMIT));
    const result = await readScopeEvents(scope, msg.lastEventId || null, limit);

    for (const ev of result.events) {
      if (!ev) continue;
      sendJson(ws2, toClientFrame(ev));
    }

    metrics.inc('ws_resumes_total', { expired: String(result.expired) }, 1);
    sendJson(ws2, {
      type: 'replayed',
      scope,
      count: result.events.length,
      lastEventId: result.lastEventId,
      hasMore: !!result.hasMore,
      expired: !!result.expired,
      reqId
    });
  }
});

// ---------------------------------------------------------------------------
// Heartbeat — also refreshes the Redis `socket:<id>` keys the sweeper relies
// on (otherwise a node running >24h would have its live sockets swept).
// ---------------------------------------------------------------------------
setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) return ws.terminate();
    ws.isAlive = false;
    try { ws.ping(); } catch { /* ignore */ }
  });

  for (const socketId of socketMap.keys()) {
    redis.expire(`socket:${socketId}`, 60 * 60 * 24).catch(() => {});
  }
}, 30 * 1000);

// ---------------------------------------------------------------------------
// Graceful shutdown (SIGTERM from PM2 / k8s, SIGINT from ctrl-c)
// ---------------------------------------------------------------------------
async function shutdown(signal) {
  log.info({ mod: 'ws' }, `shutting down (${signal})`);
  try {
    wss.clients.forEach((ws) => {
      try { ws.close(1001, 'server_shutdown'); } catch { /* ignore */ }
    });
    await new Promise((resolve) => server.close(resolve));
    await quitRedis();
    try { await prisma.$disconnect(); } catch { /* ignore */ }
  } catch (err) {
    log.error({ mod: 'ws' }, 'shutdown error', err);
  }
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (reason) => log.error({ mod: 'ws' }, 'unhandledRejection', reason));
process.on('uncaughtException', (err) => {
  log.error({ mod: 'ws' }, 'uncaughtException', err);
  shutdown('uncaughtException');
});

// Exported for tests (the server still starts on require, as before).
module.exports = { server, wss, socketMap, toClientFrame, originAllowed, parseFrame };

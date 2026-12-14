// ws-server.js
// Realtime WebSocket fan-out for FixMyIndia.
//
// Multi-instance safe:
//   - Socket registry lives in Redis (user:sockets:<userId> set), not in process.
//   - Each node only writes/evicts ITS OWN socket ids — a node never removes
//     another node's entries (the previous code did, which broke scaling).
//   - Events are published to Redis pub/sub AND appended to a capped Redis
//     stream (user:events:<userId>) so clients can resume after a reconnect.
//
// Protocol (client -> server):
//   { type: 'ping' }                              -> { type: 'pong' }
//   { type: 'resume', lastEventId?: string }      -> replay of missed events
//   { type: 'ack', messageId, event: 'delivered'|'read' } -> delivery receipts
// Protocol (server -> client):
//   { type: 'connected', userId, socketId, sessionId }
//   { type: 'replayed', count, lastEventId }
//   ...any user event (with eventId when available)
require('dotenv').config();

const crypto = require('crypto');
const path = require('path');
const WebSocket = require('ws');

const log = require('./src/lib/logger');
const { validateConfig } = require('./src/lib/config');
const { redis, redisSub, redisFailFast, withTimeout, readEventsAfter, quit: quitRedis } = require('./src/lib/redis');
const prisma = require(path.join(__dirname, 'src', 'config', 'prisma'));
const metrics = require('./src/lib/metrics');

validateConfig();

const NODE_ID = `${process.env.HOSTNAME || 'node'}:${process.pid}:${crypto.randomBytes(3).toString('hex')}`;

// Safe port parsing
const __wsPortRaw = process.env.WS_PORT || process.env.PORT_WS || process.env.PORT || '4001';
const parsed = parseInt(String(__wsPortRaw).replace(/[^0-9]/g, ''), 10);
const WS_PORT = Number.isFinite(parsed) && parsed > 0 ? parsed : 4001;

// ---------------------------------------------------------------------------
// Connection policy (findings 3B / 3C)
// ---------------------------------------------------------------------------

// Origin allowlist — the SAME list the HTTP API uses for CORS (validateConfig
// above already refuses localhost/'*' when NODE_ENV=production). Browsers
// always send Origin on a WS handshake; non-browser clients (mobile apps)
// may send none, which is allowed — identical to the HTTP CORS policy.
const ALLOWED_ORIGINS = (process.env.CORS_ORIGINS ||
  'http://localhost:3000,http://localhost:5173,http://localhost:4000')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

// Per-IP handshake rate limit, shared by every WS worker through Redis so
// multiple instances cannot each grant the full budget.
const CONN_RATE_LIMIT = (() => {
  const n = Number.parseInt(process.env.WS_CONN_RATE_LIMIT, 10);
  return Number.isFinite(n) && n > 0 ? n : 60; // handshakes per IP per window
})();
const CONN_RATE_WINDOW_SEC = 60;

// Hard cap for a single inbound frame. The protocol only ever carries tiny
// control messages (ping / resume / ack) — anything larger is abuse or a
// client bug, and must not be buffered.
const MAX_PAYLOAD_BYTES = 64 * 1024;

// Single-use ticket redemption, atomic in Redis: GET then DEL in one script
// so two simultaneous handshakes can never both redeem the same ticket
// (replay-proof), and an expired ticket simply yields nil.
const TICKET_CONSUME_SCRIPT = `
local v = redis.call('GET', KEYS[1])
if v then redis.call('DEL', KEYS[1]) end
return v
`;

// Per-IP handshake counter, atomic: INCR plus first-hit expiry in one script.
// Doing the expire as a separate command left a window where the key could be
// created WITHOUT a TTL, permanently locking that IP out after enough hits.
// The script also repairs a TTL-less key, so a counter can never become
// immortal. Returns the new count.
const CONN_COUNT_SCRIPT = `
local c = redis.call('INCR', KEYS[1])
local t = redis.call('PTTL', KEYS[1])
if t < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
return c
`;

// Every security decision below runs on the fail-fast client with a hard time
// bound: a security control must never wait forever on a stalled Redis.
const REDIS_CMD_TIMEOUT_MS = 1000;

function clientIp(req) {
  const raw = (req.socket && req.socket.remoteAddress) || '';
  // Node reports IPv4-mapped IPv6 (::ffff:127.0.0.1) — normalise so one
  // client cannot burn two budgets. NOT X-Forwarded-For: that header is
  // client-controlled unless a trusted proxy strips it (see README).
  return String(raw).replace(/^::ffff:/, '') || 'unknown';
}

// In-process registry of sockets owned by THIS node only.
const socketMap = new Map(); // socketId -> { ws, userId, sessionId }

function makeSocketId(userId) {
  return `${userId}:${Date.now()}:${crypto.randomInt(1e6)}`;
}

// ---------------------------------------------------------------------------
// WebSocket server
// ---------------------------------------------------------------------------
let wss;
try {
  wss = new WebSocket.Server({
    port: WS_PORT,
    // Finding 3C: cap inbound frame size (protocol messages are tiny).
    maxPayload: MAX_PAYLOAD_BYTES,
    // Finding 3C: reject disallowed origins DURING the handshake (HTTP 403),
    // before any Redis or database work happens. Allowed: exact allowlist
    // matches and requests with no Origin header (non-browser clients).
    verifyClient: (info, callback) => {
      const origin = info.origin;
      const allowed = !origin || ALLOWED_ORIGINS.includes(origin);
      // callback(result, code): ws defaults the failure code to 401 — an
      // origin violation is explicitly a 403.
      callback(allowed, allowed ? undefined : 403, allowed ? undefined : 'Origin not allowed');
    },
  });
} catch (e) {
  log.error({ mod: 'ws' }, 'failed to start WebSocket server:', e && e.message);
  process.exit(1);
}

log.info({ mod: 'ws', nodeId: NODE_ID }, `listening on ws://0.0.0.0:${WS_PORT}`);
metrics.setGauge('ws_nodes_total', {}, 1);

// ---------------------------------------------------------------------------
// Redis pub/sub -> forward to sockets OWNED BY THIS NODE
// ---------------------------------------------------------------------------
redisSub.psubscribe('user:*').then(() => {
  log.info({ mod: 'ws' }, 'subscribed to pattern user:*');
}).catch((err) => log.error({ mod: 'ws' }, 'psubscribe failed', err));

redisSub.on('pmessage', async (pattern, channel, message) => {
  try {
    const parts = channel.split(':');
    const userId = parts.slice(1).join(':');
    if (!userId) return;

    let payload = message;
    try { payload = JSON.parse(message); } catch (e) { /* keep raw */ }

    // Fan out only to sockets THIS node owns. Other nodes get the same
    // pmessage from Redis and deliver to their own sockets.
    for (const [socketId, ent] of socketMap) {
      if (ent.userId !== userId) continue;
      if (ent.ws.readyState !== WebSocket.OPEN) continue;
      try {
        ent.ws.send(typeof payload === 'string' ? payload : JSON.stringify(payload));
        metrics.inc('ws_events_sent_total', {}, 1);
      } catch (e) {
        log.warn({ mod: 'ws' }, 'send error for', socketId, e.message);
      }
    }

    // Opportunistic cleanup: if this user has NO sockets on this node and the
    // registry contains ids that no node claims... we can't know that here, so
    // stale ids are cleaned by the sweeper below instead.
  } catch (e) {
    log.error({ mod: 'ws' }, 'error handling redis message', e);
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
        // drop empty sets
        const left = await redis.scard(key);
        if (left === 0) await redis.del(key);
      }
    } while (cursor !== '0');
  } catch (e) {
    log.warn({ mod: 'ws' }, 'sweep error', e.message);
  }
}, SWEEP_INTERVAL_MS);

// ---------------------------------------------------------------------------
// Connection handling
// ---------------------------------------------------------------------------
wss.on('connection', async (ws, req) => {
  let socketId = null;
  let userId = null;

  // Failure handlers FIRST (finding 3C): an 'error' event with no listener
  // crashes the process, and a client that disconnects while we are still
  // authenticating must never leave a registry entry behind.
  ws.on('error', (err) => log.warn({ mod: 'ws' }, 'socket error', err && err.message));

  ws.on('close', async (code, reason) => {
    log.info({ mod: 'ws' }, 'closed', { userId, socketId, code, reason: String(reason || '') });
    if (!socketId) return; // never finished auth — nothing was registered
    try {
      // Only remove OUR socket id — never another node's.
      await redis.srem(`user:sockets:${userId}`, socketId);
      await redis.del(`socket:${socketId}`);
    } catch (e) {
      log.warn({ mod: 'ws' }, 'redis cleanup err', e.message);
    }
    socketMap.delete(socketId);
    metrics.setGauge('ws_active_connections', {}, socketMap.size);
  });

  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    // Finding 3B: JWTs are NEVER accepted in the query string — URLs end up
    // in reverse-proxy and monitoring logs. Legacy clients are told exactly
    // what changed; there is deliberately no `?token=` JWT fallback.
    if (url.searchParams.has('token')) {
      log.warn({ mod: 'ws' }, 'connection rejected — JWT query auth removed; fetch POST /users/ws-ticket first');
      ws.close(4001, 'ticket_required');
      return;
    }

    const ticket = url.searchParams.get('ticket');
    if (!ticket || !/^[A-Za-z0-9_-]{16,128}$/.test(ticket)) {
      log.warn({ mod: 'ws' }, 'connection rejected — missing or malformed ticket');
      ws.close(4001, 'no_ticket');
      return;
    }

    // Per-IP handshake rate limit (finding 3C) — Redis-backed so all WS
    // workers share one budget. Runs BEFORE ticket/DB work so floods are
    // cheap to reject. Fails CLOSED: if Redis is unreachable we cannot
    // verify tickets either, so refusing the connection is the safe outcome.
    let connCount = 0;
    try {
      const key = `ws:conn:${clientIp(req)}`;
      connCount = Number(
        await withTimeout(
          redisFailFast.eval(CONN_COUNT_SCRIPT, 1, key, String(CONN_RATE_WINDOW_SEC * 1000)),
          REDIS_CMD_TIMEOUT_MS,
          'ws-conn-rate-limit'
        )
      );
      if (!Number.isFinite(connCount)) throw new Error('invalid counter reply');
    } catch (e) {
      log.warn({ mod: 'ws' }, 'rate-limit unavailable — rejecting connection', e.message);
      ws.close(1013, 'try_again_later');
      return;
    }
    if (connCount > CONN_RATE_LIMIT) {
      log.warn({ mod: 'ws' }, 'connection rate limit exceeded', { ip: clientIp(req) });
      ws.close(4029, 'rate_limited');
      return;
    }

    // Single-use ticket redemption (atomic GET+DEL): unknown, expired and
    // REPLAYED tickets all yield nil. The stored value IS the bound user id.
    let ticketUserId = null;
    try {
      ticketUserId = await withTimeout(
        redisFailFast.eval(TICKET_CONSUME_SCRIPT, 1, `ws-ticket:${ticket}`),
        REDIS_CMD_TIMEOUT_MS,
        'ws-ticket-verify'
      );
    } catch (e) {
      log.warn({ mod: 'ws' }, 'ticket verification unavailable — rejecting connection', e.message);
      ws.close(1013, 'try_again_later');
      return;
    }
    if (!ticketUserId || typeof ticketUserId !== 'string') {
      log.warn({ mod: 'ws' }, 'connection rejected — unknown, expired or replayed ticket');
      ws.close(4002, 'invalid_ticket');
      return;
    }
    userId = ticketUserId;

    // Finding 3A: FRESH database status check — ticket and JWT claims are
    // never trusted for account state (it may have changed within the
    // ticket's 30s lifetime). Same rules as HTTP authRequired.
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, status: true, role: true }
    });

    if (!user) {
      log.warn({ mod: 'ws' }, 'auth failed: user not found', userId);
      ws.close(4004, 'user_not_found');
      return;
    }
    if (['banned', 'deleted', 'suspended'].includes(user.status)) {
      log.warn({ mod: 'ws' }, 'auth failed: account not active', userId, user.status);
      ws.close(4005, 'forbidden');
      return;
    }
    if (user.status === 'disabled') {
      log.warn({ mod: 'ws' }, 'auth failed: user disabled', userId);
      ws.close(4006, 'disabled');
      return;
    }
    if (user.status !== 'active') {
      // Default-deny for any future status value.
      log.warn({ mod: 'ws' }, 'auth failed: non-active status', userId, user.status);
      ws.close(4005, 'forbidden');
      return;
    }

    // The client may have vanished while we were checking — never register
    // a dead socket (the close handler above already ran with socketId null).
    if (ws.readyState !== WebSocket.OPEN) {
      log.warn({ mod: 'ws' }, 'client disconnected during auth', userId);
      return;
    }

    socketId = makeSocketId(userId);
    const sessionId = crypto.randomUUID();

    socketMap.set(socketId, { ws, userId, sessionId, connectedAt: Date.now() });

    // Registry + heartbeat (the sweeper relies on the `socket:` key expiring)
    await redis.sadd(`user:sockets:${userId}`, socketId);
    await redis.set(`socket:${socketId}`, JSON.stringify({ userId, nodeId: NODE_ID, sessionId }), 'EX', 60 * 60 * 24);

    // Re-check AFTER the awaited writes: if the client closed while we were
    // registering, the early close handler may have run before socketId was
    // set — clean up inline so no stale registry entry survives.
    if (ws.readyState !== WebSocket.OPEN) {
      socketMap.delete(socketId);
      try {
        await redis.srem(`user:sockets:${userId}`, socketId);
        await redis.del(`socket:${socketId}`);
      } catch (e) { /* best effort — the sweeper covers any leftover */ }
      return;
    }

    ws.__socketId = socketId;
    ws.__userId = userId;
    ws.isAlive = true;

    metrics.inc('ws_connections_total', {}, 1);
    metrics.setGauge('ws_active_connections', {}, socketMap.size);
    log.info({ mod: 'ws' }, 'connected', { userId, socketId, sessionId, node: NODE_ID });

    ws.on('pong', () => { ws.isAlive = true; });

    ws.on('message', async (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch (e) { return; } // ignore non-JSON

      try {
        if (msg.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
          return;
        }

        // Resume after reconnect: replay anything the client missed.
        if (msg.type === 'resume') {
          const events = await readEventsAfter(userId, msg.lastEventId || null, 50);
          for (const ev of events) {
            if (!ev.payload) continue;
            let body = ev.payload;
            try {
              const obj = JSON.parse(body);
              obj.eventId = ev.eventId;
              body = JSON.stringify(obj);
            } catch (e) { /* raw */ }
            ws.send(body);
          }
          ws.send(JSON.stringify({
            type: 'replayed',
            count: events.length,
            lastEventId: events.length ? events[events.length - 1].eventId : msg.lastEventId || null
          }));
          metrics.inc('ws_resumes_total', {}, 1);
          return;
        }

        // Delivery receipts: mark MessageDelivery delivered/read.
        if (msg.type === 'ack' && msg.messageId) {
          const event = msg.event === 'read' ? 'readAt' : 'deliveredAt';
          await prisma.messageDelivery.updateMany({
            where: { messageId: msg.messageId, userId, ...(msg.deviceId ? { deviceId: msg.deviceId } : {}) },
            data: { [event]: new Date() }
          });
          ws.send(JSON.stringify({ type: 'ack:ok', messageId: msg.messageId, event: msg.event || 'delivered' }));
          metrics.inc('ws_acks_total', { event: msg.event || 'delivered' }, 1);
          return;
        }
      } catch (e) {
        log.warn({ mod: 'ws' }, 'message handler error:', e.message);
      }
    });

    ws.send(JSON.stringify({ type: 'connected', userId, socketId, sessionId, nodeId: NODE_ID }));
  } catch (err) {
    log.error({ mod: 'ws' }, 'unexpected connection error', err);
    try { ws.close(1011, 'server_error'); } catch (_) { /* ignore */ }
    if (socketId) socketMap.delete(socketId);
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
    try { ws.ping(); } catch (e) { /* ignore */ }
  });

  // Refresh heartbeat keys for sockets owned by this node
  for (const [socketId, ent] of socketMap) {
    redis.expire(`socket:${socketId}`, 60 * 60 * 24).catch(() => {});
    void ent;
  }
}, 30 * 1000);

// ---------------------------------------------------------------------------
// Graceful shutdown (SIGTERM from PM2 / k8s, SIGINT from ctrl-c)
// ---------------------------------------------------------------------------
async function shutdown(signal) {
  log.info({ mod: 'ws' }, `shutting down (${signal})`);
  try {
    // Tell load balancers we're draining by refusing new handshakes
    wss.clients.forEach((ws) => {
      try { ws.close(1001, 'server_shutdown'); } catch (e) { /* ignore */ }
    });
    await new Promise((resolve) => wss.close(resolve));
    await quitRedis();
    try { await prisma.$disconnect(); } catch (e) { /* ignore */ }
  } catch (e) {
    log.error({ mod: 'ws' }, 'shutdown error', e);
  }
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// Belt-and-braces: never die from an unexpected rejection
process.on('unhandledRejection', (reason) => log.error({ mod: 'ws' }, 'unhandledRejection', reason));
process.on('uncaughtException', (err) => {
  log.error({ mod: 'ws' }, 'uncaughtException', err);
  shutdown('uncaughtException');
});

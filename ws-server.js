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
const jwt = require('jsonwebtoken');

const log = require('./src/lib/logger');
const { validateConfig } = require('./src/lib/config');
const { redis, redisSub, readEventsAfter, quit: quitRedis } = require('./src/lib/redis');
const prisma = require(path.join(__dirname, 'src', 'config', 'prisma'));
const metrics = require('./src/lib/metrics');

validateConfig();

const NODE_ID = `${process.env.HOSTNAME || 'node'}:${process.pid}:${crypto.randomBytes(3).toString('hex')}`;

// Safe port parsing
const __wsPortRaw = process.env.WS_PORT || process.env.PORT_WS || process.env.PORT || '4001';
const parsed = parseInt(String(__wsPortRaw).replace(/[^0-9]/g, ''), 10);
const WS_PORT = Number.isFinite(parsed) && parsed > 0 ? parsed : 4001;

// In-process registry of sockets owned by THIS node only.
const socketMap = new Map(); // socketId -> { ws, userId, sessionId }

function makeSocketId(userId) {
  return `${userId}:${Date.now()}:${crypto.randomInt(1e6)}`;
}

function extractUserIdFromPayload(payload) {
  if (!payload) return null;
  return payload.sub || payload.id || null;
}

// ---------------------------------------------------------------------------
// WebSocket server
// ---------------------------------------------------------------------------
let wss;
try {
  wss = new WebSocket.Server({ port: WS_PORT });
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

  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const token = url.searchParams.get('token') || null;
    if (!token) {
      log.warn({ mod: 'ws' }, 'connection rejected — no token provided');
      ws.close(4001, 'no_token');
      return;
    }

    let payload;
    try {
      payload = jwt.verify(token, process.env.JWT_SECRET);
    } catch (e) {
      log.warn({ mod: 'ws' }, 'token verify failed:', e.message);
      ws.close(4002, 'invalid_token');
      return;
    }

    userId = extractUserIdFromPayload(payload);
    if (!userId) {
      log.warn({ mod: 'ws' }, 'token payload missing user id');
      ws.close(4003, 'invalid_payload');
      return;
    }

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

    socketId = makeSocketId(userId);
    const sessionId = crypto.randomUUID();

    socketMap.set(socketId, { ws, userId, sessionId, connectedAt: Date.now() });

    // Registry + heartbeat (the sweeper relies on the `socket:` key expiring)
    await redis.sadd(`user:sockets:${userId}`, socketId);
    await redis.set(`socket:${socketId}`, JSON.stringify({ userId, nodeId: NODE_ID, sessionId }), 'EX', 60 * 60 * 24);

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

    ws.on('close', async (code, reason) => {
      log.info({ mod: 'ws' }, 'closed', { userId, socketId, code, reason: String(reason || '') });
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

    ws.on('error', (err) => log.warn({ mod: 'ws' }, 'socket error', err && err.message));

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

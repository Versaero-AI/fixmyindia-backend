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
const http = require('http');
const WebSocket = require('ws');

const log = require('./src/lib/logger');
const { validateConfig } = require('./src/lib/config');
const { redis, redisSub, redisFailFast, withTimeout, readEventsAfter, publishUserEvent, publishUserEphemeralEvent, quit: quitRedis } = require('./src/lib/redis');
const prisma = require(path.join(__dirname, 'src', 'config', 'prisma'));
const metrics = require('./src/lib/metrics');
const { clientIp: resolveClientIp } = require('./src/lib/clientIp');

validateConfig();

const NODE_ID = `${process.env.HOSTNAME || 'node'}:${process.pid}:${crypto.randomBytes(3).toString('hex')}`;

// Safe port parsing
const __wsPortRaw = process.env.WS_PORT || process.env.PORT_WS || process.env.PORT || '4001';
const parsed = parseInt(String(__wsPortRaw).replace(/[^0-9]/g, ''), 10);
const WS_PORT = Number.isFinite(parsed) && parsed > 0 ? parsed : 4001;
const BIND_HOST = process.env.BIND_HOST || '127.0.0.1';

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
  // Only use forwarded identity when production ingress is explicitly
  // configured as one trusted hop and overwrites X-Forwarded-For.
  return resolveClientIp(req, process.env.TRUST_PROXY_HOPS === '1');
}

// In-process registry of sockets owned by THIS node only.
const socketMap = new Map(); // socketId -> { ws, userId, sessionId, connectedAt }
// PERF-05 (Phase 2 M4): userId -> Set<socketId> index for O(target sockets) fan-out
// instead of O(all sockets) scan.
const userSockets = new Map(); // userId -> Set<socketId>

function makeSocketId(userId) {
  return `${userId}:${Date.now()}:${crypto.randomInt(1e6)}`;
}

function addUserSocket(userId, socketId) {
  const set = userSockets.get(userId);
  if (set) set.add(socketId);
  else userSockets.set(userId, new Set([socketId]));
}

function removeUserSocket(userId, socketId) {
  const set = userSockets.get(userId);
  if (set) {
    set.delete(socketId);
    if (set.size === 0) userSockets.delete(userId);
  }
}

function getUserSockets(userId) {
  return userSockets.get(userId);
}

// ---------------------------------------------------------------------------
// OBS-02 (Phase 2 M3): `ws_handshake_total{outcome,code}`
//
//   accepted — the socket completed auth and the `connected` frame was sent
//   refused  — THIS node decided to close during the handshake
//   aborted  — the client vanished while we were still checking (no decision)
//
// `code` is the WebSocket close code of the refusal (`none` for accepted /
// aborted) and is bounded together with `outcome`, so a new close code can
// never explode series cardinality (C-19). Only server-side decisions are
// counted: a client that simply disconnects mid-handshake is not a verdict.
// ---------------------------------------------------------------------------
const HANDSHAKE_OUTCOMES = ['accepted', 'refused', 'aborted'];
const HANDSHAKE_CODES = [
  'none', '403', '4001', '4002', '4004', '4005', '4006', '4029', '1013', '1011'
];

function countHandshake(outcome, code = 'none') {
  metrics.inc('ws_handshake_total', {
    outcome: metrics.bounded(outcome, HANDSHAKE_OUTCOMES),
    code: metrics.bounded(String(code), HANDSHAKE_CODES)
  }, 1);
}

/** Close a socket during the handshake AND record the refusal once. */
function refuse(ws, code, reason) {
  countHandshake('refused', code);
  try {
    ws.close(code, reason);
  } catch (e) {
    log.warn({ mod: 'ws' }, 'close failed', e && e.message);
  }
}

// ---------------------------------------------------------------------------
// WebSocket server
//
// RES-02/OBS-02 (Phase 2 M3): the node now owns a small HTTP server so the
// same port serves `GET /metrics` — the handshake-refusal series would
// otherwise be unscrapeable, because this process has no other HTTP surface.
// The WebSocket upgrade rides on that server (`server:` instead of `port:`),
// which is also what lets shutdown close both in one ordered sequence.
// ---------------------------------------------------------------------------
let wss;
let httpServer;
try {
  httpServer = http.createServer((req, res) => {
    const url = (req.url || '').split('?')[0];
    if (req.method === 'GET' && url === '/metrics') {
      res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' });
      res.end(metrics.render());
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not Found' }));
  });

  wss = new WebSocket.Server({
    server: httpServer,
    // Finding 3C: cap inbound frame size (protocol messages are tiny).
    maxPayload: MAX_PAYLOAD_BYTES,
    // Finding 3C: reject disallowed origins DURING the handshake (HTTP 403),
    // before any Redis or database work happens. Allowed: exact allowlist
    // matches and requests with no Origin header (non-browser clients).
    verifyClient: (info, callback) => {
      const origin = info.origin;
      const allowed = !origin || ALLOWED_ORIGINS.includes(origin);
      if (!allowed) countHandshake('refused', 403);
      // callback(result, code): ws defaults the failure code to 401 — an
      // origin violation is explicitly a 403.
      callback(allowed, allowed ? undefined : 403, allowed ? undefined : 'Origin not allowed');
    },
  });

  httpServer.on('error', (err) => {
    log.error({ mod: 'ws' }, 'failed to start WebSocket server:', err && err.message);
    process.exit(1);
  });
  httpServer.listen(WS_PORT, BIND_HOST, () => {
    log.info({ mod: 'ws', nodeId: NODE_ID }, `listening on ws://${BIND_HOST}:${WS_PORT}`);
    metrics.setGauge('ws_nodes_total', {}, 1);
  });
} catch (e) {
  log.error({ mod: 'ws' }, 'failed to start WebSocket server:', e && e.message);
  process.exit(1);
}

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

    // RES-01 (Phase 2 M3): an account-state revocation closes this user's
    // sockets on THIS node at once (4005 forbidden / 4006 disabled). It is a
    // control event, never client-visible data, so it is never fanned out —
    // a banned client must learn nothing from the revocation itself.
    if (payload && typeof payload === 'object' && payload.type === '__revoke') {
      if (payload.status !== 'active') {
        const disabled = payload.status === 'disabled';
        const code = disabled ? 4006 : 4005;
        const reason = disabled ? 'disabled' : 'forbidden';
        const socketIds = getUserSockets(userId);
        if (socketIds) {
          for (const socketId of socketIds) {
            const ent = socketMap.get(socketId);
            if (!ent || ent.ws.readyState !== WebSocket.OPEN) continue;
            try {
              ent.ws.close(code, reason);
              log.info({ mod: 'ws' }, 'closed revoked account socket', {
                userId, socketId, status: payload.status
              });
            } catch (e) {
              log.warn({ mod: 'ws' }, 'revocation close failed', socketId, e && e.message);
            }
          }
        }
      }
      return;
    }

    // Fan out only to sockets THIS node owns. Other nodes get the same
    // pmessage from Redis and deliver to their own sockets.
    // PERF-05: use userSockets index for O(target sockets) instead of O(all sockets)
    const socketIds = getUserSockets(userId);
    if (socketIds) {
      const payloadStr = typeof payload === 'string' ? payload : JSON.stringify(payload);
      for (const socketId of socketIds) {
        const ent = socketMap.get(socketId);
        if (!ent || ent.ws.readyState !== WebSocket.OPEN) continue;
        try {
          ent.ws.send(payloadStr);
          metrics.inc('ws_events_sent_total', {}, 1);
        } catch (e) {
          log.warn({ mod: 'ws' }, 'send error for', socketId, e.message);
        }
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
// PERF-05: batch Redis operations using pipeline for efficiency.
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
        if (!socketIds || socketIds.length === 0) {
          await redis.del(key);
          continue;
        }
        // Batch EXISTS checks via pipeline
        const pipeline = redis.pipeline();
        for (const sid of socketIds) {
          pipeline.exists(`socket:${sid}`);
        }
        const results = await pipeline.exec().catch(() => []);
        // Collect stale socket IDs
        const stale = [];
        for (let i = 0; i < socketIds.length; i++) {
          const alive = results[i]?.[1];
          if (!alive) stale.push(socketIds[i]);
        }
        // Batch SREM for stale sockets
        if (stale.length > 0) {
          await redis.srem(key, ...stale);
          for (const sid of stale) {
            log.info({ mod: 'ws' }, 'swept stale socket', sid, 'from', key);
          }
        }
        // Drop empty sets
        const left = await redis.scard(key);
        if (left === 0) await redis.del(key);
      }
    } while (cursor !== '0');
  } catch (e) {
    log.warn({ mod: 'ws' }, 'sweep error', e.message);
  }
}, SWEEP_INTERVAL_MS);

// Presence is account-wide across all of a user's devices. Only notify
// people who share a conversation, and never persist transient presence data.
async function publishPresenceToPeers(changedUserId, online) {
  try {
    const memberships = await prisma.conversationParticipant.findMany({
      where: { userId: changedUserId },
      select: { conversationId: true },
      take: 500,
    });
    if (!memberships.length) return;
    const peers = await prisma.conversationParticipant.findMany({
      where: { conversationId: { in: memberships.map(row => row.conversationId) }, userId: { not: changedUserId } },
      select: { userId: true, conversationId: true },
      take: 5000,
    });
    await Promise.allSettled(peers.map(peer => publishUserEphemeralEvent(peer.userId, {
      type: 'presence', userId: changedUserId, conversationId: peer.conversationId, online, ts: Date.now(),
    })));
  } catch (err) {
    log.warn({ mod: 'ws' }, 'presence fanout failed', err && err.name);
  }
}

// ---------------------------------------------------------------------------
// Connection handling
// ---------------------------------------------------------------------------
wss.on('connection', async (ws, req) => {
  let socketId = null;
  let userId = null;
  // Set once the handshake has been ACCEPTED (connected frame sent) so the
  // catch-all below can never record a second, contradictory sample.
  let accepted = false;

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
    removeUserSocket(userId, socketId);
    metrics.setGauge('ws_active_connections', {}, socketMap.size);
    try {
      if (await redis.scard(`user:sockets:${userId}`) === 0) {
        await publishPresenceToPeers(userId, false);
      }
    } catch (e) { /* presence is best-effort; socket cleanup remains authoritative */ }
  });

  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    // Finding 3B: JWTs are NEVER accepted in the query string — URLs end up
    // in reverse-proxy and monitoring logs. Legacy clients are told exactly
    // what changed; there is deliberately no `?token=` JWT fallback.
    if (url.searchParams.has('token')) {
      log.warn({ mod: 'ws' }, 'connection rejected — JWT query auth removed; fetch POST /users/ws-ticket first');
      refuse(ws, 4001, 'ticket_required');
      return;
    }

    const ticket = url.searchParams.get('ticket');
    if (!ticket || !/^[A-Za-z0-9_-]{16,128}$/.test(ticket)) {
      log.warn({ mod: 'ws' }, 'connection rejected — missing or malformed ticket');
      refuse(ws, 4001, 'no_ticket');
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
      refuse(ws, 1013, 'try_again_later');
      return;
    }
    if (connCount > CONN_RATE_LIMIT) {
      log.warn({ mod: 'ws' }, 'connection rate limit exceeded', { ip: clientIp(req) });
      refuse(ws, 4029, 'rate_limited');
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
      refuse(ws, 1013, 'try_again_later');
      return;
    }
    if (!ticketUserId || typeof ticketUserId !== 'string') {
      log.warn({ mod: 'ws' }, 'connection rejected — unknown, expired or replayed ticket');
      refuse(ws, 4002, 'invalid_ticket');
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
      refuse(ws, 4004, 'user_not_found');
      return;
    }
    if (['banned', 'deleted', 'suspended'].includes(user.status)) {
      log.warn({ mod: 'ws' }, 'auth failed: account not active', userId, user.status);
      refuse(ws, 4005, 'forbidden');
      return;
    }
    if (user.status === 'disabled') {
      log.warn({ mod: 'ws' }, 'auth failed: user disabled', userId);
      refuse(ws, 4006, 'disabled');
      return;
    }
    if (user.status !== 'active') {
      // Default-deny for any future status value.
      log.warn({ mod: 'ws' }, 'auth failed: non-active status', userId, user.status);
      refuse(ws, 4005, 'forbidden');
      return;
    }

    // The client may have vanished while we were checking — never register
    // a dead socket (the close handler above already ran with socketId null).
    if (ws.readyState !== WebSocket.OPEN) {
      log.warn({ mod: 'ws' }, 'client disconnected during auth', userId);
      countHandshake('aborted');
      return;
    }

    const wasOnline = (await redis.scard(`user:sockets:${userId}`)) > 0;
    socketId = makeSocketId(userId);
    const sessionId = crypto.randomUUID();

    socketMap.set(socketId, { ws, userId, sessionId, connectedAt: Date.now() });
    addUserSocket(userId, socketId);

    // Registry + heartbeat (the sweeper relies on the `socket:` key expiring)
    await redis.sadd(`user:sockets:${userId}`, socketId);
    await redis.set(`socket:${socketId}`, JSON.stringify({ userId, nodeId: NODE_ID, sessionId }), 'EX', 60 * 60 * 24);

    // Re-check AFTER the awaited writes: if the client closed while we were
    // registering, the early close handler may have run before socketId was
    // set — clean up inline so no stale registry entry survives.
    if (ws.readyState !== WebSocket.OPEN) {
      socketMap.delete(socketId);
      removeUserSocket(userId, socketId);
      countHandshake('aborted');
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
    countHandshake('accepted');
    accepted = true;
    metrics.setGauge('ws_active_connections', {}, socketMap.size);
    log.info({ mod: 'ws' }, 'connected', { userId, socketId, sessionId, node: NODE_ID });
    if (!wasOnline) void publishPresenceToPeers(userId, true);

    ws.on('pong', () => { ws.isAlive = true; });

    ws.on('message', async (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch (e) { return; } // ignore non-JSON

      try {
        if (msg.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
          return;
        }

        // Subscribe to presence only for conversations the caller belongs to.
        if (msg.type === 'presence_subscribe' && typeof msg.conversationId === 'string') {
          const participants = await prisma.conversationParticipant.findMany({
            where: { conversationId: msg.conversationId },
            select: { userId: true },
          });
          if (!participants.some(row => row.userId === userId)) return;
          const presence = {};
          await Promise.all(participants.filter(row => row.userId !== userId).map(async row => {
            presence[row.userId] = (await redis.scard(`user:sockets:${row.userId}`)) > 0;
          }));
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({
            type: 'presence_snapshot', conversationId: msg.conversationId, presence,
          }));
          return;
        }

        // Typing is deliberately ephemeral and never enters the replay stream.
        if ((msg.type === 'typing_start' || msg.type === 'typing_stop') && typeof msg.conversationId === 'string') {
          const participants = await prisma.conversationParticipant.findMany({
            where: { conversationId: msg.conversationId },
            select: { userId: true },
          });
          if (!participants.some(row => row.userId === userId)) return;
          await Promise.allSettled(participants.filter(row => row.userId !== userId).map(row =>
            publishUserEphemeralEvent(row.userId, {
              type: msg.type, conversationId: msg.conversationId, userId, ts: Date.now(),
            })
          ));
          return;
        }

        // Resume after reconnect: replay anything the client missed.
        if (msg.type === 'resume') {
          // Drain the retained stream in bounded batches. Advancing the resume
          // cursor after only the first batch would permanently skip events
          // whenever a device was offline for more than 50 notifications.
          let replayCursor = msg.lastEventId || null;
          let replayedCount = 0;
          while (true) {
            const events = await readEventsAfter(userId, replayCursor, 50);
            if (!events.length) break;
            for (const ev of events) {
              if (!ev.payload) continue;
              let body = ev.payload;
              try {
                const obj = JSON.parse(body);
                obj.eventId = ev.eventId;
                body = JSON.stringify(obj);
              } catch (e) { /* raw */ }
              if (ws.readyState !== WebSocket.OPEN) return;
              ws.send(body);
            }
            replayedCount += events.length;
            replayCursor = events[events.length - 1].eventId;
            if (events.length < 50) break;
          }
          ws.send(JSON.stringify({
            type: 'replayed',
            count: replayedCount,
            lastEventId: replayCursor
          }));
          metrics.inc('ws_resumes_total', {}, 1);
          return;
        }

        // Delivery receipts: mark MessageDelivery delivered/read.
        //
        // R-8 (Phase 2 M3): `deviceId` comes from the client and is NOT
        // checked against the caller's registered devices. Tested first —
        // the update is already scoped to `userId` (the ack sender IS the
        // delivery recipient), so an ack carrying a FOREIGN deviceId matches
        // 0 rows and mutates nothing; only a device row the caller already
        // owns can be written. Disposition: IGNORE, no 400 — the value is
        // already harmless, and a new error path would be a distinguishable
        // response for input that cannot affect anyone else's data (the
        // cross-user case is proven by ws.integration.test.js).
        if (msg.type === 'ack' && msg.messageId) {
          const isRead = msg.event === 'read';
          const event = isRead ? 'readAt' : 'deliveredAt';
          // Delivery is device-specific. Reading is an account-level action:
          // once a recipient reads a message on any device, all of their
          // device receipts must converge to read so other devices do not
          // continue presenting it as unread.
          const where = {
            messageId: msg.messageId,
            userId,
            ...(!isRead && msg.deviceId ? { deviceId: msg.deviceId } : {})
          };
          const updated = await prisma.messageDelivery.updateMany({
            where,
            data: { [event]: new Date() }
          });
          if (updated.count > 0) {
            const message = await prisma.message.findUnique({
              where: { id: msg.messageId },
              select: { conversationId: true, senderId: true }
            });
            // Receipts are events for the message sender, not the reader.
            // Keep the payload metadata-only because message bodies are E2E
            // encrypted and must never be copied into transport notifications.
            if (message && isRead) {
              // Reading is account-level: converge the reader's other devices
              // as well as notifying the original sender.
              await publishUserEvent(userId, {
                type: 'message_read',
                messageId: msg.messageId,
                conversationId: message.conversationId,
                readerId: userId,
                ts: Date.now(),
              });
            }
            if (message && message.senderId !== userId) {
              await publishUserEvent(message.senderId, {
                type: isRead ? 'message_read' : 'message_delivered',
                messageId: msg.messageId,
                conversationId: message.conversationId,
                readerId: userId,
                ts: Date.now(),
              });
            }
          }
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
    // A handshake that was never accepted is a REFUSAL (counted once, via
    // refuse()); after acceptance the socket is already accounted for as
    // `accepted`, so it is closed without recording a contradictory sample.
    try {
      if (accepted) ws.close(1011, 'server_error');
      else refuse(ws, 1011, 'server_error');
    } catch (e) { /* ignore */ }
    if (socketId) {
      socketMap.delete(socketId);
      removeUserSocket(userId, socketId);
    }
  }
});

// ---------------------------------------------------------------------------
// Heartbeat — also refreshes the Redis `socket:<id>` keys the sweeper relies
// on (otherwise a node running >24h would have its live sockets swept).
// PERF-05: batch Redis expire calls using pipeline for efficiency.
// ---------------------------------------------------------------------------
setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) return ws.terminate();
    ws.isAlive = false;
    try { ws.ping(); } catch (e) { /* ignore */ }
  });

  // Refresh heartbeat keys for sockets owned by this node (batched via pipeline)
  if (socketMap.size > 0) {
    const pipeline = redis.pipeline();
    for (const [socketId] of socketMap) {
      pipeline.expire(`socket:${socketId}`, 60 * 60 * 24);
    }
    pipeline.exec().catch(() => {});
  }
}, 30 * 1000);

// ---------------------------------------------------------------------------
// Graceful shutdown (SIGTERM from PM2 / k8s, SIGINT from ctrl-c)
//
// RES-02 (Phase 2 M3): the previous version had NO bound — a client that
// ignored the close frame (or a Redis that never answered quit) held the
// process forever, so PM2/k8s eventually SIGKILLed it. The sequence is now:
// close(1001) → 2s drain → terminate stragglers → wss.close → HTTP surface
// (closeIdleConnections + 1s bound) → Redis → Prisma → exit 0, with a 10s
// unref'd backstop that exits 1. Exit 1 therefore means "the drain did not
// complete" (a genuine hang), never a normal shutdown.
// ---------------------------------------------------------------------------
const SHUTDOWN_DRAIN_MS = 2000;
const SHUTDOWN_BACKSTOP_MS = 10 * 1000;

let shuttingDown = false;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info({ mod: 'ws' }, `shutting down (${signal})`);

  const backstop = setTimeout(() => {
    log.error({ mod: 'ws' }, 'forced shutdown after timeout');
    process.exit(1);
  }, SHUTDOWN_BACKSTOP_MS);
  if (typeof backstop.unref === 'function') backstop.unref();

  try {
    // Tell load balancers we're draining by refusing new handshakes.
    wss.clients.forEach((ws) => {
      try { ws.close(1001, 'server_shutdown'); } catch (e) { /* ignore */ }
    });

    // Give peers a moment to finish the close handshake, then cut the ones
    // that ignore it — a paused or malicious client must not hold the port.
    const deadline = Date.now() + SHUTDOWN_DRAIN_MS;
    while (wss.clients.size > 0 && Date.now() < deadline) await sleep(100);
    if (wss.clients.size > 0) {
      log.warn({ mod: 'ws' }, `terminating ${wss.clients.size} socket(s) that ignored the close`);
      wss.clients.forEach((ws) => {
        try { ws.terminate(); } catch (e) { /* ignore */ }
      });
    }

    await new Promise((resolve) => wss.close(() => resolve()));

    // Also close the HTTP surface (GET /metrics). Idle keep-alive sockets
    // (a scraper holding the port open) are dropped explicitly; the 1s bound
    // covers anything else instead of waiting on it forever.
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      httpServer.close(done);
      if (typeof httpServer.closeIdleConnections === 'function') {
        httpServer.closeIdleConnections();
      }
      const bound = setTimeout(done, 1000);
      if (typeof bound.unref === 'function') bound.unref();
    });

    await quitRedis();
    try { await prisma.$disconnect(); } catch (e) { /* ignore */ }

    clearTimeout(backstop);
    log.info({ mod: 'ws' }, 'graceful shutdown complete');
    process.exit(0);
  } catch (e) {
    log.error({ mod: 'ws' }, 'shutdown error', e);
    process.exit(1);
  }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// Belt-and-braces: never die from an unexpected rejection
process.on('unhandledRejection', (reason) => log.error({ mod: 'ws' }, 'unhandledRejection', reason));
process.on('uncaughtException', (err) => {
  log.error({ mod: 'ws' }, 'uncaughtException', err);
  shutdown('uncaughtException');
});

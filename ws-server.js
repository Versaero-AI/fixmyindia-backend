// ws-server.js
require('dotenv').config();
const WebSocket = require('ws');
const jwt = require('jsonwebtoken');
const Redis = require('ioredis');
const path = require('path');

const prisma = require(path.join(__dirname, 'src', 'config', 'prisma'));

// Redis clients
const redisUrl = process.env.REDIS_URL || 'redis://127.0.0.1:6379';
const redis = new Redis(redisUrl);
const redisSub = new Redis(redisUrl);

// Safe port parsing
const __wsPortRaw = process.env.WS_PORT || process.env.PORT_WS || process.env.PORT || '4001';
const parsed = parseInt(String(__wsPortRaw).replace(/[^0-9]/g, ''), 10);
const WS_PORT = Number.isFinite(parsed) && parsed > 0 ? parsed : 4001;
console.log('[ws] using WS_PORT =', WS_PORT);

// util
function extractUserIdFromPayload(payload) {
  if (!payload) return null;
  return payload.sub || payload.id || null;
}
function makeSocketId(userId) {
  return `${userId}:${Date.now()}:${Math.floor(Math.random() * 1000000)}`;
}

// in-process socket map for single-node dev
const socketMap = new Map();

let wss;
try {
  wss = new WebSocket.Server({ port: WS_PORT });
} catch (e) {
  console.error('[ws] failed to start WebSocket server:', e && e.message);
  process.exit(1);
}

console.log(`[ws] server listening on ws://0.0.0.0:${WS_PORT}`);

redisSub.psubscribe('user:*').then(() => {
  console.log('[ws] redisSub subscribed to pattern user:*');
}).catch(err => {
  console.error('[ws] redisSub subscribe failed', err);
});

// handle redis pubsub user:<id> => forward to sockets
redisSub.on('pmessage', async (pattern, channel, message) => {
  try {
    let payload = message;
    try { payload = JSON.parse(message); } catch (e) {}

    const parts = channel.split(':');
    const userId = parts.slice(1).join(':');
    if (!userId) return;

    const socketIds = await redis.smembers(`user:sockets:${userId}`);
    if (!socketIds || socketIds.length === 0) {
      console.log('[ws] no active sockets for user', userId, '- letting fallback handle it');
      return;
    }

    for (const sid of socketIds) {
      const ent = socketMap.get(sid);
      if (ent && ent.ws && ent.ws.readyState === WebSocket.OPEN) {
        try {
          ent.ws.send(typeof payload === 'string' ? payload : JSON.stringify(payload));
          console.log('[ws] delivered to', userId, 'socketId', sid);
        } catch (e) {
          console.warn('[ws] send error for', sid, e.message);
        }
      } else {
        await redis.srem(`user:sockets:${userId}`, sid);
        socketMap.delete(sid);
      }
    }
  } catch (e) {
    console.error('[ws] error handling redis message', e);
  }
});

wss.on('connection', async (ws, req) => {
  let socketId = null;
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const token = url.searchParams.get('token') || null;
    if (!token) {
      console.warn('[ws] connection rejected — no token provided');
      ws.close(4001, 'no_token');
      return;
    }

    let payload;
    try {
      payload = jwt.verify(token, process.env.JWT_SECRET);
    } catch (e) {
      console.warn('[ws] token verify failed:', e.message);
      ws.close(4002, 'invalid_token');
      return;
    }

    const userId = extractUserIdFromPayload(payload);
    if (!userId) {
      console.warn('[ws] token payload missing user id');
      ws.close(4003, 'invalid_payload');
      return;
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, status: true, role: true }
    });

    if (!user) {
      console.warn('[ws] auth failed: user not found', userId);
      ws.close(4004, 'user_not_found');
      return;
    }
    if (['banned', 'deleted'].includes(user.status)) {
      console.warn('[ws] auth failed: user banned/deleted', userId, user.status);
      ws.close(4005, 'forbidden');
      return;
    }
    if (user.status === 'disabled') {
      console.warn('[ws] auth failed: user disabled', userId);
      ws.close(4006, 'disabled');
      return;
    }

    socketId = makeSocketId(userId);
    socketMap.set(socketId, { ws, userId, createdAt: Date.now() });

    await redis.sadd(`user:sockets:${userId}`, socketId);
    await redis.set(`socket:${socketId}`, JSON.stringify({ userId, createdAt: Date.now() }), 'EX', 60 * 60 * 24);

    ws.__socketId = socketId;
    ws.__userId = userId;
    ws.isAlive = true;

    console.log('[ws] connected:', { userId, socketId });

    ws.on('pong', () => { ws.isAlive = true; });

    ws.on('message', async (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch (e) { msg = raw; }
      if (msg && msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }));
      } else {
        // place for client events: typing, ack, etc.
      }
    });

    ws.on('close', async (code, reason) => {
      console.log('[ws] closed', { userId, socketId, code, reason });
      try {
        await redis.srem(`user:sockets:${userId}`, socketId);
        await redis.del(`socket:${socketId}`);
      } catch (e) {
        console.warn('[ws] redis cleanup err', e.message);
      }
      socketMap.delete(socketId);
    });

    ws.on('error', (err) => {
      console.warn('[ws] socket error', err && err.message);
    });

    ws.send(JSON.stringify({ type: 'connected', userId }));

  } catch (err) {
    console.error('[ws] unexpected connection error', err);
    try { ws.close(1011, 'server_error'); } catch (_) {}
    if (socketId) socketMap.delete(socketId);
  }
});

// heartbeat
setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) return ws.terminate();
    ws.isAlive = false;
    try { ws.ping(); } catch (e) {}
  });
}, 30000);

// graceful shutdown
process.on('SIGINT', async () => {
  console.log('[ws] shutting down');
  try { await redis.quit(); await redisSub.quit(); } catch {}
  wss.close(() => process.exit(0));
});

// src/lib/redis.js
// Shared Redis clients. Previously every module did `new Redis(url)` with no
// retry policy — a Redis blip silently dropped notifications. Here we:
//   - share one client (fewer connections)
//   - retry forever with backoff and queue commands while offline
//   - expose a typed client + a dedicated subscriber (ioredis requires a
//     separate connection for subscribe/psubscribe)
const Redis = require('ioredis');
const log = require('./logger');

const url = process.env.REDIS_URL || 'redis://localhost:6379';

function makeClient(name) {
  const client = new Redis(url, {
    // retry forever with capped exponential backoff
    retryStrategy: (times) => Math.min(times * 200, 5000),
    maxRetriesPerRequest: null, // keep commands queued while disconnected
    enableReadyCheck: true,
    lazyConnect: false
  });

  // URL is redacted — REDIS_URL may embed a password.
  client.on('connect', () => log.info({ mod: 'redis', client: name }, 'connecting to', log.redactUrl(url)));
  client.on('ready', () => log.info({ mod: 'redis', client: name }, 'ready'));
  client.on('error', (err) => {
    // Never let a Redis error crash the process; ioredis keeps retrying.
    log.error({ mod: 'redis', client: name }, err);
  });
  client.on('reconnecting', (ms) => log.warn({ mod: 'redis', client: name }, `reconnecting in ${ms}ms`));

  return client;
}

// General-purpose client (commands + publishes)
const redis = makeClient('main');
// Dedicated subscriber connection (ioredis blocks commands on a subscribed conn)
const redisSub = makeClient('sub');

/**
 * Publish a real-time event to a user AND persist it to a capped Redis stream
 * so reconnecting clients can resume from `lastEventId` (see ws-server.js).
 *
 * Stream key: user:events:<userId>  (MAXLEN ~ 200)
 * Returns the stream id (e.g. "1726000000000-0") or null on failure.
 */
async function publishUserEvent(userId, payload) {
  const channel = `user:${userId}`;

  let eventId = null;
  try {
    // XADD with MAXLEN ~ keeps the stream bounded without an extra XTRIM
    eventId = await redis.xadd(
      `user:events:${userId}`,
      'MAXLEN', '~', '200',
      '*',
      'payload', typeof payload === 'string' ? payload : JSON.stringify(payload)
    );
  } catch (err) {
    log.warn({ mod: 'redis' }, 'xadd failed for user', userId, err);
  }

  // Stamp the stream id onto the live event so clients can resume from it
  let body;
  try {
    const obj = typeof payload === 'string' ? JSON.parse(payload) : { ...payload };
    if (eventId) obj.eventId = eventId;
    body = JSON.stringify(obj);
  } catch {
    body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  }

  try {
    await redis.publish(channel, body);
  } catch (err) {
    log.warn({ mod: 'redis' }, 'publish failed for user', userId, err);
    return null;
  }
  return eventId;
}

/** ioredis returns stream fields as a flat array: ["k1","v1","k2","v2"] */
function fieldsToObject(fields) {
  const out = {};
  for (let i = 0; i < fields.length; i += 2) out[fields[i]] = fields[i + 1];
  return out;
}

/**
 * Read events after a given stream id (exclusive) for reconnect/resume.
 * `lastEventId` null/undefined -> returns the most recent event only
 * (a sane default so a fresh connect is not spammed with history).
 */
async function readEventsAfter(userId, lastEventId, count = 50) {
  const key = `user:events:${userId}`;
  try {
    if (!lastEventId) {
      // just the newest entry
      const res = await redis.xrevrange(key, '+', '-', 'COUNT', 1);
      return res.map(([id, fields]) => ({ eventId: id, payload: fieldsToObject(fields).payload }));
    }
    const res = await redis.xrange(key, `(${lastEventId}`, '+', 'COUNT', count);
    return res.map(([id, fields]) => ({ eventId: id, payload: fieldsToObject(fields).payload }));
  } catch (err) {
    log.warn({ mod: 'redis' }, 'readEventsAfter failed for user', userId, err);
    return [];
  }
}

/** Liveness probe for /readyz. Resolves true when PING succeeds in time. */
async function ping(timeoutMs = 2000) {
  try {
    const res = await Promise.race([
      redis.ping(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('redis ping timeout')), timeoutMs))
    ]);
    return res === 'PONG';
  } catch {
    return false;
  }
}

async function quit() {
  await Promise.allSettled([redis.quit(), redisSub.quit()]);
}

module.exports = { redis, redisSub, publishUserEvent, readEventsAfter, ping, quit };

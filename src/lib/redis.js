// src/lib/redis.js
// Shared Redis clients. Previously every module did `new Redis(url)` with no
// retry policy — a Redis blip silently dropped notifications. Here we:
//   - share one client (fewer connections)
//   - retry forever with backoff and queue commands while offline
//   - expose a typed client + a dedicated subscriber (ioredis requires a
//     separate connection for subscribe/psubscribe)
const Redis = require('ioredis');
const log = require('./logger');
const metrics = require('./metrics');
// Moved out in M3 so non-Redis callers (OTP delivery timeout, RES-03) can
// import the helper without instantiating the shared clients below.
const { withTimeout } = require('./withTimeout');

const url = process.env.REDIS_URL || 'redis://localhost:6379';

// OBS-02: `redis_up{client}` is 1 only while that client's socket is ready.
// One time series per client (main/sub/fail-fast) — never per connection
// attempt, so a flapping Redis cannot grow cardinality.
const REDIS_CLIENTS = ['main', 'sub', 'fail-fast'];
for (const c of REDIS_CLIENTS) metrics.setGauge('redis_up', { client: c }, 0);

function makeClient(name, overrides = {}) {
  const client = new Redis(url, {
    // retry forever with capped exponential backoff
    retryStrategy: (times) => Math.min(times * 200, 5000),
    maxRetriesPerRequest: null, // keep commands queued while disconnected
    enableReadyCheck: true,
    lazyConnect: false,
    ...overrides
  });

  // URL is redacted — REDIS_URL may embed a password.
  const label = metrics.bounded(name, REDIS_CLIENTS, 'other');
  client.on('connect', () => log.info({ mod: 'redis', client: name }, 'connecting to', log.redactUrl(url)));
  client.on('ready', () => {
    metrics.setGauge('redis_up', { client: label }, 1);
    log.info({ mod: 'redis', client: name }, 'ready');
  });
  client.on('error', (err) => {
    // Never let a Redis error crash the process; ioredis keeps retrying.
    log.error({ mod: 'redis', client: name }, err);
  });
  client.on('reconnecting', (ms) => log.warn({ mod: 'redis', client: name }, `reconnecting in ${ms}ms`));
  // 'close' fires after a dropped socket, 'end' when the client stops for
  // good (quit()) — either way the client is no longer serving traffic.
  client.on('close', () => metrics.setGauge('redis_up', { client: label }, 0));
  client.on('end', () => metrics.setGauge('redis_up', { client: label }, 0));

  return client;
}

// General-purpose client (commands + publishes)
const redis = makeClient('main');
// Dedicated subscriber connection (ioredis blocks commands on a subscribed conn)
const redisSub = makeClient('sub');

// Client for SECURITY-CRITICAL commands (OTP issue/verify, rate limiting,
// WebSocket tickets). The shared client above sets maxRetriesPerRequest: null,
// so a command issued while Redis is offline is queued FOREVER — an auth or
// rate-limit request would hang instead of failing. This client caps retries at
// one, so a command issued while Redis is unreachable REJECTS within a few
// hundred milliseconds and the caller can fail CLOSED (503 / 429). The offline
// queue is deliberately left enabled: during the brief window while a freshly
// started process is still connecting, commands wait for the socket instead of
// spuriously failing. `withTimeout` below is the backstop for a connected-but-
// stalled server.
const redisFailFast = makeClient('fail-fast', {
  maxRetriesPerRequest: 1
});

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

/** Publish transient realtime state (typing/presence) without persisting it
 * to the reconnect stream. These events expire naturally with the live socket.
 */
async function publishUserEphemeralEvent(userId, payload) {
  try {
    await redis.publish(`user:${userId}`, JSON.stringify(payload));
    return true;
  } catch (err) {
    log.warn({ mod: 'redis' }, 'ephemeral publish failed for user', userId, err && err.name);
    return false;
  }
}

/**
 * RES-01 (Phase 2 M3): tell every WS node that a user's account state
 * changed so their LIVE sockets can be closed at once (ws-server.js
 * intercepts `__revoke` before fan-out).
 *
 * Deliberately NOT appended to the `user:events:<id>` stream: a revocation is
 * an ephemeral control signal, not a client-visible event — replaying it on
 * `resume` would leak moderation state to a reconnecting client.
 *
 * Never throws: a status change must not fail because pub/sub is unavailable.
 * This only shortens the window for open sockets — `authRequired` still
 * re-checks status on every HTTP request and the WS handshake re-checks too.
 *
 * @param {string} userId
 * @param {string} status new account status (active/banned/suspended/…)
 * @returns {Promise<boolean>} true when the control event was published
 */
async function publishUserRevocation(userId, status) {
  try {
    await redis.publish(
      `user:${userId}`,
      JSON.stringify({ type: '__revoke', status, at: Date.now() })
    );
    return true;
  } catch (err) {
    log.warn({ mod: 'redis' }, 'revocation publish failed for user', userId, err && err.name);
    return false;
  }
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
  await Promise.allSettled([redis.quit(), redisSub.quit(), redisFailFast.quit()]);
}

module.exports = {
  redis,
  redisSub,
  redisFailFast,
  withTimeout,
  publishUserEvent,
  publishUserEphemeralEvent,
  publishUserRevocation,
  readEventsAfter,
  ping,
  quit
};

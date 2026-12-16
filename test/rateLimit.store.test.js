// test/rateLimit.store.test.js — regression tests for the Redis-backed
// express-rate-limit store (production readiness finding 5: rate limits must
// be shared across API instances and must fail CLOSED, never fail open).
//
// Requires a reachable Redis (the full `npm test` suite already needs one for
// the WebSocket integration tests). Run just this file with:
//   node --test test/rateLimit.store.test.js
const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
// Local runs take JWT_SECRET from .env; CI provides it as an env var.
require('dotenv').config();

const { redis, quit } = require('../src/lib/redis');
const { RedisRateStore, buildLimiters, redisRateLimitEnabled } = require('../src/middleware/rateLimit');

const SAVED_NODE_ENV = process.env.NODE_ENV;
const touchedKeys = [];

function track(key) {
  touchedKeys.push(key);
  return key;
}

function setNodeEnv(value) {
  if (value === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = value;
}

after(async () => {
  setNodeEnv(SAVED_NODE_ENV);
  if (touchedKeys.length) {
    try { await redis.del(...touchedKeys); } catch { /* best effort */ }
  }
  await quit();
});

function newStore(name, opts = {}) {
  return new RedisRateStore(name, { windowMs: 1000, limit: 3, ...opts });
}

/** A client pointing at a closed port: every command rejects at once. */
function deadClient() {
  const Redis = require('ioredis');
  const c = new Redis('redis://127.0.0.1:1', {
    lazyConnect: false,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    retryStrategy: () => null
  });
  c.on('error', () => {}); // expected — the point of the client
  return c;
}

// ===========================================================================
describe('backend selection', () => {
  test('rate limiting uses Redis only in production', () => {
    setNodeEnv('development');
    assert.equal(redisRateLimitEnabled(), false, 'dev keeps the per-process store');

    setNodeEnv('test');
    assert.equal(redisRateLimitEnabled(), false, 'tests must not inherit Redis counters');

    setNodeEnv('production');
    assert.equal(redisRateLimitEnabled(), true, 'production must share one budget');

    setNodeEnv(SAVED_NODE_ENV);
  });
});

// ===========================================================================
describe('RedisRateStore behaviour', () => {
  test('counts hits and reports a reset time inside the window', async () => {
    const store = newStore('t-count');
    const key = track('rl:t-count:10.0.0.1');

    const first = await store.increment('10.0.0.1');
    assert.equal(first.totalHits, 1);
    assert.ok(first.resetTime instanceof Date, 'draft-7 headers need a Date');
    const untilFirst = first.resetTime.getTime() - Date.now();
    assert.ok(untilFirst > 0 && untilFirst <= 1000, `unexpected reset in ${untilFirst}ms`);

    const second = await store.increment('10.0.0.1');
    assert.equal(second.totalHits, 2);

    const ttl = await redis.pttl(key);
    assert.ok(ttl > 0 && ttl <= 1000, `key must carry the window TTL, got ${ttl}`);

    await redis.del(key);
    touchedKeys.pop();
  });

  test('the counter resets once the window elapses', async () => {
    const store = newStore('t-window', { windowMs: 150 });
    const key = track('rl:t-window:10.0.0.2');

    assert.equal((await store.increment('10.0.0.2')).totalHits, 1);
    assert.equal((await store.increment('10.0.0.2')).totalHits, 2);
    await new Promise((r) => setTimeout(r, 220));
    assert.equal((await store.increment('10.0.0.2')).totalHits, 1, 'window must roll over');

    await redis.del(key);
    touchedKeys.pop();
  });

  test('init() adopts the limiter window/limit resolved by the library', async () => {
    const store = new RedisRateStore('t-init', { windowMs: 1000, limit: 3 });
    store.init({ windowMs: 5000, limit: 7 });
    assert.equal(store.windowMs, 5000);
    assert.equal(store.limit, 7);
    // A malformed/absent config must never zero the store out.
    store.init({});
    assert.equal(store.windowMs, 5000);
    assert.equal(store.limit, 7);
  });

  test('decrement and resetKey adjust the shared counter', async () => {
    const store = newStore('t-dec');
    const key = track('rl:t-dec:10.0.0.3');

    await store.increment('10.0.0.3');
    await store.increment('10.0.0.3');
    await store.decrement('10.0.0.3');
    assert.equal(Number(await redis.get(key)), 1);

    await store.resetKey('10.0.0.3');
    assert.equal(await redis.exists(key), 0, 'resetKey must clear the shared counter');
    touchedKeys.pop();
  });

  test('different limiters never share a counter (unique prefix per instance)', async () => {
    const a = new RedisRateStore('t-a', { windowMs: 1000, limit: 3 });
    const b = new RedisRateStore('t-b', { windowMs: 1000, limit: 3 });
    touchedKeys.push('rl:t-a:10.0.0.4', 'rl:t-b:10.0.0.4');

    await a.increment('10.0.0.4');
    await a.increment('10.0.0.4');
    assert.equal((await b.increment('10.0.0.4')).totalHits, 1, "b must not see a's hits");

    await redis.del('rl:t-a:10.0.0.4', 'rl:t-b:10.0.0.4');
    touchedKeys.pop(); touchedKeys.pop();
  });

  test('repairs a counter that lost its TTL instead of becoming immortal', async () => {
    const store = newStore('t-ttl');
    const key = track('rl:t-ttl:10.0.0.5');

    // Simulate the old INCR-then-EXPIRE race: the key exists with no expiry.
    await redis.set(key, '5');
    assert.equal(await redis.pttl(key), -1, 'precondition: no TTL');

    const res = await store.increment('10.0.0.5');
    assert.equal(res.totalHits, 6, 'existing value is preserved');
    const ttl = await redis.pttl(key);
    assert.ok(ttl > 0, 'a TTL-less counter must be given one');

    await redis.del(key);
    touchedKeys.pop();
  });

  test('the reply shape satisfies express-rate-limit (positive integer hits)', async () => {
    const store = newStore('t-shape');
    const key = track('rl:t-shape:10.0.0.6');
    const res = await store.increment('10.0.0.6');
    assert.equal(Number.isInteger(res.totalHits), true);
    assert.ok(res.totalHits >= 1, 'the library rejects anything below 1');
    await redis.del(key);
    touchedKeys.pop();
  });
});

// ===========================================================================
describe('fail-closed behaviour', () => {
  test('an unreachable Redis DENIES instead of throwing or allowing', async () => {
    const client = deadClient();
    try {
      const store = new RedisRateStore('t-dead', { windowMs: 1000, limit: 3, client });
      const res = await store.increment('10.0.0.7');
      // Over budget => express-rate-limit answers 429. Never a throw (which
      // would surface as a 500) and never totalHits <= limit (fail OPEN).
      assert.equal(res.totalHits, 4, 'must report the client as over budget');
      assert.ok(res.resetTime instanceof Date);

      // decrement/resetKey must not blow up either
      await store.decrement('10.0.0.7');
      await store.resetKey('10.0.0.7');
    } finally {
      client.disconnect();
    }
  });

  test('a stalled Redis is cut off by the time bound and still denies', async () => {
    const stalled = { eval: () => new Promise(() => {}) };
    const store = new RedisRateStore('t-stall', { windowMs: 1000, limit: 3, client: stalled });
    const started = Date.now();
    const res = await store.increment('10.0.0.8');
    const elapsed = Date.now() - started;
    assert.equal(res.totalHits, 4, 'a stalled store must deny');
    assert.ok(elapsed >= 900 && elapsed < 5000, `expected ~1s bound, took ${elapsed}ms`);
  });

  test('a malformed reply is treated as "cannot count" and denies', async () => {
    const bogus = { eval: () => Promise.resolve([0, 0]) };
    const store = new RedisRateStore('t-bogus', { windowMs: 1000, limit: 3, client: bogus });
    const res = await store.increment('10.0.0.9');
    assert.equal(res.totalHits, 4, 'a zero/garbage hit count must never pass validation');
  });
});

// ===========================================================================
describe('limiter wiring', () => {
  test('production limiters operate on Redis keys (verified through resetKey)', async () => {
    setNodeEnv('production');
    try {
      const limiters = buildLimiters();
      const seeded = track('rl:sensitive:203.0.113.9');
      await redis.set(seeded, '1');

      await limiters.sensitiveLimiter.resetKey('203.0.113.9');
      assert.equal(
        await redis.exists(seeded),
        0,
        'the production limiter must be backed by the Redis store'
      );
      touchedKeys.pop();
    } finally {
      setNodeEnv(SAVED_NODE_ENV);
    }
  });

  test('non-production limiters keep the per-process store (Redis untouched)', async () => {
    setNodeEnv('development');
    try {
      const limiters = buildLimiters();
      const seeded = track('rl:sensitive:203.0.113.10');
      await redis.set(seeded, '1');

      await limiters.sensitiveLimiter.resetKey('203.0.113.10');
      assert.equal(
        await redis.exists(seeded),
        1,
        'dev/test must not share counters through Redis'
      );

      await redis.del(seeded);
      touchedKeys.pop();
    } finally {
      setNodeEnv(SAVED_NODE_ENV);
    }
  });

  test('every limiter is exported and callable', () => {
    setNodeEnv(SAVED_NODE_ENV);
    const limiters = buildLimiters();
    for (const name of ['sensitiveLimiter', 'authLimiter', 'otpRequestLimiter', 'wsTicketLimiter']) {
      assert.equal(typeof limiters[name], 'function', `${name} must be middleware`);
      assert.equal(typeof limiters[name].resetKey, 'function', `${name} must expose resetKey`);
    }
  });

  // Phase 2 M2 (API-07): the limiters ADDED for the previously unlimited
  // surfaces must share the same production Redis budget as the originals —
  // a fresh buildLimiters() in production must operate on Redis keys, proven
  // through the seeded-key resetKey pattern.
  test('M2 IP mount limiters are Redis-backed in production', async () => {
    setNodeEnv('production');
    try {
      const limiters = buildLimiters();
      const ip = '203.0.113.77';
      const mounts = [
        ['moderation', 'moderationLimiter'],
        ['support', 'supportLimiter'],
        ['devices', 'deviceLimiter'],
        ['whatsapp', 'whatsappLimiter'],
        ['users', 'usersLimiter']
      ];
      for (const [name] of mounts) {
        const seeded = `rl:${name}:${ip}`;
        touchedKeys.push(seeded);
        await redis.set(seeded, '1');
      }
      for (const [, limiterName] of mounts) {
        await limiters[limiterName].resetKey(ip);
      }
      for (const [name] of mounts) {
        assert.equal(
          await redis.exists(`rl:${name}:${ip}`),
          0,
          `the ${name} limiter must be backed by the Redis store in production`
        );
        touchedKeys.pop();
      }
    } finally {
      setNodeEnv(SAVED_NODE_ENV);
    }
  });

  test('M2 per-user write limiters are Redis-backed in production', async () => {
    setNodeEnv('production');
    try {
      const limiters = buildLimiters();
      const userKey = 'u:m2-redis-proof';
      const writes = [
        ['report', 'reportLimiter'],
        ['vote-write', 'voteWriteLimiter'],
        ['comment-write', 'commentWriteLimiter'],
        ['follow-write', 'followWriteLimiter'],
        ['chat-write', 'chatWriteLimiter'],
        ['post-write', 'postWriteLimiter'],
        ['govt-write', 'govtWriteLimiter'],
        ['notification-write', 'notificationWriteLimiter']
      ];
      for (const [name] of writes) {
        const seeded = `rl:${name}:${userKey}`;
        touchedKeys.push(seeded);
        await redis.set(seeded, '1');
      }
      for (const [, limiterName] of writes) {
        // The keyGenerator produces `u:<userId>` — resetKey takes the SAME
        // post-keyGenerator key the store will be asked about.
        await limiters[limiterName].resetKey(userKey);
      }
      for (const [name] of writes) {
        assert.equal(
          await redis.exists(`rl:${name}:${userKey}`),
          0,
          `the ${name} limiter must be backed by the Redis store in production`
        );
        touchedKeys.pop();
      }
    } finally {
      setNodeEnv(SAVED_NODE_ENV);
    }
  });

  test('M2 limiters keep the per-process store outside production', async () => {
    setNodeEnv('development');
    try {
      const limiters = buildLimiters();
      const seeded = 'rl:moderation:203.0.113.78';
      touchedKeys.push(seeded);
      await redis.set(seeded, '1');

      await limiters.moderationLimiter.resetKey('203.0.113.78');
      assert.equal(
        await redis.exists(seeded),
        1,
        'dev/test must not share counters through Redis'
      );

      await redis.del(seeded);
      touchedKeys.pop();
    } finally {
      setNodeEnv(SAVED_NODE_ENV);
    }
  });
});

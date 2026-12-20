// test/otpStore.test.js — regression tests for the OTP persistence layer
// (production readiness finding 4: OTPs must survive across API instances and
// must never be stored in plaintext).
//
// Covers BOTH backends:
//   - memory (the dev default) — identical semantics, process-local
//   - redis  (the production default) — shared, HMAC'd, atomic Lua scripts
//
// The Redis backend needs a reachable Redis (the full `npm test` suite
// already requires one for the WebSocket integration tests). Run just this
// file with: node --test test/otpStore.test.js
const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
// Local runs take JWT_SECRET from .env; CI provides it as an env var.
require('dotenv').config();

const { redis, quit } = require('../src/lib/redis');
const {
  issueOtp,
  verifyOtp,
  hashOtp,
  otpStoreBackend,
  OtpStoreUnavailable,
  OTP_GEN_THROTTLE_MS,
  memoryStores,
  memoryThrottle
} = require('../src/lib/otpStore');
const { MAX_OTP_ATTEMPTS, OTP_TTL_MS } = require('../src/lib/otp');

const SAVED = { OTP_STORE: process.env.OTP_STORE, NODE_ENV: process.env.NODE_ENV };
const touchedKeys = []; // redis keys to clean up

function useBackend(mode) {
  if (mode === undefined) delete process.env.OTP_STORE;
  else process.env.OTP_STORE = mode;
}

function restoreEnv() {
  if (SAVED.OTP_STORE === undefined) delete process.env.OTP_STORE;
  else process.env.OTP_STORE = SAVED.OTP_STORE;
  if (SAVED.NODE_ENV === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = SAVED.NODE_ENV;
}

function newPhone() {
  return '9' + String(crypto.randomInt(100000000, 1000000000));
}

function newOtp() {
  return String(crypto.randomInt(100000, 1000000));
}

/** A client pointing at a closed port: every command rejects at once. */
function deadClient() {
  const Redis = require('ioredis');
  const c = new Redis('redis://127.0.0.1:1', {
    lazyConnect: false,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    retryStrategy: () => null // never reconnect
  });
  c.on('error', () => {}); // expected — the point of the client
  return c;
}

after(async () => {
  restoreEnv();
  // The suites above only ever create short-lived OTP keys; delete the ones we
  // tracked so nothing outlives this file (they also carry TTLs).
  if (touchedKeys.length) {
    try { await redis.del(...touchedKeys); } catch { /* best effort */ }
  }
  await quit();
});

// ===========================================================================
describe('backend selection', () => {
  test('defaults to memory outside production and to redis in production', () => {
    delete process.env.OTP_STORE;
    process.env.NODE_ENV = 'development';
    assert.equal(otpStoreBackend(), 'memory');

    process.env.NODE_ENV = 'production';
    assert.equal(otpStoreBackend(), 'redis');

    process.env.NODE_ENV = 'test';
    assert.equal(otpStoreBackend(), 'memory');
  });

  test('OTP_STORE overrides the default in both directions', () => {
    process.env.NODE_ENV = 'production';
    assert.equal((useBackend('memory'), otpStoreBackend()), 'memory');
    process.env.NODE_ENV = 'development';
    assert.equal((useBackend('redis'), otpStoreBackend()), 'redis');
    // an unknown value must never be treated as redis
    process.env.NODE_ENV = 'production';
    assert.equal((useBackend('sqlite'), otpStoreBackend()), 'redis');
  });

  test('env is restored after each test', () => {
    restoreEnv();
    assert.equal(process.env.OTP_STORE, SAVED.OTP_STORE);
    assert.equal(process.env.NODE_ENV, SAVED.NODE_ENV);
  });
});

// ===========================================================================
describe('hashOtp — codes are never stored in plaintext', () => {
  test('is a stable 64-hex-char HMAC that differs per code', () => {
    const a = hashOtp('123456');
    const b = hashOtp('123456');
    const c = hashOtp('123457');
    assert.match(a, /^[0-9a-f]{64}$/);
    assert.equal(a, b, 'same input must hash identically');
    assert.notEqual(a, c, 'different codes must hash differently');
    assert.notEqual(a, '123456');
    assert.ok(!a.includes('123456'), 'the hash must not contain the code');
  });

  test('uses OTP_HMAC_KEY when set, so rotating it changes the hash', () => {
    const before = hashOtp('555555');
    const savedKey = process.env.OTP_HMAC_KEY;
    process.env.OTP_HMAC_KEY = 'a'.repeat(40);
    try {
      const withDedicatedKey = hashOtp('555555');
      assert.notEqual(withDedicatedKey, before, 'the dedicated key must actually be used');
      assert.equal(withDedicatedKey, hashOtp('555555'), 'and must be used consistently');
    } finally {
      if (savedKey === undefined) delete process.env.OTP_HMAC_KEY;
      else process.env.OTP_HMAC_KEY = savedKey;
    }
  });

  test('fails closed (OtpStoreUnavailable) when no key material exists', () => {
    const savedJwt = process.env.JWT_SECRET;
    const savedOtpKey = process.env.OTP_HMAC_KEY;
    delete process.env.JWT_SECRET;
    delete process.env.OTP_HMAC_KEY;
    try {
      assert.throws(() => hashOtp('123456'), (err) => err instanceof OtpStoreUnavailable);
    } finally {
      if (savedJwt !== undefined) process.env.JWT_SECRET = savedJwt;
      if (savedOtpKey !== undefined) process.env.OTP_HMAC_KEY = savedOtpKey;
    }
  });
});

// ===========================================================================
describe('memory backend (dev default)', () => {
  test('issues and verifies a code, then consumes it', async () => {
    useBackend('memory');
    const phone = newPhone();
    const otp = newOtp();

    const issued = await issueOtp('login', phone, otp);
    assert.equal(issued.ok, true);

    const first = await verifyOtp('login', phone, otp);
    assert.deepEqual(first, { ok: true });

    const second = await verifyOtp('login', phone, otp);
    assert.equal(second.ok, false, 'a code must be single-use');
    assert.equal(second.reason, 'expired');
  });

  test('stores the HMAC, never the plaintext code', async () => {
    useBackend('memory');
    const phone = newPhone();
    const otp = newOtp();
    await issueOtp('login', phone, otp);

    const record = memoryStores.login.get(phone);
    assert.ok(record, 'record must exist');
    assert.notEqual(record.otp, otp, 'plaintext code must not be stored');
    assert.equal(record.otp, hashOtp(otp), 'the stored value is the keyed hash');
    assert.equal(record.attempts, 0);

    memoryStores.login.delete(phone);
  });

  test('counts wrong attempts up to the limit, then locks and drops the code', async () => {
    useBackend('memory');
    const phone = newPhone();
    const otp = newOtp();
    await issueOtp('login', phone, otp);

    const wrong = otp === '000000' ? '111111' : '000000';
    for (let i = 1; i < MAX_OTP_ATTEMPTS; i++) {
      const res = await verifyOtp('login', phone, wrong);
      assert.deepEqual(res, { ok: false, reason: 'mismatch' }, `attempt ${i}`);
    }
    const locked = await verifyOtp('login', phone, wrong);
    assert.deepEqual(locked, { ok: false, reason: 'locked' });

    // the locked code is gone, so even the CORRECT code is refused afterwards
    const afterLock = await verifyOtp('login', phone, otp);
    assert.equal(afterLock.ok, false);
    assert.equal(afterLock.reason, 'expired');
  });

  test('a second issue within the throttle window is refused and keeps the first code', async () => {
    useBackend('memory');
    const phone = newPhone();
    const otp = newOtp();

    assert.equal((await issueOtp('login', phone, otp)).ok, true);
    const second = await issueOtp('login', phone, newOtp());
    assert.equal(second.ok, false);
    assert.equal(second.reason, 'throttled');
    assert.ok(second.retryAfterMs > 0 && second.retryAfterMs <= OTP_GEN_THROTTLE_MS);

    // the throttled attempt must NOT have invalidated the delivered code
    assert.deepEqual(await verifyOtp('login', phone, otp), { ok: true });
  });

  test('login and enable flows keep separate records for the same number', async () => {
    useBackend('memory');
    const phone = newPhone();
    const loginOtp = newOtp();
    const enableOtp = newOtp();

    await issueOtp('login', phone, loginOtp);
    await issueOtp('enable', phone, enableOtp);

    // an enable code must never satisfy the login flow
    assert.equal((await verifyOtp('login', phone, enableOtp)).ok, false);
    assert.deepEqual(await verifyOtp('login', phone, loginOtp), { ok: true });
    assert.deepEqual(await verifyOtp('enable', phone, enableOtp), { ok: true });

    memoryStores.login.delete(phone);
    memoryStores.enable.delete(phone);
    memoryThrottle.delete(`otp:gen:login:${phone}`);
    memoryThrottle.delete(`otp:gen:enable:${phone}`);
  });

  test('rejects an unknown flow name', async () => {
    useBackend('memory');
    await assert.rejects(() => issueOtp('nope', newPhone(), newOtp()), /unknown OTP kind/);
    await assert.rejects(() => verifyOtp('nope', newPhone(), newOtp()), /unknown OTP kind/);
  });
});

// ===========================================================================
describe('redis backend (production default)', () => {
  test('issues a code into Redis as an HMAC with a TTL', async () => {
    useBackend('redis');
    const phone = newPhone();
    const otp = newOtp();

    const issued = await issueOtp('login', phone, otp);
    assert.equal(issued.ok, true);

    const key = `otp:login:${phone}`;
    touchedKeys.push(key, `otp:gen:login:${phone}`);
    const data = await redis.hgetall(key);
    assert.ok(data.h, 'hash field must exist');
    assert.notEqual(data.h, otp, 'plaintext code must never be written to Redis');
    assert.equal(data.h, hashOtp(otp));
    assert.equal(Number(data.a), 0);

    const ttl = await redis.pttl(key);
    assert.ok(ttl > 0 && ttl <= OTP_TTL_MS, `unexpected TTL ${ttl}`);

    await redis.del(key);
  });

  test('verifies and consumes the code exactly once', async () => {
    useBackend('redis');
    const phone = newPhone();
    const otp = newOtp();
    await issueOtp('login', phone, otp);
    touchedKeys.push(`otp:login:${phone}`, `otp:gen:login:${phone}`);

    assert.deepEqual(await verifyOtp('login', phone, otp), { ok: true });
    assert.equal(await redis.exists(`otp:login:${phone}`), 0, 'record must be consumed');

    const again = await verifyOtp('login', phone, otp);
    assert.equal(again.ok, false);
    assert.equal(again.reason, 'expired');

    await redis.del(`otp:gen:login:${phone}`);
  });

  test('counts wrong attempts atomically up to the limit, preserving the TTL', async () => {
    useBackend('redis');
    const phone = newPhone();
    const otp = newOtp();
    const wrong = otp === '000000' ? '111111' : '000000';
    await issueOtp('login', phone, otp);
    const key = `otp:login:${phone}`;
    touchedKeys.push(key, `otp:gen:login:${phone}`);
    const ttlBefore = await redis.pttl(key);

    for (let i = 1; i < MAX_OTP_ATTEMPTS; i++) {
      const res = await verifyOtp('login', phone, wrong);
      assert.deepEqual(res, { ok: false, reason: 'mismatch' }, `attempt ${i}`);
      assert.equal(Number(await redis.hget(key, 'a')), i, 'attempt must be persisted');
    }
    const ttlAfter = await redis.pttl(key);
    assert.ok(ttlAfter <= ttlBefore, 'a failed guess must not extend the code lifetime');

    const locked = await verifyOtp('login', phone, wrong);
    assert.deepEqual(locked, { ok: false, reason: 'locked' });
    assert.equal(await redis.exists(key), 0, 'a locked code must be dropped');

    await redis.del(`otp:gen:login:${phone}`);
  });

  test('concurrent verifies of the same code succeed exactly once', async () => {
    useBackend('redis');
    const phone = newPhone();
    const otp = newOtp();
    await issueOtp('login', phone, otp);
    touchedKeys.push(`otp:login:${phone}`, `otp:gen:login:${phone}`);

    const attempts = Array.from({ length: 8 }, () => verifyOtp('login', phone, otp));
    const results = await Promise.all(attempts);
    const successes = results.filter((r) => r.ok).length;
    assert.equal(successes, 1, `expected exactly one winner, got ${successes}`);

    await redis.del(`otp:gen:login:${phone}`);
  });

  test('concurrent wrong guesses cannot race past the attempt limit', async () => {
    useBackend('redis');
    const phone = newPhone();
    const otp = newOtp();
    const wrong = otp === '000000' ? '111111' : '000000';
    await issueOtp('login', phone, otp);
    const key = `otp:login:${phone}`;
    touchedKeys.push(key, `otp:gen:login:${phone}`);

    const results = await Promise.all(
      Array.from({ length: 12 }, () => verifyOtp('login', phone, wrong))
    );
    const mismatches = results.filter((r) => r.reason === 'mismatch').length;
    const locked = results.filter((r) => r.reason === 'locked').length;
    const expired = results.filter((r) => r.reason === 'expired').length;
    assert.equal(mismatches + locked + expired, 12, 'every guess must get a verdict');
    // Lua runs serially, so the counter advances 1..4 (mismatch), the 5th hit
    // locks and deletes, and everything after finds no record at all.
    assert.equal(mismatches, MAX_OTP_ATTEMPTS - 1, 'the limit cannot be raced past');
    assert.ok(locked >= 1, 'the limit must be enforced');
    assert.equal(await redis.exists(key), 0, 'the locked code must be gone');

    await redis.del(`otp:gen:login:${phone}`);
  });

  test('a throttled re-issue is refused and the delivered code still works', async () => {
    useBackend('redis');
    const phone = newPhone();
    const otp = newOtp();

    assert.equal((await issueOtp('login', phone, otp)).ok, true);
    touchedKeys.push(`otp:login:${phone}`, `otp:gen:login:${phone}`);

    const second = await issueOtp('login', phone, newOtp());
    assert.equal(second.ok, false);
    assert.equal(second.reason, 'throttled');
    assert.ok(second.retryAfterMs > 0 && second.retryAfterMs <= OTP_GEN_THROTTLE_MS);

    const throttleTtl = await redis.pttl(`otp:gen:login:${phone}`);
    assert.ok(throttleTtl > 0 && throttleTtl <= OTP_GEN_THROTTLE_MS);

    assert.deepEqual(await verifyOtp('login', phone, otp), { ok: true });
    await redis.del(`otp:gen:login:${phone}`);
  });

  test('an expired code is refused even with the right value', async () => {
    useBackend('redis');
    const phone = newPhone();
    const otp = newOtp();
    const key = `otp:login:${phone}`;
    touchedKeys.push(key, `otp:gen:login:${phone}`);

    // Simulate a code whose lifetime already elapsed: Redis drops the key and
    // the store reports it exactly like the legacy in-memory behaviour did.
    await redis.hset(key, 'h', hashOtp(otp), 'a', '0');
    await redis.pexpire(key, 40);
    await new Promise((r) => setTimeout(r, 80));

    const res = await verifyOtp('login', phone, otp);
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'expired');
    await redis.del(key, `otp:gen:login:${phone}`);
  });

  test('a code that was never issued is refused', async () => {
    useBackend('redis');
    const res = await verifyOtp('login', newPhone(), newOtp());
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'expired');
  });

  test('FAIL CLOSED: an unreachable store rejects instead of passing or hanging', async () => {
    useBackend('redis');
    const client = deadClient();
    try {
      const issue = issueOtp('login', newPhone(), newOtp(), { client });
      await assert.rejects(issue, (err) => err instanceof OtpStoreUnavailable && err.code === 'OTP_STORE_UNAVAILABLE');

      const verify = verifyOtp('login', newPhone(), newOtp(), { client });
      await assert.rejects(verify, (err) => err instanceof OtpStoreUnavailable);
    } finally {
      client.disconnect();
    }
  });

  test('FAIL CLOSED: a stalled store also rejects within the time bound', async () => {
    useBackend('redis');
    // A client that accepts commands but never replies (simulated by a promise
    // that never settles) must be cut off by the store's timeout.
    const stalled = { eval: () => new Promise(() => {}) };
    const started = Date.now();
    await assert.rejects(
      issueOtp('login', newPhone(), newOtp(), { client: stalled }),
      (err) => err instanceof OtpStoreUnavailable && err.cause && err.cause.code === 'ETIMEDOUT'
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 1000 && elapsed < 5000, `expected ~1.5s bound, took ${elapsed}ms`);
  });
});

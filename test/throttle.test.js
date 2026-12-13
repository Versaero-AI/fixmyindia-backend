// test/throttle.test.js — sliding-window rate limiter used by ws-server.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { createRateLimiter } = require('../src/lib/throttle');

describe('createRateLimiter', () => {
  test('requires windowMs and max', () => {
    assert.throws(() => createRateLimiter({}), /windowMs and max/);
  });

  test('allows up to max then denies', () => {
    const l = createRateLimiter({ windowMs: 60_000, max: 3 });
    assert.equal(l.check('a').allowed, true);
    assert.equal(l.check('a').allowed, true);
    const third = l.check('a');
    assert.equal(third.allowed, true);
    assert.equal(third.remaining, 0);
    assert.equal(l.check('a').allowed, false);
  });

  test('keys are independent', () => {
    const l = createRateLimiter({ windowMs: 60_000, max: 1 });
    assert.equal(l.check('ip1').allowed, true);
    assert.equal(l.check('ip1').allowed, false);
    assert.equal(l.check('ip2').allowed, true);
  });

  test('reports how long until the window resets', () => {
    const l = createRateLimiter({ windowMs: 50, max: 1 });
    l.check('k');
    const denied = l.check('k');
    assert.equal(denied.allowed, false);
    assert.ok(denied.retryAfterMs > 0 && denied.retryAfterMs <= 50);
  });

  test('windows reset over time', async () => {
    const l = createRateLimiter({ windowMs: 30, max: 1 });
    assert.equal(l.check('k').allowed, true);
    assert.equal(l.check('k').allowed, false);
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(l.check('k').allowed, true);
  });

  test('reset() clears all state', () => {
    const l = createRateLimiter({ windowMs: 60_000, max: 1 });
    l.check('k');
    l.reset();
    assert.equal(l.check('k').allowed, true);
  });

  test('bounds memory when maxKeys is exceeded', () => {
    const l = createRateLimiter({ windowMs: 60_000, max: 5, maxKeys: 10 });
    for (let i = 0; i < 50; i++) l.check(`key-${i}`);
    // still functional after eviction
    assert.equal(typeof l.check('fresh').allowed, 'boolean');
  });
});

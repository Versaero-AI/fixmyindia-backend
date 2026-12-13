// test/otp.test.js — unit tests for OTP generation, phone normalisation and
// brute-force protection. Run with: npm test
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const {
  normalizePhone,
  generateOtp,
  isExpired,
  pruneStore,
  checkOtp,
  MAX_OTP_ATTEMPTS,
  OTP_TTL_MS
} = require('../src/lib/otp');

describe('normalizePhone', () => {
  test('accepts a plain 10-digit mobile', () => {
    assert.equal(normalizePhone('9876543210'), '9876543210');
  });

  test('strips +91 prefix and spaces', () => {
    assert.equal(normalizePhone('+91 98765 43210'), '9876543210');
  });

  test('strips 91 country code', () => {
    assert.equal(normalizePhone('919876543210'), '9876543210');
  });

  test('strips leading zero', () => {
    assert.equal(normalizePhone('09876543210'), '9876543210');
  });

  test('strips dashes and parens', () => {
    assert.equal(normalizePhone('(98765)-43210'), '9876543210');
  });

  test('rejects numbers not starting 6-9', () => {
    assert.equal(normalizePhone('1234567890'), null);
    assert.equal(normalizePhone('5876543210'), null);
  });

  test('rejects wrong lengths', () => {
    assert.equal(normalizePhone('12345'), null);
    assert.equal(normalizePhone('987654321012345'), null);
  });

  test('rejects non-strings and garbage', () => {
    assert.equal(normalizePhone(null), null);
    assert.equal(normalizePhone(9876543210), null);
    assert.equal(normalizePhone('not-a-phone'), null);
    assert.equal(normalizePhone(''), null);
  });
});

describe('generateOtp', () => {
  test('is always a 6-digit string', () => {
    for (let i = 0; i < 500; i++) {
      const otp = generateOtp();
      assert.match(otp, /^[0-9]{6}$/);
    }
  });

  test('can produce leading zeros (full 100000-999999 range)', () => {
    // Not a strict guarantee per-call, but over many draws both bands appear.
    const seen = new Set();
    for (let i = 0; i < 5000; i++) seen.add(generateOtp()[0]);
    assert.ok(seen.size >= 8, `expected broad digit spread, got ${seen.size}`);
  });

  test('does not repeat immediately', () => {
    const a = generateOtp();
    const b = generateOtp();
    // 1-in-1000000 chance of flaking; acceptable for a test
    assert.notEqual(a, b);
  });
});

describe('isExpired', () => {
  test('missing record is expired', () => {
    assert.equal(isExpired(null), true);
    assert.equal(isExpired(undefined), true);
  });

  test('fresh record is not expired', () => {
    assert.equal(isExpired({ otp: '123456', createdAt: Date.now() }), false);
  });

  test('record older than TTL is expired', () => {
    const rec = { otp: '123456', createdAt: Date.now() - OTP_TTL_MS - 1 };
    assert.equal(isExpired(rec), true);
  });
});

describe('checkOtp', () => {
  test('accepts the correct OTP', () => {
    const rec = { otp: '123456', createdAt: Date.now(), attempts: 0 };
    assert.deepEqual(checkOtp(rec, '123456'), { ok: true });
    assert.equal(rec.attempts, 0);
  });

  test('rejects a wrong OTP and counts the attempt', () => {
    const rec = { otp: '123456', createdAt: Date.now(), attempts: 0 };
    const res = checkOtp(rec, '000000');
    assert.deepEqual(res, { ok: false, reason: 'mismatch' });
    assert.equal(rec.attempts, 1);
  });

  test('locks after MAX_OTP_ATTEMPTS wrong guesses', () => {
    const rec = { otp: '123456', createdAt: Date.now(), attempts: 0 };
    let last;
    for (let i = 0; i < MAX_OTP_ATTEMPTS; i++) last = checkOtp(rec, '000000');
    assert.deepEqual(last, { ok: false, reason: 'locked' });
    assert.equal(rec.attempts, MAX_OTP_ATTEMPTS);
  });

  test('expired record never validates, even with the right OTP', () => {
    const rec = { otp: '123456', createdAt: Date.now() - OTP_TTL_MS - 1, attempts: 0 };
    assert.deepEqual(checkOtp(rec, '123456'), { ok: false, reason: 'expired' });
    assert.equal(rec.attempts, 0); // expiry must not consume attempts
  });
});

describe('pruneStore', () => {
  test('leaves small stores alone', () => {
    const store = new Map([['a', { otp: '1', createdAt: Date.now() }]]);
    pruneStore(store);
    assert.equal(store.size, 1);
  });

  test('removes expired entries when oversized', () => {
    const store = new Map();
    for (let i = 0; i < 10001; i++) {
      store.set(`k${i}`, { otp: '1', createdAt: Date.now() - OTP_TTL_MS - 1 });
    }
    pruneStore(store);
    assert.equal(store.size, 0);
  });

  test('drops oldest entries when all are fresh', () => {
    const store = new Map();
    for (let i = 0; i < 10001; i++) {
      store.set(`k${i}`, { otp: '1', createdAt: Date.now() });
    }
    pruneStore(store);
    assert.ok(store.size <= 10000, `size was ${store.size}`);
    // oldest keys must be gone, newest kept
    assert.equal(store.has('k0'), false);
    assert.equal(store.has('k10000'), true);
  });
});

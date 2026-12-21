'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'platform-config-unit-test-key-which-is-long-enough';
const { encryptSecret, decryptSecret } = require('../src/lib/platformConfig');

test('platform provider secrets are encrypted and round-trip correctly', () => {
  const secret = 'cashfree-secret-for-test-only';
  const envelope = encryptSecret(secret);
  assert.notEqual(JSON.stringify(envelope), secret);
  assert.equal(decryptSecret(envelope), secret);
  assert.equal(envelope.v, 1);
});

test('platform provider secret encryption uses a fresh nonce', () => {
  const first = encryptSecret('same-secret');
  const second = encryptSecret('same-secret');
  assert.notEqual(first.iv, second.iv);
  assert.notEqual(first.data, second.data);
});

test('tampered platform provider secret fails authentication', () => {
  const envelope = encryptSecret('cashfree-secret-for-test-only');
  envelope.data = Buffer.from('tampered').toString('base64');
  assert.throws(() => decryptSecret(envelope));
});

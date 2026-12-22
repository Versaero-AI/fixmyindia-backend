const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createImageKitAuth, MAX_AUTH_LIFETIME_SECONDS } = require('../src/modules/storage/imagekitAuth');

test('ImageKit auth uses a unique token and HMAC-SHA1 over token plus expiry', () => {
  const now = 1_800_000_000_000;
  const result = createImageKitAuth({
    privateKey: 'test-private-key',
    publicKey: 'public_test',
    urlEndpoint: 'https://ik.imagekit.io/fmi/',
    now: () => now,
    token: () => 'token-test-123'
  });
  const expectedExpire = Math.floor(now / 1000) + MAX_AUTH_LIFETIME_SECONDS;
  const expectedSignature = crypto.createHmac('sha1', 'test-private-key')
    .update('token-test-123' + expectedExpire).digest('hex');
  assert.deepEqual(result, {
    token: 'token-test-123',
    expire: expectedExpire,
    signature: expectedSignature,
    publicKey: 'public_test',
    urlEndpoint: 'https://ik.imagekit.io/fmi'
  });
  assert.ok(result.expire <= Math.floor(now / 1000) + 3600);
});

test('ImageKit auth fails closed when credentials are missing', () => {
  assert.throws(() => createImageKitAuth({ privateKey: 'private' }), {
    code: 'IMAGEKIT_NOT_CONFIGURED'
  });
});

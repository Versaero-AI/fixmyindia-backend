// test/redact.test.js
// Secrets must never reach a log line: connection URLs with embedded
// passwords, and secret-shaped binding keys.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { redactUrl, redactText, redactBindings } = require('../src/lib/redact');

describe('redactUrl', () => {
  test('strips password userinfo from redis/mqtt style URLs', () => {
    assert.equal(
      redactUrl('redis://:supersecret@redis.example:6379/0'),
      'redis://:***@redis.example:6379/0'
    );
    assert.equal(
      redactUrl('mqtt://device-user:hunter2@mqtt.example:1883'),
      'mqtt://***:***@mqtt.example:1883'
    );
  });

  test('drops query strings that may carry access keys', () => {
    assert.equal(
      redactUrl('rediss://host:6380/0?token=abcdef&ssl=true'),
      'rediss://host:6380/0'
    );
  });

  test('keeps credential-free URLs untouched (debuggability)', () => {
    assert.equal(redactUrl('redis://localhost:6379'), 'redis://localhost:6379');
    assert.equal(redactUrl('mqtt://mosquitto:1883'), 'mqtt://mosquitto:1883');
  });

  test('passes through non-URL strings safely', () => {
    assert.equal(redactUrl(''), '');
    assert.equal(redactUrl(null), null);
    assert.equal(redactUrl('not a url'), 'not a url');
  });
});

describe('redactText', () => {
  test('hides credentials embedded in free-text messages', () => {
    const msg = 'connecting to redis://:s3cr3t@host:6379 failed';
    assert.equal(redactText(msg), 'connecting to redis://***@host:6379 failed');
  });

  test('leaves ordinary text alone', () => {
    assert.equal(redactText('subscribed to pattern evt:*'), 'subscribed to pattern evt:*');
  });
});

describe('redactBindings', () => {
  test('masks secret-shaped keys', () => {
    const out = redactBindings({
      mod: 'auth',
      password: 'hunter2',
      Authorization: 'Bearer abc',
      API_KEY: 'xyz',
      retries: 3
    });
    assert.equal(out.password, '***');
    assert.equal(out.Authorization, '***');
    assert.equal(out.API_KEY, '***');
    assert.equal(out.mod, 'auth');
    assert.equal(out.retries, 3);
  });

  test('is a no-op for non-objects', () => {
    assert.equal(redactBindings(null), null);
    assert.deepEqual(redactBindings(['a']), ['a']);
  });
});

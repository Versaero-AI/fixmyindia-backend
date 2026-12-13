// test/logger.test.js — log hygiene: connection URLs must never leak
// credentials into log lines (production readiness finding 6: secrets are
// not logged). Group: Docker/production configuration.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

describe('redactUrl — connection URLs never leak credentials into logs', () => {
  const { redactUrl } = require('../src/lib/logger');

  test('strips the password from a redis URL', () => {
    const out = redactUrl('redis://:super-secret@redis.example:6379');
    assert.ok(!out.includes('super-secret'), `password leaked: ${out}`);
    assert.ok(out.includes('***'), out);
    assert.ok(out.includes('redis.example:6379'), 'host must stay readable');
  });

  test('strips username and password from an mqtt URL', () => {
    const out = redactUrl('mqtt://app:hunter2@broker.local:1883');
    assert.ok(!out.includes('hunter2') && !out.includes('app@'), `creds leaked: ${out}`);
  });

  test('strips credentials from a postgres URL', () => {
    const out = redactUrl('postgresql://fixmy:p%40ss@db:5432/fixmyindia');
    assert.ok(!out.includes('p%40ss'), `password leaked: ${out}`);
  });

  test('leaves credential-free URLs intact', () => {
    assert.equal(redactUrl('redis://localhost:6379'), 'redis://localhost:6379');
  });

  test('never throws on garbage input', () => {
    assert.equal(redactUrl('not a url'), '<invalid-url>');
    assert.equal(redactUrl(undefined), '<invalid-url>');
    assert.equal(redactUrl(null), '<invalid-url>');
  });
});

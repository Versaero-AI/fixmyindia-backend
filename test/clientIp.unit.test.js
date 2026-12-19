'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { clientIp, normalizeIp } = require('../src/lib/clientIp');

test('client IP ignores forwarded headers unless a trusted proxy is configured', () => {
  const req = {
    socket: { remoteAddress: '::ffff:172.18.0.1' },
    headers: { 'x-forwarded-for': '198.51.100.44' }
  };

  assert.equal(clientIp(req), '172.18.0.1');
  assert.equal(clientIp(req, false), '172.18.0.1');
});

test('trusted single-hop proxy supplies the client IP for rate limiting', () => {
  const req = {
    socket: { remoteAddress: '172.18.0.1' },
    headers: { 'x-forwarded-for': '198.51.100.44' }
  };

  assert.equal(clientIp(req, true), '198.51.100.44');
});

test('trusted proxy uses the right-most address in a forwarded chain', () => {
  const req = {
    socket: { remoteAddress: '172.18.0.1' },
    headers: { 'x-forwarded-for': '203.0.113.99, 198.51.100.44' }
  };

  assert.equal(clientIp(req, true), '198.51.100.44');
});

test('missing forwarded identity falls back to the socket address', () => {
  assert.equal(
    clientIp({ socket: { remoteAddress: '::ffff:192.0.2.9' }, headers: {} }, true),
    '192.0.2.9'
  );
});

test('missing socket identity is bounded to unknown', () => {
  assert.equal(clientIp({ headers: {} }), 'unknown');
  assert.equal(normalizeIp(null), '');
});

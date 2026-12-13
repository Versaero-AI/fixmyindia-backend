// test/ws-auth.test.js
// WebSocket credential extraction + subprotocol negotiation.
// Pure logic — no server, no sockets, no network.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { WS_PROTOCOL, extractToken, selectProtocol } = require('../src/lib/ws-auth');

function req(headers = {}, url = '/?token=querytok') {
  return { headers, url };
}

describe('extractToken', () => {
  test('prefers Authorization: Bearer over every other source', () => {
    const r = req(
      { authorization: 'Bearer headertok', 'sec-websocket-protocol': 'fixmyindia.v1, subprotok' },
      '/?token=querytok'
    );
    assert.deepEqual(extractToken(r), { token: 'headertok', source: 'authorization' });
  });

  test('accepts case-insensitive Bearer scheme', () => {
    assert.deepEqual(extractToken(req({ authorization: 'bearer  abc.def.ghi' })), {
      token: 'abc.def.ghi',
      source: 'authorization'
    });
  });

  test('a non-Bearer Authorization header is rejected outright (no downgrade)', () => {
    // wrong scheme must not silently fall back to query/subprotocol tokens
    assert.deepEqual(extractToken(req({ authorization: 'Basic dXNlcjpwYXNz' }, '/?token=weak')), {
      token: null,
      source: null
    });
  });

  test('reads the JWT from Sec-WebSocket-Protocol when no auth header exists', () => {
    const r = req({ 'sec-websocket-protocol': `fixmyindia.v1, ${'a'.repeat(20)}.${'b'.repeat(20)}.${'c'.repeat(20)}` });
    const out = extractToken(r);
    assert.equal(out.source, 'subprotocol');
    assert.equal(out.token.split('.').length, 3);
  });

  test('falls back to the legacy query token', () => {
    assert.deepEqual(extractToken(req({}, '/socket?token=querytok')), {
      token: 'querytok',
      source: 'query'
    });
  });

  test('subprotocol-only handshake without a JWT falls back to the query', () => {
    const r = req({ 'sec-websocket-protocol': 'fixmyindia.v1' }, '/?token=querytok');
    assert.deepEqual(extractToken(r), { token: 'querytok', source: 'query' });
  });

  test('returns null when nothing is presented', () => {
    assert.deepEqual(extractToken(req({}, '/socket')), { token: null, source: null });
    assert.deepEqual(extractToken(null), { token: null, source: null });
    assert.deepEqual(extractToken({ headers: {}, url: '' }), { token: null, source: null });
  });

  test('does not mistake an arbitrary subprotocol for a JWT', () => {
    // The fixed protocol itself looks JWT-ish (two dot-separated segments)
    // but is explicitly excluded from credential candidates.
    assert.deepEqual(extractToken(req({ 'sec-websocket-protocol': 'fixmyindia.v1' }, '/x')), {
      token: null,
      source: null
    });
    // single-token subprotocols have no dots -> not JWT-like at all
    assert.deepEqual(extractToken(req({ 'sec-websocket-protocol': 'graphql-ws' }, '/x')), {
      token: null,
      source: null
    });
  });
});

describe('selectProtocol', () => {
  test('echoes only the fixed protocol when offered', () => {
    const offered = new Set([WS_PROTOCOL, 'a-real-jwt-goes-here.aaaa.bbbb']);
    assert.equal(selectProtocol(offered), WS_PROTOCOL);
  });

  test('never echoes the token back to the client', () => {
    const token = 'aaaa.bbbb.cccc';
    const chosen = selectProtocol(new Set([token]));
    assert.equal(chosen, false, 'no protocol echoed without fixmyindia.v1');
    assert.notEqual(chosen, token);
  });

  test('returns false for empty/absent protocol lists', () => {
    assert.equal(selectProtocol(new Set()), false);
    assert.equal(selectProtocol(undefined), false);
    assert.equal(selectProtocol(null), false);
  });
});

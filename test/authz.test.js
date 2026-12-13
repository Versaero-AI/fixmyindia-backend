// test/authz.test.js — role middleware tests.
// Guards the historical bug where requireRole('MODERATOR') compared against
// the lowercase DB value 'moderator' and locked moderators out entirely.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_SECRET = 'test-secret-at-least-32-characters-long!!';

const { requireRole, requireAnyRole, requireStaff } = require('../src/middleware/auth');

function run(middleware, user) {
  const req = { user };
  let status = null;
  let body = null;
  const res = {
    status(code) { status = code; return this; },
    json(obj) { body = obj; return this; }
  };
  let nextCalled = false;
  middleware(req, res, () => { nextCalled = true; });
  return { nextCalled, status, body };
}

describe('requireRole', () => {
  test('allows the matching role (DB lowercase form)', () => {
    const r = run(requireRole('admin'), { id: 'u1', role: 'admin' });
    assert.equal(r.nextCalled, true);
  });

  test('allows token-style uppercase role argument (the MODERATOR bug)', () => {
    const r = run(requireRole('MODERATOR'), { id: 'u1', role: 'moderator' });
    assert.equal(r.nextCalled, true, 'moderator must pass requireRole("MODERATOR")');
  });

  test('is case-insensitive the other way too', () => {
    const r = run(requireRole('moderator'), { id: 'u1', role: 'MODERATOR' });
    assert.equal(r.nextCalled, true);
  });

  test('rejects a non-matching role', () => {
    const r = run(requireRole('admin'), { id: 'u1', role: 'user' });
    assert.equal(r.nextCalled, false);
    assert.equal(r.status, 403);
    assert.deepEqual(r.body, { error: 'Forbidden' });
  });

  test('rejects when there is no user at all', () => {
    const r = run(requireRole('admin'), undefined);
    assert.equal(r.nextCalled, false);
    assert.equal(r.status, 403);
  });

  test('a user token cannot reach admin routes', () => {
    const r = run(requireRole('admin'), { id: 'u1', role: 'user', roles: ['USER', 'ADMIN'] });
    assert.equal(r.nextCalled, false, 'forged roles array must not grant access');
  });
});

describe('requireAnyRole', () => {
  test('allows any listed role', () => {
    const mw = requireAnyRole(['support', 'admin']);
    assert.equal(run(mw, { role: 'support' }).nextCalled, true);
    assert.equal(run(mw, { role: 'admin' }).nextCalled, true);
    assert.equal(run(mw, { role: 'govt' }).nextCalled, false);
  });

  test('accepts uppercase entries in the list', () => {
    const mw = requireAnyRole(['GOVT', 'ADMIN']);
    assert.equal(run(mw, { role: 'govt' }).nextCalled, true);
  });
});

describe('requireStaff', () => {
  test('blocks plain users', () => {
    const r = run(requireStaff, { role: 'user' });
    assert.equal(r.nextCalled, false);
    assert.equal(r.status, 403);
  });

  test('allows staff roles', () => {
    for (const role of ['moderator', 'support', 'govt', 'admin']) {
      assert.equal(run(requireStaff, { role }).nextCalled, true, `${role} should be staff`);
    }
  });
});

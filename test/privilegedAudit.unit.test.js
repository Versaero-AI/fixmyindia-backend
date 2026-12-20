'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildPrivilegedAuditData, createPrivilegedAudit } = require('../src/lib/privilegedAudit');

test('builds an audit record with actor, module, request and state snapshots', () => {
  const req = { id: 'request-123', user: { id: 'actor-1', roles: ['ADMIN'] } };
  const data = buildPrivilegedAuditData(req, {
    sourceModule: 'admin',
    targetType: 'user',
    targetId: 'target-1',
    action: 'admin_role_change',
    reason: 'Role changed from user to support',
    before: { role: 'user' },
    after: { role: 'support' },
  });
  assert.deepEqual(data, {
    moderatorId: 'actor-1',
    actorRole: 'ADMIN',
    sourceModule: 'admin',
    requestId: 'request-123',
    targetType: 'user',
    targetId: 'target-1',
    action: 'admin_role_change',
    reason: 'Role changed from user to support',
    before: { role: 'user' },
    after: { role: 'support' },
  });
});

test('bounds reasons and omits absent snapshots', () => {
  const data = buildPrivilegedAuditData(
    { user: { id: 'actor-2', role: 'support' } },
    { sourceModule: 'support', targetType: 'ticket', targetId: 'ticket-1', action: 'ticket_status_change', reason: 'x'.repeat(1200) },
  );
  assert.equal(data.actorRole, 'SUPPORT');
  assert.equal(data.reason.length, 1000);
  assert.equal(data.requestId, null);
  assert.equal(Object.hasOwn(data, 'before'), false);
  assert.equal(Object.hasOwn(data, 'after'), false);
});

test('requires an authenticated actor and complete action identity', () => {
  assert.throws(() => buildPrivilegedAuditData({}, {
    sourceModule: 'admin', targetType: 'user', targetId: '1', action: 'role_change'
  }), /authenticated actor/);
  assert.throws(() => buildPrivilegedAuditData({ user: { id: 'a' } }, {
    sourceModule: 'admin', targetType: 'user', targetId: '1'
  }), /source, target and action/);
});

test('writes through the transaction client passed by the caller', async () => {
  let captured;
  const tx = { moderationAction: { create: async ({ data }) => { captured = data; return { id: 'audit-1', ...data }; } } };
  const result = await createPrivilegedAudit(tx, {
    id: 'request-456', user: { id: 'actor-3', roles: ['GOVT'] }
  }, {
    sourceModule: 'govt', targetType: 'post', targetId: 'post-1',
    action: 'govt_status_change', reason: 'Government status changed',
    before: { govtStatus: 'none' }, after: { govtStatus: 'acknowledged' },
  });
  assert.equal(result.id, 'audit-1');
  assert.equal(captured.moderatorId, 'actor-3');
  assert.deepEqual(captured.before, { govtStatus: 'none' });
  assert.deepEqual(captured.after, { govtStatus: 'acknowledged' });
});

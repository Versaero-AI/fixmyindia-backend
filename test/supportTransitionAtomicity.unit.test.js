const test = require('node:test');
const assert = require('node:assert/strict');
const { routeHandler, mockReq, mockRes, stubModule } = require('./helpers/routeHandler');

const prismaPath = require.resolve('../src/config/prisma');
const authPath = require.resolve('../src/middleware/auth');
const paginationPath = require.resolve('../src/lib/pagination');
const errorsPath = require.resolve('../src/lib/prismaErrors');
const validatorsPath = require.resolve('../src/lib/validators');
const logPath = require.resolve('../src/lib/logger');
const auditPath = require.resolve('../src/lib/privilegedAudit');
const redisPath = require.resolve('../src/lib/redis');

function load({ current = { userId: 'user-1', status: 'open', assignedToId: null }, changed = 1 } = {}) {
  const writes = { updates: [], notifications: [], audits: [] };
  const tx = {
    supportTicket: {
      updateMany: async args => { writes.updates.push(args); return { count: changed }; },
      findUnique: async () => ({ id: 'ticket-1', status: 'in_progress', assignedToId: 'staff-1', updatedAt: new Date(0) }),
    },
    notification: { create: async args => { writes.notifications.push(args); return args; } },
    audit: { create: async args => { writes.audits.push(args); return args; } },
  };
  const prisma = {
    $transaction: async callback => callback(tx),
    supportTicket: { findUnique: async () => current },
  };
  stubModule(prismaPath, prisma);
  stubModule(authPath, { authRequired: (_q, _s, next) => next() });
  stubModule(paginationPath, { parsePagination: () => ({ ok: true, limit: 20, offset: 0 }) });
  stubModule(errorsPath, { isRecordMissing: () => false, isNotFound: () => false });
  stubModule(validatorsPath, { boundedText: () => null, LIMITS: { supportSubject: { min: 5, max: 200 }, supportCategory: 40, supportText: { min: 2, max: 5000 } } });
  stubModule(logPath, { error() {} });
  stubModule(auditPath, { createPrivilegedAudit: async (client, _req, data) => client.audit.create({ data }) });
  // Avoid creating real Redis clients in this route unit test.
  stubModule(redisPath, { publishUserEvent: async () => 'test-event-id' });
  const routerPath = require.resolve('../src/modules/support/support.routes');
  delete require.cache[routerPath];
  return { router: require(routerPath), writes };
}

test('support status compare-and-set prevents stale transition and side effects', async () => {
  const { router, writes } = load({ changed: 0 });
  const handler = routeHandler(router, 'post', '/tickets/:id/status');
  const res = mockRes();
  await handler(mockReq({ method: 'POST', params: { id: 'ticket-1' }, body: { status: 'resolved' }, user: { id: 'staff-1', role: 'support' } }), res);
  assert.equal(res.statusCode, 409);
  assert.equal(writes.updates.length, 1);
  assert.equal(writes.updates[0].where.status, 'open');
  assert.equal(writes.notifications.length, 0);
  assert.equal(writes.audits.length, 0);
});

test('support status transition emits notification and audit only after successful claim', async () => {
  const { router, writes } = load();
  const handler = routeHandler(router, 'post', '/tickets/:id/status');
  const res = mockRes();
  await handler(mockReq({ method: 'POST', params: { id: 'ticket-1' }, body: { status: 'resolved' }, user: { id: 'staff-1', role: 'support' } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(writes.notifications.length, 1);
  assert.equal(writes.audits.length, 1);
  assert.equal(writes.audits[0].data.action, 'support_ticket_status_change');
});

test('repeating an unchanged support status is a no-op', async () => {
  const { router, writes } = load({ current: { userId: 'user-1', status: 'resolved', assignedToId: 'staff-1' } });
  const handler = routeHandler(router, 'post', '/tickets/:id/status');
  const res = mockRes();
  await handler(mockReq({ method: 'POST', params: { id: 'ticket-1' }, body: { status: 'resolved' }, user: { id: 'staff-1', role: 'support' } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(writes.updates.length, 0);
  assert.equal(writes.notifications.length, 0);
  assert.equal(writes.audits.length, 0);
});

test('support assignment compare-and-set prevents stale assignment side effects', async () => {
  const { router, writes } = load({ changed: 0 });
  const handler = routeHandler(router, 'post', '/tickets/:id/assign');
  const res = mockRes();
  await handler(mockReq({ method: 'POST', params: { id: 'ticket-1' }, body: {}, user: { id: 'staff-1', role: 'support' } }), res);
  assert.equal(res.statusCode, 409);
  assert.equal(writes.updates[0].where.status, 'open');
  assert.equal(writes.notifications.length, 0);
  assert.equal(writes.audits.length, 0);
});

test('repeating an unchanged support assignment is a no-op', async () => {
  const { router, writes } = load({ current: { userId: 'user-1', status: 'in_progress', assignedToId: 'staff-1' } });
  const handler = routeHandler(router, 'post', '/tickets/:id/assign');
  const res = mockRes();
  await handler(mockReq({ method: 'POST', params: { id: 'ticket-1' }, body: {}, user: { id: 'staff-1', role: 'support' } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(writes.updates.length, 0);
  assert.equal(writes.notifications.length, 0);
  assert.equal(writes.audits.length, 0);
});

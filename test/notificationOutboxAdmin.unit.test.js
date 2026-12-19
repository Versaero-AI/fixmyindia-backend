'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { routeHandler, mockReq, mockRes, stubModule } = require('./helpers/routeHandler');

const prismaPath = require.resolve('../src/config/prisma');
const authPath = require.resolve('../src/middleware/auth');
const paginationPath = require.resolve('../src/lib/pagination');
const errorsPath = require.resolve('../src/lib/prismaErrors');
const redisPath = require.resolve('../src/lib/redis');
const loggerPath = require.resolve('../src/lib/logger');
const appealPath = require.resolve('../src/lib/kycAppealLifecycle');
const auditPath = require.resolve('../src/lib/privilegedAudit');
const adminPath = require.resolve('../src/modules/admin/admin.routes');

function loadAdmin({ job = { id: 'outbox-1', status: 'dead', attempts: 8 }, updateCount = 1 } = {}) {
  const calls = { listed: 0, updated: [], audits: [] };
  const tx = {
    notificationOutbox: {
      findUnique: async () => job,
      updateMany: async ({ where, data }) => { calls.updated.push({ where, data }); return { count: updateCount }; },
    },
    moderationAction: { create: async ({ data }) => { calls.audits.push(data); return data; } },
  };
  const prisma = {
    notificationOutbox: { findMany: async () => { calls.listed += 1; return [job]; } },
    $transaction: async (callback) => callback(tx),
  };
  stubModule(prismaPath, prisma);
  stubModule(authPath, { authRequired: (_req, _res, next) => next(), requireRole: () => (_req, _res, next) => next() });
  stubModule(paginationPath, { parsePagination: () => ({ ok: true, limit: 50, offset: 0 }) });
  stubModule(errorsPath, { isRecordMissing: () => false });
  stubModule(redisPath, { publishUserRevocation: async () => {} });
  stubModule(loggerPath, { error: () => {}, warn: () => {}, info: () => {} });
  stubModule(appealPath, { resolveKycAppeal: async () => {} });
  stubModule(auditPath, { createPrivilegedAudit: async (_tx, _req, details) => { calls.audits.push(details); } });
  delete require.cache[adminPath];
  return { router: require(adminPath), calls };
}

test('admin can inspect dead-letter jobs without receiving notification payloads', async () => {
  const { router, calls } = loadAdmin();
  const handler = routeHandler(router, 'get', '/notification-outbox/dead');
  const res = mockRes();
  await handler(mockReq({ user: { id: 'admin-1', role: 'admin' } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(calls.listed, 1);
  assert.equal(Object.hasOwn(res.body[0], 'payload'), false);
});

test('admin retry atomically requeues a dead job and writes an audit record', async () => {
  const { router, calls } = loadAdmin();
  const handler = routeHandler(router, 'post', '/notification-outbox/:id/retry');
  const res = mockRes();
  await handler(mockReq({ params: { id: 'outbox-1' }, user: { id: 'admin-1', role: 'admin' } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(calls.updated[0].data.status, 'pending');
  assert.equal(calls.updated[0].data.attempts, 0);
  assert.equal(calls.audits.length, 1);
  assert.equal(calls.audits[0].action, 'notification_outbox_retry');
});

test('admin retry refuses a job that is not in the dead-letter state', async () => {
  const { router } = loadAdmin({ job: { id: 'outbox-1', status: 'pending', attempts: 0 } });
  const handler = routeHandler(router, 'post', '/notification-outbox/:id/retry');
  const res = mockRes();
  await handler(mockReq({ params: { id: 'outbox-1' }, user: { id: 'admin-1', role: 'admin' } }), res);
  assert.equal(res.statusCode, 409);
});

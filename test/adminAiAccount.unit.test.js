'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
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

function loadAdmin(existing = null) {
  const calls = { created: [], audits: [] };
  const tx = {
    user: { create: async ({ data, select }) => { calls.created.push({ data, select }); return { id: 'ai-user-1', username: data.username, displayName: data.displayName, role: data.role, status: data.status, bio: data.bio, createdAt: new Date('2026-12-22T00:00:00Z') }; } },
    moderationAction: { create: async ({ data }) => { calls.audits.push(data); return data; } },
  };
  stubModule(prismaPath, { user: { findFirst: async () => existing }, $transaction: async (fn) => fn(tx) });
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

test('admin creates a transparent AI test account without a citizen phone or KYC identity', async () => {
  process.env.JWT_SECRET = 'admin-ai-account-unit-test-secret-at-least-32-characters';
  const { router, calls } = loadAdmin();
  const res = mockRes();
  await routeHandler(router, 'post', '/users/ai-account')(mockReq({ user: { id: 'admin-1', role: 'admin', roles: ['ADMIN'] }, id: 'req-1' }), res);
  assert.equal(res.statusCode, 201);
  assert.equal(calls.created[0].data.phone, 'ai-service:fmi_ai_assistant');
  assert.equal(calls.created[0].data.username, 'fmi_ai_assistant');
  assert.match(calls.created[0].data.bio, /AI test account/);
  assert.equal(calls.created[0].data.role, 'user');
  assert.equal(calls.audits[0].action, 'admin_ai_test_account_created');
  const payload = jwt.verify(res.body.token, process.env.JWT_SECRET);
  assert.equal(payload.id, 'ai-user-1');
  assert.deepEqual(payload.roles, ['USER']);
});

test('admin AI account creation is idempotently refused when the account already exists', async () => {
  const { router, calls } = loadAdmin({ id: 'existing-ai', username: 'fmi_ai_assistant', displayName: 'FixMyIndia AI Assistant' });
  const res = mockRes();
  await routeHandler(router, 'post', '/users/ai-account')(mockReq({ user: { id: 'admin-1', role: 'admin' } }), res);
  assert.equal(res.statusCode, 409);
  assert.equal(calls.created.length, 0);
  assert.equal(calls.audits.length, 0);
});

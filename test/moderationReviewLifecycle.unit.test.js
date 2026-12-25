const test = require('node:test');
const assert = require('node:assert/strict');
const { routeHandler, mockReq, mockRes, stubModule } = require('./helpers/routeHandler');

const prismaPath = require.resolve('../src/config/prisma');
const authPath = require.resolve('../src/middleware/auth');
const limiterPath = require.resolve('../src/middleware/rateLimit');
const paginationPath = require.resolve('../src/lib/pagination');
const validatorsPath = require.resolve('../src/lib/validators');
const errorsPath = require.resolve('../src/lib/prismaErrors');
const privacyPath = require.resolve('../src/lib/locationPrivacy');
const auditPath = require.resolve('../src/lib/privilegedAudit');
const notificationPath = require.resolve('../src/modules/notifications/service');
const redisPath = require.resolve('../src/lib/redis');

function loadRouter(initialStatus = 'pending', raceStatus = null) {
  const report = {
    id: 'report-1',
    reporterId: 'citizen-1',
    targetType: 'post',
    targetId: 'post-1',
    status: initialStatus,
  };
  const writes = { updates: [], notifications: [], events: [] };
  const prisma = {
    report: {
      findUnique: async () => ({ ...report }),
      updateMany: async args => {
        writes.updates.push(args);
        if (report.status !== 'pending' || raceStatus) {
          if (raceStatus) report.status = raceStatus;
          return { count: 0 };
        }
        report.status = args.data.status;
        return { count: 1 };
      },
    },
    user: { findMany: async () => [{ id: 'moderator-1' }] },
  };
  stubModule(prismaPath, prisma);
  const next = (_req, _res, callback) => callback();
  stubModule(authPath, {
    authRequired: next,
    requireKycVerified: next,
    requireAnyRole: () => next,
    requireRole: () => next,
  });
  stubModule(limiterPath, { reportLimiter: next });
  stubModule(paginationPath, { parsePagination: () => ({ ok: true, limit: 50, offset: 0 }) });
  stubModule(validatorsPath, {
    boundedText: () => null,
    LIMITS: { reasonCode: /^[a-z0-9_-]{1,40}$/i, reasonText: 1000 },
  });
  stubModule(errorsPath, { isUniqueViolation: () => false, isRecordMissing: () => false });
  stubModule(privacyPath, { publicPostView: value => value });
  stubModule(auditPath, { createPrivilegedAudit: async () => ({ id: 'audit-1' }) });
  stubModule(notificationPath, {
    createAndPushNotifications: async value => {
      writes.notifications.push(value);
      return { created: value.recipients.length };
    },
  });
  stubModule(redisPath, {
    publishUserEvent: async (userId, event) => {
      writes.events.push({ userId, event });
      return 'event-1';
    },
  });

  const routerPath = require.resolve('../src/modules/moderation/moderation.routes');
  delete require.cache[routerPath];
  return { router: require(routerPath), report, writes };
}

test('moderator can move a pending report to under_review and notify its reporter', async () => {
  const { router, report, writes } = loadRouter();
  const handler = routeHandler(router, 'post', '/reports/:id/review');
  const req = mockReq({
    method: 'POST',
    params: { id: report.id },
    user: { id: 'moderator-1', roles: ['MODERATOR'] },
  });
  const res = mockRes();

  await handler(req, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { id: report.id, status: 'under_review' });
  assert.equal(report.status, 'under_review');
  assert.deepEqual(writes.updates[0].where, { id: report.id, status: 'pending' });
  assert.deepEqual(writes.updates[0].data, { status: 'under_review' });
  assert.equal(writes.notifications.length, 1);
  assert.deepEqual(writes.notifications[0].recipients, ['citizen-1']);
  assert.equal(writes.notifications[0].data.status, 'under_review');
  assert.ok(writes.events.some(row => row.userId === 'citizen-1' && row.event.action === 'report_under_review'));
});

test('starting review twice is idempotent and does not duplicate the reporter notification', async () => {
  const { router, report, writes } = loadRouter();
  const handler = routeHandler(router, 'post', '/reports/:id/review');
  const req = mockReq({ method: 'POST', params: { id: report.id }, user: { id: 'moderator-1' } });
  const first = mockRes();
  const second = mockRes();

  await handler(req, first);
  await handler(req, second);

  assert.equal(first.statusCode, 200);
  assert.equal(second.statusCode, 200);
  assert.equal(writes.updates.length, 1);
  assert.equal(writes.notifications.length, 1);
});

test('a report resolved during a review race cannot be reopened', async () => {
  const { router, report, writes } = loadRouter('pending', 'action_taken');
  const handler = routeHandler(router, 'post', '/reports/:id/review');
  const req = mockReq({ method: 'POST', params: { id: report.id }, user: { id: 'moderator-1' } });
  const res = mockRes();

  await handler(req, res);

  assert.equal(res.statusCode, 409);
  assert.equal(writes.notifications.length, 0);
  assert.equal(writes.updates.length, 1);
});

test('resolution can claim either pending or under_review reports', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(__dirname, '../src/modules/moderation/moderation.routes.js'), 'utf8');
  const start = source.indexOf("router.post('/reports/:id/resolve'");
  const block = source.slice(start);
  assert.match(block, /where: \{ id: reportId, status: \{ in: \['pending', 'under_review'\] \} \}/);
});

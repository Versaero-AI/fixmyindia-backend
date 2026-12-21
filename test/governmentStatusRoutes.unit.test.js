const test = require('node:test');
const assert = require('node:assert/strict');
const {
  routeHandler,
  mockReq,
  mockRes,
  stubModule,
} = require('./helpers/routeHandler');

const prismaPath = require.resolve('../src/config/prisma');
const authPath = require.resolve('../src/middleware/auth');
const jurisdictionPath = require.resolve('../src/lib/jurisdiction');
const privacyPath = require.resolve('../src/lib/locationPrivacy');
const paginationPath = require.resolve('../src/lib/pagination');
const validatorsPath = require.resolve('../src/lib/validators');
const limiterPath = require.resolve('../src/middleware/rateLimit');
const errorsPath = require.resolve('../src/lib/prismaErrors');
const auditPath = require.resolve('../src/lib/privilegedAudit');
const viewPath = require.resolve('../src/lib/governmentCaseView');
const notificationServicePath = require.resolve('../src/modules/notifications/service');
const redisPath = require.resolve('../src/lib/redis');

function loadRouter({ post, events, resolutionEvents = [], evidencePost, inJurisdiction = true }) {
  const writes = { post: [], notifications: [], audits: [], events: [], locks: 0 };
  const target = { id: 'post-1', userId: 'reporter-1', state: 'Odisha', district: 'Khordha', status: 'active', govtStatus: 'none', govtNote: null };
  const tx = {
    $queryRawUnsafe: async () => { writes.locks += 1; },
    post: {
      findUnique: async () => ({ ...target, ...post }),
      findFirst: async () => evidencePost === undefined ? null : evidencePost,
      update: async ({ data }) => {
        writes.post.push(data);
        return { ...target, ...post, ...data };
      },
    },
    postVote: { findMany: async () => [{ userId: 'voter-1' }] },
    upload: { findUnique: async () => ({ visibility: 'private' }) },
    governmentCaseEvent: {
      findMany: async () => events,
      create: async ({ data, select }) => {
        writes.events.push(data);
        return { id: 'event-verified-1', ...data };
      },
      findFirst: async () => resolutionEvents[0] || null,
    },
    notification: {
      create: async ({ data }) => { writes.notifications.push(data); return data; },
    },
    moderationAction: {
      create: async ({ data }) => { writes.audits.push(data); return data; },
    },
  };
  const prisma = {
    $transaction: async callback => callback(tx),
    post: tx.post,
    postVote: tx.postVote,
    upload: tx.upload,
    moderationAction: tx.moderationAction,
    governmentCaseEvent: tx.governmentCaseEvent,
  };

  stubModule(prismaPath, prisma);
  stubModule(authPath, { authRequired: (_req, _res, next) => next(), requireAnyRole: () => (_req, _res, next) => next() });
  stubModule(jurisdictionPath, {
    resolveGovtScope: () => ({ ok: true, filters: {} }),
    isPostInJurisdiction: () => inJurisdiction,
  });
  stubModule(privacyPath, { publicPostView: value => value });
  stubModule(paginationPath, { parsePagination: () => ({ ok: true, limit: 20, offset: 0 }) });
  stubModule(validatorsPath, {
    boundedText: (value, { required = true, min = 0, max = 1000 } = {}) => {
      if (value == null || value === '') return required ? 'required' : null;
      if (typeof value !== 'string' || value.trim().length < min || value.length > max) return 'invalid';
      return null;
    },
    LIMITS: { govtNote: 1000 },
  });
  stubModule(limiterPath, { govtWriteLimiter: (_req, _res, next) => next() });
  stubModule(errorsPath, { isRecordMissing: () => false });
  stubModule(auditPath, {
    createPrivilegedAudit: (client, _req, details) => client.moderationAction.create({ data: details }),
  });
  stubModule(viewPath, { publicGovernmentCaseEventView: value => value });
  stubModule(notificationServicePath, {
    createAndPushNotifications: async options => { writes.notifications.push(options); return { created: options.recipients.length }; },
  });
  // Keep this route unit test isolated from real Redis clients and open handles.
  stubModule(redisPath, { publishUserEvent: async () => 'test-event-id' });

  const routerPath = require.resolve('../src/modules/govt/govt.routes');
  delete require.cache[routerPath];
  return { router: require(routerPath), writes };
}

test('government status endpoint refuses a direct resolved jump without verified events', async () => {
  const { router, writes } = loadRouter({ events: [] });
  const handler = routeHandler(router, 'post', '/posts/:id/status');
  const req = mockReq({
    method: 'POST',
    params: { id: 'post-1' },
    body: { govtStatus: 'resolved', govtNote: 'Done' },
    user: { id: 'officer-1', roles: ['GOVT'] },
  });
  req.govtJurisdiction = { state: 'Odisha', district: 'Khordha' };
  const res = mockRes();

  await handler(req, res);

  assert.equal(res.statusCode, 409);
  assert.match(res.body.error, /cannot move from none to resolved/i);
  assert.equal(writes.locks, 1);
  assert.equal(writes.post.length, 0);
  assert.equal(writes.notifications.length, 0);
  assert.equal(writes.audits.length, 0);
});

test('government acknowledgement requires delivery and acknowledgement events, then audits atomically', async () => {
  const { router, writes } = loadRouter({
    events: [{ eventType: 'delivery_recorded' }, { eventType: 'acknowledged' }],
  });
  const handler = routeHandler(router, 'post', '/posts/:id/status');
  const req = mockReq({
    method: 'POST',
    params: { id: 'post-1' },
    body: { govtStatus: 'acknowledged', govtNote: 'Received' },
    user: { id: 'officer-1', roles: ['GOVT'] },
  });
  req.govtJurisdiction = { state: 'Odisha', district: 'Khordha' };
  const res = mockRes();

  await handler(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.govtStatus, 'acknowledged');
  assert.equal(writes.locks, 1);
  assert.equal(writes.post.length, 1);
  assert.equal(writes.notifications.length, 1);
  assert.deepEqual(writes.notifications[0].recipients.sort(), ['reporter-1', 'voter-1']);
  assert.equal(writes.audits.length, 1);
});

test('independent verification updates case summary, notifies reporter and audits in one transaction', async () => {
  const { router, writes } = loadRouter({
    post: { govtStatus: 'pending_verification' },
    events: [{ eventType: 'resolution_reported', actorId: 'officer-1', uploadId: 'private-evidence-1' }],
  });
  const handler = routeHandler(router, 'post', '/posts/:id/events/verify-resolution');
  const req = mockReq({
    method: 'POST',
    params: { id: 'post-1' },
    body: { note: 'Verified against the submitted evidence' },
    user: { id: 'moderator-1', roles: ['MODERATOR'] },
  });
  const res = mockRes();

  await handler(req, res);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.eventType, 'verified_resolved');
  assert.equal(writes.locks, 1);
  assert.equal(writes.events.length, 1);
  assert.equal(writes.post[0].govtStatus, 'resolved');
  assert.deepEqual(writes.notifications[0].recipients.sort(), ['reporter-1', 'voter-1']);
  assert.equal(writes.audits[0].action, 'govt_resolution_verified');
});

test('government resolution cannot be independently verified by the reporting officer', async () => {
  const { router, writes } = loadRouter({
    post: { govtStatus: 'pending_verification' },
    events: [{ eventType: 'resolution_reported', actorId: 'moderator-1', uploadId: 'private-evidence-1' }],
  });
  const handler = routeHandler(router, 'post', '/posts/:id/events/verify-resolution');
  const req = mockReq({
    method: 'POST',
    params: { id: 'post-1' },
    body: { note: 'Self-review attempt' },
    user: { id: 'moderator-1', roles: ['MODERATOR'] },
  });
  const res = mockRes();

  await handler(req, res);

  assert.equal(res.statusCode, 403);
  assert.equal(writes.events.length, 0);
  assert.equal(writes.post.length, 0);
  assert.equal(writes.notifications.length, 0);
  assert.equal(writes.audits.length, 0);
});

test('private evidence metadata is returned only in jurisdiction and every read is audited', async () => {
  const evidencePost = {
    id: 'post-private-1', state: 'Odisha', district: 'Khordha',
    evidenceMetadata: [{ latitude: 20.2961, longitude: 85.8245, gpsAddress: 'Bhubaneswar', capturedAt: '2026-12-21T10:00:00.000Z' }],
    incidentAddress: 'Near Unit 4', locationSource: 'map_selected'
  };
  const { router, writes } = loadRouter({ evidencePost, inJurisdiction: true });
  const handler = routeHandler(router, 'get', '/posts/:id/evidence-metadata');
  const req = mockReq({ params: { id: evidencePost.id }, user: { id: 'officer-1', roles: ['GOVT'] } });
  req.govtJurisdiction = { state: 'Odisha', district: 'Khordha' };
  const res = mockRes();
  await handler(req, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.evidenceMetadata, evidencePost.evidenceMetadata);
  assert.equal(res.body.incidentAddress, 'Near Unit 4');
  assert.equal(res.body.locationSource, 'map_selected');
  assert.equal(writes.audits.length, 1);
  assert.equal(writes.audits[0].action, 'view_private_evidence_metadata');
  assert.deepEqual(writes.audits[0].after, { captureCount: 1 });
});

test('private evidence metadata denies out-of-jurisdiction access without audit or disclosure', async () => {
  const { router, writes } = loadRouter({
    evidencePost: { id: 'post-private-2', state: 'Maharashtra', district: 'Pune', evidenceMetadata: [{ latitude: 18.52, longitude: 73.85 }], incidentAddress: 'private', locationSource: 'gps_captured' },
    inJurisdiction: false
  });
  const handler = routeHandler(router, 'get', '/posts/:id/evidence-metadata');
  const req = mockReq({ params: { id: 'post-private-2' }, user: { id: 'officer-1', roles: ['GOVT'] } });
  req.govtJurisdiction = { state: 'Odisha', district: 'Khordha' };
  const res = mockRes();
  await handler(req, res);
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.evidenceMetadata, undefined);
  assert.equal(writes.audits.length, 0);
});

test('private evidence metadata returns not found for missing or inactive reports', async () => {
  const { router, writes } = loadRouter({ evidencePost: null });
  const handler = routeHandler(router, 'get', '/posts/:id/evidence-metadata');
  const req = mockReq({ params: { id: 'missing' }, user: { id: 'officer-1', roles: ['GOVT'] } });
  req.govtJurisdiction = { state: 'Odisha', district: 'Khordha' };
  const res = mockRes();
  await handler(req, res);
  assert.equal(res.statusCode, 404);
  assert.equal(writes.audits.length, 0);
});

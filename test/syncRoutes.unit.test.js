'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { routeHandler, mockReq, mockRes, stubModule } = require('./helpers/routeHandler');
const prismaPath = require.resolve('../src/config/prisma');
const authPath = require.resolve('../src/middleware/auth');
const paginationPath = require.resolve('../src/lib/pagination');
const privacyPath = require.resolve('../src/lib/locationPrivacy');
const loggerPath = require.resolve('../src/lib/logger');
const cursorPath = require.resolve('../src/lib/syncCursor');
const routePath = require.resolve('../src/modules/sync/sync.routes');

function loadRouter() {
  const calls = {};
  const prisma = {
    post: { findMany: async (args) => { calls.posts = args; return [{ id: 'p-1', status: 'active', updatedAt: new Date('2026-12-19T10:00:00Z') }]; } },
    comment: { findMany: async (args) => { calls.comments = args; return []; } },
    notification: { findMany: async (args) => { calls.notifications = args; return []; } },
    user: { findFirst: async (args) => { calls.profile = args; return null; } },
  };
  stubModule(prismaPath, prisma);
  stubModule(authPath, { authRequired: (_req, _res, next) => next() });
  stubModule(paginationPath, { parsePagination: () => ({ ok: true, limit: 10, offset: 0 }) });
  stubModule(privacyPath, { publicPostView: (post) => ({ ...post, sanitised: true }) });
  stubModule(loggerPath, { error: () => {} });
  delete require.cache[routePath];
  return { router: require(routePath), calls };
}

test('sync endpoint returns independent resource pages and a versioned next cursor', async () => {
  const { router, calls } = loadRouter();
  const handler = routeHandler(router, 'get', '/');
  const req = mockReq({ user: { id: 'user-1' }, query: {} });
  const res = mockRes();
  await handler(req, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.version, 1);
  assert.equal(res.body.posts[0].sanitised, true);
  assert.equal(calls.posts.take, 11);
  assert.equal(calls.comments.take, 11);
  assert.equal(calls.notifications.where.userId, 'user-1');
  assert.equal(calls.profile.where.id, 'user-1');
  assert.equal(typeof res.body.cursor, 'string');
  assert.deepEqual(res.body.hasMore, { posts: false, comments: false, notifications: false, profile: false });
});

test('sync endpoint rejects malformed cursors before querying resources', async () => {
  const { router, calls } = loadRouter();
  const handler = routeHandler(router, 'get', '/');
  const req = mockReq({ user: { id: 'user-1' }, query: { cursor: 'invalid!' } });
  const res = mockRes();
  await handler(req, res);
  assert.equal(res.statusCode, 400);
  assert.equal(calls.posts, undefined);
});

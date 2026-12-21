const { test } = require('node:test');
const assert = require('node:assert/strict');
const { routeHandler, mockReq, mockRes, stubModule } = require('./helpers/routeHandler');

const prismaPath = require.resolve('../src/config/prisma');
const authPath = require.resolve('../src/middleware/auth');
const ratePath = require.resolve('../src/middleware/rateLimit');
const validatorsPath = require.resolve('../src/lib/validators');
const privacyPath = require.resolve('../src/lib/locationPrivacy');
const duplicatePath = require.resolve('../src/lib/duplicateDetection');
const loggerPath = require.resolve('../src/lib/logger');

let query;
const prisma = {
  post: {
    findMany: async (value) => {
      query = value;
      return [{ id: 'post-followed', status: 'active', isAnonymous: true }];
    },
  },
  postVote: {
    groupBy: async () => [],
  },
};

stubModule(prismaPath, prisma);
stubModule(authPath, { authRequired: (_req, _res, next) => next(), requireKycVerified: (_req, _res, next) => next(), optionalAuth: (_req, _res, next) => next() });
stubModule(ratePath, { postWriteLimiter: (_req, _res, next) => next(), sensitiveLimiter: (_req, _res, next) => next() });
stubModule(validatorsPath, { boundedText: () => null, matchesIfPresent: () => null, LIMITS: {} });
stubModule(privacyPath, { publicPostView: (post) => ({ id: post.id, isAnonymous: post.isAnonymous }), ownerPostView: (post) => post });
stubModule(duplicatePath, { rankDuplicateCandidates: () => [] });
stubModule(loggerPath, { error() {}, warn() {}, info() {} });

const router = require('../src/modules/posts/post.routes');
const handler = routeHandler(router, 'get', '/following');
const profileHandler = routeHandler(router, 'get', '/user/:userId');

test('following feed queries only active posts from followed accounts and uses pagination', async () => {
  query = null;
  const req = mockReq({ user: { id: 'viewer-1' }, query: { limit: '10', offset: '20' } });
  const res = mockRes();
  await handler(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.length, 1);
  assert.equal(res.body[0].id, 'post-followed');
  assert.equal(res.body[0].isAnonymous, true);
  assert.equal(res.body[0].myVote, null);
  assert.deepEqual(query.where, {
    status: 'active',
    user: { followers: { some: { followerId: 'viewer-1' } } },
  });
  assert.equal(query.take, 10);
  assert.equal(query.skip, 20);
  assert.equal(query.orderBy.createdAt, 'desc');
});

test('following feed rejects malformed pagination before querying posts', async () => {
  query = null;
  const req = mockReq({ user: { id: 'viewer-1' }, query: { limit: '-1' } });
  const res = mockRes();
  await handler(req, res);
  assert.equal(res.statusCode, 400);
  assert.equal(query, null);
});


test('profile reports enforce private-profile visibility before querying posts', async () => {
  prisma.user = { findUnique: async () => ({ id: 'owner-1', profileVisibility: 'private' }) };
  prisma.block = { findFirst: async () => null };
  query = null;
  const req = mockReq({ params: { userId: 'owner-1' }, user: { id: 'viewer-1', role: 'user' } });
  const res = mockRes();
  await profileHandler(req, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, []);
  assert.equal(query, null);
});

test('profile reports return only the selected account active reports', async () => {
  prisma.user = { findUnique: async () => ({ id: 'owner-1', profileVisibility: 'public' }) };
  prisma.block = { findFirst: async () => null };
  prisma.post.findMany = async (value) => {
    query = value;
    return [{ id: 'profile-post', isAnonymous: true }];
  };
  query = null;
  const req = mockReq({ params: { userId: 'owner-1' }, user: { id: 'viewer-1' }, query: { limit: '5' } });
  const res = mockRes();
  await profileHandler(req, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.length, 1);
  assert.equal(res.body[0].id, 'profile-post');
  assert.equal(res.body[0].isAnonymous, true);
  assert.equal(res.body[0].myVote, null);
  assert.deepEqual(query.where, { status: 'active', userId: 'owner-1', isAnonymous: false });
  assert.equal(query.take, 5);
});

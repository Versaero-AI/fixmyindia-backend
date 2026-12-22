const { test } = require('node:test');
const assert = require('node:assert/strict');
const { routeHandler, mockReq, mockRes, stubModule } = require('./helpers/routeHandler');
const prismaPath = require.resolve('../src/config/prisma');
const authPath = require.resolve('../src/middleware/auth');
const ratePath = require.resolve('../src/middleware/rateLimit');
const validatorsPath = require.resolve('../src/lib/validators');
const loggerPath = require.resolve('../src/lib/logger');
let orgQuery;
const prisma = {
  organization: {
    findFirst: async q => { orgQuery = q; return { id: 'org-1', slug: 'civic-group', name: 'Civic Group', verificationStatus: 'verified', contactEmail: 'private@example.org', verificationNote: 'private', _count: { followers: 4, socialPosts: 3, initiatives: 2 } }; },
  },
  organizationFollow: { findUnique: async () => null, upsert: async () => ({ id: 'follow-1' }), deleteMany: async () => ({ count: 1 }) },
  organizationPost: { findMany: async () => [], create: async q => ({ id: 'post-1', ...q.data }) },
  upload: { findMany: async q => q.where.storageName.in.map(storageName => ({ storageName })) },
  organizationMember: { findFirst: async () => ({ role: 'owner' }), findMany: async () => [], upsert: async q => q.create, delete: async () => ({ id: 'member-1' }) },
  user: { findFirst: async () => ({ id: 'member-2' }) },
};
const pass = (_req, _res, next) => next();
stubModule(prismaPath, prisma);
stubModule(authPath, { authRequired: pass, requireKycVerified: pass, optionalAuth: pass });
stubModule(ratePath, { postWriteLimiter: pass });
stubModule(validatorsPath, { boundedText: (value, options) => typeof value !== 'string' || value.trim().length < (options.min || 0) || value.length > options.max ? 'invalid content' : null });
stubModule(loggerPath, { error() {} });
const router = require('../src/modules/organizations/organization.routes');
const profile = routeHandler(router, 'get', '/organizations/:slug');
const createPost = routeHandler(router, 'post', '/organizations/:id/posts');

test('public organisation profile only queries verified organisations and excludes private contact/review fields', async () => {
  orgQuery = null;
  const res = mockRes();
  await profile(mockReq({ params: { slug: 'civic-group' } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(orgQuery.where.verificationStatus, 'verified');
  assert.equal(res.body.followerCount, 4);
  assert.equal(res.body.postCount, 3);
  assert.equal(Object.hasOwn(res.body, 'contactEmail'), false);
  assert.equal(Object.hasOwn(res.body, 'verificationNote'), false);
});

test('organisation social post creation requires verified organisation management and public media', async () => {
  const res = mockRes();
  await createPost(mockReq({ params: { id: 'org-1' }, user: { id: 'owner-1' }, body: { content: 'Community update', media: ['/files/photo.jpg'] } }), res);
  assert.equal(res.statusCode, 201);
  assert.deepEqual(res.body.media, ['/files/photo.jpg']);
  assert.equal(res.body.createdById, 'owner-1');
});

test('organisation social post rejects non-public file paths before creating a post', async () => {
  prisma.upload.findMany = async () => [];
  let created = false;
  prisma.organizationPost.create = async () => { created = true; return {}; };
  const res = mockRes();
  await createPost(mockReq({ params: { id: 'org-1' }, user: { id: 'owner-1' }, body: { content: 'Update', media: ['/files/private.jpg'] } }), res);
  assert.equal(res.statusCode, 400);
  assert.equal(created, false);
});

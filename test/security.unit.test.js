// test/security.unit.test.js — Phase 1 security regression UNIT tests.
// No database required: prisma is replaced in the require cache BEFORE
// src/middleware/auth is loaded, so auth middleware runs against a stub.
//
// Covers: item 5 (jurisdiction rules), item 6 (suspended blocking),
// item 7 (upload content validation), item 8 (keyed doc HMAC).
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const Module = require('module');
const jwt = require('jsonwebtoken');

const JWT_SECRET = 'unit-test-secret-at-least-32-characters!!';
process.env.JWT_SECRET = JWT_SECRET;
delete process.env.KYC_DOC_HMAC_KEY;

// ---------------------------------------------------------------------------
// Inject a prisma stub into the require cache before auth.js loads it.
// ---------------------------------------------------------------------------
const prismaPath = require.resolve('../src/config/prisma');
const prismaStub = {
  _user: null,
  user: {
    findUnique: async () => prismaStub._user
  }
};
const stubModule = new Module(prismaPath, null);
stubModule.filename = prismaPath;
stubModule.loaded = true;
stubModule.exports = prismaStub;
require.cache[prismaPath] = stubModule;

const { authRequired, authAllowDisabled, optionalAuth } = require('../src/middleware/auth');
const { resolveGovtScope, isPostInJurisdiction, cleanPlace, normalizePlace } = require('../src/lib/jurisdiction');
const { validateUpload, sniffMime, isAllowedMime } = require('../src/lib/fileType');
const { hashDoc, legacyHashDoc, legacyHashCandidates, docHashLookupCandidates, normalizeDocNumber, validateDocNumber, isCurrentHash } = require('../src/lib/docHash');
const { assertSafeTestDatabase, prepareIntegrationDatabase } = require('./helpers/testDbGuard');

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
async function runMiddleware(mw, { token = null } = {}) {
  const req = { headers: {} };
  if (token) req.headers.authorization = `Bearer ${token}`;
  let status = null;
  let body = null;
  let nextCalled = false;
  const res = {
    status(code) { status = code; return this; },
    json(obj) { body = obj; return this; }
  };
  await mw(req, res, () => { nextCalled = true; });
  return { nextCalled, status, body, req };
}

function setUser(overrides) {
  prismaStub._user = {
    id: 'u1',
    phone: '+919000000001',
    role: 'user',
    status: 'active',
    ...overrides
  };
}

function tokenFor(id) {
  return jwt.sign({ id, phone: '+919000000001', roles: ['USER'] }, JWT_SECRET, { expiresIn: '1h' });
}

// ---------------------------------------------------------------------------
// Item 6 — suspended users blocked by normal auth middleware
// ---------------------------------------------------------------------------
describe('authRequired blocks suspended users', () => {
  test('suspended account gets 403 and never reaches next()', async () => {
    setUser({ status: 'suspended' });
    const r = await runMiddleware(authRequired, { token: tokenFor('u1') });
    assert.equal(r.nextCalled, false);
    assert.equal(r.status, 403);
    assert.equal(r.body.error, 'Account suspended');
  });

  test('banned account still gets 403 (existing behavior preserved)', async () => {
    setUser({ status: 'banned' });
    const r = await runMiddleware(authRequired, { token: tokenFor('u1') });
    assert.equal(r.nextCalled, false);
    assert.equal(r.status, 403);
    assert.equal(r.body.error, 'Account permanently blocked');
  });

  test('disabled account still gets 403 (existing behavior preserved)', async () => {
    setUser({ status: 'disabled' });
    const r = await runMiddleware(authRequired, { token: tokenFor('u1') });
    assert.equal(r.nextCalled, false);
    assert.equal(r.status, 403);
    assert.equal(r.body.error, 'Account temporarily disabled');
  });

  test('active account passes with roles built from the DB role', async () => {
    setUser({ status: 'active' });
    const r = await runMiddleware(authRequired, { token: tokenFor('u1') });
    assert.equal(r.nextCalled, true);
    assert.equal(r.req.user.id, 'u1');
    assert.deepEqual(r.req.user.roles, ['USER']);
  });

  test('missing token still gets 401', async () => {
    setUser({ status: 'active' });
    const r = await runMiddleware(authRequired);
    assert.equal(r.nextCalled, false);
    assert.equal(r.status, 401);
  });
});

describe('authAllowDisabled (enable flow) blocks suspended users', () => {
  test('suspended account gets 403 here too', async () => {
    setUser({ status: 'suspended' });
    const r = await runMiddleware(authAllowDisabled, { token: tokenFor('u1') });
    assert.equal(r.nextCalled, false);
    assert.equal(r.status, 403);
    assert.equal(r.body.error, 'Account suspended');
  });

  test('disabled account still passes (enable flow preserved)', async () => {
    setUser({ status: 'disabled' });
    const r = await runMiddleware(authAllowDisabled, { token: tokenFor('u1') });
    assert.equal(r.nextCalled, true);
    assert.equal(r.req.user.id, 'u1');
  });

  test('banned account still blocked', async () => {
    setUser({ status: 'banned' });
    const r = await runMiddleware(authAllowDisabled, { token: tokenFor('u1') });
    assert.equal(r.nextCalled, false);
    assert.equal(r.status, 403);
  });
});

describe('optionalAuth (used by post/profile reads)', () => {
  test('no token → continues anonymously with req.user = null', async () => {
    setUser({ status: 'active' });
    const r = await runMiddleware(optionalAuth);
    assert.equal(r.nextCalled, true);
    assert.equal(r.req.user, null);
  });

  test('invalid token → treated as anonymous, request not rejected', async () => {
    setUser({ status: 'active' });
    const r = await runMiddleware(optionalAuth, { token: 'not-a-jwt' });
    assert.equal(r.nextCalled, true);
    assert.equal(r.req.user, null);
    assert.equal(r.status, null); // no response sent
  });

  test('valid token + active user → req.user populated', async () => {
    setUser({ status: 'active' });
    const r = await runMiddleware(optionalAuth, { token: tokenFor('u1') });
    assert.equal(r.nextCalled, true);
    assert.equal(r.req.user.id, 'u1');
  });

  test('valid token + suspended user → treated as anonymous (never grants)', async () => {
    setUser({ status: 'suspended' });
    const r = await runMiddleware(optionalAuth, { token: tokenFor('u1') });
    assert.equal(r.nextCalled, true);
    assert.equal(r.req.user, null);
  });
});

// ---------------------------------------------------------------------------
// Item 5 — government jurisdiction resolution
// ---------------------------------------------------------------------------
describe('resolveGovtScope', () => {
  const assigned = { state: 'Odisha', district: 'Bhubaneswar' };

  test('admin is unrestricted and client params are honored as-is', () => {
    const r = resolveGovtScope({ isAdmin: true, jurisdiction: null, query: { state: 'Maharashtra' } });
    assert.equal(r.ok, true);
    assert.deepEqual(r.filters, { state: 'Maharashtra', district: null });
  });

  test('admin with no params → no filters at all', () => {
    const r = resolveGovtScope({ isAdmin: true, jurisdiction: null, query: {} });
    assert.equal(r.ok, true);
    assert.deepEqual(r.filters, { state: null, district: null });
  });

  test('govt user with NO assignment fails closed with 403', () => {
    const r = resolveGovtScope({ isAdmin: false, jurisdiction: { state: null, district: null }, query: {} });
    assert.equal(r.ok, false);
    assert.equal(r.status, 403);
  });

  test('govt user with no query params is still scoped to the assignment', () => {
    const r = resolveGovtScope({ isAdmin: false, jurisdiction: assigned, query: {} });
    assert.equal(r.ok, true);
    assert.deepEqual(r.filters, { state: 'Odisha', district: 'Bhubaneswar' });
  });

  test('requested state inside the assignment is accepted', () => {
    const r = resolveGovtScope({ isAdmin: false, jurisdiction: assigned, query: { state: 'Odisha' } });
    assert.equal(r.ok, true);
    assert.equal(r.filters.state, 'Odisha');
  });

  test('requested state OUTSIDE the assignment is rejected 403', () => {
    const r = resolveGovtScope({ isAdmin: false, jurisdiction: assigned, query: { state: 'Maharashtra' } });
    assert.equal(r.ok, false);
    assert.equal(r.status, 403);
  });

  test('requested district OUTSIDE the assignment is rejected 403', () => {
    const r = resolveGovtScope({ isAdmin: false, jurisdiction: assigned, query: { district: 'Cuttack' } });
    assert.equal(r.ok, false);
    assert.equal(r.status, 403);
  });

  test('requested district equal to the assignment is accepted', () => {
    const r = resolveGovtScope({ isAdmin: false, jurisdiction: assigned, query: { district: 'Bhubaneswar' } });
    assert.equal(r.ok, true);
    assert.equal(r.filters.district, 'Bhubaneswar');
  });

  test('state-wide govt user may narrow to a district inside their state', () => {
    const r = resolveGovtScope({
      isAdmin: false,
      jurisdiction: { state: 'Odisha', district: null },
      query: { district: 'Cuttack' }
    });
    assert.equal(r.ok, true);
    assert.deepEqual(r.filters, { state: 'Odisha', district: 'Cuttack' });
  });

  test('state-wide govt user still cannot request another state', () => {
    const r = resolveGovtScope({
      isAdmin: false,
      jurisdiction: { state: 'Odisha', district: null },
      query: { state: 'Maharashtra' }
    });
    assert.equal(r.ok, false);
    assert.equal(r.status, 403);
  });

  test('whitespace in assignment/query is trimmed before comparison', () => {
    const r = resolveGovtScope({
      isAdmin: false,
      jurisdiction: { state: ' Odisha ', district: ' Bhubaneswar ' },
      query: { state: 'Odisha' }
    });
    assert.equal(r.ok, true);
    assert.deepEqual(r.filters, { state: 'Odisha', district: 'Bhubaneswar' });
  });
});

describe('isPostInJurisdiction', () => {
  const inPost = { state: 'Odisha', district: 'Bhubaneswar' };

  test('admin can act on any post', () => {
    assert.equal(isPostInJurisdiction({ isAdmin: true, jurisdiction: null, post: { state: 'Maharashtra', district: 'Pune' } }), true);
  });

  test('assigned govt user can act on a post inside the assignment', () => {
    assert.equal(isPostInJurisdiction({ isAdmin: false, jurisdiction: { state: 'Odisha', district: 'Bhubaneswar' }, post: inPost }), true);
  });

  test('assigned govt user cannot act on another district', () => {
    assert.equal(
      isPostInJurisdiction({
        isAdmin: false,
        jurisdiction: { state: 'Odisha', district: 'Bhubaneswar' },
        post: { state: 'Odisha', district: 'Cuttack' }
      }),
      false
    );
  });

  test('assigned govt user cannot act on another state', () => {
    assert.equal(
      isPostInJurisdiction({
        isAdmin: false,
        jurisdiction: { state: 'Odisha', district: 'Bhubaneswar' },
        post: { state: 'Maharashtra', district: 'Bhubaneswar' }
      }),
      false
    );
  });

  test('state-wide govt user can act on any district of their state', () => {
    assert.equal(
      isPostInJurisdiction({
        isAdmin: false,
        jurisdiction: { state: 'Odisha', district: null },
        post: { state: 'Odisha', district: 'Cuttack' }
      }),
      true
    );
  });

  test('fails closed when no jurisdiction is assigned', () => {
    assert.equal(isPostInJurisdiction({ isAdmin: false, jurisdiction: { state: null, district: null }, post: inPost }), false);
    assert.equal(isPostInJurisdiction({ isAdmin: false, jurisdiction: null, post: inPost }), false);
  });
});

// ---------------------------------------------------------------------------
// Review 4 — jurisdiction normalization regression (assignment vs comparison)
// ---------------------------------------------------------------------------
describe('jurisdiction normalization (review 4)', () => {
  test('cleanPlace trims, collapses internal whitespace and maps empty to null', () => {
    assert.equal(cleanPlace('  Odisha  '), 'Odisha');
    assert.equal(cleanPlace('North \t Goa'), 'North Goa');
    assert.equal(cleanPlace('   '), null);
    assert.equal(cleanPlace(''), null);
    assert.equal(cleanPlace(null), null);
    assert.equal(cleanPlace(undefined), null);
  });

  test('normalizePlace additionally case-folds for comparison', () => {
    assert.equal(normalizePlace(' ODISHA '), 'odisha');
    assert.equal(normalizePlace('Odisha'), 'odisha');
    assert.equal(normalizePlace(null), null);
    assert.equal(normalizePlace('  '), null);
  });

  test('case-variant query params inside the assignment are accepted', () => {
    const byState = resolveGovtScope({
      isAdmin: false,
      jurisdiction: { state: 'Odisha', district: 'Bhubaneswar' },
      query: { state: 'ODISHA' }
    });
    assert.equal(byState.ok, true);

    const byDistrict = resolveGovtScope({
      isAdmin: false,
      jurisdiction: { state: 'Odisha', district: 'Bhubaneswar' },
      query: { district: '  bhubaneswar ' }
    });
    assert.equal(byDistrict.ok, true);
    assert.equal(byDistrict.filters.district, 'Bhubaneswar');
  });

  test('case-variant query params OUTSIDE the assignment are still 403 (boundaries preserved)', () => {
    const state = resolveGovtScope({
      isAdmin: false,
      jurisdiction: { state: 'Odisha', district: 'Bhubaneswar' },
      query: { state: 'MAHARASHTRA' }
    });
    assert.equal(state.ok, false);
    assert.equal(state.status, 403);

    const district = resolveGovtScope({
      isAdmin: false,
      jurisdiction: { state: 'Odisha', district: 'Bhubaneswar' },
      query: { district: 'CUTTACK' }
    });
    assert.equal(district.ok, false);
    assert.equal(district.status, 403);
  });

  test('assignment values with different casing still match post values case-insensitively', () => {
    assert.equal(
      isPostInJurisdiction({
        isAdmin: false,
        jurisdiction: { state: 'ODISHA', district: 'BHUBANESWAR' },
        post: { state: 'Odisha', district: 'Bhubaneswar' }
      }),
      true
    );
    assert.equal(
      isPostInJurisdiction({
        isAdmin: false,
        jurisdiction: { state: ' odisha ', district: null },
        post: { state: 'Odisha', district: 'Cuttack' }
      }),
      true,
      'state-wide user matches despite casing'
    );
  });

  test('case-insensitivity never widens the boundary (other state still blocked)', () => {
    assert.equal(
      isPostInJurisdiction({
        isAdmin: false,
        jurisdiction: { state: 'odisha', district: 'bhubaneswar' },
        post: { state: 'MAHARASHTRA', district: 'Bhubaneswar' }
      }),
      false
    );
    assert.equal(
      isPostInJurisdiction({
        isAdmin: false,
        jurisdiction: { state: 'odisha', district: 'bhubaneswar' },
        post: { state: 'Odisha', district: 'CUTTACK' }
      }),
      false
    );
  });

  test('admin query params are cleaned the same way as assignments', () => {
    const r = resolveGovtScope({ isAdmin: true, jurisdiction: null, query: { state: '  Odisha  ', district: ' ' } });
    assert.equal(r.ok, true);
    assert.deepEqual(r.filters, { state: 'Odisha', district: null });
  });
});

// ---------------------------------------------------------------------------
// Review 3 — integration test-database safety guard
// ---------------------------------------------------------------------------
describe('assertSafeTestDatabase (review 3)', () => {
  const OK_URL = 'postgresql://fixmy:fixmy@localhost:5432/fixmyindia_test';
  const opts = (over = {}) => ({
    testUrl: OK_URL,
    devUrl: 'postgresql://fixmy:fixmy@localhost:5432/fixmyindia',
    nodeEnv: 'test',
    ...over
  });

  test('accepts an explicitly configured loopback test database', () => {
    const info = assertSafeTestDatabase(opts());
    assert.equal(info.database, 'fixmyindia_test');
    assert.equal(info.host, 'localhost');
  });

  test('accepts 127.0.0.1 and ::1 loopback hosts', () => {
    assert.equal(assertSafeTestDatabase(opts({ testUrl: 'postgresql://u:p@127.0.0.1:5432/app_test' })).host, '127.0.0.1');
    assert.equal(assertSafeTestDatabase(opts({ testUrl: 'postgresql://u:p@[::1]:5432/app_test' })).host, '[::1]');
  });

  test('REFUSES when TEST_DATABASE_URL is not set (never a silent pass)', () => {
    assert.throws(() => assertSafeTestDatabase(opts({ testUrl: undefined })), /TEST_DATABASE_URL is not set/);
    assert.throws(() => assertSafeTestDatabase(opts({ testUrl: '   ' })), /TEST_DATABASE_URL is not set/);
  });

  test('REFUSES NODE_ENV=production outright', () => {
    assert.throws(() => assertSafeTestDatabase(opts({ nodeEnv: 'production' })), /NODE_ENV=production/);
    assert.throws(() => assertSafeTestDatabase(opts({ nodeEnv: 'Production' })), /NODE_ENV=production/);
  });

  test('REFUSES unrecognized database names (no "test" marker)', () => {
    assert.throws(
      () => assertSafeTestDatabase(opts({ testUrl: 'postgresql://u:p@localhost:5432/fixmyindia' })),
      /unrecognized database "fixmyindia"/
    );
    assert.throws(
      () => assertSafeTestDatabase(opts({ testUrl: 'postgresql://u:p@localhost:5432/production' })),
      /unrecognized database/
    );
  });

  test('REFUSES non-loopback hosts (remote/production databases)', () => {
    assert.throws(
      () => assertSafeTestDatabase(opts({ testUrl: 'postgresql://u:p@db.example.com:5432/app_test' })),
      /non-loopback database host "db.example.com"/
    );
    assert.throws(
      () => assertSafeTestDatabase(opts({ testUrl: 'postgresql://u:p@10.0.0.5:5432/app_test' })),
      /non-loopback database host/
    );
  });

  test('REFUSES non-postgres protocols', () => {
    assert.throws(
      () => assertSafeTestDatabase(opts({ testUrl: 'mysql://u:p@localhost:5432/app_test' })),
      /only postgresql:\/\//);
    assert.throws(
      () => assertSafeTestDatabase(opts({ testUrl: 'file:./app_test.db' })),
      /only postgresql:\/\//);
  });

  test('REFUSES when TEST_DATABASE_URL equals DATABASE_URL', () => {
    assert.throws(
      () => assertSafeTestDatabase(opts({ testUrl: OK_URL, devUrl: OK_URL })),
      /must differ from DATABASE_URL/
    );
    // Trailing-slash variants are still the same database.
    assert.throws(
      () => assertSafeTestDatabase(opts({ testUrl: OK_URL + '/', devUrl: OK_URL })),
      /must differ from DATABASE_URL/
    );
  });

  test('REFUSES URLs that are invalid or name no database', () => {
    assert.throws(() => assertSafeTestDatabase(opts({ testUrl: 'not a url' })), /not a valid URL/);
    assert.throws(
      () => assertSafeTestDatabase(opts({ testUrl: 'postgresql://localhost:5432/' })),
      /does not name a database/
    );
  });

  test('REFUSES production-looking database names', () => {
    for (const name of ['fixmyindia_prod', 'fixmyindia_production', 'prod', 'production', 'myapp_live']) {
      assert.throws(
        () => assertSafeTestDatabase(opts({ testUrl: `postgresql://u:p@localhost:5432/${name}` })),
        /unrecognized database/,
        `"${name}" must be refused`
      );
    }
  });
});

// ---------------------------------------------------------------------------
// Review 3 — run-vs-skip contract (violations throw; only an unreachable
// correctly-configured test database may skip)
// ---------------------------------------------------------------------------
describe('prepareIntegrationDatabase (review 3)', () => {
  const OK_URL = 'postgresql://fixmy:fixmy@localhost:5432/fixmyindia_test';
  const base = (over = {}) => ({
    testUrl: OK_URL,
    devUrl: 'postgresql://fixmy:fixmy@localhost:5432/fixmyindia',
    nodeEnv: 'test',
    reachable: true,
    ...over
  });

  test('missing TEST_DATABASE_URL is a HARD FAILURE, never a skip', () => {
    assert.throws(
      () => prepareIntegrationDatabase(base({ testUrl: undefined, reachable: false })),
      /TEST_DATABASE_URL is not set/
    );
    assert.throws(
      () => prepareIntegrationDatabase(base({ testUrl: '   ', reachable: false })),
      /TEST_DATABASE_URL is not set/
    );
  });

  test('an unsafe target is a HARD FAILURE even when PostgreSQL is unreachable (never downgraded to a skip)', () => {
    assert.throws(
      () => prepareIntegrationDatabase(base({ testUrl: 'postgresql://u:p@localhost:5432/fixmyindia', reachable: false })),
      /unrecognized database/
    );
    assert.throws(
      () => prepareIntegrationDatabase(base({ nodeEnv: 'production', reachable: false })),
      /NODE_ENV=production/
    );
    assert.throws(
      () => prepareIntegrationDatabase(base({ testUrl: 'postgresql://u:p@db.example.com:5432/app_test', reachable: false })),
      /non-loopback/
    );
    assert.throws(
      () => prepareIntegrationDatabase(base({ testUrl: OK_URL, devUrl: OK_URL, reachable: false })),
      /must differ from DATABASE_URL/
    );
  });

  test('valid dedicated test database + reachable PostgreSQL → run', () => {
    const plan = prepareIntegrationDatabase(base());
    assert.equal(plan.run, true);
    assert.equal(plan.skipReason, false);
    assert.equal(plan.info.database, 'fixmyindia_test');
    assert.equal(plan.info.host, 'localhost');
  });

  test('valid configuration + unreachable PostgreSQL → SKIP with a clear reason (the only skip)', () => {
    const plan = prepareIntegrationDatabase(base({ reachable: false }));
    assert.equal(plan.run, false, 'must not execute');
    assert.ok(plan.skipReason, 'skip must carry an explicit reason');
    assert.ok(plan.skipReason.includes('SKIPPED'));
    assert.ok(plan.skipReason.includes('fixmyindia_test'), 'reason names the database');
    assert.ok(plan.skipReason.includes('never executed'), 'reason states nothing ran');
    assert.ok(plan.skipReason.includes('migrate deploy'), 'reason explains how to fix');
  });
});

// ---------------------------------------------------------------------------
// Item 7 — upload content validation (magic bytes + declared type + ext)
// ---------------------------------------------------------------------------
const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('0123456789abcdef')
]);
const JPEG_BYTES = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('0123456789abcdef')]);
const GIF_BYTES = Buffer.concat([Buffer.from('GIF89a'), Buffer.from('0123456789abcdef')]);
const WEBP_BYTES = Buffer.concat([
  Buffer.from('RIFF'),
  Buffer.from([0x10, 0, 0, 0]),
  Buffer.from('WEBP'),
  Buffer.from([0x10, 0, 0, 0])
]);
const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj\n');
const TEXT_BYTES = Buffer.from('hello world, this is definitely not an image file');

describe('sniffMime (magic bytes)', () => {
  test('detects PNG / JPEG / GIF / WEBP / PDF signatures', () => {
    assert.equal(sniffMime(PNG_BYTES), 'image/png');
    assert.equal(sniffMime(JPEG_BYTES), 'image/jpeg');
    assert.equal(sniffMime(GIF_BYTES), 'image/gif');
    assert.equal(sniffMime(WEBP_BYTES), 'image/webp');
    assert.equal(sniffMime(PDF_BYTES), 'application/pdf');
  });

  test('returns null for unrecognized content', () => {
    assert.equal(sniffMime(TEXT_BYTES), null);
    assert.equal(sniffMime(Buffer.alloc(4)), null);
  });
});

describe('validateUpload (item 7)', () => {
  test('accepts a real PNG declared as image/png with matching extension', () => {
    const r = validateUpload({ mimetype: 'image/png', originalname: 'photo.png', buffer: PNG_BYTES });
    assert.equal(r.ok, true);
    assert.equal(r.mime, 'image/png');
    assert.equal(r.ext, '.png');
  });

  test('accepts a real JPEG declared as image/jpeg', () => {
    const r = validateUpload({ mimetype: 'image/jpeg', originalname: 'photo.jpg', buffer: JPEG_BYTES });
    assert.equal(r.ok, true);
    assert.equal(r.mime, 'image/jpeg');
  });

  test('accepts mobile octet-stream only when bytes and extension prove it is an image', () => {
    assert.equal(isAllowedMime('application/octet-stream'), true);
    const r = validateUpload({ mimetype: 'application/octet-stream', originalname: 'report.jpg', buffer: JPEG_BYTES });
    assert.equal(r.ok, true);
    assert.equal(r.mime, 'image/jpeg');
    assert.equal(r.ext, '.jpg');
  });

  test('rejects octet-stream non-images and image extension mismatches', () => {
    assert.equal(validateUpload({ mimetype: 'application/octet-stream', originalname: 'report.pdf', buffer: PDF_BYTES }).reason, 'generic_binary_must_be_image');
    assert.equal(validateUpload({ mimetype: 'application/octet-stream', originalname: 'report.png', buffer: JPEG_BYTES }).reason, 'extension_mismatch');
    assert.equal(validateUpload({ mimetype: 'application/octet-stream', originalname: 'report.jpg', buffer: TEXT_BYTES }).reason, 'unrecognized_content');
  });

  test('accepts a real PDF declared as application/pdf', () => {
    const r = validateUpload({ mimetype: 'application/pdf', originalname: 'doc.pdf', buffer: PDF_BYTES });
    assert.equal(r.ok, true);
    assert.equal(r.mime, 'application/pdf');
  });

  test('accepts WEBP and GIF', () => {
    assert.equal(validateUpload({ mimetype: 'image/webp', originalname: 'a.webp', buffer: WEBP_BYTES }).ok, true);
    assert.equal(validateUpload({ mimetype: 'image/gif', originalname: 'a.gif', buffer: GIF_BYTES }).ok, true);
  });

  test('rejects MIME types not on the allow-list', () => {
    const r = validateUpload({ mimetype: 'image/svg+xml', originalname: 'a.svg', buffer: TEXT_BYTES });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'mime_not_allowed');
  });

  test('rejects when declared MIME and actual content disagree', () => {
    const r = validateUpload({ mimetype: 'image/png', originalname: 'photo.png', buffer: JPEG_BYTES });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'content_mismatch');
  });

  test('rejects when content is not a recognized format at all', () => {
    const r = validateUpload({ mimetype: 'image/png', originalname: 'photo.png', buffer: TEXT_BYTES });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'unrecognized_content');
  });

  test('rejects when the extension disagrees with the declared type', () => {
    const r = validateUpload({ mimetype: 'image/jpeg', originalname: 'photo.png', buffer: JPEG_BYTES });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'extension_mismatch');
  });

  test('accepts an extension-less file (extension is derived from content)', () => {
    const r = validateUpload({ mimetype: 'image/png', originalname: 'photo', buffer: PNG_BYTES });
    assert.equal(r.ok, true);
    assert.equal(r.ext, '.png');
  });

  test('normalizes Content-Type parameters (e.g. "; charset=binary")', () => {
    const r = validateUpload({ mimetype: 'image/png; charset=binary', originalname: 'p.png', buffer: PNG_BYTES });
    assert.equal(r.ok, true);
  });
});

// ---------------------------------------------------------------------------
// Review 1 — document-number input validation (runs before hashing/provider)
// ---------------------------------------------------------------------------
describe('validateDocNumber (review 1)', () => {
  test('accepts a valid Aadhaar with spacing/dashes and returns digits-only', () => {
    const r = validateDocNumber('aadhaar', '2345 6789-0123');
    assert.equal(r.ok, true);
    assert.equal(r.normalized, '234567890123');
    assert.equal(r.error, null);
    assert.equal(validateDocNumber('aadhaar', '234567890123').ok, true);
  });

  test('rejects too-short Aadhaar input', () => {
    const r = validateDocNumber('aadhaar', '1234 5678');
    assert.equal(r.ok, false);
    assert.ok(r.error.includes('Invalid Aadhaar number'));
    assert.equal(validateDocNumber('aadhaar', '123').ok, false);
  });

  test('rejects non-numeric Aadhaar input', () => {
    // Entirely non-numeric → nothing left after normalization.
    const r1 = validateDocNumber('aadhaar', 'abcdefgh');
    assert.equal(r1.ok, false);
    assert.equal(r1.error, 'docNumber is required');
    // Partially numeric residue → fails the 12-digit format rule.
    const r2 = validateDocNumber('aadhaar', '12ab34cd56ef7890');
    assert.equal(r2.ok, false);
    assert.ok(r2.error.includes('Invalid Aadhaar number'));
  });

  test('rejects empty and whitespace-only input for every doc type', () => {
    for (const type of ['aadhaar', 'pan', 'dl', 'voter', 'passport']) {
      for (const raw of ['', '   ', '\t\n ', null, undefined]) {
        const r = validateDocNumber(type, raw);
        assert.equal(r.ok, false, `${type}/${JSON.stringify(raw)} must be rejected`);
        assert.equal(r.error, 'docNumber is required');
      }
    }
  });

  test('enforces the full UIDAI rule: 12 digits, first digit 2-9', () => {
    assert.equal(validateDocNumber('aadhaar', '012345678901').ok, false); // leading 0
    assert.equal(validateDocNumber('aadhaar', '123456789012').ok, false); // leading 1
    assert.equal(validateDocNumber('aadhaar', '2345678901234').ok, false); // 13 digits
    assert.equal(validateDocNumber('aadhaar', '234567890123').ok, true); // valid
  });

  test('accepts other doc types per their supported formats', () => {
    assert.equal(validateDocNumber('pan', ' abcde1234f ').ok, true);
    assert.equal(validateDocNumber('pan', 'ABCDE1234F').normalized, 'ABCDE1234F');
    assert.equal(validateDocNumber('dl', 'mh12 2020 0012345').ok, true);
    assert.equal(validateDocNumber('voter', 'abc1234567').ok, true);
    assert.equal(validateDocNumber('passport', 'M1234567').ok, true);
  });

  test('rejection messages never echo the submitted identifier', () => {
    const bad = '9998887776665'; // 13 digits → invalid, distinctive value
    const r = validateDocNumber('aadhaar', bad);
    assert.equal(r.ok, false);
    assert.equal(r.error.includes(bad), false, 'error must not contain the number');
    assert.equal(r.error.includes('9998887776665'), false);
    const blank = validateDocNumber('pan', '   ');
    assert.equal(blank.ok, false);
    assert.equal(blank.error.includes('   '), false);
  });

  test('invalid inputs are rejected BEFORE hashing (cannot bypass duplicate checks)', () => {
    // The route 400s on these before hashDoc/docHashLookupCandidates run, so
    // no hash — and therefore no duplicate-check slot — is ever produced for
    // an invalid identifier.
    assert.equal(validateDocNumber('pan', '').ok, false);
    assert.equal(validateDocNumber('pan', '   ').ok, false);
    assert.equal(validateDocNumber('aadhaar', 'not-a-number').ok, false);
    // …while a messy-but-valid duplicate still normalizes to the same
    // identity the duplicate lookup matches (integration: review2 409).
    assert.equal(validateDocNumber('pan', ' abcde 1234f ').normalized, 'ABCDE1234F');
  });
});

// ---------------------------------------------------------------------------
// Final correction — strict Aadhaar character gate (before normalization)
// ---------------------------------------------------------------------------
describe('strict Aadhaar character validation (final correction)', () => {
  const INVALID = 'Invalid Aadhaar number';

  test('rejects letters inserted into a valid Aadhaar number', () => {
    // Each input would previously have stripped its letters and passed the
    // 12-digit check ("2345AB67890123" → "234567890123").
    const cases = [
      '2345AB67890123', // letters inside (the reported example)
      '2345678901AB',   // letters at the end
      'AB23456789012',  // letters at the front
      '23a4567890123',  // single embedded letter
      '12345678901a'    // trailing letter
    ];
    for (const raw of cases) {
      const r = validateDocNumber('aadhaar', raw);
      assert.equal(r.ok, false, `"${raw}" must be rejected`);
      assert.ok(r.error.includes(INVALID), `"${raw}" → ${r.error}`);
      assert.equal(r.error.includes(raw), false, 'error must not echo the input');
    }
  });

  test('rejects special characters inserted into a valid Aadhaar number', () => {
    const cases = [
      '2345/6789/0123',        // slashes
      '2345.6789.0123',        // dots
      '2345_6789_0123',        // underscores
      '2345 6789 0123#',       // trailing punctuation
      '2345\t67890123',        // tab (previously stripped as non-digit)
      '2345\n67890123',        // newline
      '+234567890123',         // leading plus
      '2345,6789,0123'         // commas
    ];
    for (const raw of cases) {
      const r = validateDocNumber('aadhaar', raw);
      assert.equal(r.ok, false, `"${raw}" must be rejected`);
      assert.ok(r.error.includes(INVALID), `"${raw}" → ${r.error}`);
    }
  });

  test('only ordinary spaces and hyphens are accepted as formatting characters', () => {
    const accepted = [
      '234567890123',
      '2345 6789 0123',
      '2345-6789-0123',
      '2345 6789-0123',
      ' 234567890123 '
    ];
    for (const raw of accepted) {
      assert.equal(validateDocNumber('aadhaar', raw).ok, true, `"${raw}" must be accepted`);
    }

    // Anything else — including Unicode whitespace and stray punctuation —
    // is not a permitted formatting character.
    const rejected = [
      '234567890123\n',
      '234567890123\u00a0', // non-breaking space (not an ordinary space)
      '234567890123,',
      '234567890123/'
    ];
    for (const raw of rejected) {
      assert.equal(validateDocNumber('aadhaar', raw).ok, false, `"${raw}" must be rejected`);
    }
  });

  test('valid formatted Aadhaar inputs normalize to the same digits-only value', () => {
    const forms = ['234567890123', '2345 6789 0123', '2345-6789-0123', '2345 6789-0123'];
    for (const f of forms) {
      assert.equal(normalizeDocNumber('aadhaar', f), '234567890123');
      assert.equal(validateDocNumber('aadhaar', f).normalized, '234567890123');
      assert.equal(hashDoc('aadhaar', f), hashDoc('aadhaar', '234567890123'));
    }
  });

  test('normalization never silently collapses malformed input into a valid identity', () => {
    // The old /\D/ strip turned these into "234567890123"; now the stray
    // characters survive normalization (and are rejected by validation
    // long before hashing or duplicate lookup).
    assert.equal(normalizeDocNumber('aadhaar', '2345AB67890123'), '2345AB67890123');
    assert.equal(normalizeDocNumber('aadhaar', '2345/6789/0123'), '2345/6789/0123');
    assert.notEqual(normalizeDocNumber('aadhaar', '2345AB67890123'), '234567890123');
    // …and validation refuses them, so they can never reach hashing or the
    // duplicate-document lookup through the KYC route.
    assert.equal(validateDocNumber('aadhaar', '2345AB67890123').ok, false);
    assert.equal(validateDocNumber('aadhaar', '2345/6789/0123').ok, false);
  });

  test('rejection messages never expose any part of the submitted number', () => {
    const bad = '2345AB67890123';
    const r = validateDocNumber('aadhaar', bad);
    assert.equal(r.ok, false);
    assert.equal(r.error.includes(bad), false);
    assert.equal(r.error.includes('2345AB'), false);
    assert.equal(r.error.includes('67890123'), false);
    // Constant message — identical for every malformed submission.
    assert.equal(r.error, validateDocNumber('aadhaar', '9999/0000/1111').error);
  });
});

// ---------------------------------------------------------------------------
// Item 8 — keyed HMAC document hashing + per-type normalization (review 2)
// ---------------------------------------------------------------------------
describe('doc hash (item 8)', () => {
  test('stored hash is a keyed HMAC with a distinguishable prefix', () => {
    const h = hashDoc('pan', 'ABCDE1234F');
    assert.equal(h.startsWith('hmac-sha256:'), true);
    assert.equal(isCurrentHash(h), true);
  });

  test('stored hash is NOT the plain SHA-256 of the document number', () => {
    const doc = 'ABCDE1234F';
    const plain = crypto.createHash('sha256').update(doc).digest('hex');
    assert.notEqual(hashDoc('pan', doc), plain);
    assert.notEqual(hashDoc('pan', doc), legacyHashDoc(doc));
  });

  test('hashing is deterministic for the same input and key', () => {
    assert.equal(hashDoc('pan', 'ABCDE1234F'), hashDoc('pan', 'ABCDE1234F'));
  });

  test('different document numbers produce different hashes', () => {
    assert.notEqual(hashDoc('pan', 'ABCDE1234F'), hashDoc('pan', 'ABCDE1234G'));
  });

  test('PAN hashing is case-insensitive and separator-insensitive', () => {
    assert.equal(hashDoc('pan', 'abcde1234f'), hashDoc('pan', 'ABCDE1234F'));
    assert.equal(hashDoc('pan', 'AbCdE-1234-F'), hashDoc('pan', 'ABCDE1234F'));
    assert.equal(hashDoc('pan', '  abcde 1234f  '), hashDoc('pan', 'ABCDE1234F'));
    // …but a genuinely different PAN still differs.
    assert.notEqual(hashDoc('pan', 'abcde1234g'), hashDoc('pan', 'ABCDE1234F'));
  });

  test('Aadhaar hashing uses a digits-only representation', () => {
    assert.equal(hashDoc('aadhaar', '2345 6789 0123'), hashDoc('aadhaar', '234567890123'));
    assert.equal(hashDoc('aadhaar', '2345-6789-0123'), hashDoc('aadhaar', '234567890123'));
    assert.notEqual(hashDoc('aadhaar', '234567890123'), hashDoc('aadhaar', '234567890124'));
  });

  test('DL/voter/passport hashing uppercases and strips whitespace but keeps separators', () => {
    assert.equal(hashDoc('dl', 'mh12 20200012345'), hashDoc('dl', 'MH1220200012345'));
    // Hyphens are significant for DL — preserved, not stripped.
    assert.notEqual(hashDoc('dl', 'mh12-20200012345'), hashDoc('dl', 'mh1220200012345'));
    assert.equal(hashDoc('passport', ' ab1234567 '), hashDoc('passport', 'AB1234567'));
  });

  test('normalizeDocNumber applies the per-type rules', () => {
    assert.equal(normalizeDocNumber('pan', ' abcde 1234f '), 'ABCDE1234F');
    assert.equal(normalizeDocNumber('aadhaar', '2345 6789-0123'), '234567890123');
    assert.equal(normalizeDocNumber('DL', 'mh12 2020'), 'MH122020');
    assert.equal(normalizeDocNumber(null, '  x  '), 'x');
    assert.equal(normalizeDocNumber('pan', null), '');
  });

  test('legacyHashDoc reproduces the pre-fix unsalted SHA-256 (legacy matching)', () => {
    const doc = 'ABCDE1234F';
    const legacy = legacyHashDoc(doc);
    assert.equal(legacy, crypto.createHash('sha256').update(doc).digest('hex'));
    assert.equal(isCurrentHash(legacy), false);
  });

  test('legacy candidates cover raw, normalized and lowercased legacy forms', () => {
    const cands = legacyHashCandidates('pan', ' abcde 1234f ');
    const expect = new Set([
      crypto.createHash('sha256').update('abcde 1234f').digest('hex'), // raw as typed (trimmed by the legacy scheme)
      crypto.createHash('sha256').update('ABCDE1234F').digest('hex'), // normalized
      crypto.createHash('sha256').update('abcde1234f').digest('hex') // lowercased
    ]);
    assert.deepEqual(new Set(cands), expect);
  });

  test('docHashLookupCandidates includes the current HMAC and legacy forms', () => {
    const cands = docHashLookupCandidates('pan', 'ABCDE1234F');
    assert.equal(cands.includes(hashDoc('pan', 'ABCDE1234F')), true);
    assert.equal(cands.includes(legacyHashDoc('ABCDE1234F')), true);
    assert.equal(cands.length, new Set(cands).size, 'no duplicate candidates');
  });

  test('KYC_DOC_HMAC_KEY_PREVIOUS adds a rotation candidate for the old key', () => {
    const primary = 'primary-key-at-least-32-characters-long!';
    const previous = 'previous-key-at-least-32-characters-long!';
    process.env.KYC_DOC_HMAC_KEY = primary;
    process.env.KYC_DOC_HMAC_KEY_PREVIOUS = previous;
    try {
      const cands = docHashLookupCandidates('pan', 'ABCDE1234F');
      const oldHash = 'hmac-sha256:' + crypto
        .createHmac('sha256', previous).update('ABCDE1234F').digest('hex');
      assert.equal(cands.includes(oldHash), true, 'old-key hash must be looked up during rotation');
      // New rows still hash with the CURRENT key.
      assert.equal(hashDoc('pan', 'ABCDE1234F'), cands[0]);
    } finally {
      delete process.env.KYC_DOC_HMAC_KEY;
      delete process.env.KYC_DOC_HMAC_KEY_PREVIOUS;
    }
  });

  test('a different KYC_DOC_HMAC_KEY produces different hashes (key actually used)', () => {
    const before = hashDoc('pan', 'ABCDE1234F');
    process.env.KYC_DOC_HMAC_KEY = 'another-key-at-least-32-characters-long!!';
    try {
      const after = hashDoc('pan', 'ABCDE1234F');
      assert.notEqual(before, after);
      assert.equal(after.startsWith('hmac-sha256:'), true);
    } finally {
      delete process.env.KYC_DOC_HMAC_KEY;
    }
  });

  test('falls back to a key derived from JWT_SECRET when KYC_DOC_HMAC_KEY is unset (non-production)', () => {
    delete process.env.KYC_DOC_HMAC_KEY;
    const h = hashDoc('pan', 'ABCDE1234F');
    const expected = 'hmac-sha256:' + crypto
      .createHmac('sha256', crypto.createHmac('sha256', JWT_SECRET).update('fixmyindia.kyc-doc-hash.v1').digest('base64'))
      .update('ABCDE1234F')
      .digest('hex');
    assert.equal(h, expected);
  });

  test('production never silently derives a key (review 5)', () => {
    delete process.env.KYC_DOC_HMAC_KEY;
    const savedNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      assert.throws(
        () => hashDoc('pan', 'ABCDE1234F'),
        /KYC_DOC_HMAC_KEY .* required in production/
      );
      // …even when a previous (rotation) key is present.
      process.env.KYC_DOC_HMAC_KEY_PREVIOUS = 'previous-key-at-least-32-characters-long!';
      assert.throws(() => hashDoc('pan', 'ABCDE1234F'), /required in production/);
    } finally {
      process.env.NODE_ENV = savedNodeEnv;
      delete process.env.KYC_DOC_HMAC_KEY_PREVIOUS;
    }
  });
});

describe('describeProviderError — KYC provider failures never log response bodies', () => {
  const { describeProviderError } = require('../src/lib/providerLog');

  const PII = {
    // A realistic Cashfree-ish error body that ECHOES submitted data back.
    status: 'ERROR',
    code: 'invalid_file',
    message: 'Document rejected: aadhaar 1234 5678 9012, name Ravi Kumar, pan ABCDE1234F',
    raw_ocr: { uid: '123456789012', name: 'Ravi Kumar' },
  };

  test('HTTP error logs status + safe code + correlation id, never the body', () => {
    const err = Object.assign(new Error('Request failed with status code 422'), {
      response: { status: 422, data: PII },
    });
    const rec = describeProviderError(err, { verificationId: 'kyc_user1_1700000000000' });
    const json = JSON.stringify(rec);

    assert.equal(rec.kind, 'http');
    assert.equal(rec.status, 422);
    assert.equal(rec.providerCode, 'invalid_file');
    assert.equal(rec.verificationId, 'kyc_user1_1700000000000');
    for (const secret of ['123456789012', 'Ravi Kumar', 'ABCDE1234F', 'raw_ocr', 'Document rejected']) {
      assert.ok(!json.includes(secret), `leaked provider data: ${secret} in ${json}`);
    }
  });

  test('HTTP error ignores message-like fields even without a code', () => {
    const err = Object.assign(new Error('boom'), {
      response: { status: 500, data: { message: 'PAN ABCDE1234F invalid' } },
    });
    const rec = describeProviderError(err, { verificationId: 'cid' });
    assert.equal(rec.kind, 'http');
    assert.equal(rec.providerCode, null);
    assert.ok(!JSON.stringify(rec).includes('ABCDE1234F'));
  });

  test('timeouts are logged as a distinct kind with the configured timeout', () => {
    const err = Object.assign(new Error('timeout of 15000ms exceeded'), { code: 'ECONNABORTED' });
    const rec = describeProviderError(err, { verificationId: 'cid', timeoutMs: 15000 });
    assert.equal(rec.kind, 'timeout');
    assert.equal(rec.timeoutMs, 15000);
    assert.equal(rec.verificationId, 'cid');
  });

  test('ETIMEDOUT is also recognised as a timeout', () => {
    const err = Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' });
    assert.equal(describeProviderError(err, {}).kind, 'timeout');
  });

  test('Prisma failures log identifiers only — never the message (it embeds values)', () => {
    const err = Object.assign(
      new Error('Argument `fullName`: Invalid value "Ravi Kumar". Provided `docNumber`, expected `pan ABCDE1234F`'),
      { code: 'P2003', meta: { target: ['docHash'] } }
    );
    const rec = describeProviderError(err, { verificationId: 'cid' });
    const json = JSON.stringify(rec);
    assert.equal(rec.kind, 'internal');
    assert.equal(rec.errCode, 'P2003');
    assert.equal(rec.errName, 'Error');
    assert.ok(!json.includes('Ravi Kumar'));
    assert.ok(!json.includes('ABCDE1234F'));
    assert.ok(!json.includes('Argument'), 'raw Prisma message must not be logged');
  });

  test('network failures (no response) are classified as internal with safe ids', () => {
    const err = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9999'), { code: 'ECONNREFUSED' });
    const rec = describeProviderError(err, { verificationId: 'cid' });
    assert.equal(rec.kind, 'internal');
    assert.equal(rec.errCode, 'ECONNREFUSED');
    assert.ok(!JSON.stringify(rec).includes('ECONNREFUSED 127.0.0.1'), 'host details stay out of the record');
  });

  test('never throws on missing/garbage input', () => {
    assert.equal(describeProviderError(null, {}).kind, 'unknown');
    assert.equal(describeProviderError(undefined, {}).kind, 'unknown');
    const rec = describeProviderError({ response: { status: 'weird', data: 'not-an-object' } }, {});
    assert.equal(rec.kind, 'http');
    assert.equal(rec.status, null);
    assert.equal(rec.providerCode, null);
  });
});

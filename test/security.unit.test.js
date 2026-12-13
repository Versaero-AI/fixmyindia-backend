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
const { validateUpload, sniffMime } = require('../src/lib/fileType');
const { hashDoc, legacyHashDoc, legacyHashCandidates, docHashLookupCandidates, normalizeDocNumber, isCurrentHash } = require('../src/lib/docHash');
const { assertSafeTestDatabase } = require('./helpers/testDbGuard');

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

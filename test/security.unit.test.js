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
const { resolveGovtScope, isPostInJurisdiction } = require('../src/lib/jurisdiction');
const { validateUpload, sniffMime } = require('../src/lib/fileType');
const { hashDoc, legacyHashDoc, isCurrentHash } = require('../src/lib/docHash');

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
// Item 8 — keyed HMAC document hashing
// ---------------------------------------------------------------------------
describe('doc hash (item 8)', () => {
  test('stored hash is a keyed HMAC with a distinguishable prefix', () => {
    const h = hashDoc('ABCDE1234F');
    assert.equal(h.startsWith('hmac-sha256:'), true);
    assert.equal(isCurrentHash(h), true);
  });

  test('stored hash is NOT the plain SHA-256 of the document number', () => {
    const doc = 'ABCDE1234F';
    const plain = crypto.createHash('sha256').update(doc).digest('hex');
    assert.notEqual(hashDoc(doc), plain);
    assert.notEqual(hashDoc(doc), legacyHashDoc(doc));
  });

  test('hashing is deterministic for the same input and key', () => {
    assert.equal(hashDoc('ABCDE1234F'), hashDoc('ABCDE1234F'));
  });

  test('different document numbers produce different hashes', () => {
    assert.notEqual(hashDoc('ABCDE1234F'), hashDoc('ABCDE1234G'));
  });

  test('legacyHashDoc reproduces the pre-fix unsalted SHA-256 (legacy matching)', () => {
    const doc = 'ABCDE1234F';
    const legacy = legacyHashDoc(doc);
    assert.equal(legacy, crypto.createHash('sha256').update(doc).digest('hex'));
    assert.equal(isCurrentHash(legacy), false);
  });

  test('a different KYC_DOC_HMAC_KEY produces different hashes (key actually used)', () => {
    const before = hashDoc('ABCDE1234F');
    process.env.KYC_DOC_HMAC_KEY = 'another-key-at-least-32-characters-long!!';
    try {
      const after = hashDoc('ABCDE1234F');
      assert.notEqual(before, after);
      assert.equal(after.startsWith('hmac-sha256:'), true);
    } finally {
      delete process.env.KYC_DOC_HMAC_KEY;
    }
  });

  test('falls back to a key derived from JWT_SECRET when KYC_DOC_HMAC_KEY is unset', () => {
    delete process.env.KYC_DOC_HMAC_KEY;
    const h = hashDoc('ABCDE1234F');
    const expected = 'hmac-sha256:' + crypto
      .createHmac('sha256', crypto.createHmac('sha256', JWT_SECRET).update('fixmyindia.kyc-doc-hash.v1').digest('base64'))
      .update('ABCDE1234F')
      .digest('hex');
    assert.equal(h, expected);
  });
});

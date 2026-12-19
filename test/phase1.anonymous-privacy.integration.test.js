// test/phase1.anonymous-privacy.integration.test.js — Phase 1 anonymous
// identity privacy regression tests (audit findings S-1 / S-2).
//
// Spawns the REAL API server (src/server.js) against an ISOLATED PostgreSQL
// test database and exercises the real route behaviour over HTTP:
//
//   S-1  POST /posts            must not return the author's userId / user
//                               object for an anonymous post.
//   S-2  GET /govt/posts        must not return the author's userId / user
//                               object for an anonymous post.
//   S-6  POST /govt/posts/:id/status
//                               must not return the author's userId / user
//                               object for an anonymous post, while the
//                               status update, the owner notification and
//                               jurisdiction checks keep working.
//
// Compatibility guards run in the same suite:
//   - non-anonymous posts keep `userId` on create, feed, detail, the govt
//     listing and the govt status update (no existing consumer sees a shape
//     change);
//   - public feed / post-detail masking behaviour is unchanged;
//   - government jurisdiction enforcement is not weakened;
//   - `_count`, pagination and issue fields survive on the govt listing.
//
// Database safety: identical guard to the other integration suites — an
// explicit TEST_DATABASE_URL is required, unsafe/missing targets are a HARD
// FAILURE at load, and the only skip case is an unreachable PostgreSQL. The
// spawned server is pointed at the same isolated database, and `after()`
// deletes only rows this run created.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('child_process');
const path = require('path');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
require('dotenv').config();

const { assertSafeTestDatabase, prepareIntegrationDatabase } = require('./helpers/testDbGuard');

const REPO_ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.TEST_PORT_PHASE1 || 4380);
const BASE = `http://127.0.0.1:${PORT}`;
const JWT_SECRET = process.env.JWT_SECRET;

// ---------------------------------------------------------------------------
// Safety guard (runs at load): REFUSE missing/unsafe targets outright.
// ---------------------------------------------------------------------------
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

let testDbInfo;
try {
  testDbInfo = assertSafeTestDatabase({ testUrl: TEST_DATABASE_URL });
} catch (err) {
  throw new Error(
    'Integration test safety guard refused execution — fix the configuration (see README §2.1):\n' +
    err.message
  );
}

function probeDb(testUrl) {
  const script =
    "require('dotenv').config();" +
    "const p=require('./src/config/prisma');" +
    "p.$queryRawUnsafe('SELECT 1').then(()=>process.exit(0)).catch(()=>process.exit(1));";
  const r = spawnSync(process.execPath, ['-e', script], {
    cwd: REPO_ROOT,
    timeout: 20000,
    env: { ...process.env, DATABASE_URL: testUrl }
  });
  return r.status === 0;
}

const plan = prepareIntegrationDatabase({
  testUrl: TEST_DATABASE_URL,
  reachable: probeDb(TEST_DATABASE_URL)
});

const dbOk = plan.run;
if (dbOk) {
  // Redirect every DB touch in this process (fixtures, cleanup) to the
  // isolated test database.
  process.env.DATABASE_URL = TEST_DATABASE_URL;
}

const SKIP = dbOk ? false : plan.skipReason;
const prisma = dbOk ? require('../src/config/prisma') : null;

// ---------------------------------------------------------------------------
// Process-level state
// ---------------------------------------------------------------------------
let apiProc = null;
let apiOut = '';

const created = { users: [], kycs: [], posts: [], uploads: [], reports: [] };
const U = {};

function mintToken(user) {
  return jwt.sign(
    { id: user.id, phone: user.phone, roles: [] },
    JWT_SECRET,
    { expiresIn: '1h' }
  );
}

async function api(pathname, { method = 'GET', token, body } = {}) {
  const h = {};
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined) {
    h['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(BASE + pathname, { method, headers: h, body: payload });
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, body: json };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

let phoneCounter = 0;
function nextPhone() {
  const run = String(Date.now() % 1000000000).padStart(9, '0');
  phoneCounter += 1;
  return '9' + run.slice(0, 7) + String(phoneCounter).padStart(2, '0');
}

// A PUBLIC upload row — POST /posts only accepts a public, generated upload
// path as its image (README §7.6.1), so the fixture needs a real Upload row.
async function makePublicUpload(ownerId) {
  const storageName = `phase1-anon-${crypto.randomBytes(8).toString('hex')}.jpg`;
  const row = await prisma.upload.create({
    data: {
      storageName,
      visibility: 'public',
      ownerId,
      mimeType: 'image/jpeg',
      sizeBytes: 1024
    }
  });
  created.uploads.push(row.id);
  return row;
}


async function makePrivateUpload(ownerId) {
  const storageName = `phase1-anon-private-${crypto.randomBytes(8).toString('hex')}.jpg`;
  const row = await prisma.upload.create({
    data: { storageName, visibility: 'private', ownerId, mimeType: 'image/jpeg', sizeBytes: 1024 }
  });
  created.uploads.push(row.id);
  return row;
}

async function govtEvent(postId, user, body) {
  const result = await api(`/govt/posts/${postId}/events`, {
    method: 'POST', token: mintToken(user),
    body: { authorityName: 'Bhubaneswar Municipal Corporation', ...body }
  });
  assert.equal(result.status, 201, JSON.stringify(result.body));
  return result.body;
}

async function prepareGovtAcknowledgement(postId, user) {
  const evidence = await makePrivateUpload(user.id);
  await govtEvent(postId, user, { eventType: 'delivery_recorded', channel: 'registered_post', reference: 'ANON-DELIVERY-' + postId, uploadId: evidence.id });
  await govtEvent(postId, user, { eventType: 'acknowledged', note: 'Department received the report.' });
}

async function prepareGovtAction(postId, user) {
  await govtEvent(postId, user, { eventType: 'assigned', note: 'Assigned to field team.' });
  await govtEvent(postId, user, { eventType: 'action_reported', note: 'Work performed.' });
}

async function makeUser(key, data) {
  const user = await prisma.user.create({
    data: { phone: nextPhone(), displayName: `Phase1 ${key}`, ...data }
  });
  created.users.push(user.id);
  U[key] = user;
  return user;
}

// requireKycVerified gates POST /posts, so the fixture author needs a
// verified KYC row (the KYC pipeline itself is NOT under test here).
async function makeVerifiedKyc(userId) {
  const kyc = await prisma.userKyc.create({
    data: {
      userId,
      docType: 'pan',
      docHash: crypto.createHash('sha256').update(`phase1-${userId}`).digest('hex'),
      fullName: 'Phase1 Author',
      status: 'verified'
    }
  });
  created.kycs.push(kyc.id);
  return kyc;
}

async function createFixtures() {
  await makeUser('author', { defaultAnonymous: false });
  // Reports are filed by a DIFFERENT citizen than the post author, so the
  // reporter's own id (report.reporterId, legitimately returned) can never be
  // confused with the anonymous post author's id under test.
  await makeUser('reporter', { defaultAnonymous: false });
  // Moderator for POST /moderation/reports/:id/resolve (role read from DB).
  await makeUser('mod', { role: 'moderator' });
  await makeUser('govtOdisha', {
    role: 'govt', govtState: 'Odisha', govtDistrict: 'Bhubaneswar'
  });
  await makeUser('govtKerala', { role: 'govt', govtState: 'Kerala' });
  await makeUser('govtUnassigned', { role: 'govt' });

  await makeVerifiedKyc(U.author.id);
  // POST /moderation/report is gated by requireKycVerified.
  await makeVerifiedKyc(U.reporter.id);
  U.authorUpload = await makePublicUpload(U.author.id);
}

// File a report through the REAL API (authRequired + requireKycVerified +
// reportLimiter) so the fixture itself exercises the documented entry point.
async function makeReport(targetId) {
  const r = await api('/moderation/report', {
    method: 'POST',
    token: mintToken(U.reporter),
    body: {
      targetType: 'post',
      targetId,
      reasonCode: 'spam',
      reasonText: 'phase1 moderation fixture'
    }
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  created.reports.push(r.body.id);
  return r.body;
}

// DB-04 (@@unique([reporterId, targetType, targetId])) allows ONE report per
// reporter per target ever, and an idempotent retry returns the existing —
// already resolved — row. Every test that resolves therefore needs its own
// target post. Created directly (the same fixture style as
// test/security.integration.test.js) so the per-user POST /posts write budget
// is not consumed by test plumbing.
async function makeAnonPostFixture(description) {
  const row = await prisma.post.create({
    data: {
      userId: U.author.id,
      imageUrl: `/files/${U.authorUpload.storageName}`,
      description,
      category: 'road',
      lat: 20.2961,
      lng: 85.8245,
      state: 'Odisha',
      district: 'Bhubaneswar',
      status: 'active',
      isAnonymous: true
    }
  });
  created.posts.push(row.id);
  return row;
}

// ---------------------------------------------------------------------------
// Server lifecycle
// ---------------------------------------------------------------------------
before(async () => {
  if (!dbOk) return;

  // Loud failure if the branch's migrations have not been applied.
  await prisma.user.findFirst({ select: { govtState: true, govtDistrict: true } });

  const rows = await prisma.$queryRawUnsafe('SELECT current_database() AS db');
  const currentDb = rows && rows[0] && String(rows[0].db);
  assert.equal(
    currentDb,
    testDbInfo.database,
    `integration tests must run against test database "${testDbInfo.database}", connected to "${currentDb}"`
  );

  await createFixtures();

  apiProc = spawn(process.execPath, ['src/server.js'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      DATABASE_URL: TEST_DATABASE_URL,
      PORT: String(PORT)
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  apiProc.stdout.on('data', (d) => { apiOut += d.toString(); });
  apiProc.stderr.on('data', (d) => { apiOut += d.toString(); });

  const deadline = Date.now() + 30000;
  let healthy = false;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/healthz`);
      if (r.ok) { healthy = true; break; }
    } catch { /* not up yet */ }
    await sleep(150);
  }
  if (!healthy) {
    throw new Error(`API server did not become healthy on ${BASE}\n${apiOut}`);
  }
});

after(async () => {
  if (apiProc) {
    try { apiProc.kill('SIGTERM'); } catch { /* already gone */ }
  }
  if (!dbOk) return;

  // Delete only what this run created, children before parents (FK RESTRICT).
  const del = async (model, ids) => {
    for (const id of ids) {
      await prisma[model].deleteMany({ where: { id } }).catch(() => {});
    }
  };
  // Notifications created by the govt status route for users this run made.
  await prisma.notification
    .deleteMany({ where: { userId: { in: created.users } } })
    .catch(() => {});
  // Moderation fixtures: audit rows and reports reference users by FK
  // (RESTRICT), so children go before parents. Audit rows carry a bare
  // targetId (no FK), so they are collected by target instead.
  await prisma.moderationAction
    .deleteMany({ where: { targetId: { in: created.posts } } })
    .catch(() => {});
  await del('report', created.reports);
  await del('post', created.posts);
  await del('userKyc', created.kycs);
  await del('upload', created.uploads);
  await del('user', created.users);
});

// ---------------------------------------------------------------------------
// Fixtures created THROUGH THE REAL API in the first tests
// ---------------------------------------------------------------------------
const POST_BODY = (isAnonymous) => ({
  imageUrl: `/files/${U.authorUpload.storageName}`,
  description: 'Phase 1 anonymous-privacy fixture issue',
  category: 'road',
  lat: 20.2961,
  lng: 85.8245,
  state: 'Odisha',
  district: 'Bhubaneswar',
  isAnonymous
});

// ===========================================================================
// S-1 — POST /posts must not disclose the author of an anonymous post
// ===========================================================================
test('S-1: anonymous post creation does not disclose the author id', { skip: SKIP }, async () => {
  const token = mintToken(U.author);

  const anon = await api('/posts', { method: 'POST', token, body: POST_BODY(true) });
  assert.equal(anon.status, 200, JSON.stringify(anon.body));
  created.posts.push(anon.body.id);
  U.postAnon = anon.body;

  // 1) the scalar author id is gone
  assert.equal(anon.body.userId, null, 'userId must be null for an anonymous post');

  // 2) the author id must not appear ANYWHERE in the response
  const serialized = JSON.stringify(anon.body);
  assert.equal(
    serialized.includes(U.author.id),
    false,
    'the author id must not appear anywhere in the create response'
  );

  // 3) the issue itself is intact — functionality preserved
  assert.ok(anon.body.id, 'post id still returned');
  assert.equal(anon.body.isAnonymous, true);
  assert.equal(anon.body.description, POST_BODY(true).description);
  assert.equal(anon.body.status, 'active');
  assert.equal(anon.body.state, 'Odisha');
  assert.equal(anon.body.district, 'Bhubaneswar');
  // LOC-1 (approved location policy, PHASE_1_LOCATION_PRIVACY_REPORT.md):
  // the create response no longer echoes the EXACT coordinates of an
  // anonymous post — it returns the deterministic 2-dp approximation.
  // This assertion previously required equality with the submitted values;
  // the author now retrieves the originals from GET /posts/:id as the
  // authenticated owner (see the location-privacy suite).
  assert.equal(anon.body.lat, 20.3, 'anonymous create response carries the 2-dp approximation');
  assert.equal(anon.body.lng, 85.82, 'anonymous create response carries the 2-dp approximation');
  assert.notEqual(anon.body.lat, POST_BODY(true).lat, 'the exact latitude is NOT echoed back');
  assert.notEqual(anon.body.lng, POST_BODY(true).lng, 'the exact longitude is NOT echoed back');
});

test('S-1: anonymous post creation does not disclose nested author identity', { skip: SKIP }, async () => {
  const token = mintToken(U.author);

  const anon = await api('/posts', { method: 'POST', token, body: POST_BODY(true) });
  assert.equal(anon.status, 200, JSON.stringify(anon.body));
  created.posts.push(anon.body.id);

  // No nested user object and no author display data in it
  assert.equal(anon.body.user, null, 'nested user object must be null');
  const serialized = JSON.stringify(anon.body).toLowerCase();
  for (const needle of ['displayname', 'username', 'avatarpath']) {
    assert.equal(serialized.includes(needle), false, `response must not carry ${needle}`);
  }
  assert.equal(anon.body.phone, undefined, 'no phone field');
  assert.equal(anon.body.username, undefined, 'no username field');

  // The database row itself must be unchanged — masking is response-only.
  const row = await prisma.post.findUnique({
    where: { id: anon.body.id },
    select: { userId: true, isAnonymous: true }
  });
  assert.equal(row.userId, U.author.id, 'the stored author link must survive');
  assert.equal(row.isAnonymous, true, 'the stored anonymity flag must survive');
});

// ===========================================================================
// S-2 — GET /govt/posts must not disclose the author of an anonymous post
// ===========================================================================
test('S-2: government listing does not disclose the author id of anonymous posts', { skip: SKIP }, async () => {
  const token = mintToken(U.govtOdisha);

  const r = await api('/govt/posts', { token });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(Array.isArray(r.body), 'listing shape preserved (array)');

  const anonRow = r.body.find((p) => p.id === U.postAnon.id);
  assert.ok(anonRow, 'the anonymous fixture post is visible to its jurisdiction');

  // 1) the scalar author id is gone
  assert.equal(anonRow.userId, null, 'userId must be null for an anonymous post');

  // 2) the author id must not appear anywhere in the row
  assert.equal(
    JSON.stringify(anonRow).includes(U.author.id),
    false,
    'the author id must not appear anywhere in the govt listing row'
  );

  // 3) legitimate government functionality preserved
  assert.equal(anonRow.description, POST_BODY(true).description, 'issue content preserved');
  assert.equal(anonRow.state, 'Odisha');
  assert.equal(anonRow.district, 'Bhubaneswar');
  assert.equal(anonRow.status, 'active');
  assert.ok(anonRow._count && typeof anonRow._count.comments === 'number', 'counts preserved');
  assert.ok('createdAt' in anonRow, 'ordering field preserved');
});

test('S-2: government listing does not disclose nested author identity', { skip: SKIP }, async () => {
  const token = mintToken(U.govtOdisha);

  const r = await api('/govt/posts', { token });
  assert.equal(r.status, 200);

  const anonRow = r.body.find((p) => p.id === U.postAnon.id);
  assert.ok(anonRow, 'fixture visible');

  assert.equal(anonRow.user, null, 'nested user object must be null');
  const serialized = JSON.stringify(anonRow).toLowerCase();
  for (const needle of ['displayname', 'username', 'avatarpath', 'phone']) {
    assert.equal(serialized.includes(needle), false, `govt row must not carry ${needle}`);
  }
});

test('S-2: government listing keeps author info for NON-anonymous posts (compatibility)', { skip: SKIP }, async () => {
  const token = mintToken(U.author);

  const named = await api('/posts', { method: 'POST', token, body: POST_BODY(false) });
  assert.equal(named.status, 200, JSON.stringify(named.body));
  created.posts.push(named.body.id);
  U.postNamed = named.body;

  // Non-anonymous create response keeps its author id (no shape change).
  assert.equal(named.body.userId, U.author.id);
  assert.equal(named.body.isAnonymous, false);

  const r = await api('/govt/posts', { token: mintToken(U.govtOdisha) });
  assert.equal(r.status, 200);
  const row = r.body.find((p) => p.id === named.body.id);
  assert.ok(row, 'non-anonymous fixture visible to its jurisdiction');
  assert.equal(row.userId, U.author.id, 'non-anonymous posts keep their author id');
});

// ===========================================================================
// Compatibility — non-anonymous create, public feed, detail
// ===========================================================================
test('compat: non-anonymous post creation still returns the author id', { skip: SKIP }, async () => {
  const token = mintToken(U.author);

  const r = await api('/posts', { method: 'POST', token, body: POST_BODY(false) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  created.posts.push(r.body.id);

  assert.equal(r.body.userId, U.author.id, 'author id preserved for non-anonymous posts');
  assert.equal(r.body.isAnonymous, false);
  assert.ok(r.body.id && r.body.description && r.body.category);
});

test('compat: public feed masks anonymous authors and keeps non-anonymous ones', { skip: SKIP }, async () => {
  const r = await api('/posts?state=Odisha&district=Bhubaneswar&limit=100');
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.body));

  const anonRow = r.body.find((p) => p.id === U.postAnon.id);
  assert.ok(anonRow, 'anonymous fixture appears in the public feed');
  assert.equal(anonRow.userId, null, 'feed still masks the author id');
  assert.equal(anonRow.user, null, 'feed still masks the nested author');
  assert.equal(
    JSON.stringify(anonRow).includes(U.author.id),
    false,
    'author id must not appear anywhere in the feed row'
  );

  const namedRow = r.body.find((p) => p.id === U.postNamed.id);
  assert.ok(namedRow, 'non-anonymous fixture appears in the public feed');
  assert.equal(namedRow.userId, U.author.id, 'non-anonymous feed rows unchanged');
});

test('compat: post detail masks anonymous authors — including for the author themselves', { skip: SKIP }, async () => {
  // Anonymous and authenticated reads are equally masked (the author must not
  // be able to re-identify their own post through the detail endpoint).
  const asAnon = await api(`/posts/${U.postAnon.id}`);
  assert.equal(asAnon.status, 200);
  assert.equal(asAnon.body.userId, null);
  assert.equal(asAnon.body.user, null);

  const asAuthor = await api(`/posts/${U.postAnon.id}`, { token: mintToken(U.author) });
  assert.equal(asAuthor.status, 200);
  assert.equal(asAuthor.body.userId, null, 'owner read is masked too');
  assert.equal(asAuthor.body.user, null, 'owner read carries no nested author');
  assert.equal(
    JSON.stringify(asAuthor.body).includes(U.author.id),
    false,
    'author id must not appear in the detail response even for its author'
  );

  const asNamed = await api(`/posts/${U.postNamed.id}`);
  assert.equal(asNamed.status, 200);
  assert.equal(asNamed.body.userId, U.author.id, 'non-anonymous detail unchanged');
});

test('compat: anonymous masking does not hide the issue content', { skip: SKIP }, async () => {
  const r = await api(`/posts/${U.postAnon.id}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.isAnonymous, true);
  assert.equal(r.body.description, POST_BODY(true).description);
  assert.equal(r.body.category, POST_BODY(true).category);
  assert.equal(r.body.state, 'Odisha');
  assert.equal(r.body.district, 'Bhubaneswar');
  assert.ok(r.body._count && typeof r.body._count.comments === 'number', 'counts preserved');
});

// ===========================================================================
// Government authorization must NOT be weakened by the masking
// ===========================================================================
test('authz: government jurisdiction restrictions remain enforced', { skip: SKIP }, async () => {
  // A govt user assigned to Kerala may not read Odisha issues.
  const outside = await api('/govt/posts?state=Odisha', { token: mintToken(U.govtKerala) });
  assert.equal(outside.status, 403, 'out-of-jurisdiction state still refused');
  assert.match(outside.body.error, /outside your assigned jurisdiction/i);

  // An unassigned govt account may not list at all.
  const unassigned = await api('/govt/posts', { token: mintToken(U.govtUnassigned) });
  assert.equal(unassigned.status, 403, 'unassigned govt account still refused');

  // A citizen may not reach the panel.
  const citizen = await api('/govt/posts', { token: mintToken(U.author) });
  assert.equal(citizen.status, 403, 'non-govt caller still refused');

  // The assigned govt user still sees their jurisdiction.
  const allowed = await api('/govt/posts', { token: mintToken(U.govtOdisha) });
  assert.equal(allowed.status, 200);
  assert.ok(
    allowed.body.find((p) => p.id === U.postAnon.id),
    'in-jurisdiction anonymous issue still visible'
  );

  // Pagination validation is still applied after authorization.
  const badPage = await api('/govt/posts?limit=abc', { token: mintToken(U.govtOdisha) });
  assert.equal(badPage.status, 400, 'malformed paging still 400');
});

test('authz: masked govt listing still filters by status and govtStatus', { skip: SKIP }, async () => {
  const token = mintToken(U.govtOdisha);

  const active = await api('/govt/posts?status=active', { token });
  assert.equal(active.status, 200);
  assert.ok(active.body.every((p) => p.status === 'active'), 'status filter applied');

  const anonRow = active.body.find((p) => p.id === U.postAnon.id);
  assert.ok(anonRow, 'anonymous issue still matches its filters');
  assert.equal(anonRow.userId, null, 'masking survives every filter combination');
});

// ===========================================================================
// S-6 (Phase 1 follow-up) — POST /govt/posts/:id/status must not disclose
// the author of an anonymous post. All cases exercise the real HTTP route.
// ===========================================================================
test('S-6: govt status update on an anonymous post does not return userId', { skip: SKIP }, async () => {
  await prepareGovtAcknowledgement(U.postAnon.id, U.govtOdisha);
  const token = mintToken(U.govtOdisha);
  const note = 'Phase 1 follow-up: acknowledged by panel';

  const r = await api(`/govt/posts/${U.postAnon.id}/status`, {
    method: 'POST',
    token,
    body: { govtStatus: 'acknowledged', govtNote: note }
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  // 1) the scalar author id is gone
  assert.equal(r.body.userId, null, 'userId must be null for an anonymous post');

  // 2) the author id must not appear ANYWHERE in the response
  assert.equal(
    JSON.stringify(r.body).includes(U.author.id),
    false,
    'the author id must not appear anywhere in the status response'
  );

  // 4) government status-update functionality preserved
  assert.equal(r.body.id, U.postAnon.id, 'post id still returned');
  assert.equal(r.body.govtStatus, 'acknowledged', 'govtStatus still returned');
  assert.equal(r.body.govtNote, note, 'govtNote still returned');
  assert.ok(r.body.govtStatusUpdatedAt, 'status timestamp still returned');
  assert.equal(r.body.isAnonymous, true);
  assert.equal(r.body.description, POST_BODY(true).description, 'issue content preserved');
});

test('S-6: govt status update on an anonymous post does not return nested author identity', { skip: SKIP }, async () => {
  await prepareGovtAction(U.postAnon.id, U.govtOdisha);
  const token = mintToken(U.govtOdisha);

  const r = await api(`/govt/posts/${U.postAnon.id}/status`, {
    method: 'POST',
    token,
    body: { govtStatus: 'in_progress', govtNote: 'Phase 1 follow-up: in progress' }
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  // No nested author object, and no alternative author identifier anywhere
  // (userId is masked; Post rows carry no phone/username/email of their own).
  assert.equal(r.body.user, null, 'nested user object must be null');
  const serialized = JSON.stringify(r.body).toLowerCase();
  for (const needle of ['displayname', 'username', 'avatarpath', 'phone']) {
    assert.equal(serialized.includes(needle), false, `status response must not carry ${needle}`);
  }
  assert.equal(
    JSON.stringify(r.body).includes(U.author.id),
    false,
    'the author id must not appear anywhere in the status response'
  );
  assert.equal(r.body.govtStatus, 'in_progress', 'govtStatus still returned');
  assert.equal(r.body.govtNote, 'Phase 1 follow-up: in progress');
});

test('S-6: database still retains the actual post owner after a masked status update', { skip: SKIP }, async () => {
  // Masking is response-only: the stored author link and the anonymity flag
  // must survive the government update untouched.
  const row = await prisma.post.findUnique({
    where: { id: U.postAnon.id },
    select: { userId: true, isAnonymous: true, govtStatus: true, govtNote: true }
  });
  assert.ok(row, 'post still exists');
  assert.equal(row.userId, U.author.id, 'the stored author link must survive');
  assert.equal(row.isAnonymous, true, 'the stored anonymity flag must survive');
  assert.equal(row.govtStatus, 'in_progress', 'the status update was committed');
  assert.equal(row.govtNote, 'Phase 1 follow-up: in progress');
});

test('S-6: notification is still created for the ACTUAL post owner', { skip: SKIP }, async () => {
  // The response is masked, but delivery must not be: the govt_update
  // notification has to reach the real owner (target.userId), proving the
  // transaction/notification behaviour was not altered by the fix.
  const notif = await prisma.notification.findFirst({
    where: {
      userId: U.author.id,
      type: 'govt_update',
      AND: [
        { data: { path: ['postId'], equals: U.postAnon.id } },
        { data: { path: ['govtStatus'], equals: 'in_progress' } }
      ]
    }
  });
  assert.ok(notif, 'a govt_update notification exists for the actual owner');
  assert.match(notif.message, /in_progress/, 'message reflects the committed status');
  assert.equal(notif.data.postId, U.postAnon.id, 'notification points at the right post');
  assert.equal(notif.data.govtStatus, 'in_progress');
  assert.equal(notif.data.govtNote, 'Phase 1 follow-up: in progress');

  // It must NOT have been delivered to anyone else — in particular not to
  // the government user who made the update (no author re-identification
  // through someone else's notification stream). Several status updates run
  // in this suite; every one of them must have gone to the real owner.
  const ours = await prisma.notification.findMany({
    where: { type: 'govt_update', userId: { in: created.users } }
  });
  assert.ok(ours.length >= 1, 'at least one govt_update notification exists in this run');
  assert.ok(
    ours.every((n) => n.userId === U.author.id),
    'every govt_update notification in this run went to the real owner only'
  );
  const toGovt = await prisma.notification.count({
    where: { type: 'govt_update', userId: U.govtOdisha.id }
  });
  assert.equal(toGovt, 0, 'the updating govt user is not notified as if they were the owner');
});

test('S-6: govt status update on a NON-anonymous post preserves author information', { skip: SKIP }, async () => {
  const token = mintToken(U.govtOdisha);
  const note = 'Phase 1 follow-up: named post note';
  await prepareGovtAcknowledgement(U.postNamed.id, U.govtOdisha);
  const ack = await api(`/govt/posts/${U.postNamed.id}/status`, { method: 'POST', token, body: { govtStatus: 'acknowledged' } });
  assert.equal(ack.status, 200, JSON.stringify(ack.body));
  await prepareGovtAction(U.postNamed.id, U.govtOdisha);
  const inProgress = await api(`/govt/posts/${U.postNamed.id}/status`, { method: 'POST', token, body: { govtStatus: 'in_progress' } });
  assert.equal(inProgress.status, 200, JSON.stringify(inProgress.body));
  const resolutionUpload = await makePrivateUpload(U.govtOdisha.id);
  await govtEvent(U.postNamed.id, U.govtOdisha, { eventType: 'resolution_reported', note, uploadId: resolutionUpload.id });

  const r = await api(`/govt/posts/${U.postNamed.id}/status`, {
    method: 'POST',
    token,
    body: { govtStatus: 'pending_verification', govtNote: note }
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  // Backward compatibility: non-anonymous posts keep their author id.
  assert.equal(r.body.userId, U.author.id, 'non-anonymous status update keeps the author id');
  assert.equal(r.body.isAnonymous, false);

  // Status + note still returned.
  assert.equal(r.body.id, U.postNamed.id);
  assert.equal(r.body.govtStatus, 'pending_verification', 'govtStatus still returned');
  assert.equal(r.body.govtNote, note, 'govtNote still returned');
  assert.ok(r.body.govtStatusUpdatedAt, 'status timestamp still returned');
});

test('authz: status update outside the post jurisdiction remains forbidden', { skip: SKIP }, async () => {
  // A Kerala govt user may not update an Odisha issue — and must learn
  // nothing about it (the 403 body carries no post/author data).
  const outside = await api(`/govt/posts/${U.postAnon.id}/status`, {
    method: 'POST',
    token: mintToken(U.govtKerala),
    body: { govtStatus: 'acknowledged' }
  });
  assert.equal(outside.status, 403, 'out-of-jurisdiction status update still refused');
  assert.match(outside.body.error, /outside your assigned jurisdiction/i);
  assert.equal(
    JSON.stringify(outside.body).includes(U.author.id),
    false,
    'the 403 body must not leak the author id'
  );

  // The rejected attempt must not have changed anything.
  const row = await prisma.post.findUnique({
    where: { id: U.postAnon.id },
    select: { govtStatus: true, userId: true }
  });
  assert.equal(row.govtStatus, 'in_progress', 'rejected call did not mutate the post');
  assert.equal(row.userId, U.author.id);

  // An unassigned govt account is also refused.
  const unassigned = await api(`/govt/posts/${U.postAnon.id}/status`, {
    method: 'POST',
    token: mintToken(U.govtUnassigned),
    body: { govtStatus: 'acknowledged' }
  });
  assert.equal(unassigned.status, 403, 'unassigned govt account still refused');
});

test('authz: status update by a non-government user remains forbidden', { skip: SKIP }, async () => {
  // Even the post's own author (a citizen) may not drive the govt panel.
  const citizen = await api(`/govt/posts/${U.postAnon.id}/status`, {
    method: 'POST',
    token: mintToken(U.author),
    body: { govtStatus: 'resolved' }
  });
  assert.equal(citizen.status, 403, 'non-govt caller still refused');
  assert.match(citizen.body.error, /govt access only/i);

  // An unauthenticated caller is refused before any role check.
  const anon = await api(`/govt/posts/${U.postAnon.id}/status`, {
    method: 'POST',
    body: { govtStatus: 'resolved' }
  });
  assert.equal(anon.status, 401, 'unauthenticated caller still refused');

  // Malformed input still 400s after authorization for a valid govt caller.
  const bad = await api(`/govt/posts/${U.postAnon.id}/status`, {
    method: 'POST',
    token: mintToken(U.govtOdisha),
    body: { govtStatus: 'not_a_status' }
  });
  assert.equal(bad.status, 400, 'invalid govtStatus still 400');
});

// ===========================================================================
// S-7 (Phase 1 follow-up) — POST /moderation/reports/:id/resolve must not
// disclose the author of an anonymous post through `targetUpdated`. All cases
// drive the real HTTP endpoint with a real moderator token.
//
// Reports are filed by U.reporter (a citizen who is NOT the post author), so
// `report.reporterId` — legitimately returned and deliberately unchanged —
// can never be confused with the anonymous author's id under test.
// ===========================================================================

// Resolve a report through the real endpoint.
async function resolve(reportId, body, token = mintToken(U.mod)) {
  const r = await api(`/moderation/reports/${reportId}/resolve`, {
    method: 'POST',
    token,
    body
  });
  return r;
}

test('S-7: moderator resolve of an anonymous post report does not expose the author id', { skip: SKIP }, async () => {
  const report = await makeReport(U.postAnon.id);
  const note = 'Phase 1 moderation: approve';

  const r = await resolve(report.id, { action: 'approve_post', note });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const t = r.body.targetUpdated;

  // 1) the scalar author id is gone from the TARGET response
  assert.equal(t.userId, null, 'userId must be null for an anonymous post');
  assert.equal(
    JSON.stringify(t).includes(U.author.id),
    false,
    'the author id must not appear anywhere in targetUpdated'
  );

  // 2) no nested author object and no alternate identifier
  assert.equal(t.user, null, 'nested user object must be null');
  const serialized = JSON.stringify(t).toLowerCase();
  for (const needle of ['displayname', 'username', 'avatarpath', 'phone']) {
    assert.equal(serialized.includes(needle), false, `targetUpdated must not carry ${needle}`);
  }

  // 3) moderation functionality preserved on the target
  assert.equal(t.id, U.postAnon.id, 'post id still returned');
  assert.equal(t.status, 'active', 'approve action applied');
  assert.equal(t.isAnonymous, true);
  assert.equal(t.description, POST_BODY(true).description, 'issue content preserved');
  assert.equal(t.reasonRemoved, null, 'approve clears reasonRemoved');

  // 4) REPORT IDENTITY — the moderator response is a minimal projection.
  // Reporter identity and internal handling attribution remain in the database
  // and privileged audit log, but are not echoed in the mutation response.
  const reportKeys = Object.keys(r.body.report).sort();
  assert.deepEqual(
    reportKeys,
    ['createdAt', 'id', 'reasonCode', 'reasonText', 'status', 'targetId', 'targetType'],
    'report mutation response uses the documented minimal projection'
  );
  assert.equal(r.body.report.reporterId, undefined, 'reporter id is not echoed');
  assert.equal(r.body.report.reporter, undefined, 'no nested reporter object');
  assert.equal(r.body.report.handledById, undefined, 'internal moderator attribution is not echoed');
  assert.equal(r.body.report.actionTaken, undefined, 'internal action detail is not echoed');
  assert.equal(r.body.report.status, 'action_taken');
  assert.equal(r.body.report.targetType, 'post');
  assert.equal(r.body.report.targetId, U.postAnon.id);
});

test('S-7: database integrity, moderation action and report status survive the masked resolve', { skip: SKIP }, async () => {
  // Own target: DB-04 allows one report per reporter per target, ever.
  const target = await makeAnonPostFixture('Phase 1 moderation integrity fixture');
  const report = await makeReport(target.id);
  const note = 'Phase 1 moderation: integrity';

  const r = await resolve(report.id, { action: 'approve_post', note });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.targetUpdated.userId, null, 'masking applied on this resolve too');

  // Original post owner + anonymity flag unchanged (response-only masking).
  const post = await prisma.post.findUnique({
    where: { id: target.id },
    select: { userId: true, isAnonymous: true, status: true }
  });
  assert.equal(post.userId, U.author.id, 'the stored author link must survive');
  assert.equal(post.isAnonymous, true, 'the stored anonymity flag must survive');
  assert.equal(post.status, 'active', 'approve applied');

  // Moderation action (audit trail) recorded inside the same transaction.
  const action = await prisma.moderationAction.findFirst({
    where: { targetId: target.id, action: 'approve_post', reason: note }
  });
  assert.ok(action, 'moderation action row created');
  assert.equal(action.moderatorId, U.mod.id, 'attributed to the resolving moderator');
  assert.equal(action.targetType, 'post');
  assert.equal(action.targetId, target.id);

  // Report status updated correctly.
  const row = await prisma.report.findUnique({ where: { id: report.id } });
  assert.equal(row.status, 'action_taken');
  assert.equal(row.handledById, U.mod.id);
  assert.equal(row.handledAt instanceof Date, true, 'handledAt stamped');
  assert.equal(row.actionTaken, 'approve_post');
  assert.equal(row.reporterId, U.reporter.id, 'reporter link unchanged');
});

test('S-7: remove action still works and preserves reasonRemoved (masked)', { skip: SKIP }, async () => {
  // Own targets (DB-04: one report per reporter per target, ever).
  const target = await makeAnonPostFixture('Phase 1 moderation remove fixture');
  const report = await makeReport(target.id);
  const note = 'Phase 1 moderation: removed for policy violation';

  const r = await resolve(report.id, { action: 'remove_post', note });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const t = r.body.targetUpdated;

  // Approve/remove behaviour + reasonRemoved preserved…
  assert.equal(t.status, 'removed', 'remove action applied');
  assert.equal(t.reasonRemoved, note, 'reasonRemoved preserved exactly');

  // …while the author stays hidden on the remove path too.
  assert.equal(t.userId, null, 'userId must be null for an anonymous post');
  assert.equal(t.user, null, 'nested user object must be null');
  assert.equal(
    JSON.stringify(t).includes(U.author.id),
    false,
    'the author id must not appear anywhere in targetUpdated'
  );

  // Persisted, not just masked in-flight.
  const post = await prisma.post.findUnique({
    where: { id: target.id },
    select: { status: true, reasonRemoved: true, userId: true, isAnonymous: true }
  });
  assert.equal(post.status, 'removed');
  assert.equal(post.reasonRemoved, note, 'reasonRemoved persisted');
  assert.equal(post.userId, U.author.id, 'owner relationship untouched in the DB');
  assert.equal(post.isAnonymous, true);

  // Default note when none is supplied (separate target, own report).
  const target2 = await makeAnonPostFixture('Phase 1 moderation default-note fixture');
  const report2 = await makeReport(target2.id);
  const r2 = await resolve(report2.id, { action: 'approve_post' });
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.equal(r2.body.targetUpdated.status, 'active');
  assert.equal(r2.body.targetUpdated.reasonRemoved, null, 'approve clears reasonRemoved');
  assert.equal(r2.body.targetUpdated.userId, null, 'masked on the default-note path too');
});

test('S-7: non-anonymous post report preserves the author information (compatibility)', { skip: SKIP }, async () => {
  const report = await makeReport(U.postNamed.id);

  const r = await resolve(report.id, { action: 'approve_post', note: 'named post' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const t = r.body.targetUpdated;

  // No shape change for non-anonymous targets: publicPost() returns the row
  // untouched.
  assert.equal(t.userId, U.author.id, 'non-anonymous target keeps its author id');
  assert.equal(t.isAnonymous, false);
  assert.equal(t.id, U.postNamed.id);
  assert.equal(t.status, 'active');
  assert.equal(r.body.report.reporterId, undefined, 'reporter id is not echoed by the minimal report projection');
});

test('S-7 negative control: WITHOUT the sanitizer the raw row WOULD leak the author id', { skip: SKIP }, async () => {
  // This test proves the privacy assertions have teeth: it shows that the
  // exact payload the endpoint serialised before the fix (the untouched
  // Prisma row) DOES contain the author id, and that the live HTTP response
  // does not. The delta between the two is precisely publicPost()'s work —
  // remove the sanitizer from the response and the second assertion fails.
  const target = await makeAnonPostFixture('Phase 1 moderation negative control');

  const raw = await prisma.post.findUnique({ where: { id: target.id } });
  assert.equal(
    JSON.stringify(raw).includes(U.author.id),
    true,
    'CONTROL: the raw Prisma row carries the author id (this is what res.json(targetUpdated) used to emit)'
  );
  assert.equal(raw.userId, U.author.id, 'CONTROL: raw row exposes the scalar userId');

  const report = await makeReport(target.id);
  const r = await resolve(report.id, { action: 'approve_post', note: 'negative control' });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  // The identical row, as served over HTTP: the id is gone.
  assert.equal(
    JSON.stringify(r.body.targetUpdated).includes(U.author.id),
    false,
    'the served response must NOT contain the author id'
  );
  assert.equal(r.body.targetUpdated.userId, null, 'served userId is null');
  assert.equal(r.body.targetUpdated.user, null, 'served nested user is null');

  // And the DB row is still the raw one — masking is response-only.
  const after = await prisma.post.findUnique({
    where: { id: target.id },
    select: { userId: true, isAnonymous: true }
  });
  assert.equal(after.userId, U.author.id, 'the sanitizer never touches the database');
  assert.equal(after.isAnonymous, true);
});

test('authz: moderation resolve stays restricted to moderators (and 409/400 preserved)', { skip: SKIP }, async () => {
  // Report A from the first S-7 test is already resolved — reused for the
  // conflict and allowlist checks (both are evaluated before the claim).
  const resolved = created.reports[0];

  // A citizen may not resolve, even their own report.
  const citizen = await resolve(resolved, { action: 'approve_post' }, mintToken(U.author));
  assert.equal(citizen.status, 403, 'non-moderator still refused');

  // A government user is not a moderator either.
  const govt = await resolve(resolved, { action: 'approve_post' }, mintToken(U.govtOdisha));
  assert.equal(govt.status, 403, 'govt role still refused');

  // Unauthenticated callers stop at authRequired.
  const unauth = await api(`/moderation/reports/${resolved}/resolve`, {
    method: 'POST',
    body: { action: 'approve_post' }
  });
  assert.equal(unauth.status, 401, 'unauthenticated caller still refused');

  // Refusals carry no author data.
  for (const r of [citizen, govt]) {
    assert.equal(
      JSON.stringify(r.body).includes(U.author.id),
      false,
      'a refusal must not leak the author id'
    );
  }

  // Wrong action for a post report → 400, allowlist checked before the claim.
  const wrong = await resolve(resolved, { action: 'ban_user' });
  assert.equal(wrong.status, 400, 'action allowlist still enforced');

  // Unknown action → 400.
  const unknown = await resolve(resolved, { action: 'destroy_everything' });
  assert.equal(unknown.status, 400, 'unknown action still refused');

  // Re-resolving an already-handled report → 409 conflict, unchanged body.
  const again = await resolve(resolved, { action: 'approve_post' });
  assert.equal(again.status, 409, 'single-shot claim preserved');
  assert.match(again.body.error, /already been resolved/i);

  // The refused calls must not have touched the report.
  const row = await prisma.report.findUnique({ where: { id: resolved } });
  assert.equal(row.status, 'action_taken', 'refusals do not mutate the report');
  assert.equal(row.actionTaken, 'approve_post');
});
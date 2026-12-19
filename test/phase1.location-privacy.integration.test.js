// test/phase1.location-privacy.integration.test.js — Phase 1 ANONYMOUS REPORT
// LOCATION privacy regression tests (approved policy §A–§E).
//
// Spawns the REAL API server (src/server.js) against an ISOLATED PostgreSQL
// test database and exercises the real route behaviour over HTTP:
//
//   §A Public   feed / detail / create / govt listing / moderation resolve
//               serve a DETERMINISTIC 2-dp approximation for anonymous posts
//               (and drop the 6-digit pincode), never the stored coordinates.
//   §B Author   the authenticated owner still reads the exact coordinates of
//               their own anonymous report — from GET /posts/:id only, with
//               identity derived exclusively from the verified token.
//   §C Govt     the operational status workflow still works end-to-end for an
//               in-jurisdiction responder (status, note, timestamp, owner
//               notification) but the RESPONSE is approximate for every
//               audience — responder and administrator included (final
//               corrections 1 + 3). Exact coordinates for an anonymous post
//               are reachable ONLY as the authenticated owner (§B).
//   §D NGO      the backend has NO NGO/initiative capability, so exact
//               coordinates must remain unreachable through that route and no
//               permission shortcut may be created to fake one.
//   §E Mod/admin moderation responses stay approximate.
//
// Also covered: database coordinates untouched, repeated reads agree,
// non-anonymous behaviour unchanged, refusal bodies leak nothing, and
// NEGATIVE CONTROLS proving the assertions have teeth (the raw Prisma row
// still carries the exact coordinates — remove the serializer from a response
// and these tests fail).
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
const PORT = Number(process.env.TEST_PORT_PHASE1_LOC || 4390);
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
// The exact coordinates under protection. Every public assertion is phrased
// against these three values.
// ---------------------------------------------------------------------------
const EXACT_LAT = 20.2961;
const EXACT_LNG = 85.8245;
const EXACT_PIN = '751001';
const APPROX_LAT = 20.3;   // Math.round(20.2961 * 100) / 100
const APPROX_LNG = 85.82;  // Math.round(85.8245 * 100) / 100

// ---------------------------------------------------------------------------
// Process-level state
// ---------------------------------------------------------------------------
let apiProc = null;
let apiOut = '';

const created = { users: [], kycs: [], posts: [], uploads: [], reports: [] };
const U = {};

// Raw coordinates captured straight after creation — the "before" picture for
// the database-integrity test (LOC-13).
const baseline = {};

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
  return { status: res.status, body: json, raw: null };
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
  const storageName = `phase1-loc-${crypto.randomBytes(8).toString('hex')}.jpg`;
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
  const storageName = `phase1-loc-private-${crypto.randomBytes(8).toString('hex')}.jpg`;
  const row = await prisma.upload.create({
    data: { storageName, visibility: 'private', ownerId, mimeType: 'image/jpeg', sizeBytes: 1024 }
  });
  created.uploads.push(row.id);
  return row;
}

async function govtEvent(postId, user, body) {
  const result = await api(`/govt/posts/${postId}/events`, {
    method: 'POST',
    token: mintToken(user),
    body: { authorityName: 'Bhubaneswar Municipal Corporation', ...body }
  });
  assert.equal(result.status, 201, JSON.stringify(result.body));
  return result.body;
}

async function makeUser(key, data) {
  const user = await prisma.user.create({
    data: { phone: nextPhone(), displayName: `Phase1Loc ${key}`, ...data }
  });
  created.users.push(user.id);
  U[key] = user;
  return user;
}

// requireKycVerified gates POST /posts, POST /moderation/report and the
// comment/vote writes, so the fixture citizens need verified KYC rows (the
// KYC pipeline itself is NOT under test here).
async function makeVerifiedKyc(userId, fullName) {
  const kyc = await prisma.userKyc.create({
    data: {
      userId,
      docType: 'pan',
      docHash: crypto.createHash('sha256').update(`phase1loc-${userId}`).digest('hex'),
      fullName: fullName || 'Phase1Loc Citizen',
      status: 'verified'
    }
  });
  created.kycs.push(kyc.id);
  return kyc;
}

// Direct-row fixtures for moderation targets: the per-user POST /posts write
// budget (10/min) belongs to the tests under test, not to test plumbing.
async function makeDirectPost(key, data) {
  const row = await prisma.post.create({
    data: {
      userId: U.author.id,
      imageUrl: `/files/${U.authorUpload.storageName}`,
      category: 'road',
      state: 'Odisha',
      district: 'Bhubaneswar',
      status: 'active',
      lat: EXACT_LAT,
      lng: EXACT_LNG,
      pincode: EXACT_PIN,
      ...data
    }
  });
  created.posts.push(row.id);
  U[key] = row;
  return row;
}

async function createFixtures() {
  await makeUser('author', { defaultAnonymous: false });
  // A second citizen proves "another citizen cannot see the exact point", and
  // is also the identity a hostile client will try to smuggle into the
  // ownership check (client-supplied ids are never trusted).
  await makeUser('citizen2', { defaultAnonymous: false });
  await makeUser('reporter', { defaultAnonymous: false });
  await makeUser('mod', { role: 'moderator' });
  await makeUser('admin', { role: 'admin' });
  await makeUser('govtOdisha', {
    role: 'govt', govtState: 'Odisha', govtDistrict: 'Bhubaneswar'
  });
  await makeUser('govtKerala', { role: 'govt', govtState: 'Kerala' });
  await makeUser('govtUnassigned', { role: 'govt' });

  await makeVerifiedKyc(U.author.id, 'Phase1Loc Author');
  await makeVerifiedKyc(U.citizen2.id, 'Phase1Loc Citizen Two');
  await makeVerifiedKyc(U.reporter.id, 'Phase1Loc Reporter');
  U.authorUpload = await makePublicUpload(U.author.id);
}

function postBody(isAnonymous, extra = {}) {
  return {
    imageUrl: `/files/${U.authorUpload.storageName}`,
    description: 'Phase 1 location-privacy fixture issue',
    category: 'road',
    lat: EXACT_LAT,
    lng: EXACT_LNG,
    state: 'Odisha',
    district: 'Bhubaneswar',
    pincode: EXACT_PIN,
    isAnonymous,
    ...extra
  };
}

// ===========================================================================
// A payload-wide scan for the exact coordinates under ANY key name, at ANY
// depth. This is what makes the "alternate response property" requirement
// testable: renaming `lat` to `latitude`, `coordinates[0]` or `geo.point`
// cannot hide the value 20.2961, and no string anywhere may carry the exact
// pincode.
// ===========================================================================
const COORD_KEY_RE = /lat|lng|lon|coord|geo|point|location/i;

function walkLeaves(node, at, visit) {
  if (node === null || node === undefined) return;
  if (Array.isArray(node)) {
    node.forEach((v, i) => walkLeaves(v, `${at}[${i}]`, visit));
    return;
  }
  if (typeof node !== 'object') return; // Date, primitives handled by caller
  for (const [k, v] of Object.entries(node)) {
    visit(k, v, `${at}.${k}`);
    walkLeaves(v, `${at}.${k}`, visit);
  }
}

function findExactLocationLeaks(payload) {
  const leaks = [];
  const visit = (key, value, at) => {
    if (typeof value === 'number') {
      if (value === EXACT_LAT || value === EXACT_LNG) {
        leaks.push(`${at} = ${value} (exact coordinate under key "${key}")`);
      }
      return;
    }
    if (typeof value !== 'string') return;
    if (value.includes(String(EXACT_LAT)) || value.includes(String(EXACT_LNG))) {
      leaks.push(`${at} = "${value}" (exact coordinate embedded in a string)`);
    }
    if (value.includes(EXACT_PIN)) {
      leaks.push(`${at} = "${value}" (exact 6-digit pincode)`);
    }
    if (COORD_KEY_RE.test(key) && /[\d]/.test(value)) {
      leaks.push(`${at} = "${value}" (coordinate-shaped value under key "${key}")`);
    }
  };
  walkLeaves(payload, '$', visit);
  return leaks;
}

// Assert an anonymous-post payload carries NO exact coordinate anywhere.
function assertNoExact(label, payload) {
  const leaks = findExactLocationLeaks(payload);
  assert.deepEqual(leaks, [], `${label} must not carry exact coordinates:\n  ${leaks.join('\n  ')}`);
}

// Assert no unexpected coordinate-shaped FIELD is introduced alongside lat/lng.
function assertNoCoordinateAliases(label, payload) {
  const aliases = [];
  walkLeaves(payload, '$', (key, value, at) => {
    if (typeof value === 'number' && COORD_KEY_RE.test(key) && key !== 'lat' && key !== 'lng') {
      aliases.push(`${at} = ${value}`);
    }
  });
  assert.deepEqual(aliases, [], `${label} must not introduce alternate coordinate fields`);
}

// ===========================================================================
// Server lifecycle
// ===========================================================================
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

// ===========================================================================
// §A — PUBLIC ACCESS: anonymous posts are served an approximation
// ===========================================================================
test('LOC-1: post creation — anonymous response is approximated, non-anonymous unchanged, client userId ignored', { skip: SKIP }, async () => {
  // The create request also smuggles ANOTHER user's id into the body: it must
  // be ignored entirely (ownership comes from the verified token only).
  const anon = await api('/posts', {
    method: 'POST',
    token: mintToken(U.author),
    body: postBody(true, { userId: U.citizen2.id })
  });
  assert.equal(anon.status, 200, JSON.stringify(anon.body));
  created.posts.push(anon.body.id);
  U.postAnon = anon.body;

  // §A: approximation, never the stored point, never the pincode.
  assert.equal(anon.body.lat, APPROX_LAT, 'anonymous create response carries the 2-dp latitude');
  assert.equal(anon.body.lng, APPROX_LNG, 'anonymous create response carries the 2-dp longitude');
  assert.equal(anon.body.pincode, null, 'the 6-digit pincode is dropped for anonymous posts');
  assert.notEqual(anon.body.lat, EXACT_LAT, 'the exact latitude is NOT echoed back');
  assert.notEqual(anon.body.lng, EXACT_LNG, 'the exact longitude is NOT echoed back');
  assertNoExact('anonymous create response', anon.body);
  assertNoCoordinateAliases('anonymous create response', anon.body);

  // §A: broad geography and issue content survive.
  assert.equal(anon.body.state, 'Odisha', 'state preserved');
  assert.equal(anon.body.district, 'Bhubaneswar', 'district preserved');
  assert.equal(anon.body.description, postBody(true).description, 'issue content preserved');
  assert.equal(anon.body.isAnonymous, true);

  // §B precondition: the client-supplied userId was NOT honoured.
  const rawAnon = await prisma.post.findUnique({ where: { id: anon.body.id } });
  assert.equal(rawAnon.userId, U.author.id, 'the stored author is the token owner, not the body field');
  assert.equal(rawAnon.lat, EXACT_LAT, 'DB keeps the exact latitude');
  assert.equal(rawAnon.lng, EXACT_LNG, 'DB keeps the exact longitude');
  assert.equal(rawAnon.pincode, EXACT_PIN, 'DB keeps the exact pincode');
  baseline.anon = { lat: rawAnon.lat, lng: rawAnon.lng, pincode: rawAnon.pincode };

  // Non-anonymous creation keeps exact coordinates and the pincode (existing
  // behaviour preserved — no consent rule requires stricter treatment).
  const named = await api('/posts', {
    method: 'POST',
    token: mintToken(U.author),
    body: postBody(false)
  });
  assert.equal(named.status, 200, JSON.stringify(named.body));
  created.posts.push(named.body.id);
  U.postNamed = named.body;

  assert.equal(named.body.lat, EXACT_LAT, 'non-anonymous create response unchanged');
  assert.equal(named.body.lng, EXACT_LNG, 'non-anonymous create response unchanged');
  assert.equal(named.body.pincode, EXACT_PIN, 'non-anonymous pincode unchanged');
  assert.equal(named.body.userId, U.author.id, 'non-anonymous author id unchanged');
  assert.equal(named.body.isAnonymous, false);
});

test('LOC-2: public feed serves the approximation for anonymous rows and exact coordinates for named rows', { skip: SKIP }, async () => {
  const r = await api('/posts?state=Odisha&district=Bhubaneswar&limit=100');
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.body));

  const anonRow = r.body.find((p) => p.id === U.postAnon.id);
  assert.ok(anonRow, 'anonymous fixture appears in the public feed');
  assert.equal(anonRow.lat, APPROX_LAT, 'feed serves the 2-dp latitude');
  assert.equal(anonRow.lng, APPROX_LNG, 'feed serves the 2-dp longitude');
  assert.equal(anonRow.pincode, null, 'feed drops the pincode for anonymous rows');
  assertNoExact('public feed (anonymous row)', anonRow);
  assertNoCoordinateAliases('public feed (anonymous row)', anonRow);

  const namedRow = r.body.find((p) => p.id === U.postNamed.id);
  assert.ok(namedRow, 'non-anonymous fixture appears in the public feed');
  assert.equal(namedRow.lat, EXACT_LAT, 'non-anonymous feed rows unchanged');
  assert.equal(namedRow.lng, EXACT_LNG, 'non-anonymous feed rows unchanged');
  assert.equal(namedRow.pincode, EXACT_PIN, 'non-anonymous pincode unchanged');
});

test('LOC-3: public post detail serves the approximation while keeping broad geography and map usability', { skip: SKIP }, async () => {
  const r = await api(`/posts/${U.postAnon.id}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));

  assert.equal(r.body.lat, APPROX_LAT, 'detail serves the 2-dp latitude');
  assert.equal(r.body.lng, APPROX_LNG, 'detail serves the 2-dp longitude');
  assert.equal(r.body.pincode, null, 'detail drops the pincode');
  assertNoExact('public post detail (anonymous)', r.body);
  assertNoCoordinateAliases('public post detail (anonymous)', r.body);

  // The approximation must still be a usable map point inside India.
  assert.equal(typeof r.body.lat, 'number', 'map still receives a numeric latitude');
  assert.equal(typeof r.body.lng, 'number', 'map still receives a numeric longitude');
  assert.ok(r.body.lat > 6 && r.body.lat < 38, 'approximate latitude still inside India');
  assert.ok(r.body.lng > 68 && r.body.lng < 98, 'approximate longitude still inside India');

  // Issue content, status, counts and broad geography keep working.
  assert.equal(r.body.isAnonymous, true);
  assert.equal(r.body.description, postBody(true).description);
  assert.equal(r.body.category, 'road');
  assert.equal(r.body.status, 'active');
  assert.equal(r.body.state, 'Odisha');
  assert.equal(r.body.district, 'Bhubaneswar');
  assert.ok(r.body._count && typeof r.body._count.comments === 'number', 'counts preserved');
  assert.ok(r.body.createdAt, 'ordering field preserved');

  // Identity stays masked for every reader (unchanged from Phase 1a).
  assert.equal(r.body.userId, null, 'anonymous detail still masks the author id');
  assert.equal(r.body.user, null, 'anonymous detail still masks the nested author');
});

test('LOC-4: government listing is a browsing surface — anonymous rows are approximated', { skip: SKIP }, async () => {
  const r = await api('/govt/posts?state=Odisha', { token: mintToken(U.govtOdisha) });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  const anonRow = r.body.find((p) => p.id === U.postAnon.id);
  assert.ok(anonRow, 'in-jurisdiction anonymous issue still listed');
  assert.equal(anonRow.lat, APPROX_LAT, 'the queue serves the same approximation as every surface');
  assert.equal(anonRow.lng, APPROX_LNG, 'the queue serves the same approximation as every surface');
  assert.equal(anonRow.pincode, null, 'the queue does not carry the pincode either');
  assertNoExact('govt listing (anonymous row)', anonRow);
  assertNoCoordinateAliases('govt listing (anonymous row)', anonRow);

  // Jurisdiction filtering, counts and issue fields are untouched.
  assert.equal(anonRow.state, 'Odisha');
  assert.equal(anonRow.district, 'Bhubaneswar');
  assert.equal(anonRow.status, 'active');
  assert.ok(anonRow._count && typeof anonRow._count.comments === 'number', 'counts preserved');

  const namedRow = r.body.find((p) => p.id === U.postNamed.id);
  assert.ok(namedRow, 'non-anonymous fixture visible to its jurisdiction');
  assert.equal(namedRow.lat, EXACT_LAT, 'non-anonymous rows unchanged');
  assert.equal(namedRow.pincode, EXACT_PIN, 'non-anonymous pincode unchanged');
});

test('LOC-5: moderation resolve stays APPROXIMATE for anonymous targets (policy §E)', { skip: SKIP }, async () => {
  // Own targets (DB-04: one report per reporter per target, ever).
  const target = await makeDirectPost('modTargetAnon', {
    description: 'Phase 1 location moderation fixture',
    isAnonymous: true
  });
  const rep = await api('/moderation/report', {
    method: 'POST',
    token: mintToken(U.reporter),
    body: { targetType: 'post', targetId: target.id, reasonCode: 'spam', reasonText: 'loc fixture' }
  });
  assert.equal(rep.status, 200, JSON.stringify(rep.body));
  created.reports.push(rep.body.id);

  const r = await api(`/moderation/reports/${rep.body.id}/resolve`, {
    method: 'POST',
    token: mintToken(U.mod),
    body: { action: 'approve_post', note: 'location privacy fixture' }
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const t = r.body.targetUpdated;

  assert.equal(t.lat, APPROX_LAT, 'moderation does not receive the exact point');
  assert.equal(t.lng, APPROX_LNG, 'moderation does not receive the exact point');
  assert.equal(t.pincode, null, 'moderation does not receive the pincode');
  assertNoExact('moderation resolve targetUpdated (anonymous)', t);
  assertNoCoordinateAliases('moderation resolve targetUpdated (anonymous)', t);

  // Moderation still works: the approve action, the audit row and the stored
  // author are untouched (response-only approximation).
  assert.equal(t.id, target.id);
  assert.equal(t.status, 'active');
  assert.equal(t.isAnonymous, true);
  assert.equal(t.userId, null, 'author identity still masked');
  const action = await prisma.moderationAction.findFirst({
    where: { targetId: target.id, action: 'approve_post' }
  });
  assert.ok(action, 'moderation action row created');
  const raw = await prisma.post.findUnique({
    where: { id: target.id },
    select: { lat: true, lng: true, pincode: true, userId: true }
  });
  assert.equal(raw.lat, EXACT_LAT, 'the moderation path never rewrites coordinates');
  assert.equal(raw.userId, U.author.id, 'the stored author link survives');
});

test('LOC-6: every public surface is swept for nested objects, alternate coordinate names and pincode aliases', { skip: SKIP }, async () => {
  // Collect the SAME anonymous post as served by each public surface, then
  // scan each payload end-to-end. Any key at any depth carrying the exact
  // value (renamed `latitude`, `coordinates[0]`, `geo.point`, a stringified
  // coordinate, or the 6-digit pincode) fails the test.
  const feed = await api('/posts?state=Odisha&district=Bhubaneswar&limit=100');
  assert.equal(feed.status, 200);
  const feedRow = feed.body.find((p) => p.id === U.postAnon.id);
  assert.ok(feedRow, 'anonymous fixture in the feed');

  const detail = await api(`/posts/${U.postAnon.id}`);
  assert.equal(detail.status, 200);

  const govtList = await api('/govt/posts?state=Odisha', { token: mintToken(U.govtOdisha) });
  assert.equal(govtList.status, 200);
  const govtRow = govtList.body.find((p) => p.id === U.postAnon.id);
  assert.ok(govtRow, 'anonymous fixture in the govt listing');

  // A fresh anonymous create response, so the sweep covers that shape too.
  const fresh = await api('/posts', {
    method: 'POST',
    token: mintToken(U.author),
    body: postBody(true, { description: 'Phase 1 location sweep fixture' })
  });
  assert.equal(fresh.status, 200, JSON.stringify(fresh.body));
  created.posts.push(fresh.body.id);

  for (const [label, payload] of [
    ['public feed row', feedRow],
    ['public detail body', detail.body],
    ['govt listing row', govtRow],
    ['create response', fresh.body]
  ]) {
    assertNoExact(label, payload);
    assertNoCoordinateAliases(label, payload);
    assert.equal(payload.lat, APPROX_LAT, `${label}: 2-dp latitude`);
    assert.equal(payload.lng, APPROX_LNG, `${label}: 2-dp longitude`);
    assert.equal(payload.pincode, null, `${label}: no pincode`);
    // No extra location-shaped field beyond lat/lng may exist on an
    // anonymous row at all.
    const shapeKeys = Object.keys(payload).filter((k) => COORD_KEY_RE.test(k));
    assert.deepEqual(shapeKeys.sort(), ['lat', 'lng'], `${label}: only lat/lng are location fields`);
  }

  // The same sweep on the refusal bodies of §C (they carry no post at all).
  const forbidden = await api(`/govt/posts/${U.postAnon.id}/status`, {
    method: 'POST',
    token: mintToken(U.govtKerala),
    body: { govtStatus: 'acknowledged' }
  });
  assert.equal(forbidden.status, 403);
  assertNoExact('out-of-jurisdiction refusal body', forbidden.body);
});

// ===========================================================================
// §B — CITIZEN AUTHOR ACCESS: exact coordinates for the owner's own report
// ===========================================================================
test('LOC-7: the authenticated owner reads the exact coordinates of their own anonymous report', { skip: SKIP }, async () => {
  const r = await api(`/posts/${U.postAnon.id}`, { token: mintToken(U.author) });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  assert.equal(r.body.lat, EXACT_LAT, 'the owner retrieves the original latitude');
  assert.equal(r.body.lng, EXACT_LNG, 'the owner retrieves the original longitude');
  assert.equal(r.body.pincode, EXACT_PIN, 'the owner retrieves the original pincode');

  // Ownership must not re-identify the author through the payload.
  assert.equal(r.body.userId, null, 'owner read is identity-masked too');
  assert.equal(r.body.user, null, 'no nested author object');
  assert.equal(
    JSON.stringify(r.body).includes(U.author.id),
    false,
    'the author id must not appear in the owner read'
  );

  // Nothing else about the response changed.
  assert.equal(r.body.isAnonymous, true);
  assert.equal(r.body.description, postBody(true).description);
});

test('LOC-8: every other reader — citizen, anonymous caller, moderator and govt on the public detail — gets the approximation', { skip: SKIP }, async () => {
  const readers = [
    ['anonymous caller', undefined],
    ['another citizen', mintToken(U.citizen2)],
    ['moderator', mintToken(U.mod)],
    ['admin', mintToken(U.admin)],
    ['in-jurisdiction govt (public detail endpoint)', mintToken(U.govtOdisha)]
  ];

  for (const [label, token] of readers) {
    const r = await api(`/posts/${U.postAnon.id}`, token ? { token } : {});
    assert.equal(r.status, 200, `${label}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.lat, APPROX_LAT, `${label}: sees the 2-dp latitude`);
    assert.equal(r.body.lng, APPROX_LNG, `${label}: sees the 2-dp longitude`);
    assert.equal(r.body.pincode, null, `${label}: sees no pincode`);
    assertNoExact(label, r.body);
    assert.equal(r.body.userId, null, `${label}: author identity still masked`);
  }

  // Government responses are approximate on EVERY route now: reading the
  // public detail endpoint and writing the operational status update both
  // serve the 2-dp approximation (final corrections 1 + 3) — see LOC-10.
  const govtDetail = await api(`/posts/${U.postAnon.id}`, { token: mintToken(U.govtOdisha) });
  assert.equal(govtDetail.body.lat, APPROX_LAT, 'govt read of the public detail stays approximate');
});

test('LOC-9: client-supplied identity parameters cannot bypass the ownership check', { skip: SKIP }, async () => {
  // Query parameters naming the owner (or anyone else) must have no effect:
  // ownership is derived exclusively from the verified token.
  const spoofOwner = await api(
    `/posts/${U.postAnon.id}?userId=${U.author.id}&owner=${U.author.id}&asUser=${U.author.id}&isOwner=true`,
    { token: mintToken(U.citizen2) }
  );
  assert.equal(spoofOwner.status, 200, JSON.stringify(spoofOwner.body));
  assert.equal(spoofOwner.body.lat, APPROX_LAT, 'spoofed owner params do not grant exact coordinates');
  assert.equal(spoofOwner.body.pincode, null, 'spoofed owner params do not grant the pincode');
  assert.equal(spoofOwner.body.userId, null, 'spoofed owner params do not unmask the author');
  assertNoExact('detail with spoofed owner query params', spoofOwner.body);

  const spoofAnon = await api(
    `/posts/${U.postAnon.id}?userId=${U.author.id}&owner=${U.author.id}`
  );
  assert.equal(spoofAnon.status, 200);
  assert.equal(spoofAnon.body.lat, APPROX_LAT, 'an unauthenticated caller with owner params stays approximate');
  assertNoExact('unauthenticated detail with spoofed owner query params', spoofAnon.body);

  // The body field is ignored on create too (asserted in LOC-1): the stored
  // author is the token owner. Re-verify the stored row here.
  const raw = await prisma.post.findUnique({
    where: { id: U.postAnon.id },
    select: { userId: true }
  });
  assert.equal(raw.userId, U.author.id, 'the stored author is never taken from the client');
});

// ===========================================================================
// §C — GOVERNMENT STATUS WORKFLOW: authorisation and the transaction are
// intact, but the response is APPROXIMATE for every audience (final
// corrections 1 + 3): no exact coordinates for a responder, none for an
// administrator, no pincode — exact location survives only for the owner
// reading their own report (§B, LOC-7).
// ===========================================================================
test('LOC-10: the operational status workflow succeeds in jurisdiction while the response stays APPROXIMATE', { skip: SKIP }, async () => {
  const deliveryUpload = await makePrivateUpload(U.govtOdisha.id);
  await govtEvent(U.postAnon.id, U.govtOdisha, { eventType: 'delivery_recorded', channel: 'registered_post', reference: 'LOC-10-DELIVERY', uploadId: deliveryUpload.id });
  await govtEvent(U.postAnon.id, U.govtOdisha, { eventType: 'acknowledged', note: 'Department received the report.' });
  const r = await api(`/govt/posts/${U.postAnon.id}/status`, {
    method: 'POST',
    token: mintToken(U.govtOdisha),
    body: { govtStatus: 'acknowledged', govtNote: 'Phase 1 location: dispatch' }
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  // CORRECTION 3: authentication + govt role + jurisdiction + operational
  // route all hold, and the responder STILL gets the 2-dp approximation —
  // the operational write is authorised, the precise point is not part of
  // its response.
  assert.equal(r.body.lat, APPROX_LAT, 'the responder receives the 2-dp latitude');
  assert.equal(r.body.lng, APPROX_LNG, 'the responder receives the 2-dp longitude');
  assert.equal(r.body.pincode, null, 'the responder receives no pincode');
  assertNoExact('govt status response (anonymous)', r.body);
  assertNoCoordinateAliases('govt status response (anonymous)', r.body);

  // Authorisation did NOT come along for free: identity stays masked.
  assert.equal(r.body.userId, null, 'the responder still does not learn who filed it');
  assert.equal(r.body.user, null, 'no nested author object');
  assert.equal(
    JSON.stringify(r.body).includes(U.author.id),
    false,
    'the author id must not appear in the operational response'
  );

  // The operational behaviour itself is intact (transaction untouched).
  assert.equal(r.body.id, U.postAnon.id);
  assert.equal(r.body.govtStatus, 'acknowledged', 'status update applied');
  assert.equal(r.body.govtNote, 'Phase 1 location: dispatch');
  assert.ok(r.body.govtStatusUpdatedAt, 'status timestamp returned');

  // The notification for the owner exists and carries no coordinates.
  const notif = await prisma.notification.findFirst({
    where: { userId: U.author.id, type: 'govt_update' }
  });
  assert.ok(notif, 'the owner is still notified');
  assertNoExact('govt_update notification payload', notif.data);

  // Response-only masking: the row keeps the exact stored point.
  const raw = await prisma.post.findUnique({
    where: { id: U.postAnon.id },
    select: { lat: true, lng: true, pincode: true }
  });
  assert.equal(raw.lat, EXACT_LAT, 'the database keeps the exact latitude');
  assert.equal(raw.lng, EXACT_LNG, 'the database keeps the exact longitude');
  assert.equal(raw.pincode, EXACT_PIN, 'the database keeps the exact pincode');
});

test('LOC-11: out-of-jurisdiction, unassigned, citizen and unauthenticated callers never reach exact coordinates', { skip: SKIP }, async () => {
  const attempts = [
    ['out-of-jurisdiction govt', mintToken(U.govtKerala), 403],
    ['unassigned govt', mintToken(U.govtUnassigned), 403],
    ['ordinary citizen', mintToken(U.author), 403],
    ['another citizen', mintToken(U.citizen2), 403],
    ['moderator', mintToken(U.mod), 403],
    ['unauthenticated', undefined, 401]
  ];

  for (const [label, token, expected] of attempts) {
    const r = await api(`/govt/posts/${U.postAnon.id}/status`, {
      method: 'POST',
      ...(token ? { token } : {}),
      body: { govtStatus: 'resolved' }
    });
    assert.equal(r.status, expected, `${label}: refused as before (${JSON.stringify(r.body)})`);
    assertNoExact(`${label} refusal body`, r.body);
    assert.equal(
      JSON.stringify(r.body).includes(String(EXACT_LAT)),
      false,
      `${label}: refusal body carries no coordinates`
    );
  }

  // The refusals must not have mutated the post.
  const row = await prisma.post.findUnique({
    where: { id: U.postAnon.id },
    select: { govtStatus: true, lat: true, lng: true }
  });
  assert.equal(row.govtStatus, 'acknowledged', 'refused calls did not change the status');
  assert.equal(row.lat, EXACT_LAT, 'refused calls did not change the coordinates');

  // The listing gate is unchanged too: an out-of-jurisdiction govt user and
  // a citizen cannot even browse the queue.
  const outsideList = await api('/govt/posts?state=Odisha', { token: mintToken(U.govtKerala) });
  assert.equal(outsideList.status, 403, 'out-of-jurisdiction listing still refused');
  assertNoExact('out-of-jurisdiction listing refusal body', outsideList.body);

  const citizenList = await api('/govt/posts', { token: mintToken(U.citizen2) });
  assert.equal(citizenList.status, 403, 'citizen listing still refused');
  assertNoExact('citizen listing refusal body', citizenList.body);
});

// ===========================================================================
// §D — NGO RESPONDER ACCESS: the backend cannot establish NGO authorisation,
// so exact coordinates must stay unavailable rather than be granted by a
// shortcut.
// ===========================================================================
test('LOC-12: no NGO responder capability exists — exact coordinates stay unavailable and no permission shortcut can be created', { skip: SKIP }, async () => {
  // (1) There is no NGO route at all: nothing to grant exact coordinates
  //     through, and inventing one would be a new access path, not a fix.
  const ngoRoute = await api('/ngo/posts');
  assert.equal(ngoRoute.status, 404, 'no NGO issue-discovery route exists');
  assertNoExact('404 body for /ngo/posts', ngoRoute.body);

  // (2) The role model has no NGO role: an admin cannot provision one, so
  //     no account can ever satisfy an "NGO representative" check.
  const roleAttempt = await api(`/admin/users/${U.citizen2.id}/role`, {
    method: 'POST',
    token: mintToken(U.admin),
    body: { role: 'ngo' }
  });
  assert.equal(roleAttempt.status, 400, 'the role allowlist refuses an NGO role');
  assert.match(roleAttempt.body.error, /invalid role/i);
  const afterRole = await prisma.user.findUnique({
    where: { id: U.citizen2.id },
    select: { role: true }
  });
  assert.equal(afterRole.role, 'user', 'the refused call did not change the role');

  // (3) There is no initiative / assignment / volunteer model to prove a
  //     relationship with an issue through, and no nested post objects in
  //     any of those responses (none exist).
  // (4) Consequently every existing route that could carry an anonymous
  //     post serves the APPROXIMATION — to citizens, moderators,
  //     administrators and government accounts alike (LOC-4, LOC-8,
  //     LOC-10).
  const feed = await api('/posts?state=Odisha&district=Bhubaneswar&limit=100');
  const feedRow = feed.body.find((p) => p.id === U.postAnon.id);
  assert.equal(feedRow.lat, APPROX_LAT, 'no route serves exact coordinates without an established relationship');

  // (5) Documented residual: since the final corrections, exact coordinates
  //     for an anonymous post are reachable ONLY as the authenticated owner
  //     reading their own report (LOC-7). No responder route, no
  //     administrator route and no browsing surface returns the precise
  //     point. Assert the public surfaces one final time.
  const detail = await api(`/posts/${U.postAnon.id}`);
  assert.equal(detail.body.lat, APPROX_LAT);
  const govtList = await api('/govt/posts?state=Odisha', { token: mintToken(U.govtOdisha) });
  const govtRow = govtList.body.find((p) => p.id === U.postAnon.id);
  assert.equal(govtRow.lat, APPROX_LAT, 'the govt queue never becomes the NGO shortcut');
});

// ===========================================================================
// INTEGRITY & COMPATIBILITY
// ===========================================================================
test('LOC-13: database coordinates remain numerically unchanged after every public read', { skip: SKIP }, async () => {
  // Reads already performed by LOC-1 … LOC-12 (feed, detail, create, govt
  // listing, moderation resolve, status update, refusals). The stored point
  // must be byte-for-byte what the fixtures wrote.
  const raw = await prisma.post.findUnique({ where: { id: U.postAnon.id } });
  assert.equal(raw.lat, EXACT_LAT, 'the stored latitude is untouched');
  assert.equal(raw.lng, EXACT_LNG, 'the stored longitude is untouched');
  assert.equal(raw.pincode, EXACT_PIN, 'the stored pincode is untouched');
  assert.deepEqual(
    { lat: raw.lat, lng: raw.lng, pincode: raw.pincode },
    baseline.anon,
    'the row is identical to the baseline captured at creation'
  );

  // And the non-anonymous fixture is equally untouched.
  const named = await prisma.post.findUnique({ where: { id: U.postNamed.id } });
  assert.equal(named.lat, EXACT_LAT);
  assert.equal(named.lng, EXACT_LNG);
  assert.equal(named.pincode, EXACT_PIN);

  // Repeated PUBLIC reads must not move anything either (no on-read
  // rounding, no jitter written back).
  for (let i = 0; i < 3; i += 1) {
    await api(`/posts/${U.postAnon.id}`);
    await api('/posts?state=Odisha&district=Bhubaneswar&limit=100');
  }
  const after = await prisma.post.findUnique({ where: { id: U.postAnon.id } });
  assert.deepEqual(
    { lat: after.lat, lng: after.lng, pincode: after.pincode },
    baseline.anon,
    'public reads never write to the row'
  );
});

test('LOC-14: repeated public requests return the SAME deterministic approximation', { skip: SKIP }, async () => {
  const seen = [];
  for (let i = 0; i < 3; i += 1) {
    const d = await api(`/posts/${U.postAnon.id}`);
    assert.equal(d.status, 200);
    seen.push({ lat: d.body.lat, lng: d.body.lng, pincode: d.body.pincode });

    const f = await api('/posts?state=Odisha&district=Bhubaneswar&limit=100');
    const row = f.body.find((p) => p.id === U.postAnon.id);
    assert.ok(row, 'fixture still in the feed');
    seen.push({ lat: row.lat, lng: row.lng, pincode: row.pincode });
  }

  for (const s of seen) {
    assert.deepEqual(
      s,
      { lat: APPROX_LAT, lng: APPROX_LNG, pincode: null },
      'the approximation is deterministic — no random offset, no per-request jitter'
    );
  }
  assert.deepEqual(seen[0], seen[seen.length - 1], 'first and last read agree');
});

test('LOC-15: non-anonymous behaviour, anonymity masking, jurisdiction and issue content are all unchanged', { skip: SKIP }, async () => {
  // Non-anonymous rows keep exact coordinates and the author id on every
  // surface (no silent behaviour change).
  const detail = await api(`/posts/${U.postNamed.id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.lat, EXACT_LAT, 'non-anonymous detail unchanged');
  assert.equal(detail.body.lng, EXACT_LNG, 'non-anonymous detail unchanged');
  assert.equal(detail.body.pincode, EXACT_PIN, 'non-anonymous pincode unchanged');
  assert.equal(detail.body.userId, U.author.id, 'non-anonymous author id unchanged');

  const feed = await api('/posts?state=Odisha&district=Bhubaneswar&limit=100');
  const namedRow = feed.body.find((p) => p.id === U.postNamed.id);
  assert.equal(namedRow.lat, EXACT_LAT, 'non-anonymous feed row unchanged');

  // Anonymity masking (Phase 1a) still holds alongside the location masking.
  const anonDetail = await api(`/posts/${U.postAnon.id}`);
  assert.equal(anonDetail.body.userId, null, 'author id still masked');
  assert.equal(anonDetail.body.user, null, 'nested author still masked');
  const anonFeedRow = feed.body.find((p) => p.id === U.postAnon.id);
  assert.equal(anonFeedRow.userId, null, 'feed still masks the author id');
  assert.equal(anonFeedRow.user, null, 'feed still masks the nested author');

  // Jurisdiction enforcement is untouched (re-asserted through the listing).
  const outside = await api('/govt/posts?state=Odisha', { token: mintToken(U.govtKerala) });
  assert.equal(outside.status, 403, 'out-of-jurisdiction listing still refused');
  const unassigned = await api('/govt/posts', { token: mintToken(U.govtUnassigned) });
  assert.equal(unassigned.status, 403, 'unassigned govt account still refused');

  // Issue content stays fully usable for discovery and mapping.
  assert.equal(anonDetail.body.description, postBody(true).description);
  assert.equal(anonDetail.body.category, 'road');
  assert.equal(anonDetail.body.state, 'Odisha');
  assert.equal(anonDetail.body.district, 'Bhubaneswar');
  assert.equal(typeof anonDetail.body.lat, 'number');
  assert.equal(typeof anonDetail.body.lng, 'number');
});

// ===========================================================================
// NEGATIVE CONTROLS — prove the assertions fail when the serializer is
// bypassed and the raw anonymous coordinates are served instead.
// ===========================================================================
test('LOC-16 negative control: WITHOUT the location serializer the raw row WOULD leak the exact point', { skip: SKIP }, async () => {
  // CONTROL: the payload res.json(post) used to emit (the untouched Prisma
  // row) really does carry the exact coordinates. Remove publicPostView() /
  // approximateLocation() from a response and the assertions below fail.
  const raw = await prisma.post.findUnique({ where: { id: U.postAnon.id } });
  assert.equal(raw.lat, EXACT_LAT, 'CONTROL: the raw row carries the exact latitude');
  assert.equal(raw.lng, EXACT_LNG, 'CONTROL: the raw row carries the exact longitude');
  assert.equal(raw.pincode, EXACT_PIN, 'CONTROL: the raw row carries the exact pincode');
  assert.equal(
    JSON.stringify(raw).includes(String(EXACT_LAT)),
    true,
    'CONTROL: serialising the raw row WOULD expose the exact coordinates'
  );

  // The same row, as served over HTTP by each public surface: gone.
  const surfaces = [];
  const detail = await api(`/posts/${U.postAnon.id}`);
  surfaces.push(['detail', detail.body]);
  const feed = await api('/posts?state=Odisha&district=Bhubaneswar&limit=100');
  surfaces.push(['feed row', feed.body.find((p) => p.id === U.postAnon.id)]);
  const govtList = await api('/govt/posts?state=Odisha', { token: mintToken(U.govtOdisha) });
  surfaces.push(['govt listing row', govtList.body.find((p) => p.id === U.postAnon.id)]);

  for (const [label, payload] of surfaces) {
    assert.ok(payload, `${label}: fixture present`);
    assert.equal(
      JSON.stringify(payload).includes(String(EXACT_LAT)),
      false,
      `CONTROL FAIL: ${label} served the raw coordinates — the serializer was bypassed`
    );
    assert.equal(
      JSON.stringify(payload).includes(EXACT_PIN),
      false,
      `CONTROL FAIL: ${label} served the exact pincode — the serializer was bypassed`
    );
    assert.equal(payload.lat, APPROX_LAT, `${label}: the served latitude is the approximation`);
    assertNoExact(label, payload);
  }

  // The delta between CONTROL and the served payloads IS the serializer's
  // work: identical row, opposite answers.
  assert.notEqual(raw.lat, detail.body.lat, 'raw and served coordinates differ — masking is real');
  assert.equal(detail.body.lat, APPROX_LAT);
});

test('LOC-17 negative control: error, 404 and validation bodies carry no coordinates at all', { skip: SKIP }, async () => {
  const bodies = [];

  const notFound = await api('/posts/00000000-0000-0000-0000-000000000000');
  assert.equal(notFound.status, 404);
  bodies.push(['404 detail', notFound.body]);

  const missingField = await api('/posts', {
    method: 'POST',
    token: mintToken(U.author),
    body: { description: 'no location' }
  });
  assert.equal(missingField.status, 400);
  bodies.push(['400 create (missing fields)', missingField.body]);

  const outsideIndia = await api('/posts', {
    method: 'POST',
    token: mintToken(U.author),
    body: postBody(true, { lat: 0, lng: 0 })
  });
  assert.equal(outsideIndia.status, 400);
  assert.match(outsideIndia.body.error, /inside India/i);
  bodies.push(['400 create (outside India)', outsideIndia.body]);

  const badPin = await api('/posts', {
    method: 'POST',
    token: mintToken(U.author),
    body: postBody(true, { pincode: '999', description: 'bad pin fixture' })
  });
  assert.equal(badPin.status, 400);
  bodies.push(['400 create (invalid pincode)', badPin.body]);

  const badPage = await api('/posts?limit=abc');
  assert.equal(badPage.status, 400);
  bodies.push(['400 feed (bad paging)', badPage.body]);

  for (const [label, payload] of bodies) {
    assertNoExact(label, payload);
    const serialized = JSON.stringify(payload ?? '');
    assert.equal(serialized.includes(EXACT_PIN), false, `${label}: no pincode`);
    assert.equal(serialized.includes(String(EXACT_LAT)), false, `${label}: no exact latitude`);
    assert.equal(serialized.includes(String(EXACT_LNG)), false, `${label}: no exact longitude`);
  }
});

// test/phase1.admin-location.integration.test.js — final correction 1:
// ADMINISTRATORS must not receive exact citizen coordinates automatically.
//
// The existing middleware lets an ADMIN through `govtOnly`, and the
// jurisdiction helper treats an admin as unrestricted. That is correct for
// MANAGEMENT access (an admin may browse any queue and act on any issue) but
// it must NOT be mistaken for a location permission: an admin reaching
// POST /govt/posts/:id/status used to be handed `exactLocation(...)` — the
// raw stored point — with no separate operational authorisation.
//
// Spawns the REAL API server (src/server.js) against the ISOLATED PostgreSQL
// test database and proves over HTTP that:
//
//   ADM-1  ADMIN management operations are unchanged (list any jurisdiction,
//          update any issue anywhere, manage users/jurisdiction) — the fix
//          must not weaken administrator access to unrelated operations.
//   ADM-2  ADMIN receives the 2-dp APPROXIMATION from the status-update
//          response and from the government listing.
//   ADM-3  No surface an admin can reach (feed, detail, govt listing,
//          status update) carries the exact point; moderation resolve
//          refuses an admin outright (it requires the literal moderator
//          role) and the moderator's own resolve response is approximate.
//   ADM-4  An ordinary in-jurisdiction responder keeps the intended
//          operational behaviour: the update commits, the owner is notified,
//          and the response is the same approximation.
//   ADM-5  Out-of-jurisdiction, unassigned, citizen, moderator and
//          unauthenticated callers stay forbidden (auth/jurisdiction not
//          weakened), and refusals leak nothing.
//   ADM-6  Citizens and moderators never receive exact coordinates, and the
//          DATABASE still stores the original point (response-only masking).
//
// Database safety: identical guard to the other integration suites — an
// explicit TEST_DATABASE_URL is required, unsafe/missing targets are a HARD
// FAILURE at load, the only skip case is an unreachable PostgreSQL, and
// `after()` deletes only rows this run created.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('child_process');
const path = require('path');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
require('dotenv').config();

const { assertSafeTestDatabase, prepareIntegrationDatabase } = require('./helpers/testDbGuard');

const REPO_ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.TEST_PORT_PHASE1_ADMIN || 4391);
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
  process.env.DATABASE_URL = TEST_DATABASE_URL;
}

const SKIP = dbOk ? false : plan.skipReason;
const prisma = dbOk ? require('../src/config/prisma') : null;

// ---------------------------------------------------------------------------
// The exact coordinates under protection.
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
  // Prefix 6 — every other suite uses 7/8/9, so unique-constraint collisions
  // are impossible even though this file runs serially with them.
  phoneCounter += 1;
  return '6' + crypto.randomInt(100000000, 1000000000);
}

// A PUBLIC upload row — POST /posts only accepts a public, generated upload
// path as its image (README §7.6.1), so fixtures need a real Upload row.
async function makePublicUpload(ownerId) {
  const storageName = `phase1-admin-${crypto.randomBytes(8).toString('hex')}.jpg`;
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
  const storageName = `phase1-admin-private-${crypto.randomBytes(8).toString('hex')}.jpg`;
  const row = await prisma.upload.create({
    data: { storageName, visibility: 'private', ownerId, mimeType: 'image/jpeg', sizeBytes: 1024 }
  });
  created.uploads.push(row.id);
  return row;
}

async function govtEvent(postId, user, body) {
  const result = await api(`/govt/posts/${postId}/events`, {
    method: 'POST', token: mintToken(user),
    body: { authorityName: 'Municipal Corporation', ...body }
  });
  assert.equal(result.status, 201, JSON.stringify(result.body));
  return result.body;
}

async function prepareAcknowledgement(postId, user) {
  const upload = await makePrivateUpload(user.id);
  await govtEvent(postId, user, { eventType: 'delivery_recorded', channel: 'registered_post', reference: 'ADM-DELIVERY-' + postId, uploadId: upload.id });
  await govtEvent(postId, user, { eventType: 'acknowledged', note: 'Department received the report.' });
}

async function prepareAction(postId, user) {
  await govtEvent(postId, user, { eventType: 'assigned', note: 'Assigned to field team.' });
  await govtEvent(postId, user, { eventType: 'action_reported', note: 'Field work completed.' });
}

async function makeUser(key, data) {
  const user = await prisma.user.create({
    data: { phone: nextPhone(), displayName: `Phase1Admin ${key}`, ...data }
  });
  created.users.push(user.id);
  U[key] = user;
  return user;
}

// requireKycVerified gates POST /moderation/report (the ADM-3 fixture), so
// the reporter needs a verified KYC row (the KYC pipeline itself is NOT
// under test here).
async function makeVerifiedKyc(userId, fullName) {
  const kyc = await prisma.userKyc.create({
    data: {
      userId,
      docType: 'pan',
      docHash: crypto.createHash('sha256').update(`phase1admin-${userId}`).digest('hex'),
      fullName: fullName || 'Phase1Admin Reporter',
      status: 'verified'
    }
  });
  created.kycs.push(kyc.id);
  return kyc;
}

// Direct-row fixtures: the per-user POST /posts write budget (10/min) belongs
// to the tests under test, not to test plumbing.
async function makePost(key, data) {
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
  await makeUser('citizen2', { defaultAnonymous: false });
  await makeUser('reporter', { defaultAnonymous: false });
  await makeUser('mod', { role: 'moderator' });
  await makeUser('admin', { role: 'admin' });
  await makeUser('govtOdisha', {
    role: 'govt', govtState: 'Odisha', govtDistrict: 'Bhubaneswar'
  });
  await makeUser('govtKerala', { role: 'govt', govtState: 'Kerala' });
  await makeUser('govtUnassigned', { role: 'govt' });

  await makeVerifiedKyc(U.reporter.id, 'Phase1Admin Reporter');

  U.authorUpload = await makePublicUpload(U.author.id);

  await makePost('postAnon', {
    description: 'Phase 1 admin-location fixture issue',
    isAnonymous: true
  });
  await makePost('postNamed', {
    description: 'Phase 1 admin-location named fixture',
    isAnonymous: false
  });
  await makePost('postResponder', {
    description: 'Phase 1 admin-location responder lifecycle fixture',
    isAnonymous: true
  });
  await makePost('postAdminStatus', {
    description: 'Phase 1 admin-location admin status response fixture',
    isAnonymous: true
  });
  // A second state: the admin may act on it, an Odisha responder may not.
  await makePost('postKerala', {
    description: 'Phase 1 admin-location cross-state fixture',
    state: 'Kerala',
    district: 'Ernakulam',
    isAnonymous: true
  });
}

// ===========================================================================
// Payload-wide scan for the exact coordinates under ANY key name, at ANY
// depth (same teeth as the location suite): renaming `lat` to `latitude`,
// `coordinates[0]` or `geo.point` cannot hide 20.2961, and no string may
// carry the exact pincode.
// ===========================================================================
const COORD_KEY_RE = /lat|lng|lon|coord|geo|point|location/i;

function walkLeaves(node, at, visit) {
  if (node === null || node === undefined) return;
  if (Array.isArray(node)) {
    node.forEach((v, i) => walkLeaves(v, `${at}[${i}]`, visit));
    return;
  }
  if (typeof node !== 'object') return;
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
    if (COORD_KEY_RE.test(key) && /\d/.test(value)) {
      leaks.push(`${at} = "${value}" (coordinate-shaped value under key "${key}")`);
    }
  };
  walkLeaves(payload, '$', visit);
  return leaks;
}

function assertNoExact(label, payload) {
  const leaks = findExactLocationLeaks(payload);
  assert.deepEqual(leaks, [], `${label} must not carry exact coordinates:\n  ${leaks.join('\n  ')}`);
}

function assertNoCoordinateAliases(label, payload) {
  const aliases = [];
  walkLeaves(payload, '$', (key, value, at) => {
    if (typeof value === 'number' && COORD_KEY_RE.test(key) && key !== 'lat' && key !== 'lng') {
      aliases.push(`${at} = ${value}`);
    }
  });
  assert.deepEqual(aliases, [], `${label} must not introduce alternate coordinate fields`);
}

function assertApproximate(label, payload) {
  assert.equal(payload.lat, APPROX_LAT, `${label}: 2-dp latitude`);
  assert.equal(payload.lng, APPROX_LNG, `${label}: 2-dp longitude`);
  assert.equal(payload.pincode, null, `${label}: no pincode`);
  assertNoExact(label, payload);
  assertNoCoordinateAliases(label, payload);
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
  baseline.anon = { lat: U.postAnon.lat, lng: U.postAnon.lng, pincode: U.postAnon.pincode };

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

  const del = async (model, ids) => {
    for (const id of ids) {
      await prisma[model].deleteMany({ where: { id } }).catch(() => {});
    }
  };
  await prisma.notification
    .deleteMany({ where: { userId: { in: created.users } } })
    .catch(() => {});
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
// ADM-1 — administrator MANAGEMENT access is unchanged
// ===========================================================================
test('ADM-1: ADMIN government management operations still work (unrestricted queue, cross-state update, user administration)', { skip: SKIP }, async () => {
  // (a) The admin queue is unrestricted: no state query needed, every issue
  //     is visible — including one outside any Odisha assignment.
  const list = await api('/govt/posts', { token: mintToken(U.admin) });
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.ok(Array.isArray(list.body), 'admin listing is an array');
  const ids = list.body.map((p) => p.id);
  assert.ok(ids.includes(U.postAnon.id), 'admin sees the Odisha issue');
  assert.ok(ids.includes(U.postKerala.id), 'admin sees the cross-state issue');

  // (b) The admin may act on a post OUTSIDE every govt assignment — the
  //     jurisdiction bypass for management is deliberately preserved.
  await prepareAcknowledgement(U.postKerala.id, U.admin);
  const crossState = await api(`/govt/posts/${U.postKerala.id}/status`, {
    method: 'POST',
    token: mintToken(U.admin),
    body: { govtStatus: 'acknowledged', govtNote: 'admin cross-state fixture' }
  });
  assert.equal(crossState.status, 200, JSON.stringify(crossState.body));
  assert.equal(crossState.body.govtStatus, 'acknowledged', 'cross-state update applied');

  // (c) User administration endpoints still respond (role + jurisdiction).
  const role = await api(`/admin/users/${U.citizen2.id}/role`, {
    method: 'POST',
    token: mintToken(U.admin),
    body: { role: 'user' } // same role it already has — no fixture mutation
  });
  assert.equal(role.status, 200, JSON.stringify(role.body));
  assert.equal(role.body.role, 'user');

  const jurisdiction = await api(`/admin/users/${U.govtOdisha.id}/jurisdiction`, {
    method: 'POST',
    token: mintToken(U.admin),
    body: { govtState: 'Odisha', govtDistrict: 'Bhubaneswar' } // unchanged values
  });
  assert.equal(jurisdiction.status, 200, JSON.stringify(jurisdiction.body));
  assert.equal(jurisdiction.body.govtState, 'Odisha');
  assert.equal(jurisdiction.body.govtDistrict, 'Bhubaneswar');

  const users = await api('/admin/users', { token: mintToken(U.admin) });
  assert.equal(users.status, 200, JSON.stringify(users.body));
  assert.ok(Array.isArray(users.body) && users.body.length >= 8, 'admin user list works');

  // (d) Control: none of that generosity extends to a NON-admin responder —
  //     the unrestricted behaviour is still admin-only.
  const outsideForGovt = await api(`/govt/posts/${U.postKerala.id}/status`, {
    method: 'POST',
    token: mintToken(U.govtOdisha),
    body: { govtStatus: 'acknowledged' }
  });
  assert.equal(outsideForGovt.status, 403, 'an Odisha responder still cannot act on Kerala');
});

// ===========================================================================
// ADM-2 — the correction: ADMIN reads APPROXIMATE coordinates
// ===========================================================================
test('ADM-2: ADMIN receives approximate coordinates from the status-update response and the government listing', { skip: SKIP }, async () => {
  await prepareAcknowledgement(U.postAnon.id, U.admin);
  const acknowledged = await api(`/govt/posts/${U.postAnon.id}/status`, { method: 'POST', token: mintToken(U.admin), body: { govtStatus: 'acknowledged' } });
  assert.equal(acknowledged.status, 200, JSON.stringify(acknowledged.body));
  await prepareAction(U.postAnon.id, U.admin);
  const r = await api(`/govt/posts/${U.postAnon.id}/status`, {
    method: 'POST',
    token: mintToken(U.admin),
    body: { govtStatus: 'in_progress', govtNote: 'admin fixture' }
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  // The correction under test: govtOnly admits the admin, but the response
  // is serialised like every other browsing surface — 2-dp, no pincode, no
  // exact value anywhere, no alternate coordinate field.
  assertApproximate('admin status response (anonymous)', r.body);

  // Identity still masked, operational fields intact.
  assert.equal(r.body.userId, null, 'admin does not learn the author id');
  assert.equal(r.body.user, null, 'no nested author object');
  assert.equal(r.body.id, U.postAnon.id);
  assert.equal(r.body.govtStatus, 'in_progress', 'status update applied');
  assert.equal(r.body.govtNote, 'admin fixture');
  assert.ok(r.body.govtStatusUpdatedAt, 'status timestamp returned');

  // The admin's QUEUE view is equally approximate.
  const list = await api('/govt/posts', { token: mintToken(U.admin) });
  assert.equal(list.status, 200);
  const row = list.body.find((p) => p.id === U.postAnon.id);
  assert.ok(row, 'anonymous fixture in the admin queue');
  assertApproximate('admin govt listing row (anonymous)', row);

  // Response-only: the row keeps the exact point.
  const raw = await prisma.post.findUnique({
    where: { id: U.postAnon.id },
    select: { lat: true, lng: true, pincode: true }
  });
  assert.equal(raw.lat, EXACT_LAT, 'the database keeps the exact latitude');
  assert.equal(raw.lng, EXACT_LNG, 'the database keeps the exact longitude');
  assert.equal(raw.pincode, EXACT_PIN, 'the database keeps the exact pincode');
});

// ===========================================================================
// ADM-3 — no surface reachable by an admin carries the exact point
// ===========================================================================
test('ADM-3: every surface an ADMIN can reach (feed, detail, listing, status) stays approximate, and moderation resolve refuses the admin outright', { skip: SKIP }, async () => {
  const surfaces = [];

  const feed = await api('/posts?state=Odisha&district=Bhubaneswar&limit=100');
  assert.equal(feed.status, 200);
  surfaces.push(['admin: public feed row', feed.body.find((p) => p.id === U.postAnon.id)]);

  const detail = await api(`/posts/${U.postAnon.id}`, { token: mintToken(U.admin) });
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  surfaces.push(['admin: post detail', detail.body]);

  const list = await api('/govt/posts', { token: mintToken(U.admin) });
  assert.equal(list.status, 200);
  surfaces.push(['admin: govt listing row', list.body.find((p) => p.id === U.postAnon.id)]);

  await prepareAcknowledgement(U.postAdminStatus.id, U.admin);
  const status = await api(`/govt/posts/${U.postAdminStatus.id}/status`, {
    method: 'POST',
    token: mintToken(U.admin),
    body: { govtStatus: 'acknowledged' }
  });
  assert.equal(status.status, 200, JSON.stringify(status.body));
  surfaces.push(['admin: status response', status.body]);

  // The moderation resolve route requires the LITERAL moderator role
  // (requireRole('MODERATOR') compares the DB role field), which an
  // administrator does not hold — so this surface is not admin-reachable at
  // all. Assert the refusal (and that it leaks nothing) rather than pretend
  // the admin passes, then sweep the surface through the fixture moderator,
  // the only audience that can reach it.
  const target = await prisma.post.create({
    data: {
      userId: U.author.id,
      imageUrl: `/files/${U.authorUpload.storageName}`,
      description: 'Phase 1 admin moderation fixture',
      category: 'road',
      state: 'Odisha',
      district: 'Bhubaneswar',
      status: 'active',
      lat: EXACT_LAT,
      lng: EXACT_LNG,
      pincode: EXACT_PIN,
      isAnonymous: true
    }
  });
  created.posts.push(target.id);
  const rep = await api('/moderation/report', {
    method: 'POST',
    token: mintToken(U.reporter),
    body: { targetType: 'post', targetId: target.id, reasonCode: 'spam', reasonText: 'admin fixture' }
  });
  assert.equal(rep.status, 200, JSON.stringify(rep.body));
  created.reports.push(rep.body.id);

  const adminResolve = await api(`/moderation/reports/${rep.body.id}/resolve`, {
    method: 'POST',
    token: mintToken(U.admin),
    body: { action: 'approve_post', note: 'admin fixture' }
  });
  assert.equal(adminResolve.status, 403, 'an admin is not a moderator — no resolve side door');
  assertNoExact('admin moderation resolve refusal body', adminResolve.body);
  assert.equal(
    JSON.stringify(adminResolve.body).includes(String(EXACT_LAT)),
    false,
    'the refusal carries no coordinates'
  );
  const stillPending = await prisma.report.findUnique({
    where: { id: rep.body.id },
    select: { status: true }
  });
  assert.equal(stillPending.status, 'pending', 'the refused resolve claimed nothing');

  const resolve = await api(`/moderation/reports/${rep.body.id}/resolve`, {
    method: 'POST',
    token: mintToken(U.mod),
    body: { action: 'approve_post', note: 'admin fixture' }
  });
  assert.equal(resolve.status, 200, JSON.stringify(resolve.body));
  surfaces.push(['moderator: moderation resolve targetUpdated', resolve.body.targetUpdated]);

  for (const [label, payload] of surfaces) {
    assert.ok(payload, `${label}: payload present`);
    assertApproximate(label, payload);
    assert.equal(payload.userId, null, `${label}: author identity masked`);
  }
});

// ===========================================================================
// ADM-4 — an ordinary in-jurisdiction responder keeps operational behaviour
// ===========================================================================
test('ADM-4: an in-jurisdiction government responder still performs the update and is notified-on-behalf-of the owner, with an approximate response', { skip: SKIP }, async () => {
  await prepareAcknowledgement(U.postResponder.id, U.govtOdisha);
  const acknowledged = await api(`/govt/posts/${U.postResponder.id}/status`, { method: 'POST', token: mintToken(U.govtOdisha), body: { govtStatus: 'acknowledged' } });
  assert.equal(acknowledged.status, 200, JSON.stringify(acknowledged.body));
  await prepareAction(U.postResponder.id, U.govtOdisha);
  const inProgress = await api(`/govt/posts/${U.postResponder.id}/status`, { method: 'POST', token: mintToken(U.govtOdisha), body: { govtStatus: 'in_progress' } });
  assert.equal(inProgress.status, 200, JSON.stringify(inProgress.body));
  const resolutionUpload = await makePrivateUpload(U.govtOdisha.id);
  await govtEvent(U.postResponder.id, U.govtOdisha, { eventType: 'resolution_reported', note: 'The issue has been fixed.', uploadId: resolutionUpload.id });
  const r = await api(`/govt/posts/${U.postResponder.id}/status`, {
    method: 'POST',
    token: mintToken(U.govtOdisha),
    body: { govtStatus: 'pending_verification', govtNote: 'dispatched' }
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  // Operational behaviour intact…
  assert.equal(r.body.govtStatus, 'pending_verification', 'resolution submitted for independent review');
  assert.equal(r.body.govtNote, 'dispatched');
  assert.ok(r.body.govtStatusUpdatedAt, 'status timestamp returned');
  assert.equal(r.body.id, U.postResponder.id);
  assert.equal(r.body.isAnonymous, true);

  // …but the response is the same approximation everyone else gets
  // (final correction 3): no exact coordinates, no pincode, masked author.
  assertApproximate('in-jurisdiction responder status response', r.body);
  assert.equal(r.body.userId, null, 'responder does not learn the author id');

  // The owner is notified after the committed transaction. Earlier tests
  // in this suite also updated this post, so select THIS update's
  // notification by its payload (status + post), not by insertion order.
  const notif = await prisma.notification.findFirst({
    where: {
      userId: U.author.id,
      type: 'govt_update',
      AND: [
        { data: { path: ['postId'], equals: U.postResponder.id } },
        { data: { path: ['govtStatus'], equals: 'pending_verification' } }
      ]
    }
  });
  assert.ok(notif, 'the real owner is notified of the committed status');
  assert.match(notif.message, /pending_verification/, 'notification reflects the committed status');
  const leaks = findExactLocationLeaks(notif.data);
  assert.deepEqual(leaks, [], `notification payload must not carry coordinates: ${leaks.join(', ')}`);
});

// ===========================================================================
// ADM-5 — authorisation is NOT weakened
// ===========================================================================
test('ADM-5: out-of-jurisdiction, unassigned, citizen, moderator and unauthenticated callers remain forbidden and leak nothing', { skip: SKIP }, async () => {
  const attempts = [
    ['out-of-jurisdiction govt', mintToken(U.govtKerala), 403],
    ['unassigned govt', mintToken(U.govtUnassigned), 403],
    ['ordinary citizen', mintToken(U.citizen2), 403],
    ['another citizen (post author)', mintToken(U.author), 403],
    ['moderator', mintToken(U.mod), 403],
    ['unauthenticated', undefined, 401]
  ];

  for (const [label, token, expected] of attempts) {
    const r = await api(`/govt/posts/${U.postResponder.id}/status`, {
      method: 'POST',
      ...(token ? { token } : {}),
      body: { govtStatus: 'rejected', govtNote: 'Rejected by authority' }
    });
    assert.equal(r.status, expected, `${label}: refused as before (${JSON.stringify(r.body)})`);
    assertNoExact(`${label} refusal body`, r.body);
    assert.equal(
      JSON.stringify(r.body).includes(String(EXACT_LAT)),
      false,
      `${label}: refusal body carries no coordinates`
    );
  }

  // The listing gate is unchanged too.
  const outsideList = await api('/govt/posts?state=Odisha', { token: mintToken(U.govtKerala) });
  assert.equal(outsideList.status, 403, 'out-of-jurisdiction listing still refused');
  const citizenList = await api('/govt/posts', { token: mintToken(U.citizen2) });
  assert.equal(citizenList.status, 403, 'citizen listing still refused');
  const modList = await api('/govt/posts', { token: mintToken(U.mod) });
  assert.equal(modList.status, 403, 'moderator listing still refused');

  // None of the refusals mutated the post (status is still ADM-4's commit).
  const row = await prisma.post.findUnique({
    where: { id: U.postResponder.id },
    select: { govtStatus: true, lat: true, lng: true }
  });
  assert.equal(row.govtStatus, 'pending_verification', 'refused calls did not change the status');
  assert.equal(row.lat, EXACT_LAT, 'refused calls did not change the coordinates');
});

// ===========================================================================
// ADM-6 — citizens/moderators stay approximate, the DB keeps the real point
// ===========================================================================
test('ADM-6: ordinary citizens and moderators never receive exact coordinates and the database retains the original point', { skip: SKIP }, async () => {
  const readers = [
    ['anonymous caller', undefined],
    ['another citizen', mintToken(U.citizen2)],
    ['moderator', mintToken(U.mod)],
    ['in-jurisdiction govt', mintToken(U.govtOdisha)]
  ];

  for (const [label, token] of readers) {
    const r = await api(`/posts/${U.postAnon.id}`, token ? { token } : {});
    assert.equal(r.status, 200, `${label}: ${JSON.stringify(r.body)}`);
    assertApproximate(`${label} detail`, r.body);
    assert.equal(r.body.userId, null, `${label}: author identity masked`);
  }

  const feed = await api('/posts?state=Odisha&district=Bhubaneswar&limit=100');
  assert.equal(feed.status, 200);
  const anonRow = feed.body.find((p) => p.id === U.postAnon.id);
  assertApproximate('public feed row (anonymous)', anonRow);

  // DATABASE INTEGRITY: every response above was a fresh object — the stored
  // row is still exactly what the fixture wrote.
  const raw = await prisma.post.findUnique({ where: { id: U.postAnon.id } });
  assert.equal(raw.lat, EXACT_LAT, 'the stored latitude is untouched');
  assert.equal(raw.lng, EXACT_LNG, 'the stored longitude is untouched');
  assert.equal(raw.pincode, EXACT_PIN, 'the stored pincode is untouched');
  assert.deepEqual(
    { lat: raw.lat, lng: raw.lng, pincode: raw.pincode },
    baseline.anon,
    'the row is identical to the baseline captured at creation'
  );

  // Non-anonymous compatibility is untouched (no behaviour change for named
  // posts on any surface).
  const named = await api(`/posts/${U.postNamed.id}`, { token: mintToken(U.citizen2) });
  assert.equal(named.status, 200);
  assert.equal(named.body.lat, EXACT_LAT, 'non-anonymous detail unchanged');
  assert.equal(named.body.lng, EXACT_LNG, 'non-anonymous detail unchanged');
  assert.equal(named.body.pincode, EXACT_PIN, 'non-anonymous pincode unchanged');
});

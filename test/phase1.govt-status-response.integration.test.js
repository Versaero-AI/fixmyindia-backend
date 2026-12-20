// test/phase1.govt-status-response.integration.test.js — final correction 3:
// the government status-update RESPONSE must be APPROXIMATE — no exact
// lat/lng, no exact pincode, author identity masked — while the operational
// transaction (status, note, timestamp, owner notification) stays intact and
// non-anonymous compatibility is unchanged.
//
// Spawns the REAL API server (src/server.js) against the ISOLATED PostgreSQL
// test database and exercises POST /govt/posts/:id/status over HTTP. Every
// payload assertion is made against the actual JSON response, with a
// payload-wide scan (any key name, any depth) so renaming `lat` to
// `latitude`, `coordinates[0]` or `geo.point` cannot hide the value 20.2961.
//
//   GSR-1  an in-jurisdiction responder updates an ANONYMOUS issue: 200,
//          response carries only the 2-dp approximation (no pincode, no
//          coordinate aliases), identity stays masked, the operational
//          fields (govtStatus / govtNote / govtStatusUpdatedAt) are present,
//          the REAL owner is notified (never the responder), and the
//          database keeps the exact point.
//   GSR-2  non-anonymous compatibility: the same update on a NAMED issue
//          returns exact lat/lng/pincode and the author id, exactly as
//          before — the correction narrows anonymous responses only.
//   GSR-3  forbidden callers (out-of-jurisdiction, unassigned, citizen,
//          moderator, unauthenticated) stay refused, leak no coordinates in
//          any refusal body, create no notification and change no status.
//   GSR-4  request semantics unchanged: an invalid govtStatus is a 400 that
//          mutates nothing, and omitting the optional govtNote stores and
//          returns null (response, row and notification agree).
//
// This suite deliberately does NOT re-test administrator behaviour (covered
// by test/phase1.admin-location.integration.test.js) nor the other reading
// surfaces (test/phase1.location-privacy.integration.test.js): it is the
// focused regression group for the status-response contract itself.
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
const PORT = Number(process.env.TEST_PORT_PHASE1_GOVT_STATUS || 4393);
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
// The exact coordinates under protection. Every refusal/response assertion is
// phrased against these three values.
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

const created = { users: [], posts: [], uploads: [], notifications: [] };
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
  return { status: res.status, body: json, raw: null };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

let phoneCounter = 0;
function nextPhone() {
  // Prefix 4 — every other suite uses 6/7/8/9.
  phoneCounter += 1;
  return '4' + crypto.randomInt(100000000, 1000000000);
}

async function makeUser(key, data) {
  const user = await prisma.user.create({
    data: { phone: nextPhone(), displayName: `Phase1Gsr ${key}`, ...data }
  });
  created.users.push(user.id);
  U[key] = user;
  return user;
}

// A PUBLIC upload row — posts reference an image path, and the fixture rows
// follow the same shape POST /posts would produce (README §7.6.1).
async function makePublicUpload(ownerId) {
  const storageName = `phase1-gsr-${crypto.randomBytes(8).toString('hex')}.jpg`;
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
  const storageName = `phase1-gsr-private-${crypto.randomBytes(8).toString('hex')}.jpg`;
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

async function prepareDeliveryAndAcknowledgement(postId, user) {
  const upload = await makePrivateUpload(user.id);
  await govtEvent(postId, user, {
    eventType: 'delivery_recorded',
    channel: 'registered_post',
    reference: 'GSR-DELIVERY-' + postId,
    uploadId: upload.id
  });
  await govtEvent(postId, user, { eventType: 'acknowledged', note: 'Department received the report.' });
}

async function prepareActionReported(postId, user) {
  await govtEvent(postId, user, { eventType: 'assigned', note: 'Assigned to field team.' });
  await govtEvent(postId, user, { eventType: 'action_reported', note: 'Field work completed.' });
}

// Direct-row fixtures: the per-user POST /posts write budget (10/min) belongs
// to the tests under test, not to test plumbing. Each test gets its OWN post
// so no assertion depends on another test's write order.
async function makePost(key, data) {
  const row = await prisma.post.create({
    data: {
      userId: U.author.id,
      imageUrl: `/files/${U.authorUpload.storageName}`,
      description: `Phase 1 GSR fixture ${key}`,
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
  await makeUser('mod', { role: 'moderator' });
  await makeUser('govtOdisha', {
    role: 'govt', govtState: 'Odisha', govtDistrict: 'Bhubaneswar'
  });
  await makeUser('govtKerala', { role: 'govt', govtState: 'Kerala' });
  await makeUser('govtUnassigned', { role: 'govt' });

  U.authorUpload = await makePublicUpload(U.author.id);

  // One post per test — no cross-test status coupling.
  await makePost('postAnon', { isAnonymous: true });
  await makePost('postNamed', { isAnonymous: false });
  await makePost('postGuard', { isAnonymous: true });
  await makePost('postNoNote', { isAnonymous: true });
}

// ===========================================================================
// Payload-wide scan for the exact coordinates under ANY key name, at ANY
// depth — the same teeth-checking scanner as the location-privacy suite.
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
    if (COORD_KEY_RE.test(key) && /[\d]/.test(value)) {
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

// The owner's govt_update notifications for one post.
async function ownerNotifications(postId) {
  return prisma.notification.findMany({
    where: { userId: U.author.id, type: 'govt_update' },
    orderBy: { createdAt: 'desc' }
  }).then((rows) => rows.filter((n) => n.data && n.data.postId === postId));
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

  const del = async (model, ids) => {
    for (const id of ids) {
      await prisma[model].deleteMany({ where: { id } }).catch(() => {});
    }
  };
  // Notifications created by the status route for users this run made.
  await prisma.notification
    .deleteMany({ where: { userId: { in: created.users } } })
    .catch(() => {});
  // ModerationAction keeps a restrictive FK to its moderator. Clear the
  // audit rows created by this fixture before deleting the test users.
  await prisma.moderationAction
    .deleteMany({ where: { moderatorId: { in: created.users } } })
    .catch(() => {});
  await del('post', created.posts);
  await del('upload', created.uploads);
  await del('user', created.users);
});

// ===========================================================================
// GSR-1 — anonymous issue: approximate response, full operational workflow
// ===========================================================================
test('GSR-1: an in-jurisdiction responder updates an anonymous issue — the response is approximate-only while the transaction and owner notification stay intact', { skip: SKIP }, async () => {
  await prepareDeliveryAndAcknowledgement(U.postAnon.id, U.govtOdisha);
  const r = await api(`/govt/posts/${U.postAnon.id}/status`, {
    method: 'POST',
    token: mintToken(U.govtOdisha),
    body: { govtStatus: 'acknowledged', govtNote: 'GSR fixture: dispatch crew assigned' }
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  // CORRECTION 3: the write is authorised, but the RESPONSE carries only the
  // 2-dp approximation — no exact point, no pincode, no alternate field.
  assert.equal(r.body.lat, APPROX_LAT, 'the responder receives the 2-dp latitude');
  assert.equal(r.body.lng, APPROX_LNG, 'the responder receives the 2-dp longitude');
  assert.equal(r.body.pincode, null, 'the responder receives no pincode');
  assert.notEqual(r.body.lat, EXACT_LAT, 'the exact latitude is NOT in the response');
  assert.notEqual(r.body.lng, EXACT_LNG, 'the exact longitude is NOT in the response');
  assertNoExact('govt status response (anonymous)', r.body);
  assertNoCoordinateAliases('govt status response (anonymous)', r.body);

  // Identity stays masked — authorisation must not re-identify the author.
  assert.equal(r.body.userId, null, 'the responder does not learn who filed it');
  assert.equal(r.body.user, null, 'no nested author object');
  assert.equal(
    JSON.stringify(r.body).includes(U.author.id),
    false,
    'the author id must not appear anywhere in the operational response'
  );

  // The operational workflow itself is complete (transaction untouched).
  assert.equal(r.body.id, U.postAnon.id);
  assert.equal(r.body.govtStatus, 'acknowledged', 'status update applied');
  assert.equal(r.body.govtNote, 'GSR fixture: dispatch crew assigned', 'note echoed');
  assert.ok(r.body.govtStatusUpdatedAt, 'status timestamp returned');
  assert.equal(r.body.state, 'Odisha', 'broad geography preserved');
  assert.equal(r.body.district, 'Bhubaneswar', 'broad geography preserved');

  // The notification reaches the REAL owner — never the responder.
  const notifs = await ownerNotifications(U.postAnon.id);
  assert.equal(notifs.length, 1, 'exactly one owner notification for this post');
  const notif = notifs[0];
  assert.equal(notif.userId, U.author.id, 'the notification belongs to the post owner');
  assert.equal(notif.data.govtStatus, 'acknowledged', 'notification carries the new status');
  assert.equal(notif.data.govtNote, 'GSR fixture: dispatch crew assigned');
  assertNoExact('govt_update notification payload', notif.data);
  assert.equal(
    notif.data.actorId,
    U.govtOdisha.id,
    'the responder is recorded as the notification actor, not the recipient'
  );
  assert.notEqual(notif.userId, U.govtOdisha.id, 'the responder is not the notification recipient');
  const responderNotifs = await prisma.notification.count({
    where: { userId: U.govtOdisha.id, type: 'govt_update' }
  });
  assert.equal(responderNotifs, 0, 'the responder receives no owner notification');

  // Response-only masking: the row keeps the exact stored point.
  const raw = await prisma.post.findUnique({
    where: { id: U.postAnon.id },
    select: { lat: true, lng: true, pincode: true, govtStatus: true, govtNote: true }
  });
  assert.equal(raw.lat, EXACT_LAT, 'the database keeps the exact latitude');
  assert.equal(raw.lng, EXACT_LNG, 'the database keeps the exact longitude');
  assert.equal(raw.pincode, EXACT_PIN, 'the database keeps the exact pincode');
  assert.equal(raw.govtStatus, 'acknowledged', 'the status change committed');
});

// ===========================================================================
// GSR-2 — non-anonymous compatibility unchanged
// ===========================================================================
test('GSR-2: a NAMED issue keeps the pre-correction response — exact coordinates, pincode and author id all preserved', { skip: SKIP }, async () => {
  await prepareDeliveryAndAcknowledgement(U.postNamed.id, U.govtOdisha);
  const acknowledged = await api(`/govt/posts/${U.postNamed.id}/status`, { method: 'POST', token: mintToken(U.govtOdisha), body: { govtStatus: 'acknowledged', govtNote: 'Received' } });
  assert.equal(acknowledged.status, 200, JSON.stringify(acknowledged.body));
  await prepareActionReported(U.postNamed.id, U.govtOdisha);
  const r = await api(`/govt/posts/${U.postNamed.id}/status`, {
    method: 'POST',
    token: mintToken(U.govtOdisha),
    body: { govtStatus: 'in_progress', govtNote: 'GSR fixture: crew en route' }
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  // Existing behaviour for non-anonymous posts is byte-for-byte unchanged:
  // the author disclosed the location, so the responder keeps the exact
  // point and the pincode.
  assert.equal(r.body.lat, EXACT_LAT, 'non-anonymous response keeps the exact latitude');
  assert.equal(r.body.lng, EXACT_LNG, 'non-anonymous response keeps the exact longitude');
  assert.equal(r.body.pincode, EXACT_PIN, 'non-anonymous pincode unchanged');
  assert.equal(r.body.userId, U.author.id, 'non-anonymous author id unchanged');
  assert.equal(r.body.isAnonymous, false);

  // Operational workflow identical to the anonymous path.
  assert.equal(r.body.id, U.postNamed.id);
  assert.equal(r.body.govtStatus, 'in_progress');
  assert.equal(r.body.govtNote, 'GSR fixture: crew en route');
  assert.ok(r.body.govtStatusUpdatedAt, 'status timestamp returned');

  const notifs = await ownerNotifications(U.postNamed.id);
  assert.equal(notifs.length, 2, 'the owner is notified for acknowledgement and progress');
  assert.equal(notifs[0].data.govtStatus, 'in_progress');

  const raw = await prisma.post.findUnique({
    where: { id: U.postNamed.id },
    select: { lat: true, lng: true, pincode: true, govtStatus: true }
  });
  assert.deepEqual(
    { lat: raw.lat, lng: raw.lng, pincode: raw.pincode },
    { lat: EXACT_LAT, lng: EXACT_LNG, pincode: EXACT_PIN },
    'database unchanged for the named issue'
  );
  assert.equal(raw.govtStatus, 'in_progress', 'the status change committed');
});

// ===========================================================================
// GSR-3 — forbidden callers stay refused and leak nothing
// ===========================================================================
test('GSR-3: out-of-jurisdiction, unassigned, citizen, moderator and unauthenticated callers are refused without coordinates, notifications or status changes', { skip: SKIP }, async () => {
  const guardBefore = await prisma.post.findUnique({
    where: { id: U.postGuard.id },
    select: { govtStatus: true, govtNote: true, lat: true, lng: true, pincode: true }
  });
  assert.equal(guardBefore.govtStatus, 'none', 'fixture starts with the default status');

  const attempts = [
    ['out-of-jurisdiction govt', mintToken(U.govtKerala), 403],
    ['unassigned govt', mintToken(U.govtUnassigned), 403],
    ['ordinary citizen', mintToken(U.author), 403],
    ['another citizen', mintToken(U.citizen2), 403],
    ['moderator', mintToken(U.mod), 403],
    ['unauthenticated', undefined, 401]
  ];

  for (const [label, token, expected] of attempts) {
    const r = await api(`/govt/posts/${U.postGuard.id}/status`, {
      method: 'POST',
      ...(token ? { token } : {}),
      body: { govtStatus: 'resolved', govtNote: 'GSR fixture: forbidden attempt' }
    });
    assert.equal(r.status, expected, `${label}: refused as before (${JSON.stringify(r.body)})`);
    assertNoExact(`${label} refusal body`, r.body);
    assert.equal(
      JSON.stringify(r.body).includes(String(EXACT_LAT)),
      false,
      `${label}: refusal body carries no coordinates`
    );
    assert.equal(
      JSON.stringify(r.body).includes(EXACT_PIN),
      false,
      `${label}: refusal body carries no pincode`
    );
  }

  // The refusals changed nothing: status, note, coordinates untouched and no
  // owner notification created for any of the attempts.
  const guardAfter = await prisma.post.findUnique({
    where: { id: U.postGuard.id },
    select: { govtStatus: true, govtNote: true, lat: true, lng: true, pincode: true }
  });
  assert.deepEqual(guardAfter, guardBefore, 'refused calls mutated nothing on the row');
  const notifs = await ownerNotifications(U.postGuard.id);
  assert.equal(notifs.length, 0, 'a refused call notifies nobody');

  // The listing gate is unchanged too (jurisdiction not weakened by the fix).
  const outsideList = await api('/govt/posts?state=Odisha', { token: mintToken(U.govtKerala) });
  assert.equal(outsideList.status, 403, 'out-of-jurisdiction listing still refused');
  assertNoExact('out-of-jurisdiction listing refusal body', outsideList.body);

  const citizenList = await api('/govt/posts', { token: mintToken(U.citizen2) });
  assert.equal(citizenList.status, 403, 'citizen listing still refused');
  assertNoExact('citizen listing refusal body', citizenList.body);
});

// ===========================================================================
// GSR-4 — request semantics unchanged (validation + optional note)
// ===========================================================================
test('GSR-4: validation and optional-note semantics are unchanged — an invalid status is a 400 that mutates nothing, an omitted note stores null on pending verification', { skip: SKIP }, async () => {
  // (a) An unknown govtStatus is still rejected before any write.
  const bad = await api(`/govt/posts/${U.postNoNote.id}/status`, {
    method: 'POST',
    token: mintToken(U.govtOdisha),
    body: { govtStatus: 'banana' }
  });
  assert.equal(bad.status, 400, JSON.stringify(bad.body));
  assertNoExact('invalid-status refusal body', bad.body);

  const missing = await api(`/govt/posts/${U.postNoNote.id}/status`, {
    method: 'POST',
    token: mintToken(U.govtOdisha),
    body: {}
  });
  assert.equal(missing.status, 400, JSON.stringify(missing.body));

  const untouched = await prisma.post.findUnique({
    where: { id: U.postNoNote.id },
    select: { govtStatus: true, govtNote: true }
  });
  assert.equal(untouched.govtStatus, 'none', 'a rejected request wrote nothing');
  assert.equal(untouched.govtNote, null, 'a rejected request wrote nothing');
  assert.equal((await ownerNotifications(U.postNoNote.id)).length, 0, 'no notification for a rejected request');

  // (b) Omitting the optional govtNote stores NULL — response, row and the
  //     owner's notification all agree (semantics unchanged by the fix).
  await prepareDeliveryAndAcknowledgement(U.postNoNote.id, U.govtOdisha);
  const acknowledged = await api(`/govt/posts/${U.postNoNote.id}/status`, {
    method: 'POST', token: mintToken(U.govtOdisha), body: { govtStatus: 'acknowledged' }
  });
  assert.equal(acknowledged.status, 200, JSON.stringify(acknowledged.body));
  await prepareActionReported(U.postNoNote.id, U.govtOdisha);
  const inProgress = await api(`/govt/posts/${U.postNoNote.id}/status`, {
    method: 'POST', token: mintToken(U.govtOdisha), body: { govtStatus: 'in_progress' }
  });
  assert.equal(inProgress.status, 200, JSON.stringify(inProgress.body));
  const resolutionUpload = await makePrivateUpload(U.govtOdisha.id);
  await govtEvent(U.postNoNote.id, U.govtOdisha, {
    eventType: 'resolution_reported',
    note: 'The issue has been fixed.',
    uploadId: resolutionUpload.id
  });
  const ok = await api(`/govt/posts/${U.postNoNote.id}/status`, {
    method: 'POST',
    token: mintToken(U.govtOdisha),
    body: { govtStatus: 'pending_verification' }
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.govtStatus, 'pending_verification');
  assert.equal(ok.body.govtNote, null, 'an omitted note is returned as null');
  assert.ok(ok.body.govtStatusUpdatedAt, 'timestamp present without a note');

  // Correction 3 still holds on this response.
  assert.equal(ok.body.lat, APPROX_LAT, 'approximate latitude');
  assert.equal(ok.body.lng, APPROX_LNG, 'approximate longitude');
  assert.equal(ok.body.pincode, null, 'no pincode');
  assertNoExact('status response without a note', ok.body);
  assertNoCoordinateAliases('status response without a note', ok.body);

  const raw = await prisma.post.findUnique({
    where: { id: U.postNoNote.id },
    select: { govtStatus: true, govtNote: true, lat: true, lng: true, pincode: true }
  });
  assert.equal(raw.govtStatus, 'pending_verification', 'the resolution waits for independent review');
  assert.equal(raw.govtNote, null, 'the row stores null for an omitted note');
  assert.equal(raw.lat, EXACT_LAT, 'database coordinates untouched');
  assert.equal(raw.lng, EXACT_LNG, 'database coordinates untouched');
  assert.equal(raw.pincode, EXACT_PIN, 'database pincode untouched');

  const notifs = await ownerNotifications(U.postNoNote.id);
  assert.equal(notifs.length, 3, 'the owner is notified at acknowledgement, progress and pending verification');
  assert.equal(notifs[0].data.govtStatus, 'pending_verification');
  assert.equal(notifs[0].data.govtNote, null, 'the notification agrees: note is null');
  assertNoExact('notification payload without a note', notifs[0].data);
});

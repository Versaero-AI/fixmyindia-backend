// test/security.integration.test.js — Phase 1 security regression INTEGRATION
// tests. Spawns the real API server (src/server.js) against an ISOLATED
// PostgreSQL test database, mints real JWTs and exercises every fix over HTTP.
//
// Database safety (review finding 3):
//   - The suite REQUIRES an explicit TEST_DATABASE_URL. Missing or unsafe
//     targets (production NODE_ENV, non-"test" database name, production-
//     looking names, non-loopback host, TEST_DATABASE_URL == DATABASE_URL,
//     bad protocol) are a HARD FAILURE at load — a safety violation is never
//     reported as a "skip" and never falls back to DATABASE_URL.
//   - The ONLY skip case: a correctly configured test database where
//     PostgreSQL is unreachable (clear reason printed, nothing executed).
//   - Fixtures are tracked by id and cleanup only ever deletes what this
//     run created; current_database() is asserted before touching data.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('child_process');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
require('dotenv').config();

const { assertSafeTestDatabase, prepareIntegrationDatabase } = require('./helpers/testDbGuard');
const { hashDoc } = require('../src/lib/docHash');

const REPO_ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.TEST_PORT || 4310);
const BASE = `http://127.0.0.1:${PORT}`;
const JWT_SECRET = process.env.JWT_SECRET;
const UPLOADS_DIR = path.join(REPO_ROOT, 'uploads');
const PUBLIC_DIR = path.join(UPLOADS_DIR, 'public');
const PRIVATE_DIR = path.join(UPLOADS_DIR, 'private');

// Snapshot of EVERY location an upload (or a rejected upload) could land in
// — uploads are split into public/ + private/ (Phase 1 closure §9.11).
function uploadsSnapshot() {
  const out = {};
  for (const [label, dir] of [['root', UPLOADS_DIR], ['public', PUBLIC_DIR], ['private', PRIVATE_DIR]]) {
    try {
      out[label] = fs.readdirSync(dir).sort();
    } catch {
      out[label] = [];
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Safety guard (runs at load): REFUSE missing/unsafe targets outright.
// ---------------------------------------------------------------------------
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

let testDbInfo;
try {
  // Throws with a clear explanation when TEST_DATABASE_URL is missing or is
  // not a recognizable dedicated loopback test database distinct from
  // DATABASE_URL (see test/helpers/testDbGuard.js).
  testDbInfo = assertSafeTestDatabase({ testUrl: TEST_DATABASE_URL });
} catch (err) {
  throw new Error(
    'Integration test safety guard refused execution — fix the configuration (see README §2.1):\n' +
    err.message
  );
}

// ---------------------------------------------------------------------------
// Database probe — runs ONLY against the already-validated target.
// ---------------------------------------------------------------------------
function probeDb(testUrl) {
  const script =
    "require('dotenv').config();" +
    "const p=require('./src/config/prisma');" +
    "p.$queryRawUnsafe('SELECT 1').then(()=>process.exit(0)).catch(()=>process.exit(1));";
  const r = spawnSync(process.execPath, ['-e', script], {
    cwd: REPO_ROOT,
    timeout: 20000,
    // Explicit target: dotenv must not be able to substitute DATABASE_URL.
    env: { ...process.env, DATABASE_URL: testUrl }
  });
  return r.status === 0;
}

// The only skip case: valid safety checks, PostgreSQL unreachable there.
const plan = prepareIntegrationDatabase({
  testUrl: TEST_DATABASE_URL,
  reachable: probeDb(TEST_DATABASE_URL)
});

const dbOk = plan.run;
if (dbOk) {
  // Redirect every DB touch in this process (fixtures, cleanup) and — below —
  // the spawned API server to the isolated test database.
  process.env.DATABASE_URL = TEST_DATABASE_URL;
}

const SKIP = dbOk ? false : plan.skipReason;

const prisma = dbOk ? require('../src/config/prisma') : null;

// ---------------------------------------------------------------------------
// Process-level state
// ---------------------------------------------------------------------------
let apiProc = null;
let apiOut = '';
let mockOcr = null;
let mockOcrPort = 0;
let nextOcrResponse = null; // body returned by the mock Cashfree OCR endpoint

const created = {
  users: [],
  posts: [],
  tickets: [],
  kycs: [],
  files: [],
  reports: [],
  modActions: [],
  blocks: [],
  conversations: [],
  uploads: []
};
const U = {}; // named fixture users

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
function mintToken(user) {
  return jwt.sign(
    { id: user.id, phone: user.phone, roles: [] },
    JWT_SECRET,
    { expiresIn: '1h' }
  );
}

async function api(pathname, { method = 'GET', token, body, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (body instanceof FormData) {
    payload = body;
  } else if (body !== undefined) {
    h['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(BASE + pathname, { method, headers: h, body: payload });
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, body: json, headers: res.headers };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForOutput(pattern, from = 0, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const m = apiOut.slice(from).match(pattern);
    if (m) return m;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for server output matching ${pattern}`);
}

// ---------------------------------------------------------------------------
// Mock Cashfree Smart OCR server (responses controlled per test)
// ---------------------------------------------------------------------------
function startMockOcr() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(nextOcrResponse || {}));
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

// Mock OCR payloads — identical name so namesRoughlyMatch passes.
const OCR_FULL_PAN = (pan) => ({
  document_fields: { name: 'Ravi Kumar', pan },
  verification_details: { name: 'Ravi Kumar', pan, pan_status: 'VALID' },
  quality_checks: {},
  fraud_checks: {},
  qr_details: {}
});
const OCR_MISSING_NUMBER = {
  document_fields: { name: 'Ravi Kumar' }, // no PAN field at all
  verification_details: { name: 'Ravi Kumar' },
  quality_checks: {},
  fraud_checks: {},
  qr_details: {}
};

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
let phoneCounter = 0;
function nextPhone() {
  // 10 digits starting with 9 (normalizePhone-compatible), unique per run
  const run = String(Date.now() % 1000000000).padStart(9, '0');
  phoneCounter += 1;
  return '9' + run.slice(0, 7) + String(phoneCounter).padStart(2, '0');
}

async function makeUser(key, data) {
  const user = await prisma.user.create({
    data: { phone: nextPhone(), ...data }
  });
  created.users.push(user.id);
  U[key] = user;
  return user;
}

async function makePrivateGovtEvidence(ownerId) {
  const row = await prisma.upload.create({
    data: {
      storageName: 'security-govt-' + crypto.randomBytes(8).toString('hex') + '.jpg',
      visibility: 'private',
      ownerId,
      mimeType: 'image/jpeg',
      sizeBytes: 1024
    }
  });
  created.uploads.push(row.id);
  return row;
}

async function govtEvent(postId, user, body) {
  const result = await api('/govt/posts/' + postId + '/events', {
    method: 'POST',
    token: mintToken(user),
    body: { authorityName: 'Security Test Department', ...body }
  });
  assert.equal(result.status, 201, JSON.stringify(result.body));
  return result.body;
}

async function prepareGovtAcknowledgement(postId, user) {
  const evidence = await makePrivateGovtEvidence(user.id);
  await govtEvent(postId, user, {
    eventType: 'delivery_recorded',
    channel: 'registered_post',
    reference: 'SEC-DELIVERY-' + postId,
    uploadId: evidence.id
  });
  await govtEvent(postId, user, { eventType: 'acknowledged', note: 'Received by department.' });
}

async function prepareGovtAction(postId, user) {
  await govtEvent(postId, user, { eventType: 'assigned', note: 'Assigned to team.' });
  await govtEvent(postId, user, { eventType: 'action_reported', note: 'Work performed.' });
}

async function makePost(data) {
  const post = await prisma.post.create({
    data: {
      imageUrl: '/files/fixture.jpg',
      description: 'fixture post',
      category: 'road',
      lat: 20.29,
      lng: 85.84,
      ...data
    }
  });
  created.posts.push(post.id);
  return post;
}

async function createFixtures() {
  await makeUser('owner', { displayName: 'Fixture Owner' });
  await makeUser('other', { displayName: 'Private Person', profileVisibility: 'private' });
  await makeUser('suspended', { displayName: 'Suspended Sam', username: 'suspended_sam', status: 'suspended' });
  await makeUser('staff', { displayName: 'Support Staff', role: 'support' });
  await makeUser('admin', { displayName: 'Admin Ada', role: 'admin' });
  await makeUser('mod', { displayName: 'Mod Mira', role: 'moderator' });
  await makeUser('govtUnassigned', { displayName: 'Unassigned Govt', role: 'govt' });
  await makeUser('govtAssigned', {
    displayName: 'District Govt',
    role: 'govt',
    govtState: 'Odisha',
    govtDistrict: 'Bhubaneswar'
  });
  await makeUser('govtWide', {
    displayName: 'State Govt',
    role: 'govt',
    govtState: 'Odisha',
    govtDistrict: null
  });
  await makeUser('govtTarget', { displayName: 'Assignment Target', role: 'govt' });
  await makeUser('kycA', { displayName: 'KYC A' });
  await makeUser('kycB', { displayName: 'KYC B' });
  await makeUser('kycC', { displayName: 'KYC C' });
  await makeUser('kycD', { displayName: 'KYC D' });
  await makeUser('kycE', { displayName: 'KYC E' });
  await makeUser('kycF', { displayName: 'KYC F (PAN case variant)' });
  await makeUser('kycG', { displayName: 'KYC G (Aadhaar)' });
  await makeUser('legacyHolder', { displayName: 'Legacy Holder' });

  // Posts for visibility + jurisdiction tests
  await makePost({ userId: U.owner.id, status: 'active', state: 'Odisha', district: 'Bhubaneswar' })
    .then((p) => { U.postActive = p; });
  await makePost({ userId: U.owner.id, status: 'removed', state: 'Odisha', district: 'Bhubaneswar' })
    .then((p) => { U.postRemoved = p; });
  await makePost({ userId: U.owner.id, status: 'active', state: 'Odisha', district: 'Cuttack' })
    .then((p) => { U.postOtherDistrict = p; });
  await makePost({ userId: U.owner.id, status: 'active', state: 'Maharashtra', district: 'Pune' })
    .then((p) => { U.postOtherState = p; });

  // Support ticket with one public and one internal message
  const ticket = await prisma.supportTicket.create({
    data: {
      userId: U.owner.id,
      subject: 'Fixture ticket for internal-message leak',
      category: 'login',
      messages: {
        create: [
          { senderId: U.owner.id, text: 'Public user message', internal: false },
          { senderId: U.staff.id, text: 'INTERNAL staff note — must not leak', internal: true }
        ]
      }
    },
    include: { messages: true }
  });
  created.tickets.push(ticket.id);
  U.ticket = ticket;

  // Legacy KYC row (pre-fix unsalted SHA-256) held by a different account
  await prisma.userKyc.create({
    data: {
      userId: U.legacyHolder.id,
      docType: 'pan',
      docHash: crypto.createHash('sha256').update('LEGACYDOC99').digest('hex'),
      fullName: 'Ravi Kumar',
      status: 'pending'
    }
  }).then((k) => created.kycs.push(k.id));
}

// ---------------------------------------------------------------------------
// Upload / KYC helpers
// ---------------------------------------------------------------------------
// A GENUINE metadata-free 1x1 PNG (IHDR/IDAT/IEND). This used to be a
// magic-byte stub (signature + ASCII) which the pre-sanitisation upload path
// accepted on sniffing alone; the public-image sanitisation layer (final
// correction 2) walks the real container, so the fixture must be a real
// image. Every assertion in this file is unchanged — the stub contradicted
// this very test's own name ("accepts a genuine PNG").
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const JPEG_BYTES = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('0123456789abcdef')]);
const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj\nfixture');
const TEXT_BYTES = Buffer.from('hello world, this is definitely not a document');

async function upload(token, { name, type, bytes, visibility } = {}) {
  const fd = new FormData();
  fd.append('file', new Blob([bytes], { type }), name);
  // `visibility` (public|private) is declared at upload time — see README
  // §7.14.1. Omitted → the endpoint's fail-safe default (private).
  const qs = visibility ? `?visibility=${visibility}` : '';
  return api('/storage/upload' + qs, { method: 'POST', token, body: fd });
}

async function kyc(token, { docType = 'pan', docNumber, name = 'doc.png', type = 'image/png', bytes = PNG_BYTES }) {
  const fd = new FormData();
  fd.append('file', new Blob([bytes], { type }), name);
  fd.append('docType', docType);
  fd.append('docNumber', docNumber);
  fd.append('fullName', 'Ravi Kumar');
  return api('/users/kyc', { method: 'POST', token, body: fd });
}

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------
before(async () => {
  if (!dbOk) return;

  // Loud failure if the branch's migration has not been applied.
  await prisma.user.findFirst({ select: { govtState: true, govtDistrict: true } });

  // Belt-and-braces: prove we are really connected to the configured test
  // database before touching any data (guard finding 3).
  const rows = await prisma.$queryRawUnsafe('SELECT current_database() AS db');
  const currentDb = rows && rows[0] && String(rows[0].db);
  assert.equal(
    currentDb,
    testDbInfo.database,
    `integration tests must run against test database "${testDbInfo.database}", connected to "${currentDb}"`
  );

  mockOcr = await startMockOcr();
  mockOcrPort = mockOcr.address().port;

  apiProc = spawn(process.execPath, ['src/server.js'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      // Explicit: the spawned API server must use the same isolated test DB.
      DATABASE_URL: TEST_DATABASE_URL,
      PORT: String(PORT),
      // Keep OTP delivery deterministic; integration assertions consume the
      // fallback log and must not depend on a live WhatsApp session.
      ENABLE_WHATSAPP: 'false',
      // Exercise the PRODUCTION OTP backend over HTTP (Redis-backed, shared,
      // HMAC'd). Development would otherwise silently use the process-local
      // store and leave that path untested end to end.
      OTP_STORE: 'redis',
      CASHFREE_BASE_URL: `http://127.0.0.1:${mockOcrPort}`,
      CASHFREE_CLIENT_ID: 'test-client',
      CASHFREE_CLIENT_SECRET: 'test-secret'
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
    await sleep(250);
  }
  if (!healthy) {
    throw new Error(`API server never became healthy on port ${PORT}. Output:\n${apiOut.slice(-3000)}`);
  }

  await createFixtures();
});

after(async () => {
  if (!dbOk) return;

  try {
    if (created.tickets.length) {
      await prisma.supportMessage.deleteMany({ where: { ticketId: { in: created.tickets } } });
      await prisma.supportTicket.deleteMany({ where: { id: { in: created.tickets } } });
    }
    await prisma.notification.deleteMany({ where: { userId: { in: created.users } } });
    if (created.kycs.length) {
      await prisma.userKyc.deleteMany({ where: { id: { in: created.kycs } } });
    }
    await prisma.userKyc.deleteMany({ where: { userId: { in: created.users } } });
    // RESTRICT foreign keys must be cleared before the users are deleted:
    // chat rows → blocks → moderation audit rows → reports.
    if (created.conversations.length) {
      const msgs = await prisma.message.findMany({
        where: { conversationId: { in: created.conversations } },
        select: { id: true }
      });
      const msgIds = msgs.map((m) => m.id);
      if (msgIds.length) {
        await prisma.messageDelivery.deleteMany({ where: { messageId: { in: msgIds } } });
      }
      await prisma.message.deleteMany({ where: { conversationId: { in: created.conversations } } });
      await prisma.conversationParticipant.deleteMany({
        where: { conversationId: { in: created.conversations } }
      });
      await prisma.conversation.deleteMany({ where: { id: { in: created.conversations } } });
    }
    if (created.blocks.length) {
      await prisma.block.deleteMany({ where: { id: { in: created.blocks } } });
    }
    if (created.modActions.length) {
      await prisma.moderationAction.deleteMany({ where: { id: { in: created.modActions } } });
    }
    if (created.reports.length) {
      await prisma.report.deleteMany({ where: { id: { in: created.reports } } });
    }
    if (created.posts.length) {
      await prisma.post.deleteMany({ where: { id: { in: created.posts } } });
    }
    if (created.uploads.length) {
      await prisma.upload.deleteMany({ where: { id: { in: created.uploads } } });
    }
    if (created.users.length) {
      await prisma.moderationAction.deleteMany({ where: { moderatorId: { in: created.users } } });
    }
    await prisma.user.deleteMany({ where: { id: { in: created.users } } });
    for (const f of created.files) {
      // Files live in uploads/{public,private}/ after the split; try all
      // three locations so nothing is left behind.
      for (const dir of [UPLOADS_DIR, PUBLIC_DIR, PRIVATE_DIR]) {
        fs.rmSync(path.join(dir, f), { force: true });
      }
    }
  } catch (err) {
    console.error('fixture cleanup failed:', err);
  }

  if (mockOcr) await new Promise((r) => mockOcr.close(r));

  if (apiProc) {
    apiProc.kill('SIGTERM');
    const deadline = Date.now() + 12000;
    while (apiProc.exitCode === null && apiProc.signalCode === null && Date.now() < deadline) {
      await sleep(100);
    }
    if (apiProc.exitCode === null && apiProc.signalCode === null) apiProc.kill('SIGKILL');
  }

  await prisma.$disconnect();
});

// ===========================================================================
// Item 6 — suspended users blocked
// ===========================================================================
test('item6: suspended user token is rejected with 403 on /users/me', { skip: SKIP }, async () => {
  const r = await api('/users/me', { token: mintToken(U.suspended) });
  assert.equal(r.status, 403);
  assert.equal(r.body.error, 'Account suspended');
});

test('item6: suspended user cannot obtain a token via OTP login', { skip: SKIP }, async () => {
  const mark = apiOut.length;
  const phone = U.suspended.phone;

  const req1 = await api('/auth/request-otp', { method: 'POST', body: { phone } });
  assert.equal(req1.status, 200);

  // WhatsApp is not connected in this environment → the OTP is logged as a
  // fallback to the server's stdout.
  const m = await waitForOutput(/\(FALLBACK\) LOGIN OTP for [^\s:]+: (\d+)/, mark);
  const otp = m[1];

  const req2 = await api('/auth/verify-otp', { method: 'POST', body: { phone, otp } });
  assert.equal(req2.status, 403, JSON.stringify(req2.body));
  assert.equal(req2.body.error, 'Account suspended');
});

test('item6: repeated OTP requests for one number are throttled with 429', { skip: SKIP }, async () => {
  // Production readiness finding 4: /auth/request-otp must not let one number
  // be spammed with codes (and outbound messages) — a second request within
  // the throttle window is refused WITHOUT issuing or logging a new code.
  const mark = apiOut.length;
  const phone = U.owner.phone; // no other test requests an OTP for this number

  const first = await api('/auth/request-otp', { method: 'POST', body: { phone } });
  assert.equal(first.status, 200, 'the first request must still succeed');

  const second = await api('/auth/request-otp', { method: 'POST', body: { phone } });
  assert.equal(second.status, 429, 'the second request inside the window must be refused');
  const retryAfter = Number(second.headers.get('retry-after'));
  assert.ok(
    Number.isFinite(retryAfter) && retryAfter >= 1 && retryAfter <= 30,
    `Retry-After must be a small whole number of seconds, got ${second.headers.get('retry-after')}`
  );
  assert.match(
    String(second.body && second.body.error),
    /wait before requesting another code/i,
    'the refusal must explain itself to the client'
  );

  // The throttled request must not have emitted a second fallback code.
  const after = apiOut.slice(mark).match(/\(FALLBACK\) LOGIN OTP for /g);
  assert.equal(
    after ? after.length : 0,
    1,
    'exactly one code may be issued per throttle window'
  );
});

// ===========================================================================
// Item 1 — support internal messages
// ===========================================================================
test('item1: ticket list hides internal messages from the ticket owner', { skip: SKIP }, async () => {
  const r = await api('/support/tickets', { token: mintToken(U.owner) });
  assert.equal(r.status, 200);
  const ticket = r.body.find((t) => t.id === U.ticket.id);
  assert.ok(ticket, 'fixture ticket must be listed');
  assert.equal(ticket.messages.length, 1, 'owner must see exactly the non-internal message');
  assert.equal(ticket.messages[0].internal, false);
  assert.equal(ticket.messages[0].text, 'Public user message');
});

test('item1: ticket detail hides internal messages from the owner', { skip: SKIP }, async () => {
  const r = await api(`/support/tickets/${U.ticket.id}`, { token: mintToken(U.owner) });
  assert.equal(r.status, 200);
  assert.equal(r.body.messages.length, 1);
  assert.equal(r.body.messages[0].internal, false);
});

test('item1: support staff still sees internal messages (behavior preserved)', { skip: SKIP }, async () => {
  const r = await api(`/support/tickets/${U.ticket.id}`, { token: mintToken(U.staff) });
  assert.equal(r.status, 200);
  assert.equal(r.body.messages.length, 2, 'staff keeps full visibility');
  assert.equal(r.body.messages.some((m) => m.internal === true), true);
});

test('item1: support staff ticket views do not expose requester phone numbers', { skip: SKIP }, async () => {
  const list = await api('/support/staff/tickets', { token: mintToken(U.staff) });
  assert.equal(list.status, 200);
  const row = list.body.find((item) => item.id === U.ticket.id);
  assert.ok(row, 'fixture ticket must be listed');
  assert.equal(Object.hasOwn(row.user, 'phone'), false);

  const detail = await api(`/support/tickets/${U.ticket.id}`, { token: mintToken(U.staff) });
  assert.equal(detail.status, 200);
  assert.equal(Object.hasOwn(detail.body.user, 'phone'), false);
});

// ===========================================================================
// Item 2 — post detail matches feed visibility
// ===========================================================================
test('item2: active post is retrievable anonymously (behavior preserved)', { skip: SKIP }, async () => {
  const r = await api(`/posts/${U.postActive.id}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.id, U.postActive.id);
});

test('item2: removed post 404s for anonymous callers', { skip: SKIP }, async () => {
  const r = await api(`/posts/${U.postRemoved.id}`);
  assert.equal(r.status, 404);
});

test('item2: removed post 404s even for its owner and for an admin', { skip: SKIP }, async () => {
  const asOwner = await api(`/posts/${U.postRemoved.id}`, { token: mintToken(U.owner) });
  assert.equal(asOwner.status, 404);
  const asAdmin = await api(`/posts/${U.postRemoved.id}`, { token: mintToken(U.admin) });
  assert.equal(asAdmin.status, 404);
});

test('item2: feed excludes removed posts (behavior preserved)', { skip: SKIP }, async () => {
  const r = await api('/posts');
  assert.equal(r.status, 200);
  const ids = r.body.map((p) => p.id);
  assert.equal(ids.includes(U.postActive.id), true);
  assert.equal(ids.includes(U.postRemoved.id), false);
});

// ===========================================================================
// Item 3 — private profile identity is discoverable; private content is not.
// ===========================================================================
test('item3: private profile identity remains discoverable to anonymous callers', { skip: SKIP }, async () => {
  const r = await api(`/users/${U.other.id}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.id, U.other.id);
  assert.equal(r.body.profileVisibility, 'private');
  assert.equal(r.body.username, U.other.username);
  assert.ok(!('phone' in r.body));
  assert.ok(!('email' in r.body));
});

test('item3: private profile identity remains discoverable to another authenticated user', { skip: SKIP }, async () => {
  const r = await api(`/users/${U.other.id}`, { token: mintToken(U.owner) });
  assert.equal(r.status, 200);
  assert.equal(r.body.id, U.other.id);
  assert.equal(r.body.profileVisibility, 'private');
  assert.ok(!('phone' in r.body));
  assert.ok(!('email' in r.body));
});

test('item3: private profile readable by owner, support staff and admin', { skip: SKIP }, async () => {
  const asOwner = await api(`/users/${U.other.id}`, { token: mintToken(U.other) });
  assert.equal(asOwner.status, 200);
  assert.equal(asOwner.body.id, U.other.id);

  const asStaff = await api(`/users/${U.other.id}`, { token: mintToken(U.staff) });
  assert.equal(asStaff.status, 200);

  const asAdmin = await api(`/users/${U.other.id}`, { token: mintToken(U.admin) });
  assert.equal(asAdmin.status, 200);
});

test('item3: public profile still readable anonymously (behavior preserved)', { skip: SKIP }, async () => {
  const r = await api(`/users/${U.owner.id}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.id, U.owner.id);
  assert.equal(r.body.profileVisibility, 'public');
});

// ===========================================================================
// Finding 2A/2B — KYC privacy on profile responses.
// Both endpoints here are NOT under sensitiveLimiter (only POST /users/kyc
// is), so this adds no requests to the suite's rate-limit budget.
// ===========================================================================
test('privacy: GET /users/me returns KYC status but never internal KYC fields', { skip: SKIP }, async () => {
  const r = await api('/users/me', { token: mintToken(U.legacyHolder) });
  assert.equal(r.status, 200);

  const kyc = r.body.kyc;
  assert.ok(kyc, 'fixture account must carry a KYC row');

  // Fields the frontend legitimately needs must survive the explicit select
  assert.equal(kyc.docType, 'pan');
  assert.equal(kyc.status, 'pending');
  assert.equal(kyc.fullName, 'Ravi Kumar');
  assert.ok(kyc.id, 'kyc id must be present');
  assert.ok(kyc.createdAt, 'createdAt must be present');

  // Internal fields must never be present in the response
  for (const field of ['docHash', 'providerVerificationId', 'docMeta', 'reviewedById', 'reviewedAt']) {
    assert.ok(!(field in kyc), `${field} must not be returned by GET /users/me`);
  }

  // Belt and braces: the actual stored hash value must not appear ANYWHERE
  // in the response body, regardless of field naming.
  const row = await prisma.userKyc.findUnique({ where: { userId: U.legacyHolder.id } });
  assert.ok(row, 'fixture KYC row must exist');
  const raw = JSON.stringify(r.body);
  assert.ok(!raw.includes(row.docHash), 'stored docHash leaked in /users/me response');
});

test('privacy: dedicated GET /users/kyc response remains functional and sanitized', { skip: SKIP }, async () => {
  const row = await prisma.userKyc.findUnique({ where: { userId: U.legacyHolder.id } });
  assert.ok(row, 'fixture KYC row must exist');

  const r = await api('/users/kyc', { token: mintToken(U.legacyHolder) });
  assert.equal(r.status, 200);
  assert.equal(r.body.kycId, row.id);
  assert.equal(r.body.docType, 'pan');
  assert.equal(r.body.status, 'pending');
  assert.ok(r.body.createdAt, 'sanitized response keeps createdAt');

  for (const field of ['docHash', 'providerVerificationId', 'docMeta', 'reviewedById', 'reviewedAt']) {
    assert.ok(!(field in r.body), `${field} must not be returned by GET /users/kyc`);
  }
  assert.ok(!JSON.stringify(r.body).includes(row.docHash), 'stored docHash leaked in /users/kyc response');
});

// ===========================================================================
// Item 7 — upload MIME + real content validation
// ===========================================================================
test('item7: storage upload accepts a genuine PNG', { skip: SKIP }, async () => {
  const r = await upload(mintToken(U.owner), { name: 'photo.png', type: 'image/png', bytes: PNG_BYTES });
  assert.equal(r.status, 200);
  assert.equal(r.body.mimeType, 'image/png');
  assert.ok(r.body.path.endsWith('.png'));
  created.files.push(path.basename(r.body.path));
});

test('item7: storage upload rejects a .txt file with 415', { skip: SKIP }, async () => {
  const r = await upload(mintToken(U.owner), { name: 'notes.txt', type: 'text/plain', bytes: TEXT_BYTES });
  assert.equal(r.status, 415);
});

test('item7: text content posing as PNG is rejected 415 and leaves no file on disk', { skip: SKIP }, async () => {
  const before = uploadsSnapshot();
  const r = await upload(mintToken(U.owner), { name: 'lie.png', type: 'image/png', bytes: TEXT_BYTES });
  assert.equal(r.status, 415);
  assert.equal(r.body.reason, 'unrecognized_content');
  const after = uploadsSnapshot();
  assert.deepEqual(after, before, 'rejected upload must be deleted from disk');
});

test('item7: JPEG bytes declared as image/png are rejected (content mismatch)', { skip: SKIP }, async () => {
  const r = await upload(mintToken(U.owner), { name: 'mismatch.png', type: 'image/png', bytes: JPEG_BYTES });
  assert.equal(r.status, 415);
  assert.equal(r.body.reason, 'content_mismatch');
});

test('item7: extension disagreeing with verified content is rejected', { skip: SKIP }, async () => {
  const r = await upload(mintToken(U.owner), { name: 'photo.png', type: 'image/jpeg', bytes: JPEG_BYTES });
  assert.equal(r.status, 415);
  assert.equal(r.body.reason, 'extension_mismatch');
});

test('item7: storage upload accepts a genuine PDF', { skip: SKIP }, async () => {
  const r = await upload(mintToken(U.owner), { name: 'doc.pdf', type: 'application/pdf', bytes: PDF_BYTES });
  assert.equal(r.status, 200);
  assert.equal(r.body.mimeType, 'application/pdf');
  created.files.push(path.basename(r.body.path));
});

test('item7: extension is derived from verified content when the client sends none', { skip: SKIP }, async () => {
  const r = await upload(mintToken(U.owner), { name: 'photo', type: 'image/png', bytes: PNG_BYTES });
  assert.equal(r.status, 200);
  assert.ok(r.body.path.endsWith('.png'), `expected .png extension, got ${r.body.path}`);
  created.files.push(path.basename(r.body.path));
});

test('item7: uploaded files are still served by GET /files (behavior preserved)', { skip: SKIP }, async () => {
  // Public post media keeps its intended policy: declared public at upload,
  // then world-readable without auth (Phase 1 closure §9.11).
  const up = await upload(mintToken(U.owner), { name: 'served.png', type: 'image/png', bytes: PNG_BYTES, visibility: 'public' });
  assert.equal(up.status, 200);
  created.files.push(path.basename(up.body.path));

  const res = await fetch(BASE + up.body.path);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
});

test('item7: KYC rejects a non-document file with 415 before contacting the provider', { skip: SKIP }, async () => {
  const r = await kyc(mintToken(U.kycA), {
    docNumber: 'ABCDE1234F',
    name: 'evil.png',
    type: 'image/png',
    bytes: TEXT_BYTES
  });
  assert.equal(r.status, 415);
  assert.equal(r.body.reason, 'unrecognized_content');
});

// ===========================================================================
// Item 5 — government jurisdiction enforced server-side
// ===========================================================================
test('item5: govt user without assignment is rejected 403', { skip: SKIP }, async () => {
  const r = await api('/govt/posts', { token: mintToken(U.govtUnassigned) });
  assert.equal(r.status, 403);
  assert.equal(r.body.error, 'No government jurisdiction assigned');
});

test('item5: assigned govt user is scoped to the assignment even with no params', { skip: SKIP }, async () => {
  const r = await api('/govt/posts', { token: mintToken(U.govtAssigned) });
  assert.equal(r.status, 200);
  const ids = r.body.map((p) => p.id);
  assert.equal(ids.includes(U.postActive.id), true, 'in-jurisdiction post visible');
  assert.equal(ids.includes(U.postOtherDistrict.id), false, 'other district hidden');
  assert.equal(ids.includes(U.postOtherState.id), false, 'other state hidden');
  assert.equal(ids.includes(U.postRemoved.id), false, 'removed post hidden by default status filter');
});

test('item5: assigned govt user may narrow within the jurisdiction', { skip: SKIP }, async () => {
  const byState = await api('/govt/posts?state=Odisha', { token: mintToken(U.govtAssigned) });
  assert.equal(byState.status, 200);
  assert.equal(byState.body.map((p) => p.id).includes(U.postActive.id), true);

  const byDistrict = await api('/govt/posts?district=Bhubaneswar', { token: mintToken(U.govtAssigned) });
  assert.equal(byDistrict.status, 200);
  assert.equal(byDistrict.body.map((p) => p.id).includes(U.postActive.id), true);
});

test('item5: assigned govt user cannot request another state (403)', { skip: SKIP }, async () => {
  const r = await api('/govt/posts?state=Maharashtra', { token: mintToken(U.govtAssigned) });
  assert.equal(r.status, 403);
  assert.equal(r.body.error, 'Requested state is outside your assigned jurisdiction');
});

test('item5: assigned govt user cannot request another district (403)', { skip: SKIP }, async () => {
  const r = await api('/govt/posts?district=Cuttack', { token: mintToken(U.govtAssigned) });
  assert.equal(r.status, 403);
  assert.equal(r.body.error, 'Requested district is outside your assigned jurisdiction');
});

test('item5: state-wide govt user is scoped to their state and may narrow to a district', { skip: SKIP }, async () => {
  const all = await api('/govt/posts', { token: mintToken(U.govtWide) });
  assert.equal(all.status, 200);
  const ids = all.body.map((p) => p.id);
  assert.equal(ids.includes(U.postActive.id), true);
  assert.equal(ids.includes(U.postOtherDistrict.id), true, 'same state, other district visible');
  assert.equal(ids.includes(U.postOtherState.id), false, 'other state hidden');

  const narrowed = await api('/govt/posts?district=Cuttack', { token: mintToken(U.govtWide) });
  assert.equal(narrowed.status, 200);
  const nids = narrowed.body.map((p) => p.id);
  assert.equal(nids.includes(U.postOtherDistrict.id), true);
  assert.equal(nids.includes(U.postActive.id), false);
});

test('item5: state-wide govt user still cannot request another state', { skip: SKIP }, async () => {
  const r = await api('/govt/posts?state=Maharashtra', { token: mintToken(U.govtWide) });
  assert.equal(r.status, 403);
});

test('item5: govt user cannot change status of an out-of-jurisdiction post', { skip: SKIP }, async () => {
  const r = await api(`/govt/posts/${U.postOtherDistrict.id}/status`, {
    method: 'POST',
    token: mintToken(U.govtAssigned),
    body: { govtStatus: 'acknowledged' }
  });
  assert.equal(r.status, 403);
  assert.equal(r.body.error, 'Post is outside your assigned jurisdiction');
});

test('item5: govt user can change status of an in-jurisdiction post', { skip: SKIP }, async () => {
  await prepareGovtAcknowledgement(U.postActive.id, U.govtAssigned);
  const r = await api(`/govt/posts/${U.postActive.id}/status`, {
    method: 'POST',
    token: mintToken(U.govtAssigned),
    body: { govtStatus: 'acknowledged', govtNote: 'noted' }
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.govtStatus, 'acknowledged');
});

test('item5: admin govt listing remains unrestricted (behavior preserved)', { skip: SKIP }, async () => {
  const r = await api('/govt/posts?state=Maharashtra', { token: mintToken(U.admin) });
  assert.equal(r.status, 200);
  assert.equal(r.body.map((p) => p.id).includes(U.postOtherState.id), true);
});

test('item5: admin can change status of any post (behavior preserved)', { skip: SKIP }, async () => {
  await prepareGovtAcknowledgement(U.postOtherState.id, U.admin);
  const acknowledged = await api('/govt/posts/' + U.postOtherState.id + '/status', { method: 'POST', token: mintToken(U.admin), body: { govtStatus: 'acknowledged' } });
  assert.equal(acknowledged.status, 200, JSON.stringify(acknowledged.body));
  await prepareGovtAction(U.postOtherState.id, U.admin);
  const r = await api(`/govt/posts/${U.postOtherState.id}/status`, {
    method: 'POST',
    token: mintToken(U.admin),
    body: { govtStatus: 'in_progress' }
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.govtStatus, 'in_progress');
});

test('item5: invalid govtStatus still rejected with 400 (behavior preserved)', { skip: SKIP }, async () => {
  const r = await api(`/govt/posts/${U.postActive.id}/status`, {
    method: 'POST',
    token: mintToken(U.admin),
    body: { govtStatus: 'nonsense' }
  });
  assert.equal(r.status, 400);
});

test('item5: admin assignment endpoint assigns a jurisdiction', { skip: SKIP }, async () => {
  const r = await api(`/admin/users/${U.govtTarget.id}/jurisdiction`, {
    method: 'POST',
    token: mintToken(U.admin),
    body: { govtState: 'Odisha', govtDistrict: 'Cuttack' }
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.govtState, 'Odisha');
  assert.equal(r.body.govtDistrict, 'Cuttack');

  // The newly assigned user is now scoped…
  const list = await api('/govt/posts', { token: mintToken(U.govtTarget) });
  assert.equal(list.status, 200);
  const ids = list.body.map((p) => p.id);
  assert.equal(ids.includes(U.postOtherDistrict.id), true);
  assert.equal(ids.includes(U.postActive.id), false);
});

test('item5: assignment endpoint validates its input', { skip: SKIP }, async () => {
  const noStateKey = await api(`/admin/users/${U.govtTarget.id}/jurisdiction`, {
    method: 'POST',
    token: mintToken(U.admin),
    body: { govtDistrict: 'Cuttack' }
  });
  assert.equal(noStateKey.status, 400);

  const districtWithoutState = await api(`/admin/users/${U.govtTarget.id}/jurisdiction`, {
    method: 'POST',
    token: mintToken(U.admin),
    body: { govtState: null, govtDistrict: 'Cuttack' }
  });
  assert.equal(districtWithoutState.status, 400);

  const nonGovtTarget = await api(`/admin/users/${U.owner.id}/jurisdiction`, {
    method: 'POST',
    token: mintToken(U.admin),
    body: { govtState: 'Odisha' }
  });
  assert.equal(nonGovtTarget.status, 400);

  const unknownUser = await api('/admin/users/00000000-0000-0000-0000-000000000000/jurisdiction', {
    method: 'POST',
    token: mintToken(U.admin),
    body: { govtState: 'Odisha' }
  });
  assert.equal(unknownUser.status, 404);
});

test('item5: non-admin cannot use the assignment endpoint', { skip: SKIP }, async () => {
  const r = await api(`/admin/users/${U.govtTarget.id}/jurisdiction`, {
    method: 'POST',
    token: mintToken(U.govtAssigned),
    body: { govtState: 'Maharashtra' }
  });
  assert.equal(r.status, 403);

  // …and the assignment was not changed by the attempt
  const check = await api('/govt/posts?state=Odisha', { token: mintToken(U.govtTarget) });
  assert.equal(check.status, 200);
});

test('item5: cleared assignment makes govt access fail closed again', { skip: SKIP }, async () => {
  const clear = await api(`/admin/users/${U.govtTarget.id}/jurisdiction`, {
    method: 'POST',
    token: mintToken(U.admin),
    body: { govtState: null, govtDistrict: null }
  });
  assert.equal(clear.status, 200);
  assert.equal(clear.body.govtState, null);
  assert.equal(clear.body.govtDistrict, null);

  const r = await api('/govt/posts', { token: mintToken(U.govtTarget) });
  assert.equal(r.status, 403);
  assert.equal(r.body.error, 'No government jurisdiction assigned');
});

// ===========================================================================
// Items 4 + 8 — KYC fail-closed and keyed document hashing
// ===========================================================================
test('item4+8: KYC happy path verifies and stores a keyed HMAC (not plain SHA-256)', { skip: SKIP }, async () => {
  nextOcrResponse = OCR_FULL_PAN('ABCDE1234F');
  const r = await kyc(mintToken(U.kycA), { docNumber: 'ABCDE1234F' });
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'verified');
  assert.equal(r.body.rejectionReason, null);

  const row = await prisma.userKyc.findUnique({ where: { userId: U.kycA.id } });
  assert.ok(row, 'KYC row must exist');
  assert.ok(row.docHash.startsWith('hmac-sha256:'), `expected keyed HMAC, got ${row.docHash}`);
  const plain = crypto.createHash('sha256').update('ABCDE1234F').digest('hex');
  assert.notEqual(row.docHash, plain, 'must not store unsalted SHA-256 for new rows');
  created.kycs.push(row.id);
});

test('item8: the same document from another account is rejected with 409', { skip: SKIP }, async () => {
  nextOcrResponse = OCR_FULL_PAN('ABCDE1234F');
  const r = await kyc(mintToken(U.kycB), { docNumber: 'ABCDE1234F' });
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'This document is already linked to another account');
});

test('item8: legacy unsalted-SHA256 rows still match (identity matching preserved)', { skip: SKIP }, async () => {
  nextOcrResponse = OCR_FULL_PAN('LEGACYDOC99');
  const r = await kyc(mintToken(U.kycC), { docNumber: 'LEGACYDOC99' });
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'This document is already linked to another account');
});

test('item8: a different document number still verifies (no false positives)', { skip: SKIP }, async () => {
  nextOcrResponse = OCR_FULL_PAN('EEEEE1111E');
  const r = await kyc(mintToken(U.kycE), { docNumber: 'EEEEE1111E' });
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'verified');
  const row = await prisma.userKyc.findUnique({ where: { userId: U.kycE.id } });
  assert.ok(row.docHash.startsWith('hmac-sha256:'));
  created.kycs.push(row.id);
});

test('item4: KYC fails closed when OCR omits the document number', { skip: SKIP }, async () => {
  nextOcrResponse = OCR_MISSING_NUMBER;
  const r = await kyc(mintToken(U.kycD), { docNumber: 'ZZZZZ9999Z' });
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'rejected');
  assert.equal(r.body.rejectionReason, 'missing_ocr_fields');

  const row = await prisma.userKyc.findUnique({ where: { userId: U.kycD.id } });
  assert.equal(row.status, 'rejected');
  assert.equal(row.rejectionReason, 'missing_ocr_fields');
  created.kycs.push(row.id);
});

// ===========================================================================
// Review finding 1 — Aadhaar format validation + fail-closed last-four
// ===========================================================================
// Mock OCR payloads for Aadhaar. expectQr is true for aadhaar, so qr.status
// must be present and processable.
const OCR_AADHAAR = (lastFour, uid) => ({
  qr_details: {
    status: 'VERIFIED',
    name: 'Ravi Kumar',
    ...(lastFour !== undefined ? { aadhaar_last_four_digit: lastFour } : {})
  },
  document_fields: { name: 'Ravi Kumar', ...(uid ? { uid } : {}) },
  verification_details: {},
  quality_checks: {},
  fraud_checks: {}
});

test('review1: malformed Aadhaar numbers are rejected 400 before contacting the provider', { skip: SKIP }, async () => {
  // Too short after normalization (spaces stripped → 8 digits).
  const short = await kyc(mintToken(U.kycG), {
    docType: 'aadhaar',
    docNumber: '1234 5678'
  });
  assert.equal(short.status, 400);
  assert.ok(short.body.error.includes('Invalid Aadhaar number'));
  // The rejection text must never echo the submitted number.
  assert.equal(short.body.error.includes('1234'), false);

  // Whitespace-only input normalizes to empty → 400 before the provider.
  const blank = await kyc(mintToken(U.kycG), {
    docType: 'aadhaar',
    docNumber: '   '
  });
  assert.equal(blank.status, 400);
  assert.equal(blank.body.error, 'docNumber is required');

  // Final correction: letters embedded in an otherwise valid number must
  // NOT be silently stripped into a passing 12-digit value — rejected at
  // the strict character gate, before normalization/hashing/provider.
  const letters = await kyc(mintToken(U.kycG), {
    docType: 'aadhaar',
    docNumber: '2345AB67890123'
  });
  assert.equal(letters.status, 400);
  assert.ok(letters.body.error.includes('Invalid Aadhaar number'));
  // The rejection must never expose the submitted value.
  assert.equal(JSON.stringify(letters.body).includes('2345AB67890123'), false);
  assert.equal(JSON.stringify(letters.body).includes('2345AB'), false);

  // No provider call, no KYC row created by the rejected attempts.
  const row = await prisma.userKyc.findUnique({ where: { userId: U.kycG.id } });
  assert.equal(row, null, 'invalid-format attempts must not create a KYC row');
});

test('review1: Aadhaar fails closed with missing_ocr_fields when the last-four comparison cannot be performed', { skip: SKIP }, async () => {
  // OCR returns a non-numeric last-four → comparison is impossible.
  nextOcrResponse = OCR_AADHAAR('AB1');
  const r = await kyc(mintToken(U.kycC), {
    docType: 'aadhaar',
    docNumber: '9876 5432 1098'
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'rejected');
  assert.equal(r.body.rejectionReason, 'missing_ocr_fields');

  const row = await prisma.userKyc.findUnique({ where: { userId: U.kycC.id } });
  assert.equal(row.status, 'rejected');
  assert.notEqual(row.status, 'verified', 'must never verify when comparison cannot be performed');
  created.kycs.push(row.id);
});

test('review1: Aadhaar fails closed when the OCR number is missing entirely', { skip: SKIP }, async () => {
  // No QR last-four and no document_fields.uid → nothing to compare.
  nextOcrResponse = OCR_AADHAAR();
  const r = await kyc(mintToken(U.kycF), {
    docType: 'aadhaar',
    docNumber: '5678 9012 3456'
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'rejected');
  assert.equal(r.body.rejectionReason, 'missing_ocr_fields');

  const row = await prisma.userKyc.findUnique({ where: { userId: U.kycF.id } });
  assert.equal(row.status, 'rejected');
  assert.notEqual(row.status, 'verified', 'missing OCR number must never verify');
  created.kycs.push(row.id);
});

test('review1: Aadhaar last-four mismatch rejects with aadhaar_number_mismatch', { skip: SKIP }, async () => {
  // Supplied number ends 0123. The OCR side supplies the number via the
  // document_fields.uid representation (provider fallback when
  // qr.aadhaar_last_four_digit is absent) → last four 9999 → mismatch.
  nextOcrResponse = OCR_AADHAAR(undefined, '234567899999');
  const r = await kyc(mintToken(U.kycB), {
    docType: 'aadhaar',
    docNumber: '2345 6789 0123'
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'rejected');
  assert.equal(r.body.rejectionReason, 'aadhaar_number_mismatch');
  // Masking: the full OCR number must never be echoed back.
  assert.equal(JSON.stringify(r.body).includes('234567899999'), false);
  assert.equal(r.body.maskedDocNumber, 'XXXX XXXX 9999');

  const row = await prisma.userKyc.findUnique({ where: { userId: U.kycB.id } });
  assert.equal(row.status, 'rejected');
  created.kycs.push(row.id);
});

test('review1: Aadhaar happy path verifies when the (normalized) last-four matches', { skip: SKIP }, async () => {
  // Spaced input normalizes to digits-only: last four 1234 (supplied by the
  // masked qr.aadhaar_last_four_digit representation). Distinct from the
  // numbers used by the rejected attempts above so the duplicate check
  // (which is status-agnostic) does not fire.
  nextOcrResponse = OCR_AADHAAR('1234');
  const r = await kyc(mintToken(U.kycG), {
    docType: 'aadhaar',
    docNumber: '3456 7890 1234'
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'verified');
  assert.equal(r.body.rejectionReason, null);
  assert.equal(r.body.aadhaarLast4, '1234');
  // The complete Aadhaar number must never appear in an API response.
  assert.equal(JSON.stringify(r.body).includes('345678901234'), false);

  const row = await prisma.userKyc.findUnique({ where: { userId: U.kycG.id } });
  assert.ok(row, 'KYC row must exist');
  assert.ok(row.docHash.startsWith('hmac-sha256:'));
  // Formatting-variant hashing: the spaced form equals the digits-only form.
  assert.equal(row.docHash, hashDoc('aadhaar', '345678901234'));
  created.kycs.push(row.id);
});

// ===========================================================================
// Review finding 2 — document hash normalization (case / formatting)
// ===========================================================================
test('review2: PAN submitted with different case/spacing hits the same HMAC (duplicate detected)', { skip: SKIP }, async () => {
  // kycA stored 'ABCDE1234F'; kycF submits a messy variant of the same PAN.
  nextOcrResponse = OCR_FULL_PAN('ABCDE1234F');
  const r = await kyc(mintToken(U.kycF), { docNumber: ' abcde 1234f ' });
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'This document is already linked to another account');

  // And the stored hash equals the hash of the normalized form.
  const rowA = await prisma.userKyc.findUnique({ where: { userId: U.kycA.id } });
  assert.equal(rowA.docHash, hashDoc('pan', 'ABCDE1234F'));
  assert.equal(hashDoc('pan', ' abcde 1234f '), hashDoc('pan', 'ABCDE1234F'));
  assert.equal(hashDoc('pan', 'abcde1234f'), hashDoc('pan', 'ABCDE1234F'));
});

test('review2: Aadhaar formatted and unformatted inputs hash identically', { skip: SKIP }, async () => {
  assert.equal(hashDoc('aadhaar', '2345 6789 0123'), hashDoc('aadhaar', '234567890123'));
  assert.equal(hashDoc('aadhaar', '2345-6789-0123'), hashDoc('aadhaar', '234567890123'));
  assert.notEqual(hashDoc('aadhaar', '234567890123'), hashDoc('aadhaar', '234567890124'));
});

// ===========================================================================
// Review finding 4 — jurisdiction normalization (regression)
// ===========================================================================
test('review4: state/district query params are case- and whitespace-insensitive within jurisdiction', { skip: SKIP }, async () => {
  const byState = await api('/govt/posts?state=ODISHA', { token: mintToken(U.govtAssigned) });
  assert.equal(byState.status, 200);
  const sids = byState.body.map((p) => p.id);
  assert.equal(sids.includes(U.postActive.id), true, 'in-jurisdiction post visible for ODISHA');
  assert.equal(sids.includes(U.postOtherState.id), false);

  const byDistrict = await api('/govt/posts?district=%20bhubaneswar%20', { token: mintToken(U.govtAssigned) });
  assert.equal(byDistrict.status, 200);
  const dids = byDistrict.body.map((p) => p.id);
  assert.equal(dids.includes(U.postActive.id), true, 'in-jurisdiction post visible for padded district');
  assert.equal(dids.includes(U.postOtherDistrict.id), false);
});

test('review4: out-of-jurisdiction params still 403 regardless of case (boundaries preserved)', { skip: SKIP }, async () => {
  const state = await api('/govt/posts?state=MAHARASHTRA', { token: mintToken(U.govtAssigned) });
  assert.equal(state.status, 403);
  assert.equal(state.body.error, 'Requested state is outside your assigned jurisdiction');

  const district = await api('/govt/posts?district=%20CUTTACK%20', { token: mintToken(U.govtAssigned) });
  assert.equal(district.status, 403);
  assert.equal(district.body.error, 'Requested district is outside your assigned jurisdiction');
});

test('review4: admin assignment normalizes stored values and scope comparison follows', { skip: SKIP }, async () => {
  // Padded input must be stored trimmed.
  const assign = await api(`/admin/users/${U.govtTarget.id}/jurisdiction`, {
    method: 'POST',
    token: mintToken(U.admin),
    body: { govtState: '  odisha  ', govtDistrict: ' Bhubaneswar  ' }
  });
  assert.equal(assign.status, 200);
  assert.equal(assign.body.govtState, 'odisha');
  assert.equal(assign.body.govtDistrict, 'Bhubaneswar');

  // The assignment is applied case-insensitively against stored post values.
  const list = await api('/govt/posts', { token: mintToken(U.govtTarget) });
  assert.equal(list.status, 200);
  const ids = list.body.map((p) => p.id);
  assert.equal(ids.includes(U.postActive.id), true, 'Odisha/Bhubaneswar post visible to odisha/Bhubaneswar assignment');
  assert.equal(ids.includes(U.postOtherState.id), false);

  // Narrowing with a case variant of the assignment is still authorized…
  const narrowed = await api('/govt/posts?state=ODISHA', { token: mintToken(U.govtTarget) });
  assert.equal(narrowed.status, 200);

  // …while a case variant of an outside state is still refused.
  const outside = await api('/govt/posts?state=maharashtra', { token: mintToken(U.govtTarget) });
  assert.equal(outside.status, 403);
  // (govtTarget's fixture row is deleted by the after() cleanup, so no
  // explicit reset is needed — and this keeps the sensitive-rate-limit
  // budget of the suite intact.)
});

// ===========================================================================
// Group 5 — API hardening: pagination validation, private-profile privacy,
// moderation resolve integrity, chat block/input checks.
// NOTE: every request below uses NON-sensitive routes (never /storage,
// /admin or POST /users/kyc) so the suite's 30/30 sensitive rate-limit
// budget and the /auth OTP budgets stay untouched.
// ===========================================================================

test('group5: malformed limit/offset are rejected with 400 on every list route', { skip: SKIP }, async () => {
  // Public feed — Number('abc') used to reach Prisma as NaN.
  const nan = await api('/posts?limit=abc');
  assert.equal(nan.status, 400);
  const negative = await api('/posts?limit=-5');
  assert.equal(negative.status, 400);
  const fractional = await api('/posts?offset=1.5');
  assert.equal(fractional.status, 400);
  const repeated = await api('/posts?limit=10&limit=20');
  assert.equal(repeated.status, 400);
  // Cap: one caller can no longer ask for the whole table.
  const tooBig = await api('/posts?limit=1000');
  assert.equal(tooBig.status, 400);

  // Valid paging still works and still returns an array.
  const valid = await api('/posts?limit=5&offset=0');
  assert.equal(valid.status, 200);
  assert.ok(Array.isArray(valid.body));

  // The same parsing is wired into the authenticated list routes.
  const govtBad = await api('/govt/posts?limit=abc', { token: mintToken(U.govtAssigned) });
  assert.equal(govtBad.status, 400);
  const notifBad = await api('/notifications?offset=xyz', { token: mintToken(U.owner) });
  assert.equal(notifBad.status, 400);
  const staffBad = await api('/support/staff/tickets?limit=ten', { token: mintToken(U.staff) });
  assert.equal(staffBad.status, 400);
});

test('group5: private profiles hide follower lists and E2EE keys from everyone else', { skip: SKIP }, async () => {
  const priv = U.other; // fixture: profileVisibility = 'private'

  // Follower/following lists: anonymous + non-owner are refused…
  const anonFollowers = await api(`/follow/followers/${priv.id}`);
  assert.equal(anonFollowers.status, 403);
  const outsiderFollowers = await api(`/follow/followers/${priv.id}`, { token: mintToken(U.owner) });
  assert.equal(outsiderFollowers.status, 403);
  const outsiderFollowing = await api(`/follow/following/${priv.id}`, { token: mintToken(U.owner) });
  assert.equal(outsiderFollowing.status, 403);

  // …while the owner and staff still see them.
  const ownerFollowers = await api(`/follow/followers/${priv.id}`, { token: mintToken(priv) });
  assert.equal(ownerFollowers.status, 200);
  assert.ok(Array.isArray(ownerFollowers.body));
  const staffFollowing = await api(`/follow/following/${priv.id}`, { token: mintToken(U.staff) });
  assert.equal(staffFollowing.status, 200);

  // Public profiles are unchanged for anonymous callers.
  const publicFollowers = await api(`/follow/followers/${U.owner.id}`);
  assert.equal(publicFollowers.status, 200);

  // E2EE public keys follow the same rule (they are profile-derived data).
  const anonKeys = await api(`/users/keys/${priv.id}`);
  assert.equal(anonKeys.status, 403);
  const outsiderKeys = await api(`/users/keys/${priv.id}`, { token: mintToken(U.owner) });
  assert.equal(outsiderKeys.status, 403);
  const ownerKeys = await api(`/users/keys/${priv.id}`, { token: mintToken(priv) });
  assert.equal(ownerKeys.status, 200);
  assert.ok(Array.isArray(ownerKeys.body));
  const staffKeys = await api(`/users/keys/${priv.id}`, { token: mintToken(U.staff) });
  assert.equal(staffKeys.status, 200);

  // Public accounts stay bootstrappable for E2EE (behaviour preserved).
  const publicKeys = await api(`/users/keys/${U.owner.id}`);
  assert.equal(publicKeys.status, 200);
  assert.ok(Array.isArray(publicKeys.body));

  // An unknown user is a 404, not an empty key set.
  const missing = await api('/users/keys/00000000-0000-0000-0000-000000000000');
  assert.equal(missing.status, 404);
});

test('group5: moderation resolve enforces the action allowlist and single-shot claim', { skip: SKIP }, async () => {
  const target = await makePost({ userId: U.owner.id, status: 'active', state: 'Odisha', district: 'Cuttack' });
  const report = await prisma.report.create({
    data: {
      targetType: 'post',
      targetId: target.id,
      reporterId: U.owner.id,
      reasonCode: 'spam',
      reasonText: 'group5 fixture report',
      status: 'pending'
    }
  });
  created.reports.push(report.id);

  const mod = mintToken(U.mod);

  const queue = await api('/moderation/reports', { token: mod });
  assert.equal(queue.status, 200);
  const queuedReport = queue.body.find((item) => item.id === report.id);
  assert.ok(queuedReport, 'fixture report must be in the moderator queue');
  assert.equal(Object.hasOwn(queuedReport.reporter, 'phone'), false, 'moderator queue must minimise reporter contact data');

  // An action that does not belong to a post report is refused…
  const wrongAction = await api(`/moderation/reports/${report.id}/resolve`, {
    method: 'POST',
    token: mod,
    body: { action: 'ban_user' }
  });
  assert.equal(wrongAction.status, 400);

  // …and so is an action nobody has ever heard of.
  const unknownAction = await api(`/moderation/reports/${report.id}/resolve`, {
    method: 'POST',
    token: mod,
    body: { action: 'destroy_everything' }
  });
  assert.equal(unknownAction.status, 400);

  // Neither refusal may touch the report or the target.
  let row = await prisma.report.findUnique({ where: { id: report.id } });
  assert.equal(row.status, 'pending', 'a refused action must not mark the report handled');
  let post = await prisma.post.findUnique({ where: { id: target.id } });
  assert.equal(post.status, 'active');

  // A valid action resolves report + target + audit row in one transaction.
  const ok = await api(`/moderation/reports/${report.id}/resolve`, {
    method: 'POST',
    token: mod,
    body: { action: 'remove_post', note: 'group5 fixture' }
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.report.status, 'action_taken');
  assert.equal(ok.body.targetUpdated.status, 'removed');

  row = await prisma.report.findUnique({ where: { id: report.id } });
  assert.equal(row.status, 'action_taken');
  assert.equal(row.handledById, U.mod.id);

  post = await prisma.post.findUnique({ where: { id: target.id } });
  assert.equal(post.status, 'removed');

  const actions = await prisma.moderationAction.findMany({ where: { targetId: target.id } });
  assert.equal(actions.length, 1, 'exactly one audit row');
  assert.equal(actions[0].action, 'remove_post');
  created.modActions.push(...actions.map((a) => a.id));

  // Re-resolving an already-handled report is refused (claim-first).
  const again = await api(`/moderation/reports/${report.id}/resolve`, {
    method: 'POST',
    token: mod,
    body: { action: 'approve_post' }
  });
  assert.equal(again.status, 409);

  // Two moderators racing on one fresh report: exactly one may win.
  const raceTarget = await makePost({ userId: U.owner.id, status: 'active', state: 'Odisha', district: 'Cuttack' });
  const raceReport = await prisma.report.create({
    data: {
      targetType: 'post',
      targetId: raceTarget.id,
      reporterId: U.owner.id,
      reasonCode: 'spam',
      status: 'pending'
    }
  });
  created.reports.push(raceReport.id);

  const [r1, r2] = await Promise.all([
    api(`/moderation/reports/${raceReport.id}/resolve`, {
      method: 'POST',
      token: mod,
      body: { action: 'approve_post' }
    }),
    api(`/moderation/reports/${raceReport.id}/resolve`, {
      method: 'POST',
      token: mod,
      body: { action: 'remove_post' }
    })
  ]);
  assert.deepEqual([r1.status, r2.status].sort(), [200, 409], 'exactly one winner');

  const raceActions = await prisma.moderationAction.findMany({ where: { targetId: raceTarget.id } });
  assert.equal(raceActions.length, 1, 'the losing request must not leave an audit row');
  created.modActions.push(...raceActions.map((a) => a.id));
});

test('group5: chat enforces input validation and block checks on create + send', { skip: SKIP }, async () => {
  const me = mintToken(U.kycA); // KYC-verified by an earlier test

  // 1) Happy path: a KYC-verified user opens a 1-1 conversation.
  const opened = await api('/chat/conversations', {
    method: 'POST',
    token: me,
    body: { userId: U.kycB.id }
  });
  assert.equal(opened.status, 200);
  const convoId = opened.body.id;
  created.conversations.push(convoId);

  // 2) Message input validation — all refused BEFORE anything is stored.
  const badType = await api(`/chat/conversations/${convoId}/messages`, {
    method: 'POST',
    token: me,
    body: { type: 'sticker', ciphertext: 'x' }
  });
  assert.equal(badType.status, 400);

  const huge = await api(`/chat/conversations/${convoId}/messages`, {
    method: 'POST',
    token: me,
    body: { ciphertext: 'a'.repeat(64 * 1024 + 1) }
  });
  assert.equal(huge.status, 400);

  const badMedia = await api(`/chat/conversations/${convoId}/messages`, {
    method: 'POST',
    token: me,
    body: { ciphertext: 'x', mediaUrl: 'https://evil.example/steal' }
  });
  assert.equal(badMedia.status, 400);

  const traversal = await api(`/chat/conversations/${convoId}/messages`, {
    method: 'POST',
    token: me,
    body: { ciphertext: 'x', mediaUrl: '/files/../secret' }
  });
  assert.equal(traversal.status, 400);

  // A well-formed message still goes through (functionality preserved).
  const good = await api(`/chat/conversations/${convoId}/messages`, {
    method: 'POST',
    token: me,
    body: { ciphertext: 'group5-fixture-message' }
  });
  assert.equal(good.status, 200);
  assert.equal(good.body.type, 'text');

  // Seed the accepted state for this pagination-focused test. The separate
  // request-acceptance flow has its own KYC-gated integration coverage.
  await prisma.conversation.update({
    where: { id: convoId },
    data: { status: 'accepted' }
  });

  // Message-list paging is validated too (participant-scoped, non-sensitive).
  const badPage = await api(`/chat/conversations/${convoId}/messages?limit=abc`, { token: me });
  assert.equal(badPage.status, 400);
  const goodPage = await api(`/chat/conversations/${convoId}/messages?limit=10`, { token: me });
  assert.equal(goodPage.status, 200, JSON.stringify(goodPage.body));
  assert.ok(Array.isArray(goodPage.body));
  const latestPage = await api(`/chat/conversations/${convoId}/messages?limit=10&cursor=latest`, { token: me });
  assert.equal(latestPage.status, 200);
  assert.ok(Array.isArray(latestPage.body.messages));
  assert.equal(latestPage.body.messages.at(-1).ciphertext, 'group5-fixture-message');
  assert.equal(latestPage.body.nextCursor, null);

  // 3) A block in either direction gates BOTH create and send.
  const block = await prisma.block.create({
    data: { blockerId: U.kycB.id, blockedId: U.kycA.id }
  });
  created.blocks.push(block.id);

  const sendBlocked = await api(`/chat/conversations/${convoId}/messages`, {
    method: 'POST',
    token: me,
    body: { ciphertext: 'must not land' }
  });
  assert.equal(sendBlocked.status, 403);

  const createBlocked = await api('/chat/conversations', {
    method: 'POST',
    token: me,
    body: { userId: U.kycB.id }
  });
  assert.equal(createBlocked.status, 403);

  // The blocked message really was not stored.
  const after = await api(`/chat/conversations/${convoId}/messages`, { token: me });
  assert.equal(after.status, 200);
  assert.equal(after.body.length, 1, 'only the pre-block message may exist');
});

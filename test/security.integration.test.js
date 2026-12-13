// test/security.integration.test.js — Phase 1 security regression INTEGRATION
// tests. Spawns the real API server (src/server.js) against the local
// PostgreSQL database, mints real JWTs and exercises every fix over HTTP.
//
// If PostgreSQL is unreachable the whole file is skipped (npm test stays green
// on machines without a database); with a database present every test runs.
//
// Covers items 1-8 of Phase 1.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('child_process');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
require('dotenv').config();

const REPO_ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.TEST_PORT || 4310);
const BASE = `http://127.0.0.1:${PORT}`;
const JWT_SECRET = process.env.JWT_SECRET;
const UPLOADS_DIR = path.join(REPO_ROOT, 'uploads');

// ---------------------------------------------------------------------------
// Database probe (synchronous, at load time) — decides skip vs run.
// ---------------------------------------------------------------------------
function probeDb() {
  const script =
    "require('dotenv').config();" +
    "const p=require('./src/config/prisma');" +
    "p.$queryRawUnsafe('SELECT 1').then(()=>process.exit(0)).catch(()=>process.exit(1));";
  const r = spawnSync(process.execPath, ['-e', script], {
    cwd: REPO_ROOT,
    timeout: 20000,
    env: process.env
  });
  return r.status === 0;
}

const dbOk = probeDb();
const SKIP = dbOk ? false : 'PostgreSQL unavailable — integration tests skipped';

const prisma = dbOk ? require('../src/config/prisma') : null;

// ---------------------------------------------------------------------------
// Process-level state
// ---------------------------------------------------------------------------
let apiProc = null;
let apiOut = '';
let mockOcr = null;
let mockOcrPort = 0;
let nextOcrResponse = null; // body returned by the mock Cashfree OCR endpoint

const created = { users: [], posts: [], tickets: [], kycs: [], files: [] };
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
  return { status: res.status, body: json };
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
  await makeUser('suspended', { displayName: 'Suspended Sam', status: 'suspended' });
  await makeUser('staff', { displayName: 'Support Staff', role: 'support' });
  await makeUser('admin', { displayName: 'Admin Ada', role: 'admin' });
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
const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('0123456789abcdef')
]);
const JPEG_BYTES = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('0123456789abcdef')]);
const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj\nfixture');
const TEXT_BYTES = Buffer.from('hello world, this is definitely not a document');

async function upload(token, { name, type, bytes }) {
  const fd = new FormData();
  fd.append('file', new Blob([bytes], { type }), name);
  return api('/storage/upload', { method: 'POST', token, body: fd });
}

async function kyc(token, { docNumber, name = 'doc.png', type = 'image/png', bytes = PNG_BYTES }) {
  const fd = new FormData();
  fd.append('file', new Blob([bytes], { type }), name);
  fd.append('docType', 'pan');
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

  mockOcr = await startMockOcr();
  mockOcrPort = mockOcr.address().port;

  apiProc = spawn(process.execPath, ['src/server.js'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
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
    if (created.posts.length) {
      await prisma.post.deleteMany({ where: { id: { in: created.posts } } });
    }
    await prisma.user.deleteMany({ where: { id: { in: created.users } } });
    for (const f of created.files) {
      fs.rmSync(path.join(UPLOADS_DIR, f), { force: true });
    }
  } catch (err) {
    console.error('fixture cleanup failed:', err);
  }

  if (mockOcr) await new Promise((r) => mockOcr.close(r));

  if (apiProc) {
    apiProc.kill('SIGTERM');
    const deadline = Date.now() + 12000;
    while (apiProc.exitCode === null && Date.now() < deadline) {
      await sleep(100);
    }
    if (apiProc.exitCode === null) apiProc.kill('SIGKILL');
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
  assert.equal(req2.status, 403);
  assert.equal(req2.body.error, 'Account suspended');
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
// Item 3 — profileVisibility enforcement
// ===========================================================================
test('item3: private profile 403s for anonymous callers', { skip: SKIP }, async () => {
  const r = await api(`/users/${U.other.id}`);
  assert.equal(r.status, 403);
  assert.equal(r.body.error, 'Private profile');
});

test('item3: private profile 403s for another authenticated user', { skip: SKIP }, async () => {
  const r = await api(`/users/${U.other.id}`, { token: mintToken(U.owner) });
  assert.equal(r.status, 403);
  assert.equal(r.body.error, 'Private profile');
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
  const before = fs.readdirSync(UPLOADS_DIR);
  const r = await upload(mintToken(U.owner), { name: 'lie.png', type: 'image/png', bytes: TEXT_BYTES });
  assert.equal(r.status, 415);
  assert.equal(r.body.reason, 'unrecognized_content');
  const after = fs.readdirSync(UPLOADS_DIR);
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
  const up = await upload(mintToken(U.owner), { name: 'served.png', type: 'image/png', bytes: PNG_BYTES });
  assert.equal(up.status, 200);
  created.files.push(path.basename(up.body.path));

  const res = await fetch(BASE + up.body.path);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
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

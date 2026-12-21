// test/m2.abuse.integration.test.js — Phase 2 M2 end-to-end checks against
// the REAL spawned API server (src/server.js) on an isolated, guarded test
// database (port 4350):
//
//  API-02 — list endpoints paginate: default cap enforced, limit > 100 → 400,
//           malformed limit/offset → 400, raw-array response shape preserved.
//  API-03 — write-endpoint input caps enforced end-to-end (consent enum,
//           key material, support subject/message/category, device id,
//           report reasonCode/reasonText).
//  API-07 — new rate limits trip for real: per-user write budgets (report
//           10/min, votes 120/min, comments 60/min, follow 120/min, chat
//           240/min, post create 10/min, govt status 60/min, mark-read
//           120/min) with exact boundaries, and per-IP mount budgets
//           (/users 300, /moderation 60, /support 60, /devices 30,
//           /whatsapp 30 per minute). Exhaustion tests run LAST — they trip
//           their limiter for the rest of this server's life.
//  API-08 — enable flow: constant `200 { success: true }` for disabled and
//           unknown numbers, OTP delivery ONLY for the disabled account
//           (dev fallback log line, masked phone), state revealed only
//           post-OTP, per-number OTP throttle (429 + Retry-After), and the
//           4 KB body cap (413).
//  DB-02  — device ownership: owner update/unregister, foreign 403, free-id
//           create, id cap.
//  DB-04  — duplicate report → idempotent 200 with the EXISTING row (also
//           under a concurrent race), exactly one row in the table.
//  PRIV-03 — report against a non-existent (and malformed) target → 404.
//  OBS-03 — no raw phone number anywhere in the server's log output, not
//           even from the new enable-flow fallback line.
//
// The OTP fallback log line is the DEV delivery channel (no WhatsApp bridge
// in tests) and is asserted here; production never prints it (unit-tested).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('child_process');
const path = require('path');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { canonicalConversationPair } = require('../src/lib/conversationPair');
require('dotenv').config();

const { assertSafeTestDatabase, prepareIntegrationDatabase } = require('./helpers/testDbGuard');

const REPO_ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.M2_TEST_PORT || 4350);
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
// Process-level state
// ---------------------------------------------------------------------------
let apiProc = null;
let apiOut = '';

const created = {
  users: [], posts: [], kycs: [], comments: [], reports: [],
  consents: [], keys: [], tickets: [], votes: [], devices: [], follows: [], conversations: []
};
const U = {};

function mintToken(user) {
  return jwt.sign({ id: user.id, phone: user.phone, roles: [] }, JWT_SECRET, { expiresIn: '1h' });
}

async function api(pathname, { method = 'GET', token, body, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined) {
    h['Content-Type'] = 'application/json';
    payload = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const res = await fetch(BASE + pathname, { method, headers: h, body: payload });
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, body: json, headers: res.headers };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(fn, timeoutMs = 8000, label = 'condition') {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await fn();
    if (v) return v;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function sha256(v) {
  return crypto.createHash('sha256').update(v).digest('hex');
}

async function makeUser(key, data) {
  const user = await prisma.user.create({ data: { phone: nextPhone(), ...data } });
  created.users.push(user.id);
  U[key] = user;
  return user;
}

async function makeKyc(user) {
  const kyc = await prisma.userKyc.create({
    data: {
      userId: user.id,
      docType: 'pan',
      docHash: sha256(`M2KYC${user.id}`),
      fullName: `M2 ${user.displayName || 'User'}`,
      status: 'verified',
      verifiedAt: new Date()
    }
  });
  created.kycs.push(kyc.id);
  return kyc;
}

let phoneCounter = 0;
function nextPhone() {
  const run = String(Date.now() % 1000000000).padStart(9, '0');
  phoneCounter += 1;
  return '9' + run.slice(0, 7) + String(phoneCounter).padStart(2, '0');
}

// Exhaustion helper: fire `fn` until a 429 (or `cap` requests) and return
// every status seen, in order.
async function runTo429(fn, cap) {
  const statuses = [];
  for (let i = 0; i < cap; i++) {
    const r = await fn();
    statuses.push(r.status);
    if (r.status === 429) break;
  }
  return statuses;
}

function non429(statuses) {
  return statuses.filter((s) => s !== 429).length;
}

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------
before(async () => {
  if (!dbOk) return;

  // Loud failure if the schema is not in the expected state.
  await prisma.user.findFirst({ select: { phone: true } });

  apiProc = spawn(process.execPath, ['src/server.js'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      DATABASE_URL: TEST_DATABASE_URL,
      PORT: String(PORT),
      // Integration tests assert the deterministic dev fallback log. Never
      // inherit a live WhatsApp bridge from the developer's shell/.env.
      ENABLE_WHATSAPP: 'false'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  apiProc.stdout.on('data', (d) => { apiOut += d.toString(); });
  apiProc.stderr.on('data', (d) => { apiOut += d.toString(); });

  await waitFor(async () => {
    try {
      const r = await fetch(`${BASE}/healthz`);
      return r.ok;
    } catch { return false; }
  }, 30000, 'API server to become healthy');

  // Fixtures -------------------------------------------------------------
  await makeUser('mod', { displayName: 'M2 Mod', role: 'moderator' });
  await makeUser('member', { displayName: 'M2 Member' });
  await makeUser('reporter', { displayName: 'M2 Reporter' });
  await makeUser('voter', { displayName: 'M2 Voter' });
  await makeUser('follower', { displayName: 'M2 Follower' });
  await makeUser('followee', { displayName: 'M2 Followee' });
  await makeUser('deviceOwner', { displayName: 'M2 Device Owner' });
  await makeUser('deviceForeign', { displayName: 'M2 Device Foreign' });
  await makeUser('disabled', { displayName: 'M2 Disabled', status: 'disabled' });
  // Exhaustion users — fresh per-user limiter keys, KYC where the route
  // requires it (the limiter sits AFTER requireKycVerified).
  await makeUser('exReport', { displayName: 'M2 Ex Report' });
  await makeUser('exVote', { displayName: 'M2 Ex Vote' });
  await makeUser('exComment', { displayName: 'M2 Ex Comment' });
  await makeUser('exFollow', { displayName: 'M2 Ex Follow' });
  await makeUser('exChat', { displayName: 'M2 Ex Chat' });
  await makeUser('exPost', { displayName: 'M2 Ex Post' });
  await makeUser('exGovt', {
    displayName: 'M2 Ex Govt', role: 'govt',
    govtState: 'Odisha', govtDistrict: null
  });
  await makeUser('exNotif', { displayName: 'M2 Ex Notif' });
  await makeUser('postOwner', { displayName: 'M2 Post Owner' });
  await makeUser('commentAuthor', { displayName: 'M2 Comment Author' });

  for (const key of [
    'reporter', 'voter', 'follower', 'exReport', 'exVote', 'exComment',
    'exFollow', 'exChat', 'exPost'
  ]) {
    await makeKyc(U[key]);
  }

  // A phone that exists NOWHERE in the DB and whose last-4 differs from the
  // disabled account's (so the two fallback-log masks never collide).
  U.unknownPhone = null;
  for (const cand of ['9111199999', '9111188888', '9111177777', '9111166666']) {
    if (cand.slice(-4) === U.disabled.phone.slice(-4)) continue;
    const hit = await prisma.user.findUnique({ where: { phone: cand } });
    if (!hit) { U.unknownPhone = cand; break; }
  }
  if (!U.unknownPhone) throw new Error('could not find a collision-free unknown phone fixture');

  // Fixture post + 55 comments for the default-cap pagination proof.
  U.post = await prisma.post.create({
    data: {
      userId: U.postOwner.id,
      imageUrl: '/files/m2-fixture.jpg',
      description: 'M2 integration fixture',
      category: 'road',
      lat: 20.29,
      lng: 85.84,
      state: 'Odisha',
      district: 'Bhubaneswar',
      status: 'active'
    }
  });
  created.posts.push(U.post.id);

  const rows = [];
  for (let i = 0; i < 55; i++) {
    rows.push({ postId: U.post.id, userId: U.commentAuthor.id, text: `m2 fixture comment ${i}` });
  }
  const createdComments = await prisma.comment.createMany({ data: rows });
  created.comments.push({ postId: U.post.id, count: createdComments.count });
});

after(async () => {
  if (apiProc) {
    apiProc.kill('SIGTERM');
    const deadline = Date.now() + 12000;
    while (apiProc.exitCode === null && apiProc.signalCode === null && Date.now() < deadline) await sleep(100);
    if (apiProc.exitCode === null && apiProc.signalCode === null) apiProc.kill('SIGKILL');
  }

  if (!dbOk) return;
  // Each step runs independently: one failing delete must never skip the
  // ones after it (the first draft lost whole fixture sets that way —
  // SupportMessage rows blocked the ticket delete, which then skipped
  // devices/users entirely).
  const steps = [
    ['reports', () => prisma.report.deleteMany({
      where: { OR: [{ reporterId: { in: created.users } }, { targetId: { in: created.posts } }] }
    })],
    ['votes', () => prisma.postVote.deleteMany({ where: { postId: { in: created.posts } } })],
    ['comments', () => prisma.comment.deleteMany({ where: { postId: { in: created.posts } } })],
    ['consents', () => prisma.userConsent.deleteMany({ where: { userId: { in: created.users } } })],
    ['keys', () => prisma.userKey.deleteMany({ where: { userId: { in: created.users } } })],
    ['support messages', () => prisma.supportMessage.deleteMany({ where: { senderId: { in: created.users } } })],
    ['tickets', () => prisma.supportTicket.deleteMany({ where: { userId: { in: created.users } } })],
    ['follows', () => prisma.follow.deleteMany({ where: { followerId: { in: created.users } } })],
    ['conversation participants', () => prisma.conversationParticipant.deleteMany({ where: { conversationId: { in: created.conversations } } })],
    ['conversations', () => prisma.conversation.deleteMany({ where: { id: { in: created.conversations } } })],
    ['devices', () => prisma.device.deleteMany({ where: { userId: { in: created.users } } })],
    ['notifications', () => prisma.notification.deleteMany({ where: { userId: { in: created.users } } })],
    ['kycs', () => prisma.userKyc.deleteMany({ where: { userId: { in: created.users } } })],
    ['posts', () => prisma.post.deleteMany({ where: { id: { in: created.posts } } })],
    ['users', () => prisma.user.deleteMany({ where: { id: { in: created.users } } })]
  ];
  for (const [name, step] of steps) {
    try {
      await step();
    } catch (err) {
      console.error(`fixture cleanup step "${name}" failed:`, err.message);
    }
  }
  await prisma.$disconnect();
});

// DB-M4/R-6 — direct conversations are unique for an unordered user pair.
test('DB-M4: concurrent direct-conversation creation converges on one canonical row', { skip: SKIP }, async () => {
  const [fromReporter, fromVoter] = await Promise.all([
    api('/chat/conversations', {
      method: 'POST',
      token: mintToken(U.reporter),
      body: { userId: U.voter.id }
    }),
    api('/chat/conversations', {
      method: 'POST',
      token: mintToken(U.voter),
      body: { userId: U.reporter.id }
    })
  ]);

  // Depending on the interleaving, the losing request either observes the
  // pending pair and receives the intentional 409, or loses the unique-index
  // race and receives the canonical row. Both outcomes must leave one thread.
  assert.ok([200, 201, 409].includes(fromReporter.status), JSON.stringify(fromReporter.body));
  assert.ok([200, 201, 409].includes(fromVoter.status), JSON.stringify(fromVoter.body));

  const pairKey = canonicalConversationPair(U.reporter.id, U.voter.id);
  const rows = await prisma.conversation.findMany({ where: { pairKey }, select: { id: true, status: true } });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'pending');
  for (const response of [fromReporter, fromVoter]) {
    if ([200, 201].includes(response.status)) assert.equal(response.body.id, rows[0].id);
  }
  created.conversations.push(rows[0].id);
});

// ===========================================================================
// API-02 — pagination: defaults, bounds, malformed input
// ===========================================================================
test('API-02: comments paginate — default cap 50 over a 55-row fixture', { skip: SKIP }, async () => {
  const def = await api(`/comments/post/${U.post.id}`);
  assert.equal(def.status, 200);
  assert.ok(Array.isArray(def.body), 'list endpoints keep the raw-array shape');
  assert.equal(def.body.length, 50, 'default limit is 50');

  const full = await api(`/comments/post/${U.post.id}?limit=100`);
  assert.equal(full.status, 200);
  assert.equal(full.body.length, 55, 'explicit limit within the cap returns every row');

  const paged = await api(`/comments/post/${U.post.id}?limit=2&offset=53`);
  assert.equal(paged.status, 200);
  assert.equal(paged.body.length, 2, 'offset past the default page works');
});

test('API-02: limit/offset validation — >100 and malformed values are 400', { skip: SKIP }, async () => {
  const cases = [
    `/comments/post/${U.post.id}?limit=1000`,
    `/comments/post/${U.post.id}?limit=abc`,
    `/comments/post/${U.post.id}?offset=-1`,
    '/support/tickets?limit=1000',
    '/support/tickets?limit=1.5',
    '/chat/conversations?limit=1000',
    '/chat/conversations?offset=junk',
    '/moderation/reports?limit=1000',
    '/users/keys/me?limit=1000',
    '/users/blocked?limit=1000',
    '/users/consent?limit=1000'
  ];
  for (const url of cases) {
    const token = url.startsWith('/moderation') ? mintToken(U.mod) : mintToken(U.member);
    const r = await api(url, { token });
    assert.equal(r.status, 400, `${url} must reject the out-of-range/malformed paging input`);
    assert.ok(r.body && r.body.error, `${url} must explain the rejection`);
  }
});

test('API-02: bounded pages actually bound — support + chat + queue', { skip: SKIP }, async () => {
  // One real ticket for the member (also exercises the create caps below).
  const created1 = await api('/support/tickets', {
    method: 'POST',
    token: mintToken(U.member),
    body: { subject: 'M2 integration subject', message: 'hello there', category: 'billing' }
  });
  assert.equal(created1.status, 200);
  created.tickets.push(created1.body.id);

  const one = await api('/support/tickets?limit=1', { token: mintToken(U.member) });
  assert.equal(one.status, 200);
  assert.equal(one.body.length, 1, 'limit=1 returns exactly one row');
  // draft-7 rate-limit headers ride along even when the budget is not hit.
  assert.ok(
    one.headers.get('ratelimit') || one.headers.get('ratelimit-limit'),
    'the support mount limiter must attach draft-7 headers'
  );

  const conv = await api('/chat/conversations?limit=1', { token: mintToken(U.member) });
  assert.equal(conv.status, 200);
  assert.ok(Array.isArray(conv.body));

  const queue = await api('/moderation/reports?limit=2', { token: mintToken(U.mod) });
  assert.equal(queue.status, 200);
  assert.ok(Array.isArray(queue.body));
  assert.ok(queue.body.length <= 2, 'queue page respects the requested bound');
});

// ===========================================================================
// API-03 — input caps end-to-end
// ===========================================================================
test('API-03: consent type enum + version pattern are enforced', { skip: SKIP }, async () => {
  const token = mintToken(U.member);

  const badType = await api('/users/consent', {
    method: 'POST', token, body: { type: 'bogus', version: '1.0', accepted: true }
  });
  assert.equal(badType.status, 400, 'undocumented consent type must be refused');

  const badVersion = await api('/users/consent', {
    method: 'POST', token, body: { type: 'terms', version: 'not a version!', accepted: true }
  });
  assert.equal(badVersion.status, 400, 'version must match the documented pattern');

  const ok = await api('/users/consent', {
    method: 'POST', token, body: { type: 'terms', version: '1.0', accepted: true }
  });
  assert.equal(ok.status, 200);
  created.consents.push(ok.body.id);
  assert.equal(ok.body.type, 'terms');

  const list = await api('/users/consent', { token });
  assert.equal(list.status, 200);
  assert.ok(Array.isArray(list.body));
  assert.ok(list.body.length >= 1);
});

test('API-03: key material caps are enforced', { skip: SKIP }, async () => {
  const token = mintToken(U.member);

  const bigKey = await api('/users/keys', {
    method: 'POST', token,
    body: { publicKey: 'x'.repeat(2049), algorithm: 'x25519' }
  });
  assert.equal(bigKey.status, 400, 'publicKey over 2048 chars must be refused');

  const badAlg = await api('/users/keys', {
    method: 'POST', token, body: { publicKey: 'pk-m2', algorithm: 'bad alg!' }
  });
  assert.equal(badAlg.status, 400, 'algorithm must match the documented pattern');

  const ok = await api('/users/keys', {
    method: 'POST', token, body: { publicKey: 'pk-m2', algorithm: 'x25519', deviceId: 'd-m2' }
  });
  assert.equal(ok.status, 200);
  created.keys.push(ok.body.id);

  const mine = await api('/users/keys/me', { token });
  assert.equal(mine.status, 200);
  assert.ok(Array.isArray(mine.body));
  assert.ok(mine.body.length >= 1);
});

test('API-03: support subject/message/category caps are enforced', { skip: SKIP }, async () => {
  const token = mintToken(U.member);
  const shortSubject = await api('/support/tickets', {
    method: 'POST', token, body: { subject: 'abc', message: 'hello there' }
  });
  assert.equal(shortSubject.status, 400, 'subject < 5 chars refused');

  const longSubject = await api('/support/tickets', {
    method: 'POST', token, body: { subject: 's'.repeat(201), message: 'hello there' }
  });
  assert.equal(longSubject.status, 400, 'subject > 200 chars refused');

  const longMessage = await api('/support/tickets', {
    method: 'POST', token, body: { subject: 'valid subject', message: 'm'.repeat(5001) }
  });
  assert.equal(longMessage.status, 400, 'message > 5000 chars refused');

  const longCategory = await api('/support/tickets', {
    method: 'POST', token, body: { subject: 'valid subject', message: 'hello there', category: 'c'.repeat(41) }
  });
  assert.equal(longCategory.status, 400, 'category > 40 chars refused');
});

test('API-03: device id cap is enforced on register and unregister', { skip: SKIP }, async () => {
  const token = mintToken(U.deviceOwner);
  const tooLong = await api('/devices/register', {
    method: 'POST', token, body: { deviceId: 'd'.repeat(129) }
  });
  assert.equal(tooLong.status, 400, 'deviceId over 128 chars refused');

  const unregTooLong = await api('/devices/unregister', {
    method: 'POST', token, body: { deviceId: 'd'.repeat(129) }
  });
  assert.equal(unregTooLong.status, 400, 'unregister enforces the same cap');
});

// ===========================================================================
// DB-02 — device ownership (real server, real DB)
// ===========================================================================
test('DB-02: owner updates idempotently, foreign account gets 403', { skip: SKIP }, async () => {
  const deviceId = 'm2-device-1';
  const ownerTok = mintToken(U.deviceOwner);
  const foreignTok = mintToken(U.deviceForeign);

  const reg = await api('/devices/register', {
    method: 'POST', token: ownerTok,
    body: { deviceId, deviceLabel: 'first' }
  });
  assert.equal(reg.status, 200);
  assert.equal(reg.body.ok, true);
  created.devices.push(deviceId);

  const foreign = await api('/devices/register', {
    method: 'POST', token: foreignTok,
    body: { deviceId, deviceLabel: 'hijack' }
  });
  assert.equal(foreign.status, 403, 'a device id owned by someone else is refused');
  const still = await prisma.device.findUnique({ where: { id: deviceId } });
  assert.equal(still.userId, U.deviceOwner.id, 'the foreign attempt must not steal the row');
  assert.equal(still.deviceLabel, 'first', 'the foreign attempt must not overwrite it');

  const again = await api('/devices/register', {
    method: 'POST', token: ownerTok,
    body: { deviceId, deviceLabel: 'second' }
  });
  assert.equal(again.status, 200, 'the owner re-registering is an idempotent update');
  assert.equal(again.body.ok, true);
  const updated = await prisma.device.findUnique({ where: { id: deviceId } });
  assert.equal(updated.deviceLabel, 'second');

  const unreg = await api('/devices/unregister', {
    method: 'POST', token: ownerTok, body: { deviceId }
  });
  assert.equal(unreg.status, 200);
  const off = await prisma.device.findUnique({ where: { id: deviceId } });
  assert.equal(off.connected, false, 'unregister marks the device offline');

  // A foreign unregister of a device that exists → still scoped to the
  // caller: updateMany matches nothing, answer stays 200 with ok:true and
  // the row is untouched (documented unregister semantics).
  const foreignUnreg = await api('/devices/unregister', {
    method: 'POST', token: foreignTok, body: { deviceId }
  });
  assert.equal(foreignUnreg.status, 200);
  const untouched = await prisma.device.findUnique({ where: { id: deviceId } });
  assert.equal(untouched.userId, U.deviceOwner.id);
});

// ===========================================================================
// DB-04 + PRIV-03 — report validation, dedupe idempotency, race
// ===========================================================================
test('PRIV-03: reporting a non-existent or malformed target is 404', { skip: SKIP }, async () => {
  const token = mintToken(U.reporter);

  const missing = await api('/moderation/report', {
    method: 'POST', token,
    body: { targetType: 'post', targetId: '00000000-0000-0000-0000-000000000009', reasonCode: 'spam' }
  });
  assert.equal(missing.status, 404, 'unknown target must be 404, never an inserted row');

  const malformed = await api('/moderation/report', {
    method: 'POST', token,
    body: { targetType: 'post', targetId: 'not-a-uuid', reasonCode: 'spam' }
  });
  assert.equal(malformed.status, 404, 'malformed ids keep the M1 404 contract (P2023)');
});

test('API-03: report reasonCode/reasonText are validated', { skip: SKIP }, async () => {
  const token = mintToken(U.reporter);

  const badCode = await api('/moderation/report', {
    method: 'POST', token,
    body: { targetType: 'post', targetId: U.post.id, reasonCode: 'bad code!' }
  });
  assert.equal(badCode.status, 400, 'reasonCode must be a machine-readable slug');

  const longText = await api('/moderation/report', {
    method: 'POST', token,
    body: { targetType: 'post', targetId: U.post.id, reasonCode: 'spam', reasonText: 't'.repeat(1001) }
  });
  assert.equal(longText.status, 400, 'reasonText over 1000 chars refused');
});

test('DB-04: a duplicate report returns the existing row (200), one row total', { skip: SKIP }, async () => {
  const token = mintToken(U.reporter);
  const payload = {
    targetType: 'post', targetId: U.post.id, reasonCode: 'spam',
    reasonText: 'integration fixture report'
  };

  const first = await api('/moderation/report', { method: 'POST', token, body: payload });
  assert.equal(first.status, 200);
  created.reports.push(first.body.id);

  const dup = await api('/moderation/report', { method: 'POST', token, body: payload });
  assert.equal(dup.status, 200, 'a retry must be idempotent, not an error');
  assert.equal(dup.body.id, first.body.id, 'the EXISTING row comes back');

  const rows = await prisma.report.count({
    where: { reporterId: U.reporter.id, targetType: 'post', targetId: U.post.id }
  });
  assert.equal(rows, 1, 'exactly one row per reporter/target');
});

test('DB-04: concurrent duplicate reports both succeed, still one row', { skip: SKIP }, async () => {
  const token = mintToken(U.reporter);
  // A REAL comment row — targetExists('comment', …) must find it (a post id
  // here would be a 404 before any race happens).
  const raceTarget = await prisma.comment.create({
    data: { postId: U.post.id, userId: U.commentAuthor.id, text: 'm2 race target' }
  });
  const payload = {
    targetType: 'comment', targetId: raceTarget.id, reasonCode: 'abuse',
    reasonText: 'race fixture'
  };

  const [a, b] = await Promise.all([
    api('/moderation/report', { method: 'POST', token, body: payload }),
    api('/moderation/report', { method: 'POST', token, body: payload })
  ]);
  assert.equal(a.status, 200, 'racer A must succeed');
  assert.equal(b.status, 200, 'racer B must get the idempotent 200, never 500/409');
  assert.equal(a.body.id, b.body.id, 'both racers see the same row');

  const rows = await prisma.report.count({
    where: { reporterId: U.reporter.id, targetType: 'comment', targetId: raceTarget.id }
  });
  assert.equal(rows, 1, 'the unique index collapses the race to one row');
});

// ===========================================================================
// API-01 regression — voting still idempotent under the new budgets
// ===========================================================================
test('API-01: voting an unknown post is 404; same vote toggles off', { skip: SKIP }, async () => {
  const token = mintToken(U.voter);

  const unknown = await api('/votes/00000000-0000-0000-0000-000000000008', {
    method: 'POST', token, body: { vote: 1 }
  });
  assert.equal(unknown.status, 404);

  const v1 = await api(`/votes/${U.post.id}`, { method: 'POST', token, body: { vote: 1 } });
  assert.equal(v1.status, 200);
  const v2 = await api(`/votes/${U.post.id}`, { method: 'POST', token, body: { vote: 1 } });
  assert.equal(v2.status, 200);
  assert.equal(v1.body.score, 1);
  assert.equal(v2.body.score, 0, 'repeat vote toggles off');

  const rows = await prisma.postVote.count({ where: { postId: U.post.id, userId: U.voter.id } });
  assert.equal(rows, 0, 'toggled-off vote row is removed');
});

test('follow: POST and DELETE both work through the shared write budget', { skip: SKIP }, async () => {
  const token = mintToken(U.follower);
  const follow = await api(`/follow/${U.followee.id}`, { method: 'POST', token });
  assert.equal(follow.status, 200);

  const unfollow = await api(`/follow/${U.followee.id}`, { method: 'DELETE', token });
  assert.equal(unfollow.status, 200);

  const rows = await prisma.follow.count({
    where: { followerId: U.follower.id, followingId: U.followee.id }
  });
  assert.equal(rows, 0, 'DELETE really removed the row');
});

// ===========================================================================
// API-08 — enable flow end-to-end (exactly 5 /auth requests: authLimiter
// is 5/min per IP, and these five ARE the budget).
// ===========================================================================
test('API-08: disabled account gets a delivered OTP and can re-enable', { skip: SKIP }, async () => {
  const phone = U.disabled.phone;
  const mask = `***${phone.slice(-4)}`;

  // 1) Constant-shape 200 — no state leaked.
  const req1 = await api('/auth/enable-request-otp', { method: 'POST', body: { phone } });
  assert.equal(req1.status, 200);
  assert.deepEqual(req1.body, { success: true }, 'response must be the constant 200');

  // The OTP arrives through the dev fallback log line (masked phone).
  const marker = `(FALLBACK) ENABLE OTP for ${mask}`;
  await waitFor(() => apiOut.includes(marker), 8000, 'enable OTP fallback log line');
  const line = apiOut.split('\n').find((l) => l.includes(marker));
  const otpMatch = line && line.match(/OTP for \*\*\*\d{4}: (\d{6})/);
  assert.ok(otpMatch, `fallback line must carry the OTP: ${line}`);
  const otp = otpMatch[1];
  assert.match(otp, /^\d{6}$/);

  // 2) Verify with the delivered code → re-enabled + logged in.
  const verify = await api('/auth/enable-verify', { method: 'POST', body: { phone, otp } });
  assert.equal(verify.status, 200, 'correct OTP re-enables the account');
  assert.equal(verify.body.success, true);
  assert.ok(typeof verify.body.token === 'string' && verify.body.token.split('.').length === 3,
    'a real JWT comes back');
  const after1 = await prisma.user.findUnique({ where: { id: U.disabled.id } });
  assert.equal(after1.status, 'active', 'the account is active again');
  U.disabled.status = 'active'; // keep the fixture honest for later assertions

  // 3) The per-number OTP throttle fires (30s window) — same constant-shape
  //    endpoint, uniform 429 + Retry-After regardless of account state.
  const throttled = await api('/auth/enable-request-otp', { method: 'POST', body: { phone } });
  assert.equal(throttled.status, 429, 'second code within the throttle window is 429');
  const retryAfter = Number(throttled.headers.get('retry-after'));
  assert.ok(Number.isFinite(retryAfter) && retryAfter >= 1, 'Retry-After must be set');
});

test('API-08: an unknown number gets the identical 200 and NO delivery', { skip: SKIP }, async () => {
  const phone = U.unknownPhone;
  const mask = `***${phone.slice(-4)}`;

  // 4) Identical body to the disabled-account response — no oracle.
  const req = await api('/auth/enable-request-otp', { method: 'POST', body: { phone } });
  assert.equal(req.status, 200);
  assert.deepEqual(req.body, { success: true }, 'unknown numbers answer identically');

  // Give any (wrong) delivery a moment to show up, then prove it never did.
  await sleep(700);
  assert.ok(!apiOut.includes(mask),
    `no fallback line may exist for an unknown number (mask ${mask})`);
  assert.ok(!apiOut.includes(phone), 'raw unknown phone must never reach the logs');
  assert.ok(!apiOut.includes(U.disabled.phone),
    'the raw disabled phone must never reach the logs either (OBS-03)');
});

test('API-08: the enable routes refuse oversized bodies with 413', { skip: SKIP }, async () => {
  // 5) bodyLimit runs on the route — Content-Length over 4 KB → 413.
  const big = await api('/auth/enable-request-otp', {
    method: 'POST', body: JSON.stringify({ phone: '9111199999', pad: 'x'.repeat(5000) })
  });
  assert.equal(big.status, 413, 'payload over the 4 KB OTP body cap is refused');
  assert.ok(big.body && big.body.error);
});

// ===========================================================================
// API-07 — rate-limit exhaustion. LAST: these tests trip their limiter for
// the rest of this server process's life, so nothing may follow them.
// ===========================================================================
test('API-07: report write budget — 10/min per user, 11th request is 429', { skip: SKIP }, async () => {
  const token = mintToken(U.exReport);
  const statuses = [];
  for (let i = 0; i < 11; i++) {
    const r = await api('/moderation/report', { method: 'POST', token, body: {} });
    statuses.push(r.status);
  }
  for (let i = 0; i < 10; i++) {
    assert.notEqual(statuses[i], 429, `request ${i + 1} is within the 10/min budget`);
    assert.equal(statuses[i], 400, `request ${i + 1} fails validation (counted anyway)`);
  }
  assert.equal(statuses[10], 429, 'the 11th report in a minute is throttled');
});

test('API-07: vote write budget — 120/min per user, 121st request is 429', { skip: SKIP }, async () => {
  const token = mintToken(U.exVote);
  const statuses = [];
  for (let i = 0; i < 121; i++) {
    const r = await api('/votes/00000000-0000-0000-0000-000000000007', {
      method: 'POST', token, body: {}
    });
    statuses.push(r.status);
  }
  for (let i = 0; i < 120; i++) {
    assert.notEqual(statuses[i], 429, `request ${i + 1} is within the 120/min budget`);
  }
  assert.equal(statuses[120], 429, 'the 121st vote in a minute is throttled');
});

test('API-07: comment write budget — 60/min per user, 61st request is 429', { skip: SKIP }, async () => {
  const token = mintToken(U.exComment);
  const statuses = [];
  for (let i = 0; i < 61; i++) {
    const r = await api(`/comments/${U.post.id}`, { method: 'POST', token, body: { text: 'x' } });
    statuses.push(r.status);
  }
  for (let i = 0; i < 60; i++) {
    assert.notEqual(statuses[i], 429, `request ${i + 1} is within the 60/min budget`);
  }
  assert.equal(statuses[60], 429, 'the 61st comment in a minute is throttled');
});

test('API-07: follow write budget — 120/min per user, 121st request is 429', { skip: SKIP }, async () => {
  const token = mintToken(U.exFollow);
  const statuses = [];
  for (let i = 0; i < 121; i++) {
    const r = await api('/follow/00000000-0000-0000-0000-000000000006', {
      method: 'POST', token
    });
    statuses.push(r.status);
  }
  for (let i = 0; i < 120; i++) {
    assert.notEqual(statuses[i], 429, `request ${i + 1} is within the 120/min budget`);
  }
  assert.equal(statuses[120], 429, 'the 121st follow in a minute is throttled');
});

test('API-07: chat write budget — 240/min per user, 241st request is 429', { skip: SKIP }, async () => {
  const token = mintToken(U.exChat);
  const statuses = [];
  for (let i = 0; i < 241; i++) {
    const r = await api('/chat/conversations', { method: 'POST', token, body: {} });
    statuses.push(r.status);
  }
  for (let i = 0; i < 240; i++) {
    assert.notEqual(statuses[i], 429, `request ${i + 1} is within the 240/min budget`);
  }
  assert.equal(statuses[240], 429, 'the 241st chat write in a minute is throttled');
});

test('API-07: post-create write budget — 10/min per user, 11th request is 429', { skip: SKIP }, async () => {
  const token = mintToken(U.exPost);
  const statuses = [];
  for (let i = 0; i < 11; i++) {
    const r = await api('/posts', { method: 'POST', token, body: {} });
    statuses.push(r.status);
  }
  for (let i = 0; i < 10; i++) {
    assert.notEqual(statuses[i], 429, `request ${i + 1} is within the 10/min budget`);
    assert.equal(statuses[i], 400, `request ${i + 1} fails validation (counted anyway)`);
  }
  assert.equal(statuses[10], 429, 'the 11th post create in a minute is throttled');
});

test('API-07: govt status write budget — 60/min per user, 61st request is 429', { skip: SKIP }, async () => {
  const token = mintToken(U.exGovt);
  const statuses = [];
  for (let i = 0; i < 61; i++) {
    const r = await api('/govt/posts/00000000-0000-0000-0000-000000000005/status', {
      method: 'POST', token, body: {}
    });
    statuses.push(r.status);
  }
  for (let i = 0; i < 60; i++) {
    assert.notEqual(statuses[i], 429, `request ${i + 1} is within the 60/min budget`);
    assert.equal(statuses[i], 400, `request ${i + 1} fails validation before any lookup (counted anyway)`);
  }
  assert.equal(statuses[60], 429, 'the 61st govt status change in a minute is throttled');
});

test('API-07: notification mark-read budget — 120/min per user, 121st request is 429', { skip: SKIP }, async () => {
  const token = mintToken(U.exNotif);
  const statuses = [];
  for (let i = 0; i < 121; i++) {
    const r = await api('/notifications/mark-read', { method: 'POST', token, body: {} });
    statuses.push(r.status);
  }
  for (let i = 0; i < 120; i++) {
    assert.notEqual(statuses[i], 429, `request ${i + 1} is within the 120/min budget`);
    assert.equal(statuses[i], 200, `request ${i + 1} succeeds (empty batch is a no-op)`);
  }
  assert.equal(statuses[120], 429, 'the 121st mark-read in a minute is throttled');
});

test('API-07: /users mount budget — 300/min per IP', { skip: SKIP }, async () => {
  const statuses = await runTo429(
    () => api('/users/check-username?username=ab12cd'),
    620
  );
  const last = statuses[statuses.length - 1];
  assert.equal(last, 429, 'the mount budget must trip within its cap');
  assert.ok(non429(statuses) >= 250,
    `most requests must sail through before the trip (got ${non429(statuses)})`);
});

test('API-07: /moderation mount budget — 60/min per IP', { skip: SKIP }, async () => {
  const statuses = await runTo429(() => api('/moderation/reports'), 130);
  assert.equal(statuses[statuses.length - 1], 429, 'the moderation budget must trip');
  // Functional traffic (queue reads + report writes, INCLUDING the per-user
  // report-exhaustion loop above, which also spends this IP budget) must
  // leave most of the 60/min window untouched.
  assert.ok(non429(statuses) >= 30,
    `functional traffic stays under budget (got ${non429(statuses)} through)`);
});

test('API-07: /support mount budget — 60/min per IP', { skip: SKIP }, async () => {
  const statuses = await runTo429(() => api('/support/tickets'), 130);
  assert.equal(statuses[statuses.length - 1], 429, 'the support budget must trip');
  assert.ok(non429(statuses) >= 45,
    `functional traffic stays under budget (got ${non429(statuses)} through)`);
});

test('API-07: /devices mount budget — 30/min per IP', { skip: SKIP }, async () => {
  const statuses = await runTo429(
    () => api('/devices/register', { method: 'POST', body: {} }),
    70
  );
  assert.equal(statuses[statuses.length - 1], 429, 'the device budget must trip');
  assert.ok(non429(statuses) >= 20,
    `functional traffic stays under budget (got ${non429(statuses)} through)`);
});

test('API-07: /whatsapp mount budget — 30/min per IP', { skip: SKIP }, async () => {
  const statuses = await runTo429(() => api('/whatsapp/admin/status'), 70);
  assert.equal(statuses[statuses.length - 1], 429, 'the whatsapp budget must trip');
  assert.ok(non429(statuses) >= 25,
    `functional traffic stays under budget (got ${non429(statuses)} through)`);
});

test('API-07: throttled responses carry draft-7 headers and a JSON error', { skip: SKIP }, async () => {
  // The /whatsapp budget is already tripped by the test above — one more
  // request proves the response shape without spending any other budget.
  const r = await api('/whatsapp/admin/status');
  assert.equal(r.status, 429);
  assert.ok(r.body && typeof r.body.error === 'string' && r.body.error.length > 0,
    'the 429 body is the documented JSON error');
  assert.ok(
    r.headers.get('ratelimit') || r.headers.get('ratelimit-limit'),
    'draft-7 RateLimit headers must be present on the 429'
  );
});

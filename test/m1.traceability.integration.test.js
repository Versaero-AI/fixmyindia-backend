// test/m1.traceability.integration.test.js — Phase 2 M1 end-to-end checks
// against the REAL spawned API server (src/server.js) on an isolated,
// guarded test database:
//
//  OBS-01 — every response carries X-Request-Id; exactly ONE structured
//           access log per request (success, 404 and error paths); the
//           access line masks sensitive query values.
//  OBS-03 — no raw phone number ever reaches the server's log output.
//  DB-03  — OTP login still works for brand-new phones (race-safe create).
//  DB-07  — concurrent username claims: exactly one 200, one 409.
//  API-01 — voting on an unknown post → 404; real votes stay idempotent.
//  API-05 — admin/support mutations with unknown ids → 404 (not 500).
//  C-7    — /healthz (dependency-free) and /readyz (bounded checks) work.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('child_process');
const path = require('path');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
require('dotenv').config();

const { assertSafeTestDatabase, prepareIntegrationDatabase } = require('./helpers/testDbGuard');

const REPO_ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.M1_TEST_PORT || 4340);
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

const created = { users: [], posts: [], kycs: [], votes: [], notifications: [] };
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

// Wait until the server's stdout contains an access-log record for reqId.
async function waitForAccessLog(reqId, from = 0, timeoutMs = 8000) {
  return waitFor(() => findAccessLog(reqId, from), timeoutMs, `access log for ${reqId}`);
}

// Parse apiOut from `from` and return the access record carrying reqId.
function findAccessLog(reqId, from = 0) {
  const lines = apiOut.slice(from).split('\n');
  for (const line of lines) {
    if (!line.includes('"event":"access"')) continue;
    try {
      const rec = JSON.parse(line);
      if (rec.reqId === reqId) return rec;
    } catch { /* partial line */ }
  }
  return null;
}

// All parsed access records written since `from`.
function accessRecordsSince(from = 0) {
  const out = [];
  for (const line of apiOut.slice(from).split('\n')) {
    if (!line.includes('"event":"access"')) continue;
    try {
      const rec = JSON.parse(line);
      if (rec.event === 'access') out.push(rec);
    } catch { /* partial line */ }
  }
  return out;
}

async function makeUser(key, data) {
  const user = await prisma.user.create({ data: { phone: nextPhone(), ...data } });
  created.users.push(user.id);
  U[key] = user;
  return user;
}

let phoneCounter = 0;
function nextPhone() {
  const run = String(Date.now() % 1000000000).padStart(9, '0');
  phoneCounter += 1;
  return '9' + run.slice(0, 7) + String(phoneCounter).padStart(2, '0');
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
      PORT: String(PORT)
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

  // Fixtures
  await makeUser('admin', { displayName: 'M1 Admin', role: 'admin' });
  await makeUser('staff', { displayName: 'M1 Staff', role: 'support' });
  await makeUser('raceA', { displayName: 'Race Alice' });
  await makeUser('raceB', { displayName: 'Race Bob' });
  await makeUser('voter', { displayName: 'M1 Voter' });
  await makeUser('owner', { displayName: 'M1 Post Owner' });

  // Verified KYC for the voter (vote route requires requireKycVerified).
  const kyc = await prisma.userKyc.create({
    data: {
      userId: U.voter.id,
      docType: 'pan',
      docHash: crypto.createHash('sha256').update(`M1KYC${U.voter.id}`).digest('hex'),
      fullName: 'M1 Voter',
      status: 'verified',
      verifiedAt: new Date()
    }
  });
  created.kycs.push(kyc.id);

  // Post to vote on.
  U.post = await prisma.post.create({
    data: {
      userId: U.owner.id,
      imageUrl: '/files/m1-fixture.jpg',
      description: 'M1 vote fixture',
      category: 'road',
      lat: 20.29,
      lng: 85.84,
      state: 'Odisha',
      district: 'Bhubaneswar',
      status: 'active'
    }
  });
  created.posts.push(U.post.id);
});

after(async () => {
  if (apiProc) {
    apiProc.kill('SIGTERM');
    const deadline = Date.now() + 12000;
    while (apiProc.exitCode === null && apiProc.signalCode === null && Date.now() < deadline) await sleep(100);
    if (apiProc.exitCode === null && apiProc.signalCode === null) apiProc.kill('SIGKILL');
  }

  if (!dbOk) return;
  try {
    await prisma.postVote.deleteMany({ where: { postId: { in: created.posts } } });
    await prisma.notification.deleteMany({ where: { userId: { in: created.users } } });
    await prisma.userKyc.deleteMany({ where: { id: { in: created.kycs } } });
    await prisma.userKyc.deleteMany({ where: { userId: { in: created.users } } });
    await prisma.post.deleteMany({ where: { id: { in: created.posts } } });
    await prisma.user.deleteMany({ where: { id: { in: created.users } } });
  } catch (err) {
    console.error('fixture cleanup failed:', err);
  }
  await prisma.$disconnect();
});

// ===========================================================================
// OBS-01 — request correlation + access logging
// ===========================================================================
test('OBS-01: a sane inbound X-Request-Id is echoed on the response', { skip: SKIP }, async () => {
  const r = await api('/healthz', { headers: { 'X-Request-Id': 'm1-Trace-42' } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-request-id'), 'm1-Trace-42');
});

test('OBS-01: a missing/invalid inbound id is replaced with a server-minted UUID', { skip: SKIP }, async () => {
  const missing = await api('/healthz');
  assert.match(missing.headers.get('x-request-id') || '', /^[0-9a-f-]{36}$/, 'UUID minted when absent');

  const hostile = await api('/healthz', { headers: { 'X-Request-Id': 'bad id with spaces' } });
  const echoed = hostile.headers.get('x-request-id') || '';
  assert.notEqual(echoed, 'bad id with spaces', 'hostile id must be discarded');
  assert.match(echoed, /^[0-9a-f-]{36}$/, 'replacement must be a UUID');
});

test('OBS-01: exactly one access log per request — 200 path', { skip: SKIP }, async () => {
  const mark = apiOut.length;
  const marker = `m1once${Date.now()}`;
  const r = await api(`/healthz?marker=${marker}`);
  assert.equal(r.status, 200);
  const reqId = r.headers.get('x-request-id');

  const rec = await waitForAccessLog(reqId, mark);
  assert.equal(rec.method, 'GET');
  assert.equal(rec.status, 200);
  assert.equal(rec.path, `/healthz?marker=${marker}`);
  assert.equal(typeof rec.durationMs, 'number');
  assert.equal(rec.reqId, reqId);

  // Exactly ONE access line for this id (no duplicates).
  await sleep(300); // give a straggler a chance to appear (it must not)
  const all = accessRecordsSince(mark).filter((a) => a.reqId === reqId);
  assert.equal(all.length, 1, `expected exactly one access line, got ${all.length}`);
});

test('OBS-01: access log is emitted on the 404 path and the body carries the same reqId', { skip: SKIP }, async () => {
  const mark = apiOut.length;
  const r = await api(`/definitely-not-a-route-${Date.now()}`);
  assert.equal(r.status, 404);
  const reqId = r.headers.get('x-request-id');
  assert.ok(reqId, 'X-Request-Id present on 404s');
  assert.equal(r.body.reqId, reqId, '404 body quotes the correlation id');

  const rec = await waitForAccessLog(reqId, mark);
  assert.equal(rec.status, 404);
  assert.ok(rec.path.startsWith('/definitely-not-a-route-'));
});

test('OBS-01: the global error handler returns the reqId and an access line is written', { skip: SKIP }, async () => {
  const mark = apiOut.length;
  // Malformed JSON body → body-parser SyntaxError → global error handler.
  const r = await api('/auth/request-otp', { method: 'POST', body: '{"phone":' });
  assert.equal(r.status, 400, `expected 400 from the error handler, got ${r.status}`);
  const reqId = r.headers.get('x-request-id');
  assert.ok(reqId, 'X-Request-Id present on error responses');
  assert.equal(r.body.reqId, reqId, 'error body quotes the correlation id');

  const rec = await waitForAccessLog(reqId, mark);
  assert.equal(rec.status, 400, 'access line records the real status');
});

test('OBS-01: sensitive query values are masked in the access log', { skip: SKIP }, async () => {
  const mark = apiOut.length;
  const phone = '9876543210';
  const r = await api(`/healthz?phone=${phone}&otp=555123&token=jwt-secret-value&limit=5`);
  assert.equal(r.status, 200);
  const reqId = r.headers.get('x-request-id');

  const rec = await waitForAccessLog(reqId, mark);
  assert.equal(rec.path, '/healthz?phone=***&otp=***&token=***&limit=5');
  const rawLine = apiOut.slice(mark);
  assert.ok(!rawLine.includes(phone), 'raw phone must not appear in the access log');
  assert.ok(!rawLine.includes('555123'), 'raw OTP must not appear in the access log');
  assert.ok(!rawLine.includes('jwt-secret-value'), 'raw token must not appear in the access log');
});

// ===========================================================================
// C-7 — health & readiness (regression for the observability baseline)
// ===========================================================================
test('C-7: /healthz is dependency-free and /readyz reports bounded checks', { skip: SKIP }, async () => {
  const h = await api('/healthz');
  assert.equal(h.status, 200);
  assert.equal(h.body.status, 'ok');

  const r = await api('/readyz');
  assert.ok([200, 503].includes(r.status), `readyz must be bounded, got ${r.status}`);
  assert.ok(r.body.checks, 'readyz exposes its checks');
  assert.ok(['ok', 'error'].includes(r.body.checks.database), 'database check reported');
  assert.ok(['ok', 'error'].includes(r.body.checks.redis), 'redis check reported');
  if (r.status === 200) assert.equal(r.body.status, 'ready');
});

// ===========================================================================
// API-01 — vote status codes + idempotency regression
// ===========================================================================
test('API-01: voting on an unknown post returns 404 (was a FK-violation 500)', { skip: SKIP }, async () => {
  const token = mintToken(U.voter);
  const missingId = '00000000-0000-4000-8000-000000000000';
  const r = await api(`/votes/${missingId}`, { method: 'POST', token, body: { vote: 1 } });
  assert.equal(r.status, 404);
  assert.equal(r.body.error, 'Post not found');
});

test('API-01: voting toggles off and supports switching direction', { skip: SKIP }, async () => {
  const token = mintToken(U.voter);

  const first = await api(`/votes/${U.post.id}`, { method: 'POST', token, body: { vote: 1 } });
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, { postId: U.post.id, score: 1, upvotes: 1, downvotes: 0, myVote: 1, voteCount: 1 });

  const repeat = await api(`/votes/${U.post.id}`, { method: 'POST', token, body: { vote: 1 } });
  assert.equal(repeat.status, 200);
  assert.equal(repeat.body.score, 0, 'same vote twice toggles the vote off');
  assert.equal(repeat.body.myVote, null);

  const flip = await api(`/votes/${U.post.id}`, { method: 'POST', token, body: { vote: -1 } });
  assert.equal(flip.status, 200);
  assert.equal(flip.body.score, -1, 'a new downvote is recorded');
  assert.equal(flip.body.myVote, -1);
});

// ===========================================================================
// API-05 — unknown ids are 404s on admin/support mutations
// ===========================================================================
test('API-05: admin role/status/jurisdiction with an unknown user id → 404', { skip: SKIP }, async () => {
  const token = mintToken(U.admin);
  const missingId = '00000000-0000-4000-8000-000000000001';

  const role = await api(`/admin/users/${missingId}/role`, { method: 'POST', token, body: { role: 'moderator' } });
  assert.equal(role.status, 404, `role: expected 404, got ${role.status}`);
  assert.equal(role.body.error, 'User not found');

  const status = await api(`/admin/users/${missingId}/status`, { method: 'POST', token, body: { status: 'banned' } });
  assert.equal(status.status, 404, `status: expected 404, got ${status.status}`);

  const jurisdiction = await api(`/admin/users/${missingId}/jurisdiction`, {
    method: 'POST',
    token,
    body: { govtState: 'Odisha' }
  });
  assert.equal(jurisdiction.status, 404, `jurisdiction: expected 404, got ${jurisdiction.status}`);
});

test('API-05: admin role change on a REAL user still works (valid flow unchanged)', { skip: SKIP }, async () => {
  const token = mintToken(U.admin);
  const r = await api(`/admin/users/${U.raceA.id}/role`, { method: 'POST', token, body: { role: 'user' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.role, 'user');
});

test('API-05: support assign/status/internal-note with an unknown ticket id → 404', { skip: SKIP }, async () => {
  const token = mintToken(U.staff);
  const missingId = '00000000-0000-4000-8000-000000000002';

  const assign = await api(`/support/tickets/${missingId}/assign`, { method: 'POST', token, body: {} });
  assert.equal(assign.status, 404, `assign: expected 404, got ${assign.status}`);
  assert.equal(assign.body.error, 'Ticket not found');

  const status = await api(`/support/tickets/${missingId}/status`, { method: 'POST', token, body: { status: 'resolved' } });
  assert.equal(status.status, 404, `status: expected 404, got ${status.status}`);

  const note = await api(`/support/tickets/${missingId}/internal-note`, {
    method: 'POST',
    token,
    body: { text: 'internal note text' }
  });
  assert.equal(note.status, 404, `internal-note: expected 404, got ${note.status}`);
});

// ===========================================================================
// DB-07 — concurrent username claims converge on one winner
// ===========================================================================
test('DB-07: two users racing for the same username → one 200 and one 409 (never a 500)', { skip: SKIP }, async () => {
  const username = `m1race${Date.now().toString(36)}`;
  const [a, b] = await Promise.all([
    api('/users/me', { method: 'PATCH', token: mintToken(U.raceA), body: { username } }),
    api('/users/me', { method: 'PATCH', token: mintToken(U.raceB), body: { username } })
  ]);

  const statuses = [a.status, b.status].sort((x, y) => x - y);
  assert.deepEqual(statuses, [200, 409], `expected [200,409], got [${a.status},${b.status}]`);

  const winner = a.status === 200 ? a : b;
  const loser = a.status === 200 ? b : a;
  assert.equal(winner.body.username, username);
  assert.equal(loser.body.error, 'Username already taken');

  // Exactly one row holds the name.
  const holders = await prisma.user.count({ where: { username } });
  assert.equal(holders, 1, 'exactly one row may hold the username');
});

// ===========================================================================
// DB-03 — OTP login for a brand-new phone (race-safe find-or-create)
// ===========================================================================
test('DB-03: OTP login creates the account exactly once and issues a working token', { skip: SKIP }, async () => {
  const phone = nextPhone();
  const mark = apiOut.length;

  const req1 = await api('/auth/request-otp', { method: 'POST', body: { phone } });
  assert.equal(req1.status, 200);

  // The development fallback line is the delivery channel in this test env.
  const m = await waitFor(() => {
    const hit = apiOut.slice(mark).match(/\(FALLBACK\) LOGIN OTP for \S+: (\d+)/);
    return hit ? hit[1] : null;
  }, 8000, 'fallback OTP line');
  const otp = m;

  const verify = await api('/auth/verify-otp', {
    method: 'POST',
    body: { phone, otp, username: `trace${phone.slice(-6)}` },
  });
  assert.equal(verify.status, 200, `verify-otp failed: ${JSON.stringify(verify.body)}`);
  assert.ok(verify.body.token, 'token issued');
  assert.ok(verify.body.user && verify.body.user.id, 'user returned');

  // The token works and exactly ONE user row exists for this phone.
  const me = await api('/users/me', { token: verify.body.token });
  assert.equal(me.status, 200);
  assert.equal(me.body.id, verify.body.user.id);

  const rows = await prisma.user.count({
    where: { phone: { in: [phone, verify.body.user.phone].filter(Boolean) } }
  });
  assert.equal(rows, 1, 'exactly one User row for the phone (race-safe create)');

  created.users.push(verify.body.user.id);
});

// ===========================================================================
// OBS-03 — no raw phone number anywhere in the server's log output
// ===========================================================================
test('OBS-03: the OTP phone number never appears in any server log line', { skip: SKIP }, async () => {
  // Re-run a login for a fresh number so a phone definitely transits the app.
  const phone = nextPhone();
  const mark = apiOut.length;
  await api('/auth/request-otp', { method: 'POST', body: { phone } });
  await waitFor(() => apiOut.slice(mark).includes('(FALLBACK) LOGIN OTP'), 8000, 'fallback line');
  await sleep(400);

  const output = apiOut.slice(mark);
  assert.ok(
    !output.includes(phone),
    `raw phone ${phone} leaked into server logs:\n${output.slice(0, 2000)}`
  );
  // The masked form (last four only) is what the log may contain.
  const masked = `***${phone.slice(-4)}`;
  assert.ok(
    output.includes(masked),
    `expected the masked phone form ${masked} in the delivery log line`
  );

  // Clean up the account this test created via login.
  const rows = await prisma.user.findMany({ where: { phone: { in: [phone] } }, select: { id: true } });
  created.users.push(...rows.map((r) => r.id));
});

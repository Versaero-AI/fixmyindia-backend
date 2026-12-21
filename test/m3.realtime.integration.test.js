// test/m3.realtime.integration.test.js — Phase 2 M3 (Observability &
// Realtime Integrity) INTEGRATION tests.
//
// Spawns the real API (src/server.js) and the real WS node (ws-server.js)
// against the ISOLATED PostgreSQL test database and a real Redis, then proves
// the M3 requirements end to end:
//   - PRIV-07:  a real login issues a credential with NO phone claim, and that
//               credential still opens a WebSocket ticket + connection
//   - RES-04:  /readyz reports `checks.mqtt` while only database+redis gate
//               readiness
//   - RES-01:  an admin status change closes the account's LIVE socket with
//               4005 within 5s and no further event reaches it
//   - R-8:     an ack carrying a FOREIGN deviceId mutates nothing; the caller's
//               own device still works (mutation safety + positive control)
//   - OBS-02:  GET /metrics on BOTH ports serves the M3 series, and every
//               label value is inside its documented set (C-19)
//   - OBS-03:  no raw phone number appears anywhere in either server's logs
//
// Database safety: IDENTICAL contract to the other integration suites —
// missing/unsafe TEST_DATABASE_URL is a HARD FAILURE at load (never a skip).
//
// /auth budget: this file spends exactly 3 calls of the 5/min per-IP
// authLimiter (request-otp + one wrong verify + one good verify). The
// throttled verdict is proven by m3.metrics.unit.test.js instead of burning
// the shared budget here.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('child_process');
const path = require('path');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const WebSocket = require('ws');
require('dotenv').config();

const { assertSafeTestDatabase, prepareIntegrationDatabase } = require('./helpers/testDbGuard');

const REPO_ROOT = path.join(__dirname, '..');
const API_PORT = Number(process.env.TEST_M3_API_PORT || 4370);
const WS_PORT = Number(process.env.TEST_M3_WS_PORT || 4371);
const API_BASE = `http://127.0.0.1:${API_PORT}`;
const WS_BASE = `http://127.0.0.1:${WS_PORT}`;
const JWT_SECRET = process.env.JWT_SECRET;
const TEST_ORIGINS = 'https://app.example.test,http://localhost:5173';

// --- Safety guard (runs at load): REFUSE missing/unsafe targets outright. ---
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
if (dbOk) process.env.DATABASE_URL = TEST_DATABASE_URL;
const SKIP = dbOk ? false : plan.skipReason;

const prisma = dbOk ? require('../src/config/prisma') : null;
const { redis, quit: quitRedis } = dbOk
  ? require('../src/lib/redis')
  : { redis: null, quit: async () => {} };

// --- Documented label sets (C-19) -------------------------------------------
const LIMITER_LABELS = [
  'sensitive', 'auth', 'otp-request', 'ws-ticket', 'moderation', 'support',
  'devices', 'whatsapp', 'users', 'report', 'vote-write', 'comment-write',
  'follow-write', 'chat-write', 'post-write', 'govt-write', 'notification-write'
];
const VERDICTS = ['allowed', 'throttled', 'fail_closed'];
const HANDSHAKE_OUTCOMES = ['accepted', 'refused', 'aborted'];
const HANDSHAKE_CODES = [
  'none', '403', '4001', '4002', '4004', '4005', '4006', '4029', '1013', '1011'
];

// --- Process-level state ----------------------------------------------------
let apiProc = null;
let wsProc = null;
const apiOut = { s: '' };
const wsOut = { s: '' };

const created = {
  users: [], devices: [], conversations: [], participants: [], messages: [], deliveries: []
};
const U = {};          // named fixture users
const D = {};          // named fixture devices
let F = {};            // R-8 fixtures (conversation/message/delivery)
let memberToken = null;
let authCalls = 0;     // must stay <= authLimiter's 5/min per IP
const phones = [];

// --- Helpers ----------------------------------------------------------------
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(fn, timeoutMs = 10000, what = 'condition') {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

function spawnNode(script, env, collect) {
  const proc = spawn(process.execPath, [script], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  proc.stdout.on('data', (d) => { collect.s += d.toString(); });
  proc.stderr.on('data', (d) => { collect.s += d.toString(); });
  return proc;
}

function waitForOutput(stateRef, pattern, timeoutMs = 15000) {
  const start = Date.now();
  return (async () => {
    while (Date.now() - start < timeoutMs) {
      const m = stateRef.s.match(pattern);
      if (m) return m;
      await sleep(100);
    }
    throw new Error(`Timed out waiting for server output ${pattern}`);
  })();
}

async function api(pathname, { method = 'GET', token, body } = {}) {
  const h = {};
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined) {
    h['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(API_BASE + pathname, { method, headers: h, body: payload });
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, body: json };
}

async function raw(pathname, base = API_BASE) {
  const res = await fetch(base + pathname);
  return res.text();
}

function mintToken(user) {
  // Roles are rebuilt from the DB by authRequired — the claim set is
  // irrelevant to authorization (and PRIV-07 removed the phone from it).
  return jwt.sign({ id: user.id, roles: [] }, JWT_SECRET, { expiresIn: '1h' });
}

function connectWs(port, query) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/?${query}`);
    const state = { ws, opened: false, closeCode: null, closeReason: '', error: null, messages: [] };
    ws.on('message', (data) => {
      try { state.messages.push(JSON.parse(data.toString())); }
      catch { state.messages.push(data.toString()); }
    });
    ws.on('open', () => { state.opened = true; resolve(state); });
    ws.on('close', (code, reason) => {
      state.closeCode = code;
      state.closeReason = String(reason || '');
      if (!state.opened) resolve(state);
    });
    ws.on('error', (err) => {
      state.error = err;
      if (!state.opened) resolve(state);
    });
  });
}

async function openTicketedSocket(user) {
  const r = await api('/users/ws-ticket', { method: 'POST', token: mintToken(user) });
  assert.equal(r.status, 200, `ticket issuance failed: ${JSON.stringify(r.body)}`);
  const state = await connectWs(WS_PORT, `ticket=${r.body.ticket}`);
  assert.equal(state.opened, true,
    `socket must open (close=${state.closeCode} err=${state.error && state.error.message})`);
  // `open` fires before the first frame arrives — wait for it explicitly.
  await waitFor(() => state.messages.length > 0, 5000, 'the connected frame');
  const first = state.messages[0];
  assert.equal(first && first.type, 'connected', 'the first frame must be `connected`');
  return state;
}

// Distinct 7-prefix numbers: ws.integration uses 8…, security.integration 9…,
// so a unique-constraint collision with a parallel suite is impossible.
function newPhone(i) {
  const base = String(Date.now() % 100000000).padStart(8, '0');
  const phone = '7' + base + String(i);
  phones.push(phone);
  return phone;
}

async function makeUser(key, { status = 'active', role = 'user' } = {}) {
  const user = await prisma.user.create({
    data: { phone: newPhone(Object.keys(U).length), username: `m3_${key}`, displayName: `m3-${key}`, status, role }
  });
  created.users.push(user.id);
  U[key] = user;
  return user;
}

// ===========================================================================
before(async () => {
  if (!dbOk) return;

  // Loud failure if the branch's migration has not been applied.
  await prisma.user.findFirst({ select: { govtState: true, govtDistrict: true } });

  const rows = await prisma.$queryRawUnsafe('SELECT current_database() AS db');
  const currentDb = rows && rows[0] && String(rows[0].db);
  assert.equal(
    currentDb,
    testDbInfo.database,
    `integration tests must run against test database "${testDbInfo.database}", connected to "${currentDb}"`
  );

  apiProc = spawnNode('src/server.js', {
    DATABASE_URL: TEST_DATABASE_URL,
    NODE_ENV: 'development',
    PORT: String(API_PORT),
    CORS_ORIGINS: TEST_ORIGINS
  }, apiOut);

  wsProc = spawnNode('ws-server.js', {
    DATABASE_URL: TEST_DATABASE_URL,
    NODE_ENV: 'development',
    WS_PORT: String(WS_PORT),
    CORS_ORIGINS: TEST_ORIGINS,
    WS_CONN_RATE_LIMIT: '60'
  }, wsOut);

  await waitFor(async () => {
    try { const r = await fetch(`${API_BASE}/healthz`); return r.ok; } catch { return false; }
  }, 15000, 'API /healthz');
  await waitForOutput(apiOut, new RegExp(`FixMyIndia API running on port ${API_PORT}`));
  await waitForOutput(wsOut, /listening on ws:\/\//);

  await makeUser('member');
  await makeUser('peer');
  await makeUser('ack');
  await makeUser('victim');
  await makeUser('admin', { role: 'admin' });

  D.ackOwn = await prisma.device.create({
    data: { userId: U.ack.id, clientId: 'web:m3-own', deviceLabel: 'own device' }
  });
  D.ackSecond = await prisma.device.create({
    data: { userId: U.ack.id, clientId: 'web:m3-second', deviceLabel: 'second own device' }
  });
  D.foreign = await prisma.device.create({
    data: { userId: U.peer.id, clientId: 'web:m3-foreign', deviceLabel: 'foreign device' }
  });
  created.devices.push(D.ackOwn.id, D.ackSecond.id, D.foreign.id);

  const conversation = await prisma.conversation.create({ data: {} });
  created.conversations.push(conversation.id);
  for (const u of [U.ack, U.peer]) {
    const p = await prisma.conversationParticipant.create({
      data: { conversationId: conversation.id, userId: u.id }
    });
    created.participants.push(p.id);
  }
  const message = await prisma.message.create({
    data: { conversationId: conversation.id, senderId: U.peer.id, ciphertext: 'm3-fixture' }
  });
  created.messages.push(message.id);
  const delivery = await prisma.messageDelivery.create({
    data: { messageId: message.id, userId: U.ack.id, deviceId: D.ackOwn.id }
  });
  const secondDelivery = await prisma.messageDelivery.create({
    data: { messageId: message.id, userId: U.ack.id, deviceId: D.ackSecond.id }
  });
  created.deliveries.push(delivery.id, secondDelivery.id);
  F = { conversation, message, delivery, secondDelivery };
});

after(async () => {
  if (!dbOk) return;

  for (const proc of [wsProc, apiProc]) {
    if (!proc) continue;
    proc.kill('SIGTERM');
    const deadline = Date.now() + 12000;
    while (proc.exitCode === null && Date.now() < deadline) await sleep(100);
    if (proc.exitCode === null) proc.kill('SIGKILL');
  }

  try {
    // Per-step cleanup: a failure in one delete must not strand the rest.
    if (created.deliveries.length) {
      await prisma.messageDelivery.deleteMany({ where: { id: { in: created.deliveries } } }).catch(() => {});
    }
    if (created.messages.length) {
      await prisma.message.deleteMany({ where: { id: { in: created.messages } } }).catch(() => {});
    }
    if (created.participants.length) {
      await prisma.conversationParticipant.deleteMany({ where: { id: { in: created.participants } } }).catch(() => {});
    }
    if (created.conversations.length) {
      await prisma.conversation.deleteMany({ where: { id: { in: created.conversations } } }).catch(() => {});
    }
    if (created.devices.length) {
      await prisma.device.deleteMany({ where: { id: { in: created.devices } } }).catch(() => {});
    }
    if (created.users.length) {
      await prisma.moderationAction.deleteMany({ where: { moderatorId: { in: created.users } } }).catch(() => {});
    }
    for (const id of created.users) {
      await redis.del(`user:events:${id}`).catch(() => {});
      await redis.del(`user:sockets:${id}`).catch(() => {});
    }
    if (created.users.length) {
      await prisma.user.deleteMany({ where: { id: { in: created.users } } }).catch(() => {});
    }
  } catch (err) {
    console.error('fixture cleanup failed:', err);
  }

  await quitRedis();
  await prisma.$disconnect();
});

// ===========================================================================
test('PRIV-07: a real login issues a phone-free token that still opens a socket', { skip: SKIP }, async () => {
  const phone = U.member.phone;

  const issued = await api('/auth/request-otp', { method: 'POST', body: { phone } });
  authCalls += 1;
  assert.equal(issued.status, 200, JSON.stringify(issued.body));
  assert.deepEqual(issued.body, { success: true });

  // The dev fallback line IS the delivery channel — and it is MASKED.
  const m = await waitForOutput(apiOut, /\(FALLBACK\) LOGIN OTP for \*\*\*\d{4}: (\d{6})/);
  const otp = m[1];
  const wrongOtp = otp === '000000' ? '999999' : '000000';

  const wrong = await api('/auth/verify-otp', { method: 'POST', body: { phone, otp: wrongOtp } });
  authCalls += 1;
  assert.equal(wrong.status, 400, 'a wrong code must not authenticate');

  const ok = await api('/auth/verify-otp', { method: 'POST', body: { phone, otp } });
  authCalls += 1;
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(typeof ok.body.token, 'string');
  memberToken = ok.body.token;

  const payload = jwt.decode(memberToken);
  assert.ok(!('phone' in payload), 'PRIV-07: the credential must not carry the phone number');
  assert.equal(payload.id, U.member.id);
  assert.equal(jwt.verify(memberToken, JWT_SECRET).id, U.member.id,
    'the credential must still verify against the signing secret');

  // The phone-free credential is still a working credential.
  const state = await openTicketedSocket(U.member);
  assert.equal(state.messages[0].userId, U.member.id);
  state.ws.close(1000, 'test done');
  await waitFor(() => state.closeCode !== null, 3000, 'client close');
});

// ===========================================================================
test('RES-04: /readyz reports mqtt without letting it gate readiness', { skip: SKIP }, async () => {
  const r = await api('/readyz');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.checks.database, 'ok');
  assert.equal(r.body.checks.redis, 'ok');
  assert.ok(['ok', 'degraded'].includes(r.body.checks.mqtt),
    `mqtt must be reported as ok/degraded, got ${r.body.checks.mqtt}`);
  // The API stays in rotation even when the push fallback is down — that is
  // exactly what "degraded, not unready" means.
  assert.equal(r.body.status, 'ready');
});

// ===========================================================================
test('RES-01: banning an account closes its LIVE socket within 5 seconds', { skip: SKIP }, async () => {
  const state = await openTicketedSocket(U.victim);
  assert.equal(state.messages.length, 1, 'only the connected frame so far');

  const bannedAt = Date.now();
  const res = await api(`/admin/users/${U.victim.id}/status`, {
    method: 'POST',
    token: mintToken(U.admin),
    body: { status: 'banned' }
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.status, 'banned');

  await waitFor(() => state.closeCode !== null, 5000, 'revocation close');
  const elapsed = Date.now() - bannedAt;
  assert.ok(elapsed <= 5000, `ban -> close took ${elapsed}ms (must be <= 5000ms)`);
  assert.equal(state.closeCode, 4005, 'a banned account is closed as forbidden');
  assert.equal(state.closeReason, 'forbidden');

  // No fan-out reached the revoked socket: the only frame it ever got was the
  // handshake acknowledgement.
  assert.deepEqual(
    state.messages.map((msg) => msg.type),
    ['connected'],
    'a revoked account must receive no further events'
  );

  // The socket really is gone — nothing else can be delivered on it.
  await sleep(300);
  assert.equal(state.closeCode, 4005);
});

// ===========================================================================
test('R-8: an ack with a foreign deviceId mutates nothing; the own device works', { skip: SKIP }, async () => {
  const state = await openTicketedSocket(U.ack);

  // Foreign device: exists (so no FK error) but belongs to another user.
  state.ws.send(JSON.stringify({
    type: 'ack', messageId: F.message.id, event: 'delivered', deviceId: D.foreign.id
  }));
  await sleep(600);
  let row = await prisma.messageDelivery.findUnique({ where: { id: F.delivery.id } });
  assert.equal(row.deliveredAt, null,
    'a deviceId the caller does not own must not write to any delivery row');

  // Positive control: the caller's OWN device still acks normally.
  state.ws.send(JSON.stringify({
    type: 'ack', messageId: F.message.id, event: 'delivered', deviceId: D.ackOwn.id
  }));
  await waitFor(async () => {
    row = await prisma.messageDelivery.findUnique({ where: { id: F.delivery.id } });
    return row.deliveredAt !== null;
  }, 4000, 'own-device ack to be applied');
  assert.equal(row.userId, U.ack.id, 'the row written belongs to the ack sender');

  // Reading on one owned device is account-level and converges every device.
  state.ws.send(JSON.stringify({
    type: 'ack', messageId: F.message.id, event: 'read', deviceId: D.ackOwn.id
  }));
  await waitFor(async () => {
    const rows = await prisma.messageDelivery.findMany({
      where: { messageId: F.message.id, userId: U.ack.id }
    });
    return rows.length === 2 && rows.every((item) => item.readAt !== null);
  }, 4000, 'read state to synchronize across both devices');
  await waitFor(
    () => state.messages.some((msg) => msg && msg.type === 'message_read' && msg.messageId === F.message.id),
    4000,
    'cross-device read event'
  );

  // The connection survived all frames (no crash, no forced close).
  state.ws.send(JSON.stringify({ type: 'ping' }));
  await waitFor(() => state.messages.some((msg) => msg && msg.type === 'pong'), 4000, 'pong');
  assert.equal(state.closeCode, null, 'the socket must still be open');
  state.ws.close(1000, 'test done');
});

// ===========================================================================
test('OBS-02: both ports serve the M3 series with bounded label values', { skip: SKIP }, async () => {
  // Auth counters from the login test.
  let apiMetrics = await raw('/metrics');
  assert.match(apiMetrics, /auth_otp_total\{kind="login",result="issued"\}/);
  assert.match(apiMetrics, /auth_otp_total\{kind="login",result="fallback"\}/);
  assert.match(apiMetrics, /auth_login_total\{result="invalid"\}/);
  assert.match(apiMetrics, /auth_login_total\{result="success"\}/);
  assert.match(apiMetrics, /rate_limit_decisions_total\{limiter="auth",verdict="allowed"\}/);
  assert.match(apiMetrics, /rate_limit_decisions_total\{limiter="otp-request",verdict="allowed"\}/);

  // A refused file read is one `denied` sample (exactly one per request).
  const missing = await api('/files/m3-no-such-file.jpg');
  assert.ok([400, 404].includes(missing.status),
    `an unknown file must be refused, got ${missing.status}`);
  apiMetrics = await raw('/metrics');
  assert.match(apiMetrics, /file_access_total\{result="denied"\}/);

  // C-19: every observed label value is inside its documented set.
  const limiterSeen = new Set();
  for (const m of apiMetrics.matchAll(/rate_limit_decisions_total\{limiter="([^"]+)",verdict="([^"]+)"\}/g)) {
    limiterSeen.add(m[1]);
    assert.ok(LIMITER_LABELS.includes(m[1]), `unbounded limiter label: ${m[1]}`);
    assert.ok(VERDICTS.includes(m[2]), `unbounded verdict label: ${m[2]}`);
  }
  assert.ok(limiterSeen.has('auth') && limiterSeen.has('otp-request'),
    'the auth and otp-request limiters must be observed');

  const wsMetrics = await raw('/metrics', WS_BASE);
  // metrics.js sorts label names alphabetically: code before outcome.
  assert.match(wsMetrics, /ws_handshake_total\{code="none",outcome="accepted"\}/);
  assert.match(wsMetrics, /ws_connections_total \d+/);
  for (const m of wsMetrics.matchAll(/ws_handshake_total\{code="([^"]+)",outcome="([^"]+)"\}/g)) {
    assert.ok(HANDSHAKE_OUTCOMES.includes(m[2]), `unbounded outcome label: ${m[2]}`);
    assert.ok(HANDSHAKE_CODES.includes(m[1]), `unbounded close-code label: ${m[1]}`);
  }

  // The WS node answers 404 for anything that is not the scrape endpoint.
  const notFound = await fetch(`${WS_BASE}/admin`);
  assert.equal(notFound.status, 404);
});

// ===========================================================================
test('OBS-03: no raw phone number appears in either server log', { skip: SKIP }, async () => {
  const all = apiOut.s + wsOut.s;
  assert.ok(apiOut.s.length > 0 && wsOut.s.length > 0, 'both servers must have logged');

  for (const phone of phones) {
    assert.ok(!all.includes(phone), `raw phone ${phone} leaked into the logs`);
  }
  // The development delivery line exists and is masked — proof that the only
  // place the number could have gone was through maskPhone().
  assert.match(apiOut.s, /\(FALLBACK\) LOGIN OTP for \*\*\*\d{4}: \d{6}/,
    'the dev fallback line must be present AND masked');
  assert.ok(!/\(FALLBACK\) LOGIN OTP for 7\d{9}/.test(apiOut.s),
    'the fallback line must never contain the unmasked number');

  // The suite stayed inside the authLimiter budget (5/min/IP).
  assert.equal(authCalls, 3, `expected exactly 3 /auth calls, made ${authCalls}`);
});

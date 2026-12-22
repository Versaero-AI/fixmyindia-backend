// test/ws.integration.test.js — WebSocket authentication & connection
// security regression INTEGRATION tests (production readiness finding 3).
//
// Spawns the real API server (src/server.js) for ticket issuance and the
// real WS server (ws-server.js) against the ISOLATED PostgreSQL test
// database, then exercises the ticket flow end to end:
//   - POST /users/ws-ticket issues a 30s single-use ticket
//   - suspended / banned / disabled / deleted accounts are refused
//   - invalid, expired and REPLAYED tickets are refused
//   - `?token=` JWT query auth is gone (no fallback)
//   - foreign origins are refused at the handshake (403)
//   - cross-user event/ack access is impossible
//   - oversized frames are cut off (maxPayload)
//   - per-IP handshake rate limiting works
//   - neither tickets nor JWTs ever appear in server logs
//
// Database safety: IDENTICAL contract to security.integration.test.js —
// missing/unsafe TEST_DATABASE_URL is a HARD FAILURE at load (never a
// skip); the only skip case is a valid test DB where PostgreSQL is
// unreachable. Cleanup deletes only rows this run created.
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
const API_PORT = Number(process.env.TEST_WS_API_PORT || 4320);
const WS_PORT = Number(process.env.TEST_WS_PORT || 4321);
const WS_LIMIT_PORT = Number(process.env.TEST_WS_LIMIT_PORT || 4322);
const API_BASE = `http://127.0.0.1:${API_PORT}`;
const JWT_SECRET = process.env.JWT_SECRET;
// The WS server validates handshakes against this exact allowlist.
const TEST_ORIGINS = 'https://app.example.test,http://localhost:5173';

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
const { redis, publishUserEvent, quit: quitRedis } = dbOk ? require('../src/lib/redis') : { redis: null, publishUserEvent: null, quit: async () => {} };

// ---------------------------------------------------------------------------
// Process-level state
// ---------------------------------------------------------------------------
let apiProc = null;
let wsProc = null;
let wsLimitProc = null;
let apiOut = '';
let wsOut = '';
let wsLimitOut = '';

const created = { users: [], conversations: [], messages: [], deliveries: [], participants: [] };
const U = {}; // named fixture users
const issuedTickets = []; // for the "never logged" assertion

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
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
  const res = await fetch(API_BASE + pathname, { method, headers: h, body: payload });
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, body: json };
}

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

async function waitForHealth(timeoutMs = 15000) {
  await waitFor(async () => {
    try {
      const r = await fetch(`${API_BASE}/healthz`);
      return r.ok;
    } catch { return false; }
  }, timeoutMs, 'API /healthz');
}

function waitForOutput(stateRef, pattern, timeoutMs = 15000) {
  return waitFor(() => pattern.test(stateRef.s), timeoutMs, `server output ${pattern}`);
}

/**
 * Open a WS connection and resolve ONCE — either on 'open' or on a
 * close/error that happened first (handshake rejections). The returned
 * state collects messages received while open.
 */
function connectWs(port, query, opts = {}) {
  return new Promise((resolve) => {
    const url = `ws://127.0.0.1:${port}/?${query}`;
    const ws = new WebSocket(url, opts);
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

/** Await a terminal close (after open) and return the close code. */
function waitClosed(state, timeoutMs = 5000) {
  return waitFor(() => state.closeCode !== null, timeoutMs, 'connection close').then(
    () => state.closeCode
  );
}

/**
 * Connect and assert the server closes the socket with `code`/`reason`.
 * Rejections can land BEFORE the handshake completes (verifyClient → HTTP
 * error) or immediately AFTER it (application-level close) — accept both.
 */
async function expectClose(port, query, code, reason, opts = {}) {
  const state = await connectWs(port, query, opts);
  if (state.closeCode === null) await waitClosed(state);
  assert.equal(
    state.closeCode,
    code,
    `expected close ${code}, got close=${state.closeCode} opened=${state.opened} ` +
    `err=${state.error && state.error.message} reason=${state.closeReason}`
  );
  if (reason !== undefined) {
    assert.equal(state.closeReason, reason);
  }
  return state;
}

function newPhone() {
  // Distinct 8… prefix: this file runs IN PARALLEL with
  // security.integration.test.js, whose fixtures use 9… numbers — different
  // prefixes make unique-constraint collisions impossible.
  return '8' + String(crypto.randomInt(100000000, 1000000000));
}

async function makeUser(key, status = 'active') {
  const user = await prisma.user.create({
    data: { phone: newPhone(), status, displayName: `ws-${key}` }
  });
  created.users.push(user.id);
  U[key] = user;
  return user;
}

/** Mint a ticket directly in Redis — simulates a ticket issued BEFORE the
 *  account status changed (the HTTP endpoint refuses non-active users). */
async function mintStaleTicket(userId) {
  const ticket = crypto.randomBytes(24).toString('base64url');
  await redis.set(`ws-ticket:${ticket}`, userId, 'EX', 30);
  issuedTickets.push(ticket);
  return ticket;
}

/** Request a ticket through the real HTTP endpoint. */
async function requestTicket(user) {
  const r = await api('/users/ws-ticket', { method: 'POST', token: mintToken(user) });
  assert.equal(r.status, 200, `ticket issuance failed: ${JSON.stringify(r.body)}`);
  issuedTickets.push(r.body.ticket);
  return r.body.ticket;
}

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------
before(async () => {
  if (!dbOk) return;

  // Loud failure if the branch's migration has not been applied (same
  // canary column the main integration suite uses).
  await prisma.user.findFirst({ select: { govtState: true, govtDistrict: true } });

  const rows = await prisma.$queryRawUnsafe('SELECT current_database() AS db');
  const currentDb = rows && rows[0] && String(rows[0].db);
  assert.equal(
    currentDb,
    testDbInfo.database,
    `integration tests must run against test database "${testDbInfo.database}", connected to "${currentDb}"`
  );

  const apiOutRef = { s: '' };
  const wsOutRef = { s: '' };
  const wsLimitOutRef = { s: '' };

  apiProc = spawnNode('src/server.js', {
    DATABASE_URL: TEST_DATABASE_URL,
    NODE_ENV: 'development',
    PORT: String(API_PORT),
    CORS_ORIGINS: TEST_ORIGINS
  }, apiOutRef);
  apiOut = apiOutRef;

  wsProc = spawnNode('ws-server.js', {
    DATABASE_URL: TEST_DATABASE_URL,
    NODE_ENV: 'development',
    WS_PORT: String(WS_PORT),
    CORS_ORIGINS: TEST_ORIGINS,
    WS_CONN_RATE_LIMIT: '60'
  }, wsOutRef);
  wsOut = wsOutRef;

  // Second WS instance with a deliberately tiny per-IP budget so the
  // rate-limit behaviour is observable without weakening the main server.
  wsLimitProc = spawnNode('ws-server.js', {
    DATABASE_URL: TEST_DATABASE_URL,
    NODE_ENV: 'development',
    WS_PORT: String(WS_LIMIT_PORT),
    CORS_ORIGINS: TEST_ORIGINS,
    WS_CONN_RATE_LIMIT: '3'
  }, wsLimitOutRef);
  wsLimitOut = wsLimitOutRef;

  await waitForHealth();
  await waitForOutput(apiOut, new RegExp(`FixMyIndia API running on port ${API_PORT}`));
  await waitForOutput(wsOut, /listening on ws:\/\//);
  await waitForOutput(wsLimitOut, /listening on ws:\/\//);

  // Fixtures — statuses are written directly (the HTTP ticket endpoint
  // refuses non-active users by design; the WS side must STILL re-check).
  await makeUser('active', 'active');
  await makeUser('other', 'active');
  await makeUser('suspended', 'suspended');
  await makeUser('banned', 'banned');
  await makeUser('disabled', 'disabled');
  await makeUser('deleted', 'deleted');
});

after(async () => {
  if (!dbOk) return;

  try {
    if (created.deliveries.length) {
      await prisma.messageDelivery.deleteMany({ where: { id: { in: created.deliveries } } });
    }
    if (created.messages.length) {
      await prisma.message.deleteMany({ where: { id: { in: created.messages } } });
    }
    if (created.participants.length) {
      await prisma.conversationParticipant.deleteMany({ where: { id: { in: created.participants } } });
    }
    if (created.conversations.length) {
      await prisma.conversation.deleteMany({ where: { id: { in: created.conversations } } });
    }
    // Event streams / socket registries created for these users in Redis
    for (const id of created.users) {
      await redis.del(`user:events:${id}`).catch(() => {});
      await redis.del(`user:sockets:${id}`).catch(() => {});
    }
    await prisma.user.deleteMany({ where: { id: { in: created.users } } });
  } catch (err) {
    console.error('fixture cleanup failed:', err);
  }

  for (const proc of [wsLimitProc, wsProc, apiProc]) {
    if (!proc) continue;
    proc.kill('SIGTERM');
    const deadline = Date.now() + 12000;
    while (proc.exitCode === null && Date.now() < deadline) await sleep(100);
    if (proc.exitCode === null) proc.kill('SIGKILL');
  }

  await quitRedis();
  await prisma.$disconnect();
});

// ===========================================================================
// Ticket issuance (POST /users/ws-ticket)
// ===========================================================================
test('ws: ticket endpoint issues a 30s ticket to an authenticated user', { skip: SKIP }, async () => {
  const r = await api('/users/ws-ticket', { method: 'POST', token: mintToken(U.active) });
  assert.equal(r.status, 200);
  assert.equal(r.body.expiresIn, 30);
  assert.equal(typeof r.body.ticket, 'string');
  assert.match(r.body.ticket, /^[A-Za-z0-9_-]{32}$/, 'ticket must be URL-safe and unguessable');
  issuedTickets.push(r.body.ticket);
});

test('ws: ticket endpoint requires authentication', { skip: SKIP }, async () => {
  const r = await api('/users/ws-ticket', { method: 'POST' });
  assert.equal(r.status, 401);
});

test('ws: ticket endpoint refuses non-active accounts (suspended)', { skip: SKIP }, async () => {
  const r = await api('/users/ws-ticket', { method: 'POST', token: mintToken(U.suspended) });
  assert.equal(r.status, 403, 'suspended users must not obtain WS tickets over HTTP');
  assert.equal(r.body.error, 'Account suspended');
});

// ===========================================================================
// Happy path
// ===========================================================================
test('ws: valid ticket connects and the protocol still works', { skip: SKIP }, async () => {
  const ticket = await requestTicket(U.active);
  const state = await connectWs(WS_PORT, `ticket=${ticket}`);
  assert.equal(state.opened, true, `expected open, got close=${state.closeCode} err=${state.error}`);

  await waitFor(() => state.messages.some((m) => m.type === 'connected'), 5000, 'connected frame');
  const connected = state.messages.find((m) => m.type === 'connected');
  assert.equal(connected.userId, U.active.id);

  state.ws.send(JSON.stringify({ type: 'ping' }));
  await waitFor(() => state.messages.some((m) => m.type === 'pong'), 5000, 'pong reply');
  state.ws.close();
});

test('ws: connection without any ticket is refused', { skip: SKIP }, async () => {
  await expectClose(WS_PORT, 'x=1', 4001, 'no_ticket');
});

test('ws: JWT-in-query (?token=) is refused — no insecure fallback', { skip: SKIP }, async () => {
  await expectClose(WS_PORT, `token=${mintToken(U.active)}`, 4001, 'ticket_required');
});

// ===========================================================================
// Ticket properties: invalid / expired / replayed
// ===========================================================================
test('ws: an unknown ticket is refused', { skip: SKIP }, async () => {
  const bogus = 'z'.repeat(32);
  await expectClose(WS_PORT, `ticket=${bogus}`, 4002, 'invalid_ticket');
});

test('ws: an expired ticket is refused', { skip: SKIP }, async () => {
  const ticket = crypto.randomBytes(24).toString('base64url');
  await redis.set(`ws-ticket:${ticket}`, U.active.id, 'EX', 1);
  issuedTickets.push(ticket);
  await sleep(1200); // let the Redis TTL lapse
  await expectClose(WS_PORT, `ticket=${ticket}`, 4002, 'invalid_ticket');
});

test('ws: a replayed ticket is refused (single-use)', { skip: SKIP }, async () => {
  const ticket = await requestTicket(U.active);

  const first = await connectWs(WS_PORT, `ticket=${ticket}`);
  assert.equal(first.opened, true, 'first redemption must succeed');
  first.ws.close();
  await waitClosed(first);

  // Second redemption of the SAME ticket — refused.
  await expectClose(WS_PORT, `ticket=${ticket}`, 4002, 'invalid_ticket');
});

// ===========================================================================
// Account status (finding 3A): fresh DB check, same rules as HTTP auth
// ===========================================================================
test('ws: suspended account is refused even with a valid ticket', { skip: SKIP }, async () => {
  const ticket = await mintStaleTicket(U.suspended.id);
  await expectClose(WS_PORT, `ticket=${ticket}`, 4005, 'forbidden');
});

test('ws: banned account is refused', { skip: SKIP }, async () => {
  const ticket = await mintStaleTicket(U.banned.id);
  await expectClose(WS_PORT, `ticket=${ticket}`, 4005, 'forbidden');
});

test('ws: disabled account is refused', { skip: SKIP }, async () => {
  const ticket = await mintStaleTicket(U.disabled.id);
  await expectClose(WS_PORT, `ticket=${ticket}`, 4006, 'disabled');
});

test('ws: deleted account is refused', { skip: SKIP }, async () => {
  const ticket = await mintStaleTicket(U.deleted.id);
  await expectClose(WS_PORT, `ticket=${ticket}`, 4005, 'forbidden');
});

// ===========================================================================
// Origin validation (finding 3C)
// ===========================================================================
test('ws: a foreign Origin is rejected during the handshake (403)', { skip: SKIP }, async () => {
  const ticket = await requestTicket(U.active);
  const state = await connectWs(WS_PORT, `ticket=${ticket}`, {
    headers: { Origin: 'https://evil.example' }
  });
  assert.equal(state.opened, false);
  assert.ok(
    state.error && /403/.test(state.error.message),
    `expected handshake 403, got error=${state.error && state.error.message}`
  );
});

test('ws: an allowlisted Origin connects', { skip: SKIP }, async () => {
  const ticket = await requestTicket(U.active);
  const state = await connectWs(WS_PORT, `ticket=${ticket}`, {
    headers: { Origin: 'https://app.example.test' }
  });
  assert.equal(state.opened, true, `expected open, got close=${state.closeCode}`);
  state.ws.close();
});

// ===========================================================================
// Cross-user isolation (finding 3C: subscription spoofing)
// ===========================================================================
test('ws: a connection can neither receive another user\'s events nor ack their messages', { skip: SKIP }, async () => {
  // Fixtures: a conversation where `other` is the recipient of a message
  // with a pending delivery receipt.
  const convo = await prisma.conversation.create({ data: {} });
  created.conversations.push(convo.id);
  const p1 = await prisma.conversationParticipant.create({ data: { conversationId: convo.id, userId: U.active.id } });
  const p2 = await prisma.conversationParticipant.create({ data: { conversationId: convo.id, userId: U.other.id } });
  created.participants.push(p1.id, p2.id);
  const msg = await prisma.message.create({
    data: { conversationId: convo.id, senderId: U.active.id, ciphertext: 'ciphertext-fixture' }
  });
  created.messages.push(msg.id);
  const delivery = await prisma.messageDelivery.create({
    data: { messageId: msg.id, userId: U.other.id }
  });
  created.deliveries.push(delivery.id);

  const ticket = await requestTicket(U.active);
  const state = await connectWs(WS_PORT, `ticket=${ticket}`);
  assert.equal(state.opened, true);

  // 1) Events published for `other` must never reach `active`'s socket.
  await publishUserEvent(U.other.id, { type: 'leak_probe', marker: 'CROSS_USER_LEAK' });
  await sleep(800);
  assert.ok(
    !state.messages.some((m) => m && m.marker === 'CROSS_USER_LEAK'),
    'cross-user event leaked to another user\'s socket'
  );

  // 2) `resume` only ever replays the authenticated user's own stream.
  state.ws.send(JSON.stringify({ type: 'resume' }));
  await waitFor(() => state.messages.some((m) => m.type === 'replayed'), 5000, 'replayed reply');
  const replayed = state.messages.find((m) => m.type === 'replayed');
  assert.ok(replayed.count >= 0);
  assert.ok(
    !state.messages.some((m) => m && m.marker === 'CROSS_USER_LEAK'),
    'resume leaked another user\'s events'
  );

  // A resume must drain more than one 50-event batch before reporting its
  // final cursor. Otherwise the next reconnect would skip the remaining rows.
  await redis.del(`user:events:${U.active.id}`);
  for (let i = 0; i < 55; i++) {
    await publishUserEvent(U.active.id, { type: 'replay_batch_probe', sequence: i });
  }
  state.ws.send(JSON.stringify({ type: 'resume', lastEventId: '0-0' }));
  await waitFor(
    () => state.messages.some((m) => m.type === 'replayed' && m.count === 55),
    5000,
    'all replay batches drained'
  );
  const replayedBatch = state.messages.find((m) => m.type === 'replayed' && m.count === 55);
  assert.ok(replayedBatch.lastEventId, 'final replay cursor is returned');

  // 3) `ack` is scoped to the authenticated user — the other participant's
  //    delivery receipt must stay untouched.
  state.ws.send(JSON.stringify({ type: 'ack', messageId: delivery.id, event: 'delivered' }));
  await waitFor(async () => {
    const row = await prisma.messageDelivery.findUnique({ where: { id: delivery.id } });
    return row !== null && row.deliveredAt !== null; // must NEVER become true
  }, 100, 'ack no-op window').catch(() => {});
  const after = await prisma.messageDelivery.findUnique({ where: { id: delivery.id } });
  assert.equal(after.deliveredAt, null, 'cross-user ack modified someone else\'s receipt');
  assert.equal(after.readAt, null);

  state.ws.close();
});

// ===========================================================================
// Sender-facing delivery/read receipts
// ===========================================================================
test('ws: delivery and read receipts are pushed to the message sender', { skip: SKIP }, async () => {
  const convo = await prisma.conversation.create({ data: {} });
  created.conversations.push(convo.id);
  const p1 = await prisma.conversationParticipant.create({ data: { conversationId: convo.id, userId: U.active.id } });
  const p2 = await prisma.conversationParticipant.create({ data: { conversationId: convo.id, userId: U.other.id } });
  created.participants.push(p1.id, p2.id);
  const msg = await prisma.message.create({
    data: { conversationId: convo.id, senderId: U.active.id, ciphertext: 'receipt-fixture' }
  });
  created.messages.push(msg.id);
  const delivery = await prisma.messageDelivery.create({ data: { messageId: msg.id, userId: U.other.id } });
  created.deliveries.push(delivery.id);

  async function ticketed(user) {
    const ticket = await requestTicket(user);
    const socket = await connectWs(WS_PORT, `ticket=${ticket}`);
    assert.equal(socket.opened, true);
    await waitFor(() => socket.messages.some(m => m.type === 'connected'), 5000, 'connected frame');
    return socket;
  }
  const sender = await ticketed(U.active);
  const recipient = await ticketed(U.other);
  recipient.ws.send(JSON.stringify({ type: 'ack', messageId: msg.id, event: 'delivered' }));
  await waitFor(() => sender.messages.some(m => m.type === 'message_delivered' && m.messageId === msg.id), 5000, 'sender delivery event');

  recipient.ws.send(JSON.stringify({ type: 'ack', messageId: msg.id, event: 'read' }));
  await waitFor(() => sender.messages.some(m => m.type === 'message_read' && m.messageId === msg.id), 5000, 'sender read event');

  const row = await prisma.messageDelivery.findUnique({ where: { id: delivery.id } });
  assert.ok(row.deliveredAt, 'delivery timestamp must be persisted');
  assert.ok(row.readAt, 'read timestamp must be persisted');
  sender.ws.close();
  recipient.ws.close();
});

// ===========================================================================
// Conversation presence and typing are authenticated, ephemeral events
// ===========================================================================
test('ws: conversation presence snapshots and typing events are scoped to participants', { skip: SKIP }, async () => {
  const convo = await prisma.conversation.create({ data: {} });
  created.conversations.push(convo.id);
  const p1 = await prisma.conversationParticipant.create({ data: { conversationId: convo.id, userId: U.active.id } });
  const p2 = await prisma.conversationParticipant.create({ data: { conversationId: convo.id, userId: U.other.id } });
  created.participants.push(p1.id, p2.id);
  async function ticketed(user) {
    const ticket = await requestTicket(user);
    const socket = await connectWs(WS_PORT, `ticket=${ticket}`);
    assert.equal(socket.opened, true);
    await waitFor(() => socket.messages.some(m => m.type === 'connected'), 5000, 'connected frame');
    return socket;
  }
  const sender = await ticketed(U.active);
  const recipient = await ticketed(U.other);
  sender.ws.send(JSON.stringify({ type: 'presence_subscribe', conversationId: convo.id }));
  await waitFor(() => sender.messages.some(m => m.type === 'presence_snapshot'), 5000, 'presence snapshot');
  const snapshot = sender.messages.find(m => m.type === 'presence_snapshot');
  assert.equal(snapshot.presence[U.other.id], true);

  recipient.ws.send(JSON.stringify({ type: 'typing_start', conversationId: convo.id }));
  await waitFor(() => sender.messages.some(m => m.type === 'typing_start' && m.userId === U.other.id), 5000, 'typing start');
  recipient.ws.send(JSON.stringify({ type: 'typing_stop', conversationId: convo.id }));
  await waitFor(() => sender.messages.some(m => m.type === 'typing_stop' && m.userId === U.other.id), 5000, 'typing stop');

  // Typing events must not enter the durable reconnect stream.
  const stream = await redis.xrevrange(`user:events:${U.active.id}`, '+', '-', 'COUNT', 20);
  assert.ok(!stream.some(([, fields]) => fields.includes('typing_start') || fields.includes('typing_stop')));
  recipient.ws.close();
  await waitFor(() => sender.messages.some(m => m.type === 'presence' && m.userId === U.other.id && m.online === false), 5000, 'offline presence event');
  sender.ws.close();
});

// ===========================================================================
// Payload cap (finding 3C)
// ===========================================================================
test('ws: frames larger than maxPayload (64KB) terminate the connection', { skip: SKIP }, async () => {
  const ticket = await requestTicket(U.active);
  const state = await connectWs(WS_PORT, `ticket=${ticket}`);
  assert.equal(state.opened, true);

  state.ws.send(JSON.stringify({ type: 'ping', junk: 'x'.repeat(100 * 1024) }));
  const code = await waitClosed(state, 5000);
  assert.equal(code, 1009, 'oversized frame must close the socket with 1009');
});

// ===========================================================================
// Per-IP handshake rate limit (finding 3C) — observed on the dedicated
// instance spawned with WS_CONN_RATE_LIMIT=3.
// ===========================================================================
test('ws: per-IP handshake rate limiting closes excess connections (4029)', { skip: SKIP }, async () => {
  // The per-IP budget is intentionally SHARED across every WS worker through
  // Redis (that is the point of the control). Reset it so this dedicated
  // instance — spawned with WS_CONN_RATE_LIMIT=3 — starts from zero.
  await redis.del('ws:conn:127.0.0.1');

  const invalid = () => 'q'.repeat(32);

  // First three attempts exhaust the budget (each is rejected for the
  // invalid ticket, but still counts against the IP — by design).
  for (let i = 0; i < 3; i++) {
    await expectClose(WS_LIMIT_PORT, `ticket=${invalid()}`, 4002, 'invalid_ticket');
  }

  // Fourth attempt within the window: refused by the rate limiter itself,
  // BEFORE any ticket/DB work.
  await expectClose(WS_LIMIT_PORT, `ticket=${invalid()}`, 4029, 'rate_limited');
});

// ===========================================================================
// Log hygiene: tickets and JWTs never appear in server output
// ===========================================================================
test('ws: neither tickets nor JWTs are ever written to server logs', { skip: SKIP }, async () => {
  assert.ok(issuedTickets.length >= 5, 'expected several tickets to have been issued');
  const haystack = `${apiOut.s}\n${wsOut.s}\n${wsLimitOut.s}`;
  for (const ticket of issuedTickets) {
    assert.ok(!haystack.includes(ticket), 'a ticket value leaked into server logs');
  }
  const jwtLike = /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/;
  assert.ok(!jwtLike.test(haystack), 'a JWT leaked into server logs');
});

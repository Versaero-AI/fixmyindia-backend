// test/integration/ws.integration.test.js
// End-to-end WebSocket protocol tests against real `ws-server.js` processes.
// Gated behind RUN_INTEGRATION=1:  npm run test:integration
//
// Covers: handshake auth, origin validation, frame validation, scoped
// subscriptions, authorization (district/report/user/conversation/moderation),
// private-channel isolation, unsubscribe, multi-instance fan-out,
// reconnection resume and expired event history.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { spawn } = require('child_process');
const path = require('path');
const WebSocket = require('ws');
const jwt = require('jsonwebtoken');

const RUN = process.env.RUN_INTEGRATION === '1';
const skip = RUN ? false : 'set RUN_INTEGRATION=1 (requires local Postgres + Redis)';

const ROOT = path.join(__dirname, '..', '..');
const PORT_A = 4101;
const PORT_B = 4102;
const DISTRICT = `WS-District-${crypto.randomUUID().slice(0, 8)}`;
const STATE = 'WS-State';

let prisma;
let bus;
let redisMod;
let children = [];
let tokens = {};
let users = {};
let posts = {};
let conversationId;

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
function startServer(port) {
  const child = spawn(process.execPath, ['ws-server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      WS_PORT: String(port),
      // The suite opens ~30 connections from 127.0.0.1 within a few
      // seconds — raise the per-IP handshake cap so the limiter under test
      // here (frames/subscriptions) is not what the suite trips over.
      WS_CONN_LIMIT: process.env.WS_CONN_LIMIT || '500'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (d) => process.stderr.write(`[ws:${port}] ${d}`));
  children.push(child);
  return child;
}

async function waitForHealth(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (res.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`ws server on :${port} did not become healthy`);
}

function openClient(port, token, opts = {}) {
  // Token rides in the query string only when the caller asked for it —
  // header/subprotocol auth tests must connect without one.
  const query = opts.skipQueryToken ? '' : token ? `?token=${encodeURIComponent(token)}` : '';
  const url = `ws://127.0.0.1:${port}${query}`;
  const wsArgs = [];
  if (opts.protocols) wsArgs.push(opts.protocols);
  if (opts.headers) wsArgs.push({ headers: opts.headers });
  const ws = new WebSocket(url, ...wsArgs);
  const client = { ws, inbox: [], waiters: [], closed: null, unexpectedStatus: null };

  // Non-101 handshake responses (403 origin / 429 rate limit) surface here.
  ws.on('unexpected-response', (req, res) => {
    client.unexpectedStatus = res.statusCode;
    res.resume();
    ws.terminate();
  });

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    const idx = client.waiters.findIndex((w) => w.pred(msg));
    if (idx >= 0) {
      const w = client.waiters.splice(idx, 1)[0];
      clearTimeout(w.timer);
      w.resolve(msg);
      return;
    }
    client.inbox.push(msg);
  });
  ws.on('close', (code, reason) => { client.closed = { code, reason: String(reason) }; });
  ws.on('error', () => {});

  client.next = (pred, timeoutMs = 4000) => {
    const i = client.inbox.findIndex(pred);
    if (i >= 0) return Promise.resolve(client.inbox.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`timeout waiting for message (inbox: ${JSON.stringify(client.inbox)})`)),
        timeoutMs
      );
      client.waiters.push({ pred, resolve, timer });
    });
  };

  client.send = (obj) => ws.send(JSON.stringify(obj));
  client.waitForClose = (timeoutMs = 4000) => new Promise((resolve, reject) => {
    if (client.closed) return resolve(client.closed);
    const timer = setTimeout(() => reject(new Error('timeout waiting for close')), timeoutMs);
    ws.once('close', (code, reason) => {
      clearTimeout(timer);
      resolve({ code, reason: String(reason) });
    });
  });

  client.opened = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout waiting for open')), 6000);
    ws.once('open', () => { clearTimeout(timer); resolve(); });
    ws.once('close', (code) => { clearTimeout(timer); resolve({ earlyClose: code }); });
  });

  return client;
}

async function connected(port, token, opts) {
  const c = openClient(port, token, opts);
  await c.opened;
  // A rejected handshake (403 origin / 429 rate limit) must fail loudly here
  // instead of surfacing later as a mysterious empty-inbox timeout.
  if (c.unexpectedStatus) {
    throw new Error(`handshake rejected with HTTP ${c.unexpectedStatus}`);
  }
  if (c.closed) return c; // rejected during handshake
  const hello = await c.next((m) => m.type === 'connected', 6000);
  c.hello = hello;
  return c;
}

function tokenFor(user) {
  return jwt.sign(
    { id: user.id, phone: user.phone, roles: ['USER'] },
    process.env.JWT_SECRET,
    { expiresIn: '1h' }
  );
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// setup / teardown
// ---------------------------------------------------------------------------
before(async () => {
  if (!RUN) return;
  require('dotenv').config({ quiet: true });
  prisma = require('../../src/config/prisma');
  bus = require('../../src/lib/events/bus');
  redisMod = require('../../src/lib/redis');

  const stamp = crypto.randomUUID().slice(0, 8);
  users.admin = await prisma.user.create({
    data: { phone: `91111111${stamp.slice(0, 4)}`, role: 'admin', displayName: 'WS-Admin', status: 'active' }
  });
  users.plain = await prisma.user.create({
    data: { phone: `92222222${stamp.slice(0, 4)}`, role: 'user', displayName: 'WS-Plain', status: 'active' }
  });
  users.intruder = await prisma.user.create({
    data: { phone: `93333333${stamp.slice(0, 4)}`, role: 'user', displayName: 'WS-Intruder', status: 'active' }
  });

  posts.active = await prisma.post.create({
    data: {
      userId: users.plain.id,
      imageUrl: 'http://example.com/x.jpg',
      description: 'open drain on main road',
      category: 'garbage',
      lat: 20.3, lng: 85.8,
      state: STATE, district: DISTRICT,
      status: 'active'
    }
  });
  posts.removed = await prisma.post.create({
    data: {
      userId: users.intruder.id,
      imageUrl: 'http://example.com/y.jpg',
      description: 'removed post',
      category: 'garbage',
      lat: 20.4, lng: 85.9,
      state: STATE, district: DISTRICT,
      status: 'removed'
    }
  });

  const conv = await prisma.conversation.create({ data: {} });
  conversationId = conv.id;
  await prisma.conversationParticipant.createMany({
    data: [
      { conversationId, userId: users.plain.id },
      { conversationId, userId: users.intruder.id }
    ]
  });

  for (const key of Object.keys(users)) tokens[key] = tokenFor(users[key]);

  startServer(PORT_A);
  startServer(PORT_B);
  await waitForHealth(PORT_A);
  await waitForHealth(PORT_B);
});

after(async () => {
  if (!RUN) return;
  for (const child of children) {
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
  }
  await sleep(300);
  try {
    if (posts.active) await prisma.post.delete({ where: { id: posts.active.id } });
    if (posts.removed) await prisma.post.delete({ where: { id: posts.removed.id } });
    if (conversationId) {
      await prisma.conversationParticipant.deleteMany({ where: { conversationId } });
      await prisma.conversation.delete({ where: { id: conversationId } });
    }
    for (const u of Object.values(users)) {
      await prisma.user.delete({ where: { id: u.id } }).catch(() => {});
    }

    // Redis: streams this suite published to (never moderation:queue — that
    // is a shared, bounded platform stream other suites may be using) and
    // the socket registry entries the SIGTERMed children may have missed.
    const streamScopes = [
      `district:${DISTRICT}`,
      `report:${posts.active ? posts.active.id : 'none'}`,
      `report:${posts.removed ? posts.removed.id : 'none'}`,
      ...Object.values(users).map((u) => `user:${u.id}`)
    ];
    for (const scope of streamScopes) {
      await redisMod.redis.del(`evts:${scope}`).catch(() => {});
    }

    const fixtureIds = new Set(Object.values(users).map((u) => u.id));
    let cursor = '0';
    do {
      const [next, keys] = await redisMod.redis.scan(cursor, 'MATCH', 'socket:*', 'COUNT', 100);
      cursor = next;
      for (const key of keys) {
        const raw = await redisMod.redis.get(key).catch(() => null);
        let owner = null;
        try { owner = JSON.parse(raw).userId; } catch { /* not ours */ }
        if (owner && fixtureIds.has(owner)) await redisMod.redis.del(key).catch(() => {});
      }
    } while (cursor !== '0');
    for (const id of fixtureIds) {
      await redisMod.redis.del(`user:sockets:${id}`).catch(() => {});
    }
  } catch (err) {
    console.error('cleanup error:', err);
  }
  try { await redisMod.quit(); } catch { /* ignore */ }
  try { await prisma.$disconnect(); } catch { /* ignore */ }
  try {
    const { client } = require('../../src/lib/mqtt');
    client.end(true);
  } catch { /* ignore */ }
});

// ---------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------
describe('websocket protocol (integration)', { skip }, () => {
  test('handshake requires a token', async () => {
    const c = openClient(PORT_A, null);
    await c.opened;
    const closed = await c.waitForClose();
    assert.equal(closed.code, 4001);
  });

  test('handshake rejects a forged token', async () => {
    const forged = jwt.sign({ id: users.plain.id }, 'not-the-secret-at-all-32-chars-min!!');
    const c = openClient(PORT_A, forged);
    await c.opened;
    const closed = await c.waitForClose();
    assert.equal(closed.code, 4002);
  });

  test('authenticates via Authorization: Bearer header (no query token)', async () => {
    const c = await connected(PORT_A, null, {
      skipQueryToken: true,
      headers: { Authorization: `Bearer ${tokens.plain}` }
    });
    assert.equal(c.hello.type, 'connected');
    assert.equal(c.hello.userId, users.plain.id);
    c.ws.close();
  });

  test('authenticates via Sec-WebSocket-Protocol and echoes only the fixed protocol', async () => {
    const c = await connected(PORT_A, null, {
      skipQueryToken: true,
      protocols: ['fixmyindia.v1', tokens.plain]
    });
    assert.equal(c.hello.type, 'connected');
    assert.equal(c.hello.userId, users.plain.id);
    // The negotiated subprotocol must be the fixed version string — the JWT
    // is never echoed into the handshake response.
    assert.equal(c.ws.protocol, 'fixmyindia.v1');
    assert.ok(!String(c.ws.protocol).includes(tokens.plain.split('.')[0]));
    c.ws.close();
  });

  test('a wrong-scheme Authorization header fails closed (no query fallback)', async () => {
    const c = openClient(PORT_A, tokens.plain, {
      skipQueryToken: false, // query token IS present but must not rescue this
      headers: { Authorization: 'Basic dXNlcjpwYXNz' }
    });
    await c.opened;
    const closed = await c.waitForClose();
    assert.equal(closed.code, 4001, 'wrong scheme = no token, regardless of query');
  });

  test('rejects browser origins outside the allowlist', async () => {
    const c = openClient(PORT_A, tokens.plain, { headers: { Origin: 'https://evil.example' } });
    await c.opened;
    await c.waitForClose();
    assert.equal(c.unexpectedStatus, 403, 'disallowed origin must get an HTTP 403');
    assert.equal(c.hello, undefined, 'no connection may be established');
  });

  test('accepts an allowlisted origin', async () => {
    const c = await connected(PORT_A, tokens.plain, { headers: { Origin: 'http://localhost:3000' } });
    assert.equal(c.hello.type, 'connected');
    assert.equal(c.hello.userId, users.plain.id);
    c.ws.close();
  });

  test('auto-subscribes the private user channel', async () => {
    const c = await connected(PORT_A, tokens.plain);
    assert.ok(c.hello.scopes.includes(`user:${users.plain.id}`));
    c.ws.close();
  });

  test('ping -> pong', async () => {
    const c = await connected(PORT_A, tokens.plain);
    c.send({ type: 'ping' });
    const pong = await c.next((m) => m.type === 'pong');
    assert.ok(pong.ts > 0);
    c.ws.close();
  });

  test('rejects malformed and unknown frames', async () => {
    const c = await connected(PORT_A, tokens.plain);
    c.ws.send('not json at all');
    assert.equal((await c.next((m) => m.type === 'error')).code, 'bad_json');

    c.send({ type: 'launch_missiles' });
    assert.equal((await c.next((m) => m.type === 'error')).code, 'unknown_type');

    c.send({ type: 'subscribe' }); // missing scope
    const e = await c.next((m) => m.type === 'error');
    assert.equal(e.code, 'denied');
    c.ws.close();
  });

  test('oversized frames close the connection', async () => {
    const c = await connected(PORT_A, tokens.plain);
    c.ws.send(JSON.stringify({ type: 'ping', pad: 'x'.repeat(8000) }));
    const closed = await c.waitForClose();
    assert.equal(closed.code, 1009);
  });

  test('subscribes to an existing district', async () => {
    const c = await connected(PORT_A, tokens.plain);
    c.send({ type: 'subscribe', scope: `district:${DISTRICT}`, reqId: 'r1' });
    const ack = await c.next((m) => m.type === 'subscribed');
    assert.equal(ack.scope, `district:${DISTRICT}`);
    assert.equal(ack.reqId, 'r1');
    assert.ok('lastEventId' in ack, 'clients need a resume cursor');
    c.ws.close();
  });

  test('denies a district that does not exist', async () => {
    const c = await connected(PORT_A, tokens.plain);
    c.send({ type: 'subscribe', scope: 'district:No-Such-City' });
    const err = await c.next((m) => m.type === 'error');
    assert.equal(err.code, 'denied');
    c.ws.close();
  });

  test('denies another user private channel (no enumeration)', async () => {
    const c = await connected(PORT_A, tokens.plain);
    c.send({ type: 'subscribe', scope: `user:${users.admin.id}` });
    const err = await c.next((m) => m.type === 'error');
    assert.equal(err.code, 'denied');
    c.ws.close();
  });

  test('moderation queue: admin allowed, plain user denied', async () => {
    const admin = await connected(PORT_A, tokens.admin);
    admin.send({ type: 'subscribe', scope: 'moderation:queue' });
    assert.equal((await admin.next((m) => m.type === 'subscribed')).scope, 'moderation:queue');
    admin.ws.close();

    const plain = await connected(PORT_A, tokens.plain);
    plain.send({ type: 'subscribe', scope: 'moderation:queue' });
    assert.equal((await plain.next((m) => m.type === 'error')).code, 'denied');
    plain.ws.close();
  });

  test('conversation: participant allowed, non-participant denied', async () => {
    const participant = await connected(PORT_A, tokens.plain);
    participant.send({ type: 'subscribe', scope: `conversation:${conversationId}` });
    assert.equal((await participant.next((m) => m.type === 'subscribed')).scope, `conversation:${conversationId}`);
    participant.ws.close();

    const outsider = await connected(PORT_A, tokens.admin);
    outsider.send({ type: 'subscribe', scope: `conversation:${conversationId}` });
    assert.equal((await outsider.next((m) => m.type === 'error')).code, 'denied');
    outsider.ws.close();
  });

  test('removed report: author and admin allowed, others denied', async () => {
    const scope = `report:${posts.removed.id}`;

    const author = await connected(PORT_A, tokens.intruder);
    author.send({ type: 'subscribe', scope });
    assert.equal((await author.next((m) => m.type === 'subscribed')).scope, scope);
    author.ws.close();

    const admin = await connected(PORT_A, tokens.admin);
    admin.send({ type: 'subscribe', scope });
    assert.equal((await admin.next((m) => m.type === 'subscribed')).scope, scope);
    admin.ws.close();

    const other = await connected(PORT_A, tokens.plain);
    other.send({ type: 'subscribe', scope });
    const err = await other.next((m) => m.type === 'error');
    assert.equal(err.code, 'denied');
    other.ws.close();
  });

  test('events reach subscribers and only subscribers', async () => {
    const districtScope = `district:${DISTRICT}`;
    const subA = await connected(PORT_A, tokens.plain);
    subA.send({ type: 'subscribe', scope: districtScope });
    await subA.next((m) => m.type === 'subscribed');

    // connected only to their private channel
    const bystander = await connected(PORT_A, tokens.intruder);

    await bus.publishEvent({
      eventId: crypto.randomUUID(),
      type: 'report.created',
      version: 1,
      occurredAt: new Date().toISOString(),
      actorId: null,
      entityType: 'post',
      entityId: posts.active.id,
      scope: districtScope,
      payload: { postId: posts.active.id, category: 'garbage', district: DISTRICT }
    }, [districtScope]);

    const got = await subA.next((m) => m.type === 'report.created');
    assert.equal(got.entityId, posts.active.id);
    assert.ok(got.streamId, 'live frames must carry a resume cursor');

    // bystander must not receive it
    await sleep(400);
    assert.equal(bystander.inbox.some((m) => m.type === 'report.created'), false);

    subA.ws.close();
    bystander.ws.close();
  });

  test('unsubscribe stops delivery', async () => {
    const scope = `district:${DISTRICT}`;
    const c = await connected(PORT_A, tokens.plain);
    c.send({ type: 'subscribe', scope });
    await c.next((m) => m.type === 'subscribed');

    c.send({ type: 'unsubscribe', scope });
    await c.next((m) => m.type === 'unsubscribed');

    await bus.publishEvent({
      eventId: crypto.randomUUID(),
      type: 'report.created',
      version: 1,
      occurredAt: new Date().toISOString(),
      actorId: null,
      entityType: 'post',
      entityId: 'after-unsub',
      scope,
      payload: { postId: 'after-unsub', district: DISTRICT }
    }, [scope]);

    await sleep(400);
    assert.equal(c.inbox.some((m) => m.entityId === 'after-unsub'), false);
    c.ws.close();
  });

  test('fan-out reaches a second instance for the same scope', async () => {
    const scope = `district:${DISTRICT}`;
    const a = await connected(PORT_A, tokens.plain);
    a.send({ type: 'subscribe', scope });
    await a.next((m) => m.type === 'subscribed');

    const b = await connected(PORT_B, tokens.plain);
    b.send({ type: 'subscribe', scope });
    await b.next((m) => m.type === 'subscribed');

    await bus.publishEvent({
      eventId: crypto.randomUUID(),
      type: 'report.created',
      version: 1,
      occurredAt: new Date().toISOString(),
      actorId: null,
      entityType: 'post',
      entityId: 'multi-node',
      scope,
      payload: { postId: 'multi-node', district: DISTRICT }
    }, [scope]);

    const onA = await a.next((m) => m.entityId === 'multi-node');
    const onB = await b.next((m) => m.entityId === 'multi-node');
    assert.equal(onA.type, 'report.created');
    assert.equal(onB.type, 'report.created');

    a.ws.close();
    b.ws.close();
  });

  test('disconnect cleans up the socket registry', async () => {
    const c = await connected(PORT_A, tokens.plain);
    const ourSocket = c.hello.socketId;

    const during = await redisMod.redis.smembers(`user:sockets:${users.plain.id}`);
    assert.ok(during.includes(ourSocket), 'registry must contain the live socket');

    c.ws.close();
    await c.waitForClose();

    // wait for the server-side close handler to run
    const deadline = Date.now() + 4000;
    let afterClose = during;
    while (Date.now() < deadline) {
      afterClose = await redisMod.redis.smembers(`user:sockets:${users.plain.id}`);
      if (!afterClose.includes(ourSocket)) break;
      await sleep(150);
    }
    assert.equal(afterClose.includes(ourSocket), false, 'closed socket must be evicted');
  });

  test('resume replays events missed while disconnected', async () => {
    const scope = `district:${DISTRICT}`;
    const c = await connected(PORT_A, tokens.plain);
    c.send({ type: 'subscribe', scope });
    const ack = await c.next((m) => m.type === 'subscribed');
    const cursor = ack.lastEventId; // null on an empty stream
    c.ws.close();
    await c.waitForClose();

    // published while the client is offline
    const missedId = crypto.randomUUID();
    await bus.publishEvent({
      eventId: missedId,
      type: 'report.created',
      version: 1,
      occurredAt: new Date().toISOString(),
      actorId: null,
      entityType: 'post',
      entityId: 'while-offline',
      scope,
      payload: { postId: 'while-offline', district: DISTRICT }
    }, [scope]);

    const c2 = await connected(PORT_A, tokens.plain);
    c2.send({ type: 'subscribe', scope });
    await c2.next((m) => m.type === 'subscribed');

    c2.send({ type: 'resume', scope, lastEventId: cursor, limit: 50 });
    const replayed = await c2.next((m) => m.type === 'replayed');
    assert.equal(replayed.scope, scope);
    assert.equal(replayed.expired, false);
    assert.ok(replayed.count >= 1, `expected at least one replayed event, got ${replayed.count}`);

    const evt = await c2.next((m) => m.eventId === missedId);
    assert.equal(evt.type, 'report.created');
    c2.ws.close();
  });

  test('resume without a cursor returns only the newest event', async () => {
    const scope = `district:${DISTRICT}`;
    const c = await connected(PORT_A, tokens.plain);
    c.send({ type: 'subscribe', scope });
    await c.next((m) => m.type === 'subscribed');

    c.send({ type: 'resume', scope, limit: 50 });
    const replayed = await c.next((m) => m.type === 'replayed');
    assert.equal(replayed.count, 1);
    assert.equal(replayed.hasMore, false);
    c.ws.close();
  });

  test('expired history is reported so the client re-snapshots', async () => {
    const scope = `district:${DISTRICT}`;
    const c = await connected(PORT_A, tokens.plain);
    c.send({ type: 'subscribe', scope });
    await c.next((m) => m.type === 'subscribed');

    c.send({ type: 'resume', scope, lastEventId: '1000-0' });
    const replayed = await c.next((m) => m.type === 'replayed');
    assert.equal(replayed.expired, true);
    assert.equal(replayed.count, 0);
    c.ws.close();
  });

  test('resume is denied for a scope the client never subscribed to', async () => {
    const c = await connected(PORT_A, tokens.plain);
    c.send({ type: 'resume', scope: `user:${users.admin.id}` });
    const err = await c.next((m) => m.type === 'error');
    assert.equal(err.code, 'denied');
    c.ws.close();
  });

  test('subscriptions list is returned on demand', async () => {
    const c = await connected(PORT_A, tokens.plain);
    c.send({ type: 'subscriptions' });
    const list = await c.next((m) => m.type === 'subscriptions');
    assert.ok(Array.isArray(list.scopes));
    assert.ok(list.scopes.includes(`user:${users.plain.id}`));
    c.ws.close();
  });

  test('graceful shutdown closes clients with 1001', async () => {
    const port = 4109;
    startServer(port);
    await waitForHealth(port);

    const c = await connected(port, tokens.plain);
    const child = children[children.length - 1];
    child.kill('SIGTERM');
    const closed = await c.waitForClose(8000);
    assert.equal(closed.code, 1001);
  });
});

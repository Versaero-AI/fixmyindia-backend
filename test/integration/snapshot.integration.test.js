// test/integration/snapshot.integration.test.js
// REST snapshot / resync path: authorization parity with WS subscriptions,
// cursor captured before state (race-free resume), and state shapes.
//
// Gated behind RUN_INTEGRATION=1:  npm run test:integration
// Spawns a real API server (src/server.js) on port 4111.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { spawn } = require('child_process');
const path = require('path');
const jwt = require('jsonwebtoken');

const RUN = process.env.RUN_INTEGRATION === '1';
const skip = RUN ? false : 'set RUN_INTEGRATION=1 (requires local Postgres + Redis)';

const ROOT = path.join(__dirname, '..', '..');
const PORT = 4111;
const STAMP = crypto.randomUUID().slice(0, 8);
const DISTRICT = `SNAP-District-${STAMP}`;
const STATE = `SNAP-State-${STAMP}`;

let prisma;
let bus;
let redisMod;
let child = null;
let tokens = {};
let users = {};
let activePost = null;
let removedPost = null;
let commentId = null;
let conversationId = null;
let reportId = null;
const scopesToDelete = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await sleep(120);
  }
  throw new Error(`timeout waiting for ${label}`);
}

async function api(method, p, token) {
  const res = await fetch(`http://127.0.0.1:${PORT}${p}`, {
    method,
    headers: token ? { Authorization: `Bearer ${token}` } : {}
  });
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, body: json };
}

function tokenFor(user) {
  return jwt.sign(
    { id: user.id, phone: user.phone, roles: ['USER'] },
    process.env.JWT_SECRET,
    { expiresIn: '2h' }
  );
}

before(async () => {
  if (!RUN) return;
  require('dotenv').config({ quiet: true });
  prisma = require('../../src/config/prisma');
  bus = require('../../src/lib/events/bus');
  redisMod = require('../../src/lib/redis');

  users.citizen = await prisma.user.create({
    data: { phone: `9711${STAMP}1`, role: 'user', displayName: 'Snap-Citizen', status: 'active' }
  });
  users.buddy = await prisma.user.create({
    data: { phone: `9722${STAMP}2`, role: 'user', displayName: 'Snap-Buddy', status: 'active' }
  });
  users.mod = await prisma.user.create({
    data: { phone: `9733${STAMP}3`, role: 'moderator', displayName: 'Snap-Mod', status: 'active' }
  });

  activePost = await prisma.post.create({
    data: {
      userId: users.buddy.id,
      imageUrl: 'http://example.com/snap.jpg',
      description: 'streetlight not working',
      category: 'lighting',
      lat: 21.1, lng: 79.1,
      state: STATE, district: DISTRICT,
      status: 'active',
      isAnonymous: true
    }
  });

  removedPost = await prisma.post.create({
    data: {
      userId: users.buddy.id,
      imageUrl: 'http://example.com/snap2.jpg',
      description: 'removed report',
      category: 'garbage',
      lat: 21.2, lng: 79.2,
      state: STATE, district: DISTRICT,
      status: 'removed',
      isAnonymous: false
    }
  });

  commentId = (await prisma.comment.create({
    data: { postId: activePost.id, userId: users.citizen.id, text: 'still dark at night' }
  })).id;
  await prisma.postVote.create({
    data: { postId: activePost.id, userId: users.citizen.id, voteType: 1 }
  });
  await prisma.postConfirm.create({
    data: { postId: activePost.id, userId: users.citizen.id }
  });

  const conv = await prisma.conversation.create({ data: {} });
  conversationId = conv.id;
  await prisma.conversationParticipant.createMany({
    data: [
      { conversationId, userId: users.citizen.id },
      { conversationId, userId: users.buddy.id }
    ]
  });
  await prisma.message.create({
    data: { conversationId, senderId: users.buddy.id, ciphertext: 'enc:hello' }
  });

  await prisma.notification.create({
    data: { userId: users.citizen.id, type: 'comment', message: 'someone commented', data: {} }
  });

  reportId = (await prisma.report.create({
    data: {
      reporterId: users.buddy.id,
      targetType: 'post',
      targetId: activePost.id,
      reasonCode: 'spam'
    }
  })).id;

  for (const [name, user] of Object.entries(users)) tokens[name] = tokenFor(user);

  child = spawn(process.execPath, ['src/server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), OUTBOX_WORKER: 'false' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const logStream = require('fs').createWriteStream(`/tmp/opencode/api-${PORT}.log`, { flags: 'w' });
  child.stdout.pipe(logStream);
  child.stderr.pipe(logStream);

  await waitFor(async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/healthz`);
      if (res.ok) return true;
    } catch { /* not up yet */ }
    return false;
  }, 'API server health', 20000);
});

after(async () => {
  if (!RUN) return;

  if (child) {
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
    await sleep(700);
  }

  try {
    if (activePost) {
      await prisma.comment.deleteMany({ where: { postId: activePost.id } });
      await prisma.postVote.deleteMany({ where: { postId: activePost.id } });
      await prisma.postConfirm.deleteMany({ where: { postId: activePost.id } });
    }
    for (const p of [activePost, removedPost]) {
      if (p) await prisma.post.delete({ where: { id: p.id } }).catch(() => {});
    }
    if (conversationId) {
      await prisma.message.deleteMany({ where: { conversationId } });
      await prisma.conversationParticipant.deleteMany({ where: { conversationId } });
      await prisma.conversation.delete({ where: { id: conversationId } }).catch(() => {});
    }
    if (reportId) await prisma.report.delete({ where: { id: reportId } }).catch(() => {});

    const userIds = Object.values(users).map((u) => u.id);
    await prisma.notification.deleteMany({ where: { userId: { in: userIds } } });
    for (const id of userIds) {
      await prisma.user.delete({ where: { id } }).catch(() => {});
    }

    for (const scope of scopesToDelete) {
      await redisMod.redis.del(`evts:${scope}`).catch(() => {});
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

describe('realtime snapshot (integration)', { skip }, () => {
  test('rejects missing and excessive scope lists', async () => {
    const noScopes = await api('GET', '/realtime/snapshot', tokens.citizen);
    assert.equal(noScopes.status, 400);

    const tooMany = Array.from({ length: 21 }, (_, i) => `report:post-${i}`).join(',');
    const many = await api('GET', `/realtime/snapshot?scopes=${tooMany}`, tokens.citizen);
    assert.equal(many.status, 400);
  });

  test('requires authentication', async () => {
    const r = await api('GET', `/realtime/snapshot?scopes=district:${DISTRICT}`);
    assert.equal(r.status, 401);
  });

  test('district snapshot returns authorized state, a cursor, and masks anonymous authors', async () => {
    const r = await api(
      'GET',
      `/realtime/snapshot?scopes=district:${DISTRICT}`,
      tokens.citizen
    );
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.takenAt);
    assert.deepEqual(r.body.denied, []);

    const entry = r.body.scopes.find((s) => s.scope === `district:${DISTRICT}`);
    assert.ok(entry, 'district scope must be included');
    assert.ok('cursor' in entry, 'cursor is always present (null on an empty stream)');

    const ids = entry.state.posts.map((p) => p.id);
    assert.ok(ids.includes(activePost.id), 'active post must be in the snapshot');
    assert.ok(!ids.includes(removedPost.id), 'removed posts are not in the public feed');

    const anon = entry.state.posts.find((p) => p.id === activePost.id);
    assert.equal(anon.user, null, 'anonymous author must be masked');
    assert.equal(anon.userId, null);
    assert.ok(!('description' in anon) || typeof anon.description === 'string');
  });

  test('unknown and malformed scopes are denied, never enumerated', async () => {
    const r = await api(
      'GET',
      `/realtime/snapshot?scopes=district:NoSuchDistrict-${STAMP},city:Mumbai,report:${removedPost.id}`,
      tokens.citizen
    );
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.scopes, [], 'nothing unauthorized may be included');
    assert.equal(r.body.denied.length, 3);
    // identical answer for "does not exist" and "not allowed"
    assert.ok(r.body.denied.includes(`district:NoSuchDistrict-${STAMP}`));
    assert.ok(r.body.denied.includes('city:Mumbai'));
    assert.ok(r.body.denied.includes(`report:${removedPost.id}`));
  });

  test('report snapshot carries post, comments, score and confirms', async () => {
    const r = await api('GET', `/realtime/snapshot?scopes=report:${activePost.id}`, tokens.citizen);
    assert.equal(r.status, 200);
    const entry = r.body.scopes[0];
    assert.equal(entry.state.post.id, activePost.id);
    assert.equal(entry.state.score, 1);
    assert.equal(entry.state.totalConfirms, 1);
    assert.equal(entry.state.comments.length, 1);
    assert.equal(entry.state.comments[0].id, commentId);

    // removed report: author may snapshot it, a bystander may not
    const author = await api('GET', `/realtime/snapshot?scopes=report:${removedPost.id}`, tokens.buddy);
    assert.equal(author.status, 200);
    assert.equal(author.body.scopes.length, 1);

    const bystander = await api('GET', `/realtime/snapshot?scopes=report:${removedPost.id}`, tokens.citizen);
    assert.equal(bystander.body.scopes.length, 0);
    assert.deepEqual(bystander.body.denied, [`report:${removedPost.id}`]);
  });

  test('private user channel: owner only', async () => {
    const own = await api('GET', `/realtime/snapshot?scopes=user:${users.citizen.id}`, tokens.citizen);
    assert.equal(own.status, 200);
    assert.equal(own.body.scopes.length, 1);
    assert.equal(own.body.scopes[0].state.notifications.length, 1);
    assert.equal(own.body.scopes[0].state.unread, 1);

    const other = await api('GET', `/realtime/snapshot?scopes=user:${users.citizen.id}`, tokens.buddy);
    assert.equal(other.body.scopes.length, 0);
    assert.deepEqual(other.body.denied, [`user:${users.citizen.id}`]);
  });

  test('conversation snapshot: participants only', async () => {
    const participant = await api(
      'GET',
      `/realtime/snapshot?scopes=conversation:${conversationId}`,
      tokens.citizen
    );
    assert.equal(participant.status, 200);
    assert.equal(participant.body.scopes.length, 1);
    assert.equal(participant.body.scopes[0].state.messages.length, 1);
    assert.equal(participant.body.scopes[0].state.messages[0].ciphertext, 'enc:hello');

    const outsider = await api(
      'GET',
      `/realtime/snapshot?scopes=conversation:${conversationId}`,
      tokens.mod
    );
    assert.equal(outsider.body.scopes.length, 0, 'staff are not auto-participants');
    assert.deepEqual(outsider.body.denied, [`conversation:${conversationId}`]);
  });

  test('moderation queue snapshot: moderator only', async () => {
    const denied = await api('GET', '/realtime/snapshot?scopes=moderation:queue', tokens.citizen);
    assert.equal(denied.body.scopes.length, 0);
    assert.deepEqual(denied.body.denied, ['moderation:queue']);

    const allowed = await api('GET', '/realtime/snapshot?scopes=moderation:queue', tokens.mod);
    assert.equal(allowed.status, 200);
    const entry = allowed.body.scopes[0];
    assert.ok(entry.state.reports.some((rp) => rp.id === reportId));
    // assignee is exposed to staff (queue already shows it over REST)
    assert.ok('assignee' in entry.state.reports[0]);
  });

  test('snapshot cursor resumes exclusively: no gap and no duplicates', async () => {
    const scope = `district:${DISTRICT}`;
    scopesToDelete.push(scope);

    // seed one event so the stream has a cursor
    const first = {
      eventId: crypto.randomUUID(),
      type: 'report.created',
      version: 1,
      occurredAt: new Date().toISOString(),
      actorId: null,
      entityType: 'post',
      entityId: 'snap-seed',
      scope,
      payload: { postId: 'snap-seed', category: 'roads', district: DISTRICT }
    };
    await bus.publishToScope(scope, first);

    // 1) snapshot captures the cursor BEFORE its state read
    const snap = await api('GET', `/realtime/snapshot?scopes=${encodeURIComponent(scope)}`, tokens.citizen);
    const cursor = snap.body.scopes[0].cursor;
    assert.ok(cursor, 'stream with an event must expose a cursor');
    assert.ok(cursor.includes('-'), 'cursor is a Redis stream id');

    // 2) an event arrives after the snapshot...
    const missed = {
      eventId: crypto.randomUUID(),
      type: 'report.voted',
      version: 1,
      occurredAt: new Date().toISOString(),
      actorId: users.citizen.id,
      entityType: 'post',
      entityId: activePost.id,
      scope,
      payload: { postId: activePost.id, vote: 1, score: 1, district: DISTRICT }
    };
    await bus.publishToScope(scope, missed);

    // 3) ...and resuming from the snapshot cursor replays exactly it
    const { events, expired, hasMore } = await bus.readScopeEvents(scope, cursor, 50);
    assert.equal(expired, false);
    assert.equal(hasMore, false);
    assert.equal(events.length, 1, 'exactly the events after the snapshot');
    assert.equal(events[0].eventId, missed.eventId);

    // the pre-snapshot event is NOT replayed (no duplicate application)
    assert.ok(!events.some((e) => e.eventId === first.eventId));

    // 4) re-resuming from the same cursor is idempotent
    const again = await bus.readScopeEvents(scope, cursor, 50);
    assert.deepEqual(
      again.events.map((e) => e.eventId),
      events.map((e) => e.eventId)
    );
  });
});

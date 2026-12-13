// test/integration/routes.integration.test.js
// End-to-end business-event tests: every REST mutation must commit its
// domain event in the same transaction, and the in-process outbox worker
// must publish it to the right Redis streams — with private data excluded.
//
// Gated behind RUN_INTEGRATION=1:  npm run test:integration
// Spawns a real API server (src/server.js) on port 4110.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { spawn } = require('child_process');
const path = require('path');
const jwt = require('jsonwebtoken');

const RUN = process.env.RUN_INTEGRATION === '1';
const skip = RUN ? false : 'set RUN_INTEGRATION=1 (requires local Postgres + Redis)';

const ROOT = path.join(__dirname, '..', '..');
const PORT = 4110;
const STAMP = crypto.randomUUID().slice(0, 8);
const DISTRICT = `RT-District-${STAMP}`;
const STATE = `RT-State-${STAMP}`;
const STARTED_AT = new Date();

let prisma;
let bus;
let redisMod;
let child = null;
let tokens = {};
let users = {};
let post = null;
let commentId = null;
let reportIds = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(120);
  }
  throw new Error(`timeout waiting for ${label}`);
}

async function api(method, p, token, body) {
  const res = await fetch(`http://127.0.0.1:${PORT}${p}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, body: json };
}

async function eventsIn(scope, type) {
  const { events } = await bus.readScopeEvents(scope, '0-0', 200);
  return events.filter((e) => !type || e.type === type);
}

async function waitForEvent(scope, pred, label) {
  return waitFor(async () => {
    const evs = await eventsIn(scope);
    return evs.find(pred) || null;
  }, label);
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

  // --- fixtures -------------------------------------------------------------
  users.citizen = await prisma.user.create({
    data: { phone: `9811${STAMP}1`, role: 'user', displayName: 'RT-Citizen', status: 'active' }
  });
  users.buddy = await prisma.user.create({
    data: { phone: `9822${STAMP}2`, role: 'user', displayName: 'RT-Buddy', status: 'active' }
  });
  users.mod = await prisma.user.create({
    data: { phone: `9833${STAMP}3`, role: 'moderator', displayName: 'RT-Mod', status: 'active' }
  });
  users.gov = await prisma.user.create({
    data: { phone: `9844${STAMP}4`, role: 'govt', displayName: 'RT-Gov', status: 'active' }
  });

  for (const name of ['citizen', 'buddy']) {
    await prisma.userKyc.create({
      data: {
        userId: users[name].id,
        docType: 'aadhaar',
        docHash: `rt-hash-${STAMP}-${name}`,
        fullName: `RT ${name}`,
        status: 'verified',
        verifiedAt: new Date()
      }
    });
  }

  for (const [name, user] of Object.entries(users)) tokens[name] = tokenFor(user);

  // --- API server (runs its own in-process outbox worker) -------------------
  child = spawn(process.execPath, ['src/server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), OUTBOX_WORKER: 'true' },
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
    // comments/votes/confirms first (FKs), then posts
    if (post) {
      await prisma.comment.deleteMany({ where: { postId: post.id } });
      await prisma.postVote.deleteMany({ where: { postId: post.id } });
      await prisma.postConfirm.deleteMany({ where: { postId: post.id } });
      await prisma.post.delete({ where: { id: post.id } }).catch(() => {});
    }
    await prisma.report.deleteMany({ where: { id: { in: reportIds } } });
    await prisma.moderationAction.deleteMany({
      where: { moderatorId: users.mod.id, createdAt: { gte: STARTED_AT } }
    });
    const userIds = Object.values(users).map((u) => u.id);
    await prisma.notification.deleteMany({ where: { userId: { in: userIds } } });
    const tickets = await prisma.supportTicket.findMany({
      where: { userId: users.citizen.id, createdAt: { gte: STARTED_AT } },
      select: { id: true }
    });
    for (const t of tickets) {
      await prisma.supportMessage.deleteMany({ where: { ticketId: t.id } });
      await prisma.supportTicket.delete({ where: { id: t.id } });
    }
    await prisma.userKyc.deleteMany({ where: { userId: { in: userIds } } });
    for (const id of userIds) {
      await prisma.user.delete({ where: { id } }).catch(() => {});
    }

    // outbox rows produced by this run (incl. the shared moderation queue)
    const scopes = [
      `district:${DISTRICT}`,
      `state:${STATE}`,
      `report:${post ? post.id : 'none'}`,
      ...userIds.map((id) => `user:${id}`)
    ];
    await prisma.outboxEvent.deleteMany({
      where: { createdAt: { gte: STARTED_AT }, scope: { in: [...scopes, 'moderation:queue'] } }
    });

    // streams produced by this run
    for (const scope of scopes) {
      await redisMod.redis.del(`evts:${scope}`).catch(() => {});
    }
    if (post) await redisMod.redis.del(`evts:report:${post.id}`).catch(() => {});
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

describe('business events over REST (integration)', { skip }, () => {
  test('creating a report commits report.created to district/report/author scopes', async () => {
    const r = await api('POST', '/posts', tokens.citizen, {
      imageUrl: 'http://example.com/rt.jpg',
      description: 'road full of potholes near the market',
      category: 'roads',
      lat: 26.8,
      lng: 80.9,
      state: STATE,
      district: DISTRICT,
      pincode: '226001',
      isAnonymous: true
    });

    assert.equal(r.status, 200, JSON.stringify(r.body));
    post = r.body;
    assert.ok(post.id, 'response keeps the existing post shape');
    assert.equal(post.status, 'active');
    assert.equal(post.district, DISTRICT);
    assert.equal(post.isAnonymous, true);

    const ev = await waitForEvent(
      `district:${DISTRICT}`,
      (e) => e.type === 'report.created' && e.entityId === post.id,
      'report.created in district stream'
    );
    assert.equal(ev.version, 1);
    assert.equal(ev.actorId, null, 'anonymous author must never be exposed');
    assert.equal(ev.payload.isAnonymous, true);
    assert.equal(ev.payload.descriptionPreview, 'road full of potholes near the market');
    assert.ok(!('description' in ev.payload), 'full description stays out of events');
    assert.ok(!('userId' in ev.payload));
    assert.ok(!('phone' in ev.payload));

    // same event also lands on the report channel and the author's channel
    await waitForEvent(
      `report:${post.id}`,
      (e) => e.type === 'report.created' && e.entityId === post.id,
      'report.created in report stream'
    );
    await waitForEvent(
      `user:${users.citizen.id}`,
      (e) => e.type === 'report.created' && e.entityId === post.id,
      'report.created in author stream'
    );
  });

  test('confirmations are idempotent and emit report.confirmed', async () => {
    const c1 = await api('POST', `/posts/${post.id}/confirm`, tokens.buddy, {});
    assert.equal(c1.status, 200, JSON.stringify(c1.body));
    assert.deepEqual(c1.body, { postId: post.id, confirmed: true, totalConfirms: 1 });

    const ev = await waitForEvent(
      `report:${post.id}`,
      (e) => e.type === 'report.confirmed' && e.payload.confirmed === true,
      'report.confirmed event'
    );
    assert.equal(ev.payload.totalConfirms, 1);
    assert.equal(ev.actorId, users.buddy.id);

    // confirming again changes nothing and emits nothing
    const c2 = await api('POST', `/posts/${post.id}/confirm`, tokens.buddy, {});
    assert.equal(c2.body.totalConfirms, 1);
    await sleep(700); // give the worker time to (not) publish
    const confirms = await eventsIn(`report:${post.id}`, 'report.confirmed');
    assert.equal(
      confirms.filter((e) => e.payload.confirmed === true).length,
      1,
      'duplicate confirmation must not emit a second event'
    );

    // REST aggregate still works
    const g = await api('GET', `/posts/${post.id}/confirm`);
    assert.equal(g.status, 200);
    assert.equal(g.body.totalConfirms, 1);

    // withdrawing emits confirmed:false with the new total
    const d = await api('DELETE', `/posts/${post.id}/confirm`, tokens.buddy);
    assert.equal(d.status, 200);
    assert.deepEqual(d.body, { postId: post.id, confirmed: false, totalConfirms: 0 });
    await waitForEvent(
      `report:${post.id}`,
      (e) => e.type === 'report.confirmed' && e.payload.confirmed === false,
      'confirmation withdrawn event'
    );
  });

  test('voting commits report.voted with the new score', async () => {
    const v1 = await api('POST', `/votes/${post.id}`, tokens.buddy, { vote: 1 });
    assert.equal(v1.status, 200);
    assert.deepEqual(v1.body, { postId: post.id, score: 1 });

    await waitForEvent(
      `report:${post.id}`,
      (e) => e.type === 'report.voted' && e.payload.score === 1,
      'report.voted event (score 1)'
    );

    const v2 = await api('POST', `/votes/${post.id}`, tokens.buddy, { vote: -1 });
    assert.deepEqual(v2.body, { postId: post.id, score: -1 });

    await waitForEvent(
      `report:${post.id}`,
      (e) => e.type === 'report.voted' && e.payload.score === -1,
      'report.voted event (score -1)'
    );

    // invalid votes still rejected exactly as before
    const bad = await api('POST', `/votes/${post.id}`, tokens.buddy, { vote: 5 });
    assert.equal(bad.status, 400);
    const missing = await api('POST', '/votes/does-not-exist', tokens.buddy, { vote: 1 });
    assert.equal(missing.status, 404);
  });

  test('a comment emits comment.created and notifies the post author once', async () => {
    const cm = await api('POST', `/comments/${post.id}`, tokens.buddy, {
      text: 'I saw this too, drainage is blocked'
    });
    assert.equal(cm.status, 200, JSON.stringify(cm.body));
    assert.ok(cm.body.id, 'comment response keeps its existing shape');
    commentId = cm.body.id;

    const ev = await waitForEvent(
      `report:${post.id}`,
      (e) => e.type === 'comment.created' && e.entityId === commentId,
      'comment.created event'
    );
    assert.equal(ev.payload.postId, post.id);
    assert.equal(ev.payload.authorId, users.buddy.id);
    assert.equal(ev.payload.textPreview, 'I saw this too, drainage is blocked');

    const notif = await waitFor(
      () => prisma.notification.findFirst({
        where: { userId: users.citizen.id, type: 'comment' },
        orderBy: { createdAt: 'desc' }
      }),
      'comment notification row'
    );
    // `message` = body || title exactly as the original pipeline did
    assert.equal(notif.message, 'I saw this too, drainage is blocked');
    assert.equal(notif.data.title, 'RT-Buddy commented on your issue');

    const nev = await waitForEvent(
      `user:${users.citizen.id}`,
      (e) => e.type === 'notification.created' && e.payload.notificationId === notif.id,
      'notification.created event on author channel'
    );
    assert.equal(nev.payload.category, 'comment');
    assert.equal(nev.payload.data.postId, post.id);

    // existing REST notification listing keeps working
    const list = await api('GET', '/notifications', tokens.citizen);
    assert.equal(list.status, 200);
    assert.ok(Array.isArray(list.body));
    assert.ok(list.body.some((n) => n.id === notif.id));
  });

  test('government status changes emit live events and notify the owner', async () => {
    const g1 = await api('POST', `/govt/posts/${post.id}/status`, tokens.gov, {
      govtStatus: 'acknowledged',
      govtNote: 'field team dispatched'
    });
    assert.equal(g1.status, 200, JSON.stringify(g1.body));
    assert.equal(g1.body.govtStatus, 'acknowledged');

    const ev = await waitForEvent(
      `report:${post.id}`,
      (e) => e.type === 'report.status_changed' && e.payload.to === 'acknowledged',
      'report.status_changed (govtStatus)'
    );
    assert.equal(ev.payload.field, 'govtStatus');
    assert.ok(!('govtNote' in ev.payload), 'official notes stay out of public events');

    const notif = await waitFor(
      () => prisma.notification.findFirst({
        where: { userId: users.citizen.id, type: 'govt_update' },
        orderBy: { createdAt: 'desc' }
      }),
      'govt notification row'
    );
    assert.equal(notif.message, 'Government updated status of your issue to "acknowledged"');

    const g2 = await api('POST', `/govt/posts/${post.id}/status`, tokens.gov, {
      govtStatus: 'resolved'
    });
    assert.equal(g2.status, 200);
    const rev = await waitForEvent(
      `report:${post.id}`,
      (e) => e.type === 'report.resolved' && e.payload.govtStatus === 'resolved',
      'report.resolved event'
    );
    assert.ok(rev.payload.resolvedAt, 'resolved events carry a timestamp');

    // permission unchanged: a plain citizen cannot change status
    const denied = await api('POST', `/govt/posts/${post.id}/status`, tokens.buddy, {
      govtStatus: 'rejected'
    });
    assert.equal(denied.status, 403);
  });

  test('filing a moderation report announces it to the live queue without free text', async () => {
    const r = await api('POST', '/moderation/report', tokens.buddy, {
      targetType: 'post',
      targetId: post.id,
      reasonCode: 'spam',
      reasonText: 'reporter private details about the author'
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    reportIds.push(r.body.id);

    const ev = await waitForEvent(
      'moderation:queue',
      (e) => e.type === 'moderation.report_created' && e.entityId === r.body.id,
      'moderation.report_created in queue stream'
    );
    assert.equal(ev.payload.targetType, 'post');
    assert.equal(ev.payload.targetId, post.id);
    assert.equal(ev.payload.reasonCode, 'spam');
    assert.ok(!('reasonText' in ev.payload), 'reporter free text must not be broadcast');
    assert.ok(!('reporterId' in ev.payload));

    // the free text is still stored for moderators over REST
    const stored = await prisma.report.findUnique({ where: { id: r.body.id } });
    assert.equal(stored.reasonText, 'reporter private details about the author');
  });

  test('assignment emits report.assigned to the queue and the assignee only', async () => {
    const reportId = reportIds[0];

    // a plain user is not a valid assignee
    const bad = await api('POST', `/moderation/reports/${reportId}/assign`, tokens.mod, {
      assigneeId: users.citizen.id
    });
    assert.equal(bad.status, 400);

    // only moderators may assign
    const denied = await api('POST', `/moderation/reports/${reportId}/assign`, tokens.buddy, {
      assigneeId: users.mod.id
    });
    assert.equal(denied.status, 403);

    const a = await api('POST', `/moderation/reports/${reportId}/assign`, tokens.mod, {
      assigneeId: users.mod.id
    });
    assert.equal(a.status, 200, JSON.stringify(a.body));
    assert.equal(a.body.assigneeId, users.mod.id);

    await waitForEvent(
      'moderation:queue',
      (e) => e.type === 'report.assigned' && e.entityId === reportId,
      'report.assigned in queue stream'
    );
    await waitForEvent(
      `user:${users.mod.id}`,
      (e) => e.type === 'report.assigned' && e.entityId === reportId,
      'report.assigned on assignee channel'
    );

    // the assignee's own channel gets nothing else from this flow
    const onCitizen = await eventsIn(`user:${users.citizen.id}`, 'report.assigned');
    assert.equal(onCitizen.length, 0, 'unrelated users must not receive assignments');
  });

  test('resolving a report emits action_taken + status change, never the internal note', async () => {
    const reportId = reportIds[0];

    const rv = await api('POST', `/moderation/reports/${reportId}/resolve`, tokens.mod, {
      action: 'remove_post',
      note: 'internal moderator reasoning that must not leak'
    });
    assert.equal(rv.status, 200, JSON.stringify(rv.body));
    assert.equal(rv.body.targetUpdated.status, 'removed');
    assert.equal(rv.body.report.status, 'action_taken');

    const postRow = await prisma.post.findUnique({ where: { id: post.id } });
    assert.equal(postRow.status, 'removed');

    const aev = await waitForEvent(
      'moderation:queue',
      (e) => e.type === 'moderation.action_taken' && e.payload.reportId === reportId,
      'moderation.action_taken event'
    );
    assert.equal(aev.payload.action, 'remove_post');
    assert.ok(!('reason' in aev.payload), 'internal moderation note must not be broadcast');
    assert.ok(!('note' in aev.payload));

    const sev = await waitForEvent(
      `report:${post.id}`,
      (e) => e.type === 'report.status_changed' && e.payload.to === 'removed',
      'report.status_changed (removed)'
    );
    assert.equal(sev.payload.field, 'status');
    assert.equal(sev.payload.from, 'active');
  });

  test('removing a comment emits comment.removed and hides it from REST', async () => {
    const r = await api('POST', '/moderation/report', tokens.buddy, {
      targetType: 'comment',
      targetId: commentId,
      reasonCode: 'abuse'
    });
    assert.equal(r.status, 200);
    reportIds.push(r.body.id);

    const rv = await api('POST', `/moderation/reports/${r.body.id}/resolve`, tokens.mod, {
      action: 'remove_comment',
      note: 'off topic'
    });
    assert.equal(rv.status, 200, JSON.stringify(rv.body));
    assert.equal(rv.body.targetUpdated.status, 'removed');

    const ev = await waitForEvent(
      `report:${post.id}`,
      (e) => e.type === 'comment.removed' && e.entityId === commentId,
      'comment.removed event'
    );
    assert.equal(ev.payload.postId, post.id);

    const commentRow = await prisma.comment.findUnique({ where: { id: commentId } });
    assert.equal(commentRow.status, 'removed');

    // existing REST behaviour: removed comments disappear from the listing
    const list = await api('GET', `/comments/post/${post.id}`);
    assert.equal(list.status, 200);
    assert.deepEqual(list.body, []);
  });

  test('support replies flow through the notification pipeline', async () => {
    const t = await api('POST', '/support/tickets', tokens.citizen, {
      subject: 'RT integration ticket subject',
      message: 'need help with my report'
    });
    assert.equal(t.status, 200, JSON.stringify(t.body));

    const reply = await api('POST', `/support/tickets/${t.body.id}/messages`, tokens.mod, {
      text: 'we are looking into it'
    });
    assert.equal(reply.status, 200, JSON.stringify(reply.body));

    const notif = await waitFor(
      () => prisma.notification.findFirst({
        where: { userId: users.citizen.id, type: 'support' },
        orderBy: { createdAt: 'desc' }
      }),
      'support notification row'
    );
    assert.equal(notif.message, 'Support replied to your ticket');

    const ev = await waitForEvent(
      `user:${users.citizen.id}`,
      (e) => e.type === 'notification.created' && e.payload.notificationId === notif.id,
      'notification.created for support reply'
    );
    assert.equal(ev.payload.category, 'support');
    assert.equal(ev.payload.data.ticketId, t.body.id);
  });
});

// test/integration/outbox.integration.test.js
// Real Postgres + Redis outbox flow. Skipped unless RUN_INTEGRATION=1:
//   npm run test:integration
// Dependencies are required lazily so a skipped run opens no connections.
const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const RUN = process.env.RUN_INTEGRATION === '1';
const skip = RUN ? false : 'set RUN_INTEGRATION=1 (requires local Postgres + Redis)';

// Close every connection the tests opened, otherwise the test child process
// never exits and `node --test` hangs.
after(async () => {
  // First: remove the outbox rows and Redis streams this suite created.
  // Scopes are uuid-unique per run (see uniq()), so this can never touch
  // another test file's data — including files running in parallel.
  try {
    require('dotenv').config({ quiet: true });
    const prisma = require('../../src/config/prisma');
    const { redis } = require('../../src/lib/redis');
    const scopes = [...usedScopes];
    if (scopes.length) {
      await prisma.outboxEvent.deleteMany({ where: { scope: { in: scopes } } });
      for (const scope of scopes) {
        await redis.del(`evts:${scope}`).catch(() => {});
      }
    }
  } catch { /* ignore */ }

  try {
    const { quit } = require('../../src/lib/redis');
    await quit();
  } catch { /* ignore */ }
  try {
    const { client } = require('../../src/lib/mqtt');
    client.end(true);
  } catch { /* ignore */ }
  try {
    const prisma = require('../../src/config/prisma');
    await prisma.$disconnect();
  } catch { /* ignore */ }
});

// Every scope this file creates (uuid-unique per run) — tracked for cleanup.
const usedScopes = new Set();

const uniq = (p) => {
  const scope = `${p}:${crypto.randomUUID()}`;
  usedScopes.add(scope); // so after() can delete exactly what we created
  return scope;
};

async function deps() {
  // The app entry points call dotenv.config(); test processes must too or
  // Prisma falls back to a non-existent default database.
  require('dotenv').config({ quiet: true });
  return {
    prisma: require('../../src/config/prisma'),
    bus: require('../../src/lib/events/bus'),
    outbox: require('../../src/lib/events/outbox'),
    worker: require('../../src/workers/outbox.worker'),
    envelope: require('../../src/lib/events/envelope'),
    scopes: require('../../src/lib/events/scopes'),
    redis: require('../../src/lib/redis').redis
  };
}

/** Enqueue one event in its own transaction and return the envelope. */
async function enqueueOne(d, scope, type = 'report.created', payload = {}) {
  return d.prisma.$transaction((tx) =>
    d.outbox.enqueue(tx, {
      type,
      actorId: null,
      entityType: 'post',
      entityId: crypto.randomUUID(),
      scopes: [scope],
      payload: { postId: crypto.randomUUID(), category: 'garbage', ...payload }
    })
  );
}

describe('outbox + bus (integration)', { skip }, () => {
  test('commits with the mutation and publishes exactly once', async () => {
    const d = await deps();
    const scope = uniq('district');
    const env = await enqueueOne(d, scope);

    const first = await d.worker.runOnce();
    assert.ok(first.published >= 1, `expected a published row, got ${JSON.stringify(first)}`);

    const row = await d.prisma.outboxEvent.findUnique({ where: { id: env.eventId } });
    assert.equal(row.status, 'published');
    assert.ok(row.publishedAt);
    assert.equal(row.lastError, null);

    // live + replayable
    const tail = await d.bus.streamTail(scope);
    assert.ok(tail, 'stream should contain the event');
    const { events } = await d.bus.readScopeEvents(scope, null);
    assert.equal(events.length, 1);
    assert.equal(events[0].eventId, env.eventId);

    // already published -> never picked up again
    await d.worker.runOnce();
    const still = await d.prisma.outboxEvent.findUnique({ where: { id: env.eventId } });
    assert.equal(still.status, 'published');
  });

  test('preserves insertion order within a scope', async () => {
    const d = await deps();
    const scope = uniq('district');
    const ids = [];
    for (let i = 0; i < 3; i++) {
      const env = await enqueueOne(d, scope);
      ids.push(env.eventId);
    }

    await d.worker.runOnce();
    const all = await d.bus.readScopeEvents(scope, '0-0', 10);
    const ordered = all.events.map((e) => e.eventId);
    for (const id of ids) assert.ok(ordered.includes(id), `missing ${id}`);
    assert.equal(all.events.length, 3);
    // the three were enqueued in sequence, so they must replay in that order
    const positions = ids.map((id) => ordered.indexOf(id));
    assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
  });

  test('concurrent claimBatch never double-claims a row (multi-instance)', async () => {
    const d = await deps();
    const scope = uniq('district');
    const created = [];
    for (let i = 0; i < 30; i++) created.push((await enqueueOne(d, scope)).eventId);

    const [a, b] = await Promise.all([d.worker.claimBatch(100), d.worker.claimBatch(100)]);
    const idsA = a.map((r) => r.id);
    const idsB = b.map((r) => r.id);

    const overlap = idsA.filter((id) => idsB.includes(id));
    assert.deepEqual(overlap, [], 'the same row was claimed by two workers');

    const claimed = new Set([...idsA, ...idsB]);
    for (const id of created) {
      assert.ok(claimed.has(id), 'every enqueued row must be claimed by someone');
    }

    await d.prisma.outboxEvent.deleteMany({ where: { id: { in: created } } });
  });

  test('failed publish is retried with backoff and records lastError', async () => {
    const d = await deps();
    const row = await d.prisma.outboxEvent.create({
      data: {
        type: 'report.created',
        version: 1,
        occurredAt: new Date(),
        actorId: null,
        entityType: 'post',
        entityId: crypto.randomUUID(),
        scope: 'not-a-valid-scope',
        scopes: ['not-a-valid-scope'],
        payload: { postId: 'x' },
        status: 'pending',
        attempts: 0,
        nextAttemptAt: new Date()
      }
    });

    await d.worker.runOnce();

    const after = await d.prisma.outboxEvent.findUnique({ where: { id: row.id } });
    assert.equal(after.status, 'pending', 'should go back to pending for retry');
    assert.equal(after.attempts, 1);
    assert.ok(after.lastError, 'lastError must be recorded');
    assert.ok(after.nextAttemptAt > new Date(), 'backoff must push nextAttemptAt into the future');

    await d.prisma.outboxEvent.delete({ where: { id: row.id } });
  });

  test('row is marked failed once the attempt budget is exhausted', async () => {
    const d = await deps();
    const row = await d.prisma.outboxEvent.create({
      data: {
        type: 'report.created',
        version: 1,
        occurredAt: new Date(),
        entityType: 'post',
        entityId: crypto.randomUUID(),
        scope: 'not-a-valid-scope',
        scopes: ['not-a-valid-scope'],
        payload: { postId: 'x' },
        status: 'pending',
        attempts: d.worker.MAX_ATTEMPTS - 1,
        nextAttemptAt: new Date(Date.now() - 1000)
      }
    });

    await d.worker.runOnce();

    const after = await d.prisma.outboxEvent.findUnique({ where: { id: row.id } });
    assert.equal(after.status, 'failed');
    assert.equal(after.attempts, d.worker.MAX_ATTEMPTS);

    await d.prisma.outboxEvent.delete({ where: { id: row.id } });
  });

  test('stale in-flight rows are recovered after a worker crash', async () => {
    const d = await deps();
    const row = await d.prisma.outboxEvent.create({
      data: {
        type: 'report.created',
        version: 1,
        occurredAt: new Date(),
        entityType: 'post',
        entityId: crypto.randomUUID(),
        scope: uniq('district'),
        scopes: [uniq('district')],
        payload: { postId: 'x' },
        status: 'processing',
        attempts: 1,
        nextAttemptAt: new Date(Date.now() - 5 * 60 * 1000)
      }
    });

    await d.worker.recoverStale();
    const after = await d.prisma.outboxEvent.findUnique({ where: { id: row.id } });
    assert.equal(after.status, 'pending');

    await d.prisma.outboxEvent.delete({ where: { id: row.id } });
  });

  test('events are not lost during a Redis outage and publish on recovery', async () => {
    const d = await deps();
    const scope = uniq('district');
    const env = await enqueueOne(d, scope);

    d.redis.disconnect(); // commands now fail immediately
    try {
      await d.worker.runOnce();
      const during = await d.prisma.outboxEvent.findUnique({ where: { id: env.eventId } });
      assert.equal(during.status, 'pending', 'row must survive the outage');
      assert.ok(during.lastError, 'failure must be recorded');
      assert.equal(during.attempts, 1);
    } finally {
      await d.redis.connect();
    }

    // let the backoff expire, then it should publish normally
    await d.prisma.outboxEvent.update({
      where: { id: env.eventId },
      data: { nextAttemptAt: new Date(Date.now() - 1000) }
    });
    await d.worker.runOnce();

    const after = await d.prisma.outboxEvent.findUnique({ where: { id: env.eventId } });
    assert.equal(after.status, 'published');
    const { events } = await d.bus.readScopeEvents(scope, null);
    assert.equal(events[0].eventId, env.eventId);
  });

  test('readScopeEvents paginates with hasMore', async () => {
    const d = await deps();
    const scope = uniq('report');
    for (let i = 0; i < 25; i++) {
      await d.bus.publishToScope(scope, d.envelope.createEvent({
        type: 'report.voted',
        entityType: 'post',
        entityId: 'p1',
        scope,
        payload: { postId: 'p1', score: i }
      }));
    }

    const page1 = await d.bus.readScopeEvents(scope, '0-0', 10);
    assert.equal(page1.events.length, 10);
    assert.equal(page1.hasMore, true);
    assert.equal(page1.expired, false);

    const page2 = await d.bus.readScopeEvents(scope, page1.lastEventId, 10);
    assert.equal(page2.events.length, 10);
    assert.equal(page2.hasMore, true);

    const page3 = await d.bus.readScopeEvents(scope, page2.lastEventId, 10);
    assert.equal(page3.events.length, 5);
    assert.equal(page3.hasMore, false);

    // no duplicates across pages
    const all = [...page1.events, ...page2.events, ...page3.events].map((e) => e.eventId);
    assert.equal(new Set(all).size, 25);
  });

  test('an expired cursor is reported so the client re-snapshots', async () => {
    const d = await deps();
    const scope = uniq('report');
    await d.bus.publishToScope(scope, d.envelope.createEvent({
      type: 'report.created',
      entityType: 'post',
      entityId: 'p1',
      scope,
      payload: { postId: 'p1' }
    }));

    const res = await d.bus.readScopeEvents(scope, '1000-0', 10);
    assert.equal(res.expired, true);
    assert.equal(res.events.length, 0);
    assert.equal(res.hasMore, false);
  });

  test('event envelope survives the round trip through Redis', async () => {
    const d = await deps();
    const scope = uniq('user');
    const env = d.envelope.createEvent({
      type: 'notification.created',
      actorId: 'user-1',
      entityType: 'notification',
      entityId: 'n1',
      scope,
      payload: { notificationId: 'n1', category: 'comment', title: 'hi', body: 'there' }
    });

    await d.bus.publishToScope(scope, env);
    const { events } = await d.bus.readScopeEvents(scope, null);
    assert.equal(events.length, 1);
    assert.deepEqual(
      d.envelope.validateEvent(events[0]),
      { ok: true, errors: [] }
    );
    assert.equal(events[0].eventId, env.eventId);
    assert.equal(events[0].payload.title, 'hi');
  });
});

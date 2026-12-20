'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createNotificationOutboxWorker } = require('../src/workers/notificationOutboxWorker');

function makeContext({ attempts = 1, pushError = null, notification = { id: 'n-1', userId: 'u-1' } } = {}) {
  const calls = { claim: 0, delivered: [], failed: [], pushed: [] };
  const job = { id: 'o-1', notificationId: 'n-1', attempts };
  const prisma = {
    $queryRaw: async () => { calls.claim += 1; return [job]; },
    notification: { findUnique: async () => notification },
    notificationOutbox: {
      updateMany: async ({ where, data }) => {
        if (data.status === 'delivered') calls.delivered.push({ where, data });
        else calls.failed.push({ where, data });
        return { count: 1 };
      },
    },
  };
  const worker = createNotificationOutboxWorker({
    prismaClient: prisma,
    pushNotification: async (row) => {
      calls.pushed.push(row);
      if (pushError) throw pushError;
      return true;
    },
    workerId: 'test-worker',
    now: () => 100000,
    batchSize: 5,
    maxAttempts: 3,
  });
  return { worker, calls };
}

test('outbox worker claims jobs and marks successful notification delivery', async () => {
  const ctx = makeContext();
  const count = await ctx.worker.drain();
  assert.equal(count, 1);
  assert.equal(ctx.calls.claim, 1);
  assert.equal(ctx.calls.pushed.length, 1);
  assert.equal(ctx.calls.delivered.length, 1);
  assert.equal(ctx.calls.delivered[0].data.status, 'delivered');
  assert.equal(ctx.calls.failed.length, 0);
});

test('outbox worker schedules bounded exponential retry after a transport failure', async () => {
  const ctx = makeContext({ pushError: new Error('redis temporarily unavailable') });
  await ctx.worker.drain();
  assert.equal(ctx.calls.failed.length, 1);
  assert.equal(ctx.calls.failed[0].data.status, 'pending');
  assert.equal(ctx.calls.failed[0].data.availableAt.getTime(), 101000);
  assert.equal(ctx.calls.failed[0].data.lastError, 'redis temporarily unavailable');
});

test('outbox worker dead-letters jobs after the configured attempt budget', async () => {
  const ctx = makeContext({ attempts: 3, pushError: new Error('provider unavailable') });
  await ctx.worker.drain();
  assert.equal(ctx.calls.failed[0].data.status, 'dead');
  assert.equal(ctx.calls.failed[0].data.deadAt.getTime(), 100000);
});

test('outbox worker treats a missing notification as a failed job, not a silent success', async () => {
  const ctx = makeContext({ notification: null });
  await ctx.worker.drain();
  assert.equal(ctx.calls.pushed.length, 0);
  assert.equal(ctx.calls.failed.length, 1);
  assert.match(ctx.calls.failed[0].data.lastError, /no longer exists/);
});

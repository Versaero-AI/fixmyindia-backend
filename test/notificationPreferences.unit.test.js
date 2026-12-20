'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');

function loadService({ mutedIds = [], blockedRows = [], sockets = ['socket-1'] } = {}) {
  const calls = { creates: 0, outbox: 0, publishes: 0, pushes: 0, socketLookups: 0 };
  const now = new Date();
  const row = {
    id: 'notification-1',
    userId: 'recipient',
    type: 'dm',
    message: 'New message',
    data: { title: 'New message', body: 'New message' },
    createdAt: now,
  };
  const fakePrisma = {
    block: { findMany: async () => blockedRows },
    conversationMute: { findMany: async () => mutedIds.map((userId) => ({ userId })) },
    $transaction: async (callback) => callback({
      notification: {
        createManyAndReturn: async ({ data }) => {
          calls.creates += 1;
          return data.map((item, index) => ({ ...row, id: `notification-${index + 1}`, userId: item.userId }));
        },
      },
      notificationOutbox: {
        createMany: async ({ data }) => { calls.outbox += data.length; },
      },
    }),
    message: { findUnique: async () => ({ id: 'message-1' }) },
    messageDelivery: { createMany: async () => {} },
  };
  const fakeRedis = {
    smembers: async () => { calls.socketLookups += 1; return sockets; },
  };
  const fakeMetrics = {
    inc: () => {},
    bounded: (value) => value,
  };
  const modules = {
    '../../config/prisma': fakePrisma,
    '../../lib/redis': { redis: fakeRedis, publishUserEvent: async () => { calls.publishes += 1; } },
    '../../lib/mqtt': { publishUserPush: async () => { calls.pushes += 1; } },
    '../../lib/fcmPush': { sendUserPush: async () => ({ disabled: true, sent: 0, failed: 0 }) },
    '../../lib/logger': { error: () => {}, warn: () => {}, info: () => {} },
    '../../lib/metrics': fakeMetrics,
  };
  const servicePath = require.resolve('../src/modules/notifications/service');
  const serviceRequire = createRequire(servicePath);
  const dependencies = Object.entries(modules).map(([request, exports]) => {
    const resolved = serviceRequire.resolve(request);
    require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
    return resolved;
  });
  delete require.cache[servicePath];
  const service = require(servicePath);
  return {
    service,
    calls,
    cleanup() {
      delete require.cache[servicePath];
      for (const resolved of dependencies) delete require.cache[resolved];
    },
  };
}

test('an active conversation mute prevents notification rows, Redis events and push', async () => {
  const ctx = loadService({ mutedIds: ['recipient'] });
  try {
    const result = await ctx.service.createAndPushNotifications({
      type: 'dm',
      actorId: 'sender',
      recipients: ['recipient'],
      conversationId: 'conversation-1',
      messageId: 'message-1',
    });
    assert.deepEqual(result, { created: 0 });
    assert.equal(ctx.calls.creates, 0);
    assert.equal(ctx.calls.publishes, 0);
    assert.equal(ctx.calls.pushes, 0);
    assert.equal(ctx.calls.socketLookups, 0);
  } finally {
    ctx.cleanup();
  }
});

test('skipIfMuted=false bypasses a mute for explicitly requested notifications', async () => {
  const ctx = loadService({ mutedIds: ['recipient'] });
  try {
    const result = await ctx.service.createAndPushNotifications({
      type: 'dm',
      actorId: 'sender',
      recipients: ['recipient'],
      conversationId: 'conversation-1',
      skipIfMuted: false,
    });
    assert.equal(result.created, 1);
    assert.equal(ctx.calls.creates, 1);
    assert.equal(ctx.calls.outbox, 1, 'the notification has a durable outbox job');
    assert.equal(ctx.calls.publishes, 0, 'transport work is handled asynchronously by the outbox worker');
    assert.equal(ctx.calls.socketLookups, 0);
  } finally {
    ctx.cleanup();
  }
});

test('duplicate recipient IDs create only one notification and outbox job per user', async () => {
  const ctx = loadService();
  try {
    const result = await ctx.service.createAndPushNotifications({
      type: 'mention',
      actorId: 'sender',
      recipients: ['recipient', 'recipient', 'another-recipient', 'recipient'],
    });
    assert.equal(result.created, 2);
    assert.equal(ctx.calls.creates, 1);
    assert.equal(ctx.calls.outbox, 2);
  } finally {
    ctx.cleanup();
  }
});

test('a blocked recipient is filtered before notification creation', async () => {
  const ctx = loadService({
    blockedRows: [{ blockerId: 'recipient', blockedId: 'sender' }],
  });
  try {
    const result = await ctx.service.createAndPushNotifications({
      type: 'dm',
      actorId: 'sender',
      recipients: ['recipient'],
      conversationId: 'conversation-1',
    });
    assert.deepEqual(result, { created: 0 });
    assert.equal(ctx.calls.creates, 0);
    assert.equal(ctx.calls.publishes, 0);
  } finally {
    ctx.cleanup();
  }
});

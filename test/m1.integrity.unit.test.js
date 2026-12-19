// test/m1.integrity.unit.test.js — Phase 2 M1 (Traceability & Correctness)
//
// DB-01: non-atomic multi-step writes are now single transactions, and
//        notification side effects are isolated from the response — a
//        simulated mid-sequence failure never turns a committed write into
//        a 500 and never leaves a half-written exchange behind.
// DB-03: findOrCreateUserByPhone survives the concurrent first-login race
//        (P2002 → re-fetch the winner) instead of 500ing.
// DB-07: username conflict under concurrency → 409, never 500.
// API-01: vote on a missing post → 404, never a FK-violation 500.
// API-05: unknown ids on admin/support mutations → 404, never 500.
// OBS-03: no `console.*` call site remains anywhere under src/.
//
// Infrastructure (Prisma, Redis, MQTT, notification fan-out) is replaced in
// require.cache BEFORE the route modules load, so these tests are pure,
// deterministic and need no services (they run under `npm run test:unit`).
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { routeHandler, mockReq, mockRes, stubModule, noopProxy } = require('./helpers/routeHandler');

// ---------------------------------------------------------------------------
// Stubs installed before any module under test is required
// ---------------------------------------------------------------------------

// Mutable fake Prisma: each test assigns the model methods it needs.
async function defaultTransaction(ops) {
  fakePrisma.__txCalls.push(ops);
  // Support both Prisma's batch and interactive transaction forms.
  if (typeof ops === 'function') return ops(fakePrisma);
  return ops.map((op) => (op && op.__result !== undefined ? op.__result : op));
}

const fakePrisma = {
  __txCalls: [],
  $transaction: defaultTransaction,
  reset() {
    this.__txCalls = [];
    this.$transaction = defaultTransaction;
    for (const k of Object.keys(this)) {
      if (k === 'reset' || k.startsWith('__') || k.startsWith('$')) continue;
      delete this[k];
    }
  }
};

// Notification fan-out stub (comment route) — records calls, can be told to
// fail. NOTE: arrow functions + closure state on purpose — the route
// DESTRUCTURES the function off the module, so `this` would be undefined.
const notifStub = {
  calls: [],
  shouldThrow: false,
  reset() {
    this.calls = [];
    this.shouldThrow = false;
  }
};
notifStub.createAndPushNotifications = async (args) => {
  notifStub.calls.push(args);
  if (notifStub.shouldThrow) throw new Error('simulated notification failure');
  return { ok: true };
};

// Chat push stub — records calls, can be told to fail.
const chatNotifyStub = {
  calls: [],
  shouldThrow: false,
  reset() {
    this.calls = [];
    this.shouldThrow = false;
  }
};
chatNotifyStub.notifyRecipients = async (recipients, message) => {
  chatNotifyStub.calls.push({ recipients, message });
  if (chatNotifyStub.shouldThrow) throw new Error('simulated push failure');
  return { ok: true };
};

let routesLoaded = false;
function loadRoutes() {
  if (routesLoaded) return;
  stubModule(require.resolve('../src/config/prisma'), fakePrisma);
  stubModule(require.resolve('../src/lib/redis.js'), noopProxy());
  stubModule(require.resolve('../src/lib/mqtt.js'), noopProxy());
  stubModule(require.resolve('../src/modules/notifications/service'), notifStub);
  stubModule(require.resolve('../src/modules/chat/notify'), chatNotifyStub);
  routesLoaded = true;
}

// MUST run before the route modules below are required (top-level requires
// execute at file load, before any test or hook runs).
loadRoutes();

const commentRoutes = require('../src/modules/comments/comment.routes');
const chatRoutes = require('../src/modules/chat/chat.routes');
const supportRoutes = require('../src/modules/support/support.routes');
const userRoutes = require('../src/modules/users/user.routes');
const voteRoutes = require('../src/modules/votes/vote.routes');
const adminRoutes = require('../src/modules/admin/admin.routes');

const prismaErr = (code, msg = `prisma ${code}`) => Object.assign(new Error(msg), { code });

// ===========================================================================
// DB-01 — atomicity + side-effect isolation
// ===========================================================================
describe('DB-01: multi-step writes are atomic; side effects never fail the response', () => {
  test('comment create: a failing notification fan-out still returns the COMMITTED comment (200)', async () => {
    fakePrisma.reset();
    notifStub.reset();

    const created = { id: 'c-1', postId: 'p-1', userId: 'commenter', text: 'hello there' };
    fakePrisma.post = {
      findUnique: async () => ({ id: 'p-1', userId: 'owner', description: 'issue' })
    };
    fakePrisma.comment = { create: async () => created };
    fakePrisma.user = { findUnique: async () => ({ displayName: 'Rita', username: 'rita' }) };
    notifStub.shouldThrow = true; // simulated mid-sequence failure

    const handler = routeHandler(commentRoutes, 'post', '/:postId');
    const res = mockRes();
    await handler(
      mockReq({ method: 'POST', params: { postId: 'p-1' }, body: { text: 'hello there' }, user: { id: 'commenter' } }),
      res
    );

    assert.equal(res.statusCode, 200, 'committed comment must not become a 500');
    assert.equal(res.body.id, 'c-1', 'the committed comment is the response');
    assert.ok(notifStub.calls.length >= 1, 'notification was ATTEMPTED (side effect is best-effort)');
  });

  test('comment create: the notification fan-out actually runs on the happy path', async () => {
    fakePrisma.reset();
    notifStub.reset();

    const created = { id: 'c-2', postId: 'p-1', userId: 'commenter', text: 'fine text' };
    fakePrisma.post = {
      findUnique: async () => ({ id: 'p-1', userId: 'owner', description: 'issue' })
    };
    fakePrisma.comment = { create: async () => created };
    fakePrisma.user = { findUnique: async () => ({ displayName: 'Rita', username: 'rita' }) };

    const handler = routeHandler(commentRoutes, 'post', '/:postId');
    const res = mockRes();
    await handler(
      mockReq({ method: 'POST', params: { postId: 'p-1' }, body: { text: 'fine text' }, user: { id: 'commenter' } }),
      res
    );

    assert.equal(res.statusCode, 200);
    assert.equal(notifStub.calls.length, 1, 'exactly one fan-out for the post owner');
    assert.equal(notifStub.calls[0].type, 'comment');
    assert.deepEqual(notifStub.calls[0].recipients, ['owner']);
  });

  test('chat message: create + conversation update run inside ONE $transaction', async () => {
    fakePrisma.reset();
    chatNotifyStub.reset();

    const message = { id: 'm-1', conversationId: 'conv-1', senderId: 'me', ciphertext: 'enc' };
    fakePrisma.conversationParticipant = {
      findMany: async () => [{ userId: 'me' }, { userId: 'other' }]
    };
    fakePrisma.block = { findFirst: async () => null };
    fakePrisma.message = { create: (args) => ({ __op: 'message.create', args, __result: message }) };
    fakePrisma.conversation = { update: (args) => ({ __op: 'conversation.update', args, __result: { id: 'conv-1' } }) };

    const handler = routeHandler(chatRoutes, 'post', '/conversations/:id/messages');
    const res = mockRes();
    await handler(
      mockReq({
        method: 'POST',
        params: { id: 'conv-1' },
        body: { type: 'text', ciphertext: 'enc' },
        user: { id: 'me' }
      }),
      res
    );

    assert.equal(fakePrisma.__txCalls.length, 1, 'exactly one transaction');
    const ops = fakePrisma.__txCalls[0];
    assert.equal(ops.length, 2, 'message create AND conversation update are both in the tx');
    assert.equal(ops[0].__op, 'message.create');
    assert.equal(ops[1].__op, 'conversation.update');
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.id, 'm-1');
    assert.equal(chatNotifyStub.calls.length, 1, 'push fired once, post-commit');
  });

  test('chat message: a failing transaction returns 500 and NO push happens (nothing half-done)', async () => {
    fakePrisma.reset();
    chatNotifyStub.reset();

    fakePrisma.conversationParticipant = {
      findMany: async () => [{ userId: 'me' }, { userId: 'other' }]
    };
    fakePrisma.block = { findFirst: async () => null };
    fakePrisma.message = { create: (args) => ({ __op: 'message.create', args }) };
    fakePrisma.conversation = { update: (args) => ({ __op: 'conversation.update', args }) };
    fakePrisma.$transaction = async () => {
      throw prismaErr('P2025', 'conversation vanished mid-tx');
    };

    const handler = routeHandler(chatRoutes, 'post', '/conversations/:id/messages');
    const res = mockRes();
    await handler(
      mockReq({
        method: 'POST',
        params: { id: 'conv-1' },
        body: { type: 'text', ciphertext: 'enc' },
        user: { id: 'me' }
      }),
      res
    );

    assert.equal(res.statusCode, 500, 'an uncommitted transaction is honestly reported');
    assert.equal(chatNotifyStub.calls.length, 0, 'no push for a rolled-back message');
  });

  test('support assign: ticket update + notification are ONE transaction', async () => {
    fakePrisma.reset();
    const ticket = { id: 't-1', userId: 'u-1', assignedToId: 'staff-1', status: 'in_progress' };
    fakePrisma.supportTicket = {
      findUnique: async () => ({ userId: 'u-1', assignedToId: null, status: 'open' }),
      update: (args) => ({ __op: 'ticket.update', args, __result: ticket })
    };
    fakePrisma.notification = {
      create: (args) => ({ __op: 'notification.create', args, __result: { id: 'n-1' } })
    };
    fakePrisma.moderationAction = {
      create: (args) => ({ __op: 'audit.create', args, __result: { id: 'a-1' } })
    };

    const handler = routeHandler(supportRoutes, 'post', '/tickets/:id/assign');
    const res = mockRes();
    await handler(
      mockReq({ method: 'POST', params: { id: 't-1' }, body: {}, user: { id: 'staff-1', role: 'support' } }),
      res
    );

    assert.equal(fakePrisma.__txCalls.length, 1);
    const ops = fakePrisma.__txCalls[0];
    assert.equal(ops.length, 3, 'assign + notify + audit commit together');
    assert.equal(ops[0].__op, 'ticket.update');
    assert.equal(ops[1].__op, 'notification.create');
    assert.equal(ops[2].__op, 'audit.create');
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.id, 't-1');
  });

  test('support assign: unknown ticket id → 404 (pre-check), never a 500', async () => {
    fakePrisma.reset();
    fakePrisma.supportTicket = { findUnique: async () => null };

    const handler = routeHandler(supportRoutes, 'post', '/tickets/:id/assign');
    const res = mockRes();
    await handler(
      mockReq({ method: 'POST', params: { id: 'no-such-ticket' }, body: {}, user: { id: 'staff-1', role: 'support' } }),
      res
    );

    assert.equal(res.statusCode, 404);
    assert.equal(res.body.error, 'Ticket not found');
    assert.equal(fakePrisma.__txCalls.length, 0, 'no write attempted');
  });

  test('support assign: concurrent delete (P2025 from update) → 404, never 500', async () => {
    fakePrisma.reset();
    fakePrisma.supportTicket = {
      findUnique: async () => ({ userId: 'u-1', assignedToId: null, status: 'open' }),
      update: () => {
        throw prismaErr('P2025');
      }
    };
    fakePrisma.notification = { create: () => ({ __op: 'notification.create' }) };

    const handler = routeHandler(supportRoutes, 'post', '/tickets/:id/assign');
    const res = mockRes();
    await handler(
      mockReq({ method: 'POST', params: { id: 't-1' }, body: {}, user: { id: 'staff-1', role: 'support' } }),
      res
    );

    assert.equal(res.statusCode, 404);
    assert.equal(res.body.error, 'Ticket not found');
  });

  test('support status: change + notification are ONE transaction (conditional notify)', async () => {
    fakePrisma.reset();
    const ticket = { id: 't-1', userId: 'u-1', status: 'resolved' };
    fakePrisma.supportTicket = {
      findUnique: async () => ({ userId: 'u-1', status: 'open' }),
      update: (args) => ({ __op: 'ticket.update', args, __result: ticket })
    };
    fakePrisma.notification = {
      create: (args) => ({ __op: 'notification.create', args, __result: { id: 'n-1' } })
    };
    fakePrisma.moderationAction = {
      create: (args) => ({ __op: 'audit.create', args, __result: { id: 'a-2' } })
    };

    const handler = routeHandler(supportRoutes, 'post', '/tickets/:id/status');
    const res = mockRes();
    await handler(
      mockReq({ method: 'POST', params: { id: 't-1' }, body: { status: 'resolved' }, user: { id: 'staff-1', role: 'support' } }),
      res
    );

    assert.equal(fakePrisma.__txCalls.length, 1);
    assert.equal(fakePrisma.__txCalls[0].length, 3, 'status change + notification + audit commit together');
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.status, 'resolved');
  });

  test('support status: a non-notifiable status still commits (single-op tx)', async () => {
    fakePrisma.reset();
    const ticket = { id: 't-1', userId: 'u-1', status: 'open' };
    fakePrisma.supportTicket = {
      findUnique: async () => ({ userId: 'u-1', status: 'open' }),
      update: (args) => ({ __op: 'ticket.update', args, __result: ticket })
    };
    fakePrisma.notification = {
      create: (args) => ({ __op: 'notification.create', args, __result: { id: 'n-1' } })
    };

    const handler = routeHandler(supportRoutes, 'post', '/tickets/:id/status');
    const res = mockRes();
    await handler(
      mockReq({ method: 'POST', params: { id: 't-1' }, body: { status: 'open' }, user: { id: 'staff-1', role: 'support' } }),
      res
    );

    assert.equal(fakePrisma.__txCalls.length, 1);
    assert.equal(fakePrisma.__txCalls[0].length, 1, 'no notification for a routine status');
    assert.equal(res.statusCode, 200);
  });

  test('user keys: deactivation + insert are ONE transaction (with deviceId)', async () => {
    fakePrisma.reset();
    const key = { id: 'k-1', userId: 'u-1', deviceId: 'd-1', isActive: true };
    fakePrisma.userKey = {
      updateMany: (args) => ({ __op: 'key.deactivate', args, __result: { count: 1 } }),
      create: (args) => ({ __op: 'key.create', args, __result: key })
    };

    const handler = routeHandler(userRoutes, 'post', '/keys');
    const res = mockRes();
    await handler(
      mockReq({
        method: 'POST',
        body: { publicKey: 'pk', algorithm: 'x25519', deviceId: 'd-1' },
        user: { id: 'u-1' }
      }),
      res
    );

    assert.equal(fakePrisma.__txCalls.length, 1);
    const ops = fakePrisma.__txCalls[0];
    assert.equal(ops.length, 2, 'deactivate old + create new commit together');
    assert.equal(ops[0].__op, 'key.deactivate');
    assert.equal(ops[1].__op, 'key.create');
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.id, 'k-1');
  });

  test('user keys: without deviceId only the insert runs (single-op tx)', async () => {
    fakePrisma.reset();
    const key = { id: 'k-2', userId: 'u-1', deviceId: null, isActive: true };
    fakePrisma.userKey = {
      updateMany: (args) => ({ __op: 'key.deactivate', args, __result: { count: 0 } }),
      create: (args) => ({ __op: 'key.create', args, __result: key })
    };

    const handler = routeHandler(userRoutes, 'post', '/keys');
    const res = mockRes();
    await handler(
      mockReq({ method: 'POST', body: { publicKey: 'pk', algorithm: 'x25519' }, user: { id: 'u-1' } }),
      res
    );

    assert.equal(fakePrisma.__txCalls.length, 1);
    assert.equal(fakePrisma.__txCalls[0].length, 1, 'no deactivation op without a deviceId');
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.id, 'k-2');
  });
});

// ===========================================================================
// DB-03 — verify-otp user creation race
// ===========================================================================
describe('DB-03: findOrCreateUserByPhone is race-safe', () => {
  const { findOrCreateUserByPhone } = require('../src/modules/auth/auth.routes');

  test('returns an existing row without attempting a create', async () => {
    const existing = { id: 'u-1', phone: '919876543210' };
    let createCalled = false;
    const client = {
      user: {
        findFirst: async () => existing,
        create: async () => {
          createCalled = true;
          throw new Error('must not create');
        }
      }
    };

    const user = await findOrCreateUserByPhone('919876543210', '9876543210', client);
    assert.equal(user, existing);
    assert.equal(createCalled, false);
  });

  test('creates when nothing exists', async () => {
    const created = { id: 'u-2', phone: '919876543211' };
    let finds = 0;
    const client = {
      user: {
        findFirst: async () => {
          finds += 1;
          return null;
        },
        create: async () => created
      }
    };

    const user = await findOrCreateUserByPhone('919876543211', '9876543211', client);
    assert.equal(user, created);
    assert.equal(finds, 1, 'single find before the create');
  });

  test('RACE: concurrent first login — the P2002 loser re-fetches the winner (no 500)', async () => {
    const winner = { id: 'u-winner', phone: '919876543212' };
    let finds = 0;
    const client = {
      user: {
        // find #1 misses (the other request is about to win the create),
        // find #2 (the P2002 recovery re-fetch) returns the winner's row.
        findFirst: async () => {
          finds += 1;
          return finds === 1 ? null : winner;
        },
        create: async () => {
          throw prismaErr('P2002', 'Unique constraint failed on phone');
        }
      }
    };

    const user = await findOrCreateUserByPhone('919876543212', '9876543212', client);
    assert.equal(user, winner, 'loser of the race gets the winner row');
    assert.equal(finds, 2, 're-fetch happened exactly once after the collision');
  });

  test('P2002 with a still-missing row (impossible state) rethrows instead of looping', async () => {
    const client = {
      user: {
        findFirst: async () => null,
        create: async () => {
          throw prismaErr('P2002');
        }
      }
    };
    await assert.rejects(
      () => findOrCreateUserByPhone('919876543213', '9876543213', client),
      (err) => err.code === 'P2002'
    );
  });

  test('non-race errors propagate (never swallowed)', async () => {
    const client = {
      user: {
        findFirst: async () => null,
        create: async () => {
          throw prismaErr('P2001', 'connection lost');
        }
      }
    };
    await assert.rejects(() => findOrCreateUserByPhone('919876543214', null, client));
  });
});

// ===========================================================================
// DB-07 / API-01 / API-05 — documented status codes
// ===========================================================================
describe('documented status codes under simulated failure', () => {
  test('DB-07: username race (P2002 on update) → 409 Username already taken', async () => {
    fakePrisma.reset();
    fakePrisma.user = {
      findUnique: async () => null, // pre-check passes for both racers
      update: async () => {
        throw prismaErr('P2002', 'Unique constraint failed on username');
      }
    };

    const handler = routeHandler(userRoutes, 'patch', '/me');
    const res = mockRes();
    await handler(
      mockReq({ method: 'PATCH', body: { username: 'taken_name' }, user: { id: 'u-1' } }),
      res
    );

    assert.equal(res.statusCode, 409);
    assert.equal(res.body.error, 'Username already taken');
  });

  test('DB-07: a non-conflict update failure stays a 500 (no over-mapping)', async () => {
    fakePrisma.reset();
    fakePrisma.user = {
      findUnique: async () => null,
      update: async () => {
        throw prismaErr('P2001', 'connection lost');
      }
    };

    const handler = routeHandler(userRoutes, 'patch', '/me');
    const res = mockRes();
    await handler(
      mockReq({ method: 'PATCH', body: { username: 'fresh_name' }, user: { id: 'u-1' } }),
      res
    );

    assert.equal(res.statusCode, 500);
  });

  test('API-01: vote on a missing post → 404 and the upsert is never attempted', async () => {
    fakePrisma.reset();
    let upsertCalled = false;
    fakePrisma.post = { findUnique: async () => null };
    fakePrisma.postVote = {
      upsert: async () => {
        upsertCalled = true;
        throw prismaErr('P2003');
      },
      aggregate: async () => ({ _sum: { voteType: 0 } })
    };

    const handler = routeHandler(voteRoutes, 'post', '/:postId');
    const res = mockRes();
    await handler(
      mockReq({ method: 'POST', params: { postId: '00000000-0000-4000-8000-000000000000' }, body: { vote: 1 }, user: { id: 'u-1' } }),
      res
    );

    assert.equal(res.statusCode, 404);
    assert.equal(res.body.error, 'Post not found');
    assert.equal(upsertCalled, false, 'existence is checked BEFORE the write');
  });

  test('API-01: vote on an existing post keeps the documented {postId, score} response', async () => {
    fakePrisma.reset();
    fakePrisma.post = { findUnique: async () => ({ id: 'p-1' }) };
    fakePrisma.postVote = {
      upsert: async () => ({ postId: 'p-1', userId: 'u-1', voteType: 1 }),
      aggregate: async () => ({ _sum: { voteType: 2 } })
    };

    const handler = routeHandler(voteRoutes, 'post', '/:postId');
    const res = mockRes();
    await handler(
      mockReq({ method: 'POST', params: { postId: 'p-1' }, body: { vote: 1 }, user: { id: 'u-1' } }),
      res
    );

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { postId: 'p-1', score: 2 });
  });

  test('API-01: post deleted between check and upsert (P2003) → 404, not 500', async () => {
    fakePrisma.reset();
    fakePrisma.post = { findUnique: async () => ({ id: 'p-1' }) };
    fakePrisma.postVote = {
      upsert: async () => {
        throw prismaErr('P2003');
      },
      aggregate: async () => ({ _sum: { voteType: 0 } })
    };

    const handler = routeHandler(voteRoutes, 'post', '/:postId');
    const res = mockRes();
    await handler(
      mockReq({ method: 'POST', params: { postId: 'p-1' }, body: { vote: -1 }, user: { id: 'u-1' } }),
      res
    );

    assert.equal(res.statusCode, 404);
  });

  test('API-05: admin role change on an unknown user → 404', async () => {
    fakePrisma.reset();
    fakePrisma.user = {
      findUnique: async () => null,
      update: async () => {
        throw prismaErr('P2025');
      }
    };

    const handler = routeHandler(adminRoutes, 'post', '/users/:id/role');
    const res = mockRes();
    await handler(
      mockReq({ method: 'POST', params: { id: 'no-such-user' }, body: { role: 'moderator' }, user: { id: 'admin-1' } }),
      res
    );

    assert.equal(res.statusCode, 404);
    assert.equal(res.body.error, 'User not found');
  });

  test('API-05: admin status change on an unknown user → 404', async () => {
    fakePrisma.reset();
    fakePrisma.user = {
      findUnique: async () => null,
      update: async () => {
        throw prismaErr('P2025');
      }
    };

    const handler = routeHandler(adminRoutes, 'post', '/users/:id/status');
    const res = mockRes();
    await handler(
      mockReq({ method: 'POST', params: { id: 'no-such-user' }, body: { status: 'banned' }, user: { id: 'admin-1' } }),
      res
    );

    assert.equal(res.statusCode, 404);
    assert.equal(res.body.error, 'User not found');
  });

  test('API-05: admin jurisdiction on an unknown user → 404 (pre-check and race both covered)', async () => {
    fakePrisma.reset();
    fakePrisma.user = { findUnique: async () => null };
    let handler = routeHandler(adminRoutes, 'post', '/users/:id/jurisdiction');
    let res = mockRes();
    await handler(
      mockReq({ method: 'POST', params: { id: 'no-such-user' }, body: { govtState: 'Odisha' }, user: { id: 'admin-1' } }),
      res
    );
    assert.equal(res.statusCode, 404, 'pre-check path');

    // Race path: row disappears between check and update.
    fakePrisma.user = {
      findUnique: async () => ({ id: 'u-1', role: 'govt' }),
      update: async () => {
        throw prismaErr('P2025');
      }
    };
    res = mockRes();
    await handler(
      mockReq({ method: 'POST', params: { id: 'u-1' }, body: { govtState: 'Odisha' }, user: { id: 'admin-1' } }),
      res
    );
    assert.equal(res.statusCode, 404, 'race path');
  });

  test('API-05: internal note on an unknown ticket (FK violation P2003) → 404', async () => {
    fakePrisma.reset();
    fakePrisma.supportMessage = {
      create: async () => {
        throw prismaErr('P2003');
      }
    };

    const handler = routeHandler(supportRoutes, 'post', '/tickets/:id/internal-note');
    const res = mockRes();
    await handler(
      mockReq({ method: 'POST', params: { id: 'no-such-ticket' }, body: { text: 'note text' }, user: { id: 'staff-1', role: 'support' } }),
      res
    );

    assert.equal(res.statusCode, 404);
    assert.equal(res.body.error, 'Ticket not found');
  });

  test('API-05: ticket message on an unknown ticket (P2003) → 404', async () => {
    fakePrisma.reset();
    fakePrisma.supportTicket = { findUnique: async () => ({ userId: 'u-1', assignedToId: null }) };
    fakePrisma.supportMessage = { create: (args) => ({ __op: 'msg.create', args }) };
    fakePrisma.notification = { create: (args) => ({ __op: 'notification.create', args }) };
    fakePrisma.$transaction = async () => {
      throw prismaErr('P2003');
    };

    const handler = routeHandler(supportRoutes, 'post', '/tickets/:id/messages');
    const res = mockRes();
    await handler(
      mockReq({ method: 'POST', params: { id: 'no-such-ticket' }, body: { text: 'hello there' }, user: { id: 'u-1', role: 'user' } }),
      res
    );

    assert.equal(res.statusCode, 404);
    assert.equal(res.body.error, 'Ticket not found');
  });
});

// ===========================================================================
// OBS-03 — no console.* anywhere under src/
// ===========================================================================
describe('OBS-03: src/ uses the structured logger exclusively', () => {
  const SRC = path.join(__dirname, '..', 'src');

  function walk(dir, out = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p, out);
      else if (entry.name.endsWith('.js')) out.push(p);
    }
    return out;
  }

  test('zero console.log/error/warn/info/debug call sites remain in src/', () => {
    const offenders = [];
    for (const file of walk(SRC)) {
      const content = fs.readFileSync(file, 'utf8');
      const lines = content.split('\n');
      lines.forEach((line, i) => {
        if (/console\.(log|error|warn|info|debug|trace)\s*\(/.test(line)) {
          offenders.push(`${path.relative(SRC, file)}:${i + 1}: ${line.trim()}`);
        }
      });
    }
    assert.deepEqual(
      offenders,
      [],
      `structured logging (OBS-03) requires logger.*, not console.*:\n${offenders.join('\n')}`
    );
  });

  test('every module that logs requires the shared logger (the logger itself excluded)', () => {
    const missing = [];
    for (const file of walk(SRC)) {
      if (path.basename(file) === 'logger.js') continue; // it IS the logger
      const content = fs.readFileSync(file, 'utf8');
      if (
        /\blog\.(info|error|warn|debug)\s*\(/.test(content) &&
        !/require\(['"][^'"]*\/logger['"]\)/.test(content) &&
        !/require\(['"]\.\/logger['"]\)/.test(content)
      ) {
        missing.push(path.relative(SRC, file));
      }
    }
    assert.deepEqual(missing, [], `files logging without requiring the logger: ${missing.join(', ')}`);
  });
});

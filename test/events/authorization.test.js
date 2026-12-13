// test/events/authorization.test.js — subscription authorization rules.
// Uses a fake prisma so no database is required.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { authorizeScope, isModerator } = require('../../src/lib/events/authorization');

function fakePrisma({ posts = [], participants = [] } = {}) {
  return {
    post: {
      findFirst: async ({ where }) => {
        const visible = posts.filter((p) => p.status !== 'removed');
        const hit = visible.find((p) =>
          (where.district !== undefined ? p.district === where.district : true) &&
          (where.state !== undefined ? p.state === where.state : true)
        );
        return hit ? { id: hit.id } : null;
      },
      findUnique: async ({ where }) => posts.find((p) => p.id === where.id) || null
    },
    conversationParticipant: {
      findUnique: async ({ where }) => {
        const { conversationId, userId } = where.conversationId_userId;
        const hit = participants.find((p) => p.conversationId === conversationId && p.userId === userId);
        return hit ? { id: 'cp1' } : null;
      }
    }
  };
}

const deps = {
  prisma: fakePrisma({
    posts: [
      { id: 'post-active', status: 'active', district: 'Kanpur', state: 'Uttar Pradesh', userId: 'author-1' },
      { id: 'post-removed', status: 'removed', district: 'Kanpur', state: 'Uttar Pradesh', userId: 'author-1' },
      { id: 'post-lucknow', status: 'active', district: 'Lucknow', state: 'Uttar Pradesh', userId: 'author-2' }
    ],
    participants: [
      { conversationId: 'conv-1', userId: 'user-a' },
      { conversationId: 'conv-1', userId: 'user-b' }
    ]
  })
};

describe('user channel isolation', () => {
  test('the owner may subscribe to their own channel', async () => {
    const r = await authorizeScope('user:user-a', { userId: 'user-a', role: 'user' }, deps);
    assert.deepEqual(r, { ok: true });
  });

  test('nobody else may subscribe to a private user channel', async () => {
    for (const role of ['user', 'moderator', 'support', 'govt', 'admin']) {
      const r = await authorizeScope('user:user-a', { userId: 'user-b', role }, deps);
      assert.deepEqual(r, { ok: false, code: 'denied' }, `${role} must not read another user's channel`);
    }
  });

  test('an admin does not get to read private user channels either', async () => {
    const r = await authorizeScope('user:user-a', { userId: 'someone-else', role: 'admin' }, deps);
    assert.equal(r.ok, false);
  });
});

describe('district and state channels', () => {
  test('a district that exists on a visible post is subscribable', async () => {
    const r = await authorizeScope('district:Kanpur', { userId: 'u1', role: 'user' }, deps);
    assert.deepEqual(r, { ok: true });
  });

  test('an unknown district is denied', async () => {
    const r = await authorizeScope('district:Nowhere', { userId: 'u1', role: 'user' }, deps);
    assert.deepEqual(r, { ok: false, code: 'denied' });
  });

  test('a district whose only posts are removed is denied', async () => {
    const d = {
      prisma: fakePrisma({
        posts: [{ id: 'p', status: 'removed', district: 'Ghostville', state: 'X', userId: 'a' }]
      })
    };
    const r = await authorizeScope('district:Ghostville', { userId: 'u1', role: 'user' }, d);
    assert.equal(r.ok, false);
  });

  test('state channels follow the same rule', async () => {
    assert.deepEqual(
      await authorizeScope('state:Uttar Pradesh', { userId: 'u1', role: 'user' }, deps),
      { ok: true }
    );
    assert.deepEqual(
      await authorizeScope('state:Bihar', { userId: 'u1', role: 'user' }, deps),
      { ok: false, code: 'denied' }
    );
  });

  test('an admin still cannot subscribe to a non-existent area', async () => {
    const r = await authorizeScope('district:Nowhere', { userId: 'u1', role: 'admin' }, deps);
    assert.equal(r.ok, false);
  });
});

describe('report channel visibility', () => {
  test('any user may follow a visible report', async () => {
    const r = await authorizeScope('report:post-active', { userId: 'u1', role: 'user' }, deps);
    assert.deepEqual(r, { ok: true });
  });

  test('the author keeps access to their removed report', async () => {
    const r = await authorizeScope('report:post-removed', { userId: 'author-1', role: 'user' }, deps);
    assert.deepEqual(r, { ok: true });
  });

  test('a moderator keeps access to a removed report', async () => {
    const r = await authorizeScope('report:post-removed', { userId: 'u9', role: 'moderator' }, deps);
    assert.deepEqual(r, { ok: true });
  });

  test('a regular user is denied a removed report', async () => {
    const r = await authorizeScope('report:post-removed', { userId: 'u1', role: 'user' }, deps);
    assert.deepEqual(r, { ok: false, code: 'denied' });
  });

  test('support and govt roles do NOT see removed reports (no new permissions)', async () => {
    for (const role of ['support', 'govt']) {
      const r = await authorizeScope('report:post-removed', { userId: 'u1', role }, deps);
      assert.equal(r.ok, false, `${role} must not see removed reports`);
    }
  });

  test('a missing report and a forbidden report are indistinguishable', async () => {
    const missing = await authorizeScope('report:does-not-exist', { userId: 'u1', role: 'user' }, deps);
    const forbidden = await authorizeScope('report:post-removed', { userId: 'u1', role: 'user' }, deps);
    assert.deepEqual(missing, forbidden);
    assert.equal(missing.code, 'denied');
  });

  test('malformed report scope is rejected before any lookup', async () => {
    const r = await authorizeScope('report:', { userId: 'u1', role: 'user' }, deps);
    assert.deepEqual(r, { ok: false, code: 'invalid_scope' });
  });
});

describe('conversation participant isolation', () => {
  test('a participant may subscribe', async () => {
    const r = await authorizeScope('conversation:conv-1', { userId: 'user-a', role: 'user' }, deps);
    assert.deepEqual(r, { ok: true });
  });

  test('a non-participant may not — even staff', async () => {
    for (const role of ['user', 'moderator', 'admin']) {
      const r = await authorizeScope('conversation:conv-1', { userId: 'intruder', role }, deps);
      assert.equal(r.ok, false, `${role} must not read a private conversation`);
    }
  });

  test('a missing conversation is indistinguishable from a forbidden one', async () => {
    const missing = await authorizeScope('conversation:conv-nope', { userId: 'user-a', role: 'user' }, deps);
    const forbidden = await authorizeScope('conversation:conv-1', { userId: 'intruder', role: 'user' }, deps);
    assert.deepEqual(missing, forbidden);
  });
});

describe('moderation queue', () => {
  test('moderator and admin may subscribe', async () => {
    for (const role of ['moderator', 'admin']) {
      const r = await authorizeScope('moderation:queue', { userId: 'u1', role }, deps);
      assert.deepEqual(r, { ok: true }, `${role} should see the queue`);
    }
  });

  test('user, support and govt may not (matches requireRole("MODERATOR"))', async () => {
    for (const role of ['user', 'support', 'govt']) {
      const r = await authorizeScope('moderation:queue', { userId: 'u1', role }, deps);
      assert.equal(r.ok, false, `${role} must not see the moderation queue`);
    }
  });

  test('an unknown moderation id is denied', async () => {
    const r = await authorizeScope('moderation:everything', { userId: 'u1', role: 'admin' }, deps);
    assert.deepEqual(r, { ok: false, code: 'invalid_scope' });
  });

  test('isModerator matches the existing permission model', () => {
    assert.equal(isModerator('moderator'), true);
    assert.equal(isModerator('MODERATOR'), true);
    assert.equal(isModerator('admin'), true);
    assert.equal(isModerator('support'), false);
    assert.equal(isModerator('govt'), false);
    assert.equal(isModerator('user'), false);
    assert.equal(isModerator(undefined), false);
  });
});

describe('defensive cases', () => {
  test('an unauthenticated caller is always denied', async () => {
    const r = await authorizeScope('district:Kanpur', { userId: null, role: 'admin' }, deps);
    assert.equal(r.ok, false);
  });

  test('unknown scope kinds are rejected', async () => {
    for (const s of ['city:Mumbai', 'ward:12', 'everything', 'district', ':x']) {
      const r = await authorizeScope(s, { userId: 'u1', role: 'admin' }, deps);
      assert.equal(r.ok, false, `${s} should be rejected`);
    }
  });

  test('missing prisma dependency throws instead of failing open', async () => {
    await assert.rejects(
      () => authorizeScope('district:Kanpur', { userId: 'u1', role: 'user' }, {}),
      /requires/
    );
  });
});

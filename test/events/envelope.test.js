// test/events/envelope.test.js — event envelope construction, validation,
// versioning and payload sanitisation.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const {
  EVENT_TYPES,
  createEvent,
  validateEvent,
  sanitizePayload,
  preview
} = require('../../src/lib/events/envelope');
const { parseScope, formatScope } = require('../../src/lib/events/scopes');

const base = {
  type: 'report.created',
  entityType: 'post',
  entityId: 'post-1',
  scope: 'district:Kanpur',
  actorId: 'user-1',
  payload: { postId: 'post-1', category: 'garbage', lat: 26, lng: 80, district: 'Kanpur' }
};

describe('event registry', () => {
  test('contains every documented event type at version 1', () => {
    const expected = [
      'report.created', 'report.confirmed', 'report.voted', 'report.assigned',
      'report.status_changed', 'report.resolved', 'report.rejected',
      'comment.created', 'comment.removed', 'moderation.action_taken',
      'moderation.report_created', 'notification.created'
    ];
    for (const t of expected) {
      assert.ok(EVENT_TYPES[t], `${t} missing from registry`);
      assert.equal(EVENT_TYPES[t].version, 1);
      assert.ok(Array.isArray(EVENT_TYPES[t].payloadKeys));
    }
  });
});

describe('createEvent', () => {
  test('builds a well-formed envelope', () => {
    const ev = createEvent(base);
    assert.match(ev.eventId, /^[0-9a-f-]{36}$/);
    assert.equal(ev.type, 'report.created');
    assert.equal(ev.version, 1);
    assert.equal(ev.entityType, 'post');
    assert.equal(ev.entityId, 'post-1');
    assert.equal(ev.scope, 'district:Kanpur');
    assert.equal(ev.actorId, 'user-1');
    assert.ok(!Number.isNaN(Date.parse(ev.occurredAt)));
    assert.equal(ev.payload.postId, 'post-1');
  });

  test('rejects unknown event types', () => {
    assert.throws(() => createEvent({ ...base, type: 'report.exploded' }), /unknown event type/);
  });

  test('rejects missing entity/scope', () => {
    assert.throws(() => createEvent({ ...base, entityId: '' }), /entityId is required/);
    assert.throws(() => createEvent({ ...base, scope: '' }), /scope is required/);
  });

  test('rejects invalid occurredAt', () => {
    assert.throws(() => createEvent({ ...base, occurredAt: 'not-a-date' }), /occurredAt/);
  });

  test('anonymous authors never leak actorId', () => {
    const ev = createEvent({ ...base, isAnonymous: true });
    assert.equal(ev.actorId, null);
  });

  test('drops payload keys outside the allow-list', () => {
    const ev = createEvent({
      ...base,
      payload: { postId: 'p', userId: 'secret-user', phone: '9999999999', internalNote: 'x' }
    });
    assert.equal(ev.payload.postId, 'p');
    assert.equal(ev.payload.userId, undefined);
    assert.equal(ev.payload.phone, undefined);
    assert.equal(ev.payload.internalNote, undefined);
  });

  test('scrubs forbidden keys at any depth', () => {
    const ev = createEvent({
      type: 'notification.created',
      entityType: 'notification',
      entityId: 'n1',
      scope: 'user:user-1',
      payload: {
        notificationId: 'n1',
        title: 'hi',
        data: { otp: '123456', nested: { token: 'abc', ok: 1 } }
      }
    });
    assert.equal(ev.payload.data.otp, undefined);
    assert.equal(ev.payload.data.nested.token, undefined);
    assert.equal(ev.payload.data.nested.ok, 1);
    assert.equal(ev.payload.title, 'hi');
  });

  test('trims runaway strings instead of emitting them', () => {
    const ev = createEvent({
      ...base,
      payload: { postId: 'p', descriptionPreview: 'x'.repeat(20000) }
    });
    assert.ok(ev.payload.descriptionPreview.length <= 1000);
  });

  test('refuses events that exceed the size cap', () => {
    const data = {};
    for (let i = 0; i < 30; i++) data[`k${i}`] = 'y'.repeat(1000);
    assert.throws(
      () => createEvent({
        type: 'notification.created',
        entityType: 'notification',
        entityId: 'n1',
        scope: 'user:user-1',
        payload: { notificationId: 'n1', data }
      }),
      /exceeds|too large/
    );
  });

  test('preserves a supplied eventId (needed for retries/dedupe)', () => {
    const id = '11111111-2222-3333-4444-555555555555';
    const ev = createEvent({ ...base, eventId: id });
    assert.equal(ev.eventId, id);
  });
});

describe('validateEvent', () => {
  test('accepts a freshly built event', () => {
    const r = validateEvent(createEvent(base));
    assert.deepEqual(r, { ok: true, errors: [] });
  });

  test('rejects wrong version', () => {
    const ev = createEvent(base);
    const r = validateEvent({ ...ev, version: 99 });
    assert.equal(r.ok, false);
    assert.match(r.errors.join(), /version/);
  });

  test('rejects unknown type', () => {
    const ev = createEvent(base);
    const r = validateEvent({ ...ev, type: 'report.nope' });
    assert.equal(r.ok, false);
  });

  test('rejects non-object and missing fields', () => {
    assert.equal(validateEvent(null).ok, false);
    assert.equal(validateEvent({}).ok, false);
    const ev = createEvent(base);
    const r = validateEvent({ ...ev, occurredAt: 'yesterday' });
    assert.equal(r.ok, false);
  });

  test('rejects payloads carrying forbidden keys', () => {
    const ev = createEvent(base);
    const r = validateEvent({ ...ev, payload: { ...ev.payload, phone: '9876543210' } });
    assert.equal(r.ok, false);
    assert.match(r.errors.join(), /forbidden key/);
  });
});

describe('preview', () => {
  test('normalises whitespace and truncates', () => {
    assert.equal(preview('  hello   world  '), 'hello world');
    assert.equal(preview('x'.repeat(300)).length, 201); // 200 + ellipsis
    assert.equal(preview(null), null);
    assert.equal(preview('   '), null);
  });
});

describe('scopes', () => {
  test('round-trips valid scopes', () => {
    for (const [kind, id] of [
      ['user', 'user-1'],
      ['district', 'Kanpur Nagar'],
      ['state', 'Uttar Pradesh'],
      ['report', 'post-1'],
      ['conversation', 'conv-1']
    ]) {
      const s = formatScope(kind, id);
      assert.deepEqual(parseScope(s), { kind, id });
    }
  });

  test('moderation scope has a fixed id', () => {
    assert.equal(formatScope('moderation', 'anything'), 'moderation:queue');
    assert.deepEqual(parseScope('moderation:queue'), { kind: 'moderation', id: 'queue' });
    assert.equal(parseScope('moderation:other'), null);
  });

  test('rejects malformed scopes', () => {
    assert.equal(parseScope('nope'), null);
    assert.equal(parseScope('unknown:thing'), null);
    assert.equal(parseScope('district:'), null);
    assert.equal(parseScope(''), null);
    assert.equal(parseScope(null), null);
    assert.equal(parseScope('district:has:colon'), null);
  });
});

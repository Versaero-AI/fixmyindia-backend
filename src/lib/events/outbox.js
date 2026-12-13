// src/lib/events/outbox.js
// Transactional outbox writer.
//
// Usage inside a Prisma interactive transaction:
//
//   await prisma.$transaction(async (tx) => {
//     const post = await tx.post.create({ ... });
//     await enqueue(tx, {
//       type: 'report.created',
//       actorId: userId,
//       entityType: 'post',
//       entityId: post.id,
//       scopes: [formatScope('district', post.district), formatScope('report', post.id)],
//       payload: { postId: post.id, ... }
//     });
//     return post;
//   });
//
// Because the insert shares the caller's transaction, the mutation and its
// event commit (or roll back) together — no event can exist without the
// change that caused it, and no change can commit without its event.
const prisma = require('../../config/prisma');
const log = require('../logger');
const metrics = require('../metrics');
const { createEvent } = require('./envelope');
const { parseScope } = require('./scopes');

const TX_OPTIONS = { maxWait: 5000, timeout: 15000 };

function assertScopes(scopes) {
  if (!Array.isArray(scopes) || scopes.length === 0) {
    throw new Error('enqueue requires at least one scope');
  }
  for (const s of scopes) {
    if (!parseScope(s)) throw new Error(`enqueue got invalid scope: ${String(s)}`);
  }
}

/**
 * Insert one outbox row.
 * @param {object|null} tx - the Prisma transaction client (required for atomicity)
 * @param {object} input   - see envelope.createEvent plus `scopes`
 * @returns {Promise<object>} the built envelope
 */
async function enqueue(tx, input) {
  if (!tx || typeof tx.outboxEvent?.create !== 'function') {
    throw new Error('enqueue(tx, ...) must be called with a transaction client');
  }

  const { scopes, ...eventInput } = input;
  assertScopes(scopes);

  const envelope = createEvent({ ...eventInput, scope: scopes[0] });

  await tx.outboxEvent.create({
    data: {
      id: envelope.eventId,
      type: envelope.type,
      version: envelope.version,
      occurredAt: new Date(envelope.occurredAt),
      actorId: envelope.actorId,
      entityType: envelope.entityType,
      entityId: envelope.entityId,
      scope: envelope.scope,
      scopes,
      payload: envelope.payload,
      status: 'pending',
      attempts: 0,
      nextAttemptAt: new Date()
    }
  });

  metrics.inc('outbox_enqueued_total', { type: envelope.type }, 1);
  return envelope;
}

/** Insert several events in the same transaction. Returns the envelopes. */
async function enqueueMany(tx, inputs = []) {
  const out = [];
  for (const input of inputs) out.push(await enqueue(tx, input));
  return out;
}

/** Run `fn(tx)` inside a transaction with sane timeouts. */
function runInTransaction(fn) {
  return prisma.$transaction(fn, TX_OPTIONS);
}

module.exports = { enqueue, enqueueMany, runInTransaction, TX_OPTIONS };

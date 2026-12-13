// src/modules/notifications/service.js
// Notification pipeline.
//
// A notification row and its `notification.created` outbox event are always
// committed inside ONE database transaction:
//   - pass the caller's `tx` when the notification belongs to a larger
//     mutation (comment creation, govt status change, ...) so the mutation,
//     the notification and the event commit or roll back together;
//   - otherwise this module opens its own transaction.
//
// Delivery to Redis / MQTT is done later by the outbox worker
// (src/workers/outbox.worker.js), which also falls back to MQTT push when
// the recipient has no live socket. This module never talks to Redis or
// MQTT directly, so an outage can never lose a committed notification.
const prisma = require('../../config/prisma');
const { enqueue, TX_OPTIONS } = require('../../lib/events/outbox');
const { formatScope } = require('../../lib/events/scopes');
const log = require('../../lib/logger');

/**
 * createAndPushNotifications(opts, tx?)
 * opts = {
 *   type: 'comment'|'reply'|'mention'|'dm'|'follow'|'govt_update'|'support'|...,
 *   actorId: 'user-xxx' | null,
 *   recipients: ['userA','userB',...],
 *   conversationId?: string,
 *   messageId?: string,     // optional link to Message/Comment/Post id
 *   title?: string,
 *   body?: string,
 *   data?: object,
 *   skipIfMuted?: true|false (default true)
 * }
 * @param {object|null} tx optional Prisma transaction client to join.
 * @returns {Promise<{created: number}>}
 */
async function createAndPushNotifications(opts = {}, tx = null) {
  if (tx) return run(opts, tx);
  // No transaction supplied -> own one, so rows + events stay atomic anyway.
  return prisma.$transaction((t) => run(opts, t), TX_OPTIONS);
}

async function run(opts, tx) {
  const {
    type,
    actorId = null,
    recipients = [],
    conversationId = null,
    messageId = null,
    title = null,
    body = null,
    data = {},
    skipIfMuted = true
  } = opts;

  if (!type || !Array.isArray(recipients) || recipients.length === 0) {
    return { created: 0 };
  }

  // dedupe + remove actor (don't notify self)
  const uniqueRecipients = Array.from(new Set(recipients)).filter((id) => id !== actorId);
  if (uniqueRecipients.length === 0) return { created: 0 };

  // Basic block check: remove recipients who blocked actor or whom actor blocked
  const blocks = actorId
    ? await tx.block.findMany({
        where: {
          OR: [
            { blockerId: actorId, blockedId: { in: uniqueRecipients } },
            { blockerId: { in: uniqueRecipients }, blockedId: actorId }
          ]
        }
      })
    : [];

  const blockedSet = new Set();
  for (const b of blocks) {
    if (b.blockerId === actorId) blockedSet.add(b.blockedId);
    else blockedSet.add(b.blockerId);
  }
  let toNotify = uniqueRecipients.filter((id) => !blockedSet.has(id));
  if (toNotify.length === 0) return { created: 0 };

  // Only notify users that still exist (also guarantees the FK holds, so a
  // single bad recipient can never abort the caller's transaction).
  const existing = await tx.user.findMany({
    where: { id: { in: toNotify }, status: { not: 'deleted' } },
    select: { id: true }
  });
  const existingSet = new Set(existing.map((u) => u.id));
  toNotify = toNotify.filter((id) => existingSet.has(id));
  if (toNotify.length === 0) return { created: 0 };

  // TODO: check user preferences / mutes here (skipIfMuted)

  const now = new Date();
  const messageString = body || title || null;

  // 1) Create Notification rows (sequential — one tx client at a time)
  const createdRows = [];
  for (const uId of toNotify) {
    const dataJson = Object.assign({}, data || {}, {
      actorId: actorId || null,
      conversationId: conversationId || null,
      messageId: messageId || null,
      title: title || null,
      body: body || null
    });

    const row = await tx.notification.create({
      data: {
        userId: uId,
        type,
        message: messageString,
        data: dataJson,
        createdAt: now
      }
    });
    createdRows.push(row);
  }

  // 2) If messageId present -> try to create messageDelivery rows
  if (messageId) {
    const messageExists = await tx.message.findUnique({
      where: { id: messageId },
      select: { id: true }
    });
    if (!messageExists) {
      log.warn({ mod: 'notify' }, 'referenced messageId does not exist, skipping MessageDelivery creation:', messageId);
    } else {
      await tx.messageDelivery.createMany({
        data: toNotify.map((uId) => ({ messageId, userId: uId })),
        skipDuplicates: true
      });
    }
  }

  // 3) Enqueue a notification.created event per row, same transaction.
  //    The outbox worker publishes to Redis (and MQTT when no socket is
  //    connected), so the recipient sees it without refreshing.
  for (const row of createdRows) {
    await enqueue(tx, {
      type: 'notification.created',
      actorId,
      entityType: 'notification',
      entityId: row.id,
      scopes: [formatScope('user', row.userId)],
      payload: {
        notificationId: row.id,
        category: row.type,
        title: (row.data && row.data.title) || null,
        body: (row.data && row.data.body) || row.message || null,
        data: row.data || {}
      }
    });
  }

  return { created: createdRows.length };
}

module.exports = { createAndPushNotifications };

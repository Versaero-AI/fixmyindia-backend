// src/modules/notifications/service.js
const prisma = require('../../config/prisma');
const { redis, publishUserEvent } = require('../../lib/redis');
const { publishUserPush } = require('../../lib/mqtt');
const { sendUserPush } = require('../../lib/fcmPush');
const log = require('../../lib/logger');
const metrics = require('../../lib/metrics');
const { filterBlockedRecipients, filterMutedRecipients } = require('../../lib/blocks');

// OBS-02 (Phase 2 M3): `notify_failures_total{stage}` — every stage of the
// fan-out reports its own failures so a delivery gap is a rate on a
// dashboard, not a silent drop. The series are PRE-REGISTERED at 0 at load
// time: an alert must not depend on having observed a first failure, and a
// scrape right after boot must show the stage exists. Stage values are
// bounded to this set (C-19).
const NOTIFY_STAGES = ['create', 'publish', 'registry', 'mqtt', 'fcm'];

function countNotifyFailure(stage) {
  metrics.inc('notify_failures_total', { stage: metrics.bounded(stage, NOTIFY_STAGES) }, 1);
}

for (const stage of NOTIFY_STAGES) {
  metrics.inc('notify_failures_total', { stage }, 0); // pre-register at 0
}

/**
 * createAndPushNotifications(opts)
 * opts = {
 *   type: 'comment'|'reply'|'mention'|'dm'|'follow'|...,
 *   actorId: 'user-xxx' | null,
 *   recipients: ['userA','userB',...],
 *   conversationId?: string,
 *   messageId?: string,     // optional link to Message/Comment/Post id
 *   title?: string,
 *   body?: string,
 *   data?: object,
 *   skipIfMuted?: true|false (default true)
 * }
 */
async function createAndPushNotifications(opts = {}) {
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

  // A recipient can appear more than once when a notification is assembled
  // from overlapping relationship/query results (for example, multiple
  // matching mention or follower paths). Deduplicate before preference
  // filtering so one logical event creates at most one row per user.
  const uniqueRecipients = Array.from(new Set(recipients));

  // Shared symmetric block policy: neither side receives activity from the other.
  let toNotify = await filterBlockedRecipients(prisma, actorId, uniqueRecipients);
  if (toNotify.length === 0) return { created: 0 };

  const now = new Date();
  if (conversationId && skipIfMuted) {
    toNotify = await filterMutedRecipients(prisma, conversationId, toNotify, now);
  }
  if (toNotify.length === 0) return { created: 0 };

  // 1) Create Notification rows (batched with createMany for performance)
  const notificationData = toNotify.map(uId => ({
    userId: uId,
    type,
    message: body || title || null,
    data: Object.assign({}, data || {}, {
      actorId: actorId || null,
      conversationId: conversationId || null,
      messageId: messageId || null,
      title: title || null,
      body: body || null
    }),
    createdAt: now
  }));

  // Notification rows and outbox jobs commit atomically. A process crash after
  // this transaction cannot leave a persisted notification without a durable
  // delivery job. The worker is at-least-once; clients deduplicate by row id.
  let createdRows = [];
  try {
    createdRows = await prisma.$transaction(async (tx) => {
      const rows = await tx.notification.createManyAndReturn({
        data: notificationData,
        select: { id: true, userId: true, type: true, message: true, data: true, createdAt: true }
      });
      if (rows.length > 0) {
        await tx.notificationOutbox.createMany({
          data: rows.map((row) => ({ notificationId: row.id }))
        });
      }
      return rows;
    });
  } catch (e) {
    countNotifyFailure('create');
    log.error({ mod: 'notify' }, 'notification + outbox transaction failed', e);
    return { created: 0, queued: 0 };
  }

  const createdCount = createdRows.length;

  // 2) If messageId present -> try to create messageDelivery rows
  if (messageId && createdCount > 0) {
    try {
      // ensure referenced message exists to avoid FK violation
      const messageExists = await prisma.message.findUnique({ where: { id: messageId }, select: { id: true } });
      if (!messageExists) {
        log.warn({ mod: 'notify' }, 'referenced messageId does not exist, skipping MessageDelivery creation:', messageId);
      } else {
        const deliveries = createdRows.map(r => ({ messageId, userId: r.userId }));
        try {
          // bulk insert, skip duplicates if supported
          await prisma.messageDelivery.createMany({ data: deliveries, skipDuplicates: true });
        } catch (e) {
          // fallback per-row create with best-effort ignore of FK/duplicate errors
          log.warn({ mod: 'notify' }, 'createMany messageDelivery failed, falling back to per-row create:', e);
          await Promise.allSettled(deliveries.map(d =>
            prisma.messageDelivery.create({ data: d }).catch(() => {})
          ));
        }
      }
    } catch (outerErr) {
      log.warn({ mod: 'notify' }, 'error while handling messageDelivery creation:', outerErr);
    }
  }

  // The durable outbox worker publishes Redis/FCM/MQTT events with bounded
  // retries. Do not perform transport work in the request path.
  return { created: createdCount, queued: createdCount };
}

/**
 * pushExistingNotificationRow(notificationRow)
 * - pushes a single existing notification object (Prisma row) to WS/MQTT
 */
async function pushExistingNotificationRow(notificationRow) {
  if (!notificationRow || !notificationRow.userId) return false;

  const uId = notificationRow.userId;
  const notificationTitles = {
    kyc_review: 'Identity verification',
    kyc_appeal_review: 'KYC appeal reviewed',
    message_request: 'New message request',
    dm: 'New message',
    follow: 'New follower',
    comment: 'New comment',
    reply: 'New reply',
    mention: 'You were mentioned',
  };
  const readableType = String(notificationRow.type || 'activity')
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, letter => letter.toUpperCase());
  const messageData = notificationRow.data && typeof notificationRow.data === 'object'
    ? notificationRow.data
    : {};
  const payload = {
    type: 'notification',
    notificationType: notificationRow.type,
    actorId: (notificationRow.data && notificationRow.data.actorId) || null,
    conversationId: (notificationRow.data && notificationRow.data.conversationId) || null,
    messageId: (notificationRow.data && notificationRow.data.messageId) || null,
    title: messageData.title || notificationTitles[notificationRow.type] || readableType,
    body: messageData.body || notificationRow.message || 'You have a new update.',
    data: notificationRow.data,
    ts: notificationRow.createdAt ? new Date(notificationRow.createdAt).getTime() : Date.now()
  };

  try {
    const eventId = await publishUserEvent(uId, payload);
    if (!eventId) throw new Error('Redis did not confirm the notification event');
  } catch (e) {
    countNotifyFailure('publish');
    throw e;
  }

  let sockets = [];
  try {
    sockets = await redis.smembers('user:sockets:' + uId);
  } catch (error) {
    countNotifyFailure('registry');
    throw error;
  }
  if (!sockets || sockets.length === 0) {
    let fcmResult = { disabled: true, sent: 0, failed: 0 };
    try {
      fcmResult = await sendUserPush(uId, payload);
      for (let i = 0; i < (fcmResult.failed || 0); i += 1) countNotifyFailure('fcm');
    } catch (e) {
      countNotifyFailure('fcm');
      log.warn({ mod: 'notify' }, 'FCM existing push failed for user', uId, e && e.message);
      fcmResult = { disabled: false, sent: 0, failed: 1 };
    }
    if (fcmResult.disabled || fcmResult.sent === 0 || fcmResult.failed > 0) {
      try {
        publishUserPush(uId, payload, { qos: 1 });
      } catch (e) {
        countNotifyFailure('mqtt');
        log.error({ mod: 'notify' }, 'mqtt publishExisting error', e);
        throw e;
      }
    }
    if (fcmResult.failed > 0) throw new Error('One or more FCM deliveries failed');
  }

  return true;
}

module.exports = { createAndPushNotifications, pushExistingNotificationRow };

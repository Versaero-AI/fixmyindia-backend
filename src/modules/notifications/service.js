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

  // Shared symmetric block policy: neither side receives activity from the other.
  let toNotify = await filterBlockedRecipients(prisma, actorId, recipients);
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

  let createdRows = [];
  try {
    // Use createMany with skipDuplicates for better performance
    // We need individual rows for eventId, so we create them in batches
    // and then fetch the created rows
    await prisma.notification.createMany({
      data: notificationData,
      skipDuplicates: true
    });

    // Fetch the created rows to get their IDs for push
    createdRows = await prisma.notification.findMany({
      where: {
        userId: { in: toNotify },
        type,
        createdAt: now
      },
      select: { id: true, userId: true, type: true, message: true, data: true, createdAt: true }
    });
  } catch (e) {
    countNotifyFailure('create');
    log.error({ mod: 'notify' }, 'prisma.notification.createMany error', e);
    // Fallback: per-row create for any that failed
    const createPromises = toNotify.map(async (uId) => {
      try {
        const row = await prisma.notification.create({ data: notificationData.find(d => d.userId === uId) });
        return row;
      } catch (ee) {
        countNotifyFailure('create');
        log.error({ mod: 'notify' }, 'prisma.notification.create error for user', uId, ee);
        return null;
      }
    });
    createdRows = (await Promise.all(createPromises)).filter(Boolean);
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

  // 3) Publish events (Redis stream + pub/sub) — batched with Promise.all
  // Build payloads for all created notifications
  const pushPromises = createdRows.map(async (notifRow) => {
    const uId = notifRow.userId;
    const payload = {
      type: 'notification',
      id: notifRow.id,
      category: notifRow.type,
      title: (notifRow.data && notifRow.data.title) || null,
      body: (notifRow.data && notifRow.data.body) || notifRow.message || null,
      data: notifRow.data || {},
      sentAt: notifRow.createdAt ? new Date(notifRow.createdAt).getTime() : Date.now()
    };

    // Publish to Redis stream + pub/sub (fire-and-forget, never fails the response)
    try {
      await publishUserEvent(uId, payload);
    } catch (e) {
      countNotifyFailure('publish');
      log.warn({ mod: 'notify' }, 'publish error for user', uId, e && e.message);
    }

    // Check for connected sockets (batched)
    let sockets = [];
    try {
      sockets = await redis.smembers(`user:sockets:${uId}`);
    } catch (e) {
      countNotifyFailure('registry');
      log.warn({ mod: 'notify' }, 'smembers error', e && e.message);
    }

    // Fallback: MQTT push if no connected sockets
    if (!sockets || sockets.length === 0) {
      const pushPayload = {
        type: 'notification',
        title: payload.title || 'New activity',
        body: payload.body || 'You have a new notification',
        data: {
          notificationType: payload.category,
          ...payload.data
        },
        ts: Date.now()
      };

      let fcmResult = { disabled: true, sent: 0, failed: 0 };
      try {
        fcmResult = await sendUserPush(uId, pushPayload);
        for (let i = 0; i < (fcmResult.failed || 0); i += 1) countNotifyFailure('fcm');
      } catch (e) {
        countNotifyFailure('fcm');
        log.warn({ mod: 'notify' }, 'FCM push failed for user', uId, e && e.message);
      }

      // MQTT remains the fallback when FCM is not configured, the user has
      // no registered native token, or one/more native deliveries failed.
      if (fcmResult.disabled || fcmResult.sent === 0 || fcmResult.failed > 0) {
        try {
          publishUserPush(uId, pushPayload, { qos: 1 });
        } catch (e) {
          countNotifyFailure('mqtt');
          log.error({ mod: 'notify' }, 'mqtt publish error', e);
        }
      }
    }
  });

  // Execute all push operations in parallel (fire-and-forget)
  await Promise.allSettled(pushPromises);

  return { created: createdCount };
}

/**
 * pushExistingNotificationRow(notificationRow)
 * - pushes a single existing notification object (Prisma row) to WS/MQTT
 */
async function pushExistingNotificationRow(notificationRow) {
  if (!notificationRow || !notificationRow.userId) return false;

  const uId = notificationRow.userId;
  const payload = {
    type: 'notification',
    notificationType: notificationRow.type,
    actorId: (notificationRow.data && notificationRow.data.actorId) || null,
    conversationId: (notificationRow.data && notificationRow.data.conversationId) || null,
    messageId: (notificationRow.data && notificationRow.data.messageId) || null,
    title: (notificationRow.data && notificationRow.data.title) || notificationRow.message || null,
    body: (notificationRow.data && notificationRow.data.body) || notificationRow.message || null,
    data: notificationRow.data,
    ts: notificationRow.createdAt ? new Date(notificationRow.createdAt).getTime() : Date.now()
  };

  try {
    await publishUserEvent(uId, payload);
  } catch (e) {
    countNotifyFailure('publish');
    log.warn({ mod: 'notify' }, 'publish existing error', e && e.message);
  }

  const sockets = await redis.smembers('user:sockets:' + uId);
  if (!sockets || sockets.length === 0) {
    let fcmResult = { disabled: true, sent: 0, failed: 0 };
    try {
      fcmResult = await sendUserPush(uId, payload);
      for (let i = 0; i < (fcmResult.failed || 0); i += 1) countNotifyFailure('fcm');
    } catch (e) {
      countNotifyFailure('fcm');
      log.warn({ mod: 'notify' }, 'FCM existing push failed for user', uId, e && e.message);
    }
    if (fcmResult.disabled || fcmResult.sent === 0 || fcmResult.failed > 0) {
      try {
        publishUserPush(uId, payload, { qos: 1 });
      } catch (e) {
        countNotifyFailure('mqtt');
        log.error({ mod: 'notify' }, 'mqtt publishExisting error', e);
      }
    }
  }

  return true;
}

module.exports = { createAndPushNotifications, pushExistingNotificationRow };
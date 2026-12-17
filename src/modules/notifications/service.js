// src/modules/notifications/service.js
const prisma = require('../../config/prisma');
const { redis, publishUserEvent } = require('../../lib/redis');
const { publishUserPush } = require('../../lib/mqtt');
const log = require('../../lib/logger');
const metrics = require('../../lib/metrics');

// OBS-02 (Phase 2 M3): `notify_failures_total{stage}` — every stage of the
// fan-out reports its own failures so a delivery gap is a rate on a
// dashboard, not a silent drop. The series are PRE-REGISTERED at 0 at load
// time: an alert must not depend on having observed a first failure, and a
// scrape right after boot must show the stage exists. Stage values are
// bounded to this set (C-19).
const NOTIFY_STAGES = ['create', 'publish', 'registry', 'mqtt'];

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

  // dedupe + remove actor (don't notify self)
  const uniqueRecipients = Array.from(new Set(recipients)).filter(id => id !== actorId);
  if (uniqueRecipients.length === 0) return { created: 0 };

  // Basic block check: remove recipients who blocked actor or whom actor blocked
  const blocks = actorId
    ? await prisma.block.findMany({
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
  const toNotify = uniqueRecipients.filter(id => !blockedSet.has(id));
  if (toNotify.length === 0) return { created: 0 };

  // TODO: check user preferences / mutes here (skipIfMuted)

  const now = new Date();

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

      try {
        publishUserPush(uId, pushPayload, { qos: 1 });
      } catch (e) {
        countNotifyFailure('mqtt');
        log.error({ mod: 'notify' }, 'mqtt publish error', e);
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

  const sockets = await redis.smembers(`user:sockets:${uId}`);
  if (!sockets || sockets.length === 0) {
    try {
      publishUserPush(uId, payload, { qos: 1 });
    } catch (e) {
      countNotifyFailure('mqtt');
      log.error({ mod: 'notify' }, 'mqtt publishExisting error', e);
    }
  }

  return true;
}

module.exports = { createAndPushNotifications, pushExistingNotificationRow };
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

  // 1) Create Notification rows (per-row so we can attach JSON)
  const createPromises = toNotify.map(async (uId) => {
    const messageString = body || title || null;
    const dataJson = Object.assign({}, data || {}, {
      actorId: actorId || null,
      conversationId: conversationId || null,
      messageId: messageId || null,
      title: title || null,
      body: body || null
    });

    try {
      const row = await prisma.notification.create({
        data: {
          userId: uId,
          type,
          message: messageString,
          data: dataJson,
          createdAt: now
        }
      });
      return row;
    } catch (e) {
      countNotifyFailure('create');
      log.error({ mod: 'notify' }, 'prisma.notification.create error for user', uId, e);
      return null;
    }
  });

  const createdRows = (await Promise.all(createPromises)).filter(Boolean);
  const createdCount = createdRows.length;

  // 2) If messageId present -> try to create messageDelivery rows
  if (messageId) {
    try {
      // ensure referenced message exists to avoid FK violation
      const messageExists = await prisma.message.findUnique({ where: { id: messageId }, select: { id: true } });
      if (!messageExists) {
        log.warn({ mod: 'notify' }, 'referenced messageId does not exist, skipping MessageDelivery creation:', messageId);
      } else {
        const deliveries = toNotify.map(uId => ({ messageId, userId: uId }));
        try {
          // bulk insert, skip duplicates if supported
          await prisma.messageDelivery.createMany({ data: deliveries, skipDuplicates: true });
        } catch (e) {
          // fallback per-row create with best-effort ignore of FK/duplicate errors
          log.warn({ mod: 'notify' }, 'createMany messageDelivery failed, falling back to per-row create:', e);
          for (const d of deliveries) {
            try {
              await prisma.messageDelivery.create({
                data: {
                  messageId: d.messageId,
                  userId: d.userId
                }
              });
            } catch (ee) {
              // ignore FK/unique errors
              // log only unexpected errors
              const msg = (ee && ee.message) || String(ee);
              if (msg.includes('Foreign key') || msg.includes('constraint') || msg.includes('duplicate')) {
                // expected possible error - ignore
              } else {
                log.warn({ mod: 'notify' }, 'messageDelivery.create error for', d, ee);
              }
            }
          }
        }
      }
    } catch (outerErr) {
      log.warn({ mod: 'notify' }, 'error while handling messageDelivery creation:', outerErr);
    }
  }

  // 3) Publish events (Redis & MQTT fallback)
  for (const notifRow of createdRows) {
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

    try {
      await publishUserEvent(uId, payload);
    } catch (e) {
      countNotifyFailure('publish');
      log.warn({ mod: 'notify' }, 'publish error for user', uId, e && e.message);
    }

    // check for connected sockets
    let sockets = [];
    try {
      sockets = await redis.smembers(`user:sockets:${uId}`);
    } catch (e) {
      countNotifyFailure('registry');
      log.warn({ mod: 'notify' }, 'smembers error', e && e.message);
    }

    if (!sockets || sockets.length === 0) {
      // fallback: MQTT push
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
  }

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

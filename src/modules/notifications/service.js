// src/modules/notifications/service.js
const prisma = require('../../config/prisma');
const Redis = require('ioredis');
const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379');
const { publishUserPush } = require('../../lib/mqtt'); // your mqtt helper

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
      console.error('[notify] prisma.notification.create error for user', uId, e && e.message);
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
        console.warn('[notify] referenced messageId does not exist, skipping MessageDelivery creation:', messageId);
      } else {
        const deliveries = toNotify.map(uId => ({ messageId, userId: uId }));
        try {
          // bulk insert, skip duplicates if supported
          await prisma.messageDelivery.createMany({ data: deliveries, skipDuplicates: true });
        } catch (e) {
          // fallback per-row create with best-effort ignore of FK/duplicate errors
          console.warn('[notify] createMany messageDelivery failed, falling back to per-row create:', e && e.message);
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
                console.warn('[notify] messageDelivery.create error for', d, ee && ee.message);
              }
            }
          }
        }
      }
    } catch (outerErr) {
      console.warn('[notify] error while handling messageDelivery creation:', outerErr && outerErr.message);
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
      await redis.publish(`user:${uId}`, JSON.stringify(payload));
    } catch (e) {
      console.warn('[notify] redis.publish error for user', uId, e && e.message);
    }

    // check for connected sockets
    let sockets = [];
    try {
      sockets = await redis.smembers(`user:sockets:${uId}`);
    } catch (e) {
      console.warn('[notify] redis.smembers error', e && e.message);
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
        console.error('[notify] mqtt publish error', e && e.message);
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
    await redis.publish(`user:${uId}`, JSON.stringify(payload));
  } catch (e) {
    console.warn('[notify] redis.publish existing error', e && e.message);
  }

  const sockets = await redis.smembers(`user:sockets:${uId}`);
  if (!sockets || sockets.length === 0) {
    try {
      publishUserPush(uId, payload, { qos: 1 });
    } catch (e) {
      console.error('[notify] mqtt publishExisting error', e && e.message);
    }
  }

  return true;
}

module.exports = { createAndPushNotifications, pushExistingNotificationRow };

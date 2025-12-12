// src/modules/chat/notify.js
const prisma = require('../../config/prisma');
const Redis = require('ioredis');
const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379');
const { publishUserPush } = require('../../lib/mqtt');

/**
 * Notify recipients about a newly created message.
 * recipients: array of userIds (excluding sender)
 * message: prisma message object
 */
async function notifyRecipients(recipients = [], message) {
  if (!recipients || recipients.length === 0) return;

  // 1) create Notification rows in DB
  const now = new Date();
  const notifs = recipients.map(uId => ({
    userId: uId,
    type: 'dm',
    message: 'New message',
    data: {
      conversationId: message.conversationId,
      serverMessageId: message.id,
      senderId: message.senderId
    },
    createdAt: now
  }));
  // Use createMany to be efficient
  await prisma.notification.createMany({ data: notifs });

  // 2) create MessageDelivery entries (aggregate per-user)
  const deliveries = recipients.map(uId => ({
    messageId: message.id,
    userId: uId
  }));
  await prisma.messageDelivery.createMany({ data: deliveries });

  // 3) build WS event
  const wsEvent = {
    type: 'message:deliver',
    serverMessageId: message.id,
    conversationId: message.conversationId,
    from: message.senderId,
    cipher: message.ciphertext,
    ts: Date.now()
  };

  // 4) for each recipient: publish to Redis user channel (WS servers forward)
  for (const uId of recipients) {
    await redis.publish(`user:${uId}`, JSON.stringify(wsEvent));

    // check for connected sockets set
    const key = `user:sockets:${uId}`;
    const sockets = await redis.smembers(key);

    if (!sockets || sockets.length === 0) {
      // No WS sockets connected anywhere — fallback to MQTT push
      const pushPayload = {
        type: 'notification',
        title: 'New message',
        body: 'You have a new message',
        data: {
          conversationId: message.conversationId,
          serverMessageId: message.id,
          senderId: message.senderId
        },
        ts: Date.now()
      };
      publishUserPush(uId, pushPayload, { qos: 1 });
    }
  }
}

module.exports = { notifyRecipients };

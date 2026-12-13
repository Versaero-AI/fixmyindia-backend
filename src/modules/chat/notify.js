// src/modules/chat/notify.js
// Thin wrapper: DM notifications go through the SAME pipeline as every other
// notification (createAndPushNotifications) so block checks, dedupe, DB rows,
// Redis stream/resume and the MQTT fallback live in exactly one place.
const { createAndPushNotifications } = require('../notifications/service');

/**
 * Notify recipients about a newly created message.
 * @param {string[]} recipients - array of userIds (excluding sender)
 * @param {object} message - prisma message object
 */
async function notifyRecipients(recipients = [], message) {
  if (!recipients || recipients.length === 0 || !message) return { created: 0 };

  return createAndPushNotifications({
    type: 'dm',
    actorId: message.senderId,
    recipients,
    conversationId: message.conversationId,
    messageId: message.id,
    title: 'New message',
    body: 'You have a new message',
    data: {
      conversationId: message.conversationId,
      serverMessageId: message.id,
      senderId: message.senderId
    }
  });
}

module.exports = { notifyRecipients };

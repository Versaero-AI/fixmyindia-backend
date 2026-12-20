'use strict';

const crypto = require('node:crypto');
const CLIENT_REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isValidChatMessageRequestId(value) {
  return typeof value === 'string' && CLIENT_REQUEST_ID.test(value);
}

function chatMessageRequestHash({ conversationId, type, ciphertext, mediaUrl, mediaMimeType, mediaSizeBytes }) {
  return crypto.createHash('sha256').update(JSON.stringify([
    conversationId, type, ciphertext, mediaUrl || null, mediaMimeType || null,
    mediaSizeBytes == null ? null : mediaSizeBytes,
  ])).digest('hex');
}

module.exports = { isValidChatMessageRequestId, chatMessageRequestHash };

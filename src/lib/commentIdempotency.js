'use strict';

const crypto = require('node:crypto');
const CLIENT_REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isValidCommentRequestId(value) {
  return typeof value === 'string' && CLIENT_REQUEST_ID.test(value);
}

function commentRequestHash({ postId, text, parentId = null, attachments = [] }) {
  // Preserve hashes issued by earlier app versions for plain top-level comments.
  const payload = parentId === null && attachments.length === 0
    ? [postId, text]
    : [postId, text, parentId, attachments];
  return crypto.createHash('sha256')
    .update(JSON.stringify(payload))
    .digest('hex');
}

module.exports = { isValidCommentRequestId, commentRequestHash };

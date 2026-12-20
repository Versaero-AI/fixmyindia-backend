'use strict';

const crypto = require('node:crypto');
const CLIENT_REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isValidCommentRequestId(value) {
  return typeof value === 'string' && CLIENT_REQUEST_ID.test(value);
}

function commentRequestHash({ postId, text }) {
  return crypto.createHash('sha256')
    .update(JSON.stringify([postId, text]))
    .digest('hex');
}

module.exports = { isValidCommentRequestId, commentRequestHash };

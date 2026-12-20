'use strict';

const crypto = require('node:crypto');
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isValidUploadRequestId(value) {
  return typeof value === 'string' && UUID_V4.test(value);
}

function uploadRequestHash(buffer, visibility) {
  return crypto.createHash('sha256')
    .update(String(visibility))
    .update('\0')
    .update(buffer)
    .digest('hex');
}

module.exports = { isValidUploadRequestId, uploadRequestHash };

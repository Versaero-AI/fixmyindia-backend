const crypto = require('node:crypto');

const MAX_AUTH_LIFETIME_SECONDS = 10 * 60;

function createImageKitAuth({ privateKey, publicKey, urlEndpoint, now = Date.now, token = crypto.randomUUID } = {}) {
  if (!privateKey || !publicKey || !urlEndpoint) {
    const error = new Error('ImageKit is not configured');
    error.code = 'IMAGEKIT_NOT_CONFIGURED';
    throw error;
  }

  const uploadToken = token();
  const expire = Math.floor(now() / 1000) + MAX_AUTH_LIFETIME_SECONDS;
  const signature = crypto
    .createHmac('sha1', privateKey)
    .update(uploadToken + expire)
    .digest('hex');

  return {
    token: uploadToken,
    expire,
    signature,
    publicKey,
    urlEndpoint: urlEndpoint.replace(/\/+$/, '')
  };
}

module.exports = { createImageKitAuth, MAX_AUTH_LIFETIME_SECONDS };

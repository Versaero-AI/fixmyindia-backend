'use strict';

function normalizeIp(value) {
  return String(value || '').trim().replace(/^::ffff:/i, '');
}

/**
 * Resolve the client address for rate limiting.
 *
 * Forwarded headers are trusted only when the deployment has a single,
 * explicitly configured reverse-proxy hop. The proxy must overwrite
 * X-Forwarded-For with $remote_addr rather than append client-supplied data.
 */
function clientIp(req, trustProxy = false) {
  if (trustProxy) {
    const forwarded = req && req.headers && req.headers['x-forwarded-for'];
    if (typeof forwarded === 'string') {
      const chain = forwarded.split(',').map((part) => part.trim()).filter(Boolean);
      if (chain.length) return normalizeIp(chain[chain.length - 1]) || 'unknown';
    }
  }

  return normalizeIp(req && req.socket && req.socket.remoteAddress) || 'unknown';
}

module.exports = { clientIp, normalizeIp };

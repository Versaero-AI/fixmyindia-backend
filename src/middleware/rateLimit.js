// src/middleware/rateLimit.js
const { rateLimit } = require('express-rate-limit');

// Generic limiter for sensitive-but-not-auth endpoints (KYC, uploads, admin...)
const sensitiveLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  limit: 30,
  standardHeaders: 'draft-7', // RateLimit headers (RFC draft-7)
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later.' }
});

// Auth endpoints (login OTP, verify, re-enable flow)
// README spec: 5 requests per minute per IP
const authLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  limit: 5,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many authentication attempts, please try again later.' }
});

// OTP generation is more expensive (sends a WhatsApp message) — tighter limit
const otpRequestLimiter = rateLimit({
  windowMs: 5 * 60 * 1000, // 5 minutes
  limit: 3,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many OTP requests, please wait a few minutes.' }
});

// Realtime snapshot/resync — legitimately called on every app foreground or
// reconnect, so it needs headroom while still capping abuse per IP.
const snapshotLimiter = rateLimit({
  windowMs: 5 * 60 * 1000, // 5 minutes
  limit: 120,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many snapshot requests, please try again later.' }
});

module.exports = { sensitiveLimiter, authLimiter, otpRequestLimiter, snapshotLimiter };

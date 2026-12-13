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

// WebSocket ticket issuance (POST /users/ws-ticket). Tickets are short-lived
// bearer credentials, so keep issuance bounded per IP — a legitimate client
// needs at most a handful per minute (a ticket lives 30s and is single-use).
const wsTicketLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many ticket requests, please try again later.' }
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

module.exports = { sensitiveLimiter, authLimiter, otpRequestLimiter, wsTicketLimiter };

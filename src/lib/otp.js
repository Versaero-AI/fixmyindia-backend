// src/lib/otp.js
// OTP generation + phone normalisation. Extracted from auth routes so it can
// be unit-tested and reused (login + re-enable flows share these).
const crypto = require('crypto');

const OTP_TTL_MS = 5 * 60 * 1000;  // OTPs expire after 5 minutes
const MAX_OTP_ATTEMPTS = 5;        // brute-force protection per OTP
const MAX_STORE_SIZE = 10000;      // prevent unbounded memory growth

/**
 * Normalise Indian phone numbers: strips +91 / 0 prefix, validates 10 digits
 * starting 6-9. Returns null when the input is not a plausible mobile number.
 */
function normalizePhone(raw) {
  if (typeof raw !== 'string') return null;
  let p = raw.replace(/[\s\-().]/g, '');
  if (p.startsWith('+91')) p = p.slice(3);
  else if (p.startsWith('91') && p.length === 12) p = p.slice(2);
  if (p.startsWith('0') && p.length === 11) p = p.slice(1);
  if (!/^[6-9]\d{9}$/.test(p)) return null;
  return p;
}

/** Cryptographically secure 6-digit OTP (Math.random is not CSPRNG). */
function generateOtp() {
  return crypto.randomInt(100000, 1000000).toString();
}

function isExpired(record) {
  return !record || Date.now() - record.createdAt > OTP_TTL_MS;
}

/**
 * Drop expired entries so the stores can't grow forever; if still oversized
 * after pruning (all fresh), drop the oldest entries.
 */
function pruneStore(store) {
  if (store.size < MAX_STORE_SIZE) return;
  for (const [key, record] of store) {
    if (isExpired(record)) store.delete(key);
  }
  if (store.size >= MAX_STORE_SIZE) {
    const excess = store.size - MAX_STORE_SIZE;
    let i = 0;
    for (const key of store.keys()) {
      if (i++ >= excess) break;
      store.delete(key);
    }
  }
}

/**
 * Validate a submitted OTP against a stored record.
 * @returns {{ok: boolean, reason?: 'missing'|'expired'|'locked'|'mismatch'}}
 *   Mutates record.attempts on mismatch and reports 'locked' once the limit
 *   is reached (caller should then delete the record).
 */
function checkOtp(record, submitted) {
  if (isExpired(record)) return { ok: false, reason: 'expired' };
  if (record.otp !== String(submitted)) {
    record.attempts += 1;
    if (record.attempts >= MAX_OTP_ATTEMPTS) return { ok: false, reason: 'locked' };
    return { ok: false, reason: 'mismatch' };
  }
  return { ok: true };
}

module.exports = {
  OTP_TTL_MS,
  MAX_OTP_ATTEMPTS,
  MAX_STORE_SIZE,
  normalizePhone,
  generateOtp,
  isExpired,
  pruneStore,
  checkOtp
};

// src/modules/auth/auth.routes.js
const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const prisma = require('../../config/prisma');
const whatsapp = require('../../services/whatsapp');
const { normalizePhone, generateOtp } = require('../../lib/otp');
const { issueOtp, verifyOtp, OtpStoreUnavailable } = require('../../lib/otpStore');
const { bodyLimit } = require('../../lib/validators');

// R-9 (Phase 2): OTP payloads are tiny ({ phone } / { phone, otp }); the
// global 10 MB JSON parser stays as the outer bound, these routes refuse
// oversized declared bodies with 413 before parsing matters.
const OTP_BODY_LIMIT = 4 * 1024;

// OTP persistence lives in src/lib/otpStore.js: Redis (shared, HMAC'd,
// atomic) in production, an identical process-local store in development.
// Every endpoint below fails CLOSED with 503 when the store is unavailable —
// it never falls back to a per-process store and never treats an unchecked
// code as verified.

// Only log OTPs outside production — logs are often shipped to third parties.
// The phone is ALWAYS masked (even in dev): the raw number is personal data
// (OBS-03/PRIV-07) and must never reach a log line. The OTP itself is echoed
// in development/test only — that line is the development delivery channel
// (no WhatsApp bridge in dev) and is asserted by the test suite; production
// never prints it.
const log = require('../../lib/logger');

function maskPhone(phone) {
  const s = String(phone || '');
  return s.length >= 4 ? `***${s.slice(-4)}` : '***';
}

function logFallbackOtp(kind, phone, otp) {
  if (process.env.NODE_ENV === 'production') {
    log.error({ mod: 'otp' }, `${kind} delivery failed for ${maskPhone(phone)} — OTP not logged (production)`);
    return;
  }
  log.info({ mod: 'otp' }, `(FALLBACK) ${kind} OTP for ${maskPhone(phone)}: ${otp}`);
}

/** Fail-closed response for an unusable OTP store (never a silent fallback). */
function storeUnavailable(res, err) {
  // OtpStoreUnavailable wraps every expected store failure (disconnect,
  // timeout, missing key material). Anything else is logged distinctly so an
  // unexpected bug is never mistaken for a Redis blip.
  const expected = err instanceof OtpStoreUnavailable;
  log.error({ mod: 'otp' }, 'store unavailable:', expected ? err.code : 'unexpected', err && err.name);
  return res.status(503).json({ error: 'Service temporarily unavailable' });
}

function issueToken(user) {
  const roles = ['USER'];
  if (user.role === 'moderator') roles.push('MODERATOR');
  if (user.role === 'support') roles.push('SUPPORT');
  if (user.role === 'govt') roles.push('GOVT');
  if (user.role === 'admin') {
    roles.push('MODERATOR', 'SUPPORT', 'GOVT', 'ADMIN');
  }
  return jwt.sign(
    { id: user.id, phone: user.phone, roles },
    process.env.JWT_SECRET,
    { expiresIn: '30d' }
  );
}

// Look up by normalized phone first, then by the raw input — legacy rows may
// store "+91..." / "0..." formats, and we must not create a duplicate account.
function findUserByPhone(phone, rawPhone) {
  return prisma.user.findFirst({
    where: { phone: { in: [phone, rawPhone].filter(Boolean) } }
  });
}

// Race-safe find-or-create (Phase 2 finding DB-03): two concurrent first
// logins for the same number both miss the find and both attempt to create.
// The loser gets P2002 (User.phone is @unique) and RE-FETCHES the winner's
// row instead of failing the login with a 500. `client` is injectable so the
// race path is unit-testable without a real database.
async function findOrCreateUserByPhone(phone, rawPhone, client = prisma) {
  const where = { phone: { in: [phone, rawPhone].filter(Boolean) } };

  const existing = await client.user.findFirst({ where });
  if (existing) return existing;

  try {
    return await client.user.create({
      data: {
        phone,
        displayName: `User${phone.slice(-4)}`
      }
    });
  } catch (err) {
    if (err && err.code === 'P2002') {
      // Another request created the row between our find and our create.
      const winner = await client.user.findFirst({ where });
      if (winner) return winner;
    }
    throw err;
  }
}

// ---------- LOGIN OTP FLOW ----------

// POST /auth/request-otp { phone }
router.post('/request-otp', bodyLimit(OTP_BODY_LIMIT), async (req, res) => {
  const phone = normalizePhone(req.body?.phone);
  if (!phone) {
    return res.status(400).json({ error: 'Invalid phone number' });
  }

  const otp = generateOtp();

  // Persist BEFORE attempting delivery: the code must be verifiable by any
  // instance, and the per-phone throttle must be applied atomically.
  let issued;
  try {
    issued = await issueOtp('login', phone, otp);
  } catch (err) {
    return storeUnavailable(res, err);
  }
  if (!issued.ok) {
    // Throttled: refuse instead of sending yet another message (and instead
    // of overwriting the code the user is about to type).
    const retryAfter = Math.max(1, Math.ceil((issued.retryAfterMs || 0) / 1000));
    res.setHeader('Retry-After', String(retryAfter));
    return res.status(429).json({ error: 'Please wait before requesting another code' });
  }

  try {
    const sent = await whatsapp.sendOtpViaWhatsApp(phone, otp);
    if (!sent) {
      logFallbackOtp('LOGIN', phone, otp);
    }
  } catch (err) {
    log.error({ mod: 'auth' }, 'Error sending WA OTP:', err);
    logFallbackOtp('LOGIN', phone, otp);
  }

  res.json({ success: true });
});

// POST /auth/verify-otp { phone, otp }
router.post('/verify-otp', bodyLimit(OTP_BODY_LIMIT), async (req, res) => {
  const phone = normalizePhone(req.body?.phone);
  const otp = req.body?.otp != null ? String(req.body.otp).trim() : '';

  if (!phone || !otp) {
    return res.status(400).json({ error: 'Phone & OTP required' });
  }

  let result;
  try {
    result = await verifyOtp('login', phone, otp);
  } catch (err) {
    // Fail CLOSED: an unreachable store must never look like a wrong code
    // (that would let a caller burn the attempt budget) nor like a pass.
    return storeUnavailable(res, err);
  }

  if (!result.ok) {
    if (result.reason === 'expired') {
      return res.status(400).json({ error: 'OTP expired, please request a new one' });
    }
    if (result.reason === 'locked') {
      return res.status(429).json({ error: 'Too many wrong attempts, please request a new OTP' });
    }
    return res.status(400).json({ error: 'Invalid OTP' });
  }

  // Race-safe: concurrent first logins converge on exactly one User row
  // (DB-03) instead of one request failing with a 500.
  let user = await findOrCreateUserByPhone(phone, req.body?.phone);

  if (['banned', 'deleted'].includes(user.status)) {
    return res.status(403).json({ error: 'Account blocked. Contact support.' });
  }

  if (user.status === 'suspended') {
    return res.status(403).json({ error: 'Account suspended' });
  }

  if (user.status === 'disabled') {
    return res.status(403).json({
      error: 'Account temporarily disabled. Use re-enable flow.'
    });
  }

  res.json({ token: issueToken(user), user });
});

// ---------- RE-ENABLE FLOW (FOR DISABLED ACCOUNTS) ----------

// POST /auth/enable-request-otp { phone }
//
// API-08 (Phase 2): this endpoint used to answer 404 (unknown phone),
// 400 (account not disabled) or 403 (banned) BEFORE issuing anything —
// an account-existence-and-state oracle. The response is now constant:
// every syntactically valid number gets the same `200 { success: true }`,
// and the per-number OTP throttle runs for ALL numbers (it used to apply
// only after the existence check). State is revealed only POST-OTP in
// /auth/enable-verify, which the caller can only reach by receiving the
// code — and the code is delivered ONLY for `disabled` accounts, so the
// flow stays meaningful for its legitimate users while unknown/active/
// banned numbers are indistinguishable from the outside.
router.post('/enable-request-otp', bodyLimit(OTP_BODY_LIMIT), async (req, res) => {
  const phone = normalizePhone(req.body?.phone);
  if (!phone) {
    return res.status(400).json({ error: 'Invalid phone number' });
  }

  const otp = generateOtp();

  // Issue (and throttle) FIRST, for every number — uniform cost and
  // uniform 429/503 outcomes regardless of account state.
  let issued;
  try {
    issued = await issueOtp('enable', phone, otp);
  } catch (err) {
    return storeUnavailable(res, err);
  }
  if (!issued.ok) {
    const retryAfter = Math.max(1, Math.ceil((issued.retryAfterMs || 0) / 1000));
    res.setHeader('Retry-After', String(retryAfter));
    return res.status(429).json({ error: 'Please wait before requesting another code' });
  }

  // Delivery decision only — never reflected in the response. Lookup errors
  // must not turn into a distinguishable status either: an unexpected DB
  // failure is logged and treated as "no delivery" (the caller still gets
  // the constant 200; enable-verify will fail closed for them).
  let shouldDeliver = false;
  try {
    const user = await findUserByPhone(phone, req.body?.phone);
    shouldDeliver = !!user && user.status === 'disabled';
  } catch (err) {
    log.error({ mod: 'auth', reqId: req.id }, 'enable-request-otp lookup failed:', err);
  }

  if (shouldDeliver) {
    try {
      const sent = await whatsapp.sendOtpViaWhatsApp(phone, otp);
      if (!sent) {
        logFallbackOtp('ENABLE', phone, otp);
      }
    } catch (err) {
      log.error({ mod: 'auth' }, 'Error sending WA ENABLE OTP:', err);
      logFallbackOtp('ENABLE', phone, otp);
    }
  }

  res.json({ success: true });
});

// POST /auth/enable-verify { phone, otp }
router.post('/enable-verify', bodyLimit(OTP_BODY_LIMIT), async (req, res) => {
  const phone = normalizePhone(req.body?.phone);
  const otp = req.body?.otp != null ? String(req.body.otp).trim() : '';

  if (!phone || !otp) {
    return res.status(400).json({ error: 'Phone & OTP required' });
  }

  let result;
  try {
    result = await verifyOtp('enable', phone, otp);
  } catch (err) {
    return storeUnavailable(res, err);
  }

  if (!result.ok) {
    if (result.reason === 'expired') {
      return res.status(400).json({ error: 'OTP expired, please request a new one' });
    }
    if (result.reason === 'locked') {
      return res.status(429).json({ error: 'Too many wrong attempts, please request a new OTP' });
    }
    return res.status(400).json({ error: 'Invalid OTP' });
  }

  let user = await findUserByPhone(phone, req.body?.phone);

  if (!user) {
    return res.status(404).json({ error: 'User not found' });
  }

  if (['banned', 'deleted'].includes(user.status)) {
    return res.status(403).json({ error: 'Account blocked. Contact support.' });
  }

  // ✅ Re-enable here
  if (user.status !== 'disabled') {
    return res
      .status(400)
      .json({ error: 'Account is not disabled. Use normal login.' });
  }

  user = await prisma.user.update({
    where: { id: user.id },
    data: {
      status: 'active',
      disabledAt: null
    }
  });

  // After re-enabling, also log them in (issue fresh token)
  res.json({ success: true, token: issueToken(user), user });
});

// ---------- SIMPLE INFO ----------

router.get('/me', (req, res) => {
  res.json({
    message: 'Use Authorization: Bearer <token> with protected endpoints.'
  });
});

module.exports = router;
// Exported for unit tests (DB-03 race path) — the router itself is unchanged.
module.exports.findOrCreateUserByPhone = findOrCreateUserByPhone;

// src/modules/auth/auth.routes.js
const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const prisma = require('../../config/prisma');
const whatsapp = require('../../services/whatsapp');
const { normalizePhone, generateOtp } = require('../../lib/otp');
const { issueOtp, verifyOtp, OtpStoreUnavailable } = require('../../lib/otpStore');

// OTP persistence lives in src/lib/otpStore.js: Redis (shared, HMAC'd,
// atomic) in production, an identical process-local store in development.
// Every endpoint below fails CLOSED with 503 when the store is unavailable —
// it never falls back to a per-process store and never treats an unchecked
// code as verified.

// Only log OTPs outside production — logs are often shipped to third parties
function logFallbackOtp(kind, phone, otp) {
  if (process.env.NODE_ENV === 'production') {
    console.error(`[otp] ${kind} delivery failed for ${phone} — OTP not logged (production)`);
    return;
  }
  console.log(`(FALLBACK) ${kind} OTP for ${phone}: ${otp}`);
}

/** Fail-closed response for an unusable OTP store (never a silent fallback). */
function storeUnavailable(res, err) {
  // OtpStoreUnavailable wraps every expected store failure (disconnect,
  // timeout, missing key material). Anything else is logged distinctly so an
  // unexpected bug is never mistaken for a Redis blip.
  const expected = err instanceof OtpStoreUnavailable;
  console.error('[otp] store unavailable:', expected ? err.code : 'unexpected', err && err.name);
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

// ---------- LOGIN OTP FLOW ----------

// POST /auth/request-otp { phone }
router.post('/request-otp', async (req, res) => {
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
    console.error('Error sending WA OTP:', err);
    logFallbackOtp('LOGIN', phone, otp);
  }

  res.json({ success: true });
});

// POST /auth/verify-otp { phone, otp }
router.post('/verify-otp', async (req, res) => {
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

  let user = await findUserByPhone(phone, req.body?.phone);

  if (!user) {
    user = await prisma.user.create({
      data: {
        phone,
        displayName: `User${phone.slice(-4)}`
      }
    });
  }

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
router.post('/enable-request-otp', async (req, res) => {
  const phone = normalizePhone(req.body?.phone);
  if (!phone) {
    return res.status(400).json({ error: 'Invalid phone number' });
  }

  const user = await findUserByPhone(phone, req.body?.phone);

  if (!user) {
    return res.status(404).json({ error: 'User not found' });
  }

  if (['banned', 'deleted'].includes(user.status)) {
    return res.status(403).json({ error: 'Account blocked. Contact support.' });
  }

  if (user.status !== 'disabled') {
    return res
      .status(400)
      .json({ error: 'Account is not disabled. Use normal login.' });
  }

  const otp = generateOtp();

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

  try {
    const sent = await whatsapp.sendOtpViaWhatsApp(phone, otp);
    if (!sent) {
      logFallbackOtp('ENABLE', phone, otp);
    }
  } catch (err) {
    console.error('Error sending WA ENABLE OTP:', err);
    logFallbackOtp('ENABLE', phone, otp);
  }

  res.json({ success: true });
});

// POST /auth/enable-verify { phone, otp }
router.post('/enable-verify', async (req, res) => {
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

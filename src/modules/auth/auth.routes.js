// src/modules/auth/auth.routes.js
const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const prisma = require('../../config/prisma');
const whatsapp = require('../../services/whatsapp');
const { normalizePhone, generateOtp, pruneStore, checkOtp } = require('../../lib/otp');

// In-memory OTP stores (dev only — use Redis for multi-instance deployments)
// phone -> { otp, createdAt, attempts }
const loginOtpStore = new Map();
const enableOtpStore = new Map();

// Only log OTPs outside production — logs are often shipped to third parties
function logFallbackOtp(kind, phone, otp) {
  if (process.env.NODE_ENV === 'production') {
    console.error(`[otp] ${kind} delivery failed for ${phone} — OTP not logged (production)`);
    return;
  }
  console.log(`(FALLBACK) ${kind} OTP for ${phone}: ${otp}`);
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
  pruneStore(loginOtpStore);
  loginOtpStore.set(phone, { otp, createdAt: Date.now(), attempts: 0 });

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

  const record = loginOtpStore.get(phone);

  const result = checkOtp(record, otp);
  if (!result.ok) {
    if (result.reason === 'expired') {
      loginOtpStore.delete(phone);
      return res.status(400).json({ error: 'OTP expired, please request a new one' });
    }
    if (result.reason === 'locked') {
      loginOtpStore.delete(phone);
      return res.status(429).json({ error: 'Too many wrong attempts, please request a new OTP' });
    }
    return res.status(400).json({ error: 'Invalid OTP' });
  }

  loginOtpStore.delete(phone);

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
  pruneStore(enableOtpStore);
  enableOtpStore.set(phone, {
    otp,
    createdAt: Date.now(),
    attempts: 0
  });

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

  const record = enableOtpStore.get(phone);

  const result = checkOtp(record, otp);
  if (!result.ok) {
    if (result.reason === 'expired') {
      enableOtpStore.delete(phone);
      return res.status(400).json({ error: 'OTP expired, please request a new one' });
    }
    if (result.reason === 'locked') {
      enableOtpStore.delete(phone);
      return res.status(429).json({ error: 'Too many wrong attempts, please request a new OTP' });
    }
    return res.status(400).json({ error: 'Invalid OTP' });
  }

  enableOtpStore.delete(phone);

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

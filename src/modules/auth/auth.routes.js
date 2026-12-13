// src/modules/auth/auth.routes.js
const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const prisma = require('../../config/prisma');
const whatsapp = require('../../services/whatsapp');

// In-memory OTP stores (dev only — use Redis for multi-instance deployments)
// phone -> { otp, createdAt, attempts }
const loginOtpStore = new Map();
const enableOtpStore = new Map();

const OTP_TTL_MS = 5 * 60 * 1000;        // OTPs expire after 5 minutes
const MAX_OTP_ATTEMPTS = 5;              // brute-force protection per OTP
const MAX_STORE_SIZE = 10000;            // prevent unbounded memory growth

// Normalise Indian phone numbers: strips +91 / 0 prefix, validates 10 digits starting 6-9
function normalizePhone(raw) {
  if (typeof raw !== 'string') return null;
  let p = raw.replace(/[\s\-().]/g, '');
  if (p.startsWith('+91')) p = p.slice(3);
  else if (p.startsWith('91') && p.length === 12) p = p.slice(2);
  if (p.startsWith('0') && p.length === 11) p = p.slice(1);
  if (!/^[6-9]\d{9}$/.test(p)) return null;
  return p;
}

// Cryptographically secure 6-digit OTP (Math.random is not CSPRNG)
function generateOtp() {
  return crypto.randomInt(100000, 1000000).toString();
}

// Only log OTPs outside production — logs are often shipped to third parties
function logFallbackOtp(kind, phone, otp) {
  if (process.env.NODE_ENV === 'production') {
    console.error(`[otp] ${kind} delivery failed for ${phone} — OTP not logged (production)`);
    return;
  }
  console.log(`(FALLBACK) ${kind} OTP for ${phone}: ${otp}`);
}

function isExpired(record) {
  return !record || Date.now() - record.createdAt > OTP_TTL_MS;
}

// Drop expired entries so the stores can't grow forever
function pruneStore(store) {
  if (store.size < MAX_STORE_SIZE) return;
  for (const [key, record] of store) {
    if (isExpired(record)) store.delete(key);
  }
  // Still oversized after pruning (all fresh) — drop oldest entries
  if (store.size >= MAX_STORE_SIZE) {
    const excess = store.size - MAX_STORE_SIZE;
    let i = 0;
    for (const key of store.keys()) {
      if (i++ >= excess) break;
      store.delete(key);
    }
  }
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

  if (isExpired(record)) {
    loginOtpStore.delete(phone);
    return res.status(400).json({ error: 'OTP expired, please request a new one' });
  }

  // Count every failed attempt; wipe the OTP after too many guesses
  if (record.otp !== otp) {
    record.attempts += 1;
    if (record.attempts >= MAX_OTP_ATTEMPTS) {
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

  if (isExpired(record)) {
    enableOtpStore.delete(phone);
    return res.status(400).json({ error: 'OTP expired, please request a new one' });
  }

  if (record.otp !== otp) {
    record.attempts += 1;
    if (record.attempts >= MAX_OTP_ATTEMPTS) {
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

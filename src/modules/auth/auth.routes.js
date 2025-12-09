// src/modules/auth/auth.routes.js
const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const prisma = require('../../config/prisma');
const whatsapp = require('../../services/whatsapp');

// In-memory OTP stores (dev only)
const loginOtpStore = new Map();   // phone -> otp
const enableOtpStore = new Map();  // phone -> { otp, createdAt }

// ---------- LOGIN OTP FLOW ----------

// POST /auth/request-otp { phone }
router.post('/request-otp', async (req, res) => {
  const { phone } = req.body;
  if (!phone) {
    return res.status(400).json({ error: 'Phone required' });
  }

  const otp = Math.floor(100000 + Math.random() * 900000).toString();
  loginOtpStore.set(phone, otp);

  try {
    const sent = await whatsapp.sendOtpViaWhatsApp(phone, otp);
    if (!sent) {
      console.log(`(FALLBACK) LOGIN OTP for ${phone}: ${otp}`);
    }
  } catch (err) {
    console.error('Error sending WA OTP:', err);
    console.log(`(FALLBACK) LOGIN OTP for ${phone}: ${otp}`);
  }

  res.json({ success: true });
});

// POST /auth/verify-otp { phone, otp }
router.post('/verify-otp', async (req, res) => {
  const { phone, otp } = req.body;

  if (!phone || !otp) {
    return res.status(400).json({ error: 'Phone & OTP required' });
  }

  const stored = loginOtpStore.get(phone);
  if (!stored || stored !== otp) {
    return res.status(400).json({ error: 'Invalid OTP' });
  }

  loginOtpStore.delete(phone);

  let user = await prisma.user.findUnique({
    where: { phone }
  });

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

  const roles = ['USER'];
  if (user.role === 'moderator') roles.push('MODERATOR');
  if (user.role === 'support') roles.push('SUPPORT');
  if (user.role === 'govt') roles.push('GOVT');
  if (user.role === 'admin') {
    roles.push('MODERATOR', 'SUPPORT', 'GOVT', 'ADMIN');
  }

  const token = jwt.sign(
    { id: user.id, phone: user.phone, roles },
    process.env.JWT_SECRET,
    { expiresIn: '30d' }
  );

  res.json({ token, user });
});

// ---------- RE-ENABLE FLOW (FOR DISABLED ACCOUNTS) ----------

// POST /auth/enable-request-otp { phone }
router.post('/enable-request-otp', async (req, res) => {
  const { phone } = req.body;
  if (!phone) {
    return res.status(400).json({ error: 'Phone required' });
  }

  const user = await prisma.user.findUnique({
    where: { phone }
  });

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

  const otp = Math.floor(100000 + Math.random() * 900000).toString();
  enableOtpStore.set(phone, {
    otp,
    createdAt: Date.now()
  });

  try {
    const sent = await whatsapp.sendOtpViaWhatsApp(phone, otp);
    if (!sent) {
      console.log(`(FALLBACK) ENABLE OTP for ${phone}: ${otp}`);
    }
  } catch (err) {
    console.error('Error sending WA ENABLE OTP:', err);
    console.log(`(FALLBACK) ENABLE OTP for ${phone}: ${otp}`);
  }

  res.json({ success: true });
});

// POST /auth/enable-verify { phone, otp }
router.post('/enable-verify', async (req, res) => {
  const { phone, otp } = req.body || {};

  if (!phone || !otp) {
    return res.status(400).json({ error: 'Phone & OTP required' });
  }

  const record = enableOtpStore.get(phone);

  if (!record || record.otp !== otp) {
    return res.status(400).json({ error: 'Invalid OTP' });
  }

  const TEN_MIN = 10 * 60 * 1000;
  if (Date.now() - record.createdAt > TEN_MIN) {
    enableOtpStore.delete(phone);
    return res.status(400).json({ error: 'OTP expired' });
  }

  enableOtpStore.delete(phone);

  let user = await prisma.user.findUnique({
    where: { phone }
  });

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
  const roles = ['USER'];
  if (user.role === 'moderator') roles.push('MODERATOR');
  if (user.role === 'support') roles.push('SUPPORT');
  if (user.role === 'govt') roles.push('GOVT');
  if (user.role === 'admin') {
    roles.push('MODERATOR', 'SUPPORT', 'GOVT', 'ADMIN');
  }

  const token = jwt.sign(
    { id: user.id, phone: user.phone, roles },
    process.env.JWT_SECRET,
    { expiresIn: '30d' }
  );

  res.json({ success: true, token, user });
});

// ---------- SIMPLE INFO ----------

router.get('/me', (req, res) => {
  res.json({
    message: 'Use Authorization: Bearer <token> with protected endpoints.'
  });
});

module.exports = router;

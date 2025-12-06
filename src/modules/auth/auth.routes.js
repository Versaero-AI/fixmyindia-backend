// src/modules/auth/auth.routes.js
const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const prisma = require('../../config/prisma');

// VERY SIMPLE in-memory OTP store for dev only
// NOTE: For production, store in DB or Redis with expiry.
const otpStore = new Map();

// POST /auth/request-otp { phone }
router.post('/request-otp', async (req, res) => {
  const { phone } = req.body;
  if (!phone) {
    return res.status(400).json({ error: 'Phone required' });
  }

  const otp = Math.floor(100000 + Math.random() * 900000).toString();
  otpStore.set(phone, otp);

  // For now just log it in console
  console.log(`DEV OTP for ${phone}: ${otp}`);

  // Later: integrate SMS provider
  res.json({ success: true });
});

// POST /auth/verify-otp { phone, otp }
router.post('/verify-otp', async (req, res) => {
  const { phone, otp } = req.body;
  if (!phone || !otp) {
    return res.status(400).json({ error: 'Phone & OTP required' });
  }

  const stored = otpStore.get(phone);
  if (!stored || stored !== otp) {
    return res.status(400).json({ error: 'Invalid OTP' });
  }

  // one-time use
  otpStore.delete(phone);

  // find or create user
  let user = await prisma.user.findUnique({
    where: { phone }
  });

  if (!user) {
    user = await prisma.user.create({
      data: {
        phone,
        displayName: `User${phone.slice(-4)}`
        // role defaults to "user" from Prisma schema
      }
    });
  }

  // If user is banned/deleted/disabled, block login immediately
  if (['banned', 'deleted'].includes(user.status)) {
    return res.status(403).json({ error: 'Account blocked. Contact support.' });
  }
  if (user.status === 'disabled') {
    return res.status(403).json({ error: 'Account temporarily disabled.' });
  }

  // Build roles array for JWT based on user.role (string in DB)
  const roles = ['USER'];
  if (user.role === 'moderator') roles.push('MODERATOR');
  if (user.role === 'support') roles.push('SUPPORT');
  if (user.role === 'govt') roles.push('GOVT');
  if (user.role === 'admin') {
    roles.push('MODERATOR', 'SUPPORT', 'GOVT', 'ADMIN');
  }

  const token = jwt.sign(
    {
      id: user.id,
      phone: user.phone,
      roles
    },
    process.env.JWT_SECRET,
    { expiresIn: '30d' }
  );

  res.json({ token, user });
});

// GET /auth/me
// Just a helper to tell clients how to use auth
router.get('/me', (req, res) => {
  res.json({
    message: 'Use Authorization: Bearer <token> with protected endpoints.'
  });
});

module.exports = router;

// src/modules/devices/device.routes.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired } = require('../../middleware/auth');
const log = require('../../lib/logger');

/**
 * POST /devices/register
 * body: { deviceId, clientId?, deviceLabel?, capabilities? }
 */
router.post('/register', authRequired, async (req, res) => {
  const userId = req.user.id;
  const { deviceId, clientId, deviceLabel, capabilities } = req.body || {};

  if (!deviceId) {
    return res.status(400).json({ error: 'deviceId is required' });
  }

  try {
    const now = new Date();

    // Upsert device. Use the field names that exist in your Prisma schema.
    const device = await prisma.device.upsert({
      where: { id: deviceId },
      update: {
        userId,
        clientId: clientId ?? null,
        deviceLabel: deviceLabel ?? null,
        capabilities: capabilities ?? null, // assumes Json field in schema
        lastSeenAt: now,
        connected: true
      },
      create: {
        id: deviceId,
        userId,
        clientId: clientId ?? null,
        deviceLabel: deviceLabel ?? null,
        capabilities: capabilities ?? null,
        lastSeenAt: now,
        connected: true
      }
    });

    return res.json({ ok: true, device });
  } catch (err) {
    log.error({ mod: 'device' }, 'Device register error:', err);

    // Helpful dev-time response: include prisma error message if present
    if (err && err.code && process.env.NODE_ENV !== 'production') {
      return res.status(500).json({ error: 'Server error', detail: err.message });
    }

    return res.status(500).json({ error: 'Server error' });
  }
});

// POST /devices/unregister { deviceId }
router.post('/unregister', authRequired, async (req, res) => {
  const userId = req.user.id;
  const { deviceId } = req.body || {};
  if (!deviceId) return res.status(400).json({ error: 'deviceId is required' });

  try {
    await prisma.device.updateMany({
      where: { id: deviceId, userId },
      data: { connected: false, lastSeenAt: new Date() }
    });
    return res.json({ ok: true });
  } catch (err) {
    log.error({ mod: 'device' }, 'device unregister error', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;

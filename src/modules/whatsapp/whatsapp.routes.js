// src/modules/whatsapp/whatsapp.routes.js
const express = require('express');
const router = express.Router();
const { authRequired, requireRole } = require('../../middleware/auth');
const wa = require('../../services/whatsapp');
const log = require('../../lib/logger');

// GET /whatsapp/admin/status
router.get(
  '/admin/status',
  authRequired,
  requireRole('admin'),
  (req, res) => {
    return res.json(wa.getStatus());
  }
);

// POST /whatsapp/admin/reset
// Use this when status is needs_pairing / error / first time
router.post(
  '/admin/reset',
  authRequired,
  requireRole('admin'),
  async (req, res) => {
    try {
      await wa.resetSession(req.user.id);
      return res.json({ success: true });
    } catch (err) {
      log.error({ mod: 'whatsapp' }, 'Error resetting WA session:', err);
      return res.status(500).json({ error: 'Failed to reset WA session' });
    }
  }
);

// GET /whatsapp/admin/qr
// Returns current QR string for admin to render as QR image
router.get(
  '/admin/qr',
  authRequired,
  requireRole('admin'),
  (req, res) => {
    const qr = wa.getQR();
    if (!qr) {
      return res.status(404).json({ error: 'No QR available yet' });
    }
    return res.json({ qr });
  }
);

module.exports = router;

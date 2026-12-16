// src/modules/notifications/notification.routes.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired } = require('../../middleware/auth');
const { parsePagination } = require('../../lib/pagination');
const { notificationWriteLimiter } = require('../../middleware/rateLimit');
const log = require('../../lib/logger');

// GET /notifications?unreadOnly=true&limit=&offset=
router.get('/', authRequired, async (req, res) => {
  const userId = req.user.id;
  const { unreadOnly = 'false' } = req.query;

  const page = parsePagination(req.query, { defaultLimit: 50 });
  if (!page.ok) return res.status(400).json({ error: page.error });

  const where = { userId };
  if (String(unreadOnly).toLowerCase() === 'true') {
    where.isRead = false;
  }

  try {
    const notifications = await prisma.notification.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: page.limit,
      skip: page.offset,
    });

    res.json(notifications);
  } catch (err) {
    log.error({ mod: 'notification' }, 'Error listing notifications:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /notifications/count
router.get('/count', authRequired, async (req, res) => {
  const userId = req.user.id;

  try {
    const count = await prisma.notification.count({
      where: { userId, isRead: false },
    });

    res.json({ unread: count });
  } catch (err) {
    log.error({ mod: 'notification' }, 'Error counting notifications:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /notifications/mark-read  { ids?: [id1,id2,...] }
// notificationWriteLimiter: per-USER write budget (API-07) — 120/min, after
// auth (keyed by account).
router.post('/mark-read', authRequired, notificationWriteLimiter, async (req, res) => {
  const userId = req.user.id;
  const { ids } = req.body || {};  // ✅ safe destructure if body is undefined

  const where = { userId, isRead: false };
  if (Array.isArray(ids) && ids.length > 0) {
    where.id = { in: ids };
  }

  try {
    const result = await prisma.notification.updateMany({
      where,
      data: {
        isRead: true,
        readAt: new Date(),
      },
    });

    res.json({ updated: result.count });
  } catch (err) {
    log.error({ mod: 'notification' }, 'Error marking notifications read:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;

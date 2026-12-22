// src/modules/notifications/notification.routes.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired } = require('../../middleware/auth');
const { parsePagination } = require('../../lib/pagination');
const { notificationWriteLimiter } = require('../../middleware/rateLimit');
const log = require('../../lib/logger');

const MAX_MARK_READ_IDS = 500;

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
    const actorIds = Array.from(new Set(notifications
      .map((item) => item.data && typeof item.data === 'object' ? item.data.actorId : null)
      .filter((id) => typeof id === 'string' && id.length > 0)));
    const actors = actorIds.length ? await prisma.user.findMany({
      where: { id: { in: actorIds }, status: 'active' },
      select: { id: true, username: true, displayName: true, avatarPath: true },
    }) : [];
    const actorById = new Map(actors.map((actor) => [actor.id, actor]));
    res.json(notifications.map((item) => {
      const actorId = item.data && typeof item.data === 'object' ? item.data.actorId : null;
      return { ...item, actor: actorId ? actorById.get(actorId) || null : null };
    }));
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
  if (req.body !== undefined && req.body !== null &&
      (typeof req.body !== 'object' || Array.isArray(req.body))) {
    return res.status(400).json({ error: 'Request body must be a JSON object' });
  }
  const { ids } = req.body || {};

  const where = { userId, isRead: false };
  if (ids !== undefined) {
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ error: 'ids must be a non-empty array when provided' });
    }
    if (ids.length > MAX_MARK_READ_IDS) {
      return res.status(400).json({ error: 'Too many notification IDs; maximum is 500' });
    }
    if (ids.some((id) => typeof id !== 'string' || id.length < 1 || id.length > 128)) {
      return res.status(400).json({ error: 'Each notification ID must be a string of 1–128 characters' });
    }
    where.id = { in: Array.from(new Set(ids)) };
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

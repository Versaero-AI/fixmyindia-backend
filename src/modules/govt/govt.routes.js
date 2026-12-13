// src/modules/govt/govt.routes.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired, requireRole } = require('../../middleware/auth');
const { enqueue, TX_OPTIONS } = require('../../lib/events/outbox');
const { formatScope } = require('../../lib/events/scopes');
const { createAndPushNotifications } = require('../notifications/service');

// Middleware: only govt (or admin) users
function govtOnly(req, res, next) {
  if (
    req.user &&
    (req.user.roles.includes('GOVT') || req.user.roles.includes('ADMIN'))
  ) {
    return next();
  }
  return res.status(403).json({ error: 'Govt access only' });
}

// GET /govt/posts?state=&district=&status=&limit=&offset=
router.get('/posts', authRequired, govtOnly, async (req, res) => {
  const {
    state,
    district,
    status = 'active',
    govtStatus,
    limit = 50,
    offset = 0
  } = req.query;

  const where = {};

  if (state) where.state = state;
  if (district) where.district = district;
  if (status) where.status = status;
  if (govtStatus) where.govtStatus = govtStatus;

  try {
    const posts = await prisma.post.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: Number(limit),
      skip: Number(offset),
      include: {
        _count: {
          select: { votes: true, comments: true }
        }
      }
    });

    res.json(posts);
  } catch (err) {
    console.error('Error listing govt posts:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /govt/posts/:id/status
// { govtStatus: "acknowledged"|"in_progress"|"resolved"|"rejected", govtNote? }
router.post('/posts/:id/status', authRequired, govtOnly, async (req, res) => {
  const postId = req.params.id;
  const { govtStatus, govtNote } = req.body;

  const allowed = ['acknowledged', 'in_progress', 'resolved', 'rejected'];
  if (!govtStatus || !allowed.includes(govtStatus)) {
    return res.status(400).json({ error: 'Invalid govtStatus' });
  }

  try {
    // Status change, its live event and the owner notification commit in
    // one transaction — officials' updates propagate to citizens exactly
    // once, and never without the row that caused them.
    const post = await prisma.$transaction(async (tx) => {
      const before = await tx.post.findUnique({
        where: { id: postId },
        select: {
          id: true, userId: true, district: true, state: true, govtStatus: true
        }
      });
      if (!before) return null;

      const updated = await tx.post.update({
        where: { id: postId },
        data: {
          govtStatus,
          govtNote: govtNote || null,
          govtStatusUpdatedAt: new Date()
        }
      });

      const scopes = [
        formatScope('report', postId),
        formatScope('district', before.district),
        formatScope('state', before.state)
      ];

      if (govtStatus === 'resolved') {
        await enqueue(tx, {
          type: 'report.resolved',
          actorId: req.user.id,
          entityType: 'post',
          entityId: postId,
          scopes,
          payload: {
            postId,
            govtStatus,
            district: before.district,
            state: before.state,
            resolvedAt: updated.govtStatusUpdatedAt.toISOString()
          }
        });
      } else if (govtStatus === 'rejected') {
        await enqueue(tx, {
          type: 'report.rejected',
          actorId: req.user.id,
          entityType: 'post',
          entityId: postId,
          scopes,
          payload: {
            postId,
            govtStatus,
            district: before.district,
            state: before.state
          }
        });
      } else {
        // acknowledged / in_progress -> generic status change
        await enqueue(tx, {
          type: 'report.status_changed',
          actorId: req.user.id,
          entityType: 'post',
          entityId: postId,
          scopes,
          payload: {
            postId,
            field: 'govtStatus',
            from: before.govtStatus,
            to: govtStatus,
            district: before.district,
            state: before.state
          }
        });
      }

      // Notify post owner through the standard pipeline (same transaction),
      // which also enqueues notification.created for their private channel.
      if (before.userId) {
        await createAndPushNotifications({
          type: 'govt_update',
          actorId: null, // official action — never filtered by block lists
          recipients: [before.userId],
          body: `Government updated status of your issue to "${govtStatus}"`,
          data: {
            postId: updated.id,
            govtStatus,
            govtNote: govtNote || null
          }
        }, tx);
      }

      return updated;
    }, TX_OPTIONS);

    if (!post) return res.status(404).json({ error: 'Post not found' });

    res.json(post);
  } catch (err) {
    console.error('Error updating govt status:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;

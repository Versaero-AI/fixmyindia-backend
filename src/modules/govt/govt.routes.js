// src/modules/govt/govt.routes.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired, requireRole } = require('../../middleware/auth');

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
    const post = await prisma.post.update({
      where: { id: postId },
      data: {
        govtStatus,
        govtNote: govtNote || null,
        govtStatusUpdatedAt: new Date()
      }
    });

    // Notify post owner
    await prisma.notification.create({
      data: {
        userId: post.userId,
        type: 'govt_update',
        message: `Government updated status of your issue to "${govtStatus}"`,
        data: {
          postId: post.id,
          govtStatus,
          govtNote: govtNote || null
        }
      }
    });

    res.json(post);
  } catch (err) {
    console.error('Error updating govt status:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;

// src/modules/moderation/moderation.routes.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired, requireKycVerified , requireRole } = require('../../middleware/auth');

// POST /moderation/report
// { targetType: 'post'|'comment'|'user', targetId, reasonCode, reasonText? }
router.post('/report', authRequired, requireKycVerified, async (req, res) => {
  const reporterId = req.user.id;
  const { targetType, targetId, reasonCode, reasonText } = req.body;

  if (!['post', 'comment', 'user'].includes(targetType)) {
    return res.status(400).json({ error: 'Invalid targetType' });
  }
  if (!targetId || !reasonCode) {
    return res.status(400).json({ error: 'targetId and reasonCode required' });
  }

  try {
    const report = await prisma.report.create({
      data: {
        reporterId,
        targetType,
        targetId,
        reasonCode,
        reasonText: reasonText || null
      }
    });

    res.json(report);
  } catch (err) {
    console.error('Error creating report:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /moderation/reports (later: only for moderators)
router.get('/reports', authRequired, requireRole('MODERATOR'), async (req, res) => {
  try {
    const reports = await prisma.report.findMany({
      where: { status: 'pending' },
      orderBy: { createdAt: 'asc' },
      include: {
        reporter: {
          select: { id: true, phone: true, displayName: true }
        },
        handledBy: {
          select: { id: true, displayName: true }
        }
      }
    });

    res.json(reports);
  } catch (err) {
    console.error('Error listing reports:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /moderation/reports/:id/resolve
// { action: 'approve_post'|'remove_post'|'ban_user', note? }
router.post('/reports/:id/resolve', authRequired, requireRole('MODERATOR'), async (req, res) => {
  const moderatorId = req.user.id;
  const reportId = req.params.id;
  const { action, note } = req.body;

  if (!action) {
    return res.status(400).json({ error: 'action is required' });
  }

  try {
    const report = await prisma.report.findUnique({
      where: { id: reportId }
    });

    if (!report) {
      return res.status(404).json({ error: 'Report not found' });
    }

    let targetUpdated = null;

    // handle basic actions
    if (report.targetType === 'post') {
      if (action === 'approve_post') {
        targetUpdated = await prisma.post.update({
          where: { id: report.targetId },
          data: { status: 'active', reasonRemoved: null }
        });
      } else if (action === 'remove_post') {
        targetUpdated = await prisma.post.update({
          where: { id: report.targetId },
          data: { status: 'removed', reasonRemoved: note || 'Removed by moderator' }
        });
      }
    } else if (report.targetType === 'user') {
      if (action === 'ban_user') {
        targetUpdated = await prisma.user.update({
          where: { id: report.targetId },
          data: { status: 'banned' }
        });
      }
    }

    // create moderation action record
    await prisma.moderationAction.create({
      data: {
        moderatorId,
        targetType: report.targetType,
        targetId: report.targetId,
        action,
        reason: note || ''
      }
    });

    // update report
    const updatedReport = await prisma.report.update({
      where: { id: reportId },
      data: {
        status: 'action_taken',
        handledById: moderatorId,
        handledAt: new Date(),
        actionTaken: action
      }
    });

    res.json({
      report: updatedReport,
      targetUpdated
    });
  } catch (err) {
    console.error('Error resolving report:', err);
    res.status(500).json({ error: 'Server error' });
  }
});


module.exports = router;

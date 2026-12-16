// src/modules/moderation/moderation.routes.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired, requireKycVerified , requireRole } = require('../../middleware/auth');
const log = require('../../lib/logger');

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
    log.error({ mod: 'moderation' }, 'Error creating report:', err);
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
    log.error({ mod: 'moderation' }, 'Error listing reports:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Actions a moderator may take, per reported target type. Anything else is
// refused with 400: an unknown action used to mark the report "handled"
// while changing nothing, and could even record a misleading audit row
// (e.g. "ban_user" against a post report).
const RESOLVE_ACTIONS = {
  post: ['approve_post', 'remove_post'],
  comment: ['remove_comment'],
  user: ['ban_user']
};

// POST /moderation/reports/:id/resolve
// { action: 'approve_post'|'remove_post'|'remove_comment'|'ban_user', note? }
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

    const allowed = RESOLVE_ACTIONS[report.targetType];
    if (!allowed) {
      return res
        .status(400)
        .json({ error: `Unsupported targetType: ${report.targetType}` });
    }
    if (!allowed.includes(action)) {
      return res.status(400).json({
        error: `Invalid action "${action}" for a ${report.targetType} report (allowed: ${allowed.join(', ')})`
      });
    }

    // Resolve atomically: the report is CLAIMED (pending → action_taken)
    // inside the same transaction that applies the target action, so two
    // moderators racing on one report can never both win — the loser's
    // claim matches 0 rows and is refused with 409 — and a failed target
    // update rolls the claim back, leaving the report pending.
    const outcome = await prisma.$transaction(async (tx) => {
      const claim = await tx.report.updateMany({
        where: { id: reportId, status: 'pending' },
        data: {
          status: 'action_taken',
          handledById: moderatorId,
          handledAt: new Date(),
          actionTaken: action
        }
      });
      if (claim.count === 0) {
        return { conflict: true };
      }

      let targetUpdated = null;
      if (report.targetType === 'post') {
        targetUpdated = await tx.post.update({
          where: { id: report.targetId },
          data:
            action === 'approve_post'
              ? { status: 'active', reasonRemoved: null }
              : { status: 'removed', reasonRemoved: note || 'Removed by moderator' }
        });
      } else if (report.targetType === 'comment') {
        targetUpdated = await tx.comment.update({
          where: { id: report.targetId },
          data: { status: 'removed' }
        });
      } else if (report.targetType === 'user') {
        targetUpdated = await tx.user.update({
          where: { id: report.targetId },
          data: { status: 'banned' }
        });
      }

      // create moderation action record (audit trail)
      await tx.moderationAction.create({
        data: {
          moderatorId,
          targetType: report.targetType,
          targetId: report.targetId,
          action,
          reason: note || ''
        }
      });

      const updatedReport = await tx.report.findUnique({
        where: { id: reportId }
      });

      return { report: updatedReport, targetUpdated };
    });

    if (outcome.conflict) {
      return res
        .status(409)
        .json({ error: 'Report has already been resolved' });
    }

    res.json({
      report: outcome.report,
      targetUpdated: outcome.targetUpdated
    });
  } catch (err) {
    if (err && err.code === 'P2025') {
      // The reported target row no longer exists; the whole transaction
      // (including the claim) rolled back, so the report stays pending.
      return res.status(404).json({ error: 'Report target no longer exists' });
    }
    log.error({ mod: 'moderation' }, 'Error resolving report:', err);
    res.status(500).json({ error: 'Server error' });
  }
});


module.exports = router;

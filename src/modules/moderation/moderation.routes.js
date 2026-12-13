// src/modules/moderation/moderation.routes.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired, requireKycVerified , requireRole } = require('../../middleware/auth');
const { enqueue, TX_OPTIONS } = require('../../lib/events/outbox');
const { formatScope } = require('../../lib/events/scopes');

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
    // The report row and the queue event commit together so moderators see
    // every filed report live. reasonText (reporter free text) is stored but
    // never put in the event payload — staff fetch details over REST.
    const report = await prisma.$transaction(async (tx) => {
      const created = await tx.report.create({
        data: {
          reporterId,
          targetType,
          targetId,
          reasonCode,
          reasonText: reasonText || null
        }
      });

      await enqueue(tx, {
        type: 'moderation.report_created',
        actorId: reporterId,
        entityType: 'report',
        entityId: created.id,
        scopes: [formatScope('moderation', 'queue')],
        payload: {
          reportId: created.id,
          targetType,
          targetId,
          reasonCode
        }
      });

      return created;
    }, TX_OPTIONS);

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
        },
        assignee: {
          select: { id: true, displayName: true, username: true }
        }
      }
    });

    res.json(reports);
  } catch (err) {
    console.error('Error listing reports:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /moderation/reports/:id/assign
// { assigneeId } — hand a queue item to a moderator. Same role gate as
// resolving (requireRole('MODERATOR')); no new permissions are introduced.
router.post('/reports/:id/assign', authRequired, requireRole('MODERATOR'), async (req, res) => {
  const moderatorId = req.user.id;
  const reportId = req.params.id;
  const { assigneeId } = req.body;

  if (!assigneeId || typeof assigneeId !== 'string') {
    return res.status(400).json({ error: 'assigneeId required' });
  }

  try {
    const result = await prisma.$transaction(async (tx) => {
      const report = await tx.report.findUnique({ where: { id: reportId } });
      if (!report) return { notFound: true };

      const assignee = await tx.user.findUnique({
        where: { id: assigneeId },
        select: { id: true, role: true, status: true }
      });
      // Assignee must exist, be active and be able to act on the report
      // (only moderator/admin can resolve — assigning anyone else is useless).
      if (
        !assignee ||
        ['banned', 'deleted'].includes(assignee.status) ||
        !['moderator', 'admin'].includes(assignee.role)
      ) {
        return { invalidAssignee: true };
      }

      const updated = await tx.report.update({
        where: { id: reportId },
        data: { assigneeId, assignedAt: new Date() }
      });

      await enqueue(tx, {
        type: 'report.assigned',
        actorId: moderatorId,
        entityType: 'report',
        entityId: reportId,
        scopes: [
          formatScope('moderation', 'queue'),
          formatScope('user', assigneeId)
        ],
        payload: {
          moderationReportId: reportId,
          targetType: report.targetType,
          targetId: report.targetId,
          reasonCode: report.reasonCode,
          assigneeId,
          assigneeRole: assignee.role,
          assignedBy: moderatorId
        }
      });

      return { report: updated };
    }, TX_OPTIONS);

    if (result.notFound) return res.status(404).json({ error: 'Report not found' });
    if (result.invalidAssignee) return res.status(400).json({ error: 'Invalid assignee' });
    res.json(result.report);
  } catch (err) {
    console.error('Error assigning report:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /moderation/reports/:id/resolve
// { action: 'approve_post'|'remove_post'|'remove_comment'|'approve_comment'|'ban_user', note? }
router.post('/reports/:id/resolve', authRequired, requireRole('MODERATOR'), async (req, res) => {
  const moderatorId = req.user.id;
  const reportId = req.params.id;
  const { action, note } = req.body;

  if (!action) {
    return res.status(400).json({ error: 'action is required' });
  }

  try {
    // Everything below is one transaction: the target change, the action
    // record, the report update and every resulting event commit together.
    const result = await prisma.$transaction(async (tx) => {
      const report = await tx.report.findUnique({
        where: { id: reportId }
      });

      if (!report) {
        return { notFound: true };
      }

      let targetUpdated = null;
      const events = [];

      // handle basic actions
      if (report.targetType === 'post') {
        if (action === 'approve_post' || action === 'remove_post') {
          const before = await tx.post.findUnique({
            where: { id: report.targetId },
            select: { id: true, status: true, district: true, state: true }
          });
          if (before) {
            const newStatus = action === 'approve_post' ? 'active' : 'removed';
            targetUpdated = await tx.post.update({
              where: { id: report.targetId },
              data: {
                status: newStatus,
                reasonRemoved: action === 'remove_post' ? (note || 'Removed by moderator') : null
              }
            });
            if (before.status !== newStatus) {
              events.push({
                type: 'report.status_changed',
                entityType: 'post',
                entityId: before.id,
                scopes: [
                  formatScope('report', before.id),
                  formatScope('district', before.district),
                  formatScope('state', before.state)
                ],
                payload: {
                  postId: before.id,
                  field: 'status',
                  from: before.status,
                  to: newStatus,
                  district: before.district,
                  state: before.state
                }
              });
            }
          }
        }
      } else if (report.targetType === 'comment') {
        if (action === 'remove_comment' || action === 'approve_comment') {
          const before = await tx.comment.findUnique({
            where: { id: report.targetId },
            select: { id: true, postId: true, status: true }
          });
          if (before) {
            const newStatus = action === 'remove_comment' ? 'removed' : 'active';
            targetUpdated = await tx.comment.update({
              where: { id: report.targetId },
              data: { status: newStatus }
            });
            if (before.status !== newStatus) {
              const post = await tx.post.findUnique({
                where: { id: before.postId },
                select: { id: true, district: true, state: true }
              });
              if (newStatus === 'removed') {
                // Only removals are announced: clients drop the comment from
                // authorized views. Re-approval is fetched on next snapshot.
                events.push({
                  type: 'comment.removed',
                  entityType: 'comment',
                  entityId: before.id,
                  scopes: post
                    ? [
                        formatScope('report', post.id),
                        formatScope('district', post.district),
                        formatScope('state', post.state)
                      ]
                    : [formatScope('moderation', 'queue')],
                  payload: {
                    commentId: before.id,
                    postId: before.postId,
                    actionId: null, // filled in after the action row exists
                    district: post ? post.district : null,
                    state: post ? post.state : null
                  }
                });
              }
            }
          }
        }
      } else if (report.targetType === 'user') {
        if (action === 'ban_user') {
          targetUpdated = await tx.user.update({
            where: { id: report.targetId },
            data: { status: 'banned' }
          });
        }
      }

      // create moderation action record
      const actionRow = await tx.moderationAction.create({
        data: {
          moderatorId,
          targetType: report.targetType,
          targetId: report.targetId,
          action,
          reason: note || ''
        }
      });

      // update report
      const updatedReport = await tx.report.update({
        where: { id: reportId },
        data: {
          status: 'action_taken',
          handledById: moderatorId,
          handledAt: new Date(),
          actionTaken: action
        }
      });

      // Staff-facing queue event. Never carries `note` (internal) or the
      // reporter's free text — moderators read details over REST.
      await enqueue(tx, {
        type: 'moderation.action_taken',
        actorId: moderatorId,
        entityType: 'moderationAction',
        entityId: actionRow.id,
        scopes: [formatScope('moderation', 'queue')],
        payload: {
          actionId: actionRow.id,
          action,
          targetType: report.targetType,
          targetId: report.targetId,
          reportId
        }
      });

      for (const ev of events) {
        await enqueue(tx, {
          ...ev,
          actorId: moderatorId,
          payload: { ...ev.payload, actionId: actionRow.id }
        });
      }

      return { report: updatedReport, targetUpdated };
    }, TX_OPTIONS);

    if (result.notFound) {
      return res.status(404).json({ error: 'Report not found' });
    }

    res.json({
      report: result.report,
      targetUpdated: result.targetUpdated
    });
  } catch (err) {
    console.error('Error resolving report:', err);
    res.status(500).json({ error: 'Server error' });
  }
});


module.exports = router;

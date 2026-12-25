// src/modules/moderation/moderation.routes.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired, requireKycVerified, requireAnyRole, requireRole } = require('../../middleware/auth');
const { reportLimiter } = require('../../middleware/rateLimit');
const { parsePagination } = require('../../lib/pagination');
const { boundedText, LIMITS } = require('../../lib/validators');
const { isUniqueViolation, isRecordMissing } = require('../../lib/prismaErrors');
const { publicPostView } = require('../../lib/locationPrivacy');
const log = require('../../lib/logger');
const { createPrivilegedAudit } = require('../../lib/privilegedAudit');
const { createAndPushNotifications } = require('../notifications/service');
const { allowsMention } = require('../users/mentionPolicy');
const MENTION_REGEX = /@([a-z0-9_]{3,20})/gi;

async function publishModerationInvalidation(action, reportId, reporterId = null) {
  try {
    const { publishUserEvent } = require('../../lib/redis');
    const staff = await prisma.user.findMany({
      where: { role: { in: ['moderator', 'admin'] }, status: 'active' },
      select: { id: true },
    });
    const recipients = [...new Set([...staff.map(user => user.id), reporterId].filter(Boolean))];
    await Promise.allSettled(recipients.map(userId => publishUserEvent(userId, {
      type: 'domain_invalidation',
      domain: 'moderation',
      action,
      reportId,
      ts: Date.now(),
    })));
  } catch (err) {
    log.warn({ mod: 'moderation' }, 'Realtime moderation invalidation failed:', err);
  }
}

// PRIV-03: the reported target must actually exist. targetId is a bare
// String in the schema (no FK), so the check is per targetType here. A
// malformed id (not a UUID) throws P2023 from the query engine and is
// treated the same as "no such row": it cannot name a target either.
async function targetExists(targetType, targetId) {
  try {
    const row = await prisma[targetType].findUnique({
      where: { id: targetId },
      select: { id: true }
    });
    return !!row;
  } catch (err) {
    if (isRecordMissing(err)) return false;
    throw err;
  }
}

// POST /moderation/report
// { targetType: 'post'|'comment'|'user', targetId, reasonCode, reasonText? }
// reportLimiter: per-USER 10/min (API-07) — reporting is rare and deliberate.
router.post('/report', authRequired, requireKycVerified, reportLimiter, async (req, res) => {
  const reporterId = req.user.id;
  const { targetType, targetId, reasonCode, reasonText } = req.body;

  if (!['post', 'comment', 'user'].includes(targetType)) {
    return res.status(400).json({ error: 'Invalid targetType' });
  }
  if (!targetId || typeof targetId !== 'string' || !reasonCode) {
    return res.status(400).json({ error: 'targetId and reasonCode required' });
  }
  // API-03: reasonCode is a machine-readable slug (documented shape),
  // reasonText a bounded free-text note.
  if (typeof reasonCode !== 'string' || !LIMITS.reasonCode.test(reasonCode)) {
    return res.status(400).json({
      error: 'reasonCode must be 1–40 chars: letters, numbers, "_" or "-"'
    });
  }
  const textErr = boundedText(reasonText, {
    max: LIMITS.reasonText,
    name: 'reasonText',
    required: false
  });
  if (textErr) return res.status(400).json({ error: textErr });

  try {
    // PRIV-03: refuse reports against targets that do not exist, instead of
    // inserting rows the moderator queue can never resolve.
    if (!(await targetExists(targetType, targetId))) {
      return res.status(404).json({ error: 'Report target not found' });
    }

    const report = await prisma.report.create({
      data: {
        reporterId,
        targetType,
        targetId,
        reasonCode,
        reasonText: reasonText || null
      },
      select: {
        id: true, targetType: true, targetId: true, reasonCode: true,
        reasonText: true, status: true, createdAt: true,
      },
    });

    // Mention fan-out is best-effort and never changes report creation success.
    if (reasonText) {
      try {
        const names = [...new Set(Array.from(reasonText.matchAll(MENTION_REGEX), m => m[1].toLowerCase()))];
        if (names.length) {
          const mentioned = await prisma.user.findMany({
            where: { username: { in: names }, status: 'active', NOT: { id: reporterId },
              OR: [{ mentionPolicy: 'everyone' }, { mentionPolicy: 'following', followers: { some: { followerId: reporterId } } }] },
            select: { id: true, mentionPolicy: true, followers: { where: { followerId: reporterId }, select: { id: true } } },
          });
          if (mentioned.length) await createAndPushNotifications({
            type: 'mention', actorId: reporterId, recipients: mentioned.filter(u => allowsMention(u.mentionPolicy, u.followers.length > 0)).map(u => u.id),
            title: 'You were mentioned in a report', body: 'Someone mentioned you in a report note.',
            data: { reportId: report.id, targetType, targetId, deepLink: `app://report/${report.id}` },
          });
        }
      } catch (mentionErr) { log.error({ mod: 'moderation', reqId: req.id }, 'Report mention notification failed:', mentionErr); }
    }
    void publishModerationInvalidation('report_created', report.id);
    res.json(report);
  } catch (err) {
    // DB-04: @@unique([reporterId, targetType, targetId]) — one report per
    // reporter per target, ever. A concurrent duplicate loses the race with
    // P2002 and gets the EXISTING row back with 200 (idempotent), not an
    // error: retrying a report must never create a second row nor fail.
    if (isUniqueViolation(err)) {
      const existing = await prisma.report.findFirst({
        where: { reporterId, targetType, targetId },
        select: {
          id: true, targetType: true, targetId: true, reasonCode: true,
          reasonText: true, status: true, createdAt: true,
        },
      });
      if (existing) {
        return res.json(existing);
      }
      // The row vanished between the violation and the re-fetch (or the
      // violation came from a different unique): fall through to 500.
    }
    if (isRecordMissing(err)) {
      return res.status(404).json({ error: 'Report target not found' });
    }
    log.error({ mod: 'moderation', reqId: req.id }, 'Error creating report:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Reporters can inspect only their own reports and public-safe outcomes.
router.get('/my-reports', authRequired, async (req, res) => {
  try {
    const reports = await prisma.report.findMany({ where: { reporterId: req.user.id }, orderBy: { createdAt: 'desc' }, take: 100, select: { id: true, targetType: true, targetId: true, reasonCode: true, status: true, actionTaken: true, createdAt: true, handledAt: true } });
    return res.json(reports);
  } catch (err) { log.error({ mod: 'moderation', reqId: req.id }, 'Could not load reporter history:', err); return res.status(500).json({ error: 'Server error' }); }
});
router.get('/my-reports/:id', authRequired, async (req, res) => {
  try {
    const report = await prisma.report.findFirst({ where: { id: req.params.id, reporterId: req.user.id }, select: { id: true, targetType: true, targetId: true, reasonCode: true, status: true, actionTaken: true, createdAt: true, handledAt: true } });
    if (!report) return res.status(404).json({ error: 'Report not found' });
    return res.json(report);
  } catch (err) { log.error({ mod: 'moderation', reqId: req.id }, 'Could not load reporter report:', err); return res.status(500).json({ error: 'Server error' }); }
});

// GET /moderation/reports
// API-02: paginated (default 50, cap 100); pending and under-review reports
// remain visible until a moderator resolves them.
router.get('/reports', authRequired, requireAnyRole(['moderator', 'admin']), async (req, res) => {
  const page = parsePagination(req.query, { defaultLimit: 50 });
  if (!page.ok) {
    return res.status(400).json({ error: page.error });
  }

  try {
    const reports = await prisma.report.findMany({
      where: { status: { in: ['pending', 'under_review'] } },
      orderBy: { createdAt: 'asc' },
      take: page.limit,
      skip: page.offset,
      select: {
        id: true, targetType: true, targetId: true, reasonCode: true,
        reasonText: true, status: true, createdAt: true,
        reporter: { select: { id: true, displayName: true } },
        handledBy: { select: { id: true, displayName: true } },
      }
    });

    // Include a minimal, privacy-safe snapshot of each reported target so
    // moderators can assess context without opening unrelated public APIs.
    // Anonymous posts pass through publicPostView: no author identity or
    // precise coordinates are exposed to moderators by this queue.
    const withContext = await Promise.all(reports.map(async (report) => {
      let targetContext = null;
      try {
        if (report.targetType === 'post') {
          const target = await prisma.post.findUnique({
            where: { id: report.targetId },
            select: {
              id: true, description: true, category: true, imageUrl: true,
              lat: true, lng: true, state: true, district: true,
              status: true, isAnonymous: true, createdAt: true,
              user: { select: { id: true, displayName: true, username: true } },
              _count: { select: { comments: true, votes: true } },
            },
          });
          targetContext = target ? publicPostView(target) : null;
        } else if (report.targetType === 'comment') {
          const target = await prisma.comment.findUnique({
            where: { id: report.targetId },
            select: {
              id: true, text: true, status: true, createdAt: true,
              user: { select: { id: true, displayName: true, username: true } },
              post: { select: { id: true, description: true, category: true, status: true } },
            },
          });
          targetContext = target;
        } else if (report.targetType === 'user') {
          targetContext = await prisma.user.findUnique({
            where: { id: report.targetId },
            select: { id: true, displayName: true, username: true, status: true, createdAt: true },
          });
        }
      } catch (contextError) {
        log.warn({ mod: 'moderation', reportId: report.id }, 'Could not load report target context');
      }
      return { ...report, targetContext };
    }));

    res.json(withContext);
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

// POST /moderation/reports/:id/review
// Claim a pending report for review without resolving it. Repeated requests
// are idempotent, while a report already resolved cannot be reopened.
router.post('/reports/:id/review', authRequired, requireAnyRole(['moderator', 'admin']), async (req, res) => {
  const reportId = req.params.id;
  try {
    const report = await prisma.report.findUnique({
      where: { id: reportId },
      select: { id: true, reporterId: true, targetType: true, targetId: true, status: true },
    });
    if (!report) return res.status(404).json({ error: 'Report not found' });
    if (report.status === 'under_review') {
      return res.json({ id: report.id, status: 'under_review' });
    }
    if (report.status !== 'pending') {
      return res.status(409).json({ error: 'Only pending reports can be moved into review' });
    }

    const claim = await prisma.report.updateMany({
      where: { id: reportId, status: 'pending' },
      data: { status: 'under_review' },
    });
    if (claim.count !== 1) {
      const latest = await prisma.report.findUnique({
        where: { id: reportId },
        select: { id: true, status: true },
      });
      if (latest && latest.status === 'under_review') {
        return res.json({ id: latest.id, status: 'under_review' });
      }
      return res.status(409).json({ error: 'Report status changed; refresh the moderation queue' });
    }

    void publishModerationInvalidation('report_under_review', report.id, report.reporterId);
    try {
      await createAndPushNotifications({
        type: 'report_update',
        actorId: req.user.id,
        recipients: [report.reporterId],
        title: 'Your report is under review',
        body: 'A moderator has started reviewing the content you reported.',
        data: {
          reportId: report.id,
          targetType: report.targetType,
          targetId: report.targetId,
          status: 'under_review',
          deepLink: 'app://report/' + report.id,
        },
      });
    } catch (notifyErr) {
      log.error({ mod: 'moderation', reqId: req.id }, 'Report review started but reporter notification failed:', notifyErr);
    }
    return res.json({ id: report.id, status: 'under_review' });
  } catch (err) {
    log.error({ mod: 'moderation', reqId: req.id }, 'Could not start report review:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// POST /moderation/reports/:id/resolve
// { action: 'approve_post'|'remove_post'|'remove_comment'|'ban_user', note? }
router.post('/reports/:id/resolve', authRequired, requireAnyRole(['moderator', 'admin']), async (req, res) => {
  const moderatorId = req.user.id;
  const reportId = req.params.id;
  const { action, note } = req.body;

  if (!action) {
    return res.status(400).json({ error: 'action is required' });
  }

  try {
    const report = await prisma.report.findUnique({
      where: { id: reportId },
      select: { id: true, targetType: true, targetId: true, status: true, reporter: { select: { id: true } } },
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

    // Resolve atomically: pending/under_review → action_taken is claimed
    // inside the same transaction that applies the target action, so two
    // moderators racing on one report can never both win — the loser's
    // claim matches 0 rows and is refused with 409 — and a failed target
    // update rolls the claim back to its prior status.
    const outcome = await prisma.$transaction(async (tx) => {
      const claim = await tx.report.updateMany({
        where: { id: reportId, status: { in: ['pending', 'under_review'] } },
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
        // Moderators need the ban outcome, not the target's account record.
        // An unrestricted Prisma update returned phone, KYC and other private
        // columns to the moderation client. Keep this response explicit.
        targetUpdated = await tx.user.update({
          where: { id: report.targetId },
          data: { status: 'banned' },
          select: {
            id: true,
            username: true,
            displayName: true,
            role: true,
            status: true,
            createdAt: true,
          },
        });
      }

      // Every moderation decision shares the same structured audit format
      // as admin, support and government privileged mutations.
      await createPrivilegedAudit(tx, req, {
        sourceModule: 'moderation',
        targetType: report.targetType,
        targetId: report.targetId,
        action,
        reason: note || `Moderation action: ${action}`,
        before: { reportStatus: 'pending' },
        after: {
          reportStatus: 'action_taken',
          targetStatus: targetUpdated && targetUpdated.status ? targetUpdated.status : null,
        },
      });

      const updatedReport = await tx.report.findUnique({
        where: { id: reportId },
        select: {
          id: true, targetType: true, targetId: true, reasonCode: true,
          reasonText: true, status: true, createdAt: true,
        },
      });

      return { report: updatedReport, targetUpdated };
    });

    if (outcome.conflict) {
      return res
        .status(409)
        .json({ error: 'Report has already been resolved' });
    }

    // S-7 (Phase 1 follow-up): for a POST target, `targetUpdated` is the
    // FULL raw Prisma Post row — including the author's `userId`. A moderator
    // resolving a report on an anonymous post would be handed the author's
    // identity, defeating the masking applied on every other Post response.
    // publicPostView() removes it from the RESPONSE ONLY: the row returned by
    // the transaction is untouched, the DB relationship, the report claim, the
    // moderation-action audit row and the approve/remove behaviour are all
    // unchanged. Non-anonymous posts come back byte-identical, and comment /
    // user targets are deliberately NOT routed through the helper so their
    // response behaviour cannot change.
    //
    // LOC-5 (location privacy): publicPostView() ALSO approximates the
    // coordinates of an anonymous post. Ordinary moderation does not carry an
    // operational need for the precise point (approved policy §E), so the
    // moderator panel sees the 2-dp location like any other public reader.
    // Exact coordinates for an anonymous post are NOT revealed here.
    const safeTarget =
      report.targetType === 'post' ? publicPostView(outcome.targetUpdated) : outcome.targetUpdated;
    // Refresh the private queue without disclosing moderator notes or target details.
    void publishModerationInvalidation('report_resolved', report.id, report.reporter.id);
    try {
      const outcomeLabel = action === 'approve_post' ? 'Reviewed: the post remains available.' : action === 'remove_post' ? 'Reviewed: the reported post was removed.' : action === 'remove_comment' ? 'Reviewed: the reported comment was removed.' : 'Reviewed: action was taken on the reported account.';
      await createAndPushNotifications({ type: 'report_update', actorId: moderatorId, recipients: [report.reporter.id], title: 'Your report has been reviewed', body: outcomeLabel, data: { reportId: report.id, targetType: report.targetType, targetId: report.targetId, status: 'action_taken', actionTaken: action, deepLink: 'app://report/' + report.id } });
    } catch (notifyErr) { log.error({ mod: 'moderation', reqId: req.id }, 'Report resolved but reporter notification failed:', notifyErr); }

    res.json({
      report: outcome.report,
      targetUpdated: safeTarget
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

// src/modules/govt/govt.routes.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired } = require('../../middleware/auth');
const { resolveGovtScope, isPostInJurisdiction } = require('../../lib/jurisdiction');
const { parsePagination } = require('../../lib/pagination');
const { boundedText, LIMITS } = require('../../lib/validators');
const { govtWriteLimiter } = require('../../middleware/rateLimit');
const { isRecordMissing } = require('../../lib/prismaErrors');
const log = require('../../lib/logger');

// Middleware: only govt (or admin) users, and loads the requester's
// authoritative jurisdiction assignment from the DB (never from the client).
// Admins get req.govtJurisdiction = null (unrestricted).
async function govtOnly(req, res, next) {
  if (
    !req.user ||
    !(req.user.roles.includes('GOVT') || req.user.roles.includes('ADMIN'))
  ) {
    return res.status(403).json({ error: 'Govt access only' });
  }

  if (req.user.roles.includes('ADMIN')) {
    req.govtJurisdiction = null;
    return next();
  }

  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { govtState: true, govtDistrict: true }
    });
    req.govtJurisdiction = {
      state: user ? user.govtState : null,
      district: user ? user.govtDistrict : null
    };
    next();
  } catch (err) {
    next(err);
  }
}

// GET /govt/posts?state=&district=&status=&govtStatus=&limit=&offset=
// Jurisdiction is enforced server-side against the admin-assigned
// govtState/govtDistrict — client params can only narrow it, never widen it.
router.get('/posts', authRequired, govtOnly, async (req, res) => {
  const {
    state,
    district,
    status = 'active',
    govtStatus
  } = req.query;

  const resolution = resolveGovtScope({
    isAdmin: req.user.roles.includes('ADMIN'),
    jurisdiction: req.govtJurisdiction,
    query: { state, district }
  });

  if (!resolution.ok) {
    return res.status(resolution.status).json({ error: resolution.error });
  }

  // Parsed only after authorization: a caller outside the jurisdiction gets
  // 403 regardless of how malformed their paging parameters are.
  const page = parsePagination(req.query, { defaultLimit: 50 });
  if (!page.ok) return res.status(400).json({ error: page.error });

  const where = {};
  // Case/whitespace-insensitive matching so assignment and stored post
  // values agree regardless of casing ("odisha" ≡ "Odisha").
  if (resolution.filters.state) {
    where.state = { equals: resolution.filters.state, mode: 'insensitive' };
  }
  if (resolution.filters.district) {
    where.district = { equals: resolution.filters.district, mode: 'insensitive' };
  }
  if (status) where.status = status;
  if (govtStatus) where.govtStatus = govtStatus;

  try {
    const posts = await prisma.post.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: page.limit,
      skip: page.offset,
      include: {
        _count: {
          select: { votes: true, comments: true }
        }
      }
    });

    res.json(posts);
  } catch (err) {
    log.error({ mod: 'govt' }, 'Error listing govt posts:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /govt/posts/:id/status
// { govtStatus: "acknowledged"|"in_progress"|"resolved"|"rejected", govtNote? }
// govtWriteLimiter: per-USER write budget (API-07) — 60/min, mounted BEFORE
// govtOnly so a non-govt token-holder flooding the route is throttled too
// (the role check itself must not be an unbounded response source).
router.post('/posts/:id/status', authRequired, govtWriteLimiter, govtOnly, async (req, res) => {
  const postId = req.params.id;
  const { govtStatus, govtNote } = req.body;

  const allowed = ['acknowledged', 'in_progress', 'resolved', 'rejected'];
  if (!govtStatus || !allowed.includes(govtStatus)) {
    return res.status(400).json({ error: 'Invalid govtStatus' });
  }
  // API-03 cap: the note is stored on the post and shown to the citizen.
  const noteErr = boundedText(govtNote, { max: LIMITS.govtNote, name: 'govtNote', required: false });
  if (noteErr) return res.status(400).json({ error: noteErr });

  try {
    // The target post must lie inside the requester's jurisdiction.
    const target = await prisma.post.findUnique({
      where: { id: postId },
      select: { id: true, userId: true, state: true, district: true }
    });
    if (!target) {
      return res.status(404).json({ error: 'Post not found' });
    }

    const inJurisdiction = isPostInJurisdiction({
      isAdmin: req.user.roles.includes('ADMIN'),
      jurisdiction: req.govtJurisdiction,
      post: target
    });
    if (!inJurisdiction) {
      return res
        .status(403)
        .json({ error: 'Post is outside your assigned jurisdiction' });
    }

    // Status change + owner notification commit together (DB-01): a failure
    // in the notification can no longer leave a half-recorded status update
    // (nor turn a committed one into a 500).
    const [post] = await prisma.$transaction([
      prisma.post.update({
        where: { id: postId },
        data: {
          govtStatus,
          govtNote: govtNote || null,
          govtStatusUpdatedAt: new Date()
        }
      }),
      // Notify post owner
      prisma.notification.create({
        data: {
          userId: target.userId,
          type: 'govt_update',
          message: `Government updated status of your issue to "${govtStatus}"`,
          data: {
            postId,
            govtStatus,
            govtNote: govtNote || null
          }
        }
      })
    ]);

    res.json(post);  } catch (err) {
    // Post deleted between the jurisdiction check and the update (P2025).
    if (isRecordMissing(err)) {
      return res.status(404).json({ error: 'Post not found' });
    }
    log.error({ mod: 'govt', reqId: req.id }, 'Error updating govt status:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;

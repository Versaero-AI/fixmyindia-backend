// src/modules/govt/govt.routes.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired, requireAnyRole } = require('../../middleware/auth');
const { resolveGovtScope, isPostInJurisdiction } = require('../../lib/jurisdiction');
const { publicPostView } = require('../../lib/locationPrivacy');
const { parsePagination } = require('../../lib/pagination');
const { boundedText, LIMITS } = require('../../lib/validators');
const { govtWriteLimiter } = require('../../middleware/rateLimit');
const { isRecordMissing } = require('../../lib/prismaErrors');
const { canCreateGovernmentCaseEvent, canIndependentlyVerifyResolution, canTransitionGovernmentStatus } = require('../../lib/governmentCaseLifecycle');
const log = require('../../lib/logger');
const { createPrivilegedAudit } = require('../../lib/privilegedAudit');
const { publicGovernmentCaseEventView } = require('../../lib/governmentCaseView');
const { createAndPushNotifications } = require('../notifications/service');
const { publishUserEvent } = require('../../lib/redis');

// Middleware: only govt (or admin) users, and loads the requester's
// authoritative jurisdiction assignment from the DB (never from the client).
// Admins get req.govtJurisdiction = null (unrestricted).
// NOTE (correction 1): this unrestricted jurisdiction is about MANAGEMENT
// access — an administrator may browse any queue and update any issue. It is
// NOT a location permission: every response on these routes is serialised
// through publicPostView(), so an admin reads the same 2-dp approximation as
// everyone else. Admin access to unrelated govt management operations is
// deliberately left untouched.
// User-scoped invalidation: only the reporter and people who supported this
// issue receive the event. The payload carries no voter identity or location.
async function publishPostInvalidation(postId, recipients, action) {
  const unique = [...new Set((recipients || []).filter(Boolean))];
  await Promise.allSettled(unique.map(userId => publishUserEvent(userId, {
    type: 'domain_invalidation',
    domain: 'post',
    action,
    postId,
    ts: Date.now()
  })));
}

async function postStakeholderIds(postId, ownerId) {
  const voters = await prisma.postVote.findMany({
    where: { postId },
    select: { userId: true }
  });
  return [...new Set([ownerId, ...voters.map(row => row.userId)].filter(Boolean))];
}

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
        },
        attachments: {
          orderBy: { position: 'asc' },
          select: {
            position: true,
            upload: { select: { storageName: true, mimeType: true, sizeBytes: true } }
          }
        }
      }
    });

    // S-2 (Phase 1 audit): anonymous posts must not carry their author's
    // identity to the government panel either — the raw row exposes `userId`.
    // Government users keep the issue itself (description, location, status,
    // counts, jurisdiction filtering); only the author identifier is masked,
    // exactly as the public feed already does.
    //
    // LOC-6 (location privacy): this is a BROWSING/QUEUE surface, not an
    // operational-response surface — a panel user paging through dozens of
    // issues has no per-issue need for the precise point, so anonymous posts
    // are served the 2-dp approximation here (like every other public reader),
    // while the jurisdiction gate above still decides WHO may see the queue at
    // all. POST /govt/posts/:id/status serves the SAME approximation
    // (correction 3): no current endpoint returns exact coordinates to a
    // government responder — that capability is reserved for a future
    // explicitly authorised and audited field-response workflow.
    res.json(posts.map(publicPostView));
  } catch (err) {
    log.error({ mod: 'govt' }, 'Error listing govt posts:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Exact capture metadata is restricted to the assigned government jurisdiction.
// Every read is audited; general post/feed serializers never include these fields.
router.get('/posts/:id/evidence-metadata', authRequired, govtOnly, async (req, res) => {
  try {
    const post = await prisma.post.findFirst({
      where: { id: req.params.id, status: 'active' },
      select: { id: true, state: true, district: true, evidenceMetadata: true, incidentAddress: true, locationSource: true }
    });
    if (!post) return res.status(404).json({ error: 'Active post not found' });
    if (!isPostInJurisdiction({
      isAdmin: req.user.roles.includes('ADMIN'),
      jurisdiction: req.govtJurisdiction,
      post
    })) return res.status(403).json({ error: 'Post is outside your assigned jurisdiction' });

    await createPrivilegedAudit(prisma, req, {
      sourceModule: 'govt',
      targetType: 'post',
      targetId: post.id,
      action: 'view_private_evidence_metadata',
      reason: 'Viewed exact evidence capture metadata within assigned jurisdiction',
      after: { captureCount: Array.isArray(post.evidenceMetadata) ? post.evidenceMetadata.length : 0 }
    });
    return res.json({
      postId: post.id,
      evidenceMetadata: Array.isArray(post.evidenceMetadata) ? post.evidenceMetadata : [],
      incidentAddress: post.incidentAddress,
      locationSource: post.locationSource
    });
  } catch (err) {
    log.error({ mod: 'govt', reqId: req.id }, 'Private evidence metadata access failed:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// GET /govt/review/pending — independent moderator/admin queue for
// government-reported resolutions awaiting evidence-backed verification.
router.get('/review/pending', authRequired, requireAnyRole(['moderator', 'admin']), async (req, res) => {
  const page = parsePagination(req.query, { defaultLimit: 20 });
  if (!page.ok) return res.status(400).json({ error: page.error });
  try {
    const where = {
      status: 'active',
      govtStatus: 'pending_verification',
      governmentEvents: { some: { eventType: 'resolution_reported', uploadId: { not: null } } }
    };
    const [posts, total] = await Promise.all([
      prisma.post.findMany({
        where,
        orderBy: { govtStatusUpdatedAt: 'asc' },
        take: page.limit,
        skip: page.offset,
        include: {
          attachments: { orderBy: { position: 'asc' }, select: { position: true, upload: { select: { storageName: true, mimeType: true, sizeBytes: true } } } },
          governmentEvents: {
            where: { eventType: 'resolution_reported', uploadId: { not: null } },
            orderBy: { createdAt: 'desc' },
            take: 1,
            select: { id: true, eventType: true, authorityName: true, note: true, createdAt: true, uploadId: true }
          }
        }
      }),
      prisma.post.count({ where })
    ]);
    const items = posts.map(post => {
      const events = post.governmentEvents || [];
      const event = events[0] || null;
      const safePost = publicPostView(post);
      delete safePost.governmentEvents;
      return {
        post: safePost,
        resolutionEvent: event ? {
          id: event.id,
          eventType: event.eventType,
          authorityName: event.authorityName,
          note: event.note,
          createdAt: event.createdAt,
          hasPrivateEvidence: Boolean(event.uploadId)
        } : null
      };
    });
    return res.json({ items, pagination: { total, limit: page.limit, offset: page.offset } });
  } catch (err) {
    log.error({ mod: 'govt', reqId: req.id }, 'Pending government resolution review failed:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// POST /govt/posts/:id/status
// { govtStatus: "acknowledged"|"in_progress"|"pending_verification"|"resolved"|"rejected", govtNote? }
// govtWriteLimiter: per-USER write budget (API-07) — 60/min, mounted BEFORE
// govtOnly so a non-govt token-holder flooding the route is throttled too
// (the role check itself must not be an unbounded response source).
router.post('/posts/:id/status', authRequired, govtWriteLimiter, govtOnly, async (req, res) => {
  const postId = req.params.id;
  const { govtStatus, govtNote } = req.body;

  const allowed = ['acknowledged', 'in_progress', 'pending_verification', 'resolved', 'rejected'];
  if (!govtStatus || !allowed.includes(govtStatus)) {
    return res.status(400).json({ error: 'Invalid govtStatus' });
  }
  // API-03 cap: the note is stored on the post and shown to the citizen.
  const noteErr = boundedText(govtNote, { max: LIMITS.govtNote, name: 'govtNote', required: false });
  if (noteErr) return res.status(400).json({ error: noteErr });

  const nextNote = govtNote ? govtNote.trim() : null;
  try {
    // Lock the parent issue so two officers cannot race status transitions.
    // The lifecycle and jurisdiction are re-read under the same transaction.
    const result = await prisma.$transaction(async tx => {
      await tx.$queryRawUnsafe('SELECT "id" FROM "Post" WHERE "id" = $1 FOR UPDATE', postId);
      const target = await tx.post.findUnique({
        where: { id: postId },
        select: {
          id: true, userId: true, state: true, district: true, status: true,
          govtStatus: true, govtNote: true
        }
      });
      if (!target) return { missing: true };
      if (!isPostInJurisdiction({
        isAdmin: req.user.roles.includes('ADMIN'),
        jurisdiction: req.govtJurisdiction,
        post: target
      })) return { forbidden: true };

      const events = await tx.governmentCaseEvent.findMany({
        where: { postId },
        orderBy: { createdAt: 'asc' },
        select: { eventType: true, actorId: true, createdAt: true }
      });
      const previousStatus = target.govtStatus || 'none';
      const transition = canTransitionGovernmentStatus(previousStatus, govtStatus, events, nextNote);
      if (!transition.ok) return { conflict: transition.error };
      if (transition.unchanged) return { conflict: 'Government status is already set to this value' };

      const updatedAt = new Date();
      const post = await tx.post.update({
        where: { id: postId },
        data: { govtStatus, govtNote: nextNote, govtStatusUpdatedAt: updatedAt },
        include: { attachments: { orderBy: { position: 'asc' }, select: { position: true, upload: { select: { storageName: true, mimeType: true, sizeBytes: true } } } } }
      });

      await createPrivilegedAudit(tx, req, {
        sourceModule: 'govt',
        targetType: 'post',
        targetId: postId,
        action: 'govt_status_change',
        reason: 'Government status changed from ' + previousStatus + ' to ' + govtStatus,
        before: { govtStatus: previousStatus, notePresent: Boolean(target.govtNote) },
        after: { govtStatus, notePresent: Boolean(nextNote) },
      });
      return { post };
    });

    if (result.missing) return res.status(404).json({ error: 'Post not found' });
    if (result.forbidden) return res.status(403).json({ error: 'Post is outside your assigned jurisdiction' });
    if (result.conflict) return res.status(409).json({ error: result.conflict });

    // Notify the reporter and everyone who voted on the issue. This is a
    // post-commit side effect: delivery failure must never undo a valid case
    // transition or turn a committed update into a 500 response.
    try {
      const recipients = await postStakeholderIds(postId, result.post.userId);
      await publishPostInvalidation(postId, recipients, 'govt_status_changed');
      await createAndPushNotifications({
        type: 'govt_update',
        actorId: req.user.id,
        recipients,
        title: 'Government updated your issue',
        body: 'Government status changed to "' + govtStatus + '"' + (nextNote ? ': ' + nextNote : ''),
        data: { postId, govtStatus, govtNote: nextNote },
        skipIfMuted: false
      });
    } catch (notifyErr) {
      log.error({ mod: 'govt', reqId: req.id }, 'government status committed but voter notification failed:', notifyErr);
    }
    res.json(publicPostView(result.post));
  } catch (err) {
    if (isRecordMissing(err)) return res.status(404).json({ error: 'Post not found' });
    log.error({ mod: 'govt', reqId: req.id }, 'Error updating govt status:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Evidence-backed, append-only government case lifecycle. These events are
// distinct from the legacy govtStatus field above, which remains a summary.
router.get('/posts/:id/events', async (req, res) => {
  const page = parsePagination(req.query, { defaultLimit: 20 });
  if (!page.ok) return res.status(400).json({ error: page.error });
  try {
    const post = await prisma.post.findFirst({ where: { id: req.params.id, status: 'active' }, select: { id: true } });
    if (!post) return res.status(404).json({ error: 'Post not found' });
    const rows = await prisma.governmentCaseEvent.findMany({
      where: { postId: post.id }, orderBy: { createdAt: 'asc' }, take: page.limit, skip: page.offset,
      select: { id: true, eventType: true, createdAt: true, reviewedAt: true }
    });
    return res.json(rows.map(publicGovernmentCaseEventView));
  } catch (err) { log.error({ mod: 'govt', reqId: req.id }, 'Government event timeline failed:', err); return res.status(500).json({ error: 'Server error' }); }
});

router.post('/posts/:id/events', authRequired, govtWriteLimiter, govtOnly, async (req, res) => {
  const b = req.body || {};
  const allowed = ['delivery_recorded', 'acknowledged', 'assigned', 'action_reported', 'resolution_reported', 'no_response_recorded'];
  if (!allowed.includes(b.eventType)) return res.status(400).json({ error: 'Invalid government event type' });
  const authorityError = boundedText(b.authorityName, { min: 2, max: 180, name: 'authorityName', required: b.eventType !== 'no_response_recorded' });
  const channelError = boundedText(b.channel, { min: 2, max: 80, name: 'channel', required: b.eventType === 'delivery_recorded' });
  const referenceError = boundedText(b.reference, { min: 2, max: 160, name: 'reference', required: b.eventType === 'delivery_recorded' });
  const noteError = boundedText(b.note, { max: 1500, name: 'note', required: false });
  const evidenceRequired = ['delivery_recorded', 'resolution_reported'].includes(b.eventType);
  const uploadError = b.uploadId === undefined && !evidenceRequired ? null : boundedText(b.uploadId, { min: 1, max: 64, name: 'uploadId', required: evidenceRequired });
  if (authorityError || channelError || referenceError || noteError || uploadError) return res.status(400).json({ error: authorityError || channelError || referenceError || noteError || uploadError });
  try {
    const post = await prisma.post.findUnique({ where: { id: req.params.id }, select: { id: true, state: true, district: true, status: true } });
    if (!post || post.status !== 'active') return res.status(404).json({ error: 'Active post not found' });
    if (!isPostInJurisdiction({ isAdmin: req.user.roles.includes('ADMIN'), jurisdiction: req.govtJurisdiction, post })) return res.status(403).json({ error: 'Post is outside your assigned jurisdiction' });
    const events = await prisma.governmentCaseEvent.findMany({ where: { postId: post.id }, orderBy: { createdAt: 'asc' }, select: { eventType: true, createdAt: true } });
    const has = type => events.some(event => event.eventType === type);
    if (b.eventType === 'acknowledged' && !has('delivery_recorded')) return res.status(409).json({ error: 'Record evidence-backed delivery before acknowledgement' });
    if (b.eventType === 'assigned' && !has('acknowledged')) return res.status(409).json({ error: 'An authority acknowledgement is required before assignment' });
    if (b.eventType === 'action_reported' && !has('assigned')) return res.status(409).json({ error: 'Record assignment before reporting action' });
    if (b.eventType === 'resolution_reported' && !has('action_reported')) return res.status(409).json({ error: 'Record an action before reporting resolution' });
    if (b.eventType === 'no_response_recorded') {
      const delivery = events.find(event => event.eventType === 'delivery_recorded');
      if (!delivery) return res.status(409).json({ error: 'No-response requires recorded delivery evidence' });
      if (has('acknowledged')) return res.status(409).json({ error: 'An acknowledgement already exists; no-response cannot be recorded' });
      if (Date.now() - delivery.createdAt.getTime() < 7 * 24 * 60 * 60 * 1000) return res.status(409).json({ error: 'At least seven days must pass after recorded delivery' });
    }
    if (!canCreateGovernmentCaseEvent(b.eventType, events)) return res.status(409).json({ error: 'The required preceding government case event is missing or this event already exists' });
    let uploadId = null;
    if (evidenceRequired) {
      const upload = await prisma.upload.findFirst({ where: { id: b.uploadId, ownerId: req.user.id, visibility: 'private' }, select: { id: true } });
      if (!upload) return res.status(404).json({ error: 'Owned private government case evidence upload not found' });
      if (b.eventType === 'delivery_recorded' && has('delivery_recorded')) return res.status(409).json({ error: 'Delivery has already been recorded; use a separate follow-up workflow for another attempt' });
      uploadId = upload.id;
    }
    // Serialize event creation on the parent post. The lifecycle is append-only,
    // but its preconditions must be re-read under a row lock or concurrent
    // acknowledgement/no-response requests could both succeed.
    const result = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "Post" WHERE "id" = ${post.id} FOR UPDATE`;
      const latestEvents = await tx.governmentCaseEvent.findMany({ where: { postId: post.id }, orderBy: { createdAt: 'asc' }, select: { eventType: true, createdAt: true } });
      if (!canCreateGovernmentCaseEvent(b.eventType, latestEvents)) return { conflict: true };
      if (evidenceRequired) {
        const upload = await tx.upload.findFirst({ where: { id: b.uploadId, ownerId: req.user.id, visibility: 'private' }, select: { id: true } });
        if (!upload) return { missingUpload: true };
        uploadId = upload.id;
      }
      const row = await tx.governmentCaseEvent.create({ data: { postId: post.id, actorId: req.user.id, eventType: b.eventType, authorityName: b.authorityName ? b.authorityName.trim() : null, channel: b.channel ? b.channel.trim() : null, reference: b.reference ? b.reference.trim() : null, note: b.note ? b.note.trim() : null, uploadId }, select: { id: true, eventType: true, authorityName: true, channel: true, reference: true, note: true, createdAt: true } });
      return { row };
    });
    if (result.missingUpload) return res.status(404).json({ error: 'Owned private government case evidence upload not found' });
    if (result.conflict) return res.status(409).json({ error: 'The required preceding government case event is missing or this event already exists' });
    try {
      const target = await prisma.post.findUnique({
        where: { id: post.id },
        select: { userId: true }
      });
      const recipients = await postStakeholderIds(post.id, target && target.userId);
      await publishPostInvalidation(post.id, recipients, 'govt_case_event_created');
    } catch (publishErr) {
      log.warn({ mod: 'govt', reqId: req.id }, 'case event committed but realtime invalidation failed:', publishErr);
    }
    return res.status(201).json(result.row);
  } catch (err) {
    if (err.code === 'P2002') return res.status(409).json({ error: 'This government case event has already been recorded' });
    log.error({ mod: 'govt', reqId: req.id }, 'Government event creation failed:', err); return res.status(500).json({ error: 'Server error' });
  }
});

// Reviewers receive a private file path only for evidence attached to this
// exact delivery or resolution event. fileRoutes performs the second,
// file-level reviewer check before serving the underlying private file.
router.get('/posts/:id/events/:eventId/evidence', authRequired, requireAnyRole(['moderator', 'admin']), async (req, res) => {
  try {
    const event = await prisma.governmentCaseEvent.findFirst({
      where: { id: req.params.eventId, postId: req.params.id, eventType: { in: ['delivery_recorded', 'resolution_reported'] } },
      select: { upload: { select: { storageName: true, visibility: true } } }
    });
    if (!event || !event.upload || event.upload.visibility !== 'private') {
      return res.status(404).json({ error: 'Government case evidence not found' });
    }
    return res.json({ path: '/files/' + event.upload.storageName, visibility: 'private' });
  } catch (err) {
    log.error({ mod: 'govt', reqId: req.id }, 'Government case evidence lookup failed:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// Resolution is only independently verified by moderator/admin, never by the
// government actor who reported the action. The original event stays immutable.
router.post('/posts/:id/events/verify-resolution', authRequired, requireAnyRole(['moderator', 'admin']), govtWriteLimiter, async (req, res) => {
  const note = req.body && req.body.note;
  const error = boundedText(note, { min: 3, max: 1500, name: 'note' });
  if (error) return res.status(400).json({ error });
  try {
    // Verification, status summary, notification and audit are one atomic
    // operation. Locking the issue serializes concurrent reviewers.
    const result = await prisma.$transaction(async tx => {
      await tx.$queryRawUnsafe('SELECT "id" FROM "Post" WHERE "id" = $1 FOR UPDATE', req.params.id);
      const post = await tx.post.findUnique({
        where: { id: req.params.id },
        select: { id: true, userId: true, status: true, govtStatus: true, govtNote: true }
      });
      if (!post || post.status !== 'active') return { missing: true };

      const events = await tx.governmentCaseEvent.findMany({
        where: { postId: post.id },
        orderBy: { createdAt: 'asc' },
        select: { id: true, eventType: true, actorId: true, uploadId: true, createdAt: true }
      });
      const prior = [...events].reverse().find(event => event.eventType === 'resolution_reported');
      if (post.govtStatus !== 'pending_verification') return { conflict: 'Move the case to pending_verification before independent review' };
      const alreadyVerified = events.some(event => event.eventType === 'verified_resolved');
      if (!prior) return { conflict: 'Government must report resolution before independent verification' };
      if (!prior.uploadId) return { conflict: 'Private resolution evidence must be attached before independent verification' };
      const evidence = await tx.upload.findUnique({ where: { id: prior.uploadId }, select: { visibility: true } });
      if (!evidence || evidence.visibility !== 'private') return { conflict: 'Resolution evidence must remain private for independent review' };
      if (!canIndependentlyVerifyResolution(prior, req.user.id, alreadyVerified)) {
        return { forbidden: true };
      }

      const now = new Date();
      const row = await tx.governmentCaseEvent.create({
        data: {
          postId: post.id,
          actorId: req.user.id,
          reviewerId: req.user.id,
          eventType: 'verified_resolved',
          note: note.trim(),
          reviewedAt: now
        },
        select: { id: true, eventType: true, note: true, createdAt: true, reviewedAt: true }
      });
      await tx.post.update({
        where: { id: post.id },
        data: { govtStatus: 'resolved', govtNote: note.trim(), govtStatusUpdatedAt: now }
      });
      await createPrivilegedAudit(tx, req, {
        sourceModule: 'govt',
        targetType: 'post',
        targetId: post.id,
        action: 'govt_resolution_verified',
        reason: 'Government-reported resolution independently verified',
        before: { govtStatus: post.govtStatus || 'none' },
        after: { govtStatus: 'resolved', eventId: row.id }
      });
      return { row };
    });

    if (result.missing) return res.status(404).json({ error: 'Active post not found' });
    if (result.conflict) return res.status(409).json({ error: result.conflict });
    if (result.forbidden) return res.status(403).json({ error: 'Resolution requires an independent reviewer and may only be verified once' });
    try {
      const voters = await prisma.postVote.findMany({
        where: { postId: req.params.id },
        select: { userId: true }
      });
      const post = await prisma.post.findUnique({ where: { id: req.params.id }, select: { userId: true } });
      const recipients = [...new Set([post && post.userId, ...voters.map(row => row.userId)].filter(Boolean))];
      await createAndPushNotifications({
        type: 'govt_update',
        actorId: req.user.id,
        recipients,
        title: 'Resolution independently verified',
        body: 'The resolution of your issue has been independently verified.',
        data: { postId: req.params.id, govtStatus: 'resolved', eventId: result.row.id },
        skipIfMuted: false
      });
    } catch (notifyErr) {
      log.error({ mod: 'govt', reqId: req.id }, 'resolution verification committed but voter notification failed:', notifyErr);
    }
    return res.status(201).json(result.row);
  } catch (err) {
    if (err.code === 'P2002') return res.status(409).json({ error: 'Resolution has already been independently verified' });
    if (isRecordMissing(err)) return res.status(404).json({ error: 'Active post not found' });
    log.error({ mod: 'govt', reqId: req.id }, 'Independent resolution verification failed:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;

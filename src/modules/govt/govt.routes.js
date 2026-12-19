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
const { canCreateGovernmentCaseEvent, canIndependentlyVerifyResolution } = require('../../lib/governmentCaseLifecycle');
const log = require('../../lib/logger');
const { createPrivilegedAudit } = require('../../lib/privilegedAudit');
const { publicGovernmentCaseEventView } = require('../../lib/governmentCaseView');

// Middleware: only govt (or admin) users, and loads the requester's
// authoritative jurisdiction assignment from the DB (never from the client).
// Admins get req.govtJurisdiction = null (unrestricted).
// NOTE (correction 1): this unrestricted jurisdiction is about MANAGEMENT
// access — an administrator may browse any queue and update any issue. It is
// NOT a location permission: every response on these routes is serialised
// through publicPostView(), so an admin reads the same 2-dp approximation as
// everyone else. Admin access to unrelated govt management operations is
// deliberately left untouched.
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
      select: { id: true, userId: true, state: true, district: true, govtStatus: true, govtNote: true }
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
    const nextNote = govtNote || null;
    const updatedAt = new Date();
    const ops = [
      prisma.post.update({
        where: { id: postId },
        data: {
          govtStatus,
          govtNote: nextNote,
          govtStatusUpdatedAt: updatedAt
        }
      }),
      // Notify post owner
      prisma.notification.create({
        data: {
          userId: target.userId,
          type: 'govt_update',
          message: `Government updated status of your issue to "${govtStatus}"`,
          data: { postId, govtStatus, govtNote: nextNote }
        }
      })
    ];
    const previousStatus = target.govtStatus || 'none';
    const noteChanged = Boolean(target.govtNote) !== Boolean(nextNote);
    if (previousStatus !== govtStatus || noteChanged) {
      ops.push(createPrivilegedAudit(prisma, req, {
        sourceModule: 'govt',
        targetType: 'post',
        targetId: postId,
        action: 'govt_status_change',
        reason: `Government status changed from ${previousStatus} to ${govtStatus}`,
        before: { govtStatus: previousStatus, notePresent: Boolean(target.govtNote) },
        after: { govtStatus, notePresent: Boolean(nextNote) },
      }));
    }
    const [post] = await prisma.$transaction(ops);

    // S-6 (Phase 1 follow-up): the status update re-reads the row through
    // prisma.post.update, which returns the FULL raw Post — including the
    // author's `userId`. A government user updating an anonymous issue would
    // learn who filed it. Apply the same shared masking as the create
    // response, the feed, the detail endpoint and the government listing.
    // The transaction (status change + owner notification) is untouched: only
    // the response is serialised, and non-anonymous posts are returned as-is.
    //
    // LOC-7 / correction 3 (location privacy): the status-update response is
    // a BROWSING-shaped payload for EVERY audience — administrator, in-
    // jurisdiction responder, anyone. exactLocation() was removed from this
    // call site because "an update was acknowledged" is not a field-dispatch
    // brief: the responder keeps the operational workflow (status, note,
    // timestamp, owner notification) but reads the same 2-dp approximation as
    // every other surface. ADMIN reaching this route through govtOnly therefore
    // no longer inherits exact coordinates either (correction 1). If a future
    // field-response workflow needs the precise point, it must be a separate,
    // explicitly authorised and audited capability — see
    // PHASE_1_LOCATION_PRIVACY_CORRECTIONS_REPORT.md §7.
    res.json(publicPostView(post));
  } catch (err) {
    // Post deleted between the jurisdiction check and the update (P2025).
    if (isRecordMissing(err)) {
      return res.status(404).json({ error: 'Post not found' });
    }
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
  const uploadError = b.uploadId === undefined && b.eventType !== 'delivery_recorded' ? null : boundedText(b.uploadId, { min: 1, max: 64, name: 'uploadId', required: b.eventType === 'delivery_recorded' });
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
    if (b.eventType === 'delivery_recorded') {
      const upload = await prisma.upload.findFirst({ where: { id: b.uploadId, ownerId: req.user.id, visibility: 'private' }, select: { id: true } });
      if (!upload) return res.status(404).json({ error: 'Owned private delivery evidence upload not found' });
      if (has('delivery_recorded')) return res.status(409).json({ error: 'Delivery has already been recorded; use a separate follow-up workflow for another attempt' });
      uploadId = upload.id;
    }
    // Serialize event creation on the parent post. The lifecycle is append-only,
    // but its preconditions must be re-read under a row lock or concurrent
    // acknowledgement/no-response requests could both succeed.
    const result = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "Post" WHERE "id" = ${post.id} FOR UPDATE`;
      const latestEvents = await tx.governmentCaseEvent.findMany({ where: { postId: post.id }, orderBy: { createdAt: 'asc' }, select: { eventType: true, createdAt: true } });
      if (!canCreateGovernmentCaseEvent(b.eventType, latestEvents)) return { conflict: true };
      if (b.eventType === 'delivery_recorded') {
        const upload = await tx.upload.findFirst({ where: { id: b.uploadId, ownerId: req.user.id, visibility: 'private' }, select: { id: true } });
        if (!upload) return { missingUpload: true };
        uploadId = upload.id;
      }
      const row = await tx.governmentCaseEvent.create({ data: { postId: post.id, actorId: req.user.id, eventType: b.eventType, authorityName: b.authorityName ? b.authorityName.trim() : null, channel: b.channel ? b.channel.trim() : null, reference: b.reference ? b.reference.trim() : null, note: b.note ? b.note.trim() : null, uploadId }, select: { id: true, eventType: true, authorityName: true, channel: true, reference: true, note: true, createdAt: true } });
      return { row };
    });
    if (result.missingUpload) return res.status(404).json({ error: 'Owned private delivery evidence upload not found' });
    if (result.conflict) return res.status(409).json({ error: 'The required preceding government case event is missing or this event already exists' });
    return res.status(201).json(result.row);
  } catch (err) {
    if (err.code === 'P2002') return res.status(409).json({ error: 'This government case event has already been recorded' });
    log.error({ mod: 'govt', reqId: req.id }, 'Government event creation failed:', err); return res.status(500).json({ error: 'Server error' });
  }
});

// Resolution is only independently verified by moderator/admin, never by the
// government actor who reported the action. The original event stays immutable.
router.post('/posts/:id/events/verify-resolution', authRequired, requireAnyRole(['moderator', 'admin']), govtWriteLimiter, async (req, res) => {
  const note = req.body && req.body.note;
  const error = boundedText(note, { min: 3, max: 1500, name: 'note' });
  if (error) return res.status(400).json({ error });
  try {
    const post = await prisma.post.findUnique({ where: { id: req.params.id }, select: { id: true, state: true, district: true, status: true } });
    if (!post || post.status !== 'active') return res.status(404).json({ error: 'Active post not found' });
    const prior = await prisma.governmentCaseEvent.findFirst({ where: { postId: post.id, eventType: 'resolution_reported' }, orderBy: { createdAt: 'desc' } });
    if (!prior) return res.status(409).json({ error: 'Government must report resolution before independent verification' });
    const duplicate = await prisma.governmentCaseEvent.findFirst({ where: { postId: post.id, eventType: 'verified_resolved' } });
    if (!canIndependentlyVerifyResolution(prior, req.user.id, Boolean(duplicate))) return res.status(403).json({ error: 'Resolution requires an independent reviewer and may only be verified once' });
    const row = await prisma.governmentCaseEvent.create({ data: { postId: post.id, actorId: req.user.id, reviewerId: req.user.id, eventType: 'verified_resolved', note: note.trim(), reviewedAt: new Date() }, select: { id: true, eventType: true, note: true, createdAt: true, reviewedAt: true } });
    return res.status(201).json(row);
  } catch (err) {
    if (err.code === 'P2002') return res.status(409).json({ error: 'Resolution has already been independently verified' });
    log.error({ mod: 'govt', reqId: req.id }, 'Independent resolution verification failed:', err); return res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;

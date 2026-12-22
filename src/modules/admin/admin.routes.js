// src/modules/admin/admin.routes.js
const express = require('express');
const jwt = require('jsonwebtoken');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired, requireRole } = require('../../middleware/auth');
const { parsePagination } = require('../../lib/pagination');
const { isRecordMissing } = require('../../lib/prismaErrors');
const { publishUserRevocation } = require('../../lib/redis');
const log = require('../../lib/logger');
const { resolveKycAppeal } = require('../../lib/kycAppealLifecycle');
const { createPrivilegedAudit } = require('../../lib/privilegedAudit');
const { encryptSecret, getAdminConfig, setSetting, normalizeWorkspaceConfig } = require('../../lib/platformConfig');

// All routes here are admin-only
router.use(authRequired, requireRole('admin'));

// GET /admin/users?role=&status=&q=&limit=&offset=
router.get('/users', async (req, res) => {
  const {
    role,
    status,
    q
  } = req.query;

  const page = parsePagination(req.query, { defaultLimit: 50 });
  if (!page.ok) return res.status(400).json({ error: page.error });

  const where = {};

  if (role) where.role = role;
  if (status) where.status = status;

  if (q) {
    where.OR = [
      { phone: { contains: q } },
      { username: { contains: q, mode: 'insensitive' } },
      { displayName: { contains: q, mode: 'insensitive' } }
    ];
  }

  try {
    const users = await prisma.user.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: page.limit,
      skip: page.offset,
      select: {
        id: true,
        phone: true,
        username: true,
        displayName: true,
        role: true,
        status: true,
        govtState: true,
        govtDistrict: true,
        createdAt: true
      }
    });

    res.json(users);
  } catch (err) {
    log.error({ mod: 'admin' }, 'Error listing users:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /admin/users/ai-account — create a clearly labelled non-human test account.
// It has no phone number, cannot enter the citizen OTP flow, and receives a
// one-time 30-day session token for the admin-authorized test operator.
router.post('/users/ai-account', async (req, res) => {
  const username = 'fmi_ai_assistant';
  const displayName = 'FixMyIndia AI Assistant';
  const phone = `ai-service:${username}`; // internal unique identifier, not a telephone number
  try {
    const existing = await prisma.user.findFirst({
      where: { OR: [{ username }, { phone }] },
      select: { id: true, username: true, displayName: true },
    });
    if (existing) return res.status(409).json({ error: 'FMI AI Assistant account already exists', user: existing });

    const user = await prisma.$transaction(async (tx) => {
      const created = await tx.user.create({
        data: {
          phone, username, displayName, role: 'user', status: 'active',
          bio: 'AI test account operated by the FixMyIndia development assistant. Not a human citizen account.',
        },
        select: { id: true, username: true, displayName: true, role: true, status: true, bio: true, createdAt: true },
      });
      await createPrivilegedAudit(tx, req, {
        sourceModule: 'admin', targetType: 'user', targetId: created.id,
        action: 'admin_ai_test_account_created',
        reason: 'Admin created the transparently labelled FixMyIndia AI test account',
        after: { username, accountKind: 'ai_test_account' },
      });
      return created;
    });

    const token = jwt.sign({ id: user.id, roles: ['USER'] }, process.env.JWT_SECRET, { expiresIn: '30d' });
    return res.status(201).json({ success: true, user, token, tokenExpiresIn: '30d' });
  } catch (err) {
    if (err?.code === 'P2002') return res.status(409).json({ error: 'FMI AI Assistant account already exists' });
    log.error({ mod: 'admin', reqId: req.id }, 'Error creating AI test account:', err);
    return res.status(500).json({ error: 'Could not create AI test account' });
  }
});

// POST /admin/users/:id/role  { role }
router.post('/users/:id/role', async (req, res) => {
  const userId = req.params.id;
  const { role } = req.body;

  const allowed = ['user', 'support', 'moderator', 'govt', 'admin'];
  if (!role || !allowed.includes(role)) {
    return res.status(400).json({ error: 'Invalid role' });
  }

  try {
    const outcome = await prisma.$transaction(async (tx) => {
      const current = await tx.user.findUnique({
        where: { id: userId },
        select: { id: true, role: true },
      });
      if (!current) return { missing: true };

      const user = await tx.user.update({
        where: { id: userId },
        data: { role },
        // Admins need confirmation of the role change, not private account,
        // KYC or lifecycle diagnostics from the full Prisma row.
        select: { id: true, username: true, displayName: true, role: true, status: true },
      });
      if (current.role !== role) {
        await createPrivilegedAudit(tx, req, {
          sourceModule: 'admin',
          targetType: 'user',
          targetId: userId,
          action: 'admin_role_change',
          reason: `Admin changed role from ${current.role} to ${role}`,
          before: { role: current.role },
          after: { role },
        });
      }
      return { user };
    });
    if (outcome.missing) return res.status(404).json({ error: 'User not found' });
    res.json(outcome.user);
  } catch (err) {
    // Unknown user id in the path → 404, not a 500 (Phase 2 finding API-05).
    if (isRecordMissing(err)) {
      return res.status(404).json({ error: 'User not found' });
    }
    log.error({ mod: 'admin', reqId: req.id }, 'Error updating user role:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /admin/users/:id/status  { status }
router.post('/users/:id/status', async (req, res) => {
  const userId = req.params.id;
  const { status } = req.body;

  const allowed = ['active', 'banned', 'suspended', 'disabled', 'deleted'];
  if (!status || !allowed.includes(status)) {
    return res.status(400).json({ error: 'Invalid status' });
  }

  try {
    const outcome = await prisma.$transaction(async (tx) => {
      const current = await tx.user.findUnique({
        where: { id: userId },
        select: { id: true, status: true },
      });
      if (!current) return { missing: true };

      const user = await tx.user.update({
        where: { id: userId },
        data: {
          status,
          disabledAt: status === 'disabled' ? new Date() : null,
          deletedAt: status === 'deleted' ? new Date() : null
        },
        // Keep operational timestamps and private account data out of the
        // status-change response; the status itself is the required outcome.
        select: { id: true, username: true, displayName: true, role: true, status: true },
      });
      if (current.status !== status) {
        await createPrivilegedAudit(tx, req, {
          sourceModule: 'admin',
          targetType: 'user',
          targetId: userId,
          action: 'admin_status_change',
          reason: `Admin changed status from ${current.status} to ${status}`,
          before: { status: current.status },
          after: { status },
        });
      }
      return { user };
    });
    if (outcome.missing) return res.status(404).json({ error: 'User not found' });
    const user = outcome.user;

    // RES-01 (Phase 2 M3): tell every WS node to close this account's LIVE
    // sockets (they only checked status at handshake). A pub/sub failure must
    // never fail the admin action — HTTP requests re-check status per request
    // and the next handshake re-checks too, so the worst case is the previous
    // behaviour, not a broken status change.
    try {
      await publishUserRevocation(userId, status);
    } catch (err) {
      log.warn({ mod: 'admin', reqId: req.id }, 'revocation publish failed:', err && err.name);
    }

    res.json(user);
  } catch (err) {
    // Unknown user id in the path → 404, not a 500 (Phase 2 finding API-05).
    if (isRecordMissing(err)) {
      return res.status(404).json({ error: 'User not found' });
    }
    log.error({ mod: 'admin', reqId: req.id }, 'Error updating user status:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /admin/users/:id/jurisdiction  { govtState, govtDistrict? }
// Assigns (or clears) a govt user's jurisdiction — the authoritative server-
// side scope used by /govt routes. Only admins may set this; govt users can
// never self-assign. govtState must be present as a key (null clears);
// govtDistrict requires govtState.
router.post('/users/:id/jurisdiction', async (req, res) => {
  const userId = req.params.id;

  if (!req.body || !Object.prototype.hasOwnProperty.call(req.body, 'govtState')) {
    return res
      .status(400)
      .json({ error: 'govtState is required (null to clear the assignment)' });
  }

  const clean = (v) => {
    if (v == null) return null;
    const s = String(v).trim().replace(/\s+/g, ' ');
    return s === '' ? null : s;
  };
  const govtState = clean(req.body.govtState);
  const govtDistrict = clean(req.body.govtDistrict);

  if ((govtState && govtState.length > 100) || (govtDistrict && govtDistrict.length > 100)) {
    return res.status(400).json({ error: 'Jurisdiction values too long (max 100 chars)' });
  }
  if (govtDistrict && !govtState) {
    return res
      .status(400)
      .json({ error: 'govtState is required when govtDistrict is set' });
  }

  try {
    const outcome = await prisma.$transaction(async (tx) => {
      const user = await tx.user.findUnique({
        where: { id: userId },
        select: { id: true, role: true, govtState: true, govtDistrict: true }
      });
      if (!user) return { missing: true };
      if (user.role !== 'govt') return { invalidRole: true };

      const updated = await tx.user.update({
        where: { id: userId },
        data: { govtState, govtDistrict },
        select: { id: true, role: true, govtState: true, govtDistrict: true }
      });
      if (user.govtState !== govtState || user.govtDistrict !== govtDistrict) {
        await createPrivilegedAudit(tx, req, {
          sourceModule: 'admin',
          targetType: 'user',
          targetId: userId,
          action: 'admin_jurisdiction_change',
          reason: 'Admin changed government jurisdiction assignment',
          before: { govtState: user.govtState, govtDistrict: user.govtDistrict },
          after: { govtState, govtDistrict },
        });
      }
      return { updated };
    });
    if (outcome.missing) return res.status(404).json({ error: 'User not found' });
    if (outcome.invalidRole) {
      return res.status(400).json({ error: 'Jurisdiction can only be assigned to govt users' });
    }
    res.json(outcome.updated);
  } catch (err) {
    // The pre-check above normally404s; a concurrent delete between the
    // check and the update still surfaces as P2025 → also 404 (API-05).
    if (isRecordMissing(err)) {
      return res.status(404).json({ error: 'User not found' });
    }
    log.error({ mod: 'admin', reqId: req.id }, 'Error assigning jurisdiction:', err);
    res.status(500).json({ error: 'Server error' });
  }
});



// GET /admin/organizations?verificationStatus=pending&limit=&offset=
router.get('/organizations', async (req, res) => {
  const page = parsePagination(req.query, { defaultLimit: 30 });
  if (!page.ok) return res.status(400).json({ error: page.error });
  const verificationStatus = req.query.verificationStatus || 'pending';
  if (!['pending', 'verified', 'rejected', 'all'].includes(verificationStatus)) return res.status(400).json({ error: 'Invalid verificationStatus' });
  try {
    const rows = await prisma.organization.findMany({
      where: verificationStatus === 'all' ? {} : { verificationStatus },
      orderBy: { createdAt: 'asc' }, take: page.limit, skip: page.offset,
      select: {
        id: true, name: true, slug: true, description: true, organizationType: true,
        registrationNumber: true, website: true, contactEmail: true,
        contactPhone: true, state: true, district: true, focusAreas: true,
        verificationStatus: true, verificationNote: true, ownerId: true,
        verifiedAt: true, createdAt: true, updatedAt: true,
        owner: { select: { id: true, username: true, displayName: true } }
      }
    });
    return res.json(rows);
  } catch (err) {
    log.error({ mod: 'admin', reqId: req.id }, 'Error listing organisations:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// POST /admin/organizations/:id/verification { status: verified|rejected, note? }
router.post('/organizations/:id/verification', async (req, res) => {
  const { status, note } = req.body || {};
  if (!['verified', 'rejected'].includes(status)) return res.status(400).json({ error: 'status must be verified or rejected' });
  if (note != null && (typeof note !== 'string' || note.trim().length > 1000)) return res.status(400).json({ error: 'note must be at most 1000 characters' });
  try {
    const existing = await prisma.organization.findUnique({ where: { id: req.params.id }, select: { id: true, ownerId: true, verificationStatus: true } });
    if (!existing) return res.status(404).json({ error: 'Organisation not found' });
    if (status === 'verified') {
      const competing = await prisma.organization.findFirst({
        where: { ownerId: existing.ownerId, id: { not: req.params.id }, verificationStatus: { in: ['pending', 'verified'] } },
        select: { id: true },
      });
      if (competing) return res.status(409).json({ error: 'The owner already has another organisation awaiting or holding verification' });
    }
    const updated = await prisma.$transaction(async (tx) => {
      const organization = await tx.organization.update({
        where: { id: req.params.id },
        data: { verificationStatus: status, verificationNote: note ? note.trim() : null, verifiedById: req.user.id, verifiedAt: status === 'verified' ? new Date() : null },
        // Return the decision summary only. Internal verification notes and
        // staff identity/timestamps remain available through staff workflows.
        select: { id: true, name: true, slug: true, verificationStatus: true, ownerId: true }
      });
      if (existing.verificationStatus !== status) {
        await createPrivilegedAudit(tx, req, {
          sourceModule: 'admin',
          targetType: 'organization',
          targetId: organization.id,
          action: 'organization_verification_change',
          reason: 'Admin changed organisation verification status',
          before: { verificationStatus: existing.verificationStatus },
          after: { verificationStatus: status },
        });
      }
      await tx.notification.create({
        data: {
          userId: organization.ownerId,
          type: 'organization_verification',
          message: status === 'verified' ? `Your organisation "${organization.name}" has been verified.` : `Your organisation "${organization.name}" was not verified. Review the note and contact support if you need help.`,
          data: { organizationId: organization.id, verificationStatus: status, note: note ? note.trim() : null },
          outbox: { create: {} },
        }
      });
      return organization;
    });
    return res.json(updated);
  } catch (err) {
    if (isRecordMissing(err)) return res.status(404).json({ error: 'Organisation not found' });
    if (err.code === 'P2002') return res.status(409).json({ error: 'The owner already has another organisation awaiting or holding verification' });
    log.error({ mod: 'admin', reqId: req.id }, 'Error verifying organisation:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// GET /admin/audit-log?targetType=&targetId=&action=&sourceModule=&actorId=&limit=&offset=
router.get('/audit-log', async (req, res) => {
  const page = parsePagination(req.query, { defaultLimit: 50 });
  if (!page.ok) return res.status(400).json({ error: page.error });

  const where = {};
  const filters = {
    targetType: 'targetType',
    targetId: 'targetId',
    action: 'action',
    sourceModule: 'sourceModule',
    requestId: 'requestId',
    actorId: 'moderatorId',
  };
  for (const [queryKey, field] of Object.entries(filters)) {
    const value = req.query[queryKey];
    if (value === undefined) continue;
    if (typeof value !== 'string' || value.trim().length < 1 || value.trim().length > 128) {
      return res.status(400).json({ error: `${queryKey} must be a string of 1–128 characters` });
    }
    where[field] = value.trim();
  }

  try {
    const [items, total] = await Promise.all([
      prisma.moderationAction.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: page.limit,
        skip: page.offset,
        select: {
          id: true, moderatorId: true, actorRole: true, sourceModule: true,
          requestId: true, targetType: true, targetId: true, action: true,
          reason: true, before: true, after: true, createdAt: true,
          moderator: { select: { id: true, username: true, displayName: true } },
        },
      }),
      prisma.moderationAction.count({ where }),
    ]);
    return res.json({ items, pagination: { limit: page.limit, offset: page.offset, total } });
  } catch (err) {
    log.error({ mod: 'admin', reqId: req.id }, 'Error listing privileged audit log:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// GET /admin/kyc/appeals?status=pending&limit=&offset=
router.get('/kyc/appeals', async (req, res) => {
  const page = parsePagination(req.query, { defaultLimit: 30 });
  if (!page.ok) return res.status(400).json({ error: page.error });
  const status = req.query.status || 'pending';
  if (!['pending', 'approved', 'rejected', 'all'].includes(status)) {
    return res.status(400).json({ error: 'Invalid appeal status' });
  }
  try {
    const appeals = await prisma.kycAppeal.findMany({
      where: status === 'all' ? {} : { status },
      orderBy: { createdAt: 'asc' },
      take: page.limit,
      skip: page.offset,
      select: {
        id: true, reason: true, status: true, reviewNote: true,
        reviewedAt: true, createdAt: true,
        user: { select: { id: true, username: true, displayName: true } },
        kyc: {
          select: {
            id: true, docType: true, fullName: true, nameOnDoc: true,
            maskedDocNumber: true, status: true, rejectionReason: true, createdAt: true,
          },
        },
      },
    });
    return res.json(appeals);
  } catch (err) {
    log.error({ mod: 'admin', reqId: req.id }, 'Error listing KYC appeals:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// GET /admin/kyc?status=pending|verified|rejected|all&limit=&offset=
// Exposes only masked identity metadata to the admin review queue.
router.get('/kyc', async (req, res) => {
  const page = parsePagination(req.query, { defaultLimit: 50 });
  if (!page.ok) return res.status(400).json({ error: page.error });
  const status = req.query.status || 'pending';
  if (!['pending', 'verified', 'rejected', 'all'].includes(status)) {
    return res.status(400).json({ error: 'Invalid KYC status' });
  }
  try {
    const rows = await prisma.userKyc.findMany({
      where: status === 'all' ? {} : { status },
      orderBy: { createdAt: 'desc' },
      take: page.limit,
      skip: page.offset,
      select: {
        id: true, userId: true, docType: true, fullName: true, nameOnDoc: true,
        maskedDocNumber: true, status: true, method: true, provider: true,
        rejectionReason: true, createdAt: true, verifiedAt: true, reviewedAt: true,
        user: { select: { id: true, displayName: true, username: true, role: true } },
      },
    });
    return res.json(rows);
  } catch (err) {
    log.error({ mod: 'admin', reqId: req.id }, 'Error listing KYC records:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// POST /admin/kyc/:id/review { status: verified|rejected, note }
router.post('/kyc/:id/review', async (req, res) => {
  const { status, note } = req.body || {};
  if (!['verified', 'rejected'].includes(status)) {
    return res.status(400).json({ error: 'status must be verified or rejected' });
  }
  if (typeof note !== 'string' || note.trim().length < 5 || note.trim().length > 1000) {
    return res.status(400).json({ error: 'A review note between 5 and 1000 characters is required' });
  }
  const now = new Date();
  try {
    const result = await prisma.$transaction(async (tx) => {
      const current = await tx.userKyc.findUnique({
        where: { id: req.params.id },
        select: { id: true, userId: true, status: true },
      });
      if (!current) return { missing: true };
      const kyc = await tx.userKyc.update({
        where: { id: current.id },
        data: {
          status,
          verifiedAt: status === 'verified' ? now : null,
          rejectionReason: status === 'rejected' ? note.trim() : null,
          reviewedById: req.user.id,
          reviewedAt: now,
        },
        select: { id: true, status: true, verifiedAt: true, rejectionReason: true, reviewedAt: true },
      });
      await createPrivilegedAudit(tx, req, {
        sourceModule: 'admin', targetType: 'kyc', targetId: current.id,
        action: `admin_kyc_${status}`,
        reason: note.trim(),
        before: { status: current.status }, after: { status },
      });
      await tx.notification.create({
        data: {
          userId: current.userId,
          type: 'kyc_review',
          message: status === 'verified'
            ? 'Your identity verification was approved.'
            : 'Your identity verification was not approved. Review the decision and submit again.',
          data: { kycId: current.id, status, note: note.trim() },
          outbox: { create: {} },
        },
      });
      return { kyc };
    });
    if (result.missing) return res.status(404).json({ error: 'KYC record not found' });
    return res.json(result.kyc);
  } catch (err) {
    if (isRecordMissing(err)) return res.status(404).json({ error: 'KYC record not found' });
    log.error({ mod: 'admin', reqId: req.id }, 'Error reviewing KYC record:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// POST /admin/kyc/appeals/:id/review { decision: approve|reject, note? }
router.post('/kyc/appeals/:id/review', async (req, res) => {
  const { decision, note } = req.body || {};
  if (!['approve', 'reject'].includes(decision)) {
    return res.status(400).json({ error: 'decision must be approve or reject' });
  }
  if (note != null && (typeof note !== 'string' || note.trim().length > 1000)) {
    return res.status(400).json({ error: 'note must be at most 1000 characters' });
  }
  const transition = resolveKycAppeal(decision);
  const now = new Date();

  try {
    const result = await prisma.$transaction(async (tx) => {
      const current = await tx.kycAppeal.findUnique({
        where: { id: req.params.id },
        select: { id: true, kycId: true, userId: true, status: true, kyc: { select: { status: true } } },
      });
      if (!current) return { kind: 'missing' };

      const claimed = await tx.kycAppeal.updateMany({
        where: { id: current.id, status: 'pending' },
        data: {
          status: transition.appealStatus,
          pendingKey: null,
          reviewNote: note ? note.trim() : null,
          reviewedById: req.user.id,
          reviewedAt: now,
        },
      });
      if (claimed.count !== 1) return { kind: 'conflict' };

      const kyc = await tx.userKyc.update({
        where: { id: current.kycId },
        data: {
          status: transition.kycStatus,
          verifiedAt: transition.verifiedAt,
          rejectionReason: transition.rejectionReason,
          reviewedById: req.user.id,
          reviewedAt: now,
        },
        select: { id: true, status: true, verifiedAt: true, rejectionReason: true },
      });

      await createPrivilegedAudit(tx, req, {
        sourceModule: 'admin',
        targetType: 'kyc',
        targetId: current.kycId,
        action: `kyc_appeal_${decision}`,
        reason: note ? note.trim() : (decision === 'approve' ? 'Admin approved KYC appeal' : 'Admin rejected KYC appeal'),
        before: { status: current.kyc.status },
        after: { status: transition.kycStatus },
      });

      await tx.notification.create({
        data: {
          userId: current.userId,
          type: 'kyc_appeal_review',
          message: decision === 'approve'
            ? 'Your KYC appeal was approved. Your identity is now verified.'
            : 'Your KYC appeal was reviewed and not approved. Please review the decision note.',
          data: { appealId: current.id, decision, note: note ? note.trim() : null },
          outbox: { create: {} },
        },
      });
      return { kind: 'updated', appealId: current.id, status: transition.appealStatus, kyc };
    });

    if (result.kind === 'missing') return res.status(404).json({ error: 'KYC appeal not found' });
    if (result.kind === 'conflict') return res.status(409).json({ error: 'KYC appeal has already been reviewed' });
    return res.json(result);
  } catch (err) {
    if (isRecordMissing(err)) return res.status(404).json({ error: 'KYC appeal not found' });
    log.error({ mod: 'admin', reqId: req.id }, 'Error reviewing KYC appeal:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});


// GET /admin/notification-outbox/dead — inspect terminal delivery failures.
// Notification payloads and device tokens are deliberately not returned.
router.get('/notification-outbox/dead', async (req, res) => {
  const page = parsePagination(req.query, { defaultLimit: 50, maxLimit: 100 });
  if (!page.ok) return res.status(400).json({ error: page.error });
  try {
    const jobs = await prisma.notificationOutbox.findMany({
      where: { status: 'dead' },
      orderBy: { deadAt: 'desc' },
      take: page.limit,
      skip: page.offset,
      select: { id: true, notificationId: true, attempts: true, lastError: true, createdAt: true, deadAt: true },
    });
    return res.json(jobs);
  } catch (err) {
    log.error({ mod: 'admin', reqId: req.id }, 'Error listing dead notification jobs:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// POST /admin/notification-outbox/:id/retry — explicitly requeue a dead job.
router.post('/notification-outbox/:id/retry', async (req, res) => {
  const id = req.params.id;
  if (typeof id !== 'string' || id.length < 1 || id.length > 128) {
    return res.status(400).json({ error: 'Invalid outbox ID' });
  }
  try {
    const result = await prisma.$transaction(async (tx) => {
      const current = await tx.notificationOutbox.findUnique({
        where: { id },
        select: { id: true, status: true, attempts: true },
      });
      if (!current) return { missing: true };
      if (current.status !== 'dead') return { conflict: true, status: current.status };
      const changed = await tx.notificationOutbox.updateMany({
        where: { id, status: 'dead' },
        data: { status: 'pending', attempts: 0, availableAt: new Date(), lockedAt: null, lockedBy: null, lastError: null, deadAt: null },
      });
      if (changed.count !== 1) return { conflict: true, status: 'changed' };
      await createPrivilegedAudit(tx, req, {
        sourceModule: 'admin',
        targetType: 'notification_outbox',
        targetId: id,
        action: 'notification_outbox_retry',
        before: { status: current.status, attempts: current.attempts },
        after: { status: 'pending', attempts: 0 },
      });
      return { retried: true };
    });
    if (result.missing) return res.status(404).json({ error: 'Outbox job not found' });
    if (result.conflict) return res.status(409).json({ error: 'Only dead-letter jobs can be retried', status: result.status });
    return res.json({ success: true, status: 'pending' });
  } catch (err) {
    log.error({ mod: 'admin', reqId: req.id }, 'Error retrying dead notification job:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// Platform-wide feature and provider controls. Values are read by the API at
// request time, so toggles and credential rotations do not require a restart.
router.get('/provider-usage', async (req, res) => {
  try {
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const rows = await prisma.providerUsageEvent.findMany({
      where: { provider: 'cashfree', createdAt: { gte: since } },
      select: { status: true, costPaise: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
      take: 5000,
    });
    const summary = rows.reduce((acc, row) => {
      acc.total += 1;
      if (row.status === 'success') acc.successful += 1;
      if (row.status === 'error') acc.failed += 1;
      acc.estimatedCostPaise += row.costPaise || 0;
      return acc;
    }, { total: 0, successful: 0, failed: 0, estimatedCostPaise: 0 });
    return res.json({ periodDays: 30, capped: rows.length === 5000, ...summary });
  } catch (err) {
    log.error({ mod: 'admin', reqId: req.id }, 'Error reading provider usage:', err);
    return res.status(500).json({ error: 'Could not read provider usage' });
  }
});
router.get('/platform-settings', async (req, res) => {
  try {
    return res.json(await getAdminConfig());
  } catch (err) {
    log.error({ mod: 'admin', reqId: req.id }, 'Error reading platform settings:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.patch('/platform-settings', async (req, res) => {
  const body = req.body || {};
  const boolFields = {
    kycEnabled: 'kyc_enabled',
    cashfreeEnabled: 'cashfree_enabled',
    videoUploadsEnabled: 'video_uploads_enabled',
    liveStreamingEnabled: 'live_streaming_enabled',
    integrationsEnabled: 'integrations_enabled',
  };
  const changes = [];
  if (Object.prototype.hasOwnProperty.call(body, 'workspaceConfig')) {
    try {
      const workspaceConfig = normalizeWorkspaceConfig(body.workspaceConfig);
      changes.push({ key: 'workspace_config', value: workspaceConfig, auditValue: workspaceConfig });
    } catch (err) {
      return res.status(400).json({ error: err.message || 'Invalid workspace configuration' });
    }
  }
  for (const [field, key] of Object.entries(boolFields)) {
    if (Object.prototype.hasOwnProperty.call(body, field)) {
      if (typeof body[field] !== 'boolean') {
        return res.status(400).json({ error: field + ' must be a boolean' });
      }
      changes.push({ key, value: body[field], auditValue: body[field] });
    }
  }

  if (Object.prototype.hasOwnProperty.call(body, 'cashfreeClientId')) {
    if (typeof body.cashfreeClientId !== 'string' || body.cashfreeClientId.trim().length < 5 || body.cashfreeClientId.length > 200) {
      return res.status(400).json({ error: 'cashfreeClientId must be a valid non-empty string (max 200 chars)' });
    }
    changes.push({ key: 'cashfree_client_id', value: body.cashfreeClientId.trim(), auditValue: 'updated' });
  }
  if (Object.prototype.hasOwnProperty.call(body, 'cashfreeClientSecret')) {
    if (typeof body.cashfreeClientSecret !== 'string' || body.cashfreeClientSecret.length < 8 || body.cashfreeClientSecret.length > 500) {
      return res.status(400).json({ error: 'cashfreeClientSecret must be a valid non-empty string (max 500 chars)' });
    }
    try {
      changes.push({ key: 'cashfree_client_secret', value: encryptSecret(body.cashfreeClientSecret), auditValue: 'rotated' });
    } catch (err) {
      log.error({ mod: 'admin', reqId: req.id }, 'Could not encrypt provider credential');
      return res.status(503).json({ error: 'Secure credential storage is unavailable' });
    }
  }
  if (Object.prototype.hasOwnProperty.call(body, 'imageKitPrivateKey')) {
    if (typeof body.imageKitPrivateKey !== 'string' || body.imageKitPrivateKey.trim().length < 12 || body.imageKitPrivateKey.trim().length > 500) {
      return res.status(400).json({ error: 'imageKitPrivateKey must be a valid non-empty key (max 500 chars)' });
    }
    try {
      changes.push({ key: 'imagekit_private_key', value: encryptSecret(body.imageKitPrivateKey.trim()), auditValue: 'rotated' });
    } catch (err) {
      log.error({ mod: 'admin', reqId: req.id }, 'Could not encrypt ImageKit credential');
      return res.status(503).json({ error: 'Secure credential storage is unavailable' });
    }
  }
  if (Object.prototype.hasOwnProperty.call(body, 'imageKitPublicKey')) {
    if (typeof body.imageKitPublicKey !== 'string' || !/^public_[A-Za-z0-9_-]{8,200}$/.test(body.imageKitPublicKey.trim())) {
      return res.status(400).json({ error: 'imageKitPublicKey must be a valid ImageKit public key' });
    }
    changes.push({ key: 'imagekit_public_key', value: body.imageKitPublicKey.trim(), auditValue: 'updated' });
  }
  if (Object.prototype.hasOwnProperty.call(body, 'imageKitUrlEndpoint')) {
    let endpoint;
    try { endpoint = new URL(String(body.imageKitUrlEndpoint).trim()); } catch { endpoint = null; }
    if (!endpoint || endpoint.protocol !== 'https:' || !/^([a-z0-9-]+\.)*imagekit\.io$/i.test(endpoint.hostname) || endpoint.pathname === '/' || endpoint.search || endpoint.hash) {
      return res.status(400).json({ error: 'imageKitUrlEndpoint must be a valid HTTPS ImageKit URL endpoint' });
    }
    changes.push({ key: 'imagekit_url_endpoint', value: endpoint.toString().replace(/\/+$/, ''), auditValue: endpoint.toString().replace(/\/+$/, '') });
  }

  if (Object.prototype.hasOwnProperty.call(body, 'cashfreeCostPaise')) {
    if (!Number.isInteger(body.cashfreeCostPaise) || body.cashfreeCostPaise < 0 || body.cashfreeCostPaise > 1000000) {
      return res.status(400).json({ error: 'cashfreeCostPaise must be an integer between 0 and 1000000' });
    }
    changes.push({ key: 'cashfree_cost_paise', value: body.cashfreeCostPaise, auditValue: body.cashfreeCostPaise });
  }

  if (Object.prototype.hasOwnProperty.call(body, 'cashfreeBaseUrl')) {
    const allowed = ['https://sandbox.cashfree.com', 'https://api.cashfree.com'];
    if (typeof body.cashfreeBaseUrl !== 'string' || !allowed.includes(body.cashfreeBaseUrl.trim())) {
      return res.status(400).json({ error: 'cashfreeBaseUrl must be a supported Cashfree API URL' });
    }
    changes.push({ key: 'cashfree_base_url', value: body.cashfreeBaseUrl.trim(), auditValue: body.cashfreeBaseUrl.trim() });
  }

  if (changes.length === 0) {
    return res.status(400).json({ error: 'No supported platform settings supplied' });
  }

  try {
    await prisma.$transaction(async (tx) => {
      for (const change of changes) {
        const current = await tx.platformSetting.findUnique({
          where: { key: change.key },
          select: { value: true },
        });
        await setSetting(tx, change.key, change.value, req.user.id);
        const beforeValue = ['cashfree_client_secret', 'imagekit_private_key'].includes(change.key)
          ? (current ? 'configured' : 'not_configured')
          : (change.key === 'cashfree_client_id' ? (current ? 'configured' : 'not_configured') : (current ? current.value : null));
        await createPrivilegedAudit(tx, req, {
          sourceModule: 'admin',
          targetType: 'platform_setting',
          targetId: change.key,
          action: 'platform_setting_updated',
          reason: 'Super admin updated a platform setting',
          before: { value: beforeValue },
          after: { value: change.auditValue },
        });
      }
    });
    return res.json({ success: true, settings: await getAdminConfig() });
  } catch (err) {
    log.error({ mod: 'admin', reqId: req.id }, 'Error updating platform settings:', err);
    return res.status(500).json({ error: 'Could not update platform settings' });
  }
});

module.exports = router;

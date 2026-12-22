const express = require('express');
const crypto = require('node:crypto');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired, requireKycVerified, requireAnyRole } = require('../../middleware/auth');
const { postWriteLimiter } = require('../../middleware/rateLimit');
const { parsePagination } = require('../../lib/pagination');
const { boundedText, LIMITS } = require('../../lib/validators');
const log = require('../../lib/logger');
const { safeOrganizationView } = require('../../lib/organizationView');
const { publicInitiativeView } = require('../../lib/initiativeView');
const { publicPostView } = require('../../lib/locationPrivacy');
const { canTransitionInitiativeStatus } = require('../../lib/initiativeLifecycle');
const { canTransitionVolunteerStatus } = require('../../lib/volunteerLifecycle');
const { createAndPushNotifications } = require('../notifications/service');
const { canTransitionMilestoneStatus } = require('../../lib/initiativeMilestoneLifecycle');
const { canReviewOutcomeVerification, canRequestOutcomeVerification } = require('../../lib/initiativeOutcomeVerificationLifecycle');

const slug = (value) => `${String(value).toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'initiative'}-${crypto.randomBytes(4).toString('hex')}`;
const optional = (value) => value == null || value === '' ? null : String(value).trim();

// Private evidence URLs are returned only by endpoints that have already
// authorised the organisation manager or independent reviewer. The file
// route performs its own per-request authorisation before serving bytes.
const privateUploadView = (upload) => upload ? { path: '/files/' + upload.storageName, mimeType: upload.mimeType, sizeBytes: upload.sizeBytes } : null;
const privateEvidenceView = ({ upload, ...evidence }) => ({ ...evidence, upload: privateUploadView(upload) });

async function managedOrganization(userId, organizationId) {
  return prisma.organization.findFirst({ where: { id: organizationId, verificationStatus: 'verified', members: { some: { userId, role: { in: ['owner', 'admin'] } } } }, select: { id: true } });
}

router.post('/organizations', authRequired, postWriteLimiter, async (req, res) => {
  const b = req.body || {};
  const organizationTypes = ['ngo', 'company', 'government', 'school', 'community', 'other'];
  const organizationType = b.organizationType == null ? 'community' : String(b.organizationType).trim().toLowerCase();
  if (!organizationTypes.includes(organizationType)) return res.status(400).json({ error: 'Invalid organisation type' });
  const errors = [
    boundedText(b.name, { min: 2, max: 160, name: 'name' }),
    boundedText(b.description, { min: 20, max: 4000, name: 'description' }),
    boundedText(b.state, { min: 2, max: LIMITS.regionName, name: 'state' }),
    boundedText(b.district, { max: LIMITS.regionName, name: 'district', required: false }),
    boundedText(b.contactEmail, { max: 254, name: 'contactEmail', required: false }),
    boundedText(b.contactPhone, { max: 20, name: 'contactPhone', required: false })
  ].filter(Boolean);
  if (errors.length) return res.status(400).json({ error: errors[0] });
  if (b.focusAreas !== undefined && !Array.isArray(b.focusAreas)) return res.status(400).json({ error: 'focusAreas must be an array' });
  if (b.contactEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(b.contactEmail.trim())) return res.status(400).json({ error: 'contactEmail must be a valid email address' });
  const focusAreas = Array.isArray(b.focusAreas) ? [...new Set(b.focusAreas.map(v => String(v).trim()).filter(Boolean))] : [];
  if (focusAreas.length > 12 || focusAreas.some(v => v.length > 60)) return res.status(400).json({ error: 'focusAreas must contain at most 12 values of 60 characters each' });
  const website = optional(b.website);
  if (website) { try { const u = new URL(website); if (!['http:', 'https:'].includes(u.protocol)) throw new Error(); } catch { return res.status(400).json({ error: 'website must be a valid HTTP or HTTPS URL' }); } }
  const registrationNumber = optional(b.registrationNumber);
  if (registrationNumber && registrationNumber.length > 100) return res.status(400).json({ error: 'registrationNumber is too long' });
  try {
    const existing = await prisma.organization.findFirst({ where: { ownerId: req.user.id, verificationStatus: { in: ['pending', 'verified'] } }, select: { id: true } });
    if (existing) return res.status(409).json({ error: 'You already own an organisation awaiting or holding verification', organizationId: existing.id });
    const org = await prisma.$transaction(async tx => {
      const created = await tx.organization.create({ data: { name: b.name.trim(), slug: slug(b.name), description: b.description.trim(), organizationType, registrationNumber, website, contactEmail: optional(b.contactEmail), contactPhone: optional(b.contactPhone), state: b.state.trim(), district: optional(b.district), focusAreas, ownerId: req.user.id } });
      await tx.organizationMember.create({ data: { organizationId: created.id, userId: req.user.id, role: 'owner' } });
      return created;
    });
    return res.status(201).json(safeOrganizationView(org));
  } catch (err) {
    if (err.code === 'P2002') {
      const active = await prisma.organization.findFirst({
        where: { ownerId: req.user.id, verificationStatus: { in: ['pending', 'verified'] } },
        select: { id: true },
      }).catch(() => null);
      if (active) return res.status(409).json({ error: 'You already own an organisation awaiting or holding verification', organizationId: active.id });
      return res.status(409).json({ error: 'An organisation with that registration number already exists' });
    }
    log.error({ mod: 'initiatives', reqId: req.id }, 'Organisation submission failed:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// GET /initiatives/organizations/directory — public-safe verified partner lookup.
router.get('/organizations/directory', async (req, res) => {
  const page = parsePagination(req.query, { defaultLimit: 20, maxLimit: 50 });
  if (!page.ok) return res.status(400).json({ error: page.error });
  const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 100) : '';
  const state = typeof req.query.state === 'string' ? req.query.state.trim().slice(0, LIMITS.regionName) : '';
  const district = typeof req.query.district === 'string' ? req.query.district.trim().slice(0, LIMITS.regionName) : '';
  try {
    const rows = await prisma.organization.findMany({
      where: {
        verificationStatus: 'verified',
        ...(search ? { name: { contains: search, mode: 'insensitive' } } : {}),
        ...(state ? { state: { equals: state, mode: 'insensitive' } } : {}),
        ...(district ? { district: { equals: district, mode: 'insensitive' } } : {}),
      },
      orderBy: [{ name: 'asc' }, { createdAt: 'desc' }],
      take: page.limit,
      skip: page.offset,
      select: {
        id: true, name: true, slug: true, organizationType: true, state: true, district: true,
        focusAreas: true,
        tagline: true, avatarPath: true, coverPath: true,
        _count: { select: { initiatives: true, followers: true, socialPosts: { where: { status: 'published' } } } },
      },
    });
    return res.json(rows.map(({ _count, ...row }) => ({ ...row, initiativeCount: _count.initiatives, followerCount: _count.followers, postCount: _count.socialPosts })));
  } catch (err) {
    log.error({ mod: 'initiatives', reqId: req.id }, 'Verified organisation directory lookup failed:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.get('/organizations/me', authRequired, async (req, res) => {
  try {
    const rows = await prisma.organization.findMany({ where: { members: { some: { userId: req.user.id } } }, include: { members: { where: { userId: req.user.id }, select: { role: true } }, _count: { select: { initiatives: true } } }, orderBy: { createdAt: 'desc' } });
    return res.json(rows.map(safeOrganizationView));
  } catch (err) { log.error({ mod: 'initiatives', reqId: req.id }, 'Organisation lookup failed:', err); return res.status(500).json({ error: 'Server error' }); }
});

router.get('/organizations/:id', authRequired, async (req, res) => {
  try {
    const organization = await prisma.organization.findFirst({
      where: { id: req.params.id, verificationStatus: 'verified' },
      select: {
        id: true, name: true, slug: true, description: true, organizationType: true,
        website: true, state: true, district: true, focusAreas: true, verifiedAt: true,
        _count: { select: { members: true, initiatives: true } },
        initiatives: {
          where: { status: 'published' },
          orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }],
          take: 30,
          include: { organization: { select: { id: true, name: true, slug: true } }, _count: { select: { issues: true, milestones: true } } },
        },
      },
    });
    if (!organization) return res.status(404).json({ error: 'Verified organisation not found' });
    const { _count, initiatives, ...profile } = organization;
    return res.json({ ...profile, memberCount: _count.members, initiativeCount: _count.initiatives, initiatives: initiatives.map(publicInitiativeView) });
  } catch (err) {
    log.error({ mod: 'initiatives', reqId: req.id }, 'Organisation profile lookup failed:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// GET /initiatives/managed — private workspace for verified organisation owners/admins.
router.get('/managed', authRequired, async (req, res) => {
  const page = parsePagination(req.query, { defaultLimit: 20 });
  if (!page.ok) return res.status(400).json({ error: page.error });
  try {
    const rows = await prisma.initiative.findMany({
      where: {
        organization: {
          verificationStatus: 'verified',
          members: { some: { userId: req.user.id, role: { in: ['owner', 'admin'] } } },
        },
      },
      orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }],
      take: page.limit,
      skip: page.offset,
      include: {
        organization: { select: { id: true, name: true, slug: true } },
        _count: { select: { issues: true, milestones: true } },
      },
    });
    return res.json(rows.map(row => ({
      ...publicInitiativeView(row),
      _count: { ...publicInitiativeView(row)._count, milestones: row._count.milestones },
    })));
  } catch (err) {
    log.error({ mod: 'initiatives', reqId: req.id }, 'Managed initiative listing failed:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// GET /initiatives/contributions/incoming — claims awaiting the named partner organisation's response.
router.get('/contributions/incoming', authRequired, requireKycVerified, async (req, res) => {
  const page = parsePagination(req.query, { defaultLimit: 30 });
  if (!page.ok) return res.status(400).json({ error: page.error });
  try {
    const rows = await prisma.initiativeContribution.findMany({
      where: {
        status: 'claimed',
        contributorOrganization: {
          verificationStatus: 'verified',
          members: { some: { userId: req.user.id, role: { in: ['owner', 'admin'] } } },
        },
      },
      orderBy: [{ createdAt: 'desc' }],
      take: page.limit,
      skip: page.offset,
      select: {
        id: true, initiativeId: true, contributorName: true, contributorType: true,
        role: true, description: true, status: true, createdAt: true,
        initiative: { select: { id: true, title: true, state: true, district: true, organization: { select: { name: true } } } },
        _count: { select: { evidence: true } },
      },
    });
    return res.json(rows.map(({ _count, ...row }) => ({ ...row, evidenceCount: _count.evidence })));
  } catch (err) {
    log.error({ mod: 'initiatives', reqId: req.id }, 'Incoming contribution lookup failed:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// GET /initiatives/:id/management — owner/admin workspace data.
// Private upload identifiers and storage paths are deliberately omitted.
router.get('/:id/management', authRequired, requireKycVerified, async (req, res) => {
  try {
    const initiative = await prisma.initiative.findUnique({
      where: { id: req.params.id },
      include: {
        organization: { select: { id: true, name: true, slug: true } },
        _count: { select: { issues: true, milestones: true, volunteerApplications: true, contributions: true } },
      },
    });
    if (!initiative) return res.status(404).json({ error: 'Initiative not found' });
    if (!await managedOrganization(req.user.id, initiative.organizationId)) {
      return res.status(403).json({ error: 'Verified organisation owner or admin access required' });
    }
    const [milestones, volunteerApplications, contributions] = await Promise.all([
      prisma.initiativeMilestone.findMany({
        where: { initiativeId: initiative.id },
        orderBy: { createdAt: 'asc' },
        select: {
          id: true, title: true, description: true, status: true,
          targetDate: true, completedAt: true, createdAt: true, updatedAt: true,
          _count: { select: { evidence: true } },
          outcomeVerifications: {
            orderBy: { createdAt: 'desc' }, take: 1,
            select: { id: true, status: true, requestNote: true, reviewNote: true, createdAt: true, reviewedAt: true },
          },
        },
      }),
      prisma.volunteerApplication.findMany({
        where: { initiativeId: initiative.id },
        orderBy: { createdAt: 'desc' },
        take: 100,
        select: {
          id: true, status: true, message: true, reviewNote: true,
          createdAt: true, updatedAt: true,
          applicant: { select: { id: true, displayName: true, username: true, avatarPath: true } },
        },
      }),
      prisma.initiativeContribution.findMany({
        where: { initiativeId: initiative.id },
        orderBy: { createdAt: 'desc' },
        take: 100,
        select: {
          id: true, contributorName: true, contributorType: true, role: true,
          description: true, status: true, responseNote: true, respondedAt: true, createdAt: true,
          _count: { select: { evidence: true } },
        },
      }),
    ]);
    return res.json({
      initiative: publicInitiativeView(initiative),
      milestones: milestones.map(({ _count, ...row }) => ({
        ...row,
        evidenceCount: _count.evidence,
        verification: row.outcomeVerifications[0] || null,
        outcomeVerifications: undefined,
      })),
      volunteerApplications,
      contributions: contributions.map(({ _count, ...row }) => ({ ...row, evidenceCount: _count.evidence })),
    });
  } catch (err) {
    log.error({ mod: 'initiatives', reqId: req.id }, 'Initiative management lookup failed:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.post('/', authRequired, requireKycVerified, postWriteLimiter, async (req, res) => {
  const b = req.body || {};
  const errors = [
    boundedText(b.organizationId, { min: 1, max: 64, name: 'organizationId' }),
    boundedText(b.title, { min: 4, max: 160, name: 'title' }),
    boundedText(b.summary, { min: 20, max: 500, name: 'summary' }),
    boundedText(b.description, { min: 20, max: 8000, name: 'description' }),
    boundedText(b.state, { min: 2, max: LIMITS.regionName, name: 'state' }),
    boundedText(b.district, { max: LIMITS.regionName, name: 'district', required: false })
  ].filter(Boolean);
  if (errors.length) return res.status(400).json({ error: errors[0] });
  if (b.status !== undefined && !['draft', 'published'].includes(b.status)) return res.status(400).json({ error: 'status must be draft or published' });
  const startDate = b.startDate ? new Date(b.startDate) : null;
  const targetDate = b.targetDate ? new Date(b.targetDate) : null;
  if ((startDate && Number.isNaN(startDate.getTime())) || (targetDate && Number.isNaN(targetDate.getTime()))) return res.status(400).json({ error: 'Dates must be valid ISO date values' });
  if (startDate && targetDate && targetDate < startDate) return res.status(400).json({ error: 'targetDate cannot be before startDate' });
  try {
    if (!await managedOrganization(req.user.id, b.organizationId)) return res.status(403).json({ error: 'A verified organisation with owner or admin membership is required' });
    const row = await prisma.initiative.create({ data: { organizationId: b.organizationId, createdById: req.user.id, title: b.title.trim(), slug: slug(b.title), summary: b.summary.trim(), description: b.description.trim(), state: b.state.trim(), district: optional(b.district), status: b.status === 'published' ? 'published' : 'draft', startDate, targetDate }, include: { organization: { select: { id: true, name: true, slug: true } }, _count: { select: { issues: true } } } });
    return res.status(201).json(publicInitiativeView(row));
  } catch (err) { log.error({ mod: 'initiatives', reqId: req.id }, 'Initiative creation failed:', err); return res.status(500).json({ error: 'Server error' }); }
});

router.get('/', async (req, res) => {
  const page = parsePagination(req.query, { defaultLimit: 20 });
  if (!page.ok) return res.status(400).json({ error: page.error });
  const where = { status: 'published', organization: { verificationStatus: 'verified' } };
  if (req.query.state) where.state = String(req.query.state).slice(0, LIMITS.regionName);
  if (req.query.district) where.district = String(req.query.district).slice(0, LIMITS.regionName);
  try {
    const rows = await prisma.initiative.findMany({ where, orderBy: { createdAt: 'desc' }, take: page.limit, skip: page.offset, include: { organization: { select: { id: true, name: true, slug: true } }, _count: { select: { issues: true } } } });
    return res.json(rows.map(publicInitiativeView));
  } catch (err) { log.error({ mod: 'initiatives', reqId: req.id }, 'Initiative discovery failed:', err); return res.status(500).json({ error: 'Server error' }); }
});



// A citizen applies to participate. Application does not grant organisation
// membership or imply that the initiative's outcomes have been verified.
router.post('/:id/volunteer-applications', authRequired, requireKycVerified, postWriteLimiter, async (req, res) => {
  const message = optional(req.body && req.body.message);
  if (message && message.length > 1000) return res.status(400).json({ error: 'message must be at most 1000 characters' });
  try {
    const initiative = await prisma.initiative.findFirst({ where: { id: req.params.id, status: 'published', organization: { verificationStatus: 'verified' } }, select: { id: true } });
    if (!initiative) return res.status(404).json({ error: 'Published initiative not found' });
    const row = await prisma.volunteerApplication.create({ data: { initiativeId: initiative.id, applicantId: req.user.id, message } });
    return res.status(201).json(row);
  } catch (err) {
    if (err.code === 'P2002') return res.status(409).json({ error: 'You have already applied to this initiative' });
    log.error({ mod: 'initiatives', reqId: req.id }, 'Volunteer application failed:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.get('/volunteer-applications/me', authRequired, async (req, res) => {
  const page = parsePagination(req.query, { defaultLimit: 20 });
  if (!page.ok) return res.status(400).json({ error: page.error });
  try {
    const rows = await prisma.volunteerApplication.findMany({ where: { applicantId: req.user.id }, orderBy: { createdAt: 'desc' }, take: page.limit, skip: page.offset, include: { initiative: { select: { id: true, title: true, status: true, state: true, district: true, organization: { select: { id: true, name: true } } } } } });
    return res.json(rows);
  } catch (err) { log.error({ mod: 'initiatives', reqId: req.id }, 'Volunteer application lookup failed:', err); return res.status(500).json({ error: 'Server error' }); }
});

router.get('/:id/volunteer-applications', authRequired, requireKycVerified, async (req, res) => {
  const page = parsePagination(req.query, { defaultLimit: 20 });
  if (!page.ok) return res.status(400).json({ error: page.error });
  try {
    const initiative = await prisma.initiative.findUnique({ where: { id: req.params.id }, select: { id: true, organizationId: true } });
    if (!initiative) return res.status(404).json({ error: 'Initiative not found' });
    if (!await managedOrganization(req.user.id, initiative.organizationId)) return res.status(403).json({ error: 'Organisation owner or admin access required' });
    const rows = await prisma.volunteerApplication.findMany({ where: { initiativeId: initiative.id }, orderBy: { createdAt: 'desc' }, take: page.limit, skip: page.offset, include: { applicant: { select: { id: true, displayName: true, username: true, avatarPath: true } } } });
    return res.json(rows);
  } catch (err) { log.error({ mod: 'initiatives', reqId: req.id }, 'Volunteer roster lookup failed:', err); return res.status(500).json({ error: 'Server error' }); }
});

router.patch('/:id/volunteer-applications/:applicationId', authRequired, requireKycVerified, postWriteLimiter, async (req, res) => {
  const nextStatus = req.body && req.body.status;
  if (!['approved', 'rejected', 'completed'].includes(nextStatus)) return res.status(400).json({ error: 'status must be approved, rejected or completed' });
  const reviewNote = optional(req.body && req.body.note);
  if (reviewNote && reviewNote.length > 1000) return res.status(400).json({ error: 'note must be at most 1000 characters' });
  try {
    const current = await prisma.volunteerApplication.findFirst({ where: { id: req.params.applicationId, initiativeId: req.params.id }, include: { initiative: { select: { organizationId: true } } } });
    if (!current) return res.status(404).json({ error: 'Volunteer application not found' });
    if (!await managedOrganization(req.user.id, current.initiative.organizationId)) return res.status(403).json({ error: 'Organisation owner or admin access required' });
    if (!canTransitionVolunteerStatus(current.status, nextStatus)) return res.status(409).json({ error: `Cannot change application from ${current.status} to ${nextStatus}` });
    const claimed = await prisma.volunteerApplication.updateMany({
      where: { id: current.id, status: current.status },
      data: { status: nextStatus, reviewNote, reviewedById: req.user.id, reviewedAt: new Date() },
    });
    if (claimed.count !== 1) return res.status(409).json({ error: 'Volunteer application changed; refresh and retry' });
    const updated = await prisma.volunteerApplication.findUnique({
      where: { id: current.id },
      select: { id: true, status: true, reviewNote: true, reviewedAt: true, updatedAt: true },
    });
    return res.json(updated);
  } catch (err) { log.error({ mod: 'initiatives', reqId: req.id }, 'Volunteer application review failed:', err); return res.status(500).json({ error: 'Server error' }); }
});

router.patch('/:id/volunteer-applications/:applicationId/withdraw', authRequired, requireKycVerified, postWriteLimiter, async (req, res) => {
  try {
    const current = await prisma.volunteerApplication.findFirst({ where: { id: req.params.applicationId, initiativeId: req.params.id, applicantId: req.user.id }, select: { id: true, status: true } });
    if (!current) return res.status(404).json({ error: 'Volunteer application not found' });
    if (!canTransitionVolunteerStatus(current.status, 'withdrawn')) return res.status(409).json({ error: `Cannot withdraw an application in ${current.status} status` });
    const claimed = await prisma.volunteerApplication.updateMany({
      where: { id: current.id, applicantId: req.user.id, status: current.status },
      data: { status: 'withdrawn' },
    });
    if (claimed.count !== 1) return res.status(409).json({ error: 'Volunteer application changed; refresh and retry' });
    const updated = await prisma.volunteerApplication.findUnique({
      where: { id: current.id },
      select: { id: true, status: true, updatedAt: true },
    });
    return res.json(updated);
  } catch (err) { log.error({ mod: 'initiatives', reqId: req.id }, 'Volunteer withdrawal failed:', err); return res.status(500).json({ error: 'Server error' }); }
});


// Public progress is limited to published initiatives and never exposes private evidence metadata.
router.get('/:id/milestones', async (req, res) => {
  const page = parsePagination(req.query, { defaultLimit: 20 });
  if (!page.ok) return res.status(400).json({ error: page.error });
  try {
    const initiative = await prisma.initiative.findFirst({ where: { id: req.params.id, status: 'published', organization: { verificationStatus: 'verified' } }, select: { id: true } });
    if (!initiative) return res.status(404).json({ error: 'Initiative not found' });
    const rows = await prisma.initiativeMilestone.findMany({ where: { initiativeId: initiative.id }, orderBy: [{ createdAt: 'asc' }], take: page.limit, skip: page.offset, select: { id: true, title: true, description: true, status: true, targetDate: true, completedAt: true, createdAt: true, updatedAt: true, _count: { select: { evidence: true } } } });
    return res.json(rows.map(({ _count, ...row }) => ({ ...row, evidenceCount: _count.evidence, completionType: row.status === 'completed' ? 'organisation_reported' : null })));
  } catch (err) { log.error({ mod: 'initiatives', reqId: req.id }, 'Milestone listing failed:', err); return res.status(500).json({ error: 'Server error' }); }
});

router.post('/:id/milestones', authRequired, requireKycVerified, postWriteLimiter, async (req, res) => {
  const b = req.body || {};
  const errors = [boundedText(b.title, { min: 3, max: 160, name: 'title' }), boundedText(b.description, { max: 2000, name: 'description', required: false })].filter(Boolean);
  if (errors.length) return res.status(400).json({ error: errors[0] });
  const targetDate = b.targetDate ? new Date(b.targetDate) : null;
  if (targetDate && Number.isNaN(targetDate.getTime())) return res.status(400).json({ error: 'targetDate must be a valid ISO date value' });
  try {
    const initiative = await prisma.initiative.findUnique({ where: { id: req.params.id }, select: { id: true, organizationId: true, status: true } });
    if (!initiative) return res.status(404).json({ error: 'Initiative not found' });
    if (!['draft', 'published', 'paused'].includes(initiative.status)) return res.status(409).json({ error: 'Milestones cannot be added to a completed or cancelled initiative' });
    if (!await managedOrganization(req.user.id, initiative.organizationId)) return res.status(403).json({ error: 'Verified organisation owner or admin access required' });
    const row = await prisma.initiativeMilestone.create({ data: { initiativeId: initiative.id, createdById: req.user.id, title: b.title.trim(), description: optional(b.description), targetDate } });
    return res.status(201).json(row);
  } catch (err) { log.error({ mod: 'initiatives', reqId: req.id }, 'Milestone creation failed:', err); return res.status(500).json({ error: 'Server error' }); }
});

router.patch('/:id/milestones/:milestoneId', authRequired, requireKycVerified, postWriteLimiter, async (req, res) => {
  const b = req.body || {};
  if (!Object.keys(b).some(k => ['title', 'description', 'targetDate', 'status'].includes(k))) return res.status(400).json({ error: 'At least one milestone field is required' });
  if (b.title !== undefined) { const e = boundedText(b.title, { min: 3, max: 160, name: 'title' }); if (e) return res.status(400).json({ error: e }); }
  if (b.description !== undefined) { const e = boundedText(b.description, { max: 2000, name: 'description', required: false }); if (e) return res.status(400).json({ error: e }); }
  if (b.status !== undefined && !['planned', 'in_progress', 'completed'].includes(b.status)) return res.status(400).json({ error: 'Invalid milestone status' });
  const targetDate = b.targetDate === null || b.targetDate === '' ? null : b.targetDate === undefined ? undefined : new Date(b.targetDate);
  if (targetDate && Number.isNaN(targetDate.getTime())) return res.status(400).json({ error: 'targetDate must be a valid ISO date value' });
  try {
    const current = await prisma.initiativeMilestone.findFirst({ where: { id: req.params.milestoneId, initiativeId: req.params.id }, include: { initiative: { select: { organizationId: true, status: true } } } });
    if (!current) return res.status(404).json({ error: 'Milestone not found' });
    if (!await managedOrganization(req.user.id, current.initiative.organizationId)) return res.status(403).json({ error: 'Verified organisation owner or admin access required' });
    if (['completed', 'cancelled'].includes(current.initiative.status)) return res.status(409).json({ error: 'Milestones on completed or cancelled initiatives are read-only' });
    if (b.status !== undefined && !canTransitionMilestoneStatus(current.status, b.status)) return res.status(409).json({ error: `Cannot change milestone from ${current.status} to ${b.status}` });
    const data = {};
    if (b.title !== undefined) data.title = b.title.trim();
    if (b.description !== undefined) data.description = optional(b.description);
    if (targetDate !== undefined) data.targetDate = targetDate;
    if (b.status !== undefined) { data.status = b.status; if (b.status === 'completed') data.completedAt = new Date(); }
    // Guard against concurrent lifecycle changes using the status observed
    // above. This prevents a stale edit from moving a completed milestone
    // backwards or overwriting a competing transition.
    const claimed = await prisma.initiativeMilestone.updateMany({
      where: { id: current.id, status: current.status },
      data,
    });
    if (claimed.count !== 1) return res.status(409).json({ error: 'Milestone changed; refresh and retry' });
    const row = await prisma.initiativeMilestone.findUnique({
      where: { id: current.id },
      select: { id: true, initiativeId: true, title: true, description: true, status: true, targetDate: true, completedAt: true, createdAt: true, updatedAt: true },
    });
    if (!row) return res.status(404).json({ error: 'Milestone not found' });
    return res.json({ ...row, completionType: row.status === 'completed' ? 'organisation_reported' : null });
  } catch (err) { log.error({ mod: 'initiatives', reqId: req.id }, 'Milestone update failed:', err); return res.status(500).json({ error: 'Server error' }); }
});

router.post('/:id/milestones/:milestoneId/evidence', authRequired, requireKycVerified, postWriteLimiter, async (req, res) => {
  const uploadId = req.body && req.body.uploadId;
  const error = boundedText(uploadId, { min: 1, max: 64, name: 'uploadId' });
  if (error) return res.status(400).json({ error });
  try {
    const milestone = await prisma.initiativeMilestone.findFirst({ where: { id: req.params.milestoneId, initiativeId: req.params.id }, include: { initiative: { select: { organizationId: true, status: true } } } });
    if (!milestone) return res.status(404).json({ error: 'Milestone not found' });
    if (!await managedOrganization(req.user.id, milestone.initiative.organizationId)) return res.status(403).json({ error: 'Verified organisation owner or admin access required' });
    if (['completed', 'cancelled'].includes(milestone.initiative.status)) return res.status(409).json({ error: 'Evidence cannot be added to a completed or cancelled initiative' });
    // Evidence becomes immutable once independent review starts or succeeds.
    // Claim an eligible milestone and create the attachment in one transaction
    // so a concurrent completion/review request cannot slip between the checks.
    const result = await prisma.$transaction(async tx => {
      const upload = await tx.upload.findFirst({ where: { id: uploadId, ownerId: req.user.id, visibility: 'private' }, select: { id: true } });
      if (!upload) return { missingUpload: true };
      const claimed = await tx.initiativeMilestone.updateMany({
        where: {
          id: milestone.id,
          initiativeId: req.params.id,
          initiative: { is: { status: { notIn: ['completed', 'cancelled'] } } },
          outcomeVerifications: { none: { status: { in: ['pending', 'verified'] } } },
        },
        data: { updatedAt: new Date() },
      });
      if (claimed.count !== 1) return { conflict: true };
      const row = await tx.initiativeMilestoneEvidence.create({
        data: { milestoneId: milestone.id, uploadId: upload.id, uploadedById: req.user.id },
        select: { id: true, milestoneId: true, createdAt: true, upload: { select: { storageName: true, mimeType: true, sizeBytes: true } } },
      });
      return { row };
    });
    if (result.missingUpload) return res.status(404).json({ error: 'Owned private upload not found' });
    if (result.conflict) return res.status(409).json({ error: 'Milestone evidence is locked because the initiative is closed or independent verification is pending/complete' });
    return res.status(201).json(privateEvidenceView(result.row));
  } catch (err) {
    if (err.code === 'P2002') return res.status(409).json({ error: 'This upload is already attached to the milestone' });
    log.error({ mod: 'initiatives', reqId: req.id }, 'Milestone evidence attachment failed:', err); return res.status(500).json({ error: 'Server error' });
  }
});

router.get('/:id/milestones/:milestoneId/evidence', authRequired, requireKycVerified, async (req, res) => {
  try {
    const milestone = await prisma.initiativeMilestone.findFirst({ where: { id: req.params.milestoneId, initiativeId: req.params.id }, include: { initiative: { select: { organizationId: true } } } });
    if (!milestone) return res.status(404).json({ error: 'Milestone not found' });
    if (!await managedOrganization(req.user.id, milestone.initiative.organizationId)) return res.status(403).json({ error: 'Verified organisation owner or admin access required' });
    const rows = await prisma.initiativeMilestoneEvidence.findMany({ where: { milestoneId: milestone.id }, orderBy: { createdAt: 'desc' }, select: { id: true, createdAt: true, upload: { select: { storageName: true, mimeType: true, sizeBytes: true } } } });
    return res.json(rows.map(privateEvidenceView));
  } catch (err) { log.error({ mod: 'initiatives', reqId: req.id }, 'Milestone evidence listing failed:', err); return res.status(500).json({ error: 'Server error' }); }
});


// An organisation may request independent review only after it reports a milestone completed.
router.post('/:id/milestones/:milestoneId/verification', authRequired, requireKycVerified, postWriteLimiter, async (req, res) => {
  const requestNote = optional(req.body && req.body.note);
  if (requestNote && requestNote.length > 1000) return res.status(400).json({ error: 'note must be at most 1000 characters' });
  try {
    const milestone = await prisma.initiativeMilestone.findFirst({ where: { id: req.params.milestoneId, initiativeId: req.params.id }, include: { initiative: { select: { organizationId: true } } } });
    if (!milestone) return res.status(404).json({ error: 'Milestone not found' });
    if (!await managedOrganization(req.user.id, milestone.initiative.organizationId)) return res.status(403).json({ error: 'Verified organisation owner or admin access required' });
    if (milestone.status !== 'completed') return res.status(409).json({ error: 'Only organisation-reported completed milestones can be submitted for verification' });
    // Lock the milestone row before checking evidence and prior requests.
    // Evidence attachment takes the same lock, so neither operation can slip
    // past the other's eligibility check under concurrent requests.
    const result = await prisma.$transaction(async tx => {
      const claimed = await tx.initiativeMilestone.updateMany({
        where: { id: milestone.id, status: 'completed', initiative: { is: { status: { notIn: ['completed', 'cancelled'] } } } },
        data: { updatedAt: new Date() },
      });
      if (claimed.count !== 1) return { conflict: 'milestone' };
      const evidenceCount = await tx.initiativeMilestoneEvidence.count({ where: { milestoneId: milestone.id } });
      if (!evidenceCount) return { conflict: 'evidence' };
      const previousRequests = await tx.initiativeOutcomeVerification.findMany({ where: { milestoneId: milestone.id }, select: { status: true } });
      const previousStatuses = previousRequests.map(request => request.status);
      if (previousStatuses.includes('verified')) return { conflict: 'verified' };
      if (!canRequestOutcomeVerification(previousStatuses)) return { conflict: 'pending' };
      const row = await tx.initiativeOutcomeVerification.create({ data: { milestoneId: milestone.id, requestedById: req.user.id, requestNote }, select: { id: true, milestoneId: true, status: true, requestNote: true, createdAt: true } });
      return { row };
    });
    if (result.conflict === 'milestone') return res.status(409).json({ error: 'Milestone or initiative changed; refresh and retry' });
    if (result.conflict === 'evidence') return res.status(409).json({ error: 'Attach at least one private evidence upload before requesting verification' });
    if (result.conflict === 'verified') return res.status(409).json({ error: 'This milestone already has an independently verified outcome' });
    if (result.conflict === 'pending') return res.status(409).json({ error: 'A verification request is already pending for this milestone' });
    return res.status(201).json(result.row);
  } catch (err) {
    if (err.code === 'P2002') return res.status(409).json({ error: 'A verification request is already pending for this milestone' });
    log.error({ mod: 'initiatives', reqId: req.id }, 'Outcome verification request failed:', err); return res.status(500).json({ error: 'Server error' });
  }
});

// Public status exposes the independent decision, not private evidence or reviewer identity.
router.get('/:id/milestones/:milestoneId/verification', async (req, res) => {
  try {
    const row = await prisma.initiativeOutcomeVerification.findFirst({ where: { milestoneId: req.params.milestoneId, milestone: { initiativeId: req.params.id, initiative: { status: 'published', organization: { verificationStatus: 'verified' } } } }, orderBy: { createdAt: 'desc' }, select: { status: true, createdAt: true, reviewedAt: true } });
    if (!row) return res.status(404).json({ error: 'Verification record not found' });
    return res.json(row);
  } catch (err) { log.error({ mod: 'initiatives', reqId: req.id }, 'Outcome verification status lookup failed:', err); return res.status(500).json({ error: 'Server error' }); }
});

// Moderators/admins are independent reviewers. Organisation members cannot review their own initiative.
router.get('/verification/queue', authRequired, requireAnyRole(['moderator', 'admin']), async (req, res) => {
  const page = parsePagination(req.query, { defaultLimit: 20 });
  if (!page.ok) return res.status(400).json({ error: page.error });
  try {
    const rows = await prisma.initiativeOutcomeVerification.findMany({
      where: { status: 'pending', milestone: { initiative: { organization: { members: { none: { userId: req.user.id } } } } } }, orderBy: { createdAt: 'asc' }, take: page.limit, skip: page.offset,
      select: {
        id: true, status: true, requestNote: true, createdAt: true,
        milestone: { select: {
          id: true, title: true, description: true,
          initiative: { select: { id: true, title: true, organization: { select: { id: true, name: true } } } },
          evidence: { select: { id: true, createdAt: true, upload: { select: { storageName: true, mimeType: true, sizeBytes: true } } } }
        } },
        requestedBy: { select: { id: true, displayName: true } }
      }
    });
    return res.json(rows.map(row => ({ ...row, milestone: { ...row.milestone, evidence: row.milestone.evidence.map(privateEvidenceView) } })));
  } catch (err) { log.error({ mod: 'initiatives', reqId: req.id }, 'Outcome verification queue failed:', err); return res.status(500).json({ error: 'Server error' }); }
});

router.patch('/verification/:verificationId', authRequired, requireAnyRole(['moderator', 'admin']), postWriteLimiter, async (req, res) => {
  const status = req.body && req.body.status;
  const reviewNote = optional(req.body && req.body.note);
  if (!['verified', 'rejected', 'needs_more_evidence'].includes(status)) return res.status(400).json({ error: 'status must be verified, rejected or needs_more_evidence' });
  if (reviewNote && reviewNote.length > 1500) return res.status(400).json({ error: 'note must be at most 1500 characters' });
  try {
    const current = await prisma.initiativeOutcomeVerification.findUnique({ where: { id: req.params.verificationId }, include: { milestone: { include: { initiative: { select: { organizationId: true } } } } } });
    if (!current) return res.status(404).json({ error: 'Verification request not found' });
    if (!canReviewOutcomeVerification(current.status, status)) return res.status(409).json({ error: 'Verification request has already been reviewed' });
    const membership = await prisma.organizationMember.findFirst({ where: { organizationId: current.milestone.initiative.organizationId, userId: req.user.id }, select: { id: true } });
    if (membership) return res.status(403).json({ error: 'Organisation members cannot independently verify their own initiative' });
    const updated = await prisma.initiativeOutcomeVerification.updateMany({ where: { id: current.id, status: 'pending' }, data: { status, reviewNote, reviewedById: req.user.id, reviewedAt: new Date() } });
    if (!updated.count) return res.status(409).json({ error: 'Verification request was already reviewed' });
    return res.json({ id: current.id, milestoneId: current.milestoneId, status, reviewNote, reviewedAt: new Date() });
  } catch (err) { log.error({ mod: 'initiatives', reqId: req.id }, 'Outcome verification decision failed:', err); return res.status(500).json({ error: 'Server error' }); }
});

// Public attribution distinguishes an owner-submitted claim from a response by the named partner.
router.get('/:id/contributions', async (req, res) => {
  const page = parsePagination(req.query, { defaultLimit: 20 });
  if (!page.ok) return res.status(400).json({ error: page.error });
  try {
    const initiative = await prisma.initiative.findFirst({ where: { id: req.params.id, status: 'published', organization: { verificationStatus: 'verified' } }, select: { id: true } });
    if (!initiative) return res.status(404).json({ error: 'Initiative not found' });
    const rows = await prisma.initiativeContribution.findMany({ where: { initiativeId: initiative.id }, orderBy: { createdAt: 'asc' }, take: page.limit, skip: page.offset, select: { id: true, contributorName: true, contributorType: true, role: true, description: true, status: true, respondedAt: true, createdAt: true, _count: { select: { evidence: true } } } });
    return res.json(rows.map(({ _count, ...row }) => ({ ...row, evidenceCount: _count.evidence })));
  } catch (err) { log.error({ mod: 'initiatives', reqId: req.id }, 'Contribution listing failed:', err); return res.status(500).json({ error: 'Server error' }); }
});

router.post('/:id/contributions', authRequired, requireKycVerified, postWriteLimiter, async (req, res) => {
  const b = req.body || {};
  const roles = ['initiated_by', 'funded_by', 'facilitated_by', 'executed_by', 'supported_by'];
  const types = ['organization', 'business', 'government'];
  if (!roles.includes(b.role) || !types.includes(b.contributorType)) return res.status(400).json({ error: 'Valid contributorType and role are required' });
  const nameError = boundedText(b.contributorName, { min: 2, max: 160, name: 'contributorName' });
  const descriptionError = boundedText(b.description, { max: 1200, name: 'description', required: false });
  if (nameError || descriptionError) return res.status(400).json({ error: nameError || descriptionError });
  if (b.contributorType === 'organization' && !b.contributorOrganizationId) return res.status(400).json({ error: 'Linked organisation ID is required for organisation contributions' });
  if (b.contributorType !== 'organization' && b.contributorOrganizationId) return res.status(400).json({ error: 'Only organisation contributions may include contributorOrganizationId' });
  try {
    const initiative = await prisma.initiative.findUnique({ where: { id: req.params.id }, select: { id: true, organizationId: true, status: true } });
    if (!initiative) return res.status(404).json({ error: 'Initiative not found' });
    if (!['draft', 'published', 'paused'].includes(initiative.status)) return res.status(409).json({ error: 'Contributions cannot be added to a completed or cancelled initiative' });
    if (!await managedOrganization(req.user.id, initiative.organizationId)) return res.status(403).json({ error: 'Verified initiative organisation owner or admin access required' });
    let contributorOrganizationId = null;
    let contributorName = b.contributorName.trim();
    if (b.contributorType === 'organization') {
      const partner = await prisma.organization.findFirst({ where: { id: b.contributorOrganizationId, verificationStatus: 'verified' }, select: { id: true, name: true } });
      if (!partner) return res.status(404).json({ error: 'Verified contributor organisation not found' });
      if (partner.id === initiative.organizationId) return res.status(400).json({ error: 'Initiative owner cannot independently confirm its own contribution attribution' });
      contributorOrganizationId = partner.id;
      contributorName = partner.name;
    }
    const result = await prisma.$transaction(async tx => {
      const claimed = await tx.initiative.updateMany({
        where: { id: initiative.id, status: { in: ['draft', 'published', 'paused'] } },
        data: { updatedAt: new Date() },
      });
      if (claimed.count !== 1) return null;
      return tx.initiativeContribution.create({ data: { initiativeId: initiative.id, contributorOrganizationId, contributorName, contributorType: b.contributorType, role: b.role, description: optional(b.description), createdById: req.user.id } });
    });
    if (!result) return res.status(409).json({ error: 'Initiative is closed; contributions can no longer be added' });
    if (contributorOrganizationId) {
      try {
        const managers = await prisma.organizationMember.findMany({
          where: {
            organizationId: contributorOrganizationId,
            role: { in: ['owner', 'admin'] },
          },
          select: { userId: true },
        });
        await createAndPushNotifications({
          type: 'initiative_contribution_claim',
          actorId: req.user.id,
          recipients: managers.map(row => row.userId),
          title: 'A contribution claim needs your review',
          body: `${contributorName} was named as a contributor to an initiative. Review the claim to confirm or dispute it.`,
          data: {
            initiativeId: initiative.id,
            contributionId: result.id,
            contributionRole: result.role,
          },
          skipIfMuted: false,
        });
      } catch (notifyErr) {
        log.error({ mod: 'initiatives', reqId: req.id }, 'Contribution claim committed but partner notification failed:', notifyErr);
      }
    }
    return res.status(201).json(result);
  } catch (err) { log.error({ mod: 'initiatives', reqId: req.id }, 'Contribution claim failed:', err); return res.status(500).json({ error: 'Server error' }); }
});

router.post('/:id/contributions/:contributionId/evidence', authRequired, requireKycVerified, postWriteLimiter, async (req, res) => {
  const error = boundedText(req.body && req.body.uploadId, { min: 1, max: 64, name: 'uploadId' });
  if (error) return res.status(400).json({ error });
  try {
    const contribution = await prisma.initiativeContribution.findFirst({ where: { id: req.params.contributionId, initiativeId: req.params.id }, include: { initiative: { select: { organizationId: true, status: true } } } });
    if (!contribution) return res.status(404).json({ error: 'Contribution claim not found' });
    if (contribution.status !== 'claimed') return res.status(409).json({ error: 'Evidence cannot be changed after the contributor organisation responds' });
    if (!await managedOrganization(req.user.id, contribution.initiative.organizationId)) return res.status(403).json({ error: 'Initiative organisation owner or admin access required' });
    if (['completed', 'cancelled'].includes(contribution.initiative.status)) return res.status(409).json({ error: 'Evidence cannot be added to a completed or cancelled initiative' });
    // Recheck and claim the still-open contribution inside the same
    // transaction as evidence creation. A response racing this request must
    // not leave evidence attached after the partner has confirmed/disputed.
    const result = await prisma.$transaction(async tx => {
      const upload = await tx.upload.findFirst({ where: { id: req.body.uploadId, ownerId: req.user.id, visibility: 'private' }, select: { id: true } });
      if (!upload) return { missingUpload: true };
      const claimed = await tx.initiativeContribution.updateMany({
        where: { id: contribution.id, status: 'claimed', initiative: { is: { status: { notIn: ['completed', 'cancelled'] } } } },
        data: { updatedAt: new Date() },
      });
      if (claimed.count !== 1) return { conflict: true };
      const row = await tx.initiativeContributionEvidence.create({
        data: { contributionId: contribution.id, uploadId: upload.id, uploadedById: req.user.id },
        select: { id: true, createdAt: true, upload: { select: { storageName: true, mimeType: true, sizeBytes: true } } },
      });
      return { row };
    });
    if (result.missingUpload) return res.status(404).json({ error: 'Owned private upload not found' });
    if (result.conflict) return res.status(409).json({ error: 'Contribution changed; evidence can only be added while the claim is open' });
    return res.status(201).json(privateEvidenceView(result.row));
  } catch (err) {
    if (err.code === 'P2002') return res.status(409).json({ error: 'This upload is already attached to the contribution' });
    log.error({ mod: 'initiatives', reqId: req.id }, 'Contribution evidence attachment failed:', err); return res.status(500).json({ error: 'Server error' });
  }
});

router.get('/:id/contributions/:contributionId/evidence', authRequired, requireKycVerified, async (req, res) => {
  const page = parsePagination(req.query, { defaultLimit: 20 });
  if (!page.ok) return res.status(400).json({ error: page.error });
  try {
    const contribution = await prisma.initiativeContribution.findFirst({ where: { id: req.params.contributionId, initiativeId: req.params.id }, include: { initiative: { select: { organizationId: true } } } });
    if (!contribution) return res.status(404).json({ error: 'Contribution claim not found' });
    const ownerAccess = await managedOrganization(req.user.id, contribution.initiative.organizationId);
    const partnerAccess = contribution.contributorOrganizationId ? await managedOrganization(req.user.id, contribution.contributorOrganizationId) : false;
    if (!ownerAccess && !partnerAccess) return res.status(403).json({ error: 'Initiative or named contributor organisation access required' });
    const rows = await prisma.initiativeContributionEvidence.findMany({ where: { contributionId: contribution.id }, orderBy: { createdAt: 'desc' }, take: page.limit, skip: page.offset, select: { id: true, createdAt: true, upload: { select: { storageName: true, mimeType: true, sizeBytes: true } } } });
    return res.json(rows.map(privateEvidenceView));
  } catch (err) { log.error({ mod: 'initiatives', reqId: req.id }, 'Contribution evidence listing failed:', err); return res.status(500).json({ error: 'Server error' }); }
});

// Only managers of the named contributor organisation can confirm or dispute a claim.
router.patch('/:id/contributions/:contributionId/response', authRequired, requireKycVerified, postWriteLimiter, async (req, res) => {
  const status = req.body && req.body.status;
  const responseNote = optional(req.body && req.body.note);
  if (!['confirmed', 'disputed'].includes(status)) return res.status(400).json({ error: 'status must be confirmed or disputed' });
  if (responseNote && responseNote.length > 1000) return res.status(400).json({ error: 'note must be at most 1000 characters' });
  try {
    const current = await prisma.initiativeContribution.findFirst({ where: { id: req.params.contributionId, initiativeId: req.params.id } });
    if (!current) return res.status(404).json({ error: 'Contribution claim not found' });
    if (!current.contributorOrganizationId) return res.status(409).json({ error: 'This attribution has no linked organisation able to confirm or dispute it' });
    if (!await managedOrganization(req.user.id, current.contributorOrganizationId)) return res.status(403).json({ error: 'Named contributor organisation owner or admin access required' });
    if (current.status !== 'claimed') return res.status(409).json({ error: 'Contribution claim has already received a response' });
    const updated = await prisma.initiativeContribution.updateMany({ where: { id: current.id, status: 'claimed' }, data: { status, responseNote, respondedById: req.user.id, respondedAt: new Date() } });
    if (!updated.count) return res.status(409).json({ error: 'Contribution claim has already received a response' });
    try {
      const initiative = await prisma.initiative.findUnique({
        where: { id: current.initiativeId },
        select: { id: true, title: true, organizationId: true },
      });
      if (initiative) {
        const managers = await prisma.organizationMember.findMany({
          where: {
            organizationId: initiative.organizationId,
            role: { in: ['owner', 'admin'] },
          },
          select: { userId: true },
        });
        const decision = status === 'confirmed' ? 'confirmed' : 'disputed';
        await createAndPushNotifications({
          type: 'initiative_contribution_response',
          actorId: req.user.id,
          recipients: managers.map(row => row.userId),
          title: 'Partner responded to a contribution claim',
          body: `A partner organisation ${decision} a contribution claim for “${initiative.title}”.`,
          data: {
            initiativeId: initiative.id,
            contributionId: current.id,
            status,
          },
          skipIfMuted: false,
        });
      }
    } catch (notifyErr) {
      log.error({ mod: 'initiatives', reqId: req.id }, 'Contribution response committed but initiative owner notification failed:', notifyErr);
    }
    return res.json({ id: current.id, status, responseNote, respondedAt: new Date() });
  } catch (err) { log.error({ mod: 'initiatives', reqId: req.id }, 'Contribution response failed:', err); return res.status(500).json({ error: 'Server error' }); }
});

router.get('/:id/issues', async (req, res) => {
  try {
    const initiative = await prisma.initiative.findFirst({ where: { id: req.params.id, status: 'published', organization: { verificationStatus: 'verified' } }, select: { id: true } });
    if (!initiative) return res.status(404).json({ error: 'Initiative not found' });
    const page = parsePagination(req.query, { defaultLimit: 20 });
    if (!page.ok) return res.status(400).json({ error: page.error });
    const links = await prisma.initiativeIssue.findMany({
      where: { initiativeId: initiative.id, post: { status: 'active' } },
      orderBy: { createdAt: 'desc' }, take: page.limit, skip: page.offset,
      include: { post: { include: { user: { select: { id: true, displayName: true, username: true, avatarPath: true } }, _count: { select: { votes: true, comments: true } }, attachments: { orderBy: { position: 'asc' }, select: { position: true, upload: { select: { storageName: true, mimeType: true, sizeBytes: true } } } } } } }
    });
    return res.json(links.map(link => ({ id: link.id, createdAt: link.createdAt, post: publicPostView(link.post) })));
  } catch (err) { log.error({ mod: 'initiatives', reqId: req.id }, 'Linked issue listing failed:', err); return res.status(500).json({ error: 'Server error' }); }
});

router.get('/:id', async (req, res) => {
  try {
    const row = await prisma.initiative.findFirst({ where: { id: req.params.id, status: 'published', organization: { verificationStatus: 'verified' } }, include: { organization: { select: { id: true, name: true, slug: true, description: true, state: true, district: true, focusAreas: true } }, _count: { select: { issues: true } } } });
    if (!row) return res.status(404).json({ error: 'Initiative not found' });
    return res.json(publicInitiativeView(row));
  } catch (err) { log.error({ mod: 'initiatives', reqId: req.id }, 'Initiative detail failed:', err); return res.status(500).json({ error: 'Server error' }); }
});

router.patch('/:id/status', authRequired, requireKycVerified, postWriteLimiter, async (req, res) => {
  const nextStatus = req.body && req.body.status;
  if (!['draft', 'published', 'paused', 'completed', 'cancelled'].includes(nextStatus)) return res.status(400).json({ error: 'Invalid initiative status' });
  try {
    const current = await prisma.initiative.findUnique({ where: { id: req.params.id }, select: { id: true, organizationId: true, status: true } });
    if (!current) return res.status(404).json({ error: 'Initiative not found' });
    if (!await managedOrganization(req.user.id, current.organizationId)) return res.status(403).json({ error: 'Only verified organisation owners or admins may update an initiative' });
    if (!canTransitionInitiativeStatus(current.status, nextStatus)) return res.status(409).json({ error: `Cannot change initiative status from ${current.status} to ${nextStatus}` });
    // Claim the transition against the status we just validated. Without the
    // status predicate, two concurrent requests could both pass the lifecycle
    // check and overwrite one another (for example publish and cancel).
    const claimed = await prisma.initiative.updateMany({
      where: { id: current.id, status: current.status },
      data: { status: nextStatus },
    });
    if (claimed.count !== 1) return res.status(409).json({ error: 'Initiative status changed; refresh and retry' });
    const updated = await prisma.initiative.findUnique({
      where: { id: current.id },
      include: { organization: { select: { id: true, name: true, slug: true } }, _count: { select: { issues: true } } },
    });
    if (!updated) return res.status(404).json({ error: 'Initiative not found' });
    return res.json(publicInitiativeView(updated));
  } catch (err) { log.error({ mod: 'initiatives', reqId: req.id }, 'Initiative status update failed:', err); return res.status(500).json({ error: 'Server error' }); }
});

router.post('/:id/issues/:postId', authRequired, requireKycVerified, postWriteLimiter, async (req, res) => {
  try {
    const initiative = await prisma.initiative.findUnique({ where: { id: req.params.id }, select: { id: true, organizationId: true, status: true } });
    if (!initiative) return res.status(404).json({ error: 'Initiative not found' });
    if (!['draft', 'published', 'paused'].includes(initiative.status)) return res.status(409).json({ error: 'Issues cannot be linked to a completed or cancelled initiative' });
    if (!await managedOrganization(req.user.id, initiative.organizationId)) return res.status(403).json({ error: 'Only verified organisation owners or admins may link issues' });
    const post = await prisma.post.findFirst({ where: { id: req.params.postId, status: 'active' }, select: { id: true } });
    if (!post) return res.status(404).json({ error: 'Active issue not found' });
    const link = await prisma.$transaction(async tx => {
      const claimed = await tx.initiative.updateMany({
        where: { id: initiative.id, status: { in: ['draft', 'published', 'paused'] } },
        data: { updatedAt: new Date() },
      });
      if (claimed.count !== 1) return null;
      return tx.initiativeIssue.create({ data: { initiativeId: initiative.id, postId: post.id, linkedById: req.user.id } });
    });
    if (!link) return res.status(409).json({ error: 'Initiative is closed; issues can no longer be linked' });
    return res.status(201).json(link);
  } catch (err) {
    if (err.code === 'P2002') return res.status(409).json({ error: 'Issue is already linked to this initiative' });
    log.error({ mod: 'initiatives', reqId: req.id }, 'Issue linking failed:', err); return res.status(500).json({ error: 'Server error' });
  }
});

router.delete('/:id/issues/:postId', authRequired, requireKycVerified, postWriteLimiter, async (req, res) => {
  try {
    const initiative = await prisma.initiative.findUnique({ where: { id: req.params.id }, select: { id: true, organizationId: true } });
    if (!initiative) return res.status(404).json({ error: 'Initiative not found' });
    if (!await managedOrganization(req.user.id, initiative.organizationId)) return res.status(403).json({ error: 'Only verified organisation owners or admins may unlink issues' });
    const deleted = await prisma.$transaction(async tx => {
      const claimed = await tx.initiative.updateMany({
        where: { id: initiative.id, status: { in: ['draft', 'published', 'paused'] } },
        data: { updatedAt: new Date() },
      });
      if (claimed.count !== 1) return { closed: true, count: 0 };
      return { closed: false, ...(await tx.initiativeIssue.deleteMany({ where: { initiativeId: initiative.id, postId: req.params.postId } })) };
    });
    if (deleted.closed) return res.status(409).json({ error: 'Completed or cancelled initiatives are read-only' });
    if (!deleted.count) return res.status(404).json({ error: 'Issue link not found' });
    return res.json({ success: true });
  } catch (err) { log.error({ mod: 'initiatives', reqId: req.id }, 'Issue unlinking failed:', err); return res.status(500).json({ error: 'Server error' }); }
});

module.exports = router;

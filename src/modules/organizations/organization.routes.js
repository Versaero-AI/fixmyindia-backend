const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired, requireKycVerified, optionalAuth } = require('../../middleware/auth');
const { postWriteLimiter } = require('../../middleware/rateLimit');
const { parsePagination } = require('../../lib/pagination');
const { boundedText } = require('../../lib/validators');
const log = require('../../lib/logger');

const PROFILE = { id: true, name: true, slug: true, description: true, organizationType: true, website: true, state: true, district: true, focusAreas: true, tagline: true, avatarPath: true, coverPath: true, verificationStatus: true, verifiedAt: true, createdAt: true };
async function managed(userId, organizationId) { return prisma.organization.findFirst({ where: { id: organizationId, verificationStatus: 'verified', members: { some: { userId, role: { in: ['owner', 'admin'] } } } }, select: { id: true } }); }
function parseMedia(media) { if (media === undefined) return []; if (!Array.isArray(media) || media.length > 10 || media.some(x => typeof x !== 'string' || !/^\/files\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(x))) return null; return [...new Set(media)]; }
async function publicUploads(paths) { if (!paths.length) return true; const names = paths.map(x => x.slice(7)); const rows = await prisma.upload.findMany({ where: { storageName: { in: names }, visibility: 'public' }, select: { storageName: true } }); return rows.length === names.length; }

// Verified-only public organisation profile. Contact and reviewer fields stay private.
router.get('/organizations/:slug', optionalAuth, async (req, res) => {
  try {
    const row = await prisma.organization.findFirst({ where: { slug: req.params.slug, verificationStatus: 'verified' }, select: { ...PROFILE, _count: { select: { followers: true, socialPosts: { where: { status: 'published' } }, initiatives: { where: { status: 'published' } } } } } });
    if (!row) return res.status(404).json({ error: 'Organisation not found' });
    const { _count } = row;
    const profile = Object.fromEntries(Object.keys(PROFILE).filter(key => Object.prototype.hasOwnProperty.call(row, key)).map(key => [key, row[key]]));
    let isFollowing = false;
    if (req.user?.id) isFollowing = !!(await prisma.organizationFollow.findUnique({ where: { organizationId_followerId: { organizationId: row.id, followerId: req.user.id } }, select: { id: true } }));
    return res.json({ ...profile, followerCount: _count.followers, postCount: _count.socialPosts, initiativeCount: _count.initiatives, isFollowing });
  } catch (err) { log.error({ mod: 'organizations', reqId: req.id }, 'Profile lookup failed:', err); return res.status(500).json({ error: 'Server error' }); }
});

router.get('/organizations/:id/posts', async (req, res) => {
  const page = parsePagination(req.query, { defaultLimit: 20, maxLimit: 50 });
  if (!page.ok) return res.status(400).json({ error: page.error });
  try {
    const org = await prisma.organization.findFirst({ where: { id: req.params.id, verificationStatus: 'verified' }, select: { id: true } });
    if (!org) return res.status(404).json({ error: 'Organisation not found' });
    const rows = await prisma.organizationPost.findMany({ where: { organizationId: org.id, status: 'published' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: page.limit, skip: page.offset, select: { id: true, content: true, media: true, createdAt: true, updatedAt: true, createdBy: { select: { id: true, displayName: true, username: true, avatarPath: true } } } });
    return res.json(rows);
  } catch (err) { log.error({ mod: 'organizations', reqId: req.id }, 'Post listing failed:', err); return res.status(500).json({ error: 'Server error' }); }
});

router.post('/organizations/:id/follow', authRequired, requireKycVerified, postWriteLimiter, async (req, res) => {
  try {
    const org = await prisma.organization.findFirst({ where: { id: req.params.id, verificationStatus: 'verified' }, select: { id: true } });
    if (!org) return res.status(404).json({ error: 'Organisation not found' });
    const row = await prisma.organizationFollow.upsert({ where: { organizationId_followerId: { organizationId: org.id, followerId: req.user.id } }, create: { organizationId: org.id, followerId: req.user.id }, update: {} });
    return res.json({ success: true, following: true, followId: row.id });
  } catch (err) { log.error({ mod: 'organizations', reqId: req.id }, 'Follow failed:', err); return res.status(500).json({ error: 'Server error' }); }
});
router.delete('/organizations/:id/follow', authRequired, requireKycVerified, postWriteLimiter, async (req, res) => {
  try { await prisma.organizationFollow.deleteMany({ where: { organizationId: req.params.id, followerId: req.user.id } }); return res.json({ success: true, following: false }); }
  catch (err) { log.error({ mod: 'organizations', reqId: req.id }, 'Unfollow failed:', err); return res.status(500).json({ error: 'Server error' }); }
});

router.post('/organizations/:id/posts', authRequired, requireKycVerified, postWriteLimiter, async (req, res) => {
  const error = boundedText(req.body?.content, { min: 1, max: 5000, name: 'content' });
  if (error) return res.status(400).json({ error });
  const media = parseMedia(req.body?.media);
  if (media === null) return res.status(400).json({ error: 'media must contain at most 10 public /files paths' });
  try {
    if (!await managed(req.user.id, req.params.id)) return res.status(403).json({ error: 'Verified organisation owner or admin access required' });
    if (!await publicUploads(media)) return res.status(400).json({ error: 'Every media item must reference an existing PUBLIC upload' });
    const row = await prisma.organizationPost.create({ data: { organizationId: req.params.id, createdById: req.user.id, content: req.body.content.trim(), media }, select: { id: true, organizationId: true, content: true, media: true, createdAt: true, updatedAt: true } });
    return res.status(201).json(row);
  } catch (err) { log.error({ mod: 'organizations', reqId: req.id }, 'Post creation failed:', err); return res.status(500).json({ error: 'Server error' }); }
});

router.patch('/organizations/:id/posts/:postId', authRequired, requireKycVerified, postWriteLimiter, async (req, res) => {
  const body = req.body || {};
  const data = {};
  if (body.content !== undefined) {
    const error = boundedText(body.content, { min: 1, max: 5000, name: 'content' });
    if (error) return res.status(400).json({ error });
    data.content = body.content.trim();
  }
  if (body.media !== undefined) {
    const media = parseMedia(body.media);
    if (media === null) return res.status(400).json({ error: 'media must contain at most 10 public /files paths' });
    data.media = media;
  }
  if (!Object.keys(data).length) return res.status(400).json({ error: 'At least one post field is required' });
  try {
    if (!await managed(req.user.id, req.params.id)) return res.status(403).json({ error: 'Verified organisation owner or admin access required' });
    if (data.media && !await publicUploads(data.media)) return res.status(400).json({ error: 'Every media item must reference an existing PUBLIC upload' });
    const current = await prisma.organizationPost.findFirst({ where: { id: req.params.postId, organizationId: req.params.id, status: 'published' }, select: { id: true } });
    if (!current) return res.status(404).json({ error: 'Organisation post not found' });
    const updated = await prisma.organizationPost.update({ where: { id: current.id }, data, select: { id: true, organizationId: true, content: true, media: true, createdAt: true, updatedAt: true } });
    return res.json(updated);
  } catch (err) { log.error({ mod: 'organizations', reqId: req.id }, 'Post update failed:', err); return res.status(500).json({ error: 'Server error' }); }
});

router.delete('/organizations/:id/posts/:postId', authRequired, requireKycVerified, postWriteLimiter, async (req, res) => {
  try {
    if (!await managed(req.user.id, req.params.id)) return res.status(403).json({ error: 'Verified organisation owner or admin access required' });
    const deleted = await prisma.organizationPost.updateMany({ where: { id: req.params.postId, organizationId: req.params.id, status: 'published' }, data: { status: 'removed' } });
    if (deleted.count !== 1) return res.status(404).json({ error: 'Organisation post not found' });
    return res.json({ success: true });
  } catch (err) { log.error({ mod: 'organizations', reqId: req.id }, 'Post removal failed:', err); return res.status(500).json({ error: 'Server error' }); }
});

router.patch('/organizations/:id/profile', authRequired, requireKycVerified, postWriteLimiter, async (req, res) => {
  const b = req.body || {}; const data = {};
  for (const [key, max] of [['tagline', 160], ['description', 4000], ['website', 2048]]) if (b[key] !== undefined) {
    if (typeof b[key] !== 'string' || b[key].length > max) return res.status(400).json({ error: `${key} must be a string of at most ${max} characters` }); data[key] = b[key].trim() || null;
  }
  if (data.website) { try { const u = new URL(data.website); if (!['http:', 'https:'].includes(u.protocol)) throw Error(); } catch { return res.status(400).json({ error: 'website must be a valid HTTP or HTTPS URL' }); } }
  for (const key of ['avatarPath', 'coverPath']) if (b[key] !== undefined) { if (b[key] !== null && (typeof b[key] !== 'string' || !/^\/files\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(b[key]))) return res.status(400).json({ error: `${key} must be a public /files path or null` }); data[key] = b[key]; }
  try {
    if (!await managed(req.user.id, req.params.id)) return res.status(403).json({ error: 'Verified organisation owner or admin access required' });
    if (!await publicUploads([data.avatarPath, data.coverPath].filter(Boolean))) return res.status(400).json({ error: 'Profile images must reference existing PUBLIC uploads' });
    return res.json(await prisma.organization.update({ where: { id: req.params.id }, data, select: PROFILE }));
  } catch (err) { log.error({ mod: 'organizations', reqId: req.id }, 'Profile update failed:', err); return res.status(500).json({ error: 'Server error' }); }
});

router.get('/organizations/:id/members', authRequired, async (req, res) => {
  try {
    if (!await managed(req.user.id, req.params.id)) return res.status(403).json({ error: 'Organisation owner or admin access required' });
    return res.json(await prisma.organizationMember.findMany({ where: { organizationId: req.params.id }, orderBy: [{ role: 'asc' }, { createdAt: 'asc' }], select: { id: true, role: true, createdAt: true, user: { select: { id: true, username: true, displayName: true, avatarPath: true } } } }));
  } catch (err) { log.error({ mod: 'organizations', reqId: req.id }, 'Member listing failed:', err); return res.status(500).json({ error: 'Server error' }); }
});
router.post('/organizations/:id/members', authRequired, requireKycVerified, postWriteLimiter, async (req, res) => {
  const username = typeof req.body?.username === 'string' ? req.body.username.trim().toLowerCase() : ''; const role = req.body?.role === 'admin' ? 'admin' : 'representative';
  if (!/^[a-z0-9_.]{3,30}$/.test(username)) return res.status(400).json({ error: 'A valid username is required' });
  try {
    const actor = await prisma.organizationMember.findFirst({ where: { organizationId: req.params.id, userId: req.user.id, role: { in: ['owner', 'admin'] } }, select: { role: true } });
    if (!actor) return res.status(403).json({ error: 'Organisation owner or admin access required' });
    if (role === 'admin' && actor.role !== 'owner') return res.status(403).json({ error: 'Only the organisation owner can appoint admins' });
    const target = await prisma.user.findFirst({ where: { username, status: 'active' }, select: { id: true } }); if (!target) return res.status(404).json({ error: 'Active user not found' });
    return res.status(201).json(await prisma.organizationMember.upsert({ where: { organizationId_userId: { organizationId: req.params.id, userId: target.id } }, create: { organizationId: req.params.id, userId: target.id, role }, update: { role } }));
  } catch (err) { log.error({ mod: 'organizations', reqId: req.id }, 'Member add failed:', err); return res.status(500).json({ error: 'Server error' }); }
});
router.delete('/organizations/:id/members/:userId', authRequired, requireKycVerified, postWriteLimiter, async (req, res) => {
  try {
    const actor = await prisma.organizationMember.findFirst({ where: { organizationId: req.params.id, userId: req.user.id, role: { in: ['owner', 'admin'] } }, select: { role: true } });
    if (!actor) return res.status(403).json({ error: 'Organisation owner or admin access required' });
    const target = await prisma.organizationMember.findFirst({ where: { organizationId: req.params.id, userId: req.params.userId }, select: { id: true, role: true } });
    if (!target) return res.status(404).json({ error: 'Organisation member not found' });
    if (target.role === 'owner' || req.params.userId === req.user.id) return res.status(409).json({ error: 'The organisation owner cannot be removed' });
    if (target.role === 'admin' && actor.role !== 'owner') return res.status(403).json({ error: 'Only the organisation owner can remove an admin' });
    await prisma.organizationMember.delete({ where: { id: target.id } }); return res.json({ success: true });
  } catch (err) { log.error({ mod: 'organizations', reqId: req.id }, 'Member removal failed:', err); return res.status(500).json({ error: 'Server error' }); }
});
module.exports = router;

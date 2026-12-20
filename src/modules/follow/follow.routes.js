// src/modules/follow/follow.routes.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired, requireKycVerified, optionalAuth } = require('../../middleware/auth');
const { canViewProfile } = require('../../lib/profilePrivacy');
const { followWriteLimiter } = require('../../middleware/rateLimit');
const { parsePagination } = require('../../lib/pagination');
const log = require('../../lib/logger');
const { hasBlockBetween } = require('../../lib/blocks');

// POST /follow/:userId  → follow a user
// followWriteLimiter: per-USER write budget (API-07) — POST and DELETE share
// one 120/min budget, so follow/unfollow churn cannot flood the table.
router.post('/:userId', authRequired, requireKycVerified, followWriteLimiter, async (req, res) => {
  const followerId = req.user.id;
  const followingId = req.params.userId;

  if (followerId === followingId) {
    return res.status(400).json({ error: 'You cannot follow yourself' });
  }

  try {
    // ensure target user exists
    const target = await prisma.user.findUnique({ where: { id: followingId }, select: { id: true, status: true } });
    if (!target) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (['banned', 'deleted'].includes(target.status)) {
      return res.status(403).json({ error: 'Cannot follow this user' });
    }

    // A block in either direction prevents a new follow.
    if (await hasBlockBetween(prisma, followerId, followingId)) {
      return res
        .status(403)
        .json({ error: 'Follow not allowed due to block between users' });
    }

    const follow = await prisma.follow.upsert({
      where: {
        followerId_followingId: {
          followerId,
          followingId,
        },
      },
      update: {}, // no fields to update, just ensure it exists
      create: {
        followerId,
        followingId,
      },
    });

    res.json(follow);
  } catch (err) {
    log.error({ mod: 'follow' }, 'Error following user:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /follow/:userId  → unfollow (shares followWriteLimiter with POST)
router.delete('/:userId', authRequired, requireKycVerified, followWriteLimiter, async (req, res) => {
  const followerId = req.user.id;
  const followingId = req.params.userId;

  try {
    await prisma.follow.deleteMany({
      where: {
        followerId,
        followingId,
      },
    });

    res.json({ success: true });
  } catch (err) {
    log.error({ mod: 'follow' }, 'Error unfollowing user:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /follow/following/me → list who I follow (API-02: default 50, cap 100)
router.get('/following/me', authRequired, async (req, res) => {
  const userId = req.user.id;

  const page = parsePagination(req.query, { defaultLimit: 50 });
  if (!page.ok) {
    return res.status(400).json({ error: page.error });
  }

  try {
    const follows = await prisma.follow.findMany({
      where: { followerId: userId },
      take: page.limit,
      skip: page.offset,
      include: {
        following: {
          select: {
            id: true,
            displayName: true,
            username: true,
            avatarPath: true,
            status: true,
            createdAt: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    res.json(follows.map((f) => f.following));
  } catch (err) {
    log.error({ mod: 'follow' }, 'Error listing following:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /follow/followers/me → list who follows me (API-02: default 50, cap 100)
router.get('/followers/me', authRequired, async (req, res) => {
  const userId = req.user.id;

  const page = parsePagination(req.query, { defaultLimit: 50 });
  if (!page.ok) {
    return res.status(400).json({ error: page.error });
  }

  try {
    const followers = await prisma.follow.findMany({
      where: { followingId: userId },
      take: page.limit,
      skip: page.offset,
      include: {
        follower: {
          select: {
            id: true,
            displayName: true,
            username: true,
            avatarPath: true,
            status: true,
            createdAt: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    res.json(followers.map((f) => f.follower));
  } catch (err) {
    log.error({ mod: 'follow' }, 'Error listing followers:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /follow/following/:userId → who that user follows
// optionalAuth: the caller's identity can only GRANT access to a private
// profile's data — anonymous callers keep reading public profiles unchanged.
router.get('/following/:userId', optionalAuth, async (req, res) => {
  const userId = req.params.userId;

  try {
    const exists = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, profileVisibility: true } });
    if (!exists) {
      return res.status(404).json({ error: 'User not found' });
    }
    if (!canViewProfile(req.user, exists)) {
      return res.status(403).json({ error: 'Private profile' });
    }

    const page = parsePagination(req.query, { defaultLimit: 50 });
    if (!page.ok) {
      return res.status(400).json({ error: page.error });
    }

    const follows = await prisma.follow.findMany({
      where: { followerId: userId },
      take: page.limit,
      skip: page.offset,
      include: {
        following: {
          select: {
            id: true,
            displayName: true,
            username: true,
            avatarPath: true,
            status: true,
            createdAt: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    res.json(follows.map((f) => f.following));
  } catch (err) {
    log.error({ mod: 'follow' }, 'Error listing user following:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /follow/followers/:userId → who follows that user
// Same private-profile rule as /follow/following/:userId.
router.get('/followers/:userId', optionalAuth, async (req, res) => {
  const userId = req.params.userId;

  try {
    const exists = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, profileVisibility: true } });
    if (!exists) {
      return res.status(404).json({ error: 'User not found' });
    }
    if (!canViewProfile(req.user, exists)) {
      return res.status(403).json({ error: 'Private profile' });
    }

    const page = parsePagination(req.query, { defaultLimit: 50 });
    if (!page.ok) {
      return res.status(400).json({ error: page.error });
    }

    const followers = await prisma.follow.findMany({
      where: { followingId: userId },
      take: page.limit,
      skip: page.offset,
      include: {
        follower: {
          select: {
            id: true,
            displayName: true,
            username: true,
            avatarPath: true,
            status: true,
            createdAt: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    res.json(followers.map((f) => f.follower));
  } catch (err) {
    log.error({ mod: 'follow' }, 'Error listing user followers:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;

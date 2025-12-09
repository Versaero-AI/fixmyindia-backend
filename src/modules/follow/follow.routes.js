// src/modules/follow/follow.routes.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired, requireKycVerified } = require('../../middleware/auth');

// POST /follow/:userId  → follow a user
router.post('/:userId', authRequired, requireKycVerified, async (req, res) => {
  const followerId = req.user.id;
  const followingId = req.params.userId;

  if (followerId === followingId) {
    return res.status(400).json({ error: 'You cannot follow yourself' });
  }

  try {
    // ensure target user exists
    const target = await prisma.user.findUnique({ where: { id: followingId } });
    if (!target) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (['banned', 'deleted'].includes(target.status)) {
      return res.status(403).json({ error: 'Cannot follow this user' });
    }

    // Check for existing block either way
    const block = await prisma.block.findFirst({
      where: {
        OR: [
          { blockerId: followerId, blockedId: followingId },
          { blockerId: followingId, blockedId: followerId },
        ],
      },
    });

    if (block) {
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
    console.error('Error following user:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /follow/:userId  → unfollow
router.delete('/:userId', authRequired, requireKycVerified, async (req, res) => {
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
    console.error('Error unfollowing user:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /follow/following/me → list who I follow
router.get('/following/me', authRequired, async (req, res) => {
  const userId = req.user.id;

  try {
    const follows = await prisma.follow.findMany({
      where: { followerId: userId },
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
    console.error('Error listing following:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /follow/followers/me → list who follows me
router.get('/followers/me', authRequired, async (req, res) => {
  const userId = req.user.id;

  try {
    const followers = await prisma.follow.findMany({
      where: { followingId: userId },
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
    console.error('Error listing followers:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /follow/following/:userId → who that user follows
router.get('/following/:userId', async (req, res) => {
  const userId = req.params.userId;

  try {
    const exists = await prisma.user.findUnique({ where: { id: userId } });
    if (!exists) {
      return res.status(404).json({ error: 'User not found' });
    }

    const follows = await prisma.follow.findMany({
      where: { followerId: userId },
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
    console.error('Error listing user following:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /follow/followers/:userId → who follows that user
router.get('/followers/:userId', async (req, res) => {
  const userId = req.params.userId;

  try {
    const exists = await prisma.user.findUnique({ where: { id: userId } });
    if (!exists) {
      return res.status(404).json({ error: 'User not found' });
    }

    const followers = await prisma.follow.findMany({
      where: { followingId: userId },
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
    console.error('Error listing user followers:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;

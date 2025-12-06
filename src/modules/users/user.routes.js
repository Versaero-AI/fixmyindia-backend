// src/modules/users/user.routes.js
const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired } = require('../../middleware/auth');

// ---------- Helpers ----------

function hashDoc(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function normalizeUsername(username) {
  return username.trim().toLowerCase();
}

// Username validation
function isValidUsername(username) {
  return /^[a-z0-9_]{3,20}$/.test(username);
}

// ---------- Current user profile ----------

// GET /users/me
router.get('/me', authRequired, async (req, res) => {
  const userId = req.user.id;

  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: {
        kyc: true,
        _count: {
          select: {
            posts: true,
            comments: true,
            votes: true,
            followers: true,
            following: true
          }
        }
      }
    });

    if (!user) return res.status(404).json({ error: 'User not found' });

    res.json(user);
  } catch (err) {
    console.error('Error fetching current user:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// PATCH /users/me  → update profile
// { displayName?, username?, bio?, avatarPath?, profileVisibility?, defaultAnonymous? }
router.patch('/me', authRequired, async (req, res) => {
  const userId = req.user.id;
  const {
    displayName,
    username,
    bio,
    avatarPath,
    profileVisibility,
    defaultAnonymous
  } = req.body;

  const data = {};

  if (displayName !== undefined) {
    if (displayName && displayName.trim().length < 3) {
      return res.status(400).json({ error: 'displayName too short' });
    }
    data.displayName = displayName;
  }

  if (username !== undefined) {
    if (!isValidUsername(username)) {
      return res.status(400).json({
        error:
          'Invalid username. Use 3–20 chars: lowercase letters, numbers, underscore.'
      });
    }
    const normalized = normalizeUsername(username);
    // check uniqueness
    const existing = await prisma.user.findUnique({
      where: { username: normalized }
    });
    if (existing && existing.id !== userId) {
      return res.status(409).json({ error: 'Username already taken' });
    }
    data.username = normalized;
  }

  if (bio !== undefined) {
    data.bio = bio;
  }

  if (avatarPath !== undefined) {
    data.avatarPath = avatarPath;
  }

  if (profileVisibility !== undefined) {
    if (!['public', 'private'].includes(profileVisibility)) {
      return res.status(400).json({ error: 'Invalid profileVisibility' });
    }
    data.profileVisibility = profileVisibility;
  }

  if (defaultAnonymous !== undefined) {
    data.defaultAnonymous = !!defaultAnonymous;
  }

  try {
    const updated = await prisma.user.update({
      where: { id: userId },
      data
    });

    res.json(updated);
  } catch (err) {
    console.error('Error updating user:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /users/check-username?username=...
router.get('/check-username', async (req, res) => {
  const { username } = req.query;
  if (!username) {
    return res.status(400).json({ error: 'username query param required' });
  }
  if (!isValidUsername(username)) {
    return res.status(400).json({
      error:
        'Invalid username. Use 3–20 chars: lowercase letters, numbers, underscore.'
    });
  }
  const normalized = normalizeUsername(username);
  const existing = await prisma.user.findUnique({ where: { username: normalized } });
  res.json({ available: !existing });
});

// ---------- KYC ----------

// POST /users/kyc
router.post('/kyc', authRequired, async (req, res) => {
  const userId = req.user.id;
  const { docType, docNumber, fullName } = req.body;

  if (!docType || !docNumber || !fullName) {
    return res
      .status(400)
      .json({ error: 'docType, docNumber, fullName required' });
  }

  try {
    const docHash = hashDoc(docNumber);

    const kyc = await prisma.userKyc.upsert({
      where: { userId },
      update: {
        docType,
        docHash,
        fullName,
        status: 'pending',
        rejectionReason: null,
        verifiedAt: null
      },
      create: {
        userId,
        docType,
        docHash,
        fullName,
        status: 'pending'
      }
    });

    res.json(kyc);
  } catch (err) {
    console.error('Error submitting KYC:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /users/kyc
router.get('/kyc', authRequired, async (req, res) => {
  const userId = req.user.id;

  try {
    const kyc = await prisma.userKyc.findUnique({
      where: { userId }
    });

    if (!kyc) {
      return res.status(404).json({ error: 'No KYC found' });
    }

    res.json(kyc);
  } catch (err) {
    console.error('Error fetching KYC:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------- E2EE Public Keys ----------

// POST /users/keys
// { publicKey, algorithm, deviceId? }
router.post('/keys', authRequired, async (req, res) => {
  const userId = req.user.id;
  const { publicKey, algorithm, deviceId } = req.body;

  if (!publicKey || !algorithm) {
    return res
      .status(400)
      .json({ error: 'publicKey and algorithm are required' });
  }

  try {
    if (deviceId) {
      await prisma.userKey.updateMany({
        where: { userId, deviceId },
        data: { isActive: false }
      });
    }

    const key = await prisma.userKey.create({
      data: {
        userId,
        publicKey,
        algorithm,
        deviceId: deviceId || null,
        isActive: true
      }
    });

    res.json(key);
  } catch (err) {
    console.error('Error saving public key:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /users/keys/me
router.get('/keys/me', authRequired, async (req, res) => {
  const userId = req.user.id;

  try {
    const keys = await prisma.userKey.findMany({
      where: { userId, isActive: true },
      orderBy: { createdAt: 'desc' }
    });

    res.json(keys);
  } catch (err) {
    console.error('Error fetching my keys:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /users/keys/:userId
router.get('/keys/:userId', async (req, res) => {
  const userId = req.params.userId;

  try {
    const keys = await prisma.userKey.findMany({
      where: { userId, isActive: true },
      orderBy: { createdAt: 'desc' }
    });

    res.json(keys);
  } catch (err) {
    console.error('Error fetching user keys:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------- Blocking ----------

// POST /users/block/:userId
router.post('/block/:userId', authRequired, async (req, res) => {
  const blockerId = req.user.id;
  const blockedId = req.params.userId;

  if (blockerId === blockedId) {
    return res.status(400).json({ error: 'Cannot block yourself' });
  }

  try {
    const target = await prisma.user.findUnique({ where: { id: blockedId } });
    if (!target) {
      return res.status(404).json({ error: 'User not found' });
    }

    const block = await prisma.block.upsert({
      where: {
        blockerId_blockedId: { blockerId, blockedId }
      },
      update: {},
      create: {
        blockerId,
        blockedId
      }
    });

    res.json(block);
  } catch (err) {
    console.error('Error blocking user:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /users/block/:userId
router.delete('/block/:userId', authRequired, async (req, res) => {
  const blockerId = req.user.id;
  const blockedId = req.params.userId;

  try {
    await prisma.block.deleteMany({
      where: { blockerId, blockedId }
    });

    res.json({ success: true });
  } catch (err) {
    console.error('Error unblocking user:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /users/blocked
router.get('/blocked', authRequired, async (req, res) => {
  const userId = req.user.id;

  try {
    const blocks = await prisma.block.findMany({
      where: { blockerId: userId },
      include: {
        blocked: {
          select: { id: true, displayName: true, username: true }
        }
      }
    });

    res.json(blocks.map(b => b.blocked));
  } catch (err) {
    console.error('Error listing blocked users:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------- Consents (T&C, privacy) ----------

// POST /users/consent
// { type: "terms"|"privacy"|"marketing", version, accepted }
router.post('/consent', authRequired, async (req, res) => {
  const userId = req.user.id;
  const { type, version, accepted } = req.body;

  if (!type || !version || accepted === undefined) {
    return res
      .status(400)
      .json({ error: 'type, version, accepted are required' });
  }

  try {
    const consent = await prisma.userConsent.create({
      data: {
        userId,
        type,
        version,
        accepted: !!accepted
      }
    });

    res.json(consent);
  } catch (err) {
    console.error('Error saving consent:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /users/consent
router.get('/consent', authRequired, async (req, res) => {
  const userId = req.user.id;

  try {
    const consents = await prisma.userConsent.findMany({
      where: { userId },
      orderBy: { acceptedAt: 'desc' }
    });

    res.json(consents);
  } catch (err) {
    console.error('Error fetching consents:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------- Account disable / delete ----------

// POST /users/me/disable  (take a break)
router.post('/me/disable', authRequired, async (req, res) => {
  const userId = req.user.id;

  try {
    const user = await prisma.user.update({
      where: { id: userId },
      data: {
        status: 'disabled',
        disabledAt: new Date()
      }
    });

    res.json({ success: true, user });
  } catch (err) {
    console.error('Error disabling account:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /users/me/enable
router.post('/me/enable', authRequired, async (req, res) => {
  const userId = req.user.id;

  try {
    const user = await prisma.user.update({
      where: { id: userId },
      data: {
        status: 'active',
        disabledAt: null
      }
    });

    res.json({ success: true, user });
  } catch (err) {
    console.error('Error enabling account:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /users/me/delete-request
router.post('/me/delete-request', authRequired, async (req, res) => {
  const userId = req.user.id;

  try {
    const user = await prisma.user.update({
      where: { id: userId },
      data: {
        status: 'deleted',
        deletedAt: new Date(),
        // basic anonymisation
        displayName: null,
        username: null,
        bio: null,
        avatarPath: null
      }
    });

    res.json({ success: true, user });
  } catch (err) {
    console.error('Error requesting delete:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------- Public profile (LAST) ----------

// GET /users/:id
router.get('/:id', async (req, res) => {
  const userId = req.params.id;

  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        displayName: true,
        username: true,
        avatarPath: true,
        bio: true,
        profileVisibility: true,
        status: true,
        createdAt: true,
        _count: {
          select: {
            posts: true,
            followers: true,
            following: true
          }
        }
      }
    });

    if (!user) return res.status(404).json({ error: 'User not found' });

    res.json(user);
  } catch (err) {
    console.error('Error fetching user:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;

// src/modules/posts/post.routes.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired, requireKycVerified } = require('../../middleware/auth');
const { enqueue, TX_OPTIONS } = require('../../lib/events/outbox');
const { formatScope } = require('../../lib/events/scopes');
const { preview } = require('../../lib/events/envelope');

// India bounds (approx)
function isInsideIndia(lat, lng) {
  return (
    lat >= 6.5546 &&
    lat <= 35.6745 &&
    lng >= 68.1113 &&
    lng <= 97.3955
  );
}

// POST /posts  (create issue)
router.post('/', authRequired, requireKycVerified, async (req, res) => {
  try {
    const userId = req.user.id;
    const {
      imageUrl,
      description,
      category,
      lat,
      lng,
      state,
      district,
      pincode,
      isAnonymous,
    } = req.body;

    if (!imageUrl || !description || !category || lat == null || lng == null) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    const latNum = Number(lat);
    const lngNum = Number(lng);

    if (!isInsideIndia(latNum, lngNum)) {
      return res.status(400).json({ error: 'Location must be inside India' });
    }

    // Get user's default anonymous preference
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { defaultAnonymous: true },
    });

    // If client sends isAnonymous explicitly, use that; otherwise use user.defaultAnonymous
    let finalIsAnonymous;
    if (typeof isAnonymous === 'boolean') {
      finalIsAnonymous = isAnonymous;
    } else if (isAnonymous !== undefined) {
      // if client sends "true"/"false" as string for some reason
      finalIsAnonymous = String(isAnonymous).toLowerCase() === 'true';
    } else {
      finalIsAnonymous = !!user?.defaultAnonymous;
    }

    // Post row + its `report.created` event commit in the same transaction,
    // so the live map can never miss a report (or show one that rolled back).
    const post = await prisma.$transaction(async (tx) => {
      const created = await tx.post.create({
        data: {
          userId,
          imageUrl,
          description,
          category,
          lat: latNum,
          lng: lngNum,
          state: state || 'Unknown',
          district: district || 'Unknown',
          pincode: pincode || null,
          status: 'active', // for now we auto-approve
          isAnonymous: finalIsAnonymous,
        },
      });

      await enqueue(tx, {
        type: 'report.created',
        actorId: userId,
        isAnonymous: finalIsAnonymous, // anonymous posts never expose the author
        entityType: 'post',
        entityId: created.id,
        scopes: [
          formatScope('district', created.district),
          formatScope('state', created.state),
          formatScope('report', created.id),
          formatScope('user', userId),
        ],
        payload: {
          postId: created.id,
          category: created.category,
          lat: created.lat,
          lng: created.lng,
          state: created.state,
          district: created.district,
          pincode: created.pincode,
          status: created.status,
          isAnonymous: created.isAnonymous,
          descriptionPreview: preview(created.description),
          createdAt: created.createdAt.toISOString(),
        },
      });

      return created;
    }, TX_OPTIONS);

    res.json(post);
  } catch (err) {
    console.error('Error creating post:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /posts?district=&state=&sort=&limit=&offset=
router.get('/', async (req, res) => {
  try {
    const { district, state, sort = 'recent', limit = 20, offset = 0 } = req.query;

    const where = {
      status: 'active', // only show approved posts in feed
    };

    if (district) where.district = district;
    if (state) where.state = state;

    let orderBy = { createdAt: 'desc' };
    // later you can add trending logic based on votes
    if (sort === 'recent') {
      orderBy = { createdAt: 'desc' };
    }

    const posts = await prisma.post.findMany({
      where,
      orderBy,
      take: Number(limit),
      skip: Number(offset),
      include: {
        user: {
          select: {
            id: true,
            displayName: true,
            username: true,
            avatarPath: true,
          },
        },
        _count: {
          select: { votes: true, comments: true },
        },
      },
    });

    // Mask author info for anonymous posts (and avoid leaking userId)
    const safePosts = posts.map((p) => {
      const { userId, ...rest } = p;
      if (p.isAnonymous) {
        return {
          ...rest,
          user: null,
          userId: null,
        };
      }
      return p;
    });

    res.json(safePosts);
  } catch (err) {
    console.error('Error listing posts:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /posts/:id
router.get('/:id', async (req, res) => {
  try {
    const id = req.params.id;

    const post = await prisma.post.findUnique({
      where: { id },
      include: {
        user: {
          select: {
            id: true,
            displayName: true,
            username: true,
            avatarPath: true,
          },
        },
        _count: {
          select: { votes: true, comments: true },
        },
      },
    });

    if (!post) return res.status(404).json({ error: 'Not found' });

    const { userId, ...rest } = post;

    const safePost = post.isAnonymous
      ? { ...rest, user: null, userId: null }
      : post;

    res.json(safePost);
  } catch (err) {
    console.error('Error fetching post:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /posts/:id/confirm  — citizen confirmation ("I have seen this too").
// Idempotent: confirming twice does not create a second confirmation or a
// second event.
router.post('/:id/confirm', authRequired, requireKycVerified, async (req, res) => {
  const postId = req.params.id;
  const userId = req.user.id;

  try {
    const result = await prisma.$transaction(async (tx) => {
      const post = await tx.post.findUnique({
        where: { id: postId },
        select: { id: true, status: true, district: true, state: true },
      });
      // Removed reports behave like non-existent ones (no enumeration).
      if (!post || post.status === 'removed') return null;

      const inserted = await tx.postConfirm.createMany({
        data: [{ postId, userId }],
        skipDuplicates: true,
      });

      const totalConfirms = await tx.postConfirm.count({ where: { postId } });

      // Only emit when the confirmation actually changed something.
      if (inserted.count > 0) {
        await enqueue(tx, {
          type: 'report.confirmed',
          actorId: userId,
          entityType: 'post',
          entityId: postId,
          scopes: [
            formatScope('report', postId),
            formatScope('district', post.district),
            formatScope('state', post.state),
          ],
          payload: {
            postId,
            confirmed: true,
            totalConfirms,
            district: post.district,
            state: post.state,
          },
        });
      }

      return { postId, confirmed: true, totalConfirms };
    }, TX_OPTIONS);

    if (!result) return res.status(404).json({ error: 'Not found' });
    res.json(result);
  } catch (err) {
    console.error('Error confirming post:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /posts/:id/confirm — withdraw a confirmation.
router.delete('/:id/confirm', authRequired, requireKycVerified, async (req, res) => {
  const postId = req.params.id;
  const userId = req.user.id;

  try {
    const result = await prisma.$transaction(async (tx) => {
      const post = await tx.post.findUnique({
        where: { id: postId },
        select: { id: true, status: true, district: true, state: true },
      });
      if (!post || post.status === 'removed') return null;

      const deleted = await tx.postConfirm.deleteMany({ where: { postId, userId } });
      const totalConfirms = await tx.postConfirm.count({ where: { postId } });

      if (deleted.count > 0) {
        await enqueue(tx, {
          type: 'report.confirmed',
          actorId: userId,
          entityType: 'post',
          entityId: postId,
          scopes: [
            formatScope('report', postId),
            formatScope('district', post.district),
            formatScope('state', post.state),
          ],
          payload: {
            postId,
            confirmed: false,
            totalConfirms,
            district: post.district,
            state: post.state,
          },
        });
      }

      return { postId, confirmed: false, totalConfirms };
    }, TX_OPTIONS);

    if (!result) return res.status(404).json({ error: 'Not found' });
    res.json(result);
  } catch (err) {
    console.error('Error unconfirming post:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /posts/:id/confirm — who/how many confirmed (public aggregate).
router.get('/:id/confirm', async (req, res) => {
  try {
    const postId = req.params.id;
    const post = await prisma.post.findUnique({
      where: { id: postId },
      select: { id: true, status: true },
    });
    if (!post || post.status === 'removed') {
      return res.status(404).json({ error: 'Not found' });
    }
    const totalConfirms = await prisma.postConfirm.count({ where: { postId } });
    res.json({ postId, totalConfirms });
  } catch (err) {
    console.error('Error counting confirms:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;

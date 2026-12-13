// src/modules/votes/vote.routes.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired, requireKycVerified } = require('../../middleware/auth');
const { enqueue, TX_OPTIONS } = require('../../lib/events/outbox');
const { formatScope } = require('../../lib/events/scopes');

// POST /votes/:postId  { vote: 1 | -1 }
router.post('/:postId', authRequired, requireKycVerified, async (req, res) => {
  const userId = req.user.id;
  const postId = req.params.postId;
  const { vote } = req.body;

  if (![1, -1].includes(vote)) {
    return res.status(400).json({ error: 'vote must be 1 or -1' });
  }

  try {
    // Vote, the resulting score and its event commit together, so live
    // counters can never disagree with the stored aggregate.
    const result = await prisma.$transaction(async (tx) => {
      const post = await tx.post.findUnique({
        where: { id: postId },
        select: { id: true, status: true, district: true, state: true },
      });
      if (!post) return null;

      await tx.postVote.upsert({
        where: {
          postId_userId: { postId, userId }
        },
        update: { voteType: vote },
        create: {
          postId,
          userId,
          voteType: vote
        }
      });

      const agg = await tx.postVote.aggregate({
        where: { postId },
        _sum: { voteType: true }
      });

      const score = agg._sum.voteType || 0;

      await enqueue(tx, {
        type: 'report.voted',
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
          vote,
          score,
          district: post.district,
          state: post.state,
        },
      });

      return { postId, score };
    }, TX_OPTIONS);

    if (!result) return res.status(404).json({ error: 'Post not found' });
    res.json(result);
  } catch (err) {
    console.error('Error voting:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;

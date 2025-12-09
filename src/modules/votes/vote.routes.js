// src/modules/votes/vote.routes.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired, requireKycVerified } = require('../../middleware/auth');

// POST /votes/:postId  { vote: 1 | -1 }
router.post('/:postId', authRequired, requireKycVerified, async (req, res) => {
  const userId = req.user.id;
  const postId = req.params.postId;
  const { vote } = req.body;

  if (![1, -1].includes(vote)) {
    return res.status(400).json({ error: 'vote must be 1 or -1' });
  }

  try {
    await prisma.postVote.upsert({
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

    const agg = await prisma.postVote.aggregate({
      where: { postId },
      _sum: { voteType: true }
    });

    const score = agg._sum.voteType || 0;

    res.json({ postId, score });
  } catch (err) {
    console.error('Error voting:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;

// src/modules/votes/vote.routes.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired, requireKycVerified } = require('../../middleware/auth');
const { isNotFound } = require('../../lib/prismaErrors');
const { voteWriteLimiter } = require('../../middleware/rateLimit');
const log = require('../../lib/logger');
const { publishUserEvent } = require('../../lib/redis');

// POST /votes/:postId { vote: 1 | -1 }; repeating the same vote toggles it off.
// voteWriteLimiter: per-USER write budget (API-07) — keyed by account after
// auth, so one account can never flood the vote table past 120/min.
router.post('/:postId', authRequired, requireKycVerified, voteWriteLimiter, async (req, res) => {
  const userId = req.user.id;
  const postId = req.params.postId;
  const { vote } = req.body;

  if (![1, -1].includes(vote)) {
    return res.status(400).json({ error: 'vote must be 1 or -1' });
  }

  try {
    // The target post must exist BEFORE we touch the vote table: an unknown
    // postId used to reach the upsert, violate the FK (P2003) and surface as
    // a 500. It is a 404 — same semantics as commenting on a missing post
    // (Phase 2 finding API-01).
    const post = await prisma.post.findFirst({
      where: { id: postId, status: 'active' },
      select: { id: true, userId: true }
    });
    if (!post) {
      return res.status(404).json({ error: 'Post not found' });
    }

    const result = await prisma.$transaction(async tx => {
      // Lock the active post row before writing. If deletion wins the race,
      // PostgreSQL rechecks the status predicate after the lock is released.
      const claimed = await tx.post.updateMany({
        where: { id: postId, status: 'active' },
        data: { updatedAt: new Date() },
      });
      if (claimed.count !== 1) return null;

      const existing = await tx.postVote.findUnique({
        where: { postId_userId: { postId, userId } },
        select: { voteType: true },
      });
      let myVote = vote;
      if (existing?.voteType === vote) {
        await tx.postVote.delete({ where: { postId_userId: { postId, userId } } });
        myVote = null;
      } else {
        await tx.postVote.upsert({
          where: { postId_userId: { postId, userId } },
          update: { voteType: vote },
          create: { postId, userId, voteType: vote },
        });
      }

      const [agg, upvotes, downvotes] = await Promise.all([
        tx.postVote.aggregate({ where: { postId }, _sum: { voteType: true } }),
        tx.postVote.count({ where: { postId, voteType: 1 } }),
        tx.postVote.count({ where: { postId, voteType: -1 } }),
      ]);
      return { score: agg._sum.voteType || 0, upvotes, downvotes, myVote };
    });
    if (result === null) return res.status(404).json({ error: 'Post not found' });
    // Votes change the public score without creating a notification. Send a
    // private, data-free invalidation to the report owner so their feed/profile
    // refreshes immediately on every connected device. Redis stream replay
    // also covers an owner who reconnects after the vote.
    if (post.userId && post.userId !== userId) {
      try {
        await publishUserEvent(post.userId, {
          type: 'domain_invalidation',
          domain: 'post',
          action: 'vote_changed',
          postId,
          ts: Date.now(),
        });
      } catch (publishError) {
        log.warn({ mod: 'vote', reqId: req.id }, 'vote committed but realtime invalidation failed:', publishError);
      }
    }
    return res.json({ postId, score: result.score, upvotes: result.upvotes, downvotes: result.downvotes, myVote: result.myVote, voteCount: result.upvotes });
  } catch (err) {
    // Belt-and-braces: the post can be deleted between the check and the
    // upsert (P2003), or the id may be malformed (P2023) — both are 404s.
    if (isNotFound(err)) {
      return res.status(404).json({ error: 'Post not found' });
    }
    log.error({ mod: 'vote', reqId: req.id }, 'Error voting:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;

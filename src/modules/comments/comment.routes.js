// src/modules/comments/comment.routes.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired, requireKycVerified } = require('../../middleware/auth');
const { createAndPushNotifications } = require('../notifications/service');
const { enqueue, TX_OPTIONS } = require('../../lib/events/outbox');
const { formatScope } = require('../../lib/events/scopes');
const { preview } = require('../../lib/events/envelope');

// simple username pattern: @username
const MENTION_REGEX = /@([a-z0-9_]{3,20})/gi;

// POST /comments/:postId  { text }
router.post('/:postId', authRequired, requireKycVerified, async (req, res) => {
  const userId = req.user.id;
  const postId = req.params.postId;
  const { text } = req.body;

  if (!text || text.trim().length < 2) {
    return res.status(400).json({ error: 'Comment too short' });
  }

  try {
    // Comment, its `comment.created` event and the notifications it causes
    // all commit together — a live comment can never appear without its
    // notifications, or vice versa.
    const comment = await prisma.$transaction(async (tx) => {
      const post = await tx.post.findUnique({
        where: { id: postId },
        select: { id: true, userId: true, description: true, district: true, state: true }
      });

      if (!post) {
        return { notFound: true };
      }

      const created = await tx.comment.create({
        data: {
          postId,
          userId,
          text
        }
      });

      await enqueue(tx, {
        type: 'comment.created',
        actorId: userId,
        entityType: 'comment',
        entityId: created.id,
        scopes: [
          formatScope('report', postId),
          formatScope('district', post.district),
          formatScope('state', post.state),
        ],
        payload: {
          commentId: created.id,
          postId,
          textPreview: preview(text),
          authorId: userId,
          createdAt: created.createdAt.toISOString(),
          district: post.district,
          state: post.state,
        },
      });

      // prepare commenter display
      const commenter = await tx.user.findUnique({
        where: { id: userId },
        select: { displayName: true, username: true }
      });
      const display = commenter?.displayName || commenter?.username || 'Someone';
      const shortPreview = text.length > 120 ? text.slice(0, 120) + '...' : text;

      // 1) Notify post owner (if commenter != owner)
      if (post.userId && post.userId !== userId) {
        // send a comment notification specifically to post owner
        await createAndPushNotifications({
          type: 'comment',
          actorId: userId,
          recipients: [post.userId],

          title: `${display} commented on your issue`,
          body: shortPreview,
          data: {
            postId: post.id,
            commentId: created.id,
            deepLink: `app://post/${post.id}#comment-${created.id}`
          }
        }, tx);
      }

      // 2) Handle @mentions separately (send mention notifications)
      // Collect unique usernames from text
      const mentionedUsernames = new Set();
      let match;
      while ((match = MENTION_REGEX.exec(text)) !== null) {
        mentionedUsernames.add(match[1].toLowerCase());
      }

      if (mentionedUsernames.size > 0) {
        // Load mentioned users
        const users = await tx.user.findMany({
          where: {
            username: { in: Array.from(mentionedUsernames) }
          },
          select: { id: true, username: true }
        });

        // Filter out the commenter themself and the post owner if already notified (avoid duplicate)
        const mentionRecipients = users
          .map(u => u.id)
          .filter(id => id !== userId && id !== post.userId);

        if (mentionRecipients.length > 0) {
          await createAndPushNotifications({
            type: 'mention',
            actorId: userId,
            recipients: mentionRecipients,

            title: `${display} mentioned you`,
            body: shortPreview,
            data: {
              postId: post.id,
              commentId: created.id,
              deepLink: `app://post/${post.id}#comment-${created.id}`
            }
          }, tx);
        }
      }

      return created;
    }, TX_OPTIONS);

    if (comment.notFound) {
      return res.status(404).json({ error: 'Post not found' });
    }
    res.json(comment);
  } catch (err) {
    console.error('Error creating comment:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /comments/post/:postId
router.get('/post/:postId', async (req, res) => {
  const postId = req.params.postId;

  try {
    const comments = await prisma.comment.findMany({
      where: {
        postId,
        status: 'active'
      },
      orderBy: { createdAt: 'asc' },
      include: {
        user: {
          select: { id: true, displayName: true, username: true, avatarPath: true }
        }
      }
    });

    res.json(comments);
  } catch (err) {
    console.error('Error listing comments:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;


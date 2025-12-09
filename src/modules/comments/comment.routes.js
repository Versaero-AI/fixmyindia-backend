// src/modules/comments/comment.routes.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired, requireKycVerified } = require('../../middleware/auth');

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
    const post = await prisma.post.findUnique({
      where: { id: postId },
      select: { id: true, userId: true, description: true }
    });

    if (!post) {
      return res.status(404).json({ error: 'Post not found' });
    }

    const comment = await prisma.comment.create({
      data: {
        postId,
        userId,
        text
      }
    });

    // 1️⃣ Notify post owner (if commenter != owner)
    if (post.userId !== userId) {
      await prisma.notification.create({
        data: {
          userId: post.userId,
          type: 'comment',
          message: 'Someone commented on your issue',
          data: {
            postId: post.id,
            commentId: comment.id
          }
        }
      });
    }

    // 2️⃣ Handle @mentions as invitations

    // Collect unique usernames from text
    const mentionedUsernames = new Set();
    let match;
    while ((match = MENTION_REGEX.exec(text)) !== null) {
      mentionedUsernames.add(match[1].toLowerCase());
    }

    if (mentionedUsernames.size > 0) {
      // Load mentioned users
      const users = await prisma.user.findMany({
        where: {
          username: { in: Array.from(mentionedUsernames) }
        },
        select: { id: true, username: true }
      });

      // Create notifications for mentioned users
      const commenter = await prisma.user.findUnique({
        where: { id: userId },
        select: { displayName: true, username: true }
      });

      const display =
        commenter.displayName || commenter.username || 'Someone';

      const notifData = users
        .filter((u) => u.id !== userId) // don't notify yourself
        .map((u) =>
          prisma.notification.create({
            data: {
              userId: u.id,
              type: 'mention',
              message: `${display} mentioned you in a comment`,
              data: {
                postId: post.id,
                commentId: comment.id
              }
            }
          })
        );

      await Promise.all(notifData);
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

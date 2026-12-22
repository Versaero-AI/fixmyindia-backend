// src/modules/comments/comment.routes.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired, optionalAuth, requireKycVerified } = require('../../middleware/auth');
const { createAndPushNotifications } = require('../notifications/service');
const { commentWriteLimiter } = require('../../middleware/rateLimit');
const { parsePagination } = require('../../lib/pagination');
const { boundedText, LIMITS } = require('../../lib/validators');
const log = require('../../lib/logger');
const { hasBlockBetween } = require('../../lib/blocks');
const { isValidCommentRequestId, commentRequestHash } = require('../../lib/commentIdempotency');
const { allowsMention } = require('../users/mentionPolicy');

// simple username pattern: @username
const MENTION_REGEX = /@([a-z0-9_]{3,20})/gi;

// POST /comments/:postId  { text }
// commentWriteLimiter: per-USER write budget (API-07) — 60/min after auth.
router.post('/:postId', authRequired, requireKycVerified, commentWriteLimiter, async (req, res) => {
  const userId = req.user.id;
  const postId = req.params.postId;
  const { text = '', clientRequestId, parentId } = req.body;
  const attachments = req.body.attachments === undefined ? [] : req.body.attachments;
  let requestHash = null;

  if (clientRequestId !== undefined && !isValidCommentRequestId(clientRequestId)) {
    return res.status(400).json({ error: 'clientRequestId must be a valid UUID v4' });
  }
  if (!Array.isArray(attachments) || attachments.length > 4) {
    return res.status(400).json({ error: 'A comment may contain at most 4 attachments' });
  }
  if ((!text || text.trim().length < 2) && attachments.length === 0) {
    return res.status(400).json({ error: 'Add comment text or an attachment' });
  }
  if (typeof text !== 'string') return res.status(400).json({ error: 'text must be a string' });
  if (text.trim().length >= 2) {
    const capErr = boundedText(text, { min: 2, max: LIMITS.commentText, name: 'text' });
    if (capErr) return res.status(400).json({ error: capErr });
  }

  try {
    if (clientRequestId) {
      requestHash = commentRequestHash({ postId, text, parentId: parentId || null, attachments });
      const existing = await prisma.comment.findUnique({
        where: { userId_clientRequestId: { userId, clientRequestId } },
      });
      if (existing) {
        if (existing.clientRequestHash !== requestHash) {
          return res.status(409).json({ error: 'clientRequestId was already used with a different comment payload' });
        }
        return res.json(existing);
      }
    }

    const storageNames = attachments.map(item => typeof item === 'string' && /^\/files\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(item) ? item.slice(7) : null);
    if (storageNames.some(name => !name) || new Set(storageNames).size !== storageNames.length) {
      return res.status(400).json({ error: 'Attachments must be unique /files/<name> upload paths' });
    }
    const uploads = storageNames.length ? await prisma.upload.findMany({
      where: { storageName: { in: storageNames }, visibility: 'public', ownerId: userId },
      select: { id: true, storageName: true, mimeType: true, sizeBytes: true },
    }) : [];
    if (uploads.length !== storageNames.length) return res.status(400).json({ error: 'Every attachment must be a public upload owned by you' });
    const uploadByName = new Map(uploads.map(upload => [upload.storageName, upload]));

    const post = await prisma.post.findFirst({
      where: { id: postId, status: 'active' },
      select: { id: true, userId: true, description: true }
    });

    if (!post) {
      return res.status(404).json({ error: 'Post not found' });
    }
    if (post.userId && await hasBlockBetween(prisma, userId, post.userId)) {
      return res.status(403).json({ error: 'Commenting is not allowed due to a block between users' });
    }

    let parentComment = null;
    if (parentId) {
      parentComment = await prisma.comment.findFirst({ where: { id: String(parentId), postId, status: 'active', parentId: null }, select: { id: true, userId: true } });
      if (!parentComment) return res.status(404).json({ error: 'Parent comment not found' });
      if (parentComment.userId !== userId && await hasBlockBetween(prisma, userId, parentComment.userId)) {
        return res.status(403).json({ error: 'Replying is not allowed due to a block between users' });
      }
    }

    const comment = await prisma.$transaction(async tx => {
      // Serialize comment creation with owner deletion of the post.
      const claimed = await tx.post.updateMany({
        where: { id: postId, status: 'active' },
        data: { updatedAt: new Date() },
      });
      if (claimed.count !== 1) return null;
      return tx.comment.create({
        data: {
          postId,
          userId,
          text: text.trim(),
          parentId: parentId ? String(parentId) : null,
          attachments: { create: storageNames.map((name, position) => ({ uploadId: uploadByName.get(name).id, position })) },
          clientRequestId: clientRequestId || null,
          clientRequestHash: requestHash,
        },
      });
    });
    if (!comment) return res.status(404).json({ error: 'Post not found' });

    // The comment is committed at this point. Everything below is a
    // notification side effect: it is best-effort and can NEVER turn this
    // committed write into a 500 (DB-01 — a failed fan-out used to abort
    // the response even though the comment existed).
    try {
      // prepare commenter display
      const commenter = await prisma.user.findUnique({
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
            commentId: comment.id,
            deepLink: `app://post/${post.id}#comment-${comment.id}`
          }
        });
      }

      // Replies notify the author of the parent comment, not just the post owner.
      if (parentComment?.userId && parentComment.userId !== userId) {
        await createAndPushNotifications({
          type: 'reply',
          actorId: userId,
          recipients: [parentComment.userId],
          title: `${display} replied to your comment`,
          body: shortPreview,
          data: {
            postId: post.id,
            commentId: comment.id,
            parentCommentId: parentComment.id,
            deepLink: `app://post/${post.id}#comment-${parentComment.id}`
          }
        });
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
        const users = await prisma.user.findMany({
          where: {
            username: { in: Array.from(mentionedUsernames) },
            status: 'active'
          },
          select: { id: true, username: true, mentionPolicy: true, followers: { where: { followerId: userId }, select: { id: true } } }
        });

        // Filter out the commenter themself and the post owner if already notified (avoid duplicate)
        const mentionRecipients = users
          .filter(u => u.id !== userId && u.id !== post.userId && allowsMention(u.mentionPolicy, u.followers.length > 0))
          .map(u => u.id);

        if (mentionRecipients.length > 0) {
          await createAndPushNotifications({
            type: 'mention',
            actorId: userId,
            recipients: mentionRecipients,

            title: `${display} mentioned you`,
            body: shortPreview,
            data: {
              postId: post.id,
              commentId: comment.id,
              deepLink: `app://post/${post.id}#comment-${comment.id}`
            }
          });
        }
      }
    } catch (notifyErr) {
      log.error({ mod: 'comment', reqId: req.id }, 'comment created but notification failed:', notifyErr);
    }

    const savedComment = await prisma.comment.findUnique({ where: { id: comment.id }, include: { attachments: { orderBy: { position: 'asc' }, select: { position: true, upload: { select: { storageName: true, mimeType: true, sizeBytes: true } } } } } });
    res.json({ ...savedComment, attachments: savedComment.attachments.map(row => ({ position: row.position, path: '/files/' + row.upload.storageName, mimeType: row.upload.mimeType, sizeBytes: row.upload.sizeBytes })) });
  } catch (err) {
    // A concurrent retry may win the per-user request-key unique index.
    // Return that committed comment and never emit duplicate notifications.
    if (clientRequestId && err?.code === 'P2002') {
      try {
        const winner = await prisma.comment.findUnique({
          where: { userId_clientRequestId: { userId, clientRequestId } },
        });
        if (winner) {
          if (winner.clientRequestHash !== requestHash) {
            return res.status(409).json({ error: 'clientRequestId was already used with a different comment payload' });
          }
          return res.json(winner);
        }
      } catch (lookupErr) {
        log.error({ mod: 'comment', reqId: req.id }, 'Could not reconcile concurrent comment retry:', lookupErr);
      }
    }
    log.error({ mod: 'comment' }, 'Error creating comment:', err);
    res.status(500).json({ error: 'Server error' });
  }
});


// Like/unlike a comment. Unique constraint makes repeated likes idempotent.
router.post('/:id/like', authRequired, async (req, res) => {
  try {
    const comment = await prisma.comment.findFirst({ where: { id: req.params.id, status: 'active', post: { status: 'active' } }, select: { id: true } });
    if (!comment) return res.status(404).json({ error: 'Comment not found' });
    await prisma.commentLike.upsert({ where: { commentId_userId: { commentId: comment.id, userId: req.user.id } }, create: { commentId: comment.id, userId: req.user.id }, update: {} });
    const likeCount = await prisma.commentLike.count({ where: { commentId: comment.id } });
    return res.json({ liked: true, likeCount });
  } catch (err) { log.error({ mod: 'comment', reqId: req.id }, 'Error liking comment:', err); return res.status(500).json({ error: 'Server error' }); }
});
router.delete('/:id/like', authRequired, async (req, res) => {
  try {
    await prisma.commentLike.deleteMany({ where: { commentId: req.params.id, userId: req.user.id } });
    const likeCount = await prisma.commentLike.count({ where: { commentId: req.params.id } });
    return res.json({ liked: false, likeCount });
  } catch (err) { log.error({ mod: 'comment', reqId: req.id }, 'Error unliking comment:', err); return res.status(500).json({ error: 'Server error' }); }
});

// DELETE /comments/:id — owner-only soft delete; the row remains for audit/report references.
router.delete('/:id', authRequired, commentWriteLimiter, async (req, res) => {
  try {
    const result = await prisma.comment.updateMany({
      where: { id: req.params.id, userId: req.user.id, status: 'active' },
      data: { status: 'removed' },
    });
    if (result.count !== 1) return res.status(404).json({ error: 'Comment not found' });
    return res.json({ success: true, id: req.params.id, status: 'removed' });
  } catch (err) {
    log.error({ mod: 'comment', reqId: req.id }, 'Error deleting comment:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// GET /comments/submissions/:clientRequestId
// Reconcile an interrupted mobile outbox write without exposing another user's
// idempotency keys or comment data.
router.get('/submissions/:clientRequestId', authRequired, async (req, res) => {
  const { clientRequestId } = req.params;
  if (!isValidCommentRequestId(clientRequestId)) {
    return res.status(400).json({ error: 'clientRequestId must be a valid UUID v4' });
  }
  try {
    const comment = await prisma.comment.findUnique({
      where: {
        userId_clientRequestId: {
          userId: req.user.id,
          clientRequestId,
        },
      },
      select: { id: true },
    });
    return res.json({ committed: Boolean(comment), commentId: comment?.id ?? null });
  } catch (err) {
    log.error({ mod: 'comment', reqId: req.id }, 'Error reconciling comment submission:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// GET /comments/post/:postId
// API-02: paginated (default 50, cap 100) — the list was previously
// unbounded, so a post with thousands of comments could not be paged at all.
router.get('/post/:postId', optionalAuth, async (req, res) => {
  const postId = req.params.postId;

  const page = parsePagination(req.query, { defaultLimit: 50 });
  if (!page.ok) {
    return res.status(400).json({ error: page.error });
  }

  try {
    const comments = await prisma.comment.findMany({
      where: {
        postId,
        status: 'active',
        parentId: null,
        post: { status: 'active' },
      },
      orderBy: { createdAt: 'asc' },
      take: page.limit,
      skip: page.offset,
      include: {
        user: { select: { id: true, displayName: true, username: true, avatarPath: true } },
        _count: { select: { likes: true, replies: { where: { status: 'active' } } } },
        attachments: { orderBy: { position: 'asc' }, select: { position: true, upload: { select: { storageName: true, mimeType: true, sizeBytes: true } } } },
        likes: req.user?.id ? { where: { userId: req.user.id }, select: { id: true } } : false,
        replies: { where: { status: 'active' }, orderBy: { createdAt: 'asc' }, include: { user: { select: { id: true, displayName: true, username: true, avatarPath: true } }, _count: { select: { likes: true } }, attachments: { orderBy: { position: 'asc' }, select: { position: true, upload: { select: { storageName: true, mimeType: true, sizeBytes: true } } } }, likes: req.user?.id ? { where: { userId: req.user.id }, select: { id: true } } : false } }
      }
    });

    const media = rows => rows.map(row => ({ position: row.position, path: '/files/' + row.upload.storageName, mimeType: row.upload.mimeType, sizeBytes: row.upload.sizeBytes }));
    res.json(comments.map(({ likes, ...comment }) => ({ ...comment, attachments: media(comment.attachments), likeCount: comment._count.likes, replyCount: comment._count.replies, likedByMe: Boolean(likes?.length), replies: comment.replies.map(({ likes: replyLikes, ...reply }) => ({ ...reply, attachments: media(reply.attachments), likeCount: reply._count.likes, likedByMe: Boolean(replyLikes?.length) })) })));
  } catch (err) {
    log.error({ mod: 'comment' }, 'Error listing comments:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;


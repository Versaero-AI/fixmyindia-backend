'use strict';

const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired } = require('../../middleware/auth');
const { parsePagination } = require('../../lib/pagination');
const { publicPostView } = require('../../lib/locationPrivacy');
const { safeUserView } = require('../../lib/userView');
const { decodeCursor, encodeCursor, advance, afterPosition } = require('../../lib/syncCursor');
const log = require('../../lib/logger');

// GET /sync?cursor=<opaque>&limit=50
// Server-authoritative delta sync for mobile/web clients. Each resource has
// its own (timestamp,id) position so a busy notification stream cannot starve
// issue/comment updates. Clients upsert by id. Mutations remain online-only;
// the cursor is a pull checkpoint, not permission to replay offline writes.
router.get('/', authRequired, async (req, res) => {
  const page = parsePagination(req.query, { defaultLimit: 50, maxLimit: 100 });
  if (!page.ok) return res.status(400).json({ error: page.error });

  let cursor;
  try {
    cursor = decodeCursor(req.query.cursor);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }

  const userId = req.user.id;
  try {
    const [postRows, commentRows, notificationRows, profileRow] = await Promise.all([
      prisma.post.findMany({
        where: { OR: afterPosition(cursor.posts, 'updatedAt') },
        orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
        take: page.limit + 1,
        include: {
          user: { select: { id: true, displayName: true, username: true, avatarPath: true } },
          _count: { select: { votes: true, comments: true } },
          attachments: {
            orderBy: { position: 'asc' },
            include: { upload: { select: { storageName: true, mimeType: true, sizeBytes: true } } },
          },
        },
      }),
      prisma.comment.findMany({
        where: {
          post: { status: 'active' },
          OR: afterPosition(cursor.comments, 'updatedAt'),
        },
        orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
        take: page.limit + 1,
        select: {
          id: true,
          postId: true,
          text: true,
          status: true,
          createdAt: true,
          updatedAt: true,
          user: { select: { id: true, displayName: true, username: true, avatarPath: true } },
        },
      }),
      prisma.notification.findMany({
        where: {
          userId,
          OR: afterPosition(cursor.notifications, 'updatedAt'),
        },
        orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
        take: page.limit + 1,
        select: { id: true, type: true, message: true, data: true, isRead: true, createdAt: true, readAt: true, updatedAt: true },
      }),
      prisma.user.findFirst({
        where: { id: userId, OR: afterPosition(cursor.profile, 'updatedAt') },
        select: { id: true, phone: true, username: true, displayName: true, avatarPath: true, bio: true, profileVisibility: true, defaultAnonymous: true, role: true, status: true, createdAt: true, updatedAt: true },
      }),
    ]);

    const posts = advance(cursor, 'posts', postRows, page.limit, 'updatedAt');
    const comments = advance(cursor, 'comments', commentRows, page.limit, 'updatedAt');
    const notifications = advance(cursor, 'notifications', notificationRows, page.limit, 'updatedAt');
    const nextCursor = {
      posts: posts.cursor.posts,
      comments: comments.cursor.comments,
      notifications: notifications.cursor.notifications,
      profile: profileRow ? { at: new Date(profileRow.updatedAt).toISOString(), id: profileRow.id } : cursor.profile,
    };
    const publicPosts = posts.items.map((post) => post.status === 'active'
      ? publicPostView(post)
      : { id: post.id, status: 'removed', updatedAt: post.updatedAt, deleted: true });
    const publicComments = comments.items.map((comment) => comment.status === 'active'
      ? comment
      : { id: comment.id, postId: comment.postId, status: 'removed', updatedAt: comment.updatedAt, deleted: true });

    res.json({
      version: 1,
      serverTime: new Date().toISOString(),
      cursor: encodeCursor(nextCursor),
      hasMore: {
        posts: posts.hasMore,
        comments: comments.hasMore,
        notifications: notifications.hasMore,
        profile: false,
      },
      posts: publicPosts,
      comments: publicComments,
      notifications: notifications.items,
      profile: profileRow ? safeUserView(profileRow) : null,
    });
  } catch (error) {
    log.error({ mod: 'sync', reqId: req.id }, 'delta sync failed', error);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;

// src/modules/realtime/realtime.routes.js
// REST snapshot / resynchronisation path for realtime clients.
//
// Race-free recovery flow (documented in docs/events.md):
//   1. GET /realtime/snapshot?scopes=...   — cursor is captured BEFORE the
//      state is read, so no event can fall between snapshot and resume.
//   2. apply `state` to the UI
//   3. connect the WebSocket and subscribe to the same scopes
//   4. send { type: 'resume', scope, lastEventId: cursor } per scope
//   5. everything published after the cursor is replayed in order; events
//      that already landed in the state are deduped by eventId.
//
// Every scope goes through the SAME authorizeScope() the WebSocket server
// uses — a snapshot can never return more than a subscription could, and a
// denied scope is reported exactly like a WS `denied` error (so ids cannot
// be enumerated any better than over WS).
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired } = require('../../middleware/auth');
const { authorizeScope } = require('../../lib/events/authorization');
const { parseScope } = require('../../lib/events/scopes');
const { streamTail } = require('../../lib/events/bus');
const log = require('../../lib/logger');

const MAX_SCOPES = 20;
const POST_LIMIT = 20;
const COMMENT_LIMIT = 50;
const MESSAGE_LIMIT = 50;
const NOTIFICATION_LIMIT = 20;
const REPORT_LIMIT = 50;

// Same masking the feed endpoint applies — anonymous authors never leak.
function maskPost(p) {
  const { userId, ...rest } = p;
  if (p.isAnonymous) return { ...rest, user: null, userId: null };
  return p;
}

const POST_INCLUDE = {
  user: { select: { id: true, displayName: true, username: true, avatarPath: true } },
  _count: { select: { votes: true, comments: true } }
};

/**
 * Current state for one authorized scope. Reads are deliberately simple,
 * bounded copies of the existing REST queries — the snapshot never invents
 * data the normal endpoints would not return.
 */
async function snapshotState(kind, id) {
  switch (kind) {
    case 'district':
    case 'state': {
      const where = { status: 'active' };
      if (kind === 'district') where.district = id;
      else where.state = id;

      const posts = await prisma.post.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: POST_LIMIT,
        include: POST_INCLUDE
      });
      return { posts: posts.map(maskPost) };
    }

    case 'report': {
      const post = await prisma.post.findUnique({
        where: { id },
        include: POST_INCLUDE
      });
      // authorizeScope already proved it exists; null here means it was
      // deleted between the check and the read.
      if (!post) return null;

      const score = await prisma.postVote.aggregate({
        where: { postId: id },
        _sum: { voteType: true }
      });
      const totalConfirms = await prisma.postConfirm.count({ where: { postId: id } });
      const comments = await prisma.comment.findMany({
        where: { postId: id, status: 'active' },
        orderBy: { createdAt: 'asc' },
        take: COMMENT_LIMIT,
        include: {
          user: { select: { id: true, displayName: true, username: true, avatarPath: true } }
        }
      });

      return {
        post: maskPost(post),
        score: score._sum.voteType || 0,
        totalConfirms,
        comments
      };
    }

    case 'user': {
      // Only ever reached for the caller's own channel (authorizeScope).
      const notifications = await prisma.notification.findMany({
        where: { userId: id },
        orderBy: { createdAt: 'desc' },
        take: NOTIFICATION_LIMIT
      });
      const unread = await prisma.notification.count({
        where: { userId: id, isRead: false }
      });
      return { notifications, unread };
    }

    case 'conversation': {
      // Participants only (authorizeScope); ciphertext comes back as-is,
      // exactly like GET /chat/conversations/:id/messages.
      const messages = await prisma.message.findMany({
        where: { conversationId: id },
        orderBy: { createdAt: 'asc' },
        take: MESSAGE_LIMIT,
        include: { sender: { select: { id: true, displayName: true } } }
      });
      return { messages };
    }

    case 'moderation': {
      // Same shape and role gate as GET /moderation/reports.
      const reports = await prisma.report.findMany({
        where: { status: 'pending' },
        orderBy: { createdAt: 'asc' },
        take: REPORT_LIMIT,
        include: {
          reporter: { select: { id: true, phone: true, displayName: true } },
          handledBy: { select: { id: true, displayName: true } },
          assignee: { select: { id: true, displayName: true, username: true } }
        }
      });
      return { reports };
    }

    default:
      return null;
  }
}

// GET /realtime/snapshot?scopes=district:Kanpur,report:<id>,user:<id>
router.get('/snapshot', authRequired, async (req, res) => {
  const raw = String(req.query.scopes || '');
  const scopes = Array.from(new Set(raw.split(',').map((s) => s.trim()).filter(Boolean)));

  if (scopes.length === 0) {
    return res.status(400).json({ error: 'scopes query parameter required' });
  }
  if (scopes.length > MAX_SCOPES) {
    return res.status(400).json({ error: `at most ${MAX_SCOPES} scopes per snapshot` });
  }

  const ctx = { userId: req.user.id, role: req.user.role };
  const included = [];
  const denied = [];

  try {
    for (const scope of scopes) {
      const parsed = parseScope(scope);
      if (!parsed) {
        denied.push(scope);
        continue;
      }

      const verdict = await authorizeScope(scope, ctx, { prisma });
      if (!verdict.ok) {
        denied.push(scope);
        continue;
      }

      // Cursor FIRST: anything published from now on is replayed by
      // `resume`, so the snapshot can never lose an event. Overlap with the
      // state below is deduped client-side by eventId.
      const cursor = await streamTail(scope);

      const state = await snapshotState(parsed.kind, parsed.id);
      if (!state) {
        denied.push(scope); // entity vanished between authorization and read
        continue;
      }

      included.push({ scope, cursor, state });
    }

    res.json({
      scopes: included,
      denied,
      takenAt: new Date().toISOString()
    });
  } catch (err) {
    log.error({ mod: 'realtime' }, 'snapshot failed', err);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;

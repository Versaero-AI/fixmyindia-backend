// src/modules/chat/chat.routes.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired, requireKycVerified } = require('../../middleware/auth');
const { notifyRecipients } = require('./notify'); // adjust path if needed
const { parsePagination } = require('../../lib/pagination');
const { chatWriteLimiter } = require('../../middleware/rateLimit');
const log = require('../../lib/logger');
const { hasBlockBetween } = require('../../lib/blocks');
const { matchesIfPresent, intInRange, LIMITS } = require('../../lib/validators');
const { canonicalConversationPair } = require('../../lib/conversationPair');
const { isValidChatMessageRequestId, chatMessageRequestHash } = require('../../lib/chatMessageIdempotency');

// Message types a client may send (schema: text, image, file, etc.).
const MESSAGE_TYPES = ['text', 'image', 'file', 'audio', 'video'];

// Encrypted payload cap. Ciphertext is stored verbatim and echoed to every
// participant; without a cap one client could persist near-10MB blobs (the
// JSON body limit) per message through an endpoint meant for chat payloads.
const MAX_CIPHERTEXT_BYTES = 64 * 1024;

// mediaUrl must be a path produced by /storage/upload ("/files/<name>") —
// never an absolute URL or a traversal, since it is stored as a trusted
// local file reference.
const MEDIA_URL_PATTERN = /^\/files\/[A-Za-z0-9._-]+$/;

async function notifyMessageRequest(receiverId, conversationId, senderId) {
  try {
    await prisma.notification.create({
      data: {
        userId: receiverId,
        type: 'message_request',
        message: 'Someone sent you a message request.',
        data: { conversationId, senderId },
        outbox: { create: {} },
      },
    });
  } catch (err) {
    log.error({ mod: 'chat' }, 'Could not create message request notification:', err);
  }
}


// Helper: ensure current user is participant in conversation
async function ensureParticipant(conversationId, userId) {
  const participant = await prisma.conversationParticipant.findFirst({
    where: {
      conversationId,
      userId,
      conversation: { status: 'accepted' },
    }
  });
  return !!participant;
}

// POST /chat/conversations
// { userId: "<other_user_id>" }
// Creates a message request (or returns an existing accepted/requested pair).
// chatWriteLimiter: per-USER write budget (API-07) — 240/min, shared with
// message sends, so conversation-creation loops cannot flood the table.
router.post('/conversations', authRequired, requireKycVerified, chatWriteLimiter, async (req, res) => {
  const meId = req.user.id;
  const { userId } = req.body;

  if (!userId) {
    return res.status(400).json({ error: 'userId is required' });
  }
  if (userId === meId) {
    return res.status(400).json({ error: 'Cannot start a conversation with yourself' });
  }

  // A block in either direction refuses the conversation entirely — including
  // returning an already-existing one, so a blocked pair cannot resume a
  // thread through this endpoint.
  try {
    if (await hasBlockBetween(prisma, meId, userId)) {
      return res.status(403).json({ error: 'Conversation not allowed due to block between users' });
    }
  } catch (err) {
    log.error({ mod: 'chat' }, 'Error checking block for conversation:', err);
    return res.status(500).json({ error: 'Server error' });
  }

  try {
    // ensure target exists
    const target = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!target) {
      return res.status(404).json({ error: 'User not found' });
    }

    // A canonical pair key makes 1:1 conversation creation race-safe.
    // The unique database index is the final arbiter when both participants
    // create the same conversation at the same time.
    const pairKey = canonicalConversationPair(meId, userId);
    if (!pairKey) return res.status(400).json({ error: 'Invalid conversation participants' });

    const selectConversation = {
      id: true, status: true, requestedById: true, createdAt: true, updatedAt: true,
      participants: {
        select: {
          id: true, userId: true,
          user: { select: { id: true, displayName: true } },
        },
      },
    };
    const existing = await prisma.conversation.findUnique({
      where: { pairKey },
      select: selectConversation,
    });
    if (existing?.status === 'accepted') return res.json(existing);
    if (existing?.status === 'pending') {
      if (existing.requestedById === meId) return res.json(existing);
      return res.status(409).json({ error: 'This person has already sent you a message request' });
    }

    if (existing?.status === 'rejected') {
      const reopened = await prisma.conversation.update({
        where: { id: existing.id },
        data: { status: 'pending', requestedById: meId },
        select: selectConversation,
      });
      await notifyMessageRequest(userId, reopened.id, meId);
      return res.json(reopened);
    }

    try {
      const conversation = await prisma.conversation.create({
        data: {
          pairKey,
          status: 'pending',
          requestedById: meId,
          participants: {
            create: [
              { userId: meId },
              { userId }
            ]
          }
        },
        select: selectConversation,
      });
      await notifyMessageRequest(userId, conversation.id, meId);
      return res.json(conversation);
    } catch (createErr) {
      // Concurrent creator won the unique pairKey race. Return that canonical
      // row rather than surfacing a 500 or creating a second thread.
      if (createErr && createErr.code === 'P2002') {
        const winner = await prisma.conversation.findUnique({
          where: { pairKey },
          select: selectConversation,
        });
        if (winner) return res.json(winner);
      }
      throw createErr;
    }
  } catch (err) {
    log.error({ mod: 'chat' }, 'Error creating conversation:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /chat/conversations
// List accepted conversations only. New contacts are kept in message requests.
// API-02: paginated (default 50, cap 100) — previously unbounded.
router.get('/conversations', authRequired, async (req, res) => {
  const meId = req.user.id;

  const page = parsePagination(req.query, { defaultLimit: 50 });
  if (!page.ok) return res.status(400).json({ error: page.error });

  try {
    const conversations = await prisma.conversation.findMany({
      where: {
        status: 'accepted',
        participants: {
          some: { userId: meId }
        }
      },
      orderBy: { updatedAt: 'desc' },
      take: page.limit,
      skip: page.offset,
      select: {
        id: true, updatedAt: true,
        participants: {
          select: {
            userId: true,
            user: { select: { id: true, displayName: true } },
          },
        },
        messages: {
          take: 1,
          orderBy: { createdAt: 'desc' },
          select: {
            id: true, senderId: true, type: true, ciphertext: true,
            mediaUrl: true, mediaMimeType: true, mediaSizeBytes: true,
            createdAt: true, status: true,
          },
        },
      },
    });

    const result = conversations.map(c => {
      const other = c.participants
        .map(p => p.user)
        .find(u => u.id !== meId);

      return {
        id: c.id,
        otherUser: other || null,
        lastMessage: c.messages[0] || null,
        updatedAt: c.updatedAt
      };
    });

    res.json(result);
  } catch (err) {
    log.error({ mod: 'chat' }, 'Error listing conversations:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /chat/requests — incoming message requests that still need a decision.
router.get('/requests', authRequired, async (req, res) => {
  const page = parsePagination(req.query, { defaultLimit: 50 });
  if (!page.ok) return res.status(400).json({ error: page.error });
  try {
    const rows = await prisma.conversation.findMany({
      where: {
        status: 'pending',
        requestedById: { not: req.user.id },
        participants: { some: { userId: req.user.id } },
      },
      orderBy: { createdAt: 'desc' },
      take: page.limit,
      skip: page.offset,
      select: {
        id: true, status: true, createdAt: true,
        participants: {
          select: { user: { select: { id: true, displayName: true, username: true, avatarPath: true } } },
        },
      },
    });
    return res.json(rows.map((row) => ({
      ...row,
      otherUser: row.participants.map((p) => p.user).find((u) => u.id !== req.user.id) || null,
    })));
  } catch (err) {
    log.error({ mod: 'chat', reqId: req.id }, 'Error listing message requests:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// POST /chat/requests/:id/accept | /reject
async function decideMessageRequest(req, res, decision) {
  const meId = req.user.id;
  try {
    const current = await prisma.conversation.findFirst({
      where: {
        id: req.params.id,
        status: 'pending',
        requestedById: { not: meId },
        participants: { some: { userId: meId } },
      },
      select: { id: true, requestedById: true },
    });
    if (!current) return res.status(404).json({ error: 'Message request not found' });
    const changed = await prisma.conversation.updateMany({
      where: { id: current.id, status: 'pending', requestedById: current.requestedById },
      data: { status: decision },
    });
    if (changed.count !== 1) return res.status(409).json({ error: 'Message request was already handled' });
    return res.json({ success: true, conversationId: current.id, status: decision });
  } catch (err) {
    log.error({ mod: 'chat', reqId: req.id }, `Error ${decision}ing message request:`, err);
    return res.status(500).json({ error: 'Server error' });
  }
}
router.post('/requests/:id/accept', authRequired, requireKycVerified, chatWriteLimiter, (req, res) => decideMessageRequest(req, res, 'accepted'));
router.post('/requests/:id/reject', authRequired, requireKycVerified, chatWriteLimiter, (req, res) => decideMessageRequest(req, res, 'rejected'));

// GET /chat/conversations/:id/mute — only a conversation participant can inspect their own mute.
router.get('/conversations/:id/mute', authRequired, async (req, res) => {
  try {
    if (!await ensureParticipant(req.params.id, req.user.id)) {
      return res.status(404).json({ error: 'Conversation not found' });
    }
    const mute = await prisma.conversationMute.findUnique({
      where: { conversationId_userId: { conversationId: req.params.id, userId: req.user.id } },
      select: { mutedUntil: true, createdAt: true },
    });
    return res.json({ muted: Boolean(mute && (!mute.mutedUntil || mute.mutedUntil > new Date())), mutedUntil: mute?.mutedUntil || null });
  } catch (err) {
    log.error({ mod: 'chat', reqId: req.id }, 'Error reading conversation mute:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// POST /chat/conversations/:id/mute { mutedUntil?: ISO-8601 }
// Omit mutedUntil for an indefinite mute.
router.post('/conversations/:id/mute', authRequired, chatWriteLimiter, async (req, res) => {
  const rawUntil = req.body?.mutedUntil;
  let mutedUntil = null;
  if (rawUntil !== undefined && rawUntil !== null) {
    if (typeof rawUntil !== 'string' || !Number.isFinite(Date.parse(rawUntil))) {
      return res.status(400).json({ error: 'mutedUntil must be a valid ISO-8601 date or null' });
    }
    mutedUntil = new Date(rawUntil);
    if (mutedUntil <= new Date()) {
      return res.status(400).json({ error: 'mutedUntil must be in the future' });
    }
  }
  try {
    if (!await ensureParticipant(req.params.id, req.user.id)) {
      return res.status(404).json({ error: 'Conversation not found' });
    }
    const mute = await prisma.conversationMute.upsert({
      where: { conversationId_userId: { conversationId: req.params.id, userId: req.user.id } },
      update: { mutedUntil },
      create: { conversationId: req.params.id, userId: req.user.id, mutedUntil },
      select: { conversationId: true, mutedUntil: true, createdAt: true },
    });
    return res.status(200).json({ muted: true, ...mute });
  } catch (err) {
    log.error({ mod: 'chat', reqId: req.id }, 'Error muting conversation:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /chat/conversations/:id/mute
router.delete('/conversations/:id/mute', authRequired, chatWriteLimiter, async (req, res) => {
  try {
    if (!await ensureParticipant(req.params.id, req.user.id)) {
      return res.status(404).json({ error: 'Conversation not found' });
    }
    await prisma.conversationMute.deleteMany({
      where: { conversationId: req.params.id, userId: req.user.id },
    });
    return res.json({ success: true, muted: false });
  } catch (err) {
    log.error({ mod: 'chat', reqId: req.id }, 'Error unmuting conversation:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// GET /chat/conversations/:id/messages?limit=&offset=&cursor=
// Cursor format: "createdAt|id" (ISO timestamp + message UUID) for keyset pagination.
// When cursor is provided, offset is ignored. Returns messages OLDER than cursor (for infinite scroll up).
router.get('/conversations/:id/messages', authRequired, async (req, res) => {
  const meId = req.user.id;
  const conversationId = req.params.id;
  const { cursor } = req.query;

  const page = parsePagination(req.query, { defaultLimit: 50 });
  if (!page.ok) return res.status(400).json({ error: page.error });

  try {
    const isParticipant = await ensureParticipant(conversationId, meId);
    if (!isParticipant) {
      return res.status(403).json({ error: 'Not a participant in this conversation' });
    }

    let where = { conversationId };
    let orderBy = { createdAt: 'asc' };

    if (cursor === 'latest') {
      // Initial infinite-scroll page: fetch the newest messages, then expose
      // an ordinary keyset cursor for loading progressively older messages.
      orderBy = [{ createdAt: 'desc' }, { id: 'desc' }];
    } else if (cursor && typeof cursor === 'string') {
      // Cursor pagination: keyset on (createdAt, id) for stable ordering
      const [cursorTime, cursorId] = cursor.split('|');
      if (cursorTime && cursorId) {
        where = {
          conversationId,
          OR: [
            { createdAt: { lt: new Date(cursorTime) } },
            { createdAt: new Date(cursorTime), id: { lt: cursorId } }
          ]
        };
        // For cursor pagination, we want OLDER messages (scrolling up), so DESC then reverse
        orderBy = [{ createdAt: 'desc' }, { id: 'desc' }];
      }
    }

    const messages = await prisma.message.findMany({
      where,
      orderBy,
      take: page.limit,
      skip: cursor ? 0 : page.offset, // offset ignored when cursor provided
      include: {
        sender: {
          select: { id: true, displayName: true }
        }
      }
    });

    // For cursor pagination, results are in DESC order; reverse to ascending for client
    const resultMessages = cursor ? messages.reverse() : messages;

    // Provide next cursor for older messages (if more results exist)
    let nextCursor = null;
    if (cursor && messages.length === page.limit) {
      const oldest = resultMessages[0]; // first item after normalizing to ASC
      nextCursor = `${oldest.createdAt.toISOString()}|${oldest.id}`;
    }

    // Backward compatibility: when no cursor, return array directly (existing behavior)
    // When cursor provided, return { messages, nextCursor } for keyset pagination
    if (cursor) {
      res.json({ messages: resultMessages, nextCursor });
    } else {
      res.json(resultMessages);
    }
  } catch (err) {
    log.error({ mod: 'chat' }, 'Error listing messages:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /chat/conversations/:id/messages/submissions/:clientRequestId
// A sender-scoped lookup lets a durable mobile outbox clear a request whose
// POST committed but whose response was lost.
router.get('/conversations/:id/messages/submissions/:clientRequestId', authRequired, async (req, res) => {
  const meId = req.user.id;
  const { id: conversationId, clientRequestId } = req.params;
  if (!isValidChatMessageRequestId(clientRequestId)) {
    return res.status(400).json({ error: 'clientRequestId must be a valid UUID v4' });
  }
  try {
    const isParticipant = await ensureParticipant(conversationId, meId);
    if (!isParticipant) {
      return res.status(403).json({ error: 'Not a participant in this conversation' });
    }
    const message = await prisma.message.findUnique({
      where: {
        senderId_clientRequestId: {
          senderId: meId,
          clientRequestId,
        },
      },
      select: { id: true, conversationId: true },
    });
    const committed = message?.conversationId === conversationId;
    return res.json({ committed, messageId: committed ? message.id : null });
  } catch (err) {
    log.error({ mod: 'chat', reqId: req.id }, 'Error reconciling chat submission:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// POST /chat/conversations/:id/messages
// { type?, ciphertext, mediaUrl?, mediaMimeType?, mediaSizeBytes? }
// chatWriteLimiter: shares the per-USER 240/min budget with conversation
// creation (API-07).
router.post('/conversations/:id/messages', authRequired, chatWriteLimiter, async (req, res) => {
  const meId = req.user.id;
  const conversationId = req.params.id;
  const {
    type = 'text',
    ciphertext,
    mediaUrl,
    mediaMimeType,
    mediaSizeBytes,
    clientRequestId,
  } = req.body;
  let requestHash = null;

  if (clientRequestId !== undefined && !isValidChatMessageRequestId(clientRequestId)) {
    return res.status(400).json({ error: 'clientRequestId must be a valid UUID v4' });
  }
  if (!ciphertext || ciphertext.trim().length === 0) {
    return res.status(400).json({ error: 'ciphertext is required' });
  }
  if (!MESSAGE_TYPES.includes(type)) {
    return res.status(400).json({ error: `Invalid type (allowed: ${MESSAGE_TYPES.join(', ')})` });
  }
  const mimeError = matchesIfPresent(mediaMimeType, LIMITS.mediaMimeType, 'mediaMimeType');
  if (mimeError) return res.status(400).json({ error: mimeError });
  const sizeError = intInRange(mediaSizeBytes, { min: 0, max: LIMITS.mediaSizeMax, name: 'mediaSizeBytes' });
  if (sizeError) return res.status(400).json({ error: sizeError });
  if (Buffer.byteLength(ciphertext, 'utf8') > MAX_CIPHERTEXT_BYTES) {
    return res.status(400).json({ error: `ciphertext must be at most ${MAX_CIPHERTEXT_BYTES} bytes` });
  }
  if (
    mediaUrl !== undefined && mediaUrl !== null && mediaUrl !== '' &&
    !MEDIA_URL_PATTERN.test(String(mediaUrl))
  ) {
    return res.status(400).json({ error: 'mediaUrl must be a /files/<name> path' });
  }

  try {
    // mediaUrl must reference an upload the SENDER owns: a message may never
    // point at someone else's file (that would pull a foreign private file
    // into this conversation's authorization set — Phase 1 closure, README §7.12.4).
    if (mediaUrl) {
      const mediaUpload = await prisma.upload.findUnique({
        where: { storageName: String(mediaUrl).slice(7) }
      });
      if (!mediaUpload || mediaUpload.ownerId !== meId) {
        return res.status(400).json({
          error: 'mediaUrl must reference an upload you own (POST /storage/upload?visibility=private)'
        });
      }
    }

    const participants = await prisma.conversationParticipant.findMany({
      where: { conversationId },
      select: { userId: true }
    });

    if (!participants.some((p) => p.userId === meId)) {
      return res.status(403).json({ error: 'Not a participant in this conversation' });
    }

    // Block check against every other participant — single query instead of N+1 loop.
    const otherIds = participants.map((p) => p.userId).filter((id) => id !== meId);
    if (otherIds.length > 0) {
      const block = await prisma.block.findFirst({
        where: {
          OR: [
            { blockerId: meId, blockedId: { in: otherIds } },
            { blockerId: { in: otherIds }, blockedId: meId }
          ]
        }
      });
      if (block) {
        return res.status(403).json({ error: 'Message not allowed due to block between users' });
      }
    }

    if (clientRequestId) {
      requestHash = chatMessageRequestHash({
        conversationId, type, ciphertext, mediaUrl, mediaMimeType, mediaSizeBytes,
      });
      const existing = await prisma.message.findUnique({
        where: { senderId_clientRequestId: { senderId: meId, clientRequestId } },
      });
      if (existing) {
        if (existing.clientRequestHash !== requestHash) {
          return res.status(409).json({ error: 'clientRequestId was already used with a different message payload' });
        }
        return res.json(existing);
      }
    }

    // 1)+2) The message and the conversation's updatedAt are ONE atomic
    // unit (DB-01): a crash between them used to leave a stored message on
    // a conversation that looked stale, and a retry could double-post.
    const [message] = await prisma.$transaction([
      prisma.message.create({
        data: {
          conversationId,
          senderId: meId,
          type,
          ciphertext,
          mediaUrl: mediaUrl || null,
          mediaMimeType: mediaMimeType || null,
          mediaSizeBytes: mediaSizeBytes || null,
          clientRequestId: clientRequestId || null,
          clientRequestHash: requestHash,
        }
      }),
      prisma.conversation.update({
        where: { id: conversationId },
        data: { updatedAt: new Date() }
      })
    ]);

    // 3) Notify the sender's other signed-in devices immediately. The
    // recipient notification pipeline below remains the durable source for
    // inbox badges and offline push; this event keeps multi-device chat live.
    const { publishUserEvent } = require('../../lib/redis');
    void Promise.resolve(publishUserEvent(meId, {
      type: 'message_created',
      conversationId,
      messageId: message.id,
      senderId: meId,
      ts: message.createdAt ? new Date(message.createdAt).getTime() : Date.now(),
    })).catch(err => log.warn({ mod: 'chat', reqId: req.id }, 'sender realtime event failed', err && err.name));

    // 4) Fire the recipient notification system (WS + offline push) —
    // post-commit side effect, isolated from the response: a push failure
    // never fails a stored message.
    notifyRecipients(otherIds, message)
      .catch(err => log.error({ mod: 'chat', reqId: req.id }, 'notify error', err));

    // 5) Respond immediately
    res.json(message);

  } catch (err) {
    // Concurrent retries may race on the sender-scoped unique request key.
    // Reconcile the winner without firing duplicate notifications.
    if (clientRequestId && err?.code === 'P2002') {
      try {
        const winner = await prisma.message.findUnique({
          where: { senderId_clientRequestId: { senderId: meId, clientRequestId } },
        });
        if (winner) {
          if (winner.clientRequestHash !== requestHash) {
            return res.status(409).json({ error: 'clientRequestId was already used with a different message payload' });
          }
          return res.json(winner);
        }
      } catch (lookupErr) {
        log.error({ mod: 'chat', reqId: req.id }, 'Could not reconcile concurrent message retry:', lookupErr);
      }
    }
    log.error({ mod: 'chat', reqId: req.id }, 'Error sending message:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;

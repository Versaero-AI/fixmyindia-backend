// src/modules/chat/chat.routes.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired, requireKycVerified } = require('../../middleware/auth');
const { notifyRecipients } = require('./notify'); // adjust path if needed


// Helper: ensure current user is participant in conversation
async function ensureParticipant(conversationId, userId) {
  const participant = await prisma.conversationParticipant.findFirst({
    where: {
      conversationId,
      userId
    }
  });
  return !!participant;
}

// POST /chat/conversations
// { userId: "<other_user_id>" }
// Creates (or returns existing) 1-1 conversation between me and other user
router.post('/conversations', authRequired, requireKycVerified, async (req, res) => {
  const meId = req.user.id;
  const { userId } = req.body;

  if (!userId) {
    return res.status(400).json({ error: 'userId is required' });
  }
  if (userId === meId) {
    return res.status(400).json({ error: 'Cannot start a conversation with yourself' });
  }

  try {
    // ensure target exists
    const target = await prisma.user.findUnique({ where: { id: userId } });
    if (!target) {
      return res.status(404).json({ error: 'User not found' });
    }

    // find existing 1-1 conversation (both participants present)
    const existing = await prisma.conversation.findFirst({
      where: {
        participants: {
          some: { userId: meId }
        },
        AND: {
          participants: {
            some: { userId: userId }
          }
        }
      },
      include: {
        participants: {
          include: {
            user: {
              select: { id: true, displayName: true }
            }
          }
        }
      }
    });

    if (existing) {
      return res.json(existing);
    }

    // Create new conversation with both participants
    const conversation = await prisma.conversation.create({
      data: {
        participants: {
          create: [
            { userId: meId },
            { userId: userId }
          ]
        }
      },
      include: {
        participants: {
          include: {
            user: {
              select: { id: true, displayName: true }
            }
          }
        }
      }
    });

    res.json(conversation);
  } catch (err) {
    console.error('Error creating conversation:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /chat/conversations
// List my conversations (other user + last message)
router.get('/conversations', authRequired, async (req, res) => {
  const meId = req.user.id;

  try {
    const conversations = await prisma.conversation.findMany({
      where: {
        participants: {
          some: { userId: meId }
        }
      },
      orderBy: { updatedAt: 'desc' },
      include: {
        participants: {
          include: {
            user: {
              select: { id: true, displayName: true }
            }
          }
        },
        messages: {
          take: 1,
          orderBy: { createdAt: 'desc' }
        }
      }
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
    console.error('Error listing conversations:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /chat/conversations/:id/messages?limit=&offset=
router.get('/conversations/:id/messages', authRequired, async (req, res) => {
  const meId = req.user.id;
  const conversationId = req.params.id;
  const limit = Number(req.query.limit || 50);
  const offset = Number(req.query.offset || 0);

  try {
    const isParticipant = await ensureParticipant(conversationId, meId);
    if (!isParticipant) {
      return res.status(403).json({ error: 'Not a participant in this conversation' });
    }

    const messages = await prisma.message.findMany({
      where: { conversationId },
      orderBy: { createdAt: 'asc' },
      take: limit,
      skip: offset,
      include: {
        sender: {
          select: { id: true, displayName: true }
        }
      }
    });

    // ciphertext + media fields are returned as-is
    res.json(messages);
  } catch (err) {
    console.error('Error listing messages:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /chat/conversations/:id/messages
// { type?, ciphertext, mediaUrl?, mediaMimeType?, mediaSizeBytes? }
router.post('/conversations/:id/messages', authRequired, async (req, res) => {
  const meId = req.user.id;
  const conversationId = req.params.id;
  const {
    type = 'text',
    ciphertext,
    mediaUrl,
    mediaMimeType,
    mediaSizeBytes
  } = req.body;

  if (!ciphertext || ciphertext.trim().length === 0) {
    return res.status(400).json({ error: 'ciphertext is required' });
  }

  try {
    const isParticipant = await ensureParticipant(conversationId, meId);
    if (!isParticipant) {
      return res.status(403).json({ error: 'Not a participant in this conversation' });
    }

    // 1) Create message
    const message = await prisma.message.create({
      data: {
        conversationId,
        senderId: meId,
        type,
        ciphertext,
        mediaUrl: mediaUrl || null,
        mediaMimeType: mediaMimeType || null,
        mediaSizeBytes: mediaSizeBytes || null
      }
    });

    // 2) Update conversation timestamp
    await prisma.conversation.update({
      where: { id: conversationId },
      data: { updatedAt: new Date() }
    });

    // 3) Fetch participants (to notify recipients)
    const participants = await prisma.conversationParticipant.findMany({
      where: { conversationId },
      select: { userId: true }
    });

    const recipients = participants
      .map(p => p.userId)
      .filter(id => id !== meId);

    // 4) Fire the notification system (WS + MQTT)
    notifyRecipients(recipients, message)
      .catch(err => console.error('notify error', err));

    // 5) Respond immediately
    res.json(message);

  } catch (err) {
    console.error('Error sending message:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;

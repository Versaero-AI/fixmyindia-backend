// src/modules/support/support.routes.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired, requireAnyRole } = require('../../middleware/auth');
const { parsePagination } = require('../../lib/pagination');

// Helpers
const staffRoles = ['support', 'moderator', 'admin'];

function staffOnly(req, res, next) {
    if (!req.user || !staffRoles.includes(req.user.role)) {
        return res.status(403).json({ error: 'Support staff only' });
    }
    next();
}

// ========== USER SIDE ==========

// POST /support/tickets
// { subject, category?, message }
router.post('/tickets', authRequired, async (req, res) => {
    const userId = req.user.id;
    const { subject, category, message } = req.body;

    if (!subject || subject.trim().length < 5) {
        return res.status(400).json({ error: 'Subject too short' });
    }

    try {
        const ticket = await prisma.supportTicket.create({
            data: {
                userId,
                subject,
                category: category || null,
                status: 'open',
                priority: 'normal',
                messages: message
                    ? {
                        create: {
                            senderId: userId,
                            text: message,
                            internal: false
                        }
                    }
                    : undefined
            },
            include: {
                messages: true
            }
        });

        // (Optional) Notify staff: you can later assign to a default support user

        res.json(ticket);
    } catch (err) {
        console.error('Error creating ticket:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

// GET /support/tickets  (current user's tickets)
router.get('/tickets', authRequired, async (req, res) => {
    const userId = req.user.id;
    // Internal staff notes are only ever visible to support/moderator/admin —
    // the list endpoint previously returned them to the ticket owner too
    // (the detail endpoint already filtered; this closes the list leak).
    const isStaff = staffRoles.includes(req.user.role);

    try {
        const tickets = await prisma.supportTicket.findMany({
            where: { userId },
            orderBy: { createdAt: 'desc' },
            include: {
                messages: {
                    ...(isStaff ? {} : { where: { internal: false } }),
                    orderBy: { createdAt: 'asc' }
                }
            }
        });

        res.json(tickets);
    } catch (err) {
        console.error('Error listing user tickets:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

// GET /support/tickets/:id  (user can see own, staff can see all)
router.get('/tickets/:id', authRequired, async (req, res) => {
    const ticketId = req.params.id;
    const userId = req.user.id;
    const isStaff = staffRoles.includes(req.user.role);

    try {
    const ticket = await prisma.supportTicket.findUnique({
        where: { id: ticketId },
        include: {
            user: {
                select: { id: true, displayName: true, username: true, phone: true }
            },
            assignedTo: {
                select: { id: true, displayName: true, username: true }
            },
            messages: {
                orderBy: { createdAt: 'asc' },
                include: {
                    sender: {
                        select: { id: true, displayName: true, username: true, role: true }
                    }
                }
            }
        }
    });

    if (!ticket) {
        return res.status(404).json({ error: 'Ticket not found' });
    }

    // If user is not staff and not the owner, block
    if (!isStaff && ticket.userId !== userId) {
        return res.status(403).json({ error: 'Forbidden' });
    }

    // Hide internal messages from normal user
    if (!isStaff) {
        ticket.messages = ticket.messages.filter(m => !m.internal);
    }

    res.json(ticket);
} catch (err) {
    console.error('Error fetching ticket:', err);
    res.status(500).json({ error: 'Server error' });
}
});

// POST /support/tickets/:id/messages
// { text }
router.post('/tickets/:id/messages', authRequired, async (req, res) => {
    const ticketId = req.params.id;
    const userId = req.user.id;
    const { text } = req.body;

    if (!text || text.trim().length < 2) {
        return res.status(400).json({ error: 'Message too short' });
    }

    const isStaff = staffRoles.includes(req.user.role);

    try {
        const ticket = await prisma.supportTicket.findUnique({
            where: { id: ticketId },
            select: { id: true, userId: true, assignedToId: true, status: true }
        });

        if (!ticket) {
            return res.status(404).json({ error: 'Ticket not found' });
        }

        // Only owner or staff can reply
        if (!isStaff && ticket.userId !== userId) {
            return res.status(403).json({ error: 'Forbidden' });
        }

        const msg = await prisma.supportMessage.create({
            data: {
                ticketId,
                senderId: userId,
                text,
                internal: false // user/staff normal conversation
            }
        });

        // Notify the other side
        // If sender is user -> notify assignedTo or any staff
        // If sender is staff -> notify user
        if (isStaff) {
            await prisma.notification.create({
                data: {
                    userId: ticket.userId,
                    type: 'support',
                    message: 'Support replied to your ticket',
                    data: {
                        ticketId: ticket.id
                    }
                }
            });
        } else if (ticket.assignedToId) {
            await prisma.notification.create({
                data: {
                    userId: ticket.assignedToId,
                    type: 'support',
                    message: 'User replied to a ticket',
                    data: {
                        ticketId: ticket.id
                    }
                }
            });
        }

        res.json(msg);
    } catch (err) {
        console.error('Error sending ticket message:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

// ========== STAFF SIDE ==========

// GET /support/staff/tickets?status=&unassignedOnly=&limit=&offset=
router.get('/staff/tickets', authRequired, staffOnly, async (req, res) => {
    const { status, unassignedOnly = 'false' } = req.query;

    const page = parsePagination(req.query, { defaultLimit: 50 });
    if (!page.ok) return res.status(400).json({ error: page.error });

    const where = {};

    if (status) where.status = status;
    if (String(unassignedOnly).toLowerCase() === 'true') {
        where.assignedToId = null;
    }

    try {
        const tickets = await prisma.supportTicket.findMany({
            where,
            orderBy: { createdAt: 'asc' },
            take: page.limit,
            skip: page.offset,
            include: {
                user: {
                    select: { id: true, displayName: true, username: true, phone: true }
                },
                assignedTo: {
                    select: { id: true, displayName: true, username: true }
                }
            }
        });

        res.json(tickets);
    } catch (err) {
        console.error('Error listing staff tickets:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

// POST /support/tickets/:id/assign { assignedToId? }
// if no assignedToId -> assign to current staff user
router.post('/tickets/:id/assign', authRequired, staffOnly, async (req, res) => {
    const ticketId = req.params.id;
    const { assignedToId } = req.body;
    const staffId = req.user.id;

    try {
        const newAssigneeId = assignedToId || staffId;

        const ticket = await prisma.supportTicket.update({
            where: { id: ticketId },
            data: {
                assignedToId: newAssigneeId,
                status: 'in_progress'
            }
        });

        // Notify user that ticket is being handled
        await prisma.notification.create({
            data: {
                userId: ticket.userId,
                type: 'support',
                message: 'Your support ticket is being handled',
                data: {
                    ticketId: ticket.id
                }
            }
        });

        res.json(ticket);
    } catch (err) {
        console.error('Error assigning ticket:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

// POST /support/tickets/:id/status { status }
// status: open, in_progress, escalated, resolved, closed
router.post('/tickets/:id/status', authRequired, staffOnly, async (req, res) => {
    const ticketId = req.params.id;
    const { status } = req.body;

    const allowed = ['open', 'in_progress', 'escalated', 'resolved', 'closed'];
    if (!status || !allowed.includes(status)) {
        return res.status(400).json({ error: 'Invalid status' });
    }

    try {
        const ticket = await prisma.supportTicket.update({
            where: { id: ticketId },
            data: { status }
        });

        // Notify user on important changes
        if (['escalated', 'resolved', 'closed'].includes(status)) {
            await prisma.notification.create({
                data: {
                    userId: ticket.userId,
                    type: 'support',
                    message: `Your support ticket is now "${status}"`,
                    data: {
                        ticketId: ticket.id
                    }
                }
            });
        }

        res.json(ticket);
    } catch (err) {
        console.error('Error updating ticket status:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

// POST /support/tickets/:id/internal-note { text }
router.post('/tickets/:id/internal-note', authRequired, staffOnly, async (req, res) => {
    const ticketId = req.params.id;
    const staffId = req.user.id;
    const { text } = req.body;

    if (!text || text.trim().length < 2) {
        return res.status(400).json({ error: 'Note too short' });
    }

    try {
        const msg = await prisma.supportMessage.create({
            data: {
                ticketId,
                senderId: staffId,
                text,
                internal: true
            }
        });

        res.json(msg);
    } catch (err) {
        console.error('Error creating internal note:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

module.exports = router;

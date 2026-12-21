// src/modules/support/support.routes.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired, requireAnyRole } = require('../../middleware/auth');
const { parsePagination } = require('../../lib/pagination');
const { isRecordMissing, isNotFound } = require('../../lib/prismaErrors');
const { boundedText, LIMITS } = require('../../lib/validators');
const log = require('../../lib/logger');
const { createPrivilegedAudit } = require('../../lib/privilegedAudit');
const { publishUserEvent } = require('../../lib/redis');

// Send data-free invalidations only to the ticket owner, its assignee, and
// authorised support staff. Clients re-fetch through their normal permission
// checked endpoints; no ticket text or internal-note content crosses the bus.
async function publishTicketInvalidation(ticketId, action, { includeOwner = true, includeStaff = true } = {}) {
    try {
        const ticket = await prisma.supportTicket.findUnique({
            where: { id: ticketId },
            select: { userId: true, assignedToId: true }
        });
        if (!ticket) return;
        const recipients = new Set();
        if (includeOwner && ticket.userId) recipients.add(ticket.userId);
        if (ticket.assignedToId) recipients.add(ticket.assignedToId);
        if (includeStaff) {
            const staff = await prisma.user.findMany({
                where: { role: { in: staffRoles } },
                select: { id: true }
            });
            for (const member of staff) recipients.add(member.id);
        }
        await Promise.allSettled([...recipients].map(userId => publishUserEvent(userId, {
            type: 'domain_invalidation',
            domain: 'support',
            action,
            ticketId,
            ts: Date.now()
        })));
    } catch (err) {
        log.warn?.({ mod: 'support', ticketId }, 'ticket committed but realtime invalidation failed:', err);
    }
}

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
    // API-03 caps: subject 5..200, message 2..5000, category ≤40 chars.
    // category stays free-text (bounded) — its production value set cannot be
    // surveyed from this workspace, so an enum would reject real data.
    const subjectErr = boundedText(subject, {
        min: LIMITS.supportSubject.min,
        max: LIMITS.supportSubject.max,
        name: 'subject'
    });
    if (subjectErr) return res.status(400).json({ error: subjectErr });
    const categoryErr = boundedText(category, { max: LIMITS.supportCategory, name: 'category', required: false });
    if (categoryErr) return res.status(400).json({ error: categoryErr });
    const messageErr = boundedText(message, {
        min: LIMITS.supportText.min,
        max: LIMITS.supportText.max,
        name: 'message',
        required: false
    });
    if (messageErr) return res.status(400).json({ error: messageErr });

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
            select: {
                id: true, subject: true, category: true, status: true,
                priority: true, createdAt: true, updatedAt: true,
                messages: {
                    select: { id: true, senderId: true, text: true, internal: true, createdAt: true }
                }
            }
        });

        await publishTicketInvalidation(ticket.id, 'ticket_created', { includeOwner: false });
        res.json(ticket);
    } catch (err) {
        log.error({ mod: 'support' }, 'Error creating ticket:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

// GET /support/tickets  (current user's tickets)
// API-02: paginated (default 20, cap 100) — the list embeds every message
// of every ticket, so an unbounded read was the heaviest of the ten.
router.get('/tickets', authRequired, async (req, res) => {
    const userId = req.user.id;
    // Internal staff notes are only ever visible to support/moderator/admin —
    // the list endpoint previously returned them to the ticket owner too
    // (the detail endpoint already filtered; this closes the list leak).
    const isStaff = staffRoles.includes(req.user.role);

    const page = parsePagination(req.query, { defaultLimit: 20 });
    if (!page.ok) {
        return res.status(400).json({ error: page.error });
    }

    try {
        const tickets = await prisma.supportTicket.findMany({
            where: { userId },
            orderBy: { createdAt: 'desc' },
            take: page.limit,
            skip: page.offset,
            select: {
                id: true, userId: true, assignedToId: true, subject: true,
                category: true, status: true, priority: true,
                createdAt: true, updatedAt: true,
                messages: {
                    ...(isStaff ? {} : { where: { internal: false } }),
                    orderBy: { createdAt: 'asc' },
                    select: { id: true, ticketId: true, senderId: true, text: true, internal: true, createdAt: true },
                },
            }
        });

        res.json(tickets);
    } catch (err) {
        log.error({ mod: 'support' }, 'Error listing user tickets:', err);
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
        select: {
            id: true, userId: true, assignedToId: true, subject: true,
            category: true, status: true, priority: true,
            createdAt: true, updatedAt: true,
            user: { select: { id: true, displayName: true, username: true } },
            assignedTo: { select: { id: true, displayName: true, username: true } },
            messages: {
                orderBy: { createdAt: 'asc' },
                ...(isStaff ? {} : { where: { internal: false } }),
                select: {
                    id: true, ticketId: true, senderId: true, text: true,
                    internal: true, createdAt: true,
                    sender: { select: { id: true, displayName: true, username: true, role: true } },
                },
            },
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
    log.error({ mod: 'support' }, 'Error fetching ticket:', err);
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
    // API-03 cap: replies are stored verbatim and shown to staff.
    const textErr = boundedText(text, { min: 2, max: LIMITS.supportText.max, name: 'text' });
    if (textErr) return res.status(400).json({ error: textErr });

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

        // Message + cross-side notification are ONE atomic unit (DB-01): a
        // half-written exchange (message without its notification, or the
        // reverse) can no longer exist, and a retry after a failure creates
        // both or neither — never a duplicate.
        const ops = [prisma.supportMessage.create({
            data: {
                ticketId,
                senderId: userId,
                text,
                internal: false // user/staff normal conversation
            }
        })];

        // Notify the other side
        // If sender is user -> notify assignedTo or any staff
        // If sender is staff -> notify user
        if (isStaff) {
            ops.push(prisma.notification.create({
                data: {
                    userId: ticket.userId,
                    type: 'support',
                    message: 'Support replied to your ticket',
                    data: { ticketId: ticket.id },
                    outbox: { create: {} },
                }
            }));
            ops.push(createPrivilegedAudit(prisma, req, {
                sourceModule: 'support',
                targetType: 'support_ticket',
                targetId: ticket.id,
                action: 'support_ticket_staff_reply',
                reason: 'Staff sent a public reply through the support ticket',
                before: { internal: false },
                after: { internal: false },
            }));
        } else if (ticket.assignedToId) {
            ops.push(prisma.notification.create({
                data: {
                    userId: ticket.assignedToId,
                    type: 'support',
                    message: 'User replied to a ticket',
                    data: { ticketId: ticket.id },
                    outbox: { create: {} },
                }
            }));
        }

        const [msg] = await prisma.$transaction(ops);
        await publishTicketInvalidation(ticketId, 'ticket_message');

        res.json(msg);
    } catch (err) {
        // A ticket id that does not exist (FK on supportMessage) is a 404.
        if (isNotFound(err)) {
            return res.status(404).json({ error: 'Ticket not found' });
        }
        log.error({ mod: 'support', reqId: req.id }, 'Error sending ticket message:', err);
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
            select: {
                id: true, userId: true, assignedToId: true, subject: true,
                category: true, status: true, priority: true,
                createdAt: true, updatedAt: true,
                user: { select: { id: true, displayName: true, username: true } },
                assignedTo: { select: { id: true, displayName: true, username: true } },
            }
        });

        res.json(tickets);
    } catch (err) {
        log.error({ mod: 'support' }, 'Error listing staff tickets:', err);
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

        // Pre-check (also supplies the notification recipient) so an unknown
        // ticket id is a clean 404 instead of a P2025 from the update.
        const existing = await prisma.supportTicket.findUnique({
            where: { id: ticketId },
            select: { userId: true, assignedToId: true, status: true }
        });
        if (!existing) {
            return res.status(404).json({ error: 'Ticket not found' });
        }

        // Repeating the same assignment is a no-op. Competing assignments
        // must claim the exact state observed above before emitting notices.
        if (existing.assignedToId === newAssigneeId && existing.status === 'in_progress') {
            return res.json({ id: ticketId, status: existing.status, assignedToId: existing.assignedToId });
        }
        const outcome = await prisma.$transaction(async (tx) => {
            const claimed = await tx.supportTicket.updateMany({
                where: { id: ticketId, assignedToId: existing.assignedToId, status: existing.status },
                data: { assignedToId: newAssigneeId, status: 'in_progress' },
            });
            if (claimed.count !== 1) return { conflict: true };
            await tx.notification.create({
                data: {
                    userId: existing.userId,
                    type: 'support',
                    message: 'Your support ticket is being handled',
                    data: { ticketId },
                    outbox: { create: {} },
                },
            });
            await createPrivilegedAudit(tx, req, {
                sourceModule: 'support',
                targetType: 'support_ticket',
                targetId: ticketId,
                action: 'support_ticket_assignment',
                reason: 'Staff assigned the support ticket',
                before: { assignedToId: existing.assignedToId, status: existing.status },
                after: { assignedToId: newAssigneeId, status: 'in_progress' },
            });
            return { ticket: await tx.supportTicket.findUnique({
                where: { id: ticketId },
                select: { id: true, status: true, assignedToId: true, updatedAt: true },
            }) };
        });
        if (outcome.conflict) return res.status(409).json({ error: 'Ticket changed; refresh and retry assignment' });
        await publishTicketInvalidation(ticketId, 'ticket_assigned');
        res.json(outcome.ticket);
    } catch (err) {
        // Concurrent delete between check and update → 404 (API-05).
        if (isRecordMissing(err)) {
            return res.status(404).json({ error: 'Ticket not found' });
        }
        log.error({ mod: 'support', reqId: req.id }, 'Error assigning ticket:', err);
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
        // Pre-check supplies the notification recipient and turns an unknown
        // ticket id into a clean 404 (API-05).
        const existing = await prisma.supportTicket.findUnique({
            where: { id: ticketId },
            select: { userId: true, status: true, assignedToId: true }
        });
        if (!existing) {
            return res.status(404).json({ error: 'Ticket not found' });
        }
        if (existing.status === status) {
            return res.json({ id: ticketId, status, assignedToId: existing.assignedToId });
        }

        // Compare-and-set the previously observed status inside the same
        // transaction as notification and audit. A stale concurrent request
        // cannot overwrite a newer transition or emit a false notification.
        const outcome = await prisma.$transaction(async (tx) => {
            const claimed = await tx.supportTicket.updateMany({
                where: { id: ticketId, status: existing.status },
                data: { status },
            });
            if (claimed.count !== 1) return { conflict: true };
            if (['escalated', 'resolved', 'closed'].includes(status)) {
                await tx.notification.create({
                    data: {
                        userId: existing.userId,
                        type: 'support',
                        message: `Your support ticket is now "${status}"`,
                        data: { ticketId },
                        outbox: { create: {} },
                    },
                });
            }
            await createPrivilegedAudit(tx, req, {
                sourceModule: 'support',
                targetType: 'support_ticket',
                targetId: ticketId,
                action: 'support_ticket_status_change',
                reason: `Staff changed ticket status from ${existing.status} to ${status}`,
                before: { status: existing.status },
                after: { status },
            });
            return { ticket: await tx.supportTicket.findUnique({
                where: { id: ticketId },
                select: { id: true, status: true, assignedToId: true, updatedAt: true },
            }) };
        });
        if (outcome.conflict) return res.status(409).json({ error: 'Ticket status changed; refresh and retry' });
        await publishTicketInvalidation(ticketId, 'ticket_status_changed');
        res.json(outcome.ticket);
    } catch (err) {
        if (isRecordMissing(err)) {
            return res.status(404).json({ error: 'Ticket not found' });
        }
        log.error({ mod: 'support', reqId: req.id }, 'Error updating ticket status:', err);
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
    // API-03 cap (same 5000 bound as public replies).
    const noteErr = boundedText(text, { min: 2, max: LIMITS.supportText.max, name: 'text' });
    if (noteErr) return res.status(400).json({ error: noteErr });

    try {
        const msg = await prisma.$transaction(async (tx) => {
            const created = await tx.supportMessage.create({
                data: {
                    ticketId,
                    senderId: staffId,
                    text,
                    internal: true
                }
            });
            await createPrivilegedAudit(tx, req, {
                sourceModule: 'support',
                targetType: 'support_ticket',
                targetId: ticketId,
                action: 'support_ticket_internal_note',
                reason: 'Staff added an internal support note',
                before: { internalNoteAdded: false },
                after: { internalNoteAdded: true },
            });
            return created;
        });

        await publishTicketInvalidation(ticketId, 'internal_note_added', { includeOwner: false });
        res.json(msg);
    } catch (err) {
        // A note on a ticket that does not exist (FK violation) is a 404.
        if (isNotFound(err)) {
            return res.status(404).json({ error: 'Ticket not found' });
        }
        log.error({ mod: 'support', reqId: req.id }, 'Error creating internal note:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

module.exports = router;

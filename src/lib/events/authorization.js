// src/lib/events/authorization.js
// Server-side authorization for realtime channel subscriptions.
//
// Every decision is made from authoritative database records — never from
// anything the client claims. The client only ever supplies a scope string;
// the user id and role come from the verified JWT + a fresh DB read.
//
// Channel rules (adapted to the actual schema — see docs/events.md):
//   user:<id>          owner only
//   district:<name>    any authenticated user, but only if that district
//                      actually exists as a value on a visible Post
//   state:<name>       same rule as district
//   report:<postId>    visible while the post is not removed; a removed post
//                      is limited to its author and staff
//   conversation:<id>  participants only
//   moderation:queue   exactly the roles that can already hit
//                      GET /moderation/reports (moderator, admin)
//
// All failures return the SAME code so a caller cannot use subscription
// attempts to enumerate ids that exist.
const { parseScope } = require('./scopes');

const DENIED = Object.freeze({ ok: false, code: 'denied' });
const INVALID = Object.freeze({ ok: false, code: 'invalid_scope' });

// Mirrors requireRole('MODERATOR') in src/middleware/auth.js — no new
// permissions are invented here.
const MODERATION_ROLES = Object.freeze(['moderator', 'admin']);

function isModerator(role) {
  return MODERATION_ROLES.includes(String(role || '').toLowerCase());
}

/**
 * @param {string} scope            candidate channel, e.g. "district:Kanpur"
 * @param {{userId: string, role: string}} ctx  authenticated caller
 * @param {{prisma: object}} deps   injectable so tests need no database
 * @returns {Promise<{ok: true}|{ok: false, code: string}>}
 */
async function authorizeScope(scope, ctx, deps) {
  const parsed = parseScope(scope);
  if (!parsed) return INVALID;

  const prisma = deps && deps.prisma;
  if (!prisma) throw new Error('authorizeScope requires { prisma }');

  const userId = ctx && ctx.userId;
  if (!userId) return DENIED;

  switch (parsed.kind) {
    case 'user': {
      // Private channel: only the owner. Same answer as "does not exist".
      return parsed.id === userId ? { ok: true } : DENIED;
    }

    case 'district':
    case 'state': {
      // Authoritative existence check: the area must be present on at least
      // one post users are allowed to see.
      const where = parsed.kind === 'district'
        ? { district: parsed.id }
        : { state: parsed.id };
      const row = await prisma.post.findFirst({
        where: { ...where, status: { not: 'removed' } },
        select: { id: true }
      });
      return row ? { ok: true } : DENIED;
    }

    case 'report': {
      const post = await prisma.post.findUnique({
        where: { id: parsed.id },
        select: { id: true, status: true, userId: true }
      });
      if (!post) return DENIED;
      if (post.status !== 'removed') return { ok: true };
      // Removed content: author and staff only — never a regular subscriber.
      if (post.userId === userId) return { ok: true };
      if (isModerator(ctx.role)) return { ok: true };
      return DENIED;
    }

    case 'conversation': {
      const participant = await prisma.conversationParticipant.findUnique({
        where: {
          conversationId_userId: { conversationId: parsed.id, userId }
        },
        select: { id: true }
      });
      return participant ? { ok: true } : DENIED;
    }

    case 'moderation':
      return isModerator(ctx.role) ? { ok: true } : DENIED;

    default:
      return DENIED;
  }
}

module.exports = { authorizeScope, isModerator, MODERATION_ROLES, DENIED, INVALID };

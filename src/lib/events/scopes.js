// src/lib/events/scopes.js
// Scope (channel) naming for the realtime event bus.
//
// A scope is a fan-out target. One event may target several scopes
// (e.g. a new report goes to its district, to the report itself and to
// the author's private channel).
//
// Format:  <kind>:<id>
// Kinds (adapted to the actual schema — see docs/events.md):
//   user:<userId>                 private, owner only
//   district:<Post.district>      public, must exist in Post table
//   state:<Post.state>            public, must exist in Post table
//   report:<Post.id>              public only while the post is visible
//   conversation:<Conversation.id> participants only
//   moderation:queue              staff only (moderator/support/admin)

const SCOPE_KINDS = Object.freeze([
  'user',
  'district',
  'state',
  'report',
  'conversation',
  'moderation'
]);

// Ids must be printable and colon-free (we split on ':').
// Length cap keeps Redis channel names and log lines bounded.
const SCOPE_ID_RE = /^[\p{L}\p{N} _.\-@/]{1,120}$/u;
const MODERATION_ID = 'queue';

function isValidScopeId(id) {
  return typeof id === 'string' && SCOPE_ID_RE.test(id);
}

/**
 * Parse "district:Kanpur" -> { kind, id }
 * Returns null for anything malformed (never throws).
 */
function parseScope(scope) {
  if (typeof scope !== 'string') return null;
  const idx = scope.indexOf(':');
  if (idx <= 0) return null;
  const kind = scope.slice(0, idx);
  const id = scope.slice(idx + 1);
  if (!SCOPE_KINDS.includes(kind)) return null;
  if (kind === 'moderation') return id === MODERATION_ID ? { kind, id } : null;
  if (!isValidScopeId(id)) return null;
  return { kind, id };
}

function formatScope(kind, id) {
  if (!SCOPE_KINDS.includes(kind)) throw new Error(`unknown scope kind: ${kind}`);
  if (kind === 'moderation') return `moderation:${MODERATION_ID}`;
  if (!isValidScopeId(id)) throw new Error(`invalid scope id for ${kind}`);
  return `${kind}:${id}`;
}

/** Redis pub/sub channel carrying live events for a scope. */
function scopeChannel(scope) {
  return `evt:${scope}`;
}

/** Redis stream key holding replayable history for a scope. */
function scopeStream(scope) {
  return `evts:${scope}`;
}

/** True when a scope name is syntactically valid (no DB check). */
function isWellFormedScope(scope) {
  return parseScope(scope) !== null;
}

module.exports = {
  SCOPE_KINDS,
  MODERATION_ID,
  SCOPE_ID_RE,
  parseScope,
  formatScope,
  isValidScopeId,
  scopeChannel,
  scopeStream,
  isWellFormedScope
};

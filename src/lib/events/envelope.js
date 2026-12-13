// src/lib/events/envelope.js
// The single domain-event envelope used across the whole platform.
//
//   {
//     eventId:    "<uuid>",        // stable, client dedupes on this
//     type:       "report.created", // registry key, validated
//     version:    1,                // schema version of THIS event type
//     occurredAt: "2026-01-01T00:00:00.000Z",
//     actorId:    "uuid" | null,   // never set for anonymous authors
//     entityType: "post",
//     entityId:   "uuid",
//     scope:      "district:Kanpur", // primary scope
//     payload:    { ... }           // allow-listed, scrubbed
//   }
//
// Security rules enforced here (not left to call sites):
//   1. Unknown event types are rejected.
//   2. Payload keys are ALLOW-LISTED per event type; extras are dropped.
//   3. A recursive scrub removes anything that looks like a secret or
//      private field (phone, tokens, internal notes, ciphertext, ...).
//   4. actorId is forced to null when the author is anonymous.
const crypto = require('crypto');

const CURRENT_VERSION = 1;

/**
 * Event registry.
 * payloadKeys = allow-list. Anything not listed is stripped before publish.
 */
const EVENT_TYPES = Object.freeze({
  'report.created': {
    version: 1,
    payloadKeys: [
      'postId', 'category', 'lat', 'lng', 'state', 'district', 'pincode',
      'status', 'isAnonymous', 'descriptionPreview', 'createdAt'
    ]
  },
  'report.confirmed': {
    version: 1,
    payloadKeys: ['postId', 'confirmed', 'totalConfirms', 'district', 'state']
  },
  'report.voted': {
    version: 1,
    payloadKeys: ['postId', 'vote', 'score', 'district', 'state']
  },
  'report.assigned': {
    version: 1,
    payloadKeys: [
      'moderationReportId', 'targetType', 'targetId', 'reasonCode',
      'assigneeId', 'assigneeRole', 'assignedBy'
    ]
  },
  'report.status_changed': {
    version: 1,
    payloadKeys: ['postId', 'field', 'from', 'to', 'district', 'state']
  },
  'report.resolved': {
    version: 1,
    payloadKeys: ['postId', 'govtStatus', 'district', 'state', 'resolvedAt']
  },
  'report.rejected': {
    version: 1,
    payloadKeys: ['postId', 'govtStatus', 'district', 'state']
  },
  'comment.created': {
    version: 1,
    payloadKeys: ['commentId', 'postId', 'textPreview', 'authorId', 'createdAt', 'district', 'state']
  },
  'comment.removed': {
    version: 1,
    payloadKeys: ['commentId', 'postId', 'actionId', 'district', 'state']
  },
  'moderation.action_taken': {
    version: 1,
    payloadKeys: ['actionId', 'action', 'targetType', 'targetId', 'reportId']
  },
  // New item in the live moderation queue. Deliberately excludes reasonText
  // (reporter free text) and everything else internal — moderators fetch
  // details over REST, the event only announces that the queue changed.
  'moderation.report_created': {
    version: 1,
    payloadKeys: ['reportId', 'targetType', 'targetId', 'reasonCode']
  },
  'notification.created': {
    version: 1,
    payloadKeys: ['notificationId', 'category', 'title', 'body', 'data']
  }
});

// Keys that must never appear in ANY event payload, at any depth.
const FORBIDDEN_KEY_RE = new RegExp(
  [
    'phone', 'otp', 'password', 'secret', 'token', 'jwt', 'apikey', 'api_key',
    'privatekey', 'private_key', 'ciphertext', 'encrypted', 'cookie',
    'rejectionreason', 'reasonText', 'reason_text', 'internal', 'lastError',
    'sessionData', 'docHash', 'maskedDocNumber', 'aadhaarLast4'
  ].join('|'),
  'i'
);

// Hard caps so a single event can never blow up a socket or a stream.
const MAX_PAYLOAD_JSON_BYTES = 8 * 1024;
const MAX_TEXT_PREVIEW = 200;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date);
}

function newEventId() {
  return crypto.randomUUID();
}

/** Recursively drop forbidden keys and cap runaway strings/arrays. */
function scrub(value, depth = 0) {
  if (depth > 6) return undefined;

  if (Array.isArray(value)) {
    return value.slice(0, 50).map((v) => scrub(v, depth + 1)).filter((v) => v !== undefined);
  }

  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_KEY_RE.test(k)) continue;
      const sv = scrub(v, depth + 1);
      if (sv !== undefined) out[k] = sv;
    }
    return out;
  }

  if (typeof value === 'string' && value.length > 1000) {
    return value.slice(0, 1000);
  }

  if (value === undefined) return undefined;
  if (value === null || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') {
    return value;
  }
  // Dates / anything else: serialise deterministically
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return undefined;
  }
}

/**
 * Keep only the allow-listed keys for the event type, then scrub.
 * Unknown type -> throws (callers must not invent event types).
 */
function sanitizePayload(type, payload) {
  const spec = EVENT_TYPES[type];
  if (!spec) throw new Error(`unknown event type: ${type}`);

  const src = isPlainObject(payload) ? payload : {};
  const allowed = {};
  for (const key of spec.payloadKeys) {
    if (src[key] !== undefined) allowed[key] = src[key];
  }
  const scrubbed = scrub(allowed);
  return isPlainObject(scrubbed) ? scrubbed : {};
}

function isIsoDate(v) {
  return typeof v === 'string' && !Number.isNaN(Date.parse(v));
}

/**
 * Build + validate an envelope. Throws on structural problems so a bad
 * event can never reach the outbox.
 *
 * @param {object} input
 * @param {string} input.type         registry key
 * @param {string} input.entityType   e.g. 'post'
 * @param {string} input.entityId     e.g. post id
 * @param {string} input.scope        primary scope (from scopes.formatScope)
 * @param {string|null} [input.actorId]
 * @param {object} [input.payload]
 * @param {string|Date} [input.occurredAt]
 * @param {string} [input.eventId]    supply only when replaying a stable id
 * @param {boolean} [input.isAnonymous] forces actorId to null
 */
function createEvent(input = {}) {
  const {
    type,
    entityType,
    entityId,
    scope,
    actorId = null,
    payload = {},
    occurredAt = new Date(),
    eventId,
    isAnonymous = false
  } = input;

  const spec = EVENT_TYPES[type];
  if (!spec) throw new Error(`unknown event type: ${type}`);
  if (typeof entityType !== 'string' || !entityType) throw new Error('entityType is required');
  if (typeof entityId !== 'string' || !entityId) throw new Error('entityId is required');
  if (typeof scope !== 'string' || !scope) throw new Error('scope is required');
  if (actorId !== null && typeof actorId !== 'string') throw new Error('actorId must be a string or null');

  const when = occurredAt instanceof Date ? occurredAt : new Date(occurredAt);
  if (Number.isNaN(when.getTime())) throw new Error('occurredAt is not a valid date');

  const envelope = {
    eventId: eventId || newEventId(),
    type,
    version: spec.version,
    occurredAt: when.toISOString(),
    actorId: isAnonymous ? null : actorId,
    entityType,
    entityId,
    scope,
    payload: sanitizePayload(type, payload)
  };

  const result = validateEvent(envelope);
  if (!result.ok) {
    throw new Error(`invalid event: ${result.errors.join('; ')}`);
  }

  const bytes = Buffer.byteLength(JSON.stringify(envelope), 'utf8');
  if (bytes > MAX_PAYLOAD_JSON_BYTES) {
    throw new Error(`event exceeds ${MAX_PAYLOAD_JSON_BYTES} bytes (${bytes})`);
  }

  return envelope;
}

/**
 * Structural validation. Returns { ok, errors } — never throws, so it can
 * be used on events arriving from Redis/DB as well as on construction.
 */
function validateEvent(ev) {
  const errors = [];
  if (!isPlainObject(ev)) return { ok: false, errors: ['event must be an object'] };

  if (typeof ev.eventId !== 'string' || ev.eventId.length < 8 || ev.eventId.length > 64) {
    errors.push('eventId must be a short string');
  }
  const spec = EVENT_TYPES[ev.type];
  if (!spec) {
    errors.push(`unknown event type: ${String(ev.type)}`);
  } else if (ev.version !== spec.version) {
    errors.push(`unsupported version ${String(ev.version)} for ${ev.type} (expected ${spec.version})`);
  }
  if (!isIsoDate(ev.occurredAt)) errors.push('occurredAt must be an ISO-8601 string');
  if (ev.actorId !== null && typeof ev.actorId !== 'string') errors.push('actorId must be string|null');
  if (typeof ev.entityType !== 'string' || !ev.entityType) errors.push('entityType is required');
  if (typeof ev.entityId !== 'string' || !ev.entityId) errors.push('entityId is required');
  if (typeof ev.scope !== 'string' || !ev.scope) errors.push('scope is required');
  if (!isPlainObject(ev.payload)) errors.push('payload must be an object');

  if (isPlainObject(ev.payload)) {
    for (const key of Object.keys(ev.payload)) {
      if (FORBIDDEN_KEY_RE.test(key)) errors.push(`payload contains forbidden key: ${key}`);
    }
    const bytes = Buffer.byteLength(JSON.stringify(ev.payload), 'utf8');
    if (bytes > MAX_PAYLOAD_JSON_BYTES) errors.push('payload too large');
  }

  return { ok: errors.length === 0, errors };
}

/** Truncate long free text for public previews. */
function preview(text, max = MAX_TEXT_PREVIEW) {
  if (typeof text !== 'string') return null;
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

module.exports = {
  CURRENT_VERSION,
  EVENT_TYPES,
  FORBIDDEN_KEY_RE,
  MAX_PAYLOAD_JSON_BYTES,
  MAX_TEXT_PREVIEW,
  createEvent,
  validateEvent,
  sanitizePayload,
  scrub,
  preview,
  newEventId
};

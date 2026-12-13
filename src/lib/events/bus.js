// src/lib/events/bus.js
// Redis transport for domain events.
//
// For every scope an event fans out to we:
//   1. XADD it to a bounded stream  `evts:<scope>`   (durable replay history)
//   2. PUBLISH it on channel        `evt:<scope>`     (live fan-out)
// XADD happens BEFORE PUBLISH so a client that receives the live frame can
// always resume from it without a gap.
//
// Redis Pub/Sub is NOT treated as durable storage — the Postgres outbox is
// the source of truth; this module only moves already-committed events.
const { redis } = require('../redis');
const log = require('../logger');
const metrics = require('../metrics');
const { scopeChannel, scopeStream, parseScope } = require('./scopes');
const { validateEvent } = require('./envelope');

// Retained history per scope. Small enough to bound memory, large enough to
// survive a phone being backgrounded for a while. Older entries are trimmed
// (approximate) and clients are told `expired: true` so they re-snapshot.
const STREAM_MAXLEN = 500;
const DEFAULT_LIMIT = 50;

function fieldsToObject(fields) {
  const out = {};
  for (let i = 0; i < fields.length - 1; i += 2) out[fields[i]] = fields[i + 1];
  return out;
}

function entryToEnvelope(entry) {
  const [streamId, fields] = entry;
  const raw = fieldsToObject(fields).payload;
  if (!raw) return null;
  try {
    const ev = JSON.parse(raw);
    ev.streamId = streamId;
    return ev;
  } catch (err) {
    log.warn({ mod: 'bus' }, 'unreadable stream entry', streamId, err.message);
    return null;
  }
}

/** Numeric part of a Redis stream id ("1726000000000-0" -> 1726000000000). */
function streamIdMs(id) {
  const n = parseInt(String(id).split('-')[0], 10);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Publish an already-built envelope to one scope.
 * Throws on failure so the outbox worker can retry.
 */
async function publishToScope(scope, envelope) {
  if (!parseScope(scope)) throw new Error(`invalid scope: ${scope}`);
  const body = JSON.stringify(envelope);

  const streamId = await redis.xadd(
    scopeStream(scope),
    'MAXLEN', '~', String(STREAM_MAXLEN),
    '*',
    'payload', body
  );

  // Stamp the stream id onto the LIVE frame so clients can use it as their
  // resume cursor (the stored copy gets it added back on replay).
  await redis.publish(scopeChannel(scope), JSON.stringify({ ...envelope, streamId }));
  return streamId;
}

/**
 * Fan an envelope out to every scope it targets.
 * @returns {Promise<{published: string[], failed: Array<{scope:string,error:Error}>}>}
 */
async function publishEvent(envelope, scopes) {
  const check = validateEvent(envelope);
  if (!check.ok) throw new Error(`refusing to publish invalid event: ${check.errors.join('; ')}`);

  const list = Array.isArray(scopes) && scopes.length ? scopes : [envelope.scope];
  const published = [];
  const failed = [];

  for (const scope of list) {
    try {
      await publishToScope(scope, envelope);
      published.push(scope);
      metrics.inc('events_published_total', { type: envelope.type }, 1);
    } catch (err) {
      failed.push({ scope, error: err });
      metrics.inc('events_publish_failed_total', { type: envelope.type }, 1);
      log.warn({ mod: 'bus' }, 'publish failed', { type: envelope.type, scope, err: err.message });
    }
  }

  if (failed.length === list.length) {
    throw failed[0].error; // nothing made it out — let the outbox retry
  }
  if (failed.length) {
    // Partial success: some scopes have it, others don't. Retrying would
    // duplicate the successful ones, but stable eventIds make that safe and
    // losing a scope is worse — surface it as an error so the outbox retries.
    throw new Error(`partial publish: ${failed.map((f) => f.scope).join(', ')}`);
  }

  return { published };
}

/**
 * Replay a scope's history after `lastEventId` (exclusive).
 *
 * - `lastEventId` omitted     -> newest event only (fresh connect, no spam)
 * - `lastEventId` = '0-0'     -> from the start of the retained window
 * - otherwise                 -> exclusive cursor; `expired: true` means the
 *                                position has been trimmed away and the client
 *                                must re-synchronise from the REST snapshot
 * - bounded by `limit`, `hasMore` tells the client to page with the cursor
 */
async function readScopeEvents(scope, lastEventId, limit = DEFAULT_LIMIT) {
  const key = scopeStream(scope);
  const capped = Math.max(1, Math.min(Number(limit) || DEFAULT_LIMIT, 200));
  const fromStart = lastEventId === '0-0';

  try {
    if (!lastEventId) {
      const res = await redis.xrevrange(key, '+', '-', 'COUNT', 1);
      const events = res.map(entryToEnvelope).filter(Boolean);
      return { events, lastEventId: events.length ? events[0].streamId : null, hasMore: false, expired: false };
    }

    if (!fromStart) {
      // Has the cursor been trimmed out of the retained window?
      const first = await redis.xrange(key, '-', '+', 'COUNT', 1);
      if (first.length && streamIdMs(first[0][0]) > streamIdMs(lastEventId)) {
        return { events: [], lastEventId: null, hasMore: false, expired: true };
      }
    }

    // Fetch one extra row to know whether another page exists.
    const from = fromStart ? '-' : `(${lastEventId}`;
    const res = await redis.xrange(key, from, '+', 'COUNT', capped + 1);
    const hasMore = res.length > capped;
    const page = hasMore ? res.slice(0, capped) : res;
    const events = page.map(entryToEnvelope).filter(Boolean);

    return {
      events,
      lastEventId: events.length ? events[events.length - 1].streamId : lastEventId,
      hasMore,
      expired: false
    };
  } catch (err) {
    log.warn({ mod: 'bus' }, 'readScopeEvents failed', { scope, err: err.message });
    return { events: [], lastEventId: lastEventId || null, hasMore: false, expired: false, error: true };
  }
}

/** Current tail id of a scope stream — handed to clients as their cursor. */
async function streamTail(scope) {
  try {
    const res = await redis.xrevrange(scopeStream(scope), '+', '-', 'COUNT', 1);
    return res.length ? res[0][0] : null;
  } catch (err) {
    log.warn({ mod: 'bus' }, 'streamTail failed', { scope, err: err.message });
    return null;
  }
}

/**
 * Backwards-compatible helper: push a legacy (pre-envelope) payload to a
 * user's private scope. Kept for call sites that are not yet transactional;
 * new code should write to the outbox instead.
 */
async function publishUserEvent(userId, payload) {
  const scope = `user:${userId}`;
  let body = payload;
  let eventId = null;

  try {
    const streamId = await redis.xadd(
      scopeStream(scope),
      'MAXLEN', '~', String(STREAM_MAXLEN),
      '*',
      'payload', typeof payload === 'string' ? payload : JSON.stringify(payload)
    );
    eventId = streamId;
    // stamp the stream id so clients can resume from the live frame
    if (typeof payload === 'string') {
      try {
        const o = JSON.parse(payload);
        o.eventId = streamId;
        body = JSON.stringify(o);
      } catch { body = payload; }
    } else if (payload && typeof payload === 'object') {
      body = JSON.stringify({ ...payload, eventId: streamId });
    }
  } catch (err) {
    log.warn({ mod: 'bus' }, 'publishUserEvent xadd failed', userId, err.message);
  }

  try {
    await redis.publish(scopeChannel(scope), typeof body === 'string' ? body : JSON.stringify(body));
  } catch (err) {
    log.warn({ mod: 'bus' }, 'publishUserEvent publish failed', userId, err.message);
    return null;
  }
  return eventId;
}

module.exports = {
  STREAM_MAXLEN,
  DEFAULT_LIMIT,
  publishToScope,
  publishEvent,
  readScopeEvents,
  streamTail,
  publishUserEvent,
  streamIdMs
};

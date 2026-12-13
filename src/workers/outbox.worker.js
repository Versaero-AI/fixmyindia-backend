// src/workers/outbox.worker.js
// Publishes committed outbox rows to Redis.
//
// Multi-instance safe: rows are claimed with
//   SELECT ... FOR UPDATE SKIP LOCKED
// inside a short transaction and flipped to `processing`, so two API
// replicas never publish the same row concurrently. A row left in
// `processing` by a crashed process is recovered on the next sweep.
//
// Lifecycle of a row:
//   pending -> processing -> published
//                       \-> pending   (retry with exponential backoff)
//                       \-> failed    (attempts exhausted; logged loudly)
const prisma = require('../config/prisma');
const { redis } = require('../lib/redis');
const log = require('../lib/logger');
const metrics = require('../lib/metrics');
const { publishEvent } = require('../lib/events/bus');
const { validateEvent } = require('../lib/events/envelope');
const { publishUserPush } = require('../lib/mqtt');

const CLAIM_LIMIT = 25;
const MAX_ATTEMPTS = 10;
const STALE_AFTER_MS = 2 * 60 * 1000;
const DEFAULT_INTERVAL_MS = 250;
const BACKOFF_BASE_MS = 500;
const BACKOFF_MAX_MS = 30 * 1000;

function backoffMs(attempts) {
  return Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1), BACKOFF_MAX_MS);
}

/**
 * Bound a promise. ioredis queues commands forever while Redis is down
 * (maxRetriesPerRequest: null), so without this a single outage would stall
 * the whole worker loop instead of letting the row go back to `pending`.
 */
function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    })
  ]).finally(() => clearTimeout(timer));
}

function rowToEnvelope(row) {
  let payload = row.payload;
  if (typeof payload === 'string') {
    try { payload = JSON.parse(payload); } catch { payload = {}; }
  }
  return {
    eventId: row.id,
    type: row.type,
    version: row.version,
    occurredAt: new Date(row.occurredAt).toISOString(),
    actorId: row.actorId || null,
    entityType: row.entityType,
    entityId: row.entityId,
    scope: row.scope,
    payload: payload && typeof payload === 'object' ? payload : {}
  };
}

/**
 * Claim up to `limit` due rows for THIS worker.
 * Rows are marked `processing` and their attempt counter incremented in the
 * same transaction that takes the locks.
 */
async function claimBatch(limit = CLAIM_LIMIT) {
  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw`
      SELECT id, type, version, "occurredAt", "actorId",
             "entityType", "entityId", scope, scopes, payload, attempts
      FROM "OutboxEvent"
      WHERE status = 'pending' AND "nextAttemptAt" <= NOW()
      ORDER BY "createdAt" ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED`;

    if (!rows || rows.length === 0) return [];

    const ids = rows.map((r) => r.id);
    await tx.$queryRaw`
      UPDATE "OutboxEvent"
      SET status = 'processing', attempts = attempts + 1, "nextAttemptAt" = NOW()
      WHERE id = ANY(${ids})`;

    return rows.map((r) => ({ ...r, attempts: Number(r.attempts) + 1 }));
  }, { maxWait: 5000, timeout: 15000 });
}

async function markPublished(id) {
  await prisma.outboxEvent.update({
    where: { id },
    data: { status: 'published', publishedAt: new Date(), lastError: null }
  });
}

async function markRetry(row, message) {
  const delayMs = backoffMs(row.attempts);
  await prisma.$executeRaw`
    UPDATE "OutboxEvent"
    SET status = 'pending',
        "nextAttemptAt" = NOW() + make_interval(secs => ${delayMs / 1000}),
        "lastError" = ${message}
    WHERE id = ${row.id}`;
}

async function markFailed(row, message) {
  await prisma.outboxEvent.update({
    where: { id: row.id },
    data: { status: 'failed', lastError: message.slice(0, 1000) }
  });
  metrics.inc('outbox_failed_total', { type: row.type }, 1);
  log.error({ mod: 'outbox' }, 'event permanently failed after retries', {
    eventId: row.id,
    type: row.type,
    attempts: row.attempts,
    scope: row.scope
  });
}

/**
 * MQTT fallback for personal notifications with no live socket.
 * Never fails the event — Redis delivery already succeeded.
 */
async function maybeMqttFallback(envelope) {
  if (envelope.type !== 'notification.created') return;
  if (!envelope.scope || !envelope.scope.startsWith('user:')) return;

  const userId = envelope.scope.slice('user:'.length);
  let sockets;
  try {
    sockets = await redis.smembers(`user:sockets:${userId}`);
  } catch {
    return; // cannot tell — don't spam pushes
  }
  if (sockets && sockets.length > 0) return;

  const p = envelope.payload || {};
  try {
    publishUserPush(userId, {
      type: 'notification',
      id: p.notificationId,
      category: p.category,
      title: p.title,
      body: p.body,
      data: p.data || {},
      eventId: envelope.eventId,
      ts: Date.now()
    }, { qos: 1 });
    metrics.inc('mqtt_push_total', { reason: 'no_socket' }, 1);
  } catch (err) {
    log.warn({ mod: 'outbox' }, 'mqtt fallback failed', err.message);
  }
}

/** Publish a single claimed row. Returns true on success. */
async function processRow(row) {
  const envelope = rowToEnvelope(row);

  const check = validateEvent(envelope);
  if (!check.ok) {
    // A row that can never validate is a bug, not a transient failure.
    await markFailed(row, `invalid event: ${check.errors.join('; ')}`);
    return false;
  }

  const scopes = Array.isArray(row.scopes) && row.scopes.length ? row.scopes : [envelope.scope];

  await withTimeout(publishEvent(envelope, scopes), 10 * 1000, 'publishEvent');
  await markPublished(row.id);
  await withTimeout(maybeMqttFallback(envelope), 3 * 1000, 'mqttFallback').catch(() => {});

  metrics.inc('outbox_published_total', { type: row.type }, 1);
  return true;
}

/** One pass over due rows. Returns { processed, published, retried, failed }. */
async function runOnce(limit = CLAIM_LIMIT) {
  const stats = { processed: 0, published: 0, retried: 0, failed: 0 };

  let rows = [];
  try {
    rows = await claimBatch(limit);
  } catch (err) {
    log.warn({ mod: 'outbox' }, 'claim failed', err.message);
    return stats;
  }

  for (const row of rows) {
    stats.processed += 1;
    try {
      await processRow(row);
      stats.published += 1;
    } catch (err) {
      const message = (err && err.message) || String(err);
      try {
        if (row.attempts >= MAX_ATTEMPTS) {
          await markFailed(row, message);
          stats.failed += 1;
        } else {
          await markRetry(row, message);
          stats.retried += 1;
          log.warn({ mod: 'outbox' }, 'publish failed, will retry', {
            eventId: row.id,
            type: row.type,
            attempt: row.attempts,
            nextInMs: backoffMs(row.attempts),
            err: message
          });
        }
      } catch (updateErr) {
        log.error({ mod: 'outbox' }, 'failed to record publish failure', updateErr);
      }
    }
  }

  return stats;
}

/**
 * Recover rows stuck in `processing` (worker crashed mid-publish).
 * They are retried, not lost — duplicates are expected and deduped by eventId.
 */
async function recoverStale() {
  const cutoff = new Date(Date.now() - STALE_AFTER_MS);

  const retryable = await prisma.$executeRaw`
    UPDATE "OutboxEvent"
    SET status = 'pending', "nextAttemptAt" = NOW()
    WHERE status = 'processing' AND "nextAttemptAt" < ${cutoff} AND attempts < ${MAX_ATTEMPTS}`;

  const exhausted = await prisma.$executeRaw`
    UPDATE "OutboxEvent"
    SET status = 'failed', "lastError" = 'worker crashed and attempt budget exhausted'
    WHERE status = 'processing' AND "nextAttemptAt" < ${cutoff} AND attempts >= ${MAX_ATTEMPTS}`;

  if (retryable || exhausted) {
    log.warn({ mod: 'outbox' }, 'recovered stale in-flight events', { retryable, exhausted });
  }
}

async function refreshPendingGauge() {
  try {
    const rows = await prisma.$queryRaw`
      SELECT status, COUNT(*)::int AS n FROM "OutboxEvent" GROUP BY status`;
    for (const r of rows) metrics.setGauge('outbox_rows', { status: r.status }, Number(r.n));
  } catch { /* gauge only */ }
}

/**
 * Start the polling loop. Safe to run in every API replica.
 * @returns {{stop: () => Promise<void>, tick: () => Promise<object>}}
 */
function startOutboxWorker({ intervalMs = DEFAULT_INTERVAL_MS } = {}) {
  let stopped = false;
  let timer = null;
  let inFlight = null;
  let lastGauge = 0;

  async function tick() {
    if (stopped) return null;
    const stats = await runOnce();

    if (Date.now() - lastGauge > 10 * 1000) {
      lastGauge = Date.now();
      await refreshPendingGauge().catch(() => {});
      await recoverStale().catch((err) => log.warn({ mod: 'outbox' }, 'recoverStale failed', err.message));
    }
    return stats;
  }

  async function loop() {
    if (stopped) return;
    inFlight = tick().catch((err) => log.error({ mod: 'outbox' }, 'worker tick failed', err));
    try { await inFlight; } catch { /* already logged */ }
    if (!stopped) timer = setTimeout(loop, intervalMs);
  }

  timer = setTimeout(loop, intervalMs);

  async function stop() {
    stopped = true;
    if (timer) clearTimeout(timer);
    if (inFlight) {
      try { await inFlight; } catch { /* ignore */ }
    }
  }

  return { stop, tick };
}

module.exports = {
  startOutboxWorker,
  runOnce,
  claimBatch,
  recoverStale,
  withTimeout,
  backoffMs,
  MAX_ATTEMPTS,
  DEFAULT_INTERVAL_MS
};

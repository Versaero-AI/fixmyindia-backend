'use strict';

const os = require('node:os');
const prisma = require('../config/prisma');
const metrics = require('../lib/metrics');
const log = require('../lib/logger');
const { withTimeout } = require('../lib/withTimeout');

const DEFAULT_BATCH_SIZE = 20;
const DEFAULT_POLL_MS = 1000;
const DEFAULT_MAX_ATTEMPTS = 8;
const LEASE_MS = 2 * 60 * 1000;
const MAX_BACKOFF_MS = 60 * 60 * 1000;

function createNotificationOutboxWorker({
  prismaClient = prisma,
  pushNotification = null,
  workerId = `${os.hostname()}:${process.pid}`,
  now = () => Date.now(),
  batchSize = Number.parseInt(process.env.NOTIFICATION_OUTBOX_BATCH_SIZE, 10) || DEFAULT_BATCH_SIZE,
  pollMs = Number.parseInt(process.env.NOTIFICATION_OUTBOX_POLL_MS, 10) || DEFAULT_POLL_MS,
  maxAttempts = Number.parseInt(process.env.NOTIFICATION_OUTBOX_MAX_ATTEMPTS, 10) || DEFAULT_MAX_ATTEMPTS,
  deliveryTimeoutMs = Number.parseInt(process.env.NOTIFICATION_OUTBOX_DELIVERY_TIMEOUT_MS, 10) || 15000,
  schedule = setTimeout,
  cancel = clearTimeout,
} = {}) {
  const deliver = pushNotification || require('../modules/notifications/service').pushExistingNotificationRow;
  let running = false;
  let busy = false;
  let timer = null;

  async function claimBatch() {
    return prismaClient.$queryRaw`
      WITH candidates AS (
        SELECT "id"
        FROM "NotificationOutbox"
        WHERE ("status" = 'pending' AND "availableAt" <= NOW())
           OR ("status" = 'processing' AND "lockedAt" < NOW() - (${LEASE_MS} * INTERVAL '1 millisecond'))
        ORDER BY "availableAt" ASC, "createdAt" ASC
        FOR UPDATE SKIP LOCKED
        LIMIT ${batchSize}
      )
      UPDATE "NotificationOutbox" AS outbox
      SET "status" = 'processing',
          "attempts" = outbox."attempts" + 1,
          "lockedAt" = NOW(),
          "lockedBy" = ${workerId},
          "updatedAt" = NOW()
      FROM candidates
      WHERE outbox."id" = candidates."id"
      RETURNING outbox."id", outbox."notificationId", outbox."attempts"
    `;
  }

  async function markDelivered(job) {
    const result = await prismaClient.notificationOutbox.updateMany({
      where: { id: job.id, status: 'processing', lockedBy: workerId },
      data: {
        status: 'delivered',
        deliveredAt: new Date(now()),
        lockedAt: null,
        lockedBy: null,
        lastError: null,
      },
    });
    if (result.count === 1) metrics.inc('notification_outbox_jobs_total', { result: 'delivered' }, 1);
  }

  async function markFailed(job, error) {
    const terminal = job.attempts >= maxAttempts;
    const backoff = Math.min(MAX_BACKOFF_MS, 1000 * (2 ** Math.max(0, job.attempts - 1)));
    const message = String(error && error.message ? error.message : 'Notification delivery failed')
      .replace(/[\r\n\x00-\x1f]/g, ' ')
      .slice(0, 500);
    const result = await prismaClient.notificationOutbox.updateMany({
      where: { id: job.id, status: 'processing', lockedBy: workerId },
      data: {
        status: terminal ? 'dead' : 'pending',
        availableAt: new Date(now() + backoff),
        lockedAt: null,
        lockedBy: null,
        lastError: message,
        deadAt: terminal ? new Date(now()) : null,
      },
    });
    if (result.count === 1) {
      metrics.inc('notification_outbox_jobs_total', { result: terminal ? 'dead' : 'retry' }, 1);
    }
    if (terminal) {
      log.error({ mod: 'notification-outbox', outboxId: job.id, attempts: job.attempts }, 'notification moved to dead-letter state');
    }
  }

  async function processJob(job) {
    try {
      const notification = await prismaClient.notification.findUnique({
        where: { id: job.notificationId },
        select: { id: true, userId: true, type: true, message: true, data: true, createdAt: true },
      });
      if (!notification) throw new Error('Notification row no longer exists');
      const delivered = await withTimeout(deliver(notification), deliveryTimeoutMs, 'notification delivery');
      if (delivered === false) throw new Error('Notification transport did not accept the event');
      await markDelivered(job);
    } catch (error) {
      try {
        await markFailed(job, error);
      } catch (updateError) {
        log.error({ mod: 'notification-outbox', outboxId: job.id }, 'could not update failed outbox job', updateError);
      }
    }
  }

  async function drain() {
    if (busy) return 0;
    busy = true;
    try {
      const jobs = await claimBatch();
      await Promise.allSettled(jobs.map(processJob));
      return jobs.length;
    } catch (error) {
      log.error({ mod: 'notification-outbox' }, 'outbox claim failed', error);
      metrics.inc('notification_outbox_jobs_total', { result: 'claim_error' }, 1);
      return 0;
    } finally {
      busy = false;
    }
  }

  function tick() {
    if (!running) return;
    timer = schedule(async () => {
      await drain();
      tick();
    }, pollMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  function start() {
    if (running) return;
    running = true;
    log.info({ mod: 'notification-outbox', workerId }, 'notification outbox worker started');
    void drain().finally(tick);
  }

  function stop() {
    running = false;
    if (timer) cancel(timer);
    timer = null;
  }

  return { start, stop, drain, claimBatch, processJob };
}

let defaultWorker = null;
function getDefaultWorker() {
  if (!defaultWorker) defaultWorker = createNotificationOutboxWorker();
  return defaultWorker;
}

module.exports = {
  createNotificationOutboxWorker,
  start: () => getDefaultWorker().start(),
  stop: () => defaultWorker && defaultWorker.stop(),
  drain: () => getDefaultWorker().drain(),
};

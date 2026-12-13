// src/workers/run.js
// Standalone outbox worker process:  npm run start:worker
// The API also runs an in-process worker unless OUTBOX_WORKER=false.
require('dotenv').config();

const { validateConfig } = require('../lib/config');
validateConfig();

const log = require('../lib/logger');
const { startOutboxWorker } = require('./outbox.worker');
const { quit: quitRedis } = require('../lib/redis');
const prisma = require('../config/prisma');

const worker = startOutboxWorker({
  intervalMs: Number(process.env.OUTBOX_POLL_MS) || 250
});

log.info({ mod: 'outbox' }, 'outbox worker started', { pid: process.pid });

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info({ mod: 'outbox' }, `shutting down (${signal})`);
  try {
    await worker.stop();
    await quitRedis();
    await prisma.$disconnect();
  } catch (err) {
    log.error({ mod: 'outbox' }, 'shutdown error', err);
  }
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (reason) => log.error({ mod: 'outbox' }, 'unhandledRejection', reason));
process.on('uncaughtException', (err) => {
  log.error({ mod: 'outbox' }, 'uncaughtException', err);
  shutdown('uncaughtException');
});

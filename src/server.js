// src/server.js
require('dotenv').config();

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const path = require('path');

const { validateConfig } = require('./lib/config');
validateConfig(); // fail fast on missing/weak secrets before anything binds

const log = require('./lib/logger');
const metrics = require('./lib/metrics');
const { ping: redisPing, quit: quitRedis } = require('./lib/redis');
const prisma = require('./config/prisma');
const { sensitiveLimiter, authLimiter, otpRequestLimiter, snapshotLimiter } = require('./middleware/rateLimit');
const { startOutboxWorker } = require('./workers/outbox.worker');

const authRoutes = require('./modules/auth/auth.routes');
const postRoutes = require('./modules/posts/post.routes');
const userRoutes = require('./modules/users/user.routes');
const voteRoutes = require('./modules/votes/vote.routes');
const commentRoutes = require('./modules/comments/comment.routes');
const moderationRoutes = require('./modules/moderation/moderation.routes');
const followRoutes = require('./modules/follow/follow.routes');
const chatRoutes = require('./modules/chat/chat.routes');
const storageRoutes = require('./modules/storage/storage.routes');
const adminRoutes = require('./modules/admin/admin.routes');
const supportRoutes = require('./modules/support/support.routes');
const govtRoutes = require('./modules/govt/govt.routes');
const notificationRoutes = require('./modules/notifications/notification.routes');
const realtimeRoutes = require('./modules/realtime/realtime.routes');
const whatsapp = require('./services/whatsapp');
const whatsappRoutes = require('./modules/whatsapp/whatsapp.routes');
const deviceRoutes = require('./modules/devices/device.routes');

const app = express();

app.use(helmet());
app.use(metrics.httpRequestMiddleware());

// CORS: explicit allowlist via CORS_ORIGINS (comma-separated).
// Falls back to common local dev origins; never reflects arbitrary origins.
const allowedOrigins = (process.env.CORS_ORIGINS || 'http://localhost:3000,http://localhost:5173,http://localhost:4000')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

app.use(cors({
  origin(origin, callback) {
    // Allow non-browser clients (curl, Postman, server-to-server) — no Origin header
    if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
    return callback(null, false);
  },
  methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  maxAge: 600
}));

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// Serve uploaded files (GET http://IP:PORT/files/<filename>)
app.use('/files', express.static(path.join(__dirname, '..', 'uploads')));

// ---------------------------------------------------------------------------
// Health & observability
// ---------------------------------------------------------------------------

// Liveness: process is up. Never touches dependencies (k8s restarts on fail).
app.get('/healthz', (req, res) => {
  res.json({ status: 'ok', uptime: process.uptime(), nodeId: process.pid });
});

// Readiness: can we actually serve traffic? LB/k8s removes us on failure.
app.get('/readyz', async (req, res) => {
  const checks = {};

  try {
    await prisma.$queryRaw`SELECT 1`;
    checks.database = 'ok';
  } catch (err) {
    checks.database = 'error';
    log.error({ mod: 'readyz' }, 'database check failed', err);
  }

  checks.redis = (await redisPing(1500)) ? 'ok' : 'error';

  const ready = Object.values(checks).every((v) => v === 'ok');
  res.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'unavailable', checks });
});

// Prometheus metrics
app.get('/metrics', (req, res) => {
  res.set('Content-Type', 'text/plain; version=0.0.4');
  res.send(metrics.render());
});

app.get('/', (req, res) => {
  res.json({ status: 'ok', service: 'FixMyIndia API' });
});

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

// Public / auth (rate-limited: OTP endpoints are the abuse hotspot)
app.use('/auth/request-otp', otpRequestLimiter);
app.use('/auth', authLimiter, authRoutes);

// Core app
app.use('/posts', postRoutes);
app.use('/users', userRoutes);
app.use('/votes', voteRoutes);
app.use('/comments', commentRoutes);
app.use('/follow', followRoutes);
app.use('/chat', chatRoutes);

// Storage
app.use('/storage', sensitiveLimiter, storageRoutes);

// Moderation / govt / support / admin
app.use('/moderation', moderationRoutes);
app.use('/govt', govtRoutes);
app.use('/support', supportRoutes);
app.use('/admin', sensitiveLimiter, adminRoutes);

// Notifications
app.use('/notifications', notificationRoutes);
app.use('/whatsapp', whatsappRoutes);
app.use('/devices', deviceRoutes);

// Realtime snapshot / resync (same authorization as WS subscriptions)
app.use('/realtime', snapshotLimiter, realtimeRoutes);

// 404 — JSON, not HTML
app.use((req, res) => {
  res.status(404).json({ error: 'Not Found', message: `Route ${req.method} ${req.originalUrl} not found.` });
});

// Global error handler — JSON per README §5.2 (Express 5 forwards async errors here)
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  log.error({ mod: 'http', method: req.method, path: req.path }, err);
  metrics.inc('http_errors_total', {}, 1);
  if (res.headersSent) return next(err);
  res.status(err.status || 500).json({
    error: err.code || 'INTERNAL_ERROR',
    message: process.env.NODE_ENV === 'production' ? 'Internal server error.' : err.message
  });
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

// init WhatsApp on startup (non-fatal if it fails)
whatsapp.init().catch((err) => {
  log.error({ mod: 'whatsapp' }, 'WhatsApp init error:', err);
});

// Outbox publisher. Runs inside every API replica — rows are claimed with
// FOR UPDATE SKIP LOCKED so replicas never collide. Set OUTBOX_WORKER=false
// when running a dedicated worker process (npm run start:worker).
const outboxEnabled = process.env.OUTBOX_WORKER !== 'false';
const outboxWorker = outboxEnabled
  ? startOutboxWorker({ intervalMs: Number(process.env.OUTBOX_POLL_MS) || 250 })
  : null;
if (outboxWorker) log.info({ mod: 'outbox' }, 'in-process outbox worker started');

const PORT = process.env.PORT || 4000;
const server = app.listen(PORT, () => {
  log.info({ mod: 'http' }, `FixMyIndia API running on port ${PORT} (env: ${process.env.NODE_ENV || 'development'})`);
});

// ---------------------------------------------------------------------------
// Graceful shutdown — drain connections, then close DB/Redis cleanly so
// in-flight requests finish instead of being cut off (PM2/k8s send SIGTERM).
// ---------------------------------------------------------------------------
let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info({ mod: 'http' }, `received ${signal}, draining...`);

  // Stop accepting new connections; give in-flight requests 10s to finish
  server.close(async () => {
    log.info({ mod: 'http' }, 'http server closed');
    try {
      if (outboxWorker) await outboxWorker.stop();
      await quitRedis();
      await prisma.$disconnect();
      log.info({ mod: 'http' }, 'graceful shutdown complete');
      process.exit(0);
    } catch (err) {
      log.error({ mod: 'http' }, 'shutdown error', err);
      process.exit(1);
    }
  });

  setTimeout(() => {
    log.error({ mod: 'http' }, 'forced shutdown after timeout');
    process.exit(1);
  }, 10 * 1000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (reason) => log.error({ mod: 'http' }, 'unhandledRejection', reason));
process.on('uncaughtException', (err) => {
  log.error({ mod: 'http' }, 'uncaughtException', err);
  shutdown('uncaughtException');
});

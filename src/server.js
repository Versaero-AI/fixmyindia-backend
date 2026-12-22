// src/server.js
require('dotenv').config();

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');

const { validateConfig } = require('./lib/config');
validateConfig(); // fail fast on missing/weak secrets before anything binds

const log = require('./lib/logger');
const metrics = require('./lib/metrics');
const { ping: redisPing, quit: quitRedis } = require('./lib/redis');
const { isConnected: mqttConnected } = require('./lib/mqtt');
const prisma = require('./config/prisma');
const { sensitiveLimiter, authLimiter, otpRequestLimiter, moderationLimiter, supportLimiter, deviceLimiter, whatsappLimiter, usersLimiter } = require('./middleware/rateLimit');
const requestContext = require('./middleware/requestContext');

const authRoutes = require('./modules/auth/auth.routes');
const postRoutes = require('./modules/posts/post.routes');
const userRoutes = require('./modules/users/user.routes');
const voteRoutes = require('./modules/votes/vote.routes');
const commentRoutes = require('./modules/comments/comment.routes');
const moderationRoutes = require('./modules/moderation/moderation.routes');
const followRoutes = require('./modules/follow/follow.routes');
const chatRoutes = require('./modules/chat/chat.routes');
const storageRoutes = require('./modules/storage/storage.routes');
// Controlled file delivery (replaces express.static on the whole uploads/
// directory — see src/modules/storage/fileRoutes.js for the access policy).
const fileRoutes = require('./modules/storage/fileRoutes');
const adminRoutes = require('./modules/admin/admin.routes');
const supportRoutes = require('./modules/support/support.routes');
const govtRoutes = require('./modules/govt/govt.routes');
const notificationRoutes = require('./modules/notifications/notification.routes');
const whatsapp = require('./services/whatsapp');
const whatsappRoutes = require('./modules/whatsapp/whatsapp.routes');
const deviceRoutes = require('./modules/devices/device.routes');
const initiativeRoutes = require('./modules/initiatives/initiative.routes');
const organizationRoutes = require('./modules/organizations/organization.routes');
const syncRoutes = require('./modules/sync/sync.routes');
const voiceRoutes = require('./modules/voice/voice.routes');
const notificationOutboxWorker = require('./workers/notificationOutboxWorker');
const { getPublicConfig } = require('./lib/platformConfig');

const app = express();
// Production ingress is Nginx on the same host. Trust exactly that one proxy
// hop only when the deployment explicitly enables it; dev/direct clients
// cannot spoof req.ip with X-Forwarded-For.
app.set('trust proxy', process.env.TRUST_PROXY_HOPS === '1' ? 1 : false);

app.use(helmet());
// Correlation id + one structured access log per request (OBS-01) — mounted
// before everything that can respond, so 404s and errors are covered too.
app.use(requestContext);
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
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-Id'],
  // Let browser clients read the correlation id back from responses.
  exposedHeaders: ['X-Request-Id'],
  maxAge: 600
}));

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// Serve uploaded files (GET http://IP:PORT/files/<filename>)
// Authorization is enforced per request from the Upload table — there is no
// unauthenticated static directory any more (README §7.14.2 / §9.11).
app.use('/files', fileRoutes);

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

  // RES-04 (Phase 2 M3): MQTT is the push FALLBACK, not a hard dependency.
  // A broker outage must not take the API out of rotation (that would turn a
  // degraded notification path into a full outage), so it is reported as
  // `degraded` and deliberately does not gate readiness — `ready` still means
  // "database and Redis are reachable", exactly as before.
  checks.mqtt = mqttConnected() ? 'ok' : 'degraded';

  const ready = checks.database === 'ok' && checks.redis === 'ok';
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

// Backend-driven feature capabilities. Never exposes provider credentials.
app.get('/platform/config', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    return res.json(await getPublicConfig());
  } catch (err) {
    log.error({ mod: 'platform-config', reqId: req.id }, 'Could not load public platform config');
    return res.status(503).json({ error: 'Platform configuration unavailable' });
  }
});

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

// Public / auth (rate-limited: OTP endpoints are the abuse hotspot)
app.use('/auth/request-otp', otpRequestLimiter);
app.use('/auth', authLimiter, authRoutes);

// Core app
app.use('/sync', syncRoutes);
app.use('/voice', voiceRoutes);
app.use('/posts', postRoutes);
app.use('/initiatives', initiativeRoutes);
app.use('/', organizationRoutes);
// `/users` is light-limit per IP (300/min — covers the unauthenticated
// username oracle, PRIV-08); the write budgets for votes/comments/follow/chat
// are per-USER and live inside their route files, after authRequired (API-07).
app.use('/users', usersLimiter, userRoutes);
app.use('/votes', voteRoutes);
app.use('/comments', commentRoutes);
app.use('/follow', followRoutes);
app.use('/chat', chatRoutes);

// Storage
app.use('/storage', sensitiveLimiter, storageRoutes);

// Moderation / govt / support / admin
app.use('/moderation', moderationLimiter, moderationRoutes);
app.use('/govt', govtRoutes);
app.use('/support', supportLimiter, supportRoutes);
app.use('/admin', sensitiveLimiter, adminRoutes);

// Notifications
app.use('/notifications', notificationRoutes);
app.use('/whatsapp', whatsappLimiter, whatsappRoutes);
app.use('/devices', deviceLimiter, deviceRoutes);

// 404 — JSON, not HTML (carries the correlation id, OBS-01)
app.use((req, res) => {
  res.status(404).json({
    error: 'Not Found',
    message: `Route ${req.method} ${req.originalUrl} not found.`,
    reqId: req.id
  });
});

// Global error handler — JSON per README §5.2 (Express 5 forwards async errors here)
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  log.error({ mod: 'http', reqId: req.id, method: req.method, path: req.path }, err);
  metrics.inc('http_errors_total', {}, 1);
  if (res.headersSent) return next(err);
  // multer's size-limit error carries no HTTP status of its own (it would
  // surface as a bare 500). Map it to 413: the upload was rejected mid-body,
  // multer removes its own partial file, and nothing is ever published.
  if (err.name === 'MulterError' && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({
      error: 'PAYLOAD_TOO_LARGE',
      message: 'Uploaded file exceeds the 10MB limit (README §6).',
      reqId: req.id
    });
  }
  res.status(err.status || 500).json({
    error: err.code || 'INTERNAL_ERROR',
    message: process.env.NODE_ENV === 'production' ? 'Internal server error.' : err.message,
    reqId: req.id
  });
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

// External WhatsApp pairing is opt-in; keep it disabled in local development.
if (process.env.ENABLE_WHATSAPP === 'true') {
  whatsapp.init().catch((err) => {
    log.error({ mod: 'whatsapp' }, 'WhatsApp init error:', err);
  });
}

const PORT = process.env.PORT || 4000;
// Bind to loopback by default; expose publicly only behind an explicitly configured proxy.
const BIND_HOST = process.env.BIND_HOST || '127.0.0.1';
const server = app.listen(PORT, BIND_HOST, () => {
  log.info({ mod: 'http' }, `FixMyIndia API running on port ${PORT} (env: ${process.env.NODE_ENV || 'development'})`);
  notificationOutboxWorker.start();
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
  notificationOutboxWorker.stop();

  // Stop accepting new connections; give in-flight requests 10s to finish
  server.close(async () => {
    log.info({ mod: 'http' }, 'http server closed');
    try {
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

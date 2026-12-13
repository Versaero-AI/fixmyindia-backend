// src/server.js
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const path = require('path');
const { sensitiveLimiter, authLimiter, otpRequestLimiter } = require('./middleware/rateLimit');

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
const whatsapp = require('./services/whatsapp');
const whatsappRoutes = require('./modules/whatsapp/whatsapp.routes');
const deviceRoutes = require('./modules/devices/device.routes');

const app = express();

app.use(helmet());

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

app.get('/', (req, res) => {
  res.json({ status: 'ok', service: 'FixMyIndia API' });
});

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

// 404 — JSON, not HTML
app.use((req, res) => {
  res.status(404).json({ error: 'Not Found', message: `Route ${req.method} ${req.originalUrl} not found.` });
});

// Global error handler — JSON per README §5.2 (Express 5 forwards async errors here)
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error(`[${new Date().toISOString()}] Unhandled error:`, err);
  if (res.headersSent) return next(err);
  res.status(err.status || 500).json({
    error: err.code || 'INTERNAL_ERROR',
    message: process.env.NODE_ENV === 'production' ? 'Internal server error.' : err.message
  });
});

// init WhatsApp on startup
whatsapp.init().catch(err => {
  console.error('WhatsApp init error:', err);
});


const PORT = process.env.PORT || 4000;
app.listen(PORT, () => {
  console.log(`FixMyIndia API running on port ${PORT}`);
});

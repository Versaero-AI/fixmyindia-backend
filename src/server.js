// src/server.js
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const path = require('path');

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
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// Serve uploaded files (GET http://IP:PORT/files/<filename>)
app.use('/files', express.static(path.join(__dirname, '..', 'uploads')));

app.get('/', (req, res) => {
  res.json({ status: 'ok', service: 'FixMyIndia API' });
});

// Public / auth
app.use('/auth', authRoutes);

// Core app
app.use('/posts', postRoutes);
app.use('/users', userRoutes);
app.use('/votes', voteRoutes);
app.use('/comments', commentRoutes);
app.use('/follow', followRoutes);
app.use('/chat', chatRoutes);

// Storage
app.use('/storage', storageRoutes);

// Moderation / govt / support / admin
app.use('/moderation', moderationRoutes);
app.use('/govt', govtRoutes);
app.use('/support', supportRoutes);
app.use('/admin', adminRoutes);

// Notifications
app.use('/notifications', notificationRoutes);
app.use('/whatsapp', whatsappRoutes);
app.use('/devices', deviceRoutes);

// init WhatsApp on startup
whatsapp.init().catch(err => {
  console.error('WhatsApp init error:', err);
});


const PORT = process.env.PORT || 4000;
app.listen(PORT, () => {
  console.log(`FixMyIndia API running on port ${PORT}`);
});

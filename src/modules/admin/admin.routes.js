// src/modules/admin/admin.routes.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired, requireRole } = require('../../middleware/auth');

// All routes here are admin-only
router.use(authRequired, requireRole('admin'));

// GET /admin/users?role=&status=&q=&limit=&offset=
router.get('/users', async (req, res) => {
  const {
    role,
    status,
    q,
    limit = 50,
    offset = 0
  } = req.query;

  const where = {};

  if (role) where.role = role;
  if (status) where.status = status;

  if (q) {
    where.OR = [
      { phone: { contains: q } },
      { username: { contains: q, mode: 'insensitive' } },
      { displayName: { contains: q, mode: 'insensitive' } }
    ];
  }

  try {
    const users = await prisma.user.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: Number(limit),
      skip: Number(offset),
      select: {
        id: true,
        phone: true,
        username: true,
        displayName: true,
        role: true,
        status: true,
        createdAt: true
      }
    });

    res.json(users);
  } catch (err) {
    console.error('Error listing users:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /admin/users/:id/role  { role }
router.post('/users/:id/role', async (req, res) => {
  const userId = req.params.id;
  const { role } = req.body;

  const allowed = ['user', 'support', 'moderator', 'govt', 'admin'];
  if (!role || !allowed.includes(role)) {
    return res.status(400).json({ error: 'Invalid role' });
  }

  try {
    const user = await prisma.user.update({
      where: { id: userId },
      data: { role }
    });

    res.json(user);
  } catch (err) {
    console.error('Error updating user role:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /admin/users/:id/status  { status }
router.post('/users/:id/status', async (req, res) => {
  const userId = req.params.id;
  const { status } = req.body;

  const allowed = ['active', 'banned', 'suspended', 'disabled', 'deleted'];
  if (!status || !allowed.includes(status)) {
    return res.status(400).json({ error: 'Invalid status' });
  }

  try {
    const user = await prisma.user.update({
      where: { id: userId },
      data: {
        status,
        disabledAt: status === 'disabled' ? new Date() : null,
        deletedAt: status === 'deleted' ? new Date() : null
      }
    });

    res.json(user);
  } catch (err) {
    console.error('Error updating user status:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;

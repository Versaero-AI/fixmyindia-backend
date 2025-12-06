// src/middleware/auth.js
const jwt = require('jsonwebtoken');
const prisma = require('../config/prisma');

// ✅ Main Auth Guard
async function authRequired(req, res, next) {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const token = authHeader.split(' ')[1];

  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    // payload = { id, phone, roles }

    // ✅ Fetch fresh user from DB to check status
    const user = await prisma.user.findUnique({
      where: { id: payload.id },
      select: {
        id: true,
        phone: true,
        role: true,
        status: true
      }
    });

    if (!user) {
      return res.status(401).json({ error: 'User not found' });
    }

    // ✅ Block banned / deleted / disabled users globally
    if (['banned', 'deleted'].includes(user.status)) {
      return res.status(403).json({ error: 'Account permanently blocked' });
    }

    if (user.status === 'disabled') {
      return res.status(403).json({ error: 'Account temporarily disabled' });
    }

    // ✅ Attach clean user object to request
    req.user = {
      id: user.id,
      phone: user.phone,
      role: user.role,
      roles: payload.roles // from token (for backward compatibility)
    };

    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

// ✅ Require EXACT role
function requireRole(role) {
  return (req, res, next) => {
    if (!req.user || req.user.role !== role) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    next();
  };
}

// ✅ Require ANY role in list
function requireAnyRole(roles = []) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    next();
  };
}

// ✅ Require NOT a normal user (staff only)
function requireStaff(req, res, next) {
  if (!req.user || ['user'].includes(req.user.role)) {
    return res.status(403).json({ error: 'Staff only' });
  }
  next();
}

module.exports = {
  authRequired,
  requireRole,
  requireAnyRole,
  requireStaff
};

// src/middleware/auth.js
const jwt = require('jsonwebtoken');
const prisma = require('../config/prisma');

// Helper to extract user id from token payload (supports both sub and id)
function extractUserIdFromPayload(payload) {
  if (!payload) return null;
  return payload.sub || payload.id || null;
}

// ✅ Normal auth: blocks disabled / banned / deleted users
async function authRequired(req, res, next) {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const token = authHeader.split(' ')[1];

  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    const userId = extractUserIdFromPayload(payload);

    if (!userId) {
      return res.status(401).json({ error: 'Invalid token payload' });
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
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

    if (['banned', 'deleted'].includes(user.status)) {
      return res.status(403).json({ error: 'Account permanently blocked' });
    }

    if (user.status === 'disabled') {
      return res.status(403).json({ error: 'Account temporarily disabled' });
    }

    req.user = {
      id: user.id,
      phone: user.phone,
      role: user.role,
      roles: Array.isArray(payload.roles) ? payload.roles : []
    };

    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

// ✅ Special auth: allows disabled users ONLY for enable flow
async function authAllowDisabled(req, res, next) {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const token = authHeader.split(' ')[1];

  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    const userId = extractUserIdFromPayload(payload);

    if (!userId) {
      return res.status(401).json({ error: 'Invalid token payload' });
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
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

    if (['banned', 'deleted'].includes(user.status)) {
      return res.status(403).json({ error: 'Account permanently blocked' });
    }

    // disabled is allowed here
    req.user = {
      id: user.id,
      phone: user.phone,
      role: user.role,
      roles: Array.isArray(payload.roles) ? payload.roles : []
    };

    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

// Role helpers
function requireRole(role) {
  return (req, res, next) => {
    if (!req.user || req.user.role !== role) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    next();
  };
}

function requireAnyRole(roles = []) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    next();
  };
}

function requireStaff(req, res, next) {
  if (!req.user || ['user'].includes(req.user.role)) {
    return res.status(403).json({ error: 'Staff only' });
  }
  next();
}

async function requireKycVerified(req, res, next) {
  try {
    if (!req.user || !req.user.id) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      include: { kyc: true }
    });

    if (!user) {
      return res.status(401).json({ error: 'User not found' });
    }

    // no KYC or not verified → block
    if (!user.kyc || user.kyc.status !== 'verified') {
      return res.status(403).json({
        error: 'KYC verification required to perform this action'
      });
    }

    next();
  } catch (err) {
    console.error('Error in requireKycVerified middleware:', err);
    res.status(500).json({ error: 'Server error' });
  }
}

module.exports = {
  authRequired,
  authAllowDisabled,
  requireRole,
  requireAnyRole,
  requireStaff,
  requireKycVerified
};

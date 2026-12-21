// src/middleware/auth.js
const jwt = require('jsonwebtoken');
const prisma = require('../config/prisma');
const log = require('../lib/logger');
const { getSetting } = require('../lib/platformConfig');

// Helper to extract user id from token payload (supports both sub and id)
function extractUserIdFromPayload(payload) {
  if (!payload) return null;
  return payload.sub || payload.id || null;
}

// Build the roles array from the DB role (single source of truth).
// Do NOT trust payload.roles — tokens live 30d and role changes must apply
// immediately (e.g. an admin demoted mid-session must lose ADMIN at once).
function rolesFromDbRole(role) {
  const roles = ['USER'];
  if (role === 'moderator') roles.push('MODERATOR');
  if (role === 'support') roles.push('SUPPORT');
  if (role === 'govt') roles.push('GOVT');
  if (role === 'admin') roles.push('MODERATOR', 'SUPPORT', 'GOVT', 'ADMIN');
  return roles;
}

// ✅ Normal auth: blocks disabled / banned / deleted / suspended users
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

    if (user.status === 'suspended') {
      return res.status(403).json({ error: 'Account suspended' });
    }

    if (user.status === 'disabled') {
      return res.status(403).json({ error: 'Account temporarily disabled' });
    }

    req.user = {
      id: user.id,
      phone: user.phone,
      role: user.role,
      roles: rolesFromDbRole(user.role)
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

    // The enable flow exists for disabled accounts only — suspended users
    // must not slip through this relaxed middleware either.
    if (user.status === 'suspended') {
      return res.status(403).json({ error: 'Account suspended' });
    }

    // disabled is allowed here
    req.user = {
      id: user.id,
      phone: user.phone,
      role: user.role,
      roles: rolesFromDbRole(user.role)
    };

    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

// ✅ Optional auth: populates req.user when a valid Bearer token is present,
// otherwise leaves req.user null and continues. Used by endpoints that serve
// both anonymous and authenticated callers (e.g. public post/profile reads)
// where the caller's identity only ever GRANTS extra visibility, never less.
// Invalid/expired/blocked tokens are treated as anonymous — this middleware
// never rejects a request.
async function optionalAuth(req, res, next) {
  req.user = req.user || null;
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return next();

  try {
    const payload = jwt.verify(authHeader.split(' ')[1], process.env.JWT_SECRET);
    const userId = extractUserIdFromPayload(payload);
    if (!userId) return next();

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, phone: true, role: true, status: true }
    });
    if (!user) return next();
    if (['banned', 'deleted', 'suspended', 'disabled'].includes(user.status)) return next();

    req.user = {
      id: user.id,
      phone: user.phone,
      role: user.role,
      roles: rolesFromDbRole(user.role)
    };
  } catch (err) {
    // invalid token → treat as anonymous
  }
  return next();
}

// Role helpers
// Case-insensitive: callers pass either DB values ('admin') or token-style
// values ('MODERATOR'); req.user.role always holds the lowercase DB value.
function requireRole(role) {
  const wanted = String(role).toLowerCase();
  return (req, res, next) => {
    if (!req.user || String(req.user.role).toLowerCase() !== wanted) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    next();
  };
}

function requireAnyRole(roles = []) {
  const wanted = roles.map((r) => String(r).toLowerCase());
  return (req, res, next) => {
    if (!req.user || !wanted.includes(String(req.user.role).toLowerCase())) {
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

    // A disabled KYC policy removes the verification gate without deleting
    // existing identity records or changing their verification history.
    const kycEnabled = await getSetting('kyc_enabled', true);
    if (kycEnabled === false) return next();
    if (kycEnabled !== true) {
      return res.status(503).json({ error: 'KYC policy is unavailable' });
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
    log.error({ mod: 'auth-mw' }, 'Error in requireKycVerified middleware:', err);
    res.status(500).json({ error: 'Server error' });
  }
}

module.exports = {
  authRequired,
  authAllowDisabled,
  optionalAuth,
  requireRole,
  requireAnyRole,
  requireStaff,
  requireKycVerified
};

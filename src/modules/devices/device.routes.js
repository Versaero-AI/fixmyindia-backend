// src/modules/devices/device.routes.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired } = require('../../middleware/auth');
const { boundedText, LIMITS } = require('../../lib/validators');
const { isUniqueViolation, isRecordMissing } = require('../../lib/prismaErrors');
const log = require('../../lib/logger');

function deviceView(device) {
  if (!device) return device;
  const { pushToken, ...safe } = device;
  return safe;
}

/**
 * POST /devices/register
 * body: { deviceId, clientId?, deviceLabel?, capabilities? }
 *
 * DB-02 (Phase 2): the old `upsert` keyed on the CLIENT-supplied `deviceId`
 * reassigned `userId` with no ownership check, so any authenticated user
 * could take over a victim's device row (breaking delivery-receipt
 * attribution and locking the victim out of their own unregister). The rule
 * now is:
 *   - row owned by the caller  → update (same-owner re-register is
 *     idempotent, as before);
 *   - row owned by anyone else → 403, row untouched;
 *   - no row                   → create (a create/create race resolves via
 *     P2002 → re-check ownership, never a 500).
 */
router.post('/register', authRequired, async (req, res) => {
  const userId = req.user.id;
  const { deviceId, clientId, deviceLabel, capabilities } = req.body || {};

  if (!deviceId) {
    return res.status(400).json({ error: 'deviceId is required' });
  }
  // API-03 caps: these fields are stored verbatim and echoed back to staff
  // views; capabilities stays an unvalidated Json (shape is client-defined
  // and only read, never interpreted server-side).
  const idErr = boundedText(deviceId, { min: 1, max: LIMITS.deviceId, name: 'deviceId' });
  if (idErr) return res.status(400).json({ error: idErr });
  const clientErr = boundedText(clientId, { max: LIMITS.clientId, name: 'clientId', required: false });
  if (clientErr) return res.status(400).json({ error: clientErr });
  const labelErr = boundedText(deviceLabel, { max: LIMITS.deviceLabel, name: 'deviceLabel', required: false });
  if (labelErr) return res.status(400).json({ error: labelErr });

  const now = new Date();
  const patch = {
    clientId: clientId ?? null,
    deviceLabel: deviceLabel ?? null,
    capabilities: capabilities ?? null,
    lastSeenAt: now,
    connected: true
  };

  try {
    // 1) Same-owner fast path: only a row WE own can be updated, so the
    //    update itself is the ownership check (no read-then-write window).
    const owned = await prisma.device.updateMany({
      where: { id: deviceId, userId },
      data: patch
    });
    if (owned.count === 1) {
      const device = await prisma.device.findUnique({ where: { id: deviceId } });
      return res.json({ ok: true, device: deviceView(device) });
    }

    // 2) No row of ours matches: either the id is free or it belongs to
    //    somebody else. Distinguish before touching anything.
    const existing = await prisma.device.findUnique({ where: { id: deviceId } });
    if (existing) {
      return res.status(403).json({
        error: 'Device is registered to another account'
      });
    }

    // 3) Free id → create.
    try {
      const device = await prisma.device.create({
        data: { id: deviceId, userId, ...patch }
      });
      return res.json({ ok: true, device: deviceView(device) });
    } catch (createErr) {
      // Race: another request claimed this id between our check and create.
      if (isUniqueViolation(createErr)) {
        const winner = await prisma.device.findUnique({ where: { id: deviceId } });
        if (winner && winner.userId === userId) {
          // Ours after all — converge on the update.
          const device = await prisma.device.update({
            where: { id: deviceId },
            data: patch
          });
          return res.json({ ok: true, device: deviceView(device) });
        }
        return res.status(403).json({
          error: 'Device is registered to another account'
        });
      }
      throw createErr;
    }
  } catch (err) {
    if (isRecordMissing(err)) {
      // Malformed id that cannot name a row (P2023) — nothing to update and
      // nothing that could ever have been created under it.
      return res.status(400).json({ error: 'deviceId has an invalid format' });
    }
    log.error({ mod: 'device', reqId: req.id }, 'Device register error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// POST /devices/push-token { deviceId, pushToken, platform }
// The device row must already belong to the authenticated account. A unique
// token constraint prevents one FCM token being claimed by two accounts.
router.post('/push-token', authRequired, async (req, res) => {
  const userId = req.user.id;
  const { deviceId, pushToken, platform } = req.body || {};
  const idErr = boundedText(deviceId, { min: 1, max: LIMITS.deviceId, name: 'deviceId' });
  if (idErr) return res.status(400).json({ error: idErr });
  const tokenErr = boundedText(pushToken, { min: 20, max: 4096, name: 'pushToken' });
  if (tokenErr) return res.status(400).json({ error: tokenErr });
  if (!['android', 'ios', 'web'].includes(platform)) {
    return res.status(400).json({ error: 'platform must be android, ios or web' });
  }

  try {
    const result = await prisma.device.updateMany({
      where: { id: deviceId, userId },
      data: { pushToken: pushToken.trim(), pushPlatform: platform, pushTokenUpdatedAt: new Date() }
    });
    if (result.count !== 1) return res.status(404).json({ error: 'Registered device not found' });
    return res.json({ ok: true });
  } catch (err) {
    if (isUniqueViolation(err)) return res.status(409).json({ error: 'Push token is already registered to another device' });
    if (isRecordMissing(err)) return res.status(400).json({ error: 'deviceId has an invalid format' });
    log.error({ mod: 'device', reqId: req.id }, 'Push token registration failed:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// POST /devices/push-token/unregister { deviceId }
router.post('/push-token/unregister', authRequired, async (req, res) => {
  const userId = req.user.id;
  const { deviceId } = req.body || {};
  const idErr = boundedText(deviceId, { min: 1, max: LIMITS.deviceId, name: 'deviceId' });
  if (idErr) return res.status(400).json({ error: idErr });
  try {
    await prisma.device.updateMany({
      where: { id: deviceId, userId },
      data: { pushToken: null, pushPlatform: null, pushTokenUpdatedAt: null }
    });
    return res.json({ ok: true });
  } catch (err) {
    if (isRecordMissing(err)) return res.status(400).json({ error: 'deviceId has an invalid format' });
    log.error({ mod: 'device', reqId: req.id }, 'Push token unregister failed:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// POST /devices/unregister { deviceId }
// Semantics preserved (DB-02): scoped by (id, userId), so the OWNER clears
// the row and a non-owner attempt is a harmless no-op — it neither flips
// `connected` nor leaks whether the id exists.
router.post('/unregister', authRequired, async (req, res) => {
  const userId = req.user.id;
  const { deviceId } = req.body || {};
  if (!deviceId) return res.status(400).json({ error: 'deviceId is required' });
  const idErr = boundedText(deviceId, { min: 1, max: LIMITS.deviceId, name: 'deviceId' });
  if (idErr) return res.status(400).json({ error: idErr });

  try {
    await prisma.device.updateMany({
      where: { id: deviceId, userId },
      data: { connected: false, lastSeenAt: new Date(), pushToken: null, pushPlatform: null, pushTokenUpdatedAt: null }
    });
    return res.json({ ok: true });
  } catch (err) {
    if (isRecordMissing(err)) {
      return res.status(400).json({ error: 'deviceId has an invalid format' });
    }
    log.error({ mod: 'device', reqId: req.id }, 'device unregister error', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;

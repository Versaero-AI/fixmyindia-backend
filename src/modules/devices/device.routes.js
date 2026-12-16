// src/modules/devices/device.routes.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired } = require('../../middleware/auth');
const { boundedText, LIMITS } = require('../../lib/validators');
const { isUniqueViolation, isRecordMissing } = require('../../lib/prismaErrors');
const log = require('../../lib/logger');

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
      return res.json({ ok: true, device });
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
      return res.json({ ok: true, device });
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
          return res.json({ ok: true, device });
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
      data: { connected: false, lastSeenAt: new Date() }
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

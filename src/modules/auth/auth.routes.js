// src/modules/auth/auth.routes.js
const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const prisma = require('../../config/prisma');
const whatsapp = require('../../services/whatsapp');
const { normalizePhone, generateOtp } = require('../../lib/otp');
const { issueOtp, verifyOtp, OtpStoreUnavailable } = require('../../lib/otpStore');
const { bodyLimit } = require('../../lib/validators');
const { withTimeout } = require('../../lib/withTimeout');
const metrics = require('../../lib/metrics');

// R-9 (Phase 2): OTP payloads are tiny ({ phone } / { phone, otp }); the
// global 10 MB JSON parser stays as the outer bound, these routes refuse
// oversized declared bodies with 413 before parsing matters.
const OTP_BODY_LIMIT = 4 * 1024;

// RES-03 (Phase 2 M3): the WhatsApp send has no internal bound (Baileys is
// created with `defaultQueryTimeoutMs: undefined`), so a stalled send would
// stall the HTTP request until the client gives up. The send is bounded here
// instead. Env-overridable so a slow bridge can be tuned without a redeploy;
// the default keeps the request comfortably inside any sane proxy timeout.
const OTP_SEND_TIMEOUT_MS = (() => {
  const raw = Number.parseInt(process.env.OTP_SEND_TIMEOUT_MS, 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 10 * 1000;
})();

// OBS-02 (Phase 2 M3): the two auth counters. Every label value is bounded
// to its documented set (C-19) so a new status/enum value can never grow the
// number of time series.
const OTP_KINDS = ['login', 'enable'];
const OTP_RESULTS = ['issued', 'throttled', 'store_unavailable', 'sent', 'fallback', 'failed'];
const LOGIN_RESULTS = ['success', 'invalid', 'expired', 'locked', 'blocked', 'store_unavailable', 'error'];

function countOtp(kind, result) {
  metrics.inc('auth_otp_total', {
    kind: metrics.bounded(kind, OTP_KINDS),
    result: metrics.bounded(result, OTP_RESULTS)
  }, 1);
}

function countLogin(result) {
  metrics.inc('auth_login_total', { result: metrics.bounded(result, LOGIN_RESULTS) }, 1);
}

// OTP persistence lives in src/lib/otpStore.js: Redis (shared, HMAC'd,
// atomic) in production, an identical process-local store in development.
// Every endpoint below fails CLOSED with 503 when the store is unavailable —
// it never falls back to a per-process store and never treats an unchecked
// code as verified.

// Only log OTPs outside production — logs are often shipped to third parties.
// The phone is ALWAYS masked (even in dev): the raw number is personal data
// (OBS-03/PRIV-07) and must never reach a log line. The OTP itself is echoed
// in development/test only — that line is the development delivery channel
// (no WhatsApp bridge in dev) and is asserted by the test suite; production
// never prints it.
const log = require('../../lib/logger');
const { safeUserView } = require('../../lib/userView');

function maskPhone(phone) {
  const s = String(phone || '');
  return s.length >= 4 ? `***${s.slice(-4)}` : '***';
}

function logFallbackOtp(kind, phone, otp) {
  if (process.env.NODE_ENV === 'production') {
    log.error({ mod: 'otp' }, `${kind} delivery failed for ${maskPhone(phone)} — OTP not logged (production)`);
    return;
  }
  log.info({ mod: 'otp' }, `(FALLBACK) ${kind} OTP for ${maskPhone(phone)}: ${otp}`);
}

/** Fail-closed response for an unusable OTP store (never a silent fallback). */
function storeUnavailable(res, err) {
  // OtpStoreUnavailable wraps every expected store failure (disconnect,
  // timeout, missing key material). Anything else is logged distinctly so an
  // unexpected bug is never mistaken for a Redis blip.
  const expected = err instanceof OtpStoreUnavailable;
  log.error({ mod: 'otp' }, 'store unavailable:', expected ? err.code : 'unexpected', err && err.name);
  return res.status(503).json({ error: 'Service temporarily unavailable' });
}

/**
 * RES-03: can the WhatsApp bridge actually deliver right now?
 * Only consulted in production, and only as a PRE-ISSUE check. Anything we
 * cannot prove (a throw, an unknown shape) counts as "not deliverable" — the
 * safe direction, because the alternative is telling a caller "OTP sent" for
 * a message that will never leave the process.
 */
function whatsappHealthy() {
  try {
    const status = whatsapp.getStatus();
    return !!status && status.connected !== false;
  } catch {
    return false;
  }
}

/** Honest, uniform refusal used when delivery is impossible (production). */
function refuseDeliveryDown(res, kind) {
  countOtp(kind, 'failed');
  log.error({ mod: 'otp' }, `${kind} request refused — WhatsApp bridge cannot deliver`);
  // Identical for EVERY number: the answer depends on the bridge only, never
  // on the account, so API-08's enumeration protection is preserved.
  return res.status(503).json({ error: 'OTP delivery failed. Please try again later.' });
}

/**
 * RES-03: attempt delivery with a hard time bound and report the TRUTH.
 *
 * @param {'login'|'enable'} kind
 * @param {string} phone
 * @param {string} otp
 * @returns {Promise<'sent'|'log'|'failed'>}
 *   'sent'   — the bridge accepted the message
 *   'log'    — dev/test: the fallback log line IS the delivery channel
 *              (masked phone + code, asserted by the suite; never production)
 *   'failed' — production: nothing was delivered, the caller must be told
 */
async function deliverOtp(kind, phone, otp) {
  try {
    const sent = await withTimeout(
      whatsapp.sendOtpViaWhatsApp(phone, otp),
      OTP_SEND_TIMEOUT_MS,
      'otp-send'
    );
    if (sent) {
      countOtp(kind, 'sent');
      return 'sent';
    }
  } catch (err) {
    // Baileys errors (and their stacks) can embed the jid, i.e. the RAW phone
    // digits — log only the code and the error NAME, never the message (OBS-03).
    log.error({ mod: 'auth' }, `WA ${kind} OTP send failed:`, err && err.code, err && err.name);
  }

  // Delivery did NOT happen.
  logFallbackOtp(kind.toUpperCase(), phone, otp);
  if (process.env.NODE_ENV === 'production') {
    countOtp(kind, 'failed');
    return 'failed';
  }
  countOtp(kind, 'fallback');
  return 'log';
}

function issueToken(user) {
  const roles = ['USER'];
  if (user.role === 'moderator') roles.push('MODERATOR');
  if (user.role === 'support') roles.push('SUPPORT');
  if (user.role === 'govt') roles.push('GOVT');
  if (user.role === 'admin') {
    roles.push('MODERATOR', 'SUPPORT', 'GOVT', 'ADMIN');
  }
  // PRIV-07 (Phase 2 M3): the phone number is personal data and no server
  // code reads it back from the token (grep-verified: every consumer uses
  // `sub`/`id` and rebuilds roles from the DB), so it is no longer carried in
  // a credential that outlives the session for 30 days.
  return jwt.sign(
    { id: user.id, roles },
    process.env.JWT_SECRET,
    { expiresIn: '30d' }
  );
}

// Look up by normalized phone first, then by the raw input — legacy rows may
// store "+91..." / "0..." formats, and we must not create a duplicate account.
function findUserByPhone(phone, rawPhone) {
  return prisma.user.findFirst({
    where: { phone: { in: [phone, rawPhone].filter(Boolean) } }
  });
}

// Race-safe find-or-create (Phase 2 finding DB-03): two concurrent first
// logins for the same number both miss the find and both attempt to create.
// The loser gets P2002 (User.phone is @unique) and RE-FETCHES the winner's
// row instead of failing the login with a 500. `client` is injectable so the
// race path is unit-testable without a real database.
async function findOrCreateUserByPhone(phone, rawPhone, client = prisma, username = null) {
  const where = { phone: { in: [phone, rawPhone].filter(Boolean) } };

  const existing = await client.user.findFirst({ where });
  if (existing) return existing;

  try {
    return await client.user.create({
      data: {
        phone,
        displayName: `User${phone.slice(-4)}`,
        ...(username ? { username } : {}),
      }
    });
  } catch (err) {
    if (err && err.code === 'P2002') {
      // Another request created the row between our find and our create.
      const winner = await client.user.findFirst({ where });
      if (winner) return winner;
    }
    throw err;
  }
}

// ---------- LOGIN OTP FLOW ----------

// POST /auth/request-otp { phone }
router.post('/request-otp', bodyLimit(OTP_BODY_LIMIT), async (req, res) => {
  const phone = normalizePhone(req.body?.phone);
  if (!phone) {
    return res.status(400).json({ error: 'Invalid phone number' });
  }

  // RES-03: a bridge that is known to be down cannot deliver to ANY number,
  // so refuse before issuing — identically for every caller (no state oracle)
  // and never with a success body for a code that will not arrive.
  if (process.env.NODE_ENV === 'production' && !whatsappHealthy()) {
    return refuseDeliveryDown(res, 'login');
  }

  const otp = generateOtp();

  // Persist BEFORE attempting delivery: the code must be verifiable by any
  // instance, and the per-phone throttle must be applied atomically.
  let issued;
  try {
    issued = await issueOtp('login', phone, otp);
  } catch (err) {
    countOtp('login', 'store_unavailable');
    return storeUnavailable(res, err);
  }
  if (!issued.ok) {
    // Throttled: refuse instead of sending yet another message (and instead
    // of overwriting the code the user is about to type).
    countOtp('login', 'throttled');
    const retryAfter = Math.max(1, Math.ceil((issued.retryAfterMs || 0) / 1000));
    res.setHeader('Retry-After', String(retryAfter));
    return res.status(429).json({ error: 'Please wait before requesting another code' });
  }
  countOtp('login', 'issued');

  // Bounded, honest delivery (RES-03): in production a failed send answers
  // 503 instead of claiming success; in dev/test the fallback log line is
  // the delivery channel and the flow is unchanged.
  const outcome = await deliverOtp('login', phone, otp);
  if (outcome === 'failed') {
    return res.status(503).json({ error: 'OTP delivery failed. Please try again later.' });
  }

  res.json({ success: true });
});

// POST /auth/verify-otp { phone, otp }
router.post('/verify-otp', bodyLimit(OTP_BODY_LIMIT), async (req, res) => {
  const phone = normalizePhone(req.body?.phone);
  const otp = req.body?.otp != null ? String(req.body.otp).trim() : '';
  const requestedUsername = typeof req.body?.username === 'string'
    ? req.body.username.trim().toLowerCase()
    : '';

  if (!phone || !otp) {
    return res.status(400).json({ error: 'Phone & OTP required' });
  }

  // First-time accounts must claim an available public username before the
  // OTP is consumed. Existing users continue to sign in with phone + OTP.
  let existingAccount;
  try {
    existingAccount = await findUserByPhone(phone, req.body?.phone);
  } catch (err) {
    countLogin('error');
    log.error({ mod: 'auth', reqId: req.id, errorName: err?.name || 'UnknownError', errorCode: err?.code || 'unknown' }, 'Account lookup before sign-in failed');
    return res.status(500).json({ error: 'Server error' });
  }
  const needsUsername = !existingAccount?.username;
  if (needsUsername) {
    if (!requestedUsername || !/^[a-z0-9_]{3,20}$/.test(requestedUsername)) {
      return res.status(400).json({ error: 'New accounts need a username (3–20 lowercase letters, numbers or underscores).' });
    }
    try {
      const taken = await prisma.user.findUnique({ where: { username: requestedUsername }, select: { id: true } });
      if (taken) return res.status(409).json({ error: 'Username already taken' });
    } catch (err) {
      log.error({ mod: 'auth', reqId: req.id, errorName: err?.name || 'UnknownError', errorCode: err?.code || 'unknown' }, 'Username lookup before sign-in failed');
      return res.status(500).json({ error: 'Server error' });
    }
  }

  let result;
  try {
    result = await verifyOtp('login', phone, otp);
  } catch (err) {
    // Fail CLOSED: an unreachable store must never look like a wrong code
    // (that would let a caller burn the attempt budget) nor like a pass.
    countLogin('store_unavailable');
    return storeUnavailable(res, err);
  }

  if (!result.ok) {
    if (result.reason === 'expired') {
      countLogin('expired');
      return res.status(400).json({ error: 'OTP expired, please request a new one' });
    }
    if (result.reason === 'locked') {
      countLogin('locked');
      return res.status(429).json({ error: 'Too many wrong attempts, please request a new OTP' });
    }
    countLogin('invalid');
    return res.status(400).json({ error: 'Invalid OTP' });
  }

  // Race-safe: concurrent first logins converge on exactly one User row
  // (DB-03) instead of one request failing with a 500.
  let user;
  try {
    user = await findOrCreateUserByPhone(phone, req.body?.phone, prisma, existingAccount ? null : requestedUsername);
    if (existingAccount && needsUsername) {
      user = await prisma.user.update({
        where: { id: existingAccount.id },
        data: { username: requestedUsername },
      });
    }
  } catch (err) {
    if (err?.code === 'P2002') {
      return res.status(409).json({ error: 'Username already taken. Choose another username.' });
    }
    // OBS-02: an unexpected failure is a signal, not a silent 500 — count it
    // and rethrow so the documented 500 path (global handler) is unchanged.
    countLogin('error');
    throw err;
  }

  if (['banned', 'deleted'].includes(user.status)) {
    countLogin('blocked');
    return res.status(403).json({ error: 'Account blocked. Contact support.' });
  }

  if (user.status === 'suspended') {
    countLogin('blocked');
    return res.status(403).json({ error: 'Account suspended' });
  }

  if (user.status === 'disabled') {
    countLogin('blocked');
    return res.status(403).json({
      error: 'Account temporarily disabled. Use re-enable flow.'
    });
  }

  countLogin('success');
  res.json({ token: issueToken(user), user: safeUserView(user) });
});

// ---------- RE-ENABLE FLOW (FOR DISABLED ACCOUNTS) ----------

// POST /auth/enable-request-otp { phone }
//
// API-08 (Phase 2): this endpoint used to answer 404 (unknown phone),
// 400 (account not disabled) or 403 (banned) BEFORE issuing anything —
// an account-existence-and-state oracle. The response is now constant:
// every syntactically valid number gets the same `200 { success: true }`,
// and the per-number OTP throttle runs for ALL numbers (it used to apply
// only after the existence check). State is revealed only POST-OTP in
// /auth/enable-verify, which the caller can only reach by receiving the
// code — and the code is delivered ONLY for `disabled` accounts, so the
// flow stays meaningful for its legitimate users while unknown/active/
// banned numbers are indistinguishable from the outside.
router.post('/enable-request-otp', bodyLimit(OTP_BODY_LIMIT), async (req, res) => {
  const phone = normalizePhone(req.body?.phone);
  if (!phone) {
    return res.status(400).json({ error: 'Invalid phone number' });
  }

  // RES-03: same pre-issue refusal as the login flow. It depends only on the
  // bridge, never on the number or the account, so the constant-response
  // guarantee of API-08 (every valid number answers identically) holds.
  if (process.env.NODE_ENV === 'production' && !whatsappHealthy()) {
    return refuseDeliveryDown(res, 'enable');
  }

  const otp = generateOtp();

  // Issue (and throttle) FIRST, for every number — uniform cost and
  // uniform 429/503 outcomes regardless of account state.
  let issued;
  try {
    issued = await issueOtp('enable', phone, otp);
  } catch (err) {
    countOtp('enable', 'store_unavailable');
    return storeUnavailable(res, err);
  }
  if (!issued.ok) {
    countOtp('enable', 'throttled');
    const retryAfter = Math.max(1, Math.ceil((issued.retryAfterMs || 0) / 1000));
    res.setHeader('Retry-After', String(retryAfter));
    return res.status(429).json({ error: 'Please wait before requesting another code' });
  }
  countOtp('enable', 'issued');

  // Delivery decision only — never reflected in the response. Lookup errors
  // must not turn into a distinguishable status either: an unexpected DB
  // failure is logged and treated as "no delivery" (the caller still gets
  // the constant 200; enable-verify will fail closed for them).
  let shouldDeliver = false;
  try {
    const user = await findUserByPhone(phone, req.body?.phone);
    shouldDeliver = !!user && user.status === 'disabled';
  } catch (err) {
    log.error({ mod: 'auth', reqId: req.id }, 'enable-request-otp lookup failed:', err);
  }

  if (shouldDeliver) {
    // RES-03, deliberate asymmetry with the login flow (documented in the M3
    // log): after the pre-issue check the bridge was healthy, so a per-number
    // failure here is indistinguishable from "this number cannot receive
    // WhatsApp". Answering 503 would tell the caller whether the account is
    // disabled (only disabled numbers ever attempt a send) — reopening the
    // API-08 oracle. The failure is therefore still reported as a 200
    // (constant shape) AND counted as auth_otp_total{kind="enable",
    // result="failed"} so the gap is visible on the dashboard.
    await deliverOtp('enable', phone, otp);
  }

  res.json({ success: true });
});

// POST /auth/enable-verify { phone, otp }
router.post('/enable-verify', bodyLimit(OTP_BODY_LIMIT), async (req, res) => {
  const phone = normalizePhone(req.body?.phone);
  const otp = req.body?.otp != null ? String(req.body.otp).trim() : '';

  if (!phone || !otp) {
    return res.status(400).json({ error: 'Phone & OTP required' });
  }

  let result;
  try {
    result = await verifyOtp('enable', phone, otp);
  } catch (err) {
    return storeUnavailable(res, err);
  }

  if (!result.ok) {
    if (result.reason === 'expired') {
      return res.status(400).json({ error: 'OTP expired, please request a new one' });
    }
    if (result.reason === 'locked') {
      return res.status(429).json({ error: 'Too many wrong attempts, please request a new OTP' });
    }
    return res.status(400).json({ error: 'Invalid OTP' });
  }

  let user = await findUserByPhone(phone, req.body?.phone);

  if (!user) {
    return res.status(404).json({ error: 'User not found' });
  }

  if (['banned', 'deleted'].includes(user.status)) {
    return res.status(403).json({ error: 'Account blocked. Contact support.' });
  }

  // ✅ Re-enable here
  if (user.status !== 'disabled') {
    return res
      .status(400)
      .json({ error: 'Account is not disabled. Use normal login.' });
  }

  user = await prisma.user.update({
    where: { id: user.id },
    data: {
      status: 'active',
      disabledAt: null
    }
  });

  // After re-enabling, also log them in (issue fresh token)
  res.json({ success: true, token: issueToken(user), user: safeUserView(user) });
});

// ---------- SIMPLE INFO ----------

router.get('/me', (req, res) => {
  res.json({
    message: 'Use Authorization: Bearer <token> with protected endpoints.'
  });
});

module.exports = router;
// Exported for unit tests (DB-03 race path) — the router itself is unchanged.
module.exports.findOrCreateUserByPhone = findOrCreateUserByPhone;

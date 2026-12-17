// src/middleware/rateLimit.js
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const { redisFailFast, withTimeout } = require('../lib/redis');
const log = require('../lib/logger');
const metrics = require('../lib/metrics');

// Upper bound on a single rate-limit round trip before we give up and fail
// closed (see RedisRateStore.increment).
const STORE_TIMEOUT_MS = 1000;

// ---------------------------------------------------------------------------
// OBS-02 (Phase 2 M3): `rate_limit_decisions_total{limiter,verdict}`.
//
//   allowed     — the request fit inside its budget and was handed to the route
//   throttled   — over budget; the limiter answered 429
//   fail_closed — the Redis store could not count, so the client was assumed
//                 over budget. That path still flows through the throttled
//                 handler (429), so `fail_closed` is a SUBSET of `throttled` —
//                 documented deliberately: it is the alarm that says "the
//                 limiter is refusing everything", not a third exclusive bucket.
//
// `limiter` is the store name (bounded to the 17 known limiters) and
// `verdict` to the three values above — C-19: no caller-supplied label can
// ever create an unbounded number of series.
// ---------------------------------------------------------------------------
const LIMITER_NAMES = [
  'sensitive', 'auth', 'otp-request', 'ws-ticket', 'moderation', 'support',
  'devices', 'whatsapp', 'users', 'report', 'vote-write', 'comment-write',
  'follow-write', 'chat-write', 'post-write', 'govt-write', 'notification-write'
];
const VERDICTS = ['allowed', 'throttled', 'fail_closed'];

function countDecision(limiter, verdict) {
  metrics.inc('rate_limit_decisions_total', {
    limiter: metrics.bounded(limiter, LIMITER_NAMES),
    verdict: metrics.bounded(verdict, VERDICTS)
  }, 1);
}

/**
 * The limiter's own 429 answer, instrumented. Mirrors express-rate-limit's
 * default handler byte for byte (same status code, same message object, same
 * "never write twice" guard) — only the metric is added, so existing 429
 * contracts and their draft-7 headers are untouched.
 */
function throttledHandler(limiter) {
  return async (req, res, next, options) => {
    countDecision(limiter, 'throttled');
    res.status(options.statusCode);
    if (!res.writableEnded) res.send(options.message);
    void next;
  };
}

/**
 * Wrap a limiter so every pass-through is counted as `allowed`.
 *
 * The count happens in the `next` callback rather than before the call:
 * express-rate-limit only calls `next()` when the request fit the budget, so
 * a throttled request is never double-reported as allowed.
 *
 * express-rate-limit attaches `resetKey`/`getKey` (bound store methods) as
 * OWN properties of the middleware — tests and admin tooling call them. They
 * are copied across; `name`, `length` (Express uses arity to spot error
 * handlers) and `prototype` are deliberately NOT.
 */
function instrument(middleware, limiter) {
  const wrapped = function rateLimited(req, res, next) {
    return middleware(req, res, function countedNext(err) {
      if (err) return next(err);
      countDecision(limiter, 'allowed');
      return next();
    });
  };
  for (const prop of Object.getOwnPropertyNames(middleware)) {
    if (prop === 'name' || prop === 'length' || prop === 'prototype') continue;
    wrapped[prop] = middleware[prop];
  }
  return wrapped;
}

/**
 * Rate limiting is shared through Redis ONLY in production: multiple API
 * replicas must not each grant a full budget, and the counter must survive a
 * restart. Development and tests keep the library's per-process MemoryStore so
 * a local run (and the test suite) needs no Redis and never inherits counters
 * from a previous run.
 *
 * Set explicitly with NODE_ENV — there is deliberately no environment flag
 * that can switch production back to per-process counting.
 */
function redisRateLimitEnabled() {
  return process.env.NODE_ENV === 'production';
}

// Atomic INCR + window setup. Also repairs a key that lost its TTL (e.g. it
// was recreated by a decrement after expiring) so no counter can become
// immortal and silently over-count forever.
const INCR_SCRIPT = `
local c = redis.call('INCR', KEYS[1])
local t = redis.call('PTTL', KEYS[1])
if t < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  t = tonumber(ARGV[1])
end
return {c, t}
`;

/**
 * express-rate-limit v8 store backed by Redis.
 *
 * One instance PER limiter (the library rejects a shared instance) with its
 * own key prefix, so `/admin`, `/storage`, auth and WS-ticket counters never
 * interact.
 *
 * Failure policy: FAIL CLOSED. If Redis is unreachable or slower than
 * STORE_TIMEOUT_MS, `increment` does not throw and does not let the request
 * through — it reports the client as over budget, which makes
 * express-rate-limit answer 429. The library itself would otherwise log
 * "error from store, allowing request without rate-limiting" (passOnStoreError)
 * or bubble a 500; neither is acceptable for an auth/admin/upload limiter.
 */
class RedisRateStore {
  /**
   * @param {string} name unique limiter name, used as the key prefix
   * @param {{windowMs?: number, limit?: number, client?: object}} [opts]
   */
  constructor(name, { windowMs = 60 * 1000, limit = 1, client = redisFailFast } = {}) {
    this.name = name;
    this.windowMs = windowMs;
    this.limit = limit;
    this.client = client;
    this.prefix = `rl:${name}:`;
    // Keys are shared across processes via Redis — NOT process-local.
    this.localKeys = false;
  }

  /** Called by express-rate-limit with its resolved config. */
  init(options) {
    if (Number.isFinite(options?.windowMs) && options.windowMs > 0) {
      this.windowMs = options.windowMs;
    }
    if (typeof options?.limit === 'number' && options.limit > 0) {
      this.limit = options.limit;
    }
  }

  /**
   * @returns {Promise<{totalHits: number, resetTime: Date}>}
   */
  async increment(key) {
    try {
      const res = await withTimeout(
        this.client.eval(INCR_SCRIPT, 1, this.prefix + key, String(this.windowMs)),
        STORE_TIMEOUT_MS,
        'rate-limit'
      );
      const hits = Number(res && res[0]);
      let ttl = Number(res && res[1]);
      // A malformed reply must not be mistaken for "0 hits so far".
      if (!Number.isFinite(hits) || hits < 1 || hits !== Math.round(hits)) {
        throw new Error('invalid rate-limit reply');
      }
      if (!Number.isFinite(ttl) || ttl <= 0) ttl = this.windowMs;
      return { totalHits: hits, resetTime: new Date(Date.now() + ttl) };
    } catch (err) {
      // FAIL CLOSED: cannot count => assume the budget is exhausted.
      // The Redis client already logs connection errors; this covers the
      // slow/stalled case, throttled so a Redis outage cannot flood the log.
      countDecision(this.name, 'fail_closed');
      this.warnFailClosed(err);
      return {
        totalHits: this.limit + 1,
        resetTime: new Date(Date.now() + this.windowMs)
      };
    }
  }

  /** Log a fail-closed decision at most once per 30s per limiter. */
  warnFailClosed(err) {
    const now = Date.now();
    if (now - (this.lastFailLogAt || 0) < 30 * 1000) return;
    this.lastFailLogAt = now;
    log.warn(
      { mod: 'ratelimit', limiter: this.name },
      'rate-limit store unavailable — failing closed (HTTP 429)',
      err && err.code,
      err && err.name
    );
  }

  /**
   * Used only with skipFailedRequests/skipSuccessfulRequests (not enabled
   * here). Best effort on purpose: a lost decrement over-counts, which is the
   * safe direction; a thrown error would fail the request for no reason.
   */
  async decrement(key) {
    try {
      await withTimeout(this.client.decr(this.prefix + key), STORE_TIMEOUT_MS, 'rate-limit');
    } catch {
      /* over-counting is safe */
    }
  }

  /** Clear one client's counter. Best effort (used by tests/admin tooling). */
  async resetKey(key) {
    try {
      await withTimeout(this.client.del(this.prefix + key), STORE_TIMEOUT_MS, 'rate-limit');
    } catch {
      /* a stuck counter only delays that client */
    }
  }
}

/**
 * Build the limiter set. A factory (rather than module-level constants) so
 * each limiter gets its OWN store instance — express-rate-limit throws
 * ERR_ERL_STORE_REUSE when one instance is shared — and so tests can build a
 * set under a chosen NODE_ENV.
 */
function buildLimiters() {
  const store = (name, windowMs, limit) =>
    redisRateLimitEnabled() ? new RedisRateStore(name, { windowMs, limit }) : undefined;

  const opts = (name, windowMs, limit) => {
    const s = store(name, windowMs, limit);
    // The instrumented 429 handler is installed in BOTH modes: a throttled
    // decision is part of the metrics pack no matter which store counted it.
    const handler = throttledHandler(name);
    return s ? { store: s, handler } : { handler };
  };

  // Generic limiter for sensitive-but-not-auth endpoints (KYC, uploads, admin...)
  const sensitiveLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    limit: 30,
    standardHeaders: 'draft-7', // RateLimit headers (RFC draft-7)
    legacyHeaders: false,
    message: { error: 'Too many requests, please try again later.' },
    ...opts('sensitive', 15 * 60 * 1000, 30)
  });

  // WebSocket ticket issuance (POST /users/ws-ticket). Tickets are short-lived
  // bearer credentials, so keep issuance bounded per IP — a legitimate client
  // needs at most a handful per minute (a ticket lives 30s and is single-use).
  const wsTicketLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 60,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many ticket requests, please try again later.' },
    ...opts('ws-ticket', 60 * 1000, 60)
  });

  // Auth endpoints (login OTP, verify, re-enable flow)
  // README spec: 5 requests per minute per IP
  const authLimiter = rateLimit({
    windowMs: 60 * 1000, // 1 minute
    limit: 5,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many authentication attempts, please try again later.' },
    ...opts('auth', 60 * 1000, 5)
  });

  // OTP generation is more expensive (sends a WhatsApp message) — tighter limit
  const otpRequestLimiter = rateLimit({
    windowMs: 5 * 60 * 1000, // 5 minutes
    limit: 3,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many OTP requests, please wait a few minutes.' },
    ...opts('otp-request', 5 * 60 * 1000, 3)
  });

  // ---------------------------------------------------------------------------
  // Phase 2 (API-07): mounts for the previously unlimited surfaces.
  // All IP-keyed; all share the same fail-closed Redis store in production.
  // ---------------------------------------------------------------------------

  // Moderation surface: report creation is the abuse hotspot (PRIV-03/DB-04);
  // queue reads and resolves ride along. 60/min/IP is far above any human
  // moderator's rate and far below report-spam rates.
  const moderationLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 60,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many moderation requests, please try again later.' },
    ...opts('moderation', 60 * 1000, 60)
  });

  // Support surface: ticket creation/replies (the write side of the budget).
  const supportLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 60,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many support requests, please try again later.' },
    ...opts('support', 60 * 1000, 60)
  });

  // Device registration: bounded Device-row creation even before the
  // ownership check (DB-02) decides the request.
  const deviceLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 30,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many device requests, please try again later.' },
    ...opts('devices', 60 * 1000, 30)
  });

  // Internal WhatsApp admin surface (QR/status/reset are sensitive ops).
  const whatsappLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 30,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many WhatsApp admin requests, please try again later.' },
    ...opts('whatsapp', 60 * 1000, 30)
  });

  // Light IP limiter for /users — covers the unauthenticated username
  // oracle (PRIV-08) and profile/key/block scraping without constraining a
  // normal logged-in client (a busy session stays well under 300/min).
  const usersLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 300,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many requests, please try again later.' },
    ...opts('users', 60 * 1000, 300)
  });

  // ---------------------------------------------------------------------------
  // Per-USER write budgets (authenticated, keyed by user id; IP fallback for
  // the impossible case of a request that passed auth without a user).
  // Mounted INSIDE the route files, after authRequired, so the key can be the
  // account rather than the address — one attacker account gets one budget.
  // ---------------------------------------------------------------------------
  const userKey = (req) =>
    req.user && req.user.id ? `u:${req.user.id}` : `ip:${ipKeyGenerator(req.ip)}`;

  const userWriteLimiter = (name, windowMs, limit) =>
    rateLimit({
      windowMs,
      limit,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      keyGenerator: userKey,
      message: { error: 'Too many requests, please slow down.' },
      ...opts(name, windowMs, limit)
    });

  // Report spam (PRIV-03): 10/min per user — reporting is a rare, deliberate
  // action; the queue dedupe (DB-04) makes anything above this pointless.
  const reportLimiter = userWriteLimiter('report', 60 * 1000, 10);

  // Content-write budgets: click/typing rates for humans, far below flood
  // rates. Each is shared by the write routes of its resource.
  const voteWriteLimiter = userWriteLimiter('vote-write', 60 * 1000, 120);
  const commentWriteLimiter = userWriteLimiter('comment-write', 60 * 1000, 60);
  const followWriteLimiter = userWriteLimiter('follow-write', 60 * 1000, 120);
  const chatWriteLimiter = userWriteLimiter('chat-write', 60 * 1000, 240);

  // The three remaining write surfaces named by API-07's affected list
  // (/posts, /govt, /notifications) — closing "every write endpoint has a
  // budget". Post creation is heavyweight and KYC-gated (10/min, same order
  // as report spam); govt status changes are staff actions (60/min);
  // notification mark-read is a batch client operation (120/min).
  const postWriteLimiter = userWriteLimiter('post-write', 60 * 1000, 10);
  const govtWriteLimiter = userWriteLimiter('govt-write', 60 * 1000, 60);
  const notificationWriteLimiter = userWriteLimiter('notification-write', 60 * 1000, 120);

  // Every limiter leaves the factory wrapped by `instrument()` so each
  // pass-through is counted (OBS-02). The names below are the store names —
  // they are the `limiter` label of rate_limit_decisions_total.
  return {
    sensitiveLimiter: instrument(sensitiveLimiter, 'sensitive'),
    authLimiter: instrument(authLimiter, 'auth'),
    otpRequestLimiter: instrument(otpRequestLimiter, 'otp-request'),
    wsTicketLimiter: instrument(wsTicketLimiter, 'ws-ticket'),
    moderationLimiter: instrument(moderationLimiter, 'moderation'),
    supportLimiter: instrument(supportLimiter, 'support'),
    deviceLimiter: instrument(deviceLimiter, 'devices'),
    whatsappLimiter: instrument(whatsappLimiter, 'whatsapp'),
    usersLimiter: instrument(usersLimiter, 'users'),
    reportLimiter: instrument(reportLimiter, 'report'),
    voteWriteLimiter: instrument(voteWriteLimiter, 'vote-write'),
    commentWriteLimiter: instrument(commentWriteLimiter, 'comment-write'),
    followWriteLimiter: instrument(followWriteLimiter, 'follow-write'),
    chatWriteLimiter: instrument(chatWriteLimiter, 'chat-write'),
    postWriteLimiter: instrument(postWriteLimiter, 'post-write'),
    govtWriteLimiter: instrument(govtWriteLimiter, 'govt-write'),
    notificationWriteLimiter: instrument(notificationWriteLimiter, 'notification-write')
  };
}

const {
  sensitiveLimiter,
  authLimiter,
  otpRequestLimiter,
  wsTicketLimiter,
  moderationLimiter,
  supportLimiter,
  deviceLimiter,
  whatsappLimiter,
  usersLimiter,
  reportLimiter,
  voteWriteLimiter,
  commentWriteLimiter,
  followWriteLimiter,
  chatWriteLimiter,
  postWriteLimiter,
  govtWriteLimiter,
  notificationWriteLimiter
} = buildLimiters();

module.exports = {
  sensitiveLimiter,
  authLimiter,
  otpRequestLimiter,
  wsTicketLimiter,
  moderationLimiter,
  supportLimiter,
  deviceLimiter,
  whatsappLimiter,
  usersLimiter,
  reportLimiter,
  voteWriteLimiter,
  commentWriteLimiter,
  followWriteLimiter,
  chatWriteLimiter,
  postWriteLimiter,
  govtWriteLimiter,
  notificationWriteLimiter,
  buildLimiters,
  RedisRateStore,
  redisRateLimitEnabled
};

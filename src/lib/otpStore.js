// src/lib/otpStore.js
// OTP persistence with two backends:
//
//   redis (default in production, or OTP_STORE=redis)
//     - Shared by every API instance, so login works across replicas and
//       behind a load balancer (the previous in-memory Map silently broke
//       as soon as more than one process served traffic: the process that
//       generated the OTP was rarely the one that verified it).
//     - Only an HMAC of the OTP is stored — a Redis dump/replica/LOG COPY
//       never contains a usable code.
//     - Issue and verify run as ATOMIC Lua scripts: attempt counting and
//       consume-on-success cannot race, so two concurrent verifies of the
//       same code can never both succeed.
//     - Fail CLOSED: if Redis is unreachable or slow the call rejects with
//       OtpStoreUnavailable and the route answers 503 — it never falls back
//       to a per-process store (that would silently restore the multi-
//       instance bug) and never lets verification "pass" without checking.
//
//   memory (default outside production, or OTP_STORE=memory)
//     - Dev/test convenience: identical semantics, process-local. The
//       records hold the HMAC exactly like the Redis backend.
//
// Selection: OTP_STORE=redis|memory overrides; otherwise production => redis.
// config.js refuses to boot production with OTP_STORE=memory, so the insecure
// backend can never be enabled by accident in production.
const crypto = require('crypto');
const { redisFailFast, withTimeout } = require('./redis');
const { OTP_TTL_MS, MAX_OTP_ATTEMPTS, MAX_STORE_SIZE, pruneStore, checkOtp } = require('./otp');

// One generation per phone number per this window — bounds how many WhatsApp
// messages a single number can trigger, and stops a flood from invalidating a
// code the user is about to type.
const OTP_GEN_THROTTLE_MS = 30 * 1000;

// Upper bound on how long a Redis round trip may take before we give up and
// fail closed. Long enough for a healthy Redis, short enough that an auth
// request can never hang.
const STORE_TIMEOUT_MS = 1500;

const KINDS = ['login', 'enable'];

/** Thrown when the OTP store cannot make a decision. Routes answer 503. */
class OtpStoreUnavailable extends Error {
  constructor(cause) {
    super('OTP store unavailable');
    this.name = 'OtpStoreUnavailable';
    this.code = 'OTP_STORE_UNAVAILABLE';
    if (cause) this.cause = cause;
  }
}

// ---------------------------------------------------------------------------
// Backend selection
// ---------------------------------------------------------------------------

/** Which backend this process uses: 'redis' | 'memory'. */
function otpStoreBackend() {
  const pref = String(process.env.OTP_STORE || '').trim().toLowerCase();
  if (pref === 'redis') return 'redis';
  if (pref === 'memory') return 'memory';
  return process.env.NODE_ENV === 'production' ? 'redis' : 'memory';
}

// ---------------------------------------------------------------------------
// Keyed hash of the OTP
// ---------------------------------------------------------------------------

function otpKeyMaterial() {
  // Dedicated key when provided; otherwise the (validated, >=32 char)
  // JWT_SECRET. Never derived at runtime from anything else, and never
  // silently regenerated — a missing value must fail closed, not mint a
  // fresh key that could not verify codes already issued.
  const key = process.env.OTP_HMAC_KEY || process.env.JWT_SECRET;
  if (!key) throw new OtpStoreUnavailable(new Error('no OTP HMAC key material'));
  return key;
}

/**
 * HMAC-SHA256 of an OTP. Stored instead of the plaintext code in BOTH
 * backends, so even an in-process memory dump yields nothing usable.
 */
function hashOtp(otp) {
  try {
    return crypto.createHmac('sha256', otpKeyMaterial()).update(String(otp)).digest('hex');
  } catch (err) {
    if (err instanceof OtpStoreUnavailable) throw err;
    throw new OtpStoreUnavailable(err);
  }
}

// ---------------------------------------------------------------------------
// Memory backend (dev/test)
// ---------------------------------------------------------------------------

// phone -> { otp: <hmac>, createdAt, attempts }
const memoryStores = {
  login: new Map(),
  enable: new Map()
};
// phone -> epoch ms until which re-issue is refused. Keyed per flow (kind) as
// well as per number: the throttle exists to bound outbound messages, and the
// login and enable flows are independent channels with separate records.
const memoryThrottle = new Map();

function pruneThrottle(now) {
  if (memoryThrottle.size <= MAX_STORE_SIZE) return;
  for (const [phone, until] of memoryThrottle) {
    if (until <= now) memoryThrottle.delete(phone);
  }
}

// ---------------------------------------------------------------------------
// Redis backend — atomic scripts
// ---------------------------------------------------------------------------

// KEYS[1] = otp record, KEYS[2] = per-phone generation throttle.
// ARGV[1] = OTP HMAC, ARGV[2] = record TTL (ms), ARGV[3] = throttle (ms).
// Returns {1, 0} on issue, {0, msRemaining} when throttled. Throttled requests
// return BEFORE touching the record, so a re-request can never invalidate a
// code the user has already received.
const ISSUE_SCRIPT = `
if redis.call('EXISTS', KEYS[2]) == 1 then
  return {0, redis.call('PTTL', KEYS[2])}
end
redis.call('HSET', KEYS[1], 'h', ARGV[1], 'a', '0')
redis.call('PEXPIRE', KEYS[1], ARGV[2])
redis.call('SET', KEYS[2], '1', 'PX', ARGV[3])
return {1, 0}
`;

// KEYS[1] = otp record. ARGV[1] = submitted HMAC, ARGV[2] = max attempts.
// Returns {1} success (record deleted => single use),
//         {0, attempts} mismatch (attempt counted, TTL preserved),
//         {-3} locked (record deleted),
//         {-1} no record: never issued, already consumed, or expired.
// Reading, comparing, counting and deleting happen in one script, so
// concurrent verifies cannot both consume the same code and the attempt
// counter cannot be raced past the limit.
const VERIFY_SCRIPT = `
local data = redis.call('HMGET', KEYS[1], 'h', 'a')
if data[1] == false then
  return {-1}
end
local max = tonumber(ARGV[2])
local attempts = tonumber(data[2]) or 0
if attempts >= max then
  redis.call('DEL', KEYS[1])
  return {-3}
end
if data[1] == ARGV[1] then
  redis.call('DEL', KEYS[1])
  return {1}
end
attempts = attempts + 1
if attempts >= max then
  redis.call('DEL', KEYS[1])
  return {-3}
end
redis.call('HSET', KEYS[1], 'a', tostring(attempts))
return {0, attempts}
`;

function recordKey(kind, phone) {
  return `otp:${kind}:${phone}`;
}
function throttleKey(kind, phone) {
  return `otp:gen:${kind}:${phone}`;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Store a freshly generated OTP (already generated by the caller so the
 * caller can hand it to the delivery channel / dev fallback log).
 *
 * @param {'login'|'enable'} kind
 * @param {string} phone normalized 10-digit number
 * @param {string} otp plaintext code (hashed before storage, never stored raw)
 * @param {{ client?: import('ioredis').Redis }} [opts] injectable for tests
 * @returns {Promise<{ok: true, retryAfterMs: 0} |
 *                   {ok: false, reason: 'throttled', retryAfterMs: number}>}
 * @throws {OtpStoreUnavailable} store unreachable/slow — caller must fail closed
 */
async function issueOtp(kind, phone, otp, { client = redisFailFast } = {}) {
  if (!KINDS.includes(kind)) throw new Error(`unknown OTP kind: ${kind}`);
  const hash = hashOtp(otp);

  if (otpStoreBackend() === 'memory') {
    const store = memoryStores[kind];
    const now = Date.now();
    const tKey = throttleKey(kind, phone);
    const until = memoryThrottle.get(tKey) || 0;
    if (until > now) return { ok: false, reason: 'throttled', retryAfterMs: until - now };
    pruneStore(store);
    pruneThrottle(now);
    store.set(phone, { otp: hash, createdAt: now, attempts: 0 });
    memoryThrottle.set(tKey, now + OTP_GEN_THROTTLE_MS);
    return { ok: true, retryAfterMs: 0 };
  }

  try {
    const res = await withTimeout(
      client.eval(
        ISSUE_SCRIPT,
        2,
        recordKey(kind, phone),
        throttleKey(kind, phone),
        hash,
        String(OTP_TTL_MS),
        String(OTP_GEN_THROTTLE_MS)
      ),
      STORE_TIMEOUT_MS,
      'otp-issue'
    );
    if (Number(res && res[0]) === 1) return { ok: true, retryAfterMs: 0 };
    const retry = Number(res && res[1]);
    return { ok: false, reason: 'throttled', retryAfterMs: Number.isFinite(retry) && retry > 0 ? retry : 0 };
  } catch (err) {
    throw new OtpStoreUnavailable(err);
  }
}

/**
 * Verify a submitted OTP. Consumes the record on success (single use) and on
 * lock/expiry; counts wrong attempts up to MAX_OTP_ATTEMPTS.
 *
 * @returns {Promise<{ok: true} |
 *                   {ok: false, reason: 'expired'|'locked'|'mismatch'}>}
 * @throws {OtpStoreUnavailable} — caller must answer 503, never "invalid OTP"
 */
async function verifyOtp(kind, phone, otp, { client = redisFailFast } = {}) {
  if (!KINDS.includes(kind)) throw new Error(`unknown OTP kind: ${kind}`);
  const submitted = hashOtp(otp);

  if (otpStoreBackend() === 'memory') {
    const store = memoryStores[kind];
    const record = store.get(phone);
    const result = checkOtp(record, submitted);
    if (result.ok) {
      store.delete(phone);
      return { ok: true };
    }
    // Same lifecycle as the routes had: an expired or locked code is dropped
    // so it cannot linger and never counts against a future code.
    if (result.reason === 'expired' || result.reason === 'locked') store.delete(phone);
    return result;
  }

  try {
    const res = await withTimeout(
      client.eval(VERIFY_SCRIPT, 1, recordKey(kind, phone), submitted, String(MAX_OTP_ATTEMPTS)),
      STORE_TIMEOUT_MS,
      'otp-verify'
    );
    const code = Number(res && res[0]);
    if (code === 1) return { ok: true };
    if (code === -3) return { ok: false, reason: 'locked' };
    if (code === 0) return { ok: false, reason: 'mismatch' };
    return { ok: false, reason: 'expired' };
  } catch (err) {
    throw new OtpStoreUnavailable(err);
  }
}

module.exports = {
  OTP_GEN_THROTTLE_MS,
  STORE_TIMEOUT_MS,
  OtpStoreUnavailable,
  otpStoreBackend,
  hashOtp,
  issueOtp,
  verifyOtp,
  // exported for tests that need to inspect/seed the stores directly
  memoryStores,
  memoryThrottle
};

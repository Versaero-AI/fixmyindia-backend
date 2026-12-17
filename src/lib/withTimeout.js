// src/lib/withTimeout.js
// Bound a promise's settle time.
//
// Extracted from src/lib/redis.js (Phase 2 M3) so callers that need a hard
// time bound on a NON-Redis promise — the OTP delivery send (RES-03) is the
// first one — do not have to pull in the shared Redis clients (which connect
// on require). src/lib/redis.js re-exports the same function, so every
// existing `require('../lib/redis').withTimeout` keeps working unchanged.
//
// Defence in depth for security decisions: even a *connected* dependency can
// stall (blocked script, overloaded server, a Baileys send that never
// settles), and a security decision must never wait forever. On timeout the
// caller fails closed; the underlying operation may still complete later,
// which is always the safe direction for these controls (extra rate-limit
// hit, consumed OTP/ticket).

/**
 * @param {Promise<any>} promise
 * @param {number} ms
 * @param {string} [label] used in the rejection message
 * @returns {Promise<any>} settles with the first of `promise` / timeout
 */
function withTimeout(promise, ms, label = 'redis') {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${label} timed out after ${ms}ms`);
      err.code = 'ETIMEDOUT';
      reject(err);
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  // Promise.race attaches handlers to both inputs, so the loser settling later
  // can never surface as an unhandled rejection.
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

module.exports = { withTimeout };

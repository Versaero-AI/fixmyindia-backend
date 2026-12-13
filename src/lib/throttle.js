// src/lib/throttle.js
// Tiny dependency-free sliding-window rate limiter.
// Used by the WebSocket server for connection handshakes and for
// subscription churn (both are cheap to abuse and expensive to serve).

/**
 * @param {object} opts
 * @param {number} opts.windowMs length of the window
 * @param {number} opts.max       allowed operations per window
 * @param {number} [opts.maxKeys] evict beyond this to bound memory
 */
function createRateLimiter({ windowMs, max, maxKeys = 10000 }) {
  if (!windowMs || !max) throw new Error('createRateLimiter requires windowMs and max');

  const buckets = new Map(); // key -> { count, resetAt }

  return {
    /** @returns {{allowed: boolean, remaining: number, retryAfterMs: number}} */
    check(key) {
      const now = Date.now();
      let bucket = buckets.get(key);

      if (!bucket || bucket.resetAt <= now) {
        bucket = { count: 0, resetAt: now + windowMs };
        if (buckets.size >= maxKeys) {
          // drop expired entries first, then oldest-ish entries
          for (const [k, v] of buckets) {
            if (v.resetAt <= now) buckets.delete(k);
          }
          while (buckets.size >= maxKeys) {
            const first = buckets.keys().next().value;
            if (first === undefined) break;
            buckets.delete(first);
          }
        }
        buckets.set(key, bucket);
      }

      if (bucket.count >= max) {
        return { allowed: false, remaining: 0, retryAfterMs: bucket.resetAt - now };
      }

      bucket.count += 1;
      return { allowed: true, remaining: max - bucket.count, retryAfterMs: 0 };
    },

    /** Test helper — wipe state between cases. */
    reset() {
      buckets.clear();
    }
  };
}

module.exports = { createRateLimiter };

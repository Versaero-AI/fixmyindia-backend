// src/lib/pagination.js
// Shared limit/offset parsing for list endpoints.
//
// Prisma's take/skip need real integers. Bare Number() coercion happily turns
// "?limit=abc" into NaN (which reaches the query engine as an error) and
// "?limit=1e9" into an effectively unbounded page, so every list endpoint
// parses its paging parameters here instead: malformed or out-of-range values
// are rejected with 400 before any query runs, and limit is capped so one
// caller can never ask for the whole table in a single page.

// Hard upper bound applied unless a caller passes a smaller maxLimit.
const DEFAULT_MAX_LIMIT = 100;

// Parse one count-shaped value. Returns the fallback when the parameter is
// absent, a non-negative safe integer, or null when the value is malformed
// (negative, fractional, non-numeric, repeated, empty…).
function parseCount(value, fallback) {
  if (value === undefined) return fallback; // parameter omitted → default
  if (Array.isArray(value)) return null; // ?limit=1&limit=2 → malformed
  const s = String(value).trim();
  if (!/^\d+$/.test(s)) return null; // NaN, negative, float, empty, junk
  const n = Number(s);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * Parse { limit, offset } from a query object.
 *
 * @param {object} query          req.query (or any plain object)
 * @param {object} [options]
 * @param {number} [options.defaultLimit=50] used when ?limit is absent
 * @param {number} [options.maxLimit=100]    upper bound for ?limit
 * @returns {{ok: true, limit: number, offset: number} |
 *           {{ok: false, error: string}}}
 */
function parsePagination(query = {}, { defaultLimit = 50, maxLimit = DEFAULT_MAX_LIMIT } = {}) {
  const limit = parseCount(query.limit, defaultLimit);
  if (limit === null) {
    return { ok: false, error: 'limit must be a non-negative integer' };
  }

  const offset = parseCount(query.offset, 0);
  if (offset === null) {
    return { ok: false, error: 'offset must be a non-negative integer' };
  }

  if (limit > maxLimit) {
    return { ok: false, error: `limit must be at most ${maxLimit}` };
  }

  return { ok: true, limit, offset };
}

module.exports = { parsePagination, DEFAULT_MAX_LIMIT };

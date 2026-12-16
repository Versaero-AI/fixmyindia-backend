// src/lib/validators.js — shared input caps for write endpoints
// (Phase 2 finding API-03).
//
// Every helper returns an error STRING (ready for a 400 `{ error }` body) or
// `null` when the value is acceptable, so route handlers stay one line per
// field:
//
//   const err = boundedText(text, { min: 2, max: 5000, name: 'text' });
//   if (err) return res.status(400).json({ error: err });
//
// Design notes:
//   - MAX bounds apply to the RAW value (that is what gets stored); min
//     bounds apply after trim (matching the pre-existing length checks).
//   - Enums are only enforced where the value set is DOCUMENTED (code
//     comments / README). Fields whose production value set cannot be
//     surveyed from this workspace (post `category`, support `category`)
//     get length bounds instead of an enum — an invented enum would reject
//     real data. That deferral is recorded in PHASE_2_IMPLEMENTATION_LOG.
//   - Path ids are deliberately NOT format-checked: M1's contract is that an
//     id which names no row answers 404 (malformed ids included, via P2023),
//     and a 400 would change that documented behaviour.

// ---------------------------------------------------------------------------
// Field caps (single source of truth — README §6 references this table)
// ---------------------------------------------------------------------------
const LIMITS = {
  commentText: 5000,
  postDescription: 2000,
  postCategory: 40, // bounded free-text (enum deferred — see header note)
  regionName: 80, // state / district
  pincode: /^\d{6}$/, // Indian PIN codes are exactly 6 digits
  supportSubject: { min: 5, max: 200 },
  supportText: { min: 2, max: 5000 },
  supportCategory: 40, // bounded free-text (enum deferred)
  govtNote: 1000,
  reasonCode: /^[A-Za-z0-9_-]{1,40}$/,
  reasonText: 1000,
  consentType: ['terms', 'privacy', 'marketing'], // documented in README §7.5
  consentVersion: /^[A-Za-z0-9._-]{1,32}$/,
  publicKey: 2048, // covers PEM-encoded keys of any common size
  algorithm: /^[A-Za-z0-9._-]{1,32}$/,
  mediaMimeType: /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i,
  mediaSizeMax: 10 * 1024 * 1024, // matches the 10 MB upload cap (README §7.14)
  deviceId: 128,
  clientId: 128,
  deviceLabel: 100
};

/**
 * Length-bounded string check.
 *
 * @param {*} value raw request value
 * @param {object} opts
 * @param {number} [opts.min=0]   minimum TRIMMED length
 * @param {number} [opts.max]     maximum RAW length (stored value)
 * @param {string} [opts.name='value'] field name for the error message
 * @param {boolean} [opts.required=true]
 * @returns {string|null}
 */
function boundedText(value, { min = 0, max = Infinity, name = 'value', required = true } = {}) {
  if (value === undefined || value === null || value === '') {
    return required ? `${name} is required` : null;
  }
  if (typeof value !== 'string') {
    return `${name} must be a string`;
  }
  if (value.trim().length < min) {
    return min === 1 ? `${name} is required` : `${name} must be at least ${min} characters`;
  }
  if (value.length > max) {
    return `${name} must be at most ${max} characters`;
  }
  return null;
}

/**
 * Enum membership check. `value` must already be present (presence is a
 * separate check) — an undefined value is reported as invalid, not missing.
 *
 * @returns {string|null}
 */
function oneOf(value, allowed, name = 'value') {
  if (!allowed.includes(value)) {
    return `${name} must be one of: ${allowed.join(', ')}`;
  }
  return null;
}

/**
 * Optional pattern check: absent values pass, present values must match.
 *
 * @returns {string|null}
 */
function matchesIfPresent(value, re, name = 'value') {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !re.test(value)) {
    return `${name} has an invalid format`;
  }
  return null;
}

/**
 * Optional non-negative safe-integer range check (e.g. mediaSizeBytes).
 *
 * @returns {string|null}
 */
function intInRange(value, { min = 0, max = Number.MAX_SAFE_INTEGER, name = 'value' } = {}) {
  if (value === undefined || value === null || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    return `${name} must be an integer between ${min} and ${max}`;
  }
  return null;
}

/**
 * Per-route body-size guard for endpoints whose payloads are small
 * (Phase 2 R-9: the global JSON parser allows 10 MB everywhere — fine as an
 * outer bound, far too generous for e.g. an OTP request).
 *
 * Checks `Content-Length` when the client sent one; a chunked request
 * without the header still falls through to the global 10 MB parser, so this
 * only ever TIGHTENS the existing bound (never loosens it).
 *
 * @param {number} maxBytes
 * @returns {import('express').RequestHandler}
 */
function bodyLimit(maxBytes) {
  return function bodyLimitMiddleware(req, res, next) {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return res.status(413).json({ error: 'Payload too large' });
    }
    next();
  };
}

module.exports = {
  LIMITS,
  boundedText,
  oneOf,
  matchesIfPresent,
  intInRange,
  bodyLimit
};

// src/lib/providerLog.js
// Sanitized logging for KYC provider (Cashfree) failures — privacy finding 2B.
//
// The provider's error response ECHOES the submitted document back (OCR
// fields, Aadhaar/PAN numbers, sometimes the file itself as base64), and
// Axios error objects carry request headers containing x-client-id/secret.
// Neither may ever reach a log line.
//
// What we log instead: a small structured record with
//   - the HTTP status (when the provider answered),
//   - a safe machine error code (provider `code` field only — never `message`,
//     which may quote document data),
//   - the correlation/verification id we generated ourselves,
//   - error class identifiers (name/code) for internal failures.
// Never: response bodies, error messages, stacks, headers, or document data.

const SAFE_CODE_FIELDS = ['code', 'error_code', 'errorCode', 'subCode', 'sub_code'];

/** First safe, stringified provider error code — or null. */
function providerCode(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  for (const f of SAFE_CODE_FIELDS) {
    const v = data[f];
    if (typeof v === 'string' && v) return v.slice(0, 64);
    if (typeof v === 'number' && Number.isFinite(v)) return String(v).slice(0, 64);
  }
  return null;
}

function isTimeout(err) {
  if (!err) return false;
  if (err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT') return true;
  return typeof err.message === 'string' && /timeout of \d+ms exceeded/i.test(err.message);
}

/**
 * Build a log-safe record for a failed provider request.
 *
 * @param {Error & { response?: { status?: number, data?: any }, code?: string }} err
 * @param {{ verificationId?: string, timeoutMs?: number }} ctx
 * @returns {object} structured, PII-free record suitable for console/JSON logs
 */
function describeProviderError(err, ctx = {}) {
  const out = {
    verificationId: ctx.verificationId || null,
  };

  if (!err) {
    out.kind = 'unknown';
    return out;
  }

  if (err.response) {
    // Provider answered with an error status.
    out.kind = 'http';
    out.status = Number.isFinite(err.response.status) ? err.response.status : null;
    out.providerCode = providerCode(err.response.data);
    return out;
  }

  if (isTimeout(err)) {
    // Distinct kind so operators can tell "provider too slow" from "provider
    // rejected us" (finding 2C). The request was made exactly once — we never
    // auto-retry provider submissions.
    out.kind = 'timeout';
    out.timeoutMs = Number.isFinite(ctx.timeoutMs) ? ctx.timeoutMs : null;
    return out;
  }

  // Connection refused / DNS / internal (Prisma, app) failure.
  // Identifiers only: Prisma validation messages embed submitted field values
  // (names, document numbers), so neither message nor stack is logged.
  out.kind = 'internal';
  out.errName = typeof err.name === 'string' ? err.name : 'Error';
  out.errCode = typeof err.code === 'string' ? err.code.slice(0, 40) : null;
  return out;
}

module.exports = { describeProviderError, providerCode, isTimeout };

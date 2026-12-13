// src/lib/redact.js
// Log-time redaction of secrets. Connection URLs routinely embed passwords
// (redis://:pass@host, mqtt://user:pass@host) and must never reach a log
// line, a crash report, or a log aggregation system.
//
// Usage:
//   log.info('connecting to', redactUrl(process.env.REDIS_URL));
//
// `redactUrl` keeps scheme/host/port/path (useful for debugging) but replaces
// userinfo with '***' and drops query parameters (which may carry tokens).

/** Strip credentials and query strings from a connection URL. */
function redactUrl(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return raw;
  try {
    const u = new URL(raw);
    const hasSecrets = Boolean(u.username || u.password || u.search || u.hash);
    // Nothing credential-shaped: return the original string untouched so log
    // output matches the configured value exactly (no URL normalisation).
    if (!hasSecrets) return raw;
    if (u.username || u.password) {
      u.username = u.username ? '***' : '';
      u.password = u.password ? '***' : '';
    }
    // query/hash can carry access keys — never log them
    u.search = '';
    u.hash = '';
    return u.toString();
  } catch {
    // Not a parseable URL (e.g. a bare host) — nothing credential-shaped to hide.
    return raw;
  }
}

/**
 * Redact `scheme://user:pass@host` userinfo inside free text (log messages,
 * error strings) without touching the rest of the line.
 */
function redactText(text) {
  if (typeof text !== 'string') return text;
  return text.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^\s/@]+@/g, '$1***@');
}

/** Redact secret-shaped fields in a log bindings object (top level). */
const SECRET_KEYS = new Set([
  'password',
  'pass',
  'secret',
  'token',
  'authorization',
  'cookie',
  'jwt',
  'apikey',
  'api_key',
  'accesskey',
  'access_key',
  'privatekey',
  'private_key'
]);

function redactBindings(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = SECRET_KEYS.has(k.toLowerCase()) ? '***' : v;
  }
  return out;
}

module.exports = { redactUrl, redactText, redactBindings };

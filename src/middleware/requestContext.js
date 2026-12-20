// src/middleware/requestContext.js — request correlation + access logging
// (Phase 2 finding OBS-01).
//
// Every request gets:
//   - `req.id`   — a correlation id (inbound X-Request-Id when it is a sane
//                  bounded token, otherwise a freshly minted UUID),
//   - an `X-Request-Id` response header so clients can quote the id in bug
//                  reports and match it to exactly one server log line,
//   - `req.log`  — a logger child bound to that id,
//   - exactly ONE structured access line on `res.on('finish')`, covering
//                  success, 404 and error paths alike.
//
// The access line never carries a request body, an Authorization header, or
// raw query values for sensitive parameters (phone/otp/token/... are masked).

const crypto = require('crypto');
const log = require('../lib/logger');

// Inbound ids must be short and boring: letters, digits, dot, dash,
// underscore, max 64 chars. Anything else is discarded (log-injection and
// header-abuse guard) and replaced with a server-generated UUID.
const INBOUND_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

// Query parameter names whose VALUES must never reach a log line.
const SENSITIVE_QUERY_PARAM =
  /^(phone|otp|token|ticket|key|secret|password|authorization|jwt|apikey|ciphertext)$/i;

// Split a raw URL into `path?query` and mask the values of sensitive params.
// Non-sensitive parameters keep their values (they are needed for debugging:
// ?limit=, ?status=, ?page= are all harmless and useful).
function redactUrl(rawUrl) {
  const url = String(rawUrl || '');
  const qIndex = url.indexOf('?');
  if (qIndex === -1) return url;

  const path = url.slice(0, qIndex);
  const query = url.slice(qIndex + 1);
  const masked = query.split('&').map((pair) => {
    const eq = pair.indexOf('=');
    if (eq === -1) return pair;
    const key = pair.slice(0, eq);
    let decoded = key;
    try {
      decoded = decodeURIComponent(key);
    } catch {
      /* keep raw key when it is not valid percent-encoding */
    }
    return SENSITIVE_QUERY_PARAM.test(decoded) ? `${key}=***` : pair;
  });

  return `${path}?${masked.join('&')}`;
}

// Pick a sane inbound correlation id or mint one.
function resolveRequestId(inbound) {
  if (typeof inbound === 'string' && INBOUND_ID_PATTERN.test(inbound)) {
    return inbound;
  }
  return crypto.randomUUID();
}

function requestContext(req, res, next) {
  req.id = resolveRequestId(req.get('x-request-id'));
  res.setHeader('X-Request-Id', req.id);
  req.log = log.child({ reqId: req.id });

  const start = process.hrtime.bigint();

  res.on('finish', () => {
    // Round to 2 decimals — enough for SLOs, cheap to compute.
    const durationMs =
      Math.round(Number(process.hrtime.bigint() - start) / 1e4) / 100;

    req.log.info(
      {
        mod: 'access',
        event: 'access',
        method: req.method,
        path: redactUrl(req.originalUrl),
        status: res.statusCode,
        durationMs,
        // req.user is populated by authRequired AFTER this middleware ran;
        // read it at finish-time so authenticated requests carry it.
        userId: req.user ? req.user.id : undefined
      },
      'request completed'
    );
  });

  next();
}

module.exports = requestContext;
module.exports.requestContext = requestContext;
module.exports.redactUrl = redactUrl;
module.exports.resolveRequestId = resolveRequestId;
module.exports.INBOUND_ID_PATTERN = INBOUND_ID_PATTERN;

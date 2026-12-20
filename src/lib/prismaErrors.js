// src/lib/prismaErrors.js — one place that translates Prisma known-request
// error codes into the HTTP semantics documented in README §5.2.
//
// Phase 2 findings addressed here:
//   API-05 — P2025 ("record not found" on update/delete) and P2003
//            (foreign-key violation on create) used to surface as a generic
//            500; they are 404s for the client: the id in the path does not
//            name an existing row.
//   DB-07  — P2025/P2002 on a username update is a 409 conflict, not a 500.
//   API-01 — P2003 on a vote insert (missing post) is a 404, not a 500.
//
// These are DUCK-TYPED checks on `err.code`: they deliberately avoid
// importing @prisma/client classes so the helpers stay trivially unit
// testable and work across Prisma versions.

const KNOWN_REQUEST_ERROR = /^[Pp]\d{4}$/;

function code(err) {
  if (!err || typeof err !== 'object') return null;
  const c = err.code;
  return typeof c === 'string' && KNOWN_REQUEST_ERROR.test(c) ? c : null;
}

// P2025: "An operation failed because it depends on one or more records
// that were required but not found" (update/delete of a missing row).
// P2023: malformed id / inconsistent column data — an id that cannot name
// any row (e.g. `not-a-uuid`) also means "not found" for the client.
function isRecordMissing(err) {
  const c = code(err);
  return c === 'P2025' || c === 'P2023';
}

// P2003: foreign-key constraint failed — the referenced parent row does not
// exist (creating a child against a random/absent parent id).
function isForeignKeyViolation(err) {
  return code(err) === 'P2003';
}

// P2002: unique constraint violation (duplicate username/phone/...).
function isUniqueViolation(err) {
  return code(err) === 'P2002';
}

// Convenience: "this id does not name an existing record" — covers both the
// update-side (P2025) and create-side (P2003) ways of naming a missing row.
function isNotFound(err) {
  return isRecordMissing(err) || isForeignKeyViolation(err);
}

module.exports = {
  code,
  isRecordMissing,
  isForeignKeyViolation,
  isUniqueViolation,
  isNotFound
};

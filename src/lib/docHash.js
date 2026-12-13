// src/lib/docHash.js
// Keyed HMAC-SHA256 for KYC document identifiers.
//
// Why not plain SHA-256: document numbers (PAN / Aadhaar / DL / Voter /
// Passport) live in a small enough keyspace that an unsalted SHA-256 stored
// in the database can be reversed offline (rainbow / brute force), exposing
// identity numbers on any DB leak. A keyed HMAC is useless without the
// server-side key.
//
// Normalization (review finding): every document identifier is normalized
// per document type BEFORE hashing and BEFORE duplicate lookup, so that
// formatting/case variations of the same document match:
//   - pan:     case-insensitive, separators dropped → " abcde1234f " ≡ "ABCDE1234F"
//   - aadhaar: digits-only → "1234 5678-9012" ≡ "123456789012"
//   - dl/voter/passport: uppercased, whitespace removed (other separators
//     such as DL hyphens are preserved — they can be significant)
//
// Identity matching (must keep working): the hash is what the
// @@unique([docType, docHash]) constraint matches on.
//   - New rows store the HMAC of the NORMALIZED value, prefixed
//     "hmac-sha256:" so legacy rows are distinguishable at a glance.
//   - Legacy rows still hold unsalted SHA-256 of the RAW (trimmed) value as
//     typed by the user (the pre-fix scheme). We cannot re-hash them because
//     the raw document number is never stored — so duplicate detection also
//     looks up the legacy hash candidates (raw as typed, normalized, and
//     lowercased forms) alongside the HMAC. That keeps cross-account
//     duplicate matching intact across the migration.
//     KNOWN LIMITATION (documented, unavoidable): a legacy row matches only
//     if the NEW submission reproduces one of those three candidate forms of
//     the ORIGINAL submission. If a user originally typed a mixed-case /
//     oddly-spaced variant (e.g. "Abcde 1234F") and later resubmits a
//     different variant ("abcde1234f"), none of the candidates equal the
//     historical raw form and that legacy row will NOT be matched. The
//     original representation is unrecoverable (never stored), so full
//     legacy compatibility cannot be claimed.
//   - KYC_DOC_HMAC_KEY_PREVIOUS (optional) adds a second HMAC candidate so
//     a rotated key keeps matching rows written under the old key.
//
// Key resolution (review finding):
//   1. KYC_DOC_HMAC_KEY (>= 32 chars) — REQUIRED in production; the boot
//      validator (src/lib/config.js) refuses to start without it, and this
//      module throws rather than silently deriving a key if it is missing
//      after a production key change (a silent fallback would mint hashes
//      that can never match previously stored rows).
//   2. Non-production only: a key derived from JWT_SECRET with domain
//      separation, so the JWT signing key is never reused directly.

const crypto = require('crypto');

const DOMAIN_LABEL = 'fixmyindia.kyc-doc-hash.v1';
const HMAC_PREFIX = 'hmac-sha256:';

// ---------------------------------------------------------------------------
// Per-document-type normalization
// ---------------------------------------------------------------------------
function normalizeDocNumber(docType, raw) {
  const value = String(raw == null ? '' : raw);
  switch (String(docType || '').toLowerCase()) {
    case 'pan':
      // PAN is case-insensitive; drop separators/spaces.
      return value.toUpperCase().replace(/[^A-Z0-9]/g, '');
    case 'aadhaar':
      // Digits only, so any spacing/dashing style collapses to one form.
      return value.replace(/\D/g, '');
    case 'dl':
    case 'voter':
    case 'passport':
      // Uppercase + remove whitespace; keep other characters (DL hyphens etc).
      return value.toUpperCase().replace(/\s+/g, '');
    default:
      return value.trim();
  }
}

// ---------------------------------------------------------------------------
// Input validation (must run BEFORE hashing or duplicate lookup)
// ---------------------------------------------------------------------------
// Returns { ok: true, normalized, error: null } or
//         { ok: false, normalized, error: '<message>' }.
// The error messages never echo the submitted number back (no identifier
// leakage in API responses or logs).
function validateDocNumber(docType, raw) {
  const type = String(docType || '').toLowerCase();
  const normalized = normalizeDocNumber(type, raw);

  if (!normalized) {
    // Missing, empty or whitespace-only after normalization.
    return { ok: false, normalized, error: 'docNumber is required' };
  }

  if (type === 'aadhaar' && !/^[2-9]\d{11}$/.test(normalized)) {
    // 12 digits, first digit 2-9 (UIDAI rule); spacing/dashes are allowed
    // because normalization strips them. Anything else — too short, too
    // long, non-numeric residue, bad leading digit — is rejected here so an
    // invalid number can never reach hashing or the duplicate check.
    return {
      ok: false,
      normalized,
      error: 'Invalid Aadhaar number. Enter the 12-digit number (spaces or dashes allowed).'
    };
  }

  return { ok: true, normalized, error: null };
}

// ---------------------------------------------------------------------------
// Key resolution
// ---------------------------------------------------------------------------
function isProduction() {
  return String(process.env.NODE_ENV || '').toLowerCase() === 'production';
}

function derivedKey() {
  // Domain-separated derivation — never the raw JWT_SECRET itself.
  return crypto
    .createHmac('sha256', process.env.JWT_SECRET || '')
    .update(DOMAIN_LABEL)
    .digest('base64');
}

function currentKey() {
  const explicit = process.env.KYC_DOC_HMAC_KEY;
  if (explicit && explicit.length >= 32) return explicit;
  if (isProduction()) {
    // Never silently derive a key in production: a missing (or rotated-away)
    // key must fail loudly instead of producing unmatchable hashes.
    throw new Error(
      'KYC_DOC_HMAC_KEY (>= 32 chars) is required in production — refusing to derive a document hash key'
    );
  }
  return derivedKey();
}

function previousKey() {
  const prev = process.env.KYC_DOC_HMAC_KEY_PREVIOUS;
  return prev && prev.length >= 32 ? prev : null;
}

// ---------------------------------------------------------------------------
// Hashing
// ---------------------------------------------------------------------------
function hmacWith(key, normalizedValue) {
  return HMAC_PREFIX + crypto.createHmac('sha256', key).update(normalizedValue).digest('hex');
}

// Current scheme — stored in UserKyc.docHash for all new/updated rows.
function hashDoc(docType, raw) {
  return hmacWith(currentKey(), normalizeDocNumber(docType, raw));
}

// Pre-fix scheme (unsalted SHA-256 of the trimmed raw input) — used ONLY to
// match legacy rows during duplicate checks. Never stored for new rows.
function legacyHashDoc(raw) {
  return crypto.createHash('sha256').update(String(raw == null ? '' : raw).trim()).digest('hex');
}

// Every legacy SHA-256 form a historical submission of this document could
// plausibly have produced (raw as typed, normalized, lowercased).
function legacyHashCandidates(docType, raw) {
  const normalized = normalizeDocNumber(docType, raw);
  return [
    ...new Set([
      legacyHashDoc(raw),
      legacyHashDoc(normalized),
      legacyHashDoc(normalized.toLowerCase())
    ])
  ];
}

// Full candidate set for the @@unique([docType, docHash]) duplicate lookup:
// current-key HMAC (+ previous-key HMAC during rotation) + legacy candidates.
function docHashLookupCandidates(docType, raw) {
  const normalized = normalizeDocNumber(docType, raw);
  const candidates = [hmacWith(currentKey(), normalized)];
  const prev = previousKey();
  if (prev) candidates.push(hmacWith(prev, normalized));
  return [...new Set([...candidates, ...legacyHashCandidates(docType, raw)])];
}

function isCurrentHash(docHash) {
  return typeof docHash === 'string' && docHash.startsWith(HMAC_PREFIX);
}

module.exports = {
  normalizeDocNumber,
  validateDocNumber,
  hashDoc,
  legacyHashDoc,
  legacyHashCandidates,
  docHashLookupCandidates,
  isCurrentHash,
  HMAC_PREFIX,
  DOMAIN_LABEL
};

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
//   - aadhaar: ONLY the permitted formatting characters (ordinary spaces,
//     hyphens) are removed → "1234 5678-9012" ≡ "123456789012". Any other
//     character (letters, '/', '.', '_', tab …) is NOT silently stripped —
//     validateDocNumber() rejects the input first, because deleting stray
//     characters could collapse malformed input (e.g. "2345AB67890123")
//     into a valid-looking 12-digit number.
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
      // Remove ONLY the permitted formatting characters — ordinary spaces
      // and hyphens. Unexpected characters are deliberately left in place
      // (NOT silently deleted): stripping them would let malformed input
      // such as "2345AB67890123" collapse into a valid 12-digit number.
      // validateDocNumber() applies the strict character gate before this
      // function is ever used for hashing or duplicate lookup, so only
      // digits/spaces/hyphens reach here through the KYC route.
      return value.replace(/[ \-]/g, '');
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
const INVALID_AADHAAR_MSG =
  'Invalid Aadhaar number. Enter the 12-digit number (spaces or dashes allowed).';

function validateDocNumber(docType, raw) {
  const type = String(docType || '').toLowerCase();
  // Step 1: safe string conversion (null/undefined become '').
  const value = String(raw == null ? '' : raw);

  if (type === 'aadhaar') {
    // STRICT character gate — runs BEFORE any normalization, hashing or
    // duplicate lookup. An Aadhaar input may contain ONLY digits 0-9,
    // ordinary spaces (U+0020) and hyphens ('-'). The previous scheme
    // stripped every non-digit first, so malformed input like
    // "2345AB67890123" could normalize into a passing 12-digit number.
    //
    // Sequence: (1) string, (2) reject any character outside [0-9 space -],
    // (3) only then strip the permitted spaces/hyphens, (4) enforce exactly
    // 12 digits with a leading digit 2-9 (UIDAI rule). The error text is a
    // constant — it never echoes the submitted number.
    if (!/\d/.test(value)) {
      // Step 2 special case: nothing numeric at all — missing, empty,
      // whitespace-only or purely non-numeric input has no digits to
      // validate (preserves the historical "docNumber is required" error).
      return { ok: false, normalized: '', error: 'docNumber is required' };
    }

    if (!/^[0-9 \-]+$/.test(value)) {
      // Step 2 failure: digits are present, but so is a character that is
      // not a digit, an ordinary space or a hyphen (letters, '/', '.',
      // '_', tab, newline, '+' …). Rejected BEFORE normalization.
      return { ok: false, normalized: '', error: INVALID_AADHAAR_MSG };
    }

    // Step 3: strip only the permitted formatting characters.
    const normalized = value.replace(/[ \-]/g, '');

    // Step 4: format validation of the normalized value.
    if (!/^[2-9]\d{11}$/.test(normalized)) {
      // Too short, too long or bad leading digit — rejected so an invalid
      // number can never reach hashing or the duplicate check.
      return { ok: false, normalized, error: INVALID_AADHAAR_MSG };
    }

    return { ok: true, normalized, error: null };
  }

  const normalized = normalizeDocNumber(type, raw);

  if (!normalized) {
    // Missing, empty or whitespace-only after normalization.
    return { ok: false, normalized, error: 'docNumber is required' };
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

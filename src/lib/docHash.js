// src/lib/docHash.js
// Keyed HMAC-SHA256 for KYC document identifiers.
//
// Why not plain SHA-256: document numbers (PAN / Aadhaar / DL / Voter /
// Passport) live in a small enough keyspace that an unsalted SHA-256 stored
// in the database can be reversed offline (rainbow / brute force), exposing
// identity numbers on any DB leak. A keyed HMAC is useless without the
// server-side key.
//
// Identity matching (must keep working): the hash is what the
// @@unique([docType, docHash]) constraint matches on.
//   - New rows store the HMAC, prefixed "hmac-sha256:" so legacy rows are
//     distinguishable at a glance.
//   - Legacy rows still hold unsalted SHA-256 (the pre-fix value). We cannot
//     re-hash them because the raw document number is never stored — so
//     duplicate detection also looks up legacyHashDoc() alongside the HMAC.
//     That keeps cross-account duplicate matching intact across the migration.
//
// Key resolution:
//   1. KYC_DOC_HMAC_KEY (>= 32 chars, validated at boot) — recommended for
//      production so the key is independent of JWT_SECRET.
//   2. Otherwise a key derived from JWT_SECRET with domain separation, so the
//      JWT signing key is never reused directly as an HMAC key.

const crypto = require('crypto');

const DOMAIN_LABEL = 'fixmyindia.kyc-doc-hash.v1';
const HMAC_PREFIX = 'hmac-sha256:';

function docHashKey() {
  const explicit = process.env.KYC_DOC_HMAC_KEY;
  if (explicit && explicit.length >= 32) return explicit;
  // Derived, never the raw JWT_SECRET itself.
  return crypto
    .createHmac('sha256', process.env.JWT_SECRET || '')
    .update(DOMAIN_LABEL)
    .digest('base64');
}

// Current scheme — stored in UserKyc.docHash for all new/updated rows.
function hashDoc(value) {
  const mac = crypto.createHmac('sha256', docHashKey()).update(String(value)).digest('hex');
  return HMAC_PREFIX + mac;
}

// Pre-fix scheme — used ONLY to match legacy rows during duplicate checks.
// Never store this value for new rows.
function legacyHashDoc(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function isCurrentHash(docHash) {
  return typeof docHash === 'string' && docHash.startsWith(HMAC_PREFIX);
}

module.exports = { hashDoc, legacyHashDoc, isCurrentHash, HMAC_PREFIX, DOMAIN_LABEL };

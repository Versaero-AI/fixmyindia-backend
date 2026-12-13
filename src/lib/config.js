// src/lib/config.js
// Fail fast at boot instead of 401-ing every request or leaking crypto errors.
const REQUIRED = ['DATABASE_URL', 'JWT_SECRET'];

function validateConfig() {
  const missing = REQUIRED.filter((k) => !process.env[k]);
  if (missing.length) {
    // eslint-disable-next-line no-console
    console.error(
      `[config] FATAL: missing required environment variable(s): ${missing.join(', ')}.\n` +
      '         Copy .env.example to .env and fill in the values.'
    );
    process.exit(1);
  }

  if (process.env.JWT_SECRET.length < 32) {
    // eslint-disable-next-line no-console
    console.error(
      '[config] FATAL: JWT_SECRET must be at least 32 characters.\n' +
      '         Generate one with: openssl rand -hex 32'
    );
    process.exit(1);
  }

  // Document-hash key (src/lib/docHash.js): REQUIRED in production so the
  // service can never silently fall back to a derived key after a key
  // change — that would mint hashes unable to match previously stored rows.
  if (process.env.NODE_ENV === 'production' && !process.env.KYC_DOC_HMAC_KEY) {
    // eslint-disable-next-line no-console
    console.error(
      '[config] FATAL: KYC_DOC_HMAC_KEY must be set in production (>= 32 characters).\n' +
      '         Generate one with: openssl rand -hex 32\n' +
      '         Persist it in your secret store — losing it breaks duplicate-document matching.'
    );
    process.exit(1);
  }

  if (process.env.KYC_DOC_HMAC_KEY && process.env.KYC_DOC_HMAC_KEY.length < 32) {
    // eslint-disable-next-line no-console
    console.error(
      '[config] FATAL: KYC_DOC_HMAC_KEY must be at least 32 characters when set.\n' +
      '         Generate one with: openssl rand -hex 32'
    );
    process.exit(1);
  }

  // Previous key kept during rotation (see README "HMAC key rotation").
  if (process.env.KYC_DOC_HMAC_KEY_PREVIOUS && process.env.KYC_DOC_HMAC_KEY_PREVIOUS.length < 32) {
    // eslint-disable-next-line no-console
    console.error('[config] FATAL: KYC_DOC_HMAC_KEY_PREVIOUS must be at least 32 characters when set.');
    process.exit(1);
  }

  if (process.env.NODE_ENV === 'production' && (!process.env.CORS_ORIGINS || process.env.CORS_ORIGINS.includes('localhost'))) {
    // eslint-disable-next-line no-console
    console.warn('[config] WARN: CORS_ORIGINS is unset or points at localhost while NODE_ENV=production.');
  }

  if (process.env.NODE_ENV === 'production' && (!process.env.CORS_ORIGINS || process.env.CORS_ORIGINS.trim() === '')) {
    // In production an empty allowlist means every browser request is blocked.
    // eslint-disable-next-line no-console
    console.error('[config] FATAL: CORS_ORIGINS must be set in production.');
    process.exit(1);
  }
}

module.exports = { validateConfig, REQUIRED };

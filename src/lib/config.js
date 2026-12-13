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

  // Optional dedicated key for KYC document hashing (see src/lib/docHash.js).
  // If set it must be strong; if unset a key is derived from JWT_SECRET.
  if (process.env.KYC_DOC_HMAC_KEY && process.env.KYC_DOC_HMAC_KEY.length < 32) {
    // eslint-disable-next-line no-console
    console.error(
      '[config] FATAL: KYC_DOC_HMAC_KEY must be at least 32 characters when set.\n' +
      '         Generate one with: openssl rand -hex 32'
    );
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

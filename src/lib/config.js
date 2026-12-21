// src/lib/config.js
// Fail fast at boot instead of 401-ing every request or leaking crypto errors.
const log = require('./logger');
const REQUIRED = ['DATABASE_URL', 'JWT_SECRET'];

function validateConfig() {
  const missing = REQUIRED.filter((k) => !process.env[k]);
  if (missing.length) {
    log.error({ mod: 'config' },
      `[config] FATAL: missing required environment variable(s): ${missing.join(', ')}.\n` +
      '         Copy .env.example to .env and fill in the values.'
    );
    process.exit(1);
  }

  if (process.env.JWT_SECRET.length < 32) {
    log.error({ mod: 'config' },
      '[config] FATAL: JWT_SECRET must be at least 32 characters.\n' +
      '         Generate one with: openssl rand -hex 32'
    );
    process.exit(1);
  }

  // Optional independent key for AES-256-GCM encrypted platform credentials.
  // When omitted, platformConfig derives its key from JWT_SECRET.
  if (process.env.PLATFORM_CONFIG_ENCRYPTION_KEY && process.env.PLATFORM_CONFIG_ENCRYPTION_KEY.length < 32) {
    log.error({ mod: 'config' }, '[config] FATAL: PLATFORM_CONFIG_ENCRYPTION_KEY must be at least 32 characters when set.');
    process.exit(1);
  }

  // Reverse-proxy trust is deliberately restricted to one hop. The public
  // deployment binds backend ports to host loopback and Nginx overwrites
  // X-Forwarded-For with $remote_addr before forwarding.
  if (process.env.TRUST_PROXY_HOPS && process.env.TRUST_PROXY_HOPS !== '1') {
    log.error({ mod: 'config' }, '[config] FATAL: TRUST_PROXY_HOPS supports only "1" when explicitly set.');
    process.exit(1);
  }

  // Document-hash key (src/lib/docHash.js): REQUIRED in production so the
  // service can never silently fall back to a derived key after a key
  // change — that would mint hashes unable to match previously stored rows.
  if (process.env.NODE_ENV === 'production' && !process.env.KYC_DOC_HMAC_KEY) {
    log.error({ mod: 'config' },
      '[config] FATAL: KYC_DOC_HMAC_KEY must be set in production (>= 32 characters).\n' +
      '         Generate one with: openssl rand -hex 32\n' +
      '         Persist it in your secret store — losing it breaks duplicate-document matching.'
    );
    process.exit(1);
  }

  if (process.env.KYC_DOC_HMAC_KEY && process.env.KYC_DOC_HMAC_KEY.length < 32) {
    log.error({ mod: 'config' },
      '[config] FATAL: KYC_DOC_HMAC_KEY must be at least 32 characters when set.\n' +
      '         Generate one with: openssl rand -hex 32'
    );
    process.exit(1);
  }

  // Previous key kept during rotation (see README "HMAC key rotation").
  if (process.env.KYC_DOC_HMAC_KEY_PREVIOUS && process.env.KYC_DOC_HMAC_KEY_PREVIOUS.length < 32) {
    log.error({ mod: 'config' }, '[config] FATAL: KYC_DOC_HMAC_KEY_PREVIOUS must be at least 32 characters when set.');
    process.exit(1);
  }

  // Optional dedicated OTP hashing key (src/lib/otpStore.js). When set it must
  // be strong; when unset the validated JWT_SECRET is used instead, so OTPs
  // are never hashed with a weak or derived value.
  if (process.env.OTP_HMAC_KEY && process.env.OTP_HMAC_KEY.length < 32) {
    log.error({ mod: 'config' }, '[config] FATAL: OTP_HMAC_KEY must be at least 32 characters when set.\n' +
      '         Generate one with: openssl rand -hex 32');
    process.exit(1);
  }

  // Native push is optional. When configured, validate the service-account
  // envelope at boot so a malformed credential never silently disables FCM.
  if (process.env.FCM_SERVICE_ACCOUNT_JSON) {
    try {
      const serviceAccount = JSON.parse(process.env.FCM_SERVICE_ACCOUNT_JSON);
      if (!serviceAccount.project_id || !serviceAccount.client_email || !serviceAccount.private_key) {
        throw new Error('missing required service-account fields');
      }
    } catch {
      log.error({ mod: 'config' }, '[config] FATAL: FCM_SERVICE_ACCOUNT_JSON must be valid service-account JSON with project_id, client_email and private_key.');
      process.exit(1);
    }
  }

  // Production CORS: an empty allowlist blocks every browser request, the
  // localhost dev default is never a valid production origin, and a wildcard
  // would defeat the origin allowlist used by both the CORS middleware and
  // the WebSocket server's Origin check. Fail fast on all three.
  if (process.env.NODE_ENV === 'production') {
    const origins = String(process.env.CORS_ORIGINS || '')
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean);

    if (origins.length === 0) {
      log.error({ mod: 'config' }, '[config] FATAL: CORS_ORIGINS must be set in production.');
      process.exit(1);
    }

    const invalid = [];
    for (const o of origins) {
      if (o === '*') {
        invalid.push(`'*' — wildcard origins are not allowed`);
      } else if (/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(o)) {
        invalid.push(`${o} — localhost is not a valid production origin`);
      } else if (!/^https?:\/\/[^/\s]+$/.test(o)) {
        invalid.push(`${o} — must be an absolute http(s) origin (e.g. https://app.example.com)`);
      }
    }
    if (invalid.length) {
      log.error({ mod: 'config' }, `[config] FATAL: invalid CORS_ORIGINS in production: ${invalid.join('; ')}`);
      process.exit(1);
    }

    // OTP storage must be shared across instances in production. The
    // process-local backend silently breaks login behind a load balancer
    // (the instance that issued the code is rarely the one verifying it),
    // so an explicit opt-out is refused rather than honoured.
    const otpStore = String(process.env.OTP_STORE || '').trim().toLowerCase();
    if (otpStore === 'memory') {
      log.error({ mod: 'config' },
        '[config] FATAL: OTP_STORE=memory is not allowed in production.\n' +
        '         Use OTP_STORE=redis (or leave OTP_STORE unset — redis is the\n' +
        '         production default) so every instance shares OTP state.'
      );
      process.exit(1);
    }
    if (otpStore && otpStore !== 'redis') {
      log.error({ mod: 'config' }, `[config] FATAL: invalid OTP_STORE value "${otpStore}" (expected "redis" or "memory").`);
      process.exit(1);
    }
  }
}

module.exports = { validateConfig, REQUIRED };

// test/config.test.js — boot-time configuration validation.
// Guards against deploying with a missing/weak JWT_SECRET.
const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { validateConfig } = require('../src/lib/config');

// validateConfig calls process.exit — intercept it so tests don't die.
function withInterceptedExit(fn) {
  const originalExit = process.exit;
  let exitCode = null;
  process.exit = (code) => {
    exitCode = code;
    throw new Error(`process.exit(${code})`);
  };
  try {
    fn();
  } catch (err) {
    if (!err.message.startsWith('process.exit(')) throw err;
  } finally {
    process.exit = originalExit;
  }
  return exitCode;
}

const KEYS = ['DATABASE_URL', 'JWT_SECRET', 'CORS_ORIGINS', 'NODE_ENV', 'KYC_DOC_HMAC_KEY', 'KYC_DOC_HMAC_KEY_PREVIOUS', 'OTP_HMAC_KEY', 'OTP_STORE', 'FCM_SERVICE_ACCOUNT_JSON', 'TRUST_PROXY_HOPS', 'PLATFORM_CONFIG_ENCRYPTION_KEY'];
let saved;

beforeEach(() => {
  saved = {};
  for (const k of KEYS) saved[k] = process.env[k];
});

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe('validateConfig', () => {
  test('passes with all required vars set', () => {
    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/db';
    process.env.JWT_SECRET = 'a'.repeat(48);
    const code = withInterceptedExit(() => validateConfig());
    assert.equal(code, null, 'should not exit');
  });

  test('rejects a weak platform credential encryption key', () => {
    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/db';
    process.env.JWT_SECRET = 'a'.repeat(48);
    process.env.PLATFORM_CONFIG_ENCRYPTION_KEY = 'too-short';
    const code = withInterceptedExit(() => validateConfig());
    assert.equal(code, 1);
  });

  test('accepts a strong independent platform credential encryption key', () => {
    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/db';
    process.env.JWT_SECRET = 'a'.repeat(48);
    process.env.PLATFORM_CONFIG_ENCRYPTION_KEY = 'b'.repeat(48);
    const code = withInterceptedExit(() => validateConfig());
    assert.equal(code, null);
  });

  test('accepts exactly one explicitly trusted reverse-proxy hop', () => {
    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/db';
    process.env.JWT_SECRET = 'a'.repeat(48);
    process.env.TRUST_PROXY_HOPS = '1';
    const code = withInterceptedExit(() => validateConfig());
    assert.equal(code, null);
  });

  test('rejects an unreviewed reverse-proxy hop count', () => {
    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/db';
    process.env.JWT_SECRET = 'a'.repeat(48);
    process.env.TRUST_PROXY_HOPS = '2';
    const code = withInterceptedExit(() => validateConfig());
    assert.equal(code, 1);
  });

  test('exits when DATABASE_URL is missing', () => {
    delete process.env.DATABASE_URL;
    process.env.JWT_SECRET = 'a'.repeat(48);
    const code = withInterceptedExit(() => validateConfig());
    assert.equal(code, 1);
  });

  test('exits when JWT_SECRET is missing', () => {
    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/db';
    delete process.env.JWT_SECRET;
    const code = withInterceptedExit(() => validateConfig());
    assert.equal(code, 1);
  });

  test('exits when JWT_SECRET is too short', () => {
    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/db';
    process.env.JWT_SECRET = 'short';
    const code = withInterceptedExit(() => validateConfig());
    assert.equal(code, 1);
  });

  test('exits in production with empty CORS_ORIGINS', () => {
    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/db';
    process.env.JWT_SECRET = 'a'.repeat(48);
    process.env.NODE_ENV = 'production';
    process.env.CORS_ORIGINS = '   ';
    const code = withInterceptedExit(() => validateConfig());
    assert.equal(code, 1);
  });

  test('exits when optional FCM service-account JSON is malformed', () => {
    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/db';
    process.env.JWT_SECRET = 'a'.repeat(48);
    process.env.FCM_SERVICE_ACCOUNT_JSON = '{not-json';
    const code = withInterceptedExit(() => validateConfig());
    assert.equal(code, 1);
  });

  test('exits when FCM service-account JSON omits required fields', () => {
    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/db';
    process.env.JWT_SECRET = 'a'.repeat(48);
    process.env.FCM_SERVICE_ACCOUNT_JSON = JSON.stringify({ project_id: 'test' });
    const code = withInterceptedExit(() => validateConfig());
    assert.equal(code, 1);
  });

  test('accepts a complete optional FCM service-account envelope', () => {
    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/db';
    process.env.JWT_SECRET = 'a'.repeat(48);
    process.env.FCM_SERVICE_ACCOUNT_JSON = JSON.stringify({
      project_id: 'test-project',
      client_email: 'firebase@example.test',
      private_key: 'not-used-by-config-validation'
    });
    const code = withInterceptedExit(() => validateConfig());
    assert.equal(code, null);
  });

  test('does not exit in development without CORS_ORIGINS', () => {
    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/db';
    process.env.JWT_SECRET = 'a'.repeat(48);
    process.env.NODE_ENV = 'development';
    delete process.env.CORS_ORIGINS;
    const code = withInterceptedExit(() => validateConfig());
    assert.equal(code, null);
  });

  // ---- Review finding 5 — KYC_DOC_HMAC_KEY management ----
  test('exits in production when KYC_DOC_HMAC_KEY is missing', () => {
    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/db';
    process.env.JWT_SECRET = 'a'.repeat(48);
    process.env.NODE_ENV = 'production';
    process.env.CORS_ORIGINS = 'https://app.example.com';
    delete process.env.KYC_DOC_HMAC_KEY;
    delete process.env.KYC_DOC_HMAC_KEY_PREVIOUS;
    const code = withInterceptedExit(() => validateConfig());
    assert.equal(code, 1, 'production must refuse to boot without a dedicated key');
  });

  test('exits in production even when KYC_DOC_HMAC_KEY_PREVIOUS is set (no silent fallback)', () => {
    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/db';
    process.env.JWT_SECRET = 'a'.repeat(48);
    process.env.NODE_ENV = 'production';
    process.env.CORS_ORIGINS = 'https://app.example.com';
    delete process.env.KYC_DOC_HMAC_KEY;
    process.env.KYC_DOC_HMAC_KEY_PREVIOUS = 'b'.repeat(40);
    const code = withInterceptedExit(() => validateConfig());
    assert.equal(code, 1, 'a rotation key must never substitute for the current key');
  });

  test('passes in production with a strong KYC_DOC_HMAC_KEY', () => {
    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/db';
    process.env.JWT_SECRET = 'a'.repeat(48);
    process.env.NODE_ENV = 'production';
    process.env.CORS_ORIGINS = 'https://app.example.com';
    process.env.KYC_DOC_HMAC_KEY = 'k'.repeat(40);
    delete process.env.KYC_DOC_HMAC_KEY_PREVIOUS;
    const code = withInterceptedExit(() => validateConfig());
    assert.equal(code, null);
  });

  test('exits in production when KYC_DOC_HMAC_KEY is set but too short', () => {
    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/db';
    process.env.JWT_SECRET = 'a'.repeat(48);
    process.env.NODE_ENV = 'production';
    process.env.CORS_ORIGINS = 'https://app.example.com';
    process.env.KYC_DOC_HMAC_KEY = 'short-key';
    const code = withInterceptedExit(() => validateConfig());
    assert.equal(code, 1);
  });

  test('exits when KYC_DOC_HMAC_KEY_PREVIOUS is set but too short', () => {
    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/db';
    process.env.JWT_SECRET = 'a'.repeat(48);
    process.env.NODE_ENV = 'development';
    delete process.env.KYC_DOC_HMAC_KEY;
    process.env.KYC_DOC_HMAC_KEY_PREVIOUS = 'short';
    const code = withInterceptedExit(() => validateConfig());
    assert.equal(code, 1);
  });

  // ---- Production readiness — production CORS must never fall back to the
  // ---- localhost dev default and must never allow a wildcard origin.
  test('exits in production when CORS_ORIGINS points at localhost', () => {
    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/db';
    process.env.JWT_SECRET = 'a'.repeat(48);
    process.env.NODE_ENV = 'production';
    process.env.CORS_ORIGINS = 'http://localhost:3000';
    process.env.KYC_DOC_HMAC_KEY = 'k'.repeat(40);
    delete process.env.KYC_DOC_HMAC_KEY_PREVIOUS;
    const code = withInterceptedExit(() => validateConfig());
    assert.equal(code, 1, 'localhost must be rejected as a production origin');
  });

  test('exits in production when any entry in the list is localhost', () => {
    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/db';
    process.env.JWT_SECRET = 'a'.repeat(48);
    process.env.NODE_ENV = 'production';
    process.env.CORS_ORIGINS = 'https://app.example.com, http://localhost:5173';
    process.env.KYC_DOC_HMAC_KEY = 'k'.repeat(40);
    delete process.env.KYC_DOC_HMAC_KEY_PREVIOUS;
    const code = withInterceptedExit(() => validateConfig());
    assert.equal(code, 1, 'one bad entry invalidates the whole allowlist');
  });

  test('exits in production when CORS_ORIGINS is a wildcard', () => {
    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/db';
    process.env.JWT_SECRET = 'a'.repeat(48);
    process.env.NODE_ENV = 'production';
    process.env.CORS_ORIGINS = '*';
    process.env.KYC_DOC_HMAC_KEY = 'k'.repeat(40);
    delete process.env.KYC_DOC_HMAC_KEY_PREVIOUS;
    const code = withInterceptedExit(() => validateConfig());
    assert.equal(code, 1, 'wildcard origins must be rejected');
  });

  test('exits in production when a CORS origin is not an absolute http(s) origin', () => {
    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/db';
    process.env.JWT_SECRET = 'a'.repeat(48);
    process.env.NODE_ENV = 'production';
    process.env.CORS_ORIGINS = 'app.example.com';
    process.env.KYC_DOC_HMAC_KEY = 'k'.repeat(40);
    delete process.env.KYC_DOC_HMAC_KEY_PREVIOUS;
    const code = withInterceptedExit(() => validateConfig());
    assert.equal(code, 1, 'scheme-less origins must be rejected');
  });

  test('passes in production with a real https origin list', () => {
    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/db';
    process.env.JWT_SECRET = 'a'.repeat(48);
    process.env.NODE_ENV = 'production';
    process.env.CORS_ORIGINS = 'https://app.example.com,https://admin.example.com:8443';
    process.env.KYC_DOC_HMAC_KEY = 'k'.repeat(40);
    delete process.env.KYC_DOC_HMAC_KEY_PREVIOUS;
    const code = withInterceptedExit(() => validateConfig());
    assert.equal(code, null, 'valid production origins must be accepted');
  });

  test('development still accepts localhost origins', () => {
    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/db';
    process.env.JWT_SECRET = 'a'.repeat(48);
    process.env.NODE_ENV = 'development';
    process.env.CORS_ORIGINS = 'http://localhost:3000,http://localhost:5173';
    const code = withInterceptedExit(() => validateConfig());
    assert.equal(code, null, 'local development must stay convenient');
  });

  // ---- OTP storage: production must never run on the process-local store,
  // ---- which silently breaks login across replicas (finding 4).
  test('exits in production when OTP_STORE=memory', () => {
    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/db';
    process.env.JWT_SECRET = 'a'.repeat(48);
    process.env.NODE_ENV = 'production';
    process.env.CORS_ORIGINS = 'https://app.example.com';
    process.env.KYC_DOC_HMAC_KEY = 'k'.repeat(40);
    delete process.env.KYC_DOC_HMAC_KEY_PREVIOUS;
    process.env.OTP_STORE = 'memory';
    const code = withInterceptedExit(() => validateConfig());
    assert.equal(code, 1, 'the insecure OTP backend must be refused in production');
  });

  test('exits in production when OTP_STORE has an unknown value', () => {
    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/db';
    process.env.JWT_SECRET = 'a'.repeat(48);
    process.env.NODE_ENV = 'production';
    process.env.CORS_ORIGINS = 'https://app.example.com';
    process.env.KYC_DOC_HMAC_KEY = 'k'.repeat(40);
    delete process.env.KYC_DOC_HMAC_KEY_PREVIOUS;
    process.env.OTP_STORE = 'sqlite';
    const code = withInterceptedExit(() => validateConfig());
    assert.equal(code, 1, 'a typo must not silently select an unexpected backend');
  });

  test('passes in production with OTP_STORE=redis (and with it unset)', () => {
    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/db';
    process.env.JWT_SECRET = 'a'.repeat(48);
    process.env.NODE_ENV = 'production';
    process.env.CORS_ORIGINS = 'https://app.example.com';
    process.env.KYC_DOC_HMAC_KEY = 'k'.repeat(40);
    delete process.env.KYC_DOC_HMAC_KEY_PREVIOUS;

    process.env.OTP_STORE = 'redis';
    assert.equal(withInterceptedExit(() => validateConfig()), null);

    delete process.env.OTP_STORE;
    assert.equal(withInterceptedExit(() => validateConfig()), null, 'unset = redis default in production');
  });

  test('exits when OTP_HMAC_KEY is set but too short', () => {
    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/db';
    process.env.JWT_SECRET = 'a'.repeat(48);
    process.env.NODE_ENV = 'development';
    process.env.OTP_HMAC_KEY = 'short';
    const code = withInterceptedExit(() => validateConfig());
    assert.equal(code, 1, 'a weak OTP hashing key must be refused');
  });
});

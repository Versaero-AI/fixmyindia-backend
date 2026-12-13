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

const KEYS = ['DATABASE_URL', 'JWT_SECRET', 'CORS_ORIGINS', 'NODE_ENV', 'KYC_DOC_HMAC_KEY', 'KYC_DOC_HMAC_KEY_PREVIOUS'];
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
});

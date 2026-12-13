// test/helpers/testDbGuard.js
// Safety guard for the integration test suite (review finding 3):
// integration tests may only ever run against an EXPLICITLY configured and
// RECOGNIZABLE test database. The guard refuses (throws) when the target is
// missing from the allow-list of conditions — it is never a silent skip for
// unsafe targets, so a misconfigured runner fails loudly instead of writing
// fixtures into a real database.

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function normalizeUrl(u) {
  return String(u || '').trim().replace(/\/+$/, '');
}

// Returns { database, host } when the URL is a safe, recognizable test
// database. Throws (refusal) in every other case.
function assertSafeTestDatabase({ testUrl, devUrl, nodeEnv } = {}) {
  const env = nodeEnv !== undefined ? nodeEnv : process.env.NODE_ENV;

  if (!testUrl || !String(testUrl).trim()) {
    throw new Error(
      'TEST_DATABASE_URL is not set — integration tests require an explicitly configured test database.'
    );
  }

  if (String(env || '').toLowerCase() === 'production') {
    throw new Error('Refusing to run integration tests with NODE_ENV=production.');
  }

  let url;
  try {
    url = new URL(String(testUrl).trim());
  } catch {
    throw new Error('TEST_DATABASE_URL is not a valid URL.');
  }

  if (url.protocol !== 'postgresql:' && url.protocol !== 'postgres:') {
    throw new Error(
      `Refusing database protocol "${url.protocol}" — only postgresql:// is recognized.`
    );
  }

  const database = url.pathname.replace(/^\//, '').split('?')[0];
  if (!database) {
    throw new Error('TEST_DATABASE_URL does not name a database.');
  }

  // Unrecognized database: the name must clearly mark it as a test database.
  if (!/test/i.test(database)) {
    throw new Error(
      `Refusing to run integration tests against unrecognized database "${database}" — ` +
      'the TEST database name must contain "test".'
    );
  }

  // Production databases are (almost) never on loopback; refuse anything else.
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error(
      `Refusing non-loopback database host "${url.hostname}" for integration tests.`
    );
  }

  // Never point the tests at the configured development/production URL.
  const dev = devUrl !== undefined ? devUrl : process.env.DATABASE_URL;
  if (dev && normalizeUrl(dev) === normalizeUrl(testUrl)) {
    throw new Error('TEST_DATABASE_URL must differ from DATABASE_URL.');
  }

  return { database, host: url.hostname };
}

// Decide run-vs-skip for the integration suite AFTER the safety guard.
//
// Contract (review finding 3, requirements 9 + 10):
//   - Any safety violation — missing TEST_DATABASE_URL, production NODE_ENV,
//     unrecognized/production-looking database name, non-loopback host,
//     TEST_DATABASE_URL == DATABASE_URL, bad protocol — THROWS. A guard
//     failure is a hard failure, NEVER a silent or reported "skip".
//   - The ONLY skip case: the target passed every safety check but
//     PostgreSQL is unreachable there. Then run=false with a clear reason;
//     the suite must not fall back to any other database.
function prepareIntegrationDatabase({ testUrl, reachable, devUrl, nodeEnv } = {}) {
  // Throws on any safety violation — must happen before reachability is
  // even considered, so an unsafe target can never be downgraded to a skip.
  const info = assertSafeTestDatabase({ testUrl, devUrl, nodeEnv });

  if (!reachable) {
    return {
      run: false,
      info,
      skipReason:
        `PostgreSQL is unavailable at the configured TEST_DATABASE_URL ` +
        `(database "${info.database}", host ${info.host}) — integration tests SKIPPED ` +
        '(never executed, and never redirected to another database).\n' +
        'Start PostgreSQL and prepare the test database:\n' +
        '  createdb fixmyindia_test\n' +
        '  DATABASE_URL=<TEST_DATABASE_URL> npx prisma migrate deploy'
    };
  }

  return { run: true, info, skipReason: false };
}

module.exports = { assertSafeTestDatabase, prepareIntegrationDatabase, LOOPBACK_HOSTS, normalizeUrl };

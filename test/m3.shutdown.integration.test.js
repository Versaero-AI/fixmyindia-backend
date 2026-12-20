// test/m3.shutdown.integration.test.js — Phase 2 M3 (Observability &
// Realtime Integrity) RES-02 INTEGRATION tests: the WebSocket node's graceful
// shutdown is BOUNDED in every situation, not just the happy one.
//
//   1. clean drain            -> exit 0, in milliseconds
//   2. a client that ignores the close frame (socket paused) -> still exit 0,
//      after the 2s drain + terminate, not a hang PM2 would SIGKILL
//   3. a dependency that never answers quit (dead Redis)      -> the 10s
//      backstop exits 1, so "shutdown <= 10 s" holds even then
//
// All three were measured against the real binary before these thresholds
// were chosen (≈30 ms / ≈2.0 s / ≈10.0 s respectively).
//
// Database safety: IDENTICAL contract to the other integration suites —
// missing/unsafe TEST_DATABASE_URL is a HARD FAILURE at load (never a skip).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('child_process');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');
require('dotenv').config();

const { assertSafeTestDatabase, prepareIntegrationDatabase } = require('./helpers/testDbGuard');

const REPO_ROOT = path.join(__dirname, '..');
const CLEAN_PORT = Number(process.env.TEST_M3_CLEAN_PORT || 4360);
const STUBBORN_PORT = Number(process.env.TEST_M3_STUBBORN_PORT || 4361);
const DEAD_REDIS_PORT = Number(process.env.TEST_M3_DEAD_PORT || 4362);
const TEST_ORIGINS = 'https://app.example.test,http://localhost:5173';

// A Redis endpoint that is guaranteed to refuse every connection. Loopback and
// a high, unused port: nothing listens there, so quit() can never complete.
const DEAD_REDIS_URL = 'redis://127.0.0.1:6399';

// --- Safety guard (runs at load): REFUSE missing/unsafe targets outright. ---
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

let testDbInfo;
try {
  testDbInfo = assertSafeTestDatabase({ testUrl: TEST_DATABASE_URL });
} catch (err) {
  throw new Error(
    'Integration test safety guard refused execution — fix the configuration (see README §2.1):\n' +
    err.message
  );
}

function probeDb(testUrl) {
  const script =
    "require('dotenv').config();" +
    "const p=require('./src/config/prisma');" +
    "p.$queryRawUnsafe('SELECT 1').then(()=>process.exit(0)).catch(()=>process.exit(1));";
  const r = spawnSync(process.execPath, ['-e', script], {
    cwd: REPO_ROOT,
    timeout: 20000,
    env: { ...process.env, DATABASE_URL: testUrl }
  });
  return r.status === 0;
}

const plan = prepareIntegrationDatabase({
  testUrl: TEST_DATABASE_URL,
  reachable: probeDb(TEST_DATABASE_URL)
});

const dbOk = plan.run;
if (dbOk) process.env.DATABASE_URL = TEST_DATABASE_URL;
const SKIP = dbOk ? false : plan.skipReason;

const prisma = dbOk ? require('../src/config/prisma') : null;
const { redis, quit: quitRedis } = dbOk
  ? require('../src/lib/redis')
  : { redis: null, quit: async () => {} };

const spawned = [];
let probeUserId = null;

// --- Helpers ----------------------------------------------------------------
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function spawnWs(port, extraEnv = {}) {
  const out = [];
  const proc = spawn(process.execPath, ['ws-server.js'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      DATABASE_URL: TEST_DATABASE_URL,
      NODE_ENV: 'test',
      CORS_ORIGINS: TEST_ORIGINS,
      WS_PORT: String(port),
      ...extraEnv
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  proc.stdout.on('data', (d) => out.push(d.toString()));
  proc.stderr.on('data', (d) => out.push(d.toString()));
  proc.text = () => out.join('');
  spawned.push(proc);
  return proc;
}

async function waitListening(proc, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (/listening on ws:\/\//.test(proc.text())) return;
    if (proc.exitCode !== null) {
      throw new Error(`ws-server exited early (${proc.exitCode}):\n${proc.text()}`);
    }
    await sleep(50);
  }
  throw new Error(`ws-server never reported listening:\n${proc.text()}`);
}

/** SIGTERM the process and return { code, ms }. */
function terminate(proc, timeoutMs = 15000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`ws-server did not exit within ${timeoutMs}ms:\n${proc.text()}`)),
      timeoutMs
    );
    proc.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, ms: Date.now() - started });
    });
    proc.kill('SIGTERM');
  });
}

async function killQuietly(proc) {
  if (!proc || proc.exitCode !== null) return;
  proc.kill('SIGKILL');
  const deadline = Date.now() + 3000;
  while (proc.exitCode === null && Date.now() < deadline) await sleep(50);
}

// ===========================================================================
before(async () => {
  if (!dbOk) return;
  await prisma.user.findFirst({ select: { govtState: true, govtDistrict: true } });
  const rows = await prisma.$queryRawUnsafe('SELECT current_database() AS db');
  const currentDb = rows && rows[0] && String(rows[0].db);
  assert.equal(
    currentDb,
    testDbInfo.database,
    `integration tests must run against test database "${testDbInfo.database}", connected to "${currentDb}"`
  );
});

after(async () => {
  for (const proc of spawned) await killQuietly(proc);
  if (dbOk) {
    if (probeUserId) {
      await prisma.user.deleteMany({ where: { id: probeUserId } }).catch(() => {});
    }
    await quitRedis();
    await prisma.$disconnect();
  }
});

// ===========================================================================
test('RES-02: a clean SIGTERM drains and exits 0 well inside 10s', { skip: SKIP }, async () => {
  const proc = spawnWs(CLEAN_PORT);
  await waitListening(proc);

  const { code, ms } = await terminate(proc);
  assert.equal(code, 0, `clean shutdown must exit 0:\n${proc.text()}`);
  assert.ok(ms <= 6000, `shutdown took ${ms}ms (requirement: <= 10s)`);
  assert.match(proc.text(), /graceful shutdown complete/);
  assert.doesNotMatch(proc.text(), /forced shutdown after timeout/,
    'the backstop must not be needed on the happy path');
});

// ===========================================================================
test('RES-02: a client that ignores the close frame cannot hold the process', { skip: SKIP }, async () => {
  // A socket in OPEN state whose peer never reads: the close handshake can
  // never complete, which is exactly the case that used to hang shutdown.
  const phone = '7' + String(Date.now() % 100000000).padStart(8, '0') + '9';
  const user = await prisma.user.create({
    data: { phone, displayName: 'm3-shutdown-probe' }
  });
  probeUserId = user.id;

  const ticket = crypto.randomBytes(24).toString('base64url');
  await redis.set(`ws-ticket:${ticket}`, user.id, 'EX', 60);

  const proc = spawnWs(STUBBORN_PORT);
  await waitListening(proc);

  const ws = new WebSocket(`ws://127.0.0.1:${STUBBORN_PORT}/?ticket=${ticket}`);
  await new Promise((resolve, reject) => {
    ws.on('open', resolve);
    ws.on('error', reject);
    ws.on('close', () => reject(new Error('socket closed before the handshake completed')));
  });
  await new Promise((resolve) => ws.once('message', resolve)); // the `connected` frame
  // Stop reading: the server's 1001 close frame will never be answered.
  ws._socket.pause();

  try {
    const { code, ms } = await terminate(proc);
    assert.equal(code, 0, `a stubborn peer must not turn shutdown into a failure:\n${proc.text()}`);
    assert.ok(ms <= 6000, `shutdown took ${ms}ms (requirement: <= 10s)`);
    assert.match(proc.text(), /terminating 1 socket\(s\) that ignored the close/);
    assert.match(proc.text(), /graceful shutdown complete/);
  } finally {
    try { ws.terminate(); } catch { /* already gone */ }
    await redis.del(`ws-ticket:${ticket}`).catch(() => {});
  }
});

// ===========================================================================
test('RES-02: the 10s backstop fires when a dependency never answers', { skip: SKIP }, async () => {
  const proc = spawnWs(DEAD_REDIS_PORT, { REDIS_URL: DEAD_REDIS_URL });
  await waitListening(proc);

  const { code, ms } = await terminate(proc, 15000);
  assert.equal(code, 1,
    `a drain that cannot finish must be reported as a failure, not a silent success:\n${proc.text()}`);
  assert.ok(ms >= 9000 && ms <= 12000,
    `the backstop must fire at 10s (took ${ms}ms)`);
  assert.match(proc.text(), /forced shutdown after timeout/);
});

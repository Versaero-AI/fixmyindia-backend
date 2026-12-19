// test/m3.metrics.unit.test.js — Phase 2 M3 (Observability & Realtime
// Integrity) metrics unit tests.
//
// OBS-02: every series of the M3 metrics pack is emitted with BOUNDED label
//         values (C-19), and the three rate-limit verdicts are counted at the
//         exact places they happen: `allowed` on pass-through, `throttled`
//         from the instrumented 429 handler, `fail_closed` from the Redis
//         store's catch. Proven over a real HTTP round trip, not by grep.
// RES-04: /readyz reports `checks.mqtt` without gating readiness (structural).
// RES-01: admin status change publishes the revocation control event (struct).
// RES-02: the WS shutdown has a hard 10s backstop (structural).
// Dashboards: docs/dashboards/phase2-observability.json parses and references
//         exactly the series the code emits.
//
// The shared Redis module is replaced in require.cache BEFORE the limiter
// factory is loaded: buildLimiters() only needs `redisFailFast` and
// `withTimeout`, and executing the real module would open three TCP
// connections from a unit test.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const express = require('express');

const { stubModule } = require('./helpers/routeHandler');
const { withTimeout } = require('../src/lib/withTimeout');
const metrics = require('../src/lib/metrics');

const REPO_ROOT = path.join(__dirname, '..');

// --- Redis stand-in --------------------------------------------------------
// `eval` rejects on demand so RedisRateStore.increment() takes its fail-closed
// path; `withTimeout` is the REAL helper (the timeout must not be faked).
const redisFailFast = {
  failMode: false,
  eval: async () => {
    if (redisFailFast.failMode) throw new Error('redis unavailable');
    return [1, 60000];
  },
  incr: async () => 1,
  decr: async () => 0,
  del: async () => 1
};
stubModule(require.resolve('../src/lib/redis.js'), {
  redis: {},
  redisSub: {},
  redisFailFast,
  withTimeout,
  publishUserEvent: async () => null,
  publishUserRevocation: async () => false,
  readEventsAfter: async () => [],
  ping: async () => false,
  quit: async () => {}
});

const { buildLimiters, RedisRateStore } = require('../src/middleware/rateLimit');

// The 17 documented limiters — the export keys of buildLimiters() and the
// `limiter` label of rate_limit_decisions_total (M2 API-07 table).
const LIMITER_EXPORTS = [
  'sensitiveLimiter', 'authLimiter', 'otpRequestLimiter', 'wsTicketLimiter',
  'moderationLimiter', 'supportLimiter', 'deviceLimiter', 'whatsappLimiter',
  'usersLimiter', 'reportLimiter', 'voteWriteLimiter', 'commentWriteLimiter',
  'followWriteLimiter', 'chatWriteLimiter', 'postWriteLimiter',
  'govtWriteLimiter', 'notificationWriteLimiter'
];

// The same 17 as they appear in the `limiter` label of
// rate_limit_decisions_total (M2 API-07 table).
const LIMITER_LABELS = [
  'sensitive', 'auth', 'otp-request', 'ws-ticket', 'moderation', 'support',
  'devices', 'whatsapp', 'users', 'report', 'vote-write', 'comment-write',
  'follow-write', 'chat-write', 'post-write', 'govt-write', 'notification-write'
];

// --- helpers ---------------------------------------------------------------
/** Snapshot of every `rate_limit_decisions_total` series. */
function decisions() {
  const out = {};
  for (const line of metrics.render().split('\n')) {
    const m = line.match(/^rate_limit_decisions_total\{limiter="([^"]+)",verdict="([^"]+)"\} (\S+)$/);
    if (m) out[`${m[1]}/${m[2]}`] = Number(m[3]);
  }
  return out;
}

function startApp(middleware) {
  const app = express();
  app.use(middleware);
  app.get('/ping', (req, res) => res.json({ ok: true }));
  return new Promise((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

async function stop(srv) {
  if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
  await new Promise((resolve) => srv.close(resolve));
}

async function get(srv, pathname = '/ping') {
  const res = await fetch(`http://127.0.0.1:${srv.address().port}${pathname}`);
  let body = null;
  try { body = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, body };
}

const read = (p) => fs.readFileSync(path.join(REPO_ROOT, p), 'utf8');

// ===========================================================================
test('C-19: bounded() collapses unknown label values into a fixed set', () => {
  assert.equal(metrics.bounded('auth', LIMITER_LABELS), 'auth');
  assert.equal(metrics.bounded('notification-write', LIMITER_LABELS), 'notification-write');
  // Anything we do not document becomes the fallback — never a new series.
  assert.equal(metrics.bounded('brand-new-limiter', LIMITER_LABELS), 'other');
  assert.equal(metrics.bounded('', LIMITER_LABELS), 'other');
  assert.equal(metrics.bounded(undefined, LIMITER_LABELS), 'other');
  assert.equal(metrics.bounded(42, ['1', '2']), 'other');
  assert.equal(metrics.bounded(42, ['1', '2'], 'unknown'), 'unknown');
  // The fallback itself is never added to `allowed` implicitly.
  assert.equal(metrics.bounded('other', LIMITER_LABELS), 'other');
});

// ===========================================================================
test('OBS-02: allowed / throttled decisions are counted exactly once each', async () => {
  const before = decisions();
  const limiters = buildLimiters(); // NODE_ENV !== production -> MemoryStore
  const srv = await startApp(limiters.authLimiter);
  try {
    // 5 inside the budget -> 200, each counted `allowed`
    for (let i = 0; i < 5; i++) {
      const r = await get(srv);
      assert.equal(r.status, 200, `request ${i + 1} must pass`);
    }
    // 6th -> 429 from the instrumented handler, counted `throttled` only
    const throttledRes = await get(srv);
    assert.equal(throttledRes.status, 429);
    assert.ok(throttledRes.body.error, 'the 429 keeps its documented body');

    const after = decisions();
    assert.equal((after['auth/allowed'] || 0) - (before['auth/allowed'] || 0), 5,
      'exactly five allowed decisions');
    assert.equal((after['auth/throttled'] || 0) - (before['auth/throttled'] || 0), 1,
      'exactly one throttled decision — a throttled request is never also allowed');
    assert.equal((after['auth/fail_closed'] || 0) - (before['auth/fail_closed'] || 0), 0,
      'the memory store never fails closed');
  } finally {
    await stop(srv);
  }
});

test('OBS-02: instrument() keeps the store helpers other code calls', () => {
  const limiters = buildLimiters();
  assert.equal(typeof limiters.authLimiter.resetKey, 'function',
    'resetKey is an own property of express-rate-limit middleware and must survive wrapping');
  assert.equal(typeof limiters.authLimiter.getKey, 'function');
  // The wrapper must not masquerade as the original function: Express uses
  // arity to recognise error handlers, so `length`/`name` are deliberately
  // NOT copied.
  assert.equal(limiters.authLimiter.length, 3);
  assert.equal(limiters.authLimiter.name, 'rateLimited');
});

test('OBS-02: every limiter leaves the factory instrumented, all 17 of them', () => {
  const limiters = buildLimiters();
  assert.deepEqual(Object.keys(limiters).sort(), [...LIMITER_EXPORTS].sort(),
    'buildLimiters() must export every documented limiter');
  for (const [name, fn] of Object.entries(limiters)) {
    assert.equal(typeof fn, 'function', `${name} must be a middleware`);
    assert.equal(fn.name, 'rateLimited', `${name} must be wrapped by instrument()`);
  }
});

// ===========================================================================
test('OBS-02: a Redis store that cannot count fails CLOSED and is counted', async () => {
  const before = decisions();
  const store = new RedisRateStore('auth', {
    windowMs: 60_000,
    limit: 5,
    client: { eval: async () => { throw new Error('redis unavailable'); } }
  });

  const result = await store.increment('1.2.3.4');
  // Fail closed: reported as OVER budget, never as "0 hits so far".
  assert.equal(result.totalHits, 6);
  assert.ok(result.resetTime instanceof Date);

  const after = decisions();
  assert.equal((after['auth/fail_closed'] || 0) - (before['auth/fail_closed'] || 0), 1,
    'the fail-closed decision must be observable');
});

test('OBS-02: fail-closed in production answers 429 and counts both verdicts', async () => {
  const before = decisions();
  const previousEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production'; // RedisRateStore is only built in production
  let limiters;
  try {
    limiters = buildLimiters();
  } finally {
    process.env.NODE_ENV = previousEnv;
  }

  redisFailFast.failMode = true;
  const srv = await startApp(limiters.authLimiter);
  try {
    const r = await get(srv);
    assert.equal(r.status, 429, 'an uncountable request must never be allowed through');
    const after = decisions();
    assert.equal((after['auth/fail_closed'] || 0) - (before['auth/fail_closed'] || 0), 1);
    assert.equal((after['auth/throttled'] || 0) - (before['auth/throttled'] || 0), 1,
      'fail_closed is a subset of throttled — the client still saw a 429');
    assert.equal((after['auth/allowed'] || 0) - (before['auth/allowed'] || 0), 0);
  } finally {
    redisFailFast.failMode = false;
    await stop(srv);
  }
});

// ===========================================================================
test('OBS-02: the dashboard exists and queries only series the code emits', () => {
  const file = path.join(REPO_ROOT, 'docs/dashboards/phase2-observability.json');
  const dash = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(Array.isArray(dash.panels) && dash.panels.length >= 8,
    'one panel per series family');
  assert.equal(typeof dash.uid, 'string');

  // series name -> the source file that must emit it
  const emitted = {
    auth_otp_total: 'src/modules/auth/auth.routes.js',
    auth_login_total: 'src/modules/auth/auth.routes.js',
    rate_limit_decisions_total: 'src/middleware/rateLimit.js',
    file_access_total: 'src/modules/storage/fileRoutes.js',
    ws_handshake_total: 'ws-server.js',
    notify_failures_total: 'src/modules/notifications/service.js',
    redis_up: 'src/lib/redis.js',
    mqtt_up: 'src/lib/mqtt.js'
  };

  const exprs = dash.panels
    .flatMap((p) => p.targets || [])
    .map((t) => t.expr)
    .filter(Boolean)
    .join('\n');
  assert.ok(exprs.length > 0, 'every panel needs a query');

  for (const [name, source] of Object.entries(emitted)) {
    assert.ok(exprs.includes(name), `dashboard must query ${name}`);
    assert.ok(read(source).includes(`'${name}'`), `${source} must emit ${name}`);
  }
  // No panel may reference a series nobody emits.
  const known = new Set(Object.keys(emitted));
  for (const m of exprs.matchAll(/\b([a-z][a-z0-9_]*(?:_total|_up))\b/g)) {
    assert.ok(known.has(m[1]), `dashboard queries unknown series ${m[1]}`);
  }
});

// ===========================================================================
test('OBS-02/C-19: every documented label value has a real call site', () => {
  const auth = read('src/modules/auth/auth.routes.js');
  const OTP_RESULTS = ['issued', 'throttled', 'store_unavailable', 'sent', 'fallback', 'failed'];
  const LOGIN_RESULTS = ['success', 'invalid', 'expired', 'locked', 'blocked', 'store_unavailable', 'error'];
  // Issue/throttle/store outcomes are per flow; the delivery outcomes live in
  // deliverOtp(), which receives the flow as `kind`.
  for (const kind of ['login', 'enable']) {
    for (const result of ['issued', 'throttled', 'store_unavailable']) {
      assert.ok(auth.includes(`countOtp('${kind}', '${result}')`),
        `auth_otp_total{kind="${kind}",result="${result}"} must be reachable`);
    }
  }
  for (const result of OTP_RESULTS.filter((r) => ['sent', 'fallback', 'failed'].includes(r))) {
    assert.ok(auth.includes(`countOtp(kind, '${result}')`),
      `auth_otp_total{result="${result}"} must be reachable`);
  }
  for (const result of LOGIN_RESULTS) {
    assert.ok(auth.includes(`countLogin('${result}')`),
      `auth_login_total{result="${result}"} must be reachable`);
  }

  const files = read('src/modules/storage/fileRoutes.js');
  for (const result of ['allowed', 'denied', 'error']) {
    assert.ok(new RegExp(`countFileAccess\\(res,[^)]*'${result}'`).test(files),
      `file_access_total{result="${result}"} must be reachable`);
  }

  const ws = read('ws-server.js');
  for (const outcome of ['accepted', 'refused', 'aborted']) {
    assert.ok(ws.includes(`countHandshake('${outcome}'`),
      `ws_handshake_total{outcome="${outcome}"} must be reachable`);
  }
  // Every handshake refusal goes through the helper that counts it.
  const refusalSites = ws.match(/(?<![.\w])refuse\(ws, /g) || [];
  assert.ok(refusalSites.length >= 6,
    `expected every handshake refusal to use refuse(), found ${refusalSites.length}`);

  const notify = read('src/modules/notifications/service.js');
  for (const stage of ['create', 'publish', 'registry', 'mqtt']) {
    assert.ok(notify.includes(`countNotifyFailure('${stage}')`),
      `notify_failures_total{stage="${stage}"} must be reachable`);
  }
  // Pre-registered at 0 so an alert never waits for the first failure.
  assert.ok(notify.includes('for (const stage of NOTIFY_STAGES)'),
    'notify_failures_total must be pre-registered at load time');

  assert.ok(read('src/lib/redis.js').includes("metrics.setGauge('redis_up'"));
  assert.ok(read('src/lib/mqtt.js').includes("metrics.setGauge('mqtt_up'"));
});

// ===========================================================================
test('RES-04: /readyz reports mqtt but only database+redis gate readiness', () => {
  const src = read('src/server.js');
  assert.ok(src.includes("checks.mqtt = mqttConnected() ? 'ok' : 'degraded'"),
    'MQTT state must be reported');
  assert.ok(src.includes("const ready = checks.database === 'ok' && checks.redis === 'ok'"),
    'a dead push-fallback broker must not take the API out of rotation');
  assert.ok(!src.includes("Object.values(checks).every"),
    'readiness must not be derived from every check (that is what M3 removed)');
});

test('RES-01: an admin status change publishes the revocation control event', () => {
  const admin = read('src/modules/admin/admin.routes.js');
  const publishIdx = admin.indexOf('await publishUserRevocation(userId, status)');
  assert.ok(publishIdx > -1, 'the publish must happen after the status row is updated');
  // Ordering: the row is written first, the control event second, the response
  // third — and a pub/sub failure is caught, so it can never fail the action.
  const updateIdx = admin.lastIndexOf('tx.user.update', publishIdx);
  const transactionIdx = admin.lastIndexOf('await prisma.$transaction', updateIdx);
  assert.ok(transactionIdx > -1 && updateIdx > transactionIdx && publishIdx > updateIdx,
    'the status update must run in a transaction before the revocation publish');
  const respondIdx = admin.indexOf('res.json(user)', publishIdx);
  assert.ok(respondIdx > publishIdx, 'the control event must be published before responding');
  const afterPublish = admin.slice(publishIdx, respondIdx);
  assert.ok(afterPublish.includes('catch'),
    'the publish must be wrapped so it cannot fail the response');

  const ws = read('ws-server.js');
  assert.ok(ws.includes("payload.type === '__revoke'"),
    'the WS node must intercept the control event before fan-out');
  assert.ok(ws.includes('countHandshake') && ws.includes('refuse(ws, 4005'),
    'a revoked account must be closed with 4005');
});

// ===========================================================================
test('RES-02: the WS shutdown is bounded by a 10s backstop', () => {
  const ws = read('ws-server.js');
  assert.ok(ws.includes('const SHUTDOWN_BACKSTOP_MS = 10 * 1000'),
    'the backstop must be exactly 10s');
  assert.ok(ws.includes('const SHUTDOWN_DRAIN_MS = 2000'),
    'stragglers get 2s to finish the close handshake');
  assert.ok(/backstop = setTimeout\(\(\) => \{[\s\S]{0,200}?process\.exit\(1\)/.test(ws),
    'a hung drain must exit 1 through the backstop, not hang forever');
  assert.ok(ws.includes('httpServer.closeIdleConnections'),
    'idle keep-alive sockets must be dropped explicitly');
  assert.ok(ws.includes("close(1001, 'server_shutdown')"),
    'peers must be told why the socket went away');
});

test('RES-02: the WS node exposes GET /metrics and 404s everything else', () => {
  const ws = read('ws-server.js');
  assert.ok(ws.includes("url === '/metrics'"), 'the scrape endpoint must exist');
  assert.ok(ws.includes('metrics.render()'), 'the endpoint must render the registry');
  assert.ok(ws.includes("res.writeHead(404"), 'no other path may be served');
});

// ===========================================================================
test('PRIV-07: issueToken() no longer carries the phone number', () => {
  const auth = read('src/modules/auth/auth.routes.js');
  const signIdx = auth.indexOf('return jwt.sign(');
  assert.ok(signIdx > -1, 'issueToken must still sign a token');
  const signCall = auth.slice(signIdx, auth.indexOf(');', signIdx) + 1);
  assert.ok(signCall.includes('id: user.id'), 'the subject claim is required');
  assert.ok(signCall.includes('roles'), 'roles are required');
  assert.ok(!signCall.includes('phone'), 'personal data must not be re-issued in a 30d credential');
});

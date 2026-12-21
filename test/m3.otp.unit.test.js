// test/m3.otp.unit.test.js — Phase 2 M3 (Observability & Realtime Integrity)
// auth-flow unit tests: RES-03 (honest OTP delivery), PRIV-07 (no phone in the
// issued credential) and the OBS-02 auth counters.
//
// Runs the REAL route handlers (extracted from the Express router) with the
// infrastructure replaced in require.cache: no WhatsApp bridge, no Redis OTP
// store, no database, no HTTP server. NODE_ENV is 'production' for the whole
// file because every RES-03 rule is a production rule — the development/test
// fallback (the masked log line IS the delivery channel) is asserted by the
// integration suites instead.
//
// OTP_SEND_TIMEOUT_MS=250 so the "send that never settles" case is proven to
// be BOUNDED instead of waiting out the 10s production default.
process.env.NODE_ENV = 'production';
process.env.OTP_SEND_TIMEOUT_MS = '250';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'm3-otp-unit-test-secret-'.repeat(3);

const { test } = require('node:test');
const otpTestKeepAlive = setInterval(() => {}, 1000);
test.after(() => clearInterval(otpTestKeepAlive));
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

const { stubModule } = require('./helpers/routeHandler');
const metrics = require('../src/lib/metrics');

// --- observable state shared by the stubs ----------------------------------
const state = {
  wa: 'healthy',        // 'healthy' | 'down'
  send: 'ok',           // 'ok' | 'fail' | 'hang'
  user: null,           // row returned by the user lookup (null = unknown)
  issueThrows: false,
  verifyMode: 'ok',     // 'ok' | 'invalid' | 'expired' | 'locked' | 'throw'
  issueOtpCalls: [],
  sendCalls: [],
  seenOtp: null
};

class OtpStoreUnavailable extends Error {
  constructor(msg = 'store unavailable') { super(msg); this.code = 'ETIMEDOUT'; }
}

const prismaStub = {
  user: {
    findFirst: async () => state.user,
    findUnique: async () => null,
    create: async (args) => ({
      id: 'user-created',
      phone: args.data.phone,
      displayName: args.data.displayName,
      status: 'active',
      role: 'user'
    })
  }
};

const whatsappStub = {
  getStatus() {
    return state.wa === 'healthy'
      ? { connected: true, status: 'connected' }
      : { connected: false, status: 'disconnected' };
  },
  sendOtpViaWhatsApp(phone, otp) {
    state.sendCalls.push({ phone, otp });
    state.seenOtp = otp;
    if (state.send === 'hang') return new Promise(() => {}); // never settles
    if (state.send === 'fail') return Promise.resolve(false);
    return Promise.resolve(true);
  }
};

const otpStoreStub = {
  OtpStoreUnavailable,
  async issueOtp(kind, phone) {
    state.issueOtpCalls.push({ kind, phone });
    if (state.issueThrows) throw new OtpStoreUnavailable();
    return { ok: true };
  },
  async verifyOtp() {
    if (state.verifyMode === 'throw') throw new OtpStoreUnavailable();
    if (state.verifyMode === 'invalid') return { ok: false, reason: 'invalid' };
    if (state.verifyMode === 'expired') return { ok: false, reason: 'expired' };
    if (state.verifyMode === 'locked') return { ok: false, reason: 'locked' };
    return { ok: true };
  }
};

// Every log line is captured so the "never log a phone / an OTP" guarantee can
// be asserted over the WHOLE file, not just one code path.
const logLines = [];
function record(args) {
  logLines.push(
    args.map((a) => {
      if (typeof a === 'string') return a;
      if (a instanceof Error) return `${a.name}: ${a.message} ${a.stack || ''}`;
      try { return JSON.stringify(a); } catch { return String(a); }
    }).join(' ')
  );
}
const loggerStub = {
  info: (...a) => record(a),
  warn: (...a) => record(a),
  error: (...a) => record(a),
  debug: (...a) => record(a),
  redactUrl: (u) => String(u),
  child: () => loggerStub
};

// Stalls must be installed BEFORE the module under test is required.
stubModule(require.resolve('../src/lib/logger'), loggerStub);
stubModule(require.resolve('../src/config/prisma'), prismaStub);
stubModule(require.resolve('../src/services/whatsapp'), whatsappStub);
stubModule(require.resolve('../src/lib/otpStore'), otpStoreStub);

const authRoutes = require('../src/modules/auth/auth.routes');
const { routeHandler, mockReq, mockRes } = require('./helpers/routeHandler');

const requestOtp = routeHandler(authRoutes, 'post', '/request-otp');
const verifyOtp = routeHandler(authRoutes, 'post', '/verify-otp');
const enableRequestOtp = routeHandler(authRoutes, 'post', '/enable-request-otp');

// --- helpers ---------------------------------------------------------------
function keyFor(name, labels = {}) {
  const parts = Object.entries(labels)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}="${v}"`);
  return parts.length ? `${name}{${parts.join(',')}}` : name;
}

function series(name, labels = {}) {
  const k = keyFor(name, labels);
  for (const line of metrics.render().split('\n')) {
    if (line.startsWith(`${k} `)) return Number(line.slice(k.length + 1));
  }
  return 0;
}

async function call(handler, body) {
  const res = mockRes();
  await handler(mockReq({ method: 'POST', body }), res);
  return res;
}

function reset({ wa = 'healthy', send = 'ok', user = null } = {}) {
  state.wa = wa;
  state.send = send;
  state.user = user;
  state.issueThrows = false;
  state.verifyMode = 'ok';
  state.issueOtpCalls = [];
  state.sendCalls = [];
}

const activeUser = (phone, extra = {}) => ({
  id: 'user-0000-0000-0000-000000000001',
  phone,
  displayName: 'M3 User',
  username: 'm3_user',
  status: 'active',
  role: 'user',
  ...extra
});

// ===========================================================================
test('RES-03: a send that never settles is bounded and answered honestly', async () => {
  reset({ wa: 'healthy', send: 'hang' });
  const phone = '9876543210';

  const otpBefore = series('auth_otp_total', { kind: 'login', result: 'issued' });
  const failedBefore = series('auth_otp_total', { kind: 'login', result: 'failed' });

  const started = Date.now();
  const res = await call(requestOtp, { phone });
  const elapsed = Date.now() - started;

  assert.equal(res.statusCode, 503, 'a delivery that never happened must not answer 200');
  assert.equal(res.body.error, 'OTP delivery failed. Please try again later.');
  assert.ok(elapsed >= 200 && elapsed < 3000,
    `the send must be bounded by OTP_SEND_TIMEOUT_MS (took ${elapsed}ms)`);
  assert.equal(state.issueOtpCalls.length, 1, 'the code is issued first, then delivery is attempted');
  assert.equal(series('auth_otp_total', { kind: 'login', result: 'issued' }), otpBefore + 1);
  assert.equal(series('auth_otp_total', { kind: 'login', result: 'failed' }), failedBefore + 1);
});

test('RES-03: a dead bridge refuses BEFORE issuing — identical for every number', async () => {
  reset({ wa: 'down' });
  const knownPhone = '9876543211';
  const unknownPhone = '9876543212';

  state.user = activeUser(knownPhone, { status: 'disabled' });
  const known = await call(requestOtp, { phone: knownPhone });
  state.user = null;
  const unknown = await call(requestOtp, { phone: unknownPhone });

  assert.equal(known.statusCode, 503);
  assert.equal(unknown.statusCode, 503);
  assert.deepEqual(known.body, unknown.body,
    'the answer may depend on the bridge only — never on the account (API-08)');
  assert.equal(state.issueOtpCalls.length, 0,
    'refusing before issue means no code is minted for a message that cannot go out');
  assert.equal(state.sendCalls.length, 0, 'no send is even attempted');
});

test('API-08 + RES-03: the enable flow stays constant-shape while the bridge is down', async () => {
  reset({ wa: 'down' });
  const disabledPhone = '9876543213';
  const unknownPhone = '9876543214';

  state.user = activeUser(disabledPhone, { status: 'disabled' });
  const disabled = await call(enableRequestOtp, { phone: disabledPhone });
  state.user = null;
  const unknown = await call(enableRequestOtp, { phone: unknownPhone });

  assert.equal(disabled.statusCode, 503);
  assert.equal(unknown.statusCode, 503);
  assert.deepEqual(disabled.body, unknown.body,
    'the enable flow must not become an account-state oracle');
  assert.equal(state.issueOtpCalls.length, 0, 'no code is issued when nothing can be delivered');
  assert.equal(state.sendCalls.length, 0);
});

test('RES-03: login is honest even when the pre-check passed and the send fails', async () => {
  reset({ wa: 'healthy', send: 'fail' });
  const failedBefore = series('auth_otp_total', { kind: 'login', result: 'failed' });

  const res = await call(requestOtp, { phone: '9876543215' });
  assert.equal(res.statusCode, 503, 'a send the bridge refused must not be reported as sent');
  assert.equal(series('auth_otp_total', { kind: 'login', result: 'failed' }), failedBefore + 1);
});

test('RES-03 (documented residual): the enable flow keeps 200 on a per-number failure', async () => {
  // Deliberate asymmetry with the login flow: after the pre-issue check the
  // bridge was healthy, so only DISABLED numbers ever attempt a send — a 503
  // here would tell the caller whether the account is disabled, reopening the
  // API-08 oracle. The failure is still counted as result="failed".
  reset({ wa: 'healthy', send: 'fail' });
  const disabledPhone = '9876543216';
  const unknownPhone = '9876543217';

  const failedBefore = series('auth_otp_total', { kind: 'enable', result: 'failed' });

  state.user = activeUser(disabledPhone, { status: 'disabled' });
  const disabled = await call(enableRequestOtp, { phone: disabledPhone });
  state.user = null;
  const unknown = await call(enableRequestOtp, { phone: unknownPhone });

  assert.deepEqual(disabled.body, { success: true });
  assert.deepEqual(unknown.body, { success: true },
    'both numbers answer identically — the delivery outcome is never reflected');
  assert.equal(state.sendCalls.length, 1, 'only the disabled number attempts a send');
  assert.equal(series('auth_otp_total', { kind: 'enable', result: 'failed' }), failedBefore + 1,
    'the gap must be visible on the dashboard even though the response is constant');
});

// ===========================================================================
test('PRIV-07: the issued JWT carries no phone number', async () => {
  reset({ wa: 'healthy', send: 'ok' });
  const phone = '9876543218';
  state.user = activeUser(phone);

  const issued = await call(requestOtp, { phone });
  assert.equal(issued.statusCode, 200);
  assert.deepEqual(issued.body, { success: true });
  assert.equal(state.sendCalls.length, 1, 'the bridge accepted the message');

  const verified = await call(verifyOtp, { phone, otp: '123456', username: 'm3_user' });
  assert.equal(verified.statusCode, 200, JSON.stringify(verified.body));
  assert.equal(typeof verified.body.token, 'string');

  const payload = jwt.decode(verified.body.token);
  assert.equal(payload.id, state.user.id, 'the subject claim is still resolvable');
  assert.ok(Array.isArray(payload.roles) && payload.roles.includes('USER'));
  assert.ok(!('phone' in payload),
    'a 30-day credential must not carry personal data (PRIV-07)');
  // Round trip: the signature and the secret are unchanged.
  assert.equal(jwt.verify(verified.body.token, process.env.JWT_SECRET).id, state.user.id);
});

// ===========================================================================
test('OBS-02: auth_login_total records every verify-otp outcome', async () => {
  const phone = '9876543219';
  const before = (result) => series('auth_login_total', { result });
  const expectOutcome = async (mode, user, status, result) => {
    reset({ wa: 'healthy', send: 'ok', user });
    state.verifyMode = mode;
    const b = before(result);
    const res = await call(verifyOtp, { phone, otp: '000000', username: 'm3_user' });
    assert.equal(res.statusCode, status, `${result}: ${JSON.stringify(res.body)}`);
    assert.equal(before(result), b + 1, `auth_login_total{result="${result}"}`);
    return res;
  };

  await expectOutcome('invalid', activeUser(phone), 400, 'invalid');
  await expectOutcome('expired', activeUser(phone), 400, 'expired');
  await expectOutcome('locked', activeUser(phone), 429, 'locked');
  await expectOutcome('ok', activeUser(phone, { status: 'banned' }), 403, 'blocked');
  await expectOutcome('throw', activeUser(phone), 503, 'store_unavailable');
  await expectOutcome('ok', activeUser(phone), 200, 'success');
});

test('OBS-02: an unexpected user-lookup failure is counted and still surfaces', async () => {
  reset({ wa: 'healthy', send: 'ok', user: activeUser('9876543200') });
  state.verifyMode = 'ok';
  const b = series('auth_login_total', { result: 'error' });

  const boom = new Error('database exploded');
  let lookups = 0;
  prismaStub.user.findFirst = async () => {
    lookups += 1;
    // The first lookup establishes that this is an existing account. The
    // second is the post-OTP race-safe lookup whose unexpected failure must
    // still reach the global error handler.
    if (lookups === 1) return state.user;
    throw boom;
  };
  try {
    await assert.rejects(
      () => call(verifyOtp, { phone: '9876543200', otp: '123456' }),
      /database exploded/,
      'the documented 500 path must be preserved'
    );
    assert.equal(lookups, 2);
  } finally {
    prismaStub.user.findFirst = async () => state.user;
  }
  assert.equal(series('auth_login_total', { result: 'error' }), b + 1,
    'an unexpected failure is a signal, not a silent 500');
});

// ===========================================================================
test('OBS-03: no raw phone number and no OTP ever reaches a log line', () => {
  assert.ok(logLines.length > 0, 'the flows must have logged something to inspect');
  const phones = ['9876543210', '9876543211', '9876543212', '9876543213', '9876543214',
    '9876543215', '9876543216', '9876543217', '9876543218', '9876543219', '9876543200'];
  const all = logLines.join('\n');

  for (const phone of phones) {
    assert.ok(!all.includes(phone), `raw phone ${phone} leaked into the logs`);
  }
  assert.ok(state.seenOtp, 'the send stub must have seen an OTP to check against');
  assert.ok(!all.includes(state.seenOtp), 'the OTP itself must never be logged in production');
});

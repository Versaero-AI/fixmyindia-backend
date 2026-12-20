// test/m2.abuse.unit.test.js — Phase 2 M2 (Abuse Surface) unit tests.
//
// API-03:  shared validators bound every documented field (boundaries, enum,
//          pattern) and per-route bodyLimit answers 413 without parsing.
// API-07:  per-user write budgets are mounted in the correct route stacks,
//          AFTER auth, and every limiter name is exported by buildLimiters();
//          server.js mounts the new IP limiters on the previously unlimited
//          surfaces (structural checks — behaviour is proven by the
//          m2.limits integration suite).
// API-08:  enable-request-otp is constant-shape for unknown/active/banned/
//          disabled phones, delivers only for disabled accounts, and state
//          is revealed only POST-OTP in enable-verify.
// DB-02:   device register refuses a foreign row (403, untouched) including
//          the create race (P2002 → ownership re-check), keeps same-owner
//          re-register idempotent, and unregister stays owner-scoped.
// PRIV-03 / DB-04: report validates targetType/reason/target existence (404)
//          and answers a duplicate idempotently from the EXISTING row (200).
//
// Infrastructure (Prisma, Redis, MQTT, WhatsApp, OTP store, notification
// fan-out) is replaced in require.cache BEFORE the route modules load, so
// these tests are pure and deterministic (they run under `npm run test:unit`).
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { routeHandler, mockReq, mockRes, stubModule, noopProxy } = require('./helpers/routeHandler');

// ---------------------------------------------------------------------------
// Stubs installed before any module under test is required
// ---------------------------------------------------------------------------

const fakePrisma = {
  reset() {
    for (const k of Object.keys(this)) {
      if (k === 'reset' || k.startsWith('__') || k.startsWith('$')) continue;
      delete this[k];
    }
  }
};

// WhatsApp delivery recorder — API-08 must deliver ONLY to disabled accounts.
const waStub = {
  calls: [],
  reset() {
    this.calls = [];
  },
  sendOtpViaWhatsApp: async (phone, otp) => {
    waStub.calls.push({ phone, otp });
    return true;
  },
  getStatus: () => ({ status: 'disconnected' }),
  getQR: () => null,
  resetSession: async () => {}
};

// OTP store recorder — issue must happen for EVERY number (uniform throttle).
const otpStoreStub = {
  issued: [],
  reset() {
    this.issued = [];
  },
  issueOtp: async (kind, phone, otp) => {
    otpStoreStub.issued.push({ kind, phone, otp });
    return { ok: true };
  },
  verifyOtp: async () => ({ ok: true }),
  OtpStoreUnavailable: class OtpStoreUnavailable extends Error {}
};

const notifStub = {
  createAndPushNotifications: async () => ({ ok: true })
};
const chatNotifyStub = {
  notifyRecipients: async () => ({ ok: true })
};

let routesLoaded = false;
function loadRoutes() {
  if (routesLoaded) return;
  stubModule(require.resolve('../src/config/prisma'), fakePrisma);
  stubModule(require.resolve('../src/lib/redis.js'), noopProxy());
  stubModule(require.resolve('../src/lib/mqtt.js'), noopProxy());
  stubModule(require.resolve('../src/services/whatsapp'), waStub);
  stubModule(require.resolve('../src/lib/otpStore'), otpStoreStub);
  stubModule(require.resolve('../src/modules/notifications/service'), notifStub);
  stubModule(require.resolve('../src/modules/chat/notify'), chatNotifyStub);
  routesLoaded = true;
}

// MUST run before the route modules below are required.
loadRoutes();

const validators = require('../src/lib/validators');
const { bodyLimit, boundedText, oneOf, matchesIfPresent, intInRange, LIMITS } = validators;
const rateLimitMod = require('../src/middleware/rateLimit');
const voteRoutes = require('../src/modules/votes/vote.routes');
const commentRoutes = require('../src/modules/comments/comment.routes');
const followRoutes = require('../src/modules/follow/follow.routes');
const chatRoutes = require('../src/modules/chat/chat.routes');
const moderationRoutes = require('../src/modules/moderation/moderation.routes');
const deviceRoutes = require('../src/modules/devices/device.routes');
const authRoutes = require('../src/modules/auth/auth.routes');
const postRoutes = require('../src/modules/posts/post.routes');
const govtRoutes = require('../src/modules/govt/govt.routes');
const notificationRoutes = require('../src/modules/notifications/notification.routes');

const prismaErr = (code, msg = `prisma ${code}`) => Object.assign(new Error(msg), { code });

// Full handler stack of a route (routeHandler() only returns the terminal
// one; middleware identity needs the whole stack).
function stackOf(router, method, routePath) {
  const layer = router.stack.find(
    (l) => l.route && l.route.path === routePath && l.route.methods[method]
  );
  if (!layer) {
    const available = router.stack
      .filter((l) => l.route)
      .map((l) => `${Object.keys(l.route.methods).join(',').toUpperCase()} ${l.route.path}`);
    throw new Error(`route not found: ${method} ${routePath} — have: ${available.join(' | ')}`);
  }
  return layer.route.stack.map((s) => s.handle);
}

// ===========================================================================
// API-03 — validators
// ===========================================================================
describe('API-03: shared validators bound every documented field', () => {
  test('boundedText: max applies to the RAW value, min to the trimmed one', () => {
    assert.equal(boundedText('ok', { min: 2, max: 10, name: 't' }), null);
    assert.match(boundedText('x', { min: 2, max: 10, name: 't' }), /at least 2/);
    assert.match(boundedText('y'.repeat(11), { min: 2, max: 10, name: 't' }), /at most 10/);
    // ' ab ' trims to 2 → passes min, raw length 4 → passes max
    assert.equal(boundedText(' ab ', { min: 2, max: 4, name: 't' }), null);
  });

  test('boundedText: missing required vs optional, non-string rejected', () => {
    assert.match(boundedText(undefined, { name: 't' }), /required/);
    assert.match(boundedText('', { name: 't' }), /required/);
    assert.equal(boundedText(undefined, { name: 't', required: false }), null);
    assert.equal(boundedText(null, { max: 5, name: 't', required: false }), null);
    assert.match(boundedText(42, { name: 't' }), /must be a string/);
    assert.match(boundedText({}, { name: 't' }), /must be a string/);
  });

  test('oneOf: only documented enum values pass', () => {
    assert.equal(oneOf('terms', LIMITS.consentType, 'type'), null);
    assert.match(oneOf('sneaky', LIMITS.consentType, 'type'), /terms, privacy, marketing/);
    assert.match(oneOf(undefined, LIMITS.consentType, 'type'), /must be one of/);
  });

  test('matchesIfPresent: absent passes, present must match the pattern', () => {
    assert.equal(matchesIfPresent(undefined, LIMITS.pincode, 'pincode'), null);
    assert.equal(matchesIfPresent('', LIMITS.pincode, 'pincode'), null);
    assert.equal(matchesIfPresent('751001', LIMITS.pincode, 'pincode'), null);
    assert.match(matchesIfPresent('75100', LIMITS.pincode, 'pincode'), /invalid format/);
    assert.match(matchesIfPresent('75100a', LIMITS.pincode, 'pincode'), /invalid format/);
    // reasonCode: slug shape, 1..40
    assert.equal(matchesIfPresent('spam', LIMITS.reasonCode, 'reasonCode'), null);
    assert.equal(matchesIfPresent('not_ok-42', LIMITS.reasonCode, 'reasonCode'), null);
    assert.match(matchesIfPresent('bad code!', LIMITS.reasonCode, 'reasonCode'), /invalid format/);
    assert.match(matchesIfPresent('x'.repeat(41), LIMITS.reasonCode, 'reasonCode'), /invalid format/);
    // non-string present values never match a pattern
    assert.match(matchesIfPresent(123456, LIMITS.pincode, 'pincode'), /invalid format/);
  });

  test('intInRange: optional integer bounds', () => {
    assert.equal(intInRange(undefined, { name: 'n' }), null);
    assert.equal(intInRange(0, { min: 0, max: 10, name: 'n' }), null);
    assert.equal(intInRange(10, { min: 0, max: 10, name: 'n' }), null);
    assert.match(intInRange(11, { min: 0, max: 10, name: 'n' }), /between 0 and 10/);
    assert.match(intInRange(1.5, { min: 0, max: 10, name: 'n' }), /between 0 and 10/);
    assert.match(intInRange(-1, { min: 0, max: 10, name: 'n' }), /between 0 and 10/);
  });

  test('LIMITS covers every field capped in M2', () => {
    for (const key of [
      'commentText', 'postDescription', 'postCategory', 'regionName', 'pincode',
      'supportSubject', 'supportText', 'supportCategory', 'govtNote',
      'reasonCode', 'reasonText', 'consentType', 'consentVersion',
      'publicKey', 'algorithm', 'mediaMimeType', 'mediaSizeMax',
      'deviceId', 'clientId', 'deviceLabel'
    ]) {
      assert.ok(LIMITS[key] !== undefined, `LIMITS.${key} must exist`);
    }
  });
});

// ===========================================================================
// API-03 / R-9 — per-route body limits
// ===========================================================================
describe('API-03/R-9: bodyLimit refuses oversized declared bodies with 413', () => {
  function run(headers) {
    const mw = bodyLimit(4 * 1024);
    let nextCalled = false;
    const res = mockRes();
    mw({ headers }, res, () => { nextCalled = true; });
    return { res, nextCalled };
  }

  test('Content-Length over budget → 413, parser never reached', () => {
    const { res, nextCalled } = run({ 'content-length': '999999' });
    assert.equal(res.statusCode, 413);
    assert.equal(res.body.error, 'Payload too large');
    assert.equal(nextCalled, false);
  });

  test('Content-Length within budget → next()', () => {
    const { res, nextCalled } = run({ 'content-length': '100' });
    assert.equal(nextCalled, true);
    assert.equal(res.finished, false);
  });

  test('absent/garbage Content-Length → next() (global 10MB parser still bounds)', () => {
    assert.equal(run({}).nextCalled, true);
    assert.equal(run({ 'content-length': 'not-a-number' }).nextCalled, true);
  });

  test('the four OTP routes carry the 4KB body limit in their stack', () => {
    for (const p of ['/request-otp', '/verify-otp', '/enable-request-otp', '/enable-verify']) {
      const stack = stackOf(authRoutes, 'post', p);
      const hasLimit = stack.some((fn) => fn && fn.name === 'bodyLimitMiddleware');
      assert.ok(hasLimit, `${p} must mount bodyLimit (found: ${stack.map((f) => f && f.name).join(',')})`);
    }
  });
});

// ===========================================================================
// API-07 — limiter wiring
// ===========================================================================
describe('API-07: every write surface has a budget, mounted after auth', () => {
  test('buildLimiters exports all 17 limiters with sane budgets', () => {
    const limiters = rateLimitMod.buildLimiters();
    const expected = [
      'sensitiveLimiter', 'authLimiter', 'otpRequestLimiter', 'wsTicketLimiter',
      'moderationLimiter', 'supportLimiter', 'deviceLimiter', 'whatsappLimiter',
      'usersLimiter', 'reportLimiter', 'voteWriteLimiter', 'commentWriteLimiter',
      'followWriteLimiter', 'chatWriteLimiter', 'postWriteLimiter',
      'govtWriteLimiter', 'notificationWriteLimiter'
    ];
    for (const name of expected) {
      assert.equal(typeof limiters[name], 'function', `${name} must be a callable middleware`);
      // resetKey is bound off the configured store — its presence proves the
      // limiter is wired to a real store (Memory in dev, Redis in prod).
      assert.equal(typeof limiters[name].resetKey, 'function',
        `${name} must be bound to a store (resetKey missing)`);
    }
    // Module-root exports exist for server.js's direct imports (a fresh
    // buildLimiters() call creates NEW instances by design, so identity is
    // not asserted here — server.js's actual mounts are checked below).
    for (const name of expected) {
      assert.equal(typeof rateLimitMod[name], 'function', `root export ${name} must exist`);
      assert.equal(typeof rateLimitMod[name].resetKey, 'function',
        `root export ${name} must be store-bound`);
    }
  });

  test('per-user write limiters are keyed by ACCOUNT, not IP', async () => {
    // Behavioral proof: exhaust one user's report budget (10/min) and show a
    // DIFFERENT user on the SAME IP still gets through — if the key were the
    // IP, the second user would be 429 too.
    const limiters = rateLimitMod.buildLimiters();
    const limiter = limiters.reportLimiter;

    const call = (userId, ip) =>
      new Promise((resolve) => {
        const req = {
          user: userId ? { id: userId } : null,
          ip,
          headers: {},
          originalUrl: '/moderation/report',
          method: 'POST',
          get(h) { return this.headers[h]; },
          socket: { remoteAddress: ip }
        };
        let settled = false;
        const done = (v) => { if (!settled) { settled = true; resolve(v); } };
        const res = {
          statusCode: 200,
          headers: {},
          writableEnded: false,
          setHeader(k, v) { this.headers[k] = v; },
          getHeader(k) { return this.headers[k]; },
          status(c) { this.statusCode = c; return this; },
          json(b) { this.body = b; this.writableEnded = true; return this; },
          // express-rate-limit's default 429 handler calls res.send().
          send(b) { this.body = b; this.writableEnded = true; done({ through: false, status: this.statusCode, body: b }); return this; }
        };
        limiter(req, res, () => done({ through: true }));
        setTimeout(() => done({ through: false, status: res.statusCode }), 1000);
      });

    const ip = '198.51.100.9';
    // Budget is 10/min: the first 11 calls for user A must end in 429.
    let aLast = null;
    for (let i = 0; i < 11; i++) aLast = await call('user-a', ip);
    assert.equal(aLast.through, false, 'user A must be cut off after its budget');
    assert.equal(aLast.status, 429);

    // User B, SAME IP, fresh key → straight through (account-scoped budget).
    const b = await call('user-b', ip);
    assert.equal(b.through, true, 'a second account on the same IP must have its own budget');

    // Anonymous fallback still works (IP-keyed via ipKeyGenerator).
    const anon = await call(null, ip);
    assert.ok(anon.through === true || anon.status === 429, 'fallback key must be computable');
  });

  test('route stacks: write budgets sit AFTER authentication', () => {
    const authMod = require('../src/middleware/auth');
    const cases = [
      [voteRoutes, 'post', '/:postId', rateLimitMod.voteWriteLimiter],
      [commentRoutes, 'post', '/:postId', rateLimitMod.commentWriteLimiter],
      [followRoutes, 'post', '/:userId', rateLimitMod.followWriteLimiter],
      [followRoutes, 'delete', '/:userId', rateLimitMod.followWriteLimiter],
      [chatRoutes, 'post', '/conversations', rateLimitMod.chatWriteLimiter],
      [chatRoutes, 'post', '/conversations/:id/messages', rateLimitMod.chatWriteLimiter],
      [moderationRoutes, 'post', '/report', rateLimitMod.reportLimiter],
      [postRoutes, 'post', '/', rateLimitMod.postWriteLimiter],
      [govtRoutes, 'post', '/posts/:id/status', rateLimitMod.govtWriteLimiter],
      [notificationRoutes, 'post', '/mark-read', rateLimitMod.notificationWriteLimiter]
    ];
    for (const [router, method, routePath, limiter] of cases) {
      const stack = stackOf(router, method, routePath);
      const li = stack.indexOf(limiter);
      assert.ok(li > -1, `${method.toUpperCase()} ${routePath} must mount its write limiter`);
      const ai = stack.indexOf(authMod.authRequired);
      assert.ok(ai > -1, `${method.toUpperCase()} ${routePath} must keep authRequired`);
      assert.ok(li > ai, `${method.toUpperCase()} ${routePath}: limiter must run AFTER authRequired (keyed by user)`);
    }
  });

  test('server.js mounts the new IP limiters on the previously unlimited surfaces', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
    const mounts = [
      "app.use('/moderation', moderationLimiter",
      "app.use('/support', supportLimiter",
      "app.use('/devices', deviceLimiter",
      "app.use('/whatsapp', whatsappLimiter",
      "app.use('/users', usersLimiter"
    ];
    for (const m of mounts) {
      assert.ok(src.includes(m), `server.js must contain: ${m}`);
    }
    // The four pre-existing limiters are untouched (C-4).
    for (const m of [
      "app.use('/auth/request-otp', otpRequestLimiter)",
      "app.use('/auth', authLimiter, authRoutes)",
      "app.use('/storage', sensitiveLimiter, storageRoutes)",
      "app.use('/admin', sensitiveLimiter, adminRoutes)"
    ]) {
      assert.ok(src.includes(m), `existing mount must be unchanged: ${m}`);
    }
    // /posts must still be mounted (regression: dropped during M2 edits).
    assert.ok(src.includes("app.use('/posts', postRoutes)"));
  });
});

// ===========================================================================
// API-08 — enable flow is constant-shape pre-OTP
// ===========================================================================
describe('API-08: enable-request-otp reveals nothing about account state', () => {
  const SAVED_SECRET = process.env.JWT_SECRET;
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'm2-unit-test-secret-not-for-production';

  // phone → user row (or null = unknown number)
  const USERS = {
    '9000000001': null, // unknown
    '9000000002': { id: 'u-active', phone: '9000000002', status: 'active', role: 'user' },
    '9000000003': { id: 'u-banned', phone: '9000000003', status: 'banned', role: 'user' },
    '9000000004': { id: 'u-disabled', phone: '9000000004', status: 'disabled', role: 'user' }
  };

  function installUserLookup() {
    fakePrisma.user = {
      findFirst: async ({ where }) => {
        const wanted = (where.phone && where.phone.in) || [];
        for (const p of wanted) if (USERS[p] !== undefined && USERS[p] !== null) return USERS[p];
        // unknown numbers: return the row only if some requested phone maps to one
        for (const p of wanted) if (USERS[p]) return USERS[p];
        return null;
      },
      update: async ({ where, data }) => ({ ...(USERS['9000000004'] || {}), ...where, ...data })
    };
  }

  test('unknown / active / banned / disabled → byte-identical 200 {success:true}', async () => {
    fakePrisma.reset();
    installUserLookup();
    waStub.reset();
    otpStoreStub.reset();

    const handler = routeHandler(authRoutes, 'post', '/enable-request-otp');
    const outcomes = [];
    for (const phone of ['9000000001', '9000000002', '9000000003', '9000000004']) {
      const res = mockRes();
      await handler(mockReq({ method: 'POST', body: { phone } }), res);
      outcomes.push({ phone, status: res.statusCode, body: res.body });
    }

    const [unknown, active, banned, disabled] = outcomes;
    for (const o of outcomes) {
      assert.equal(o.status, 200, `phone ...${o.phone.slice(-4)} must get 200`);
      assert.deepEqual(o.body, { success: true }, `phone ...${o.phone.slice(-4)} body must be {success:true}`);
    }
    // Truly identical (status + body), the audit's enumeration fix.
    assert.deepEqual(unknown.body, active.body);
    assert.deepEqual(active.body, banned.body);
    assert.deepEqual(banned.body, disabled.body);
    assert.equal(unknown.status, active.status);
    assert.equal(active.status, banned.status);
    assert.equal(banned.status, disabled.status);

    // Uniform throttle: an OTP is ISSUED for every number (so the per-number
    // 30s throttle applies to probes too)…
    assert.equal(otpStoreStub.issued.length, 4, 'issueOtp must run for ALL numbers');
    assert.ok(otpStoreStub.issued.every((i) => i.kind === 'enable'));
    // …but DELIVERED only to the disabled account.
    assert.equal(waStub.calls.length, 1, 'delivery must happen exactly once (disabled only)');
    assert.equal(waStub.calls[0].phone, '9000000004');
  });

  test('invalid phone format → uniform 400 (no state information)', async () => {
    fakePrisma.reset();
    installUserLookup();
    waStub.reset();
    otpStoreStub.reset();

    const handler = routeHandler(authRoutes, 'post', '/enable-request-otp');
    const res = mockRes();
    await handler(mockReq({ method: 'POST', body: { phone: '12345' } }), res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.error, 'Invalid phone number');
    assert.equal(otpStoreStub.issued.length, 0, 'no OTP for a malformed number');
    assert.equal(waStub.calls.length, 0);
  });

  test('state is revealed only POST-OTP in enable-verify', async () => {
    fakePrisma.reset();
    installUserLookup();
    waStub.reset();
    otpStoreStub.reset();

    const handler = routeHandler(authRoutes, 'post', '/enable-verify');
    const call = async (phone) => {
      const res = mockRes();
      await handler(mockReq({ method: 'POST', body: { phone, otp: '123456' } }), res);
      return res;
    };

    // Pre-OTP these four were indistinguishable (200 {success:true})…
    // …post-OTP the legitimate flow and the negatives diverge, which is the
    // audit's accepted design ("reveal state after OTP like login does").
    const unknown = await call('9000000001');
    assert.equal(unknown.statusCode, 404, 'unknown number: 404 only after OTP');

    const active = await call('9000000002');
    assert.equal(active.statusCode, 400);
    assert.match(active.body.error, /not disabled/);

    const banned = await call('9000000003');
    assert.equal(banned.statusCode, 403);

    const disabled = await call('9000000004');
    assert.equal(disabled.statusCode, 200, 'disabled account re-enables');
    assert.equal(disabled.body.success, true);
    assert.ok(disabled.body.token, 're-enable logs the user in');
  });
});

// ===========================================================================
// DB-02 — device ownership
// ===========================================================================
describe('DB-02: a client-controlled device id can never take over a row', () => {
  function installDevice({ updateManyResult, findUniqueResults, createImpl, updateImpl } = {}) {
    const calls = { updateMany: [], findUnique: [], create: [], update: [] };
    let findCall = 0;
    fakePrisma.device = {
      updateMany: async (args) => { calls.updateMany.push(args); return updateManyResult; },
      findUnique: async (args) => {
        calls.findUnique.push(args);
        const r = Array.isArray(findUniqueResults)
          ? findUniqueResults[Math.min(findCall++, findUniqueResults.length - 1)]
          : findUniqueResults;
        return r;
      },
      create: async (args) => {
        calls.create.push(args);
        if (createImpl) return createImpl(args);
        return { id: args.data.id, userId: args.data.userId };
      },
      update: async (args) => {
        calls.update.push(args);
        if (updateImpl) return updateImpl(args);
        return { id: args.where.id, userId: 'me' };
      }
    };
    return calls;
  }

  const reg = async (body, userId = 'me') => {
    const handler = routeHandler(deviceRoutes, 'post', '/register');
    const res = mockRes();
    await handler(mockReq({ method: 'POST', body, user: { id: userId } }), res);
    return res;
  };

  test('foreign row → 403, row untouched (no create, no update of the foreign row)', async () => {
    fakePrisma.reset();
    const calls = installDevice({
      updateManyResult: { count: 0 },
      findUniqueResults: { id: 'D1', userId: 'victim' }
    });

    const res = await reg({ deviceId: 'D1' });
    assert.equal(res.statusCode, 403);
    assert.match(res.body.error, /another account/);
    // The ONLY write attempt was scoped to (id, userId=me) — it matched 0
    // rows, so the victim's row cannot have changed.
    assert.equal(calls.updateMany.length, 1);
    assert.deepEqual(calls.updateMany[0].where, { id: 'D1', userId: 'me' });
    assert.equal(calls.create.length, 0, 'no row may be created for a foreign id');
    assert.equal(calls.update.length, 0, 'no unscoped update may run');
  });

  test('same-owner re-register → 200 idempotent (update wins, no duplicate row)', async () => {
    fakePrisma.reset();
    const calls = installDevice({
      updateManyResult: { count: 1 },
      findUniqueResults: { id: 'D1', userId: 'me' }
    });

    const res = await reg({ deviceId: 'D1', deviceLabel: 'phone' });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.device.id, 'D1');
    assert.equal(calls.create.length, 0, 'owner path must not create');
  });

  test('free id → create owned by the caller', async () => {
    fakePrisma.reset();
    const calls = installDevice({
      updateManyResult: { count: 0 },
      findUniqueResults: null
    });

    const res = await reg({ deviceId: 'NEW' });
    assert.equal(res.statusCode, 200);
    assert.equal(calls.create.length, 1);
    assert.equal(calls.create[0].data.id, 'NEW');
    assert.equal(calls.create[0].data.userId, 'me');
  });

  test('create race (P2002) with a foreign winner → 403, never a 500', async () => {
    fakePrisma.reset();
    const calls = installDevice({
      updateManyResult: { count: 0 },
      // 1st findUnique: not there yet; after the P2002: the foreign winner.
      findUniqueResults: [null, { id: 'D1', userId: 'victim' }],
      createImpl: () => { throw prismaErr('P2002'); }
    });

    const res = await reg({ deviceId: 'D1' });
    assert.equal(res.statusCode, 403);
    assert.match(res.body.error, /another account/);
    assert.equal(calls.update.length, 0, 'must not converge onto a foreign row');
  });

  test('create race (P2002) with MY winner → converge to update, 200', async () => {
    fakePrisma.reset();
    const calls = installDevice({
      updateManyResult: { count: 0 },
      findUniqueResults: [null, { id: 'D1', userId: 'me' }],
      createImpl: () => { throw prismaErr('P2002'); }
    });

    const res = await reg({ deviceId: 'D1' });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.equal(calls.update.length, 1, 'the race winner is mine → update, not error');
    assert.equal(calls.update[0].where.id, 'D1');
  });

  test('unregister stays owner-scoped: non-owner is a no-op 200 with correct semantics', async () => {
    fakePrisma.reset();
    const calls = installDevice({ updateManyResult: { count: 0 } });

    const handler = routeHandler(deviceRoutes, 'post', '/unregister');
    const res = mockRes();
    await handler(mockReq({ method: 'POST', body: { deviceId: 'D1' }, user: { id: 'attacker' } }), res);

    assert.equal(res.statusCode, 200, 'semantics preserved: no existence leak');
    assert.deepEqual(res.body, { ok: true });
    assert.equal(calls.updateMany.length, 1);
    assert.deepEqual(calls.updateMany[0].where, { id: 'D1', userId: 'attacker' },
      'the write must be scoped to the caller — a foreign row is never touched');
  });

  test('caps: oversized deviceId/clientId/deviceLabel → 400 with no DB call', async () => {
    fakePrisma.reset();
    const calls = installDevice({ updateManyResult: { count: 0 }, findUniqueResults: null });

    const tooLong = await reg({ deviceId: 'x'.repeat(LIMITS.deviceId + 1) });
    assert.equal(tooLong.statusCode, 400);
    assert.match(tooLong.body.error, /deviceId/);

    const badClient = await reg({ deviceId: 'ok', clientId: 'c'.repeat(LIMITS.clientId + 1) });
    assert.equal(badClient.statusCode, 400);

    const badLabel = await reg({ deviceId: 'ok', deviceLabel: 'l'.repeat(LIMITS.deviceLabel + 1) });
    assert.equal(badLabel.statusCode, 400);

    assert.equal(calls.updateMany.length + calls.create.length, 0, 'validation happens before any DB call');
  });
});

// ===========================================================================
// PRIV-03 / DB-04 — report pipeline
// ===========================================================================
describe('PRIV-03/DB-04: reports validate targets and deduplicate', () => {
  function installReport({ targetRows = {}, createImpl, findFirstResult = null } = {}) {
    const calls = { create: [], findFirst: [] };
    fakePrisma.post = { findUnique: async ({ where }) => targetRows.post || null };
    fakePrisma.comment = { findUnique: async ({ where }) => targetRows.comment || null };
    fakePrisma.user = { findUnique: async ({ where }) => targetRows.user || null };
    fakePrisma.report = {
      create: async (args) => {
        calls.create.push(args);
        if (createImpl) return createImpl(args);
        return { id: 'r-new', ...args.data };
      },
      findFirst: async (args) => { calls.findFirst.push(args); return findFirstResult; }
    };
    return calls;
  }

  const report = async (body, userId = 'reporter') => {
    const handler = routeHandler(moderationRoutes, 'post', '/report');
    const res = mockRes();
    await handler(mockReq({ method: 'POST', body, user: { id: userId } }), res);
    return res;
  };

  test('field validation: targetType, reasonCode pattern, reasonText cap', async () => {
    fakePrisma.reset();
    const calls = installReport({ targetRows: { post: { id: 'p1' } } });

    const badType = await report({ targetType: 'file', targetId: 'p1', reasonCode: 'spam' });
    assert.equal(badType.statusCode, 400);

    const missing = await report({ targetType: 'post', reasonCode: 'spam' });
    assert.equal(missing.statusCode, 400);

    const badCode = await report({ targetType: 'post', targetId: 'p1', reasonCode: 'not a slug!' });
    assert.equal(badCode.statusCode, 400);
    assert.match(badCode.body.error, /reasonCode/);

    const longCode = await report({ targetType: 'post', targetId: 'p1', reasonCode: 'x'.repeat(41) });
    assert.equal(longCode.statusCode, 400);

    const longText = await report({
      targetType: 'post', targetId: 'p1', reasonCode: 'spam',
      reasonText: 'y'.repeat(LIMITS.reasonText + 1)
    });
    assert.equal(longText.statusCode, 400);
    assert.match(longText.body.error, /reasonText/);

    assert.equal(calls.create.length, 0, 'invalid input never reaches the DB');
  });

  test('target must exist → 404 per targetType (no more ghost reports)', async () => {
    fakePrisma.reset();
    installReport({ targetRows: {} }); // nothing exists

    for (const targetType of ['post', 'comment', 'user']) {
      const res = await report({ targetType, targetId: 'nope', reasonCode: 'spam' });
      assert.equal(res.statusCode, 404, `${targetType}: unknown target must be 404`);
      assert.match(res.body.error, /target not found/i);
    }

    // Malformed id that the engine refuses (P2023) is also "no such row".
    fakePrisma.reset();
    const calls = installReport({});
    fakePrisma.post.findUnique = async () => { throw prismaErr('P2023'); };
    const malformed = await report({ targetType: 'post', targetId: 'not-a-uuid', reasonCode: 'spam' });
    assert.equal(malformed.statusCode, 404);
    assert.equal(calls.create.length, 0);
  });

  test('existing target → report created', async () => {
    fakePrisma.reset();
    const calls = installReport({ targetRows: { post: { id: 'p1' } } });

    const res = await report({ targetType: 'post', targetId: 'p1', reasonCode: 'spam', reasonText: 'ok' });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.id, 'r-new');
    assert.equal(calls.create.length, 1);
  });

  test('duplicate (P2002) → 200 with the EXISTING row, exactly one insert attempted', async () => {
    fakePrisma.reset();
    const existing = { id: 'r-old', targetType: 'post', targetId: 'p1', reporterId: 'reporter' };
    const calls = installReport({
      targetRows: { post: { id: 'p1' } },
      createImpl: () => { throw prismaErr('P2002'); },
      findFirstResult: existing
    });

    const res = await report({ targetType: 'post', targetId: 'p1', reasonCode: 'spam' });
    assert.equal(res.statusCode, 200, 'a retried report is idempotent, not an error');
    assert.deepEqual(res.body, existing, 'the response is the row that already existed');
    assert.equal(calls.create.length, 1);
    assert.equal(calls.findFirst.length, 1);
    // The re-fetch is scoped to the dedupe key (never someone else's row).
    assert.deepEqual(calls.findFirst[0].where, {
      reporterId: 'reporter', targetType: 'post', targetId: 'p1'
    });
  });

  test('P2002 but the row vanished → 500 (never a fake success)', async () => {
    fakePrisma.reset();
    installReport({
      targetRows: { post: { id: 'p1' } },
      createImpl: () => { throw prismaErr('P2002'); },
      findFirstResult: null
    });

    const res = await report({ targetType: 'post', targetId: 'p1', reasonCode: 'spam' });
    assert.equal(res.statusCode, 500);
  });

  test('queue read is paginated (take/skip present in the stack source)', () => {
    // Structural: the reports handler must call parsePagination before the
    // query — behavioural bounds are covered by the integration suite.
    const src = fs.readFileSync(
      path.join(__dirname, '..', 'src', 'modules', 'moderation', 'moderation.routes.js'),
      'utf8'
    );
    assert.ok(src.includes('parsePagination(req.query'), 'queue read must parse pagination');
    assert.ok(/take:\s*page\.limit/.test(src), 'queue read must bound take');
  });
});

// ===========================================================================
// API-02 — list endpoints parse pagination (structural sweep)
// ===========================================================================
describe('API-02: the ten previously-unbounded lists now parse pagination', () => {
  const checks = [
    ['src/modules/comments/comment.routes.js', ['/post/:postId']],
    ['src/modules/follow/follow.routes.js', ['/following/me', '/followers/me', '/following/:userId', '/followers/:userId']],
    ['src/modules/support/support.routes.js', ['/tickets']],
    ['src/modules/chat/chat.routes.js', ['/conversations']],
    ['src/modules/moderation/moderation.routes.js', ['/reports']],
    ['src/modules/users/user.routes.js', ['/keys/me', '/keys/:userId', '/blocked', '/consent']]
  ];

  for (const [file, routes] of checks) {
    test(`${file}: ${routes.join(', ')} bound their queries`, () => {
      const src = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
      const parseCount = (src.match(/parsePagination\(req\.query/g) || []).length;
      const takeCount = (src.match(/take:\s*page\.limit/g) || []).length;
      // Each file may contain pre-existing paginated routes too; require at
      // least one parse per listed route is impractical from source alone —
      // instead require parses >= listed routes and take >= parses.
      assert.ok(parseCount >= routes.length,
        `${file}: expected >= ${routes.length} parsePagination calls, found ${parseCount}`);
      assert.ok(takeCount >= parseCount,
        `${file}: every parsePagination must be paired with take: page.limit (${takeCount} takes vs ${parseCount} parses)`);
    });
  }
});

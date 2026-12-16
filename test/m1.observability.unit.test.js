// test/m1.observability.unit.test.js — Phase 2 M1 (Traceability & Correctness)
// OBS-01: request correlation ids + exactly one structured access log per
// request, with sensitive query values masked.
// OBS-03: structured logging with DEEP key-redaction (phones, OTPs, tokens,
// passwords... never reach a log line).
// API-05/DB-07/API-01: Prisma error-code → HTTP status mapping helpers.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const requestContext = require('../src/middleware/requestContext');
const { redactUrl, resolveRequestId, INBOUND_ID_PATTERN } = requestContext;
const logger = require('../src/lib/logger');
const prismaErrors = require('../src/lib/prismaErrors');

// ---------------------------------------------------------------------------
// Test scaffolding: mock req/res + synchronous stdout capture
// ---------------------------------------------------------------------------
function makeExchange({ headers = {}, method = 'GET', originalUrl = '/healthz' } = {}) {
  const req = {
    method,
    originalUrl,
    user: null,
    get(name) {
      return headers[String(name).toLowerCase()];
    }
  };
  const res = {
    statusCode: 200,
    setHeaderCalls: [],
    finishHandlers: [],
    setHeader(k, v) {
      this.setHeaderCalls.push([k, v]);
    },
    on(event, fn) {
      if (event === 'finish') this.finishHandlers.push(fn);
    },
    finish() {
      this.finishHandlers.forEach((fn) => fn());
    }
  };
  return { req, res };
}

// Run fn while stdout writes are captured; return what was written.
function captureStdout(fn) {
  const chunks = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    fn();
  } finally {
    process.stdout.write = original;
  }
  return chunks.join('');
}

function lastJsonLine(output) {
  const lines = output.split('\n').filter(Boolean);
  assert.ok(lines.length > 0, 'expected at least one log line');
  return JSON.parse(lines[lines.length - 1]);
}

// ===========================================================================
// OBS-01 — requestContext middleware
// ===========================================================================
describe('requestContext — correlation id per request (OBS-01)', () => {
  test('mints a UUID when no X-Request-Id is supplied and echoes it on the response', () => {
    const { req, res } = makeExchange();
    let nextCalled = false;
    requestContext(req, res, () => { nextCalled = true; });

    assert.ok(nextCalled, 'middleware must call next()');
    assert.match(req.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, 'generated id is a UUID');
    assert.deepEqual(res.setHeaderCalls[0], ['X-Request-Id', req.id], 'response carries the id');
    assert.ok(req.log && typeof req.log.info === 'function', 'req.log child logger attached');
  });

  test('accepts a sane inbound X-Request-Id verbatim (client-supplied correlation)', () => {
    const { req, res } = makeExchange({ headers: { 'x-request-id': 'client-Trace_42.7' } });
    requestContext(req, res, () => {});
    assert.equal(req.id, 'client-Trace_42.7');
    assert.equal(res.setHeaderCalls[0][1], 'client-Trace_42.7');
  });

  test('discards hostile/oversized inbound ids and mints its own', () => {
    for (const bad of ['has spaces', 'newline\ninjected', 'semi;colon', 'x'.repeat(65), 'emoji-🙂', 12345]) {
      const { req } = makeExchange({ headers: { 'x-request-id': bad } });
      requestContext(req, res0(), () => {});
      assert.notEqual(req.id, bad, `must not accept ${JSON.stringify(bad)}`);
      assert.match(req.id, /^[0-9a-f-]{36}$/, 'replacement must be a UUID');
      assert.ok(INBOUND_ID_PATTERN.test(req.id), 'generated id also satisfies the inbound pattern');
    }
  });

  test('resolveRequestId unit behaviour', () => {
    assert.equal(resolveRequestId('ok-id_1'), 'ok-id_1');
    assert.match(resolveRequestId(undefined), /^[0-9a-f-]{36}$/);
    assert.match(resolveRequestId('bad id!'), /^[0-9a-f-]{36}$/);
  });

  test('redactUrl masks sensitive query values and keeps harmless ones', () => {
    assert.equal(
      redactUrl('/auth/request-otp?phone=9876543210&otp=123456&source=app'),
      '/auth/request-otp?phone=***&otp=***&source=app'
    );
    assert.equal(redactUrl('/feed?limit=20&page=2'), '/feed?limit=20&page=2');
    assert.equal(redactUrl('/healthz'), '/healthz');
    assert.equal(
      redactUrl('/ws?ticket=super-secret-token&userId=u1'),
      '/ws?ticket=***&userId=u1'
    );
    // percent-encoded parameter names must be recognised too
    assert.equal(redactUrl('/x?%70hone=123'), '/x?%70hone=***');
  });

  test('emits exactly ONE structured access line on finish — for 200s', () => {
    const { req, res } = makeExchange({ originalUrl: '/feed?limit=10' });
    requestContext(req, res, () => {});
    res.statusCode = 200;

    const out = captureStdout(() => res.finish());
    const lines = out.split('\n').filter(Boolean);
    assert.equal(lines.length, 1, `expected exactly one access line, got: ${out}`);

    const record = JSON.parse(lines[0]);
    assert.equal(record.event, 'access');
    assert.equal(record.mod, 'access');
    assert.equal(record.method, 'GET');
    assert.equal(record.path, '/feed?limit=10');
    assert.equal(record.status, 200);
    assert.equal(record.reqId, req.id);
    assert.equal(typeof record.durationMs, 'number');
    assert.equal(record.level, 'info');
  });

  test('the access line is emitted on the 404 path too', () => {
    const { req, res } = makeExchange({ originalUrl: '/nope' });
    requestContext(req, res, () => {});
    res.statusCode = 404;

    const out = captureStdout(() => res.finish());
    const record = lastJsonLine(out);
    assert.equal(record.status, 404);
    assert.equal(record.path, '/nope');
    assert.equal(record.reqId, req.id);
  });

  test('the access line is emitted on the error path (500) with the request id', () => {
    const { req, res } = makeExchange({ originalUrl: '/boom' });
    requestContext(req, res, () => {});
    res.statusCode = 500;

    const out = captureStdout(() => res.finish());
    const record = lastJsonLine(out);
    assert.equal(record.status, 500);
    assert.equal(record.reqId, req.id);
  });

  test('access line masks sensitive query values — no raw phone/otp/token in logs', () => {
    const phone = '9876543210';
    const { req, res } = makeExchange({
      originalUrl: `/auth/request-otp?phone=${phone}&otp=555123&token=jwt-abc`
    });
    requestContext(req, res, () => {});
    res.statusCode = 200;

    const out = captureStdout(() => res.finish());
    assert.ok(!out.includes(phone), `raw phone leaked into access log: ${out}`);
    assert.ok(!out.includes('555123'), `raw OTP leaked into access log: ${out}`);
    assert.ok(!out.includes('jwt-abc'), `raw token leaked into access log: ${out}`);
    const record = lastJsonLine(out);
    assert.equal(record.path, '/auth/request-otp?phone=***&otp=***&token=***');
  });

  test('authenticated requests record the user id in the access line', () => {
    const { req, res } = makeExchange();
    requestContext(req, res, () => {});
    req.user = { id: 'user-123' }; // authRequired runs after this middleware
    res.statusCode = 200;

    const out = captureStdout(() => res.finish());
    const record = lastJsonLine(out);
    assert.equal(record.userId, 'user-123');
  });

  function res0() {
    return { setHeader() {}, on() {} };
  }
});

// ===========================================================================
// OBS-03 — deep key-redaction in the logger
// ===========================================================================
describe('logger deep redaction (OBS-03)', () => {
  test('redact() masks sensitive keys at any depth, leaves other values alone', () => {
    const input = {
      phone: '9876543210',
      userId: 'u1', // must survive — not sensitive
      nested: {
        otp: '123456',
        keep: 'visible',
        deeper: { accessToken: 'jwt-value', count: 3 }
      },
      rows: [{ password: 'hunter2' }, { docNumber: 'ABCDE1234F' }],
      list: [1, 'two', null]
    };

    const out = logger.redact(input);
    assert.equal(out.phone, '***');
    assert.equal(out.userId, 'u1');
    assert.equal(out.nested.otp, '***');
    assert.equal(out.nested.keep, 'visible');
    assert.equal(out.nested.deeper.accessToken, '***');
    assert.equal(out.nested.deeper.count, 3);
    assert.equal(out.rows[0].password, '***');
    assert.equal(out.rows[1].docNumber, '***');
    assert.deepEqual(out.list, [1, 'two', null]);
    // The INPUT must not be mutated (redaction is copy-on-write).
    assert.equal(input.phone, '9876543210');
  });

  test('redact() never throws on cycles or weird values', () => {
    const cyclic = { name: 'a' };
    cyclic.self = cyclic;
    const out = logger.redact(cyclic);
    assert.equal(out.name, 'a');
    assert.equal(out.self, '[Circular]');
    assert.equal(logger.redact(undefined), undefined);
    assert.equal(logger.redact(null), null);
    assert.equal(logger.redact('plain'), 'plain');
    assert.deepEqual(logger.redact([1, 2]), [1, 2]);
  });

  test('a full log line with sensitive bindings contains no raw secrets', () => {
    const out = captureStdout(() => {
      logger.info(
        { mod: 'test', phone: '9876543210', otp: '555123', profile: { password: 'hunter2', username: 'rita' } },
        'login attempt'
      );
    });
    assert.ok(!out.includes('9876543210'), `raw phone in log line: ${out}`);
    assert.ok(!out.includes('555123'), `raw OTP in log line: ${out}`);
    assert.ok(!out.includes('hunter2'), `raw password in log line: ${out}`);
    assert.ok(out.includes('"username":"rita"'), `benign field must survive: ${out}`);
    assert.ok(out.includes('login attempt'), 'message must survive');
    const record = JSON.parse(out.trim());
    assert.equal(record.phone, '***');
    assert.equal(record.otp, '***');
    assert.equal(record.profile.password, '***');
    assert.equal(record.profile.username, 'rita');
  });

  test('SENSITIVE_KEY pattern covers the report\'s list plus common variants', () => {
    for (const key of ['phone', 'userPhone', 'otp', 'otpHash', 'password', 'token',
      'accessToken', 'authorization', 'ciphertext', 'docNumber', 'secret', 'apiKey', 'jwt']) {
      assert.ok(logger.SENSITIVE_KEY.test(key), `key "${key}" must be redacted`);
    }
    for (const key of ['userId', 'postId', 'status', 'durationMs', 'reqId', 'method', 'path']) {
      assert.ok(!logger.SENSITIVE_KEY.test(key), `key "${key}" must NOT be redacted`);
    }
  });
});

// ===========================================================================
// API-05 / DB-07 / API-01 — Prisma error-code mapping
// ===========================================================================
describe('prismaErrors — documented status codes for known failures', () => {
  test('isRecordMissing: P2025 and P2023 → true; everything else → false', () => {
    assert.equal(prismaErrors.isRecordMissing({ code: 'P2025' }), true);
    assert.equal(prismaErrors.isRecordMissing({ code: 'P2023' }), true);
    assert.equal(prismaErrors.isRecordMissing({ code: 'P2002' }), false);
    assert.equal(prismaErrors.isRecordMissing({ code: 'P2003' }), false);
    assert.equal(prismaErrors.isRecordMissing(new Error('boom')), false);
    assert.equal(prismaErrors.isRecordMissing(null), false);
    assert.equal(prismaErrors.isRecordMissing(undefined), false);
  });

  test('isForeignKeyViolation: only P2003', () => {
    assert.equal(prismaErrors.isForeignKeyViolation({ code: 'P2003' }), true);
    assert.equal(prismaErrors.isForeignKeyViolation({ code: 'P2025' }), false);
    assert.equal(prismaErrors.isForeignKeyViolation('P2003'), false, 'must be an error object');
  });

  test('isUniqueViolation: only P2002 (DB-07 username conflicts)', () => {
    assert.equal(prismaErrors.isUniqueViolation({ code: 'P2002' }), true);
    assert.equal(prismaErrors.isUniqueViolation({ code: 'P2025' }), false);
  });

  test('isNotFound: update-side (P2025/P2023) AND create-side (P2003) missing rows', () => {
    assert.equal(prismaErrors.isNotFound({ code: 'P2025' }), true);
    assert.equal(prismaErrors.isNotFound({ code: 'P2023' }), true);
    assert.equal(prismaErrors.isNotFound({ code: 'P2003' }), true);
    assert.equal(prismaErrors.isNotFound({ code: 'P2002' }), false);
  });

  test('code() ignores non-Prisma and malformed codes', () => {
    assert.equal(prismaErrors.code({ code: 'P2025' }), 'P2025');
    assert.equal(prismaErrors.code({ code: 'ERR' }), null);
    assert.equal(prismaErrors.code({ code: 2025 }), null);
    assert.equal(prismaErrors.code({}), null);
  });
});
